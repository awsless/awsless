import { minutes, seconds, toSeconds } from '@awsless/duration'
import { minifySync } from 'rolldown/utils'
import { ExpectedError } from '../../error.js'
import { PIN_KEY_PREFIX } from '../../formation/cloudfront-kvs.js'
import { DEPLOYMENT_ID_HEADER, ROUTE_HEADER } from '../bundle/util/index.js'
import { DEPLOYMENT_PIN_HEADER, DeploymentPin } from './deployment-pin.js'
import { MAINTENANCE_KEY, MAINTENANCE_TABLE_PREFIX } from './maintenance.js'
import { LOGIN_PAGE_HEADER, LOGIN_PATH, PasswordAuth } from './password-auth.js'

// updateRequestOrigin accepts 1-120s, while functions may run for 15 minutes.
const ORIGIN_READ_TIMEOUT = toSeconds(minutes(2))
const ORIGIN_CONNECTION_TIMEOUT = toSeconds(seconds(10))

const FUNCTION_SIZE_LIMIT = 10 * 1024

export const getViewerRequestFunctionCode = (props: {
	router: string
	blockDirectAccess?: boolean
	redirectWww?: boolean
	passwordAuth?: PasswordAuth
	// The share of requests to trace (0 to 1), decided here instead of by Lambda.
	traceSampleRate?: number
	deploymentPin?: DeploymentPin
}): string => {
	const code = minify(
		CODE({
			traceSampling: props.traceSampleRate === undefined ? '' : TRACE_SAMPLING(props.traceSampleRate),
			before: [
				props.blockDirectAccess ? BLOCK_DIRECT_ACCESS_TO_CLOUDFRONT : '',
				props.redirectWww ? REDIRECT_WWW : '',
			],
			prefix: ACTIVE_PREFIX(props.router),
			// Everything from here on depends on the live route table, so every
			// edge switches behavior in the instant a deploy promotes its table.
			after: [
				MAINTENANCE,
				props.deploymentPin ? DEPLOYMENT_PIN(props.deploymentPin) : '',
				props.passwordAuth ? AUTH_WRAPPER(props.passwordAuth) : '',
				props.passwordAuth ? LOGIN_PAGE_GUARD : '',
			],
			withCrypto: !!props.passwordAuth || !!props.deploymentPin,
		})
	)

	// CloudFront would only refuse it halfway through a deploy, with a vague error.
	const size = Buffer.byteLength(code)

	if (size > FUNCTION_SIZE_LIMIT) {
		throw new ExpectedError(
			`The function of the "${props.router}" router is ${(size / 1024).toFixed(1)}KB, over CloudFront's 10KB limit.`
		)
	}

	return code
}

// A page load is many requests, & a deploy can go live between them, or
// reach one edge server before another. The page's files keep coming from
// the deployment that served the page, so its html & assets match.
// Maintenance comes first, so it still covers every viewer.
const DEPLOYMENT_PIN = (pin: DeploymentPin) => {
	const name = JSON.stringify(pin.name)
	const attributes = `; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${pin.validity}`

	// The pin is an opaque token for the deployment, which every router's store
	// maps to its own table, so the cookie tells viewers nothing about it. It's
	// signed with an expiry, so a page lets go of a replaced deployment.
	return `
const signPin = function (value) {
	return crypto.createHmac('sha256', ${JSON.stringify(pin.secret)}).update(value).digest('hex');
};
const liveToken = signPin('token:' + live[1]).slice(0, 16);
const fetchMode = headers['sec-fetch-mode'];
const navigate = (request.method === 'GET' || request.method === 'HEAD') && (fetchMode ? fetchMode.value === 'navigate' : !!headers.accept && headers.accept.value.includes('text/html'));
const pinCookie = request.cookies && request.cookies[${name}];

if (pinCookie) {
	// A stale cookie of the same name can sit next to the current one, so the
	// valid pin that expires last, the one set last, wins.
	const values = pinCookie.multiValue || [pinCookie];
	let pinned;

	for (const i in values) {
		const value = values[i].value.split('.');

		if (!navigate && Number(value[1]) > Date.now() / 1000 && (!pinned || Number(value[1]) > Number(pinned[1])) && value[2] === signPin(value[0] + '.' + value[1])) {
			pinned = value;
		}
	}

	if (pinned && pinned[0] !== liveToken) {
		try {
			const pinnedTable = await cf.kvs().get('${PIN_KEY_PREFIX}' + pinned[0]);

			if (pinnedTable.charAt(0) !== ${JSON.stringify(MAINTENANCE_TABLE_PREFIX)}) {
				table = pinnedTable;
				prefix = table + ':' + router + ':';
			}
		} catch (e) {}
	}

	delete request.cookies[${name}];
}

delete headers['${DEPLOYMENT_PIN_HEADER}'];

if (navigate) {
	const pinValue = liveToken + '.' + (Math.floor(Date.now() / 1000) + ${pin.validity});
	${
		pin.domain
			? `const host = headers.host ? headers.host.value : '';
	const domain = host === ${JSON.stringify(pin.domain)} || host.endsWith(${JSON.stringify('.' + pin.domain)}) ? ${JSON.stringify('; Domain=' + pin.domain)} : '';`
			: `const domain = '';`
	}
	headers['${DEPLOYMENT_PIN_HEADER}'] = { value: pinValue + '.' + signPin(pinValue) + ${JSON.stringify(attributes)} + domain };
}
`
}

// A table in maintenance answers every request itself, with the page it
// carries in its own rows, so nothing reaches an origin or needs a login.
// Every router function carries this, so it stays as short as it can be.
const MAINTENANCE = `
if (table.charAt(0) === ${JSON.stringify(MAINTENANCE_TABLE_PREFIX)}) {
	const down = { statusCode: 503, headers: { 'retry-after': { value: '300' }, 'cache-control': { value: 'no-store' } } };
	let body = '';

	if (request.method === 'GET' || request.method === 'HEAD') {
		try {
			for (let i = 0; i < 16; i++) body += await cf.kvs().get(prefix + ${JSON.stringify(MAINTENANCE_KEY + '#')} + i);
		} catch (e) {}
	}

	if (body) {
		down.headers['content-type'] = { value: 'text/html; charset=utf-8' };
		down.body = body;
	}

	return down;
}`

// Looks the login page route up by its exact key, so a wildcard route can
// never stand in for it & hand the site to a viewer that hasn't logged in.
const LOGIN_PAGE_GUARD = `
if (showPage) {
	let pageRoute;

	try {
		pageRoute = await cf.kvs().get(prefix + ${JSON.stringify(LOGIN_PATH)}, { format: 'json' });
	} catch (e) {}

	if (!pageRoute) {
		return { statusCode: 401, statusDescription: 'Unauthorized' };
	}

	path = ${JSON.stringify(LOGIN_PATH)};
	request.uri = path;
	request.querystring = {};
}
`

// The login page comes out of s3 as a 200 with a long shared cache
// lifetime for the edge, so the viewer response gives it its real status
// & keeps every cache further downstream from holding on to it.
export const getViewerResponseFunctionCode = (props: { deploymentPin?: DeploymentPin } = {}): string => {
	const pin = props.deploymentPin
		? `
	const pin = event.request.headers['${DEPLOYMENT_PIN_HEADER}'];

	if (pin) {
		const split = pin.value.indexOf(';');
		response.cookies = response.cookies || {};
		response.cookies[${JSON.stringify(props.deploymentPin.name)}] = { value: pin.value.slice(0, split), attributes: pin.value.slice(split + 2) };
	}
`
		: ''

	return compact(`
function handler(event) {
	const response = event.response;
	const headers = response.headers;
	${pin}
	if (headers[${JSON.stringify(LOGIN_PAGE_HEADER)}]) {
		delete headers[${JSON.stringify(LOGIN_PAGE_HEADER)}];
		response.statusCode = 401;
		response.statusDescription = 'Unauthorized';
		headers['x-robots-tag'] = { value: 'noindex, nofollow' };
		headers['cache-control'] = { value: 'no-store' };
	}

	return response;
}
`)
}

// The router's own sampling decision for a function's trace, with a fresh
// X-Ray trace id: Lambda follows a decision that comes with the request.
// Written dense: the function sits close to CloudFront's 10KB cap.
const TRACE_SAMPLING = (sampleRate: number) => `
let t='';
for(let i=0;i<24;i++)t+=(Math.random()*16|0).toString(16);
headers['x-amzn-trace-id']={value:'Root=1-'+(Date.now()/1000|0).toString(16)+'-'+t+';Sampled='+ +(Math.random()<${sampleRate})};`

// CloudFront caps a function at 10KB. Only the whitespace & the local names
// shrink, so the code keeps to the syntax the CloudFront runtime supports.
const minify = (code: string) => {
	const result = minifySync('router.js', code, {
		module: true,
		compress: false,
		mangle: { toplevel: false },
		codegen: { removeWhitespace: true },
	})

	if (result.errors.length > 0) {
		throw new Error(`The router function has a syntax error: ${result.errors[0]!.message}`)
	}

	return result.code
}

// CloudFront caps a function at 10KB, so the indentation & comments stay out of it.
const compact = (code: string) => {
	return code
		.split('\n')
		.map(line => line.trim())
		.filter(line => line && !line.startsWith('//'))
		.join('\n')
}

const BLOCK_DIRECT_ACCESS_TO_CLOUDFRONT = `
if (headers.host && headers.host.value.includes('cloudfront.net')) {
	return {
		statusCode: 403,
		statusDescription: 'Forbidden'
	};
}`

const REDIRECT_WWW = `
if (headers.host && headers.host.value.startsWith('www.')) {
	let location = 'https://' + headers.host.value.slice(4) + request.uri;
	const query = [];

	for(const key in request.querystring) {
		const item = request.querystring[key];

		if(item.multiValue) {
			for(const i in item.multiValue) {
				query.push(key + '=' + item.multiValue[i].value);
			}
		} else if(item.value === '') {
			query.push(key);
		} else {
			query.push(key + '=' + item.value);
		}
	}

	if(query.length > 0) {
		location += '?' + query.join('&');
	}

	return {
		statusCode: 301,
		statusDescription: 'Moved Permanently',
		headers: {
			'location': { value: location },
			'strict-transport-security': { value: 'max-age=31536000; includeSubdomains; preload' }
		}
	};
}`

// The login page posts the password as a "Password" authorization header,
// which doubles as the per request auth for scripts without a cookie jar.
const PASSWORD_AUTH_CHECK = (auth: PasswordAuth) => {
	const name = JSON.stringify(auth.name)
	const attributes = [
		'Path=/',
		'Secure',
		'HttpOnly',
		'SameSite=Lax',
		...(auth.domain ? [`Domain=${auth.domain}`] : []),
	]
	const cookie = `{ ${name}: { value: expires + '.' + sign(expires), attributes: ${JSON.stringify([...attributes, ...(auth.maxAge ? [`Max-Age=${auth.maxAge}`] : [])].join('; '))} } }`

	// A session is its expiry plus an hmac over it, so a leaked cookie
	// stops working when the session ends & can't be forged without the secret.
	return `
const sign = function (value) {
	return crypto.createHmac('sha256', ${JSON.stringify(auth.secret)}).update(value).digest('hex');
};
const authCookie = request.cookies && request.cookies[${name}];

if(authCookie) {
	// A stale cookie of the same name can sit next to the current one, so every value gets a chance.
	const values = authCookie.multiValue || [authCookie];

	for(const i in values) {
		const session = values[i].value.split('.');

		if(session.length === 2 && Number(session[0]) > Date.now() / 1000 && session[1] === sign(session[0])) {
			isAuthorized = true;
		}
	}

	// Origins keep seeing the password header a session stands in for,
	// while the session itself stays between the viewer & the router.
	if(isAuthorized && !authHeader) {
		headers.authorization = { value: 'Password ' + ${JSON.stringify(auth.password)} };
	}

	delete request.cookies[${name}];
}

if(!isAuthorized && authHeader && authHeader.startsWith('Password ') && authHeader.slice(9) === ${JSON.stringify(auth.password)}) {
	isAuthorized = true;
}

// Browsers keep sending basic credentials cached from an earlier basic auth
// setup, and put them in place of the login page's own header.
if(!isAuthorized && authHeader && authHeader.startsWith('Basic ')) {
	const basic = atob(authHeader.slice(6));

	if(basic.slice(basic.indexOf(':') + 1) === ${JSON.stringify(auth.password)}) {
		isAuthorized = true;
	}
}

if(request.method === 'POST' && path === ${JSON.stringify(LOGIN_PATH)}) {
	if(!isAuthorized) {
		return { statusCode: 401 };
	}

	const expires = String(Math.floor(Date.now() / 1000) + ${auth.validity});

	return { statusCode: 204, cookies: ${cookie} };
}

`
}

// Unauthenticated page loads are rewritten to the login page route,
// everything else gets a plain 401.
const LOGIN_PAGE_REWRITE = `
const accept = headers.accept && headers.accept.value;

if((request.method === 'GET' || request.method === 'HEAD') && accept && accept.includes('text/html')) {
	showPage = true;
	isAuthorized = true;
}
`

const AUTH_WRAPPER = (auth: PasswordAuth) => `
const authHeader = headers.authorization && headers.authorization.value;
let isAuthorized = false;
let showPage = false;

${PASSWORD_AUTH_CHECK(auth)}
if (!isAuthorized) {${LOGIN_PAGE_REWRITE}}

if (!isAuthorized) {
	return {
		statusCode: 401,
		headers: {
			'access-control-allow-origin': { value: '*' }
		}
	};
}`

// '$active' points at the route table of the live deployment: '<table>:<deployment id>'.
const ACTIVE_PREFIX = (router: string) => `
const router = ${JSON.stringify(router)};
let live;

try {
	live = (await cf.kvs().get('$active')).split(':');
} catch (e) {
	return {
		statusCode: 503,
		statusDescription: 'Service Unavailable'
	};
}

let table = live[0];
let prefix = table + ':' + router + ':';`

const CODE = (props: {
	before: string[]
	prefix: string
	after: string[]
	withCrypto: boolean
	traceSampling: string
}) => `
import cf from "cloudfront";
${props.withCrypto ? 'import crypto from "crypto";' : ''}

function getPossibleRouteKeys(path) {
	if (path === '' || path === '/') {
		return ['/', '/*'];
	}

	const parts = path.split('/');
	const root = path.startsWith('/') ? parts[1] : parts[0];
	const file = parts[parts.length - 1].includes('.');

	if(root.includes('.')) {
		return [path, '/*.', '/*'];
	}

	if(file) {
		return [path, '/'+root+'/*.', '/'+root+'/*', '/*.', '/*'];
	}

	return [path, '/'+root+'/*', '/*'];
}

function isValidRoute(route, method) {
	if(!route) {
		return false;
	}

	if(route.type === 's3') {
		return method === 'GET' || method === 'HEAD';
	}

	return true;
}

function matchRoute(value, path, method) {
	const list = Array.isArray(value) ? value : [value];

	for(const i in list) {
		const route = list[i];

		if(!isValidRoute(route, method)) {
			continue;
		}

		if(route.match) {
			const found = path.match(new RegExp(route.match));

			if(!found) {
				continue;
			}

			const params = {};

			if(route.params) {
				for(const p in route.params) {
					params[route.params[p]] = found[Number(p) + 1];
				}
			}

			return { route: route, params: params };
		}

		return { route: route };
	}
}

async function findRoute(path, method, prefix) {
	// only route selection is normalized, the forwarded uri stays untouched
	if (path.length > 1 && path.slice(-1) === '/') {
		path = path.slice(0, -1);
	}

	const store = cf.kvs();
	const keys = getPossibleRouteKeys(path);

	for(const i in keys) {
		const key = keys[i];
		let value;

		try {
			value = await store.get(prefix + key, { format: 'json' });
		} catch (e) {
			continue;
		}

		// Route lists that are too big for a single key value pair
		// are sharded over multiple entries behind a route index.
		if(value && value.list) {
			for(let n = 0; n < value.list; n++) {
				try {
					const route = await store.get(prefix + key + '#' + n, { format: 'json' });
					const result = matchRoute(route, path, method);

					if(result) {
						return result;
					}
				} catch (e) {}
			}
		} else {
			const result = matchRoute(value, path, method);

			if(result) {
				return result;
			}
		}
	}
}

function setRouteOrigin(route) {
	if(route.type === 's3') {
		setS3Origin(route);
	} else if(route.type === 'lambda' || route.type === 'event-function') {
		setLambdaOrigin(route, 'always');
	} else if(route.type === 'web-function') {
		// A Lambda Web Function takes only this signing, which keeps a body unsigned.
		setLambdaOrigin(route, 'always-amz-auth');
	} else if(route.type === 'url') {
		setUrlOrigin(route);
	} else {
		throw new Error('Unsupported route type');
	}
}

function getRequestOriginConfig(route) {
	const timeouts = {};
	const config = { domainName: route.domainName, timeouts };
	const copy = function (target, key, type) {
		if(typeof route[key] === type) {
			target[key] = route[key];
		}
	};

	copy(timeouts, 'readTimeout', 'number');
	copy(timeouts, 'keepAliveTimeout', 'number');
	copy(timeouts, 'responseCompletionTimeout', 'number');
	copy(timeouts, 'connectionTimeout', 'number');
	copy(config, 'connectionAttempts', 'number');
	copy(config, 'customHeaders', 'object');
	copy(config, 'hostHeader', 'string');
	copy(config, 'originPath', 'string');

	return config
}

function setS3Origin(route) {
	cf.updateRequestOrigin(Object.assign(getRequestOriginConfig(route), {
		originAccessControlConfig: {
			enabled: true,
			signingBehavior: 'always',
			signingProtocol: 'sigv4',
			originType: 's3',
		}
	}));
}

function setLambdaOrigin(route, signingBehavior) {
	const config = getRequestOriginConfig(route);

	if(typeof config.timeouts.readTimeout !== 'number') {
		config.timeouts.readTimeout = ${ORIGIN_READ_TIMEOUT};
	}

	if(typeof config.timeouts.connectionTimeout !== 'number') {
		config.timeouts.connectionTimeout = ${ORIGIN_CONNECTION_TIMEOUT};
	}

	cf.updateRequestOrigin(Object.assign(config, {
		customOriginConfig: {
			port: 443,
			protocol: 'https',
			sslProtocols: ['TLSv1.2'],
		},
		originAccessControlConfig: {
			enabled: true,
			signingBehavior: signingBehavior,
			signingProtocol: 'sigv4',
			originType: 'lambda',
		}
	}));
}

function setUrlOrigin(route) {
	cf.updateRequestOrigin(getRequestOriginConfig(route));
}

async function handler(event) {
	const request = event.request;
	const headers = request.headers;
	let path;

	try {
		path = decodeURIComponent(request.uri);
	} catch (e) {
		path = request.uri;
	}

	if (request.method === 'OPTIONS') {
		return {
			statusCode: 204,
			headers: {
				'access-control-allow-origin': { value: '*' },
				'access-control-allow-methods': { value: 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS' },
				'access-control-allow-headers': { value: '*' },
				'access-control-max-age': { value: '86400' }
			}
		};
	}

	${props.before.join('\n')}

	${props.prefix}

	${props.after.join('\n')}

	let result = await findRoute(path, request.method, prefix);

	// Only a pinned page's files stay on its deployment, never its code or live files
	// (SvelteKit's version.json), so open pages see fixes & a forged pin can't reach old code.
	if (table !== live[0] && (!result || result.route.type !== 's3' || result.route.live)) {
		const pinned = result;
		result = await findRoute(path, request.method, live[0] + ':' + router + ':');

		// A live deployment without the file still serves the page its own copy.
		if (!result && pinned && pinned.route.live) {
			result = pinned;
		}
	}

	if(!result) {
		return {
			statusCode: 404,
			statusDescription: 'Not Found'
		};
	}

	const route = result.route;

	// A client provided param header can never reach the origin.
	const spoofed = [];

	for(const name in headers) {
		if(name.indexOf('x-param-') === 0) {
			spoofed.push(name);
		}
	}

	for(const i in spoofed) {
		delete headers[spoofed[i]];
	}

	if(result.params) {
		for(const name in result.params) {
			headers['x-param-' + name.toLowerCase()] = { value: encodeURIComponent(result.params[name]) };
		}
	}

	// Only the route names the bundle handler & its deployment, never the client.
	delete headers['${ROUTE_HEADER}'];
	delete headers['${DEPLOYMENT_ID_HEADER}'];

	if(route.type === 'web-function') {
		headers['${DEPLOYMENT_ID_HEADER}'] = { value: route.deploymentId };
	}

	// Whether a request is traced is never the client's call.
	delete headers['x-amzn-trace-id'];
	delete headers.traceparent;
	delete headers.tracestate;

	if(route.requestHeaders) {
		for(const name in route.requestHeaders) {
			headers[name] = { value: route.requestHeaders[name] };
		}
	}

	if(route.type === 'lambda' || route.type === 'event-function' || route.type === 'web-function') {
		if(headers.authorization) {
			headers['x-awsless-authorization'] = headers.authorization;
		} else {
			delete headers['x-awsless-authorization'];
		}

		${props.traceSampling}
	}

	setRouteOrigin(route);

	if(route.forwardHost && headers.host && headers.host.value) {
		headers['x-forwarded-host'] = { value: headers.host.value };
	} else {
		delete headers['x-forwarded-host'];
	}

	// The cache key: a bundle route's endpoint stays the same, so its deployment id busts the cache.
	headers['x-origin'] = { value: route.type === 'web-function' ? route.domainName + '#' + route.deploymentId : route.domainName };

	if(route.urlEncodedQueryString) {
		for (var key in request.querystring) {
			if (key.includes('/')) {
				request.querystring[encodeURIComponent(key)] = request.querystring[key];
				delete request.querystring[key];
			}
		}
	}

	if(route.type === 's3' || route.removeCookies) {
		delete headers["Cookies"];
		delete headers["cookies"];
		delete request.cookies;
	}

	if (route.rewrite) {
		if(route.rewrite.regex) {
			request.uri = request.uri.replace(new RegExp(route.rewrite.regex), route.rewrite.to);
		} else {
			request.uri = route.rewrite.to;
		}
	}

	return request;
}
`
