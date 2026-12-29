import crypto from 'crypto'
import { days } from '@awsless/duration'
import { findInputDeps, getMeta, resolveInputs } from '@terraforge/core'
import { describe, expect, it, vi } from 'vitest'
import { createDeploymentPin, formatDeploymentPinToken } from '../src/feature/router/deployment-pin'
import { MAINTENANCE_PAGE } from '../src/feature/router/maintenance'
import { createPasswordAuth, PasswordAuth } from '../src/feature/router/password-auth'
import { getViewerRequestFunctionCode, getViewerResponseFunctionCode } from '../src/feature/router/router-code'
import { RouteSchema, RouterDefaultSchema } from '../src/feature/router/schema'
import { createTestApp, listResources } from './_kit'

type Request = {
	uri: string
	method: string
	headers: Record<string, { value: string }>
	cookies?: Record<string, { value: string; multiValue?: { value: string }[] }>
	querystring: Record<string, unknown>
}

type Response = {
	statusCode: number
	headers?: Record<string, { value: string }>
	cookies?: Record<string, { value: string; attributes: string }>
}

const createRequest = (uri: string, host?: string): Request => ({
	uri,
	method: 'GET',
	headers: host ? { host: { value: host } } : {},
	querystring: {},
})

const evaluate = (code: string, values: Map<string, string>) => {
	const get = vi.fn(async (key: string, options?: { format?: string }) => {
		const value = values.get(key)

		if (value === undefined) {
			throw new Error(`Unknown key: ${key}`)
		}

		return options?.format === 'json' ? JSON.parse(value) : value
	})
	const cf = {
		kvs: () => ({ get }),
		updateRequestOrigin: vi.fn(),
	}
	const body = code.replace(/import (cf|crypto) from ?"(cloudfront|crypto)";/g, '')
	// oxlint-disable-next-line no-implied-eval
	const handler = new Function('cf', 'crypto', `${body}\nreturn handler;`)(cf, crypto) as (event: {
		request: Request
	}) => Promise<Request | Response>

	return { get, handler, updateRequestOrigin: cf.updateRequestOrigin }
}

const createRouter = (
	values: Map<string, string>,
	props: Omit<Parameters<typeof getViewerRequestFunctionCode>[0], 'router'> = {}
) => {
	return evaluate(getViewerRequestFunctionCode({ router: 'main', ...props }), values)
}

const route = (domainName: string) => JSON.stringify({ type: 's3', domainName })

const createRouterApp = (routers: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
	createTestApp({ defaults: { router: routers, ...extra } })

describe('router routes', () => {
	it('should collect every route into one deployment', async () => {
		const result = createRouterApp({ main: {} })
		const addRoutes = result.shared.entry('router', 'addRoutes', 'main')

		addRoutes({ '/api/*': { type: 's3', domainName: 'api.example.com' } })
		addRoutes({ '/assets/*': { type: 's3', domainName: 'assets.example.com' } })
		result.ready()

		const deployments = result.app.resources.map(getMeta).filter(meta => meta.type === 'route-deployment')

		expect(deployments).toHaveLength(1)
		await expect(resolveInputs(deployments[0]!.input.routes)).resolves.toEqual([
			{
				key: 'main:/api/*',
				value: JSON.stringify({ type: 's3', domainName: 'api.example.com' }),
			},
			{
				key: 'main:/assets/*',
				value: JSON.stringify({ type: 's3', domainName: 'assets.example.com' }),
			},
		])
	})

	it('should send bundle routes to the web function', () => {
		const result = createRouterApp({ main: {} })
		const addRoutes = result.shared.entry('router', 'addRoutes', 'main')

		addRoutes({ '/rpc/*': { type: 'web-function' } })
		result.ready()

		const metas = result.app.resources.map(getMeta)
		const routeDeployment = metas.find(meta => meta.type === 'route-deployment')!
		const policy = metas.find(meta => meta.type === 'aws_lambdaweb_resource_policy')!

		expect(metas.filter(meta => meta.type === 'function-deployment')).toEqual([])
		expect(findInputDeps(routeDeployment.input.routes).map(dependency => dependency.type)).toContain(
			'web-function-deployment-endpoint'
		)
		expect(findInputDeps(policy.input.policy).map(dependency => dependency.type)).toEqual(
			expect.arrayContaining(['aws_cloudfront_multitenant_distribution', 'aws_lambdaweb_function_endpoint'])
		)
		expect(routeDeployment.config?.dependsOn?.map(dependency => getMeta(dependency).type)).toEqual(
			expect.arrayContaining(['aws_iam_role_policy', 'aws_lambdaweb_resource_policy'])
		)
	})

	it('should provision a router with its own active-pointer store', async () => {
		const result = createRouterApp({ main: {} })
		result.ready()

		const resources = result.app.resources.map(getMeta)
		const deployment = resources.find(resource => resource.type === 'route-deployment')!

		expect(resources.filter(resource => resource.type === 'aws_cloudfront_distribution')).toHaveLength(0)
		expect(resources.filter(resource => resource.type === 'aws_cloudfront_multitenant_distribution')).toHaveLength(
			1
		)
		expect(resources.filter(resource => resource.type === 'aws_cloudfront_key_value_store')).toHaveLength(1)

		const functions = resources.filter(resource => resource.type === 'aws_cloudfront_function')
		const request = functions.filter(item => !String(item.input.name).endsWith('--response'))
		expect(functions).toHaveLength(2)
		expect(request).toHaveLength(1)
		expect(String(request[0]!.input.code)).toContain('$active')
		expect(findInputDeps(deployment.input.storeArn).map(dependency => dependency.type)).toContain(
			'aws_cloudfront_key_value_store'
		)

		const production = resources.find(resource => resource.type === 'aws_cloudfront_multitenant_distribution')!
		const origin = production.input.origin[0]

		expect(origin.domainName).toBe('placeholder.awsless.dev')
		expect(origin.customOriginConfig[0].originProtocolPolicy).toBe('http-only')
		expect(production.input.origin).toHaveLength(1)
	})

	it('should stage every router into its own store', () => {
		const result = createRouterApp({ main: {}, admin: {} })
		result.ready()

		const resources = result.app.resources.map(getMeta)

		expect(resources.filter(resource => resource.type === 'route-deployment')).toHaveLength(2)
		expect(resources.filter(resource => resource.type === 'aws_cloudfront_key_value_store')).toHaveLength(2)
		expect(resources.filter(resource => resource.type === 'aws_cloudfront_distribution')).toHaveLength(0)
		expect(resources.filter(resource => resource.type === 'aws_cloudfront_multitenant_distribution')).toHaveLength(
			2
		)
	})

	it('should read every route from the active route table', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/api/*', route('api.example.com')],
			['v1:main:/assets/*', route('assets.example.com')],
		])
		const { handler } = createRouter(values)
		const invoke = async (path: string) => {
			const request = (await handler({ request: createRequest(path) })) as Request
			return request.headers['x-origin']?.value
		}

		await expect(Promise.all([invoke('/api/users'), invoke('/assets/logo.svg')])).resolves.toEqual([
			'api.example.com',
			'assets.example.com',
		])
	})

	it('should answer preflights at the edge', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/api', JSON.stringify({ type: 'lambda', domainName: 'bundle.lambda-url.us-east-1.on.aws' })],
		])

		const response = (await createRouter(values).handler({
			request: { ...createRequest('/api'), method: 'OPTIONS' },
		})) as Response

		expect(response.statusCode).toBe(204)
		expect(response.headers?.['access-control-allow-origin']).toEqual({ value: '*' })
	})

	it('should pass every viewer header but the host on, unless a router names its headers', () => {
		const policyOf = (router: Record<string, unknown>) => {
			const result = createRouterApp({ main: router })
			result.ready()

			const [policy] = listResources(result.app, 'aws_cloudfront_origin_request_policy') as unknown as {
				input: { headersConfig: { headerBehavior: string; headers: { items: string[] } } }
			}[]

			return policy!.input.headersConfig
		}

		expect(policyOf({})).toStrictEqual({ headerBehavior: 'allExcept', headers: { items: ['host'] } })

		// The two headers a bundle's routing reads come with the named ones.
		expect(policyOf({ originHeaders: ['origin', 'cloudfront-viewer-ja4-fingerprint'] })).toStrictEqual({
			headerBehavior: 'whitelist',
			headers: {
				items: ['origin', 'cloudfront-viewer-ja4-fingerprint', 'x-awsless-route', 'x-awsless-deployment-id'],
			},
		})
	})

	it('should refuse a host, a header of its own, a header named twice and more than 8 headers', () => {
		for (const originHeaders of [
			['host'],
			['x-awsless-route'],
			['x-param-id'],
			['origin', 'origin'],
			['Origin'],
			[],
			Array.from({ length: 9 }, (_, index) => `x-header-${index}`),
		]) {
			expect(() => createRouterApp({ main: { originHeaders } })).toThrow()
		}
	})

	it('should give the error responses a router asks for, a caching time alone included', () => {
		const result = createRouterApp({ main: { errors: { 404: { minTTL: '1 minute' }, 500: '/500.html' } } })
		result.ready()

		const [distribution] = listResources(result.app, 'aws_cloudfront_multitenant_distribution') as {
			input: {
				customErrorResponse?: {
					errorCode: number
					errorCachingMinTtl?: number
					responseCode?: string
					responsePagePath?: string
				}[]
			}
		}[]
		const responses = distribution!.input.customErrorResponse!

		// Only the codes the router names: CloudFront refused a full list on a multi-tenant distribution.
		expect(responses.map(response => response.errorCode)).toStrictEqual([404, 500])
		expect(responses.find(response => response.errorCode === 404)).toStrictEqual({
			errorCode: 404,
			errorCachingMinTtl: 60,
			responseCode: undefined,
			responsePagePath: undefined,
		})
		expect(responses.find(response => response.errorCode === 500)).toStrictEqual({
			errorCode: 500,
			errorCachingMinTtl: undefined,
			responseCode: '500',
			responsePagePath: '/500.html',
		})
	})

	it('should only use syntax the cloudfront js runtime supports', async () => {
		// The cloudfront-js-2.0 runtime rejects for...of at parse time,
		// which breaks the whole function with a 503 on every request.
		expect(getViewerRequestFunctionCode({ router: 'main' })).not.toMatch(/for\s*\(\s*(const|let|var)\s+\w+\s+of\s/)
	})

	it('should return 503 without a staged deployment', async () => {
		const values = new Map<string, string>()
		const { get, handler } = createRouter(values)
		const response = (await handler({ request: createRequest('/removed') })) as Response

		expect(response.statusCode).toBe(503)
		expect(get.mock.calls.map(([key]) => key)).toEqual(['$active'])
	})

	it('should return 404 without a matching route', async () => {
		const values = new Map([['$active', 'v1:1']])
		const { get, handler } = createRouter(values)
		const response = (await handler({ request: createRequest('/removed') })) as Response

		expect(response.statusCode).toBe(404)
		expect(get.mock.calls.map(([key]) => key)).toEqual([
			'$active',
			'v1:main:/removed',
			'v1:main:/removed/*',
			'v1:main:/*',
		])
	})

	it('should fall dotted paths outside the asset dirs through to the catch-all route', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/_app/*.', route('assets.example.com')],
			['v1:main:/favicon.png', route('assets.example.com')],
			['v1:main:/*', JSON.stringify({ type: 'lambda', domainName: 'ssr.lambda-url.us-east-1.on.aws' })],
		])
		const { handler } = createRouter(values)
		const invoke = async (path: string) => (await handler({ request: createRequest(path) })) as Request

		await expect(invoke('/_app/immutable/chunk.js')).resolves.toMatchObject({
			headers: { 'x-origin': { value: 'assets.example.com' } },
		})
		await expect(invoke('/favicon.png')).resolves.toMatchObject({
			headers: { 'x-origin': { value: 'assets.example.com' } },
		})
		await expect(invoke('/manifest.json')).resolves.toMatchObject({
			headers: { 'x-origin': { value: 'ssr.lambda-url.us-east-1.on.aws' } },
		})
	})

	it('should preserve viewer authorization for Lambda routes', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/api', JSON.stringify({ type: 'lambda', domainName: 'bundle.lambda-url.us-east-1.on.aws' })],
		])
		const { handler, updateRequestOrigin } = createRouter(values)
		const request = createRequest('/api')

		request.headers.authorization = { value: 'Bearer viewer-token' }

		const result = (await handler({ request })) as Request

		expect(result.headers['x-awsless-authorization']).toEqual({ value: 'Bearer viewer-token' })
		expect(updateRequestOrigin).toHaveBeenCalledWith(
			expect.objectContaining({
				timeouts: {
					readTimeout: 120,
					connectionTimeout: 10,
				},
			})
		)
	})

	it('should discard a spoofed forwarded authorization header', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/api', JSON.stringify({ type: 'lambda', domainName: 'bundle.lambda-url.us-east-1.on.aws' })],
		])
		const { handler } = createRouter(values)
		const request = createRequest('/api')

		request.headers['x-awsless-authorization'] = { value: 'Bearer spoofed' }

		const result = (await handler({ request })) as Request

		expect(result.headers['x-awsless-authorization']).toBeUndefined()
	})

	it('should discard trace headers a client sends, so it can never force or hide a trace', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/api', JSON.stringify({ type: 'lambda', domainName: 'bundle.lambda-url.us-east-1.on.aws' })],
		])
		const { handler } = createRouter(values)
		const request = createRequest('/api')

		request.headers['x-amzn-trace-id'] = { value: 'Root=1-5759e988-bd862e3fe1be46a994272793;Sampled=1' }
		request.headers['traceparent'] = { value: '00-5759e988bd862e3fe1be46a994272793-53995c3f42cd8ad8-01' }
		request.headers['tracestate'] = { value: 'vendor=value' }

		const result = (await handler({ request })) as Request

		expect(result.headers['x-amzn-trace-id']).toBeUndefined()
		expect(result.headers['traceparent']).toBeUndefined()
		expect(result.headers['tracestate']).toBeUndefined()
	})

	it('should decide which function requests are traced when the app sets a sample rate', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/api', JSON.stringify({ type: 'lambda', domainName: 'bundle.lambda-url.us-east-1.on.aws' })],
			['v1:main:/file', route('bucket.s3.amazonaws.com')],
		])
		const traceHeaderOf = async (traceSampleRate: number, uri = '/api') => {
			const request = createRequest(uri)

			request.headers['x-amzn-trace-id'] = { value: 'Root=1-5759e988-bd862e3fe1be46a994272793;Sampled=1' }

			const result = (await createRouter(values, { traceSampleRate }).handler({ request })) as Request

			return result.headers['x-amzn-trace-id']?.value
		}

		// Its own trace id each time, never the client's.
		expect(await traceHeaderOf(1)).toMatch(/^Root=1-[0-9a-f]{8}-[0-9a-f]{24};Sampled=1$/)
		expect(await traceHeaderOf(1)).not.toContain('bd862e3fe1be46a994272793')
		expect(await traceHeaderOf(0)).toMatch(/^Root=1-[0-9a-f]{8}-[0-9a-f]{24};Sampled=0$/)
		// A bucket has nothing to trace.
		expect(await traceHeaderOf(1, '/file')).toBeUndefined()
	})

	it('should match trailing slash urls against their exact route', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/about', route('site.example.com')],
			['v1:main:/docs/guide', route('site.example.com')],
		])
		const { handler } = createRouter(values)
		const invoke = async (path: string) => (await handler({ request: createRequest(path) })) as Request

		await expect(invoke('/about/')).resolves.toMatchObject({
			headers: { 'x-origin': { value: 'site.example.com' } },
		})
		await expect(invoke('/docs/guide/')).resolves.toMatchObject({
			headers: { 'x-origin': { value: 'site.example.com' } },
		})
		await expect(invoke('/about')).resolves.toMatchObject({
			headers: { 'x-origin': { value: 'site.example.com' } },
		})
	})

	it('should only accept single segment router paths', () => {
		for (const path of ['/', '/api', '/rpc-v2', '/api_internal']) {
			expect(RouteSchema.safeParse(path).success, path).toBe(true)
		}

		for (const path of ['/docs/v2', '/api.v2', '/docs/', 'docs', '/api/*']) {
			expect(RouteSchema.safeParse(path).success, path).toBe(false)
		}
	})

	it('should discard a spoofed forwarded host header', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/api', JSON.stringify({ type: 'lambda', domainName: 'bundle.lambda-url.us-east-1.on.aws' })],
		])
		const { handler } = createRouter(values)
		const request = createRequest('/api')

		request.headers['x-forwarded-host'] = { value: 'evil.com' }

		const result = (await handler({ request })) as Request

		expect(result.headers['x-forwarded-host']).toBeUndefined()
	})

	it('should forward the host when the route opts in', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			[
				'v1:main:/api',
				JSON.stringify({
					type: 'lambda',
					domainName: 'bundle.lambda-url.us-east-1.on.aws',
					forwardHost: true,
				}),
			],
		])
		const { handler } = createRouter(values)
		const request = createRequest('/api', 'example.com')

		request.headers['x-forwarded-host'] = { value: 'evil.com' }

		const result = (await handler({ request })) as Request

		expect(result.headers['x-forwarded-host']).toEqual({ value: 'example.com' })
	})

	it("should send a bundle route to the web function's endpoint & key the cache by its deployment", async () => {
		const values = new Map([
			['$active', 'v1:1'],
			[
				'v1:main:/identify',
				JSON.stringify({
					type: 'web-function',
					domainName: 'abc.b7t.lambda-web.us-east-1.on.aws',
					deploymentId: 'deploy-2',
					requestHeaders: { 'x-awsless-route': 'api:route:identify' },
				}),
			],
		])
		const { handler, updateRequestOrigin } = createRouter(values)
		const request = createRequest('/identify', 'example.com')

		request.headers.authorization = { value: 'Bearer viewer' }
		// A client can never pick the bundle handler.
		request.headers['x-awsless-route'] = { value: 'api:route:other' }

		const result = (await handler({ request })) as Request

		expect(updateRequestOrigin).toHaveBeenCalledWith(
			expect.objectContaining({
				domainName: 'abc.b7t.lambda-web.us-east-1.on.aws',
				customOriginConfig: expect.objectContaining({ protocol: 'https' }),
				originAccessControlConfig: {
					enabled: true,
					signingBehavior: 'always-amz-auth',
					signingProtocol: 'sigv4',
					originType: 'lambda',
				},
			})
		)
		expect(result.headers['x-awsless-route']).toEqual({ value: 'api:route:identify' })
		expect(result.headers['x-awsless-authorization']).toEqual({ value: 'Bearer viewer' })
		expect(result.headers['x-origin']).toEqual({ value: 'abc.b7t.lambda-web.us-east-1.on.aws#deploy-2' })
	})

	it('should only block the bare cloudfront host', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			[
				'v1:main:/identify',
				JSON.stringify({ type: 'lambda', domainName: 'bundle.lambda-url.us-east-1.on.aws', forwardHost: true }),
			],
		])
		const { handler } = createRouter(values, { blockDirectAccess: true })

		const other = (await handler({ request: createRequest('/identify', 'metrics.example.com') })) as Request
		expect(other.headers['x-forwarded-host']).toEqual({ value: 'metrics.example.com' })

		const direct = (await handler({
			request: createRequest('/identify', 'd111111abcdef8.cloudfront.net'),
		})) as Response
		expect(direct.statusCode).toBe(403)
	})

	it('should serve assets through the single dotted-catchall route', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			[
				'v1:main:/*.',
				JSON.stringify({
					type: 's3',
					domainName: 'site.s3.amazonaws.com',
					rewrite: { regex: '^/?(.*)$', to: '/v-abc/$1' },
				}),
			],
			[
				'v1:main:/about',
				JSON.stringify({
					type: 's3',
					domainName: 'site.s3.amazonaws.com',
					rewrite: { to: '/v-abc/about.html' },
				}),
			],
			['v1:main:/api/*', route('api.example.com')],
		])
		const { handler } = createRouter(values)
		const invoke = async (path: string) => (await handler({ request: createRequest(path) })) as Request

		// a dotted file resolves via the asset route with the regex rewrite
		const asset = await invoke('/assets/app-8f3a.js')
		expect(asset.headers['x-origin']?.value).toBe('site.s3.amazonaws.com')
		expect(asset.uri).toBe('/v-abc/assets/app-8f3a.js')

		// a root level dotted file works the same way
		const icon = await invoke('/favicon.ico')
		expect(icon.uri).toBe('/v-abc/favicon.ico')

		// pretty html pages keep their own exact route
		const page = await invoke('/about')
		expect(page.uri).toBe('/v-abc/about.html')

		// dotted segments in api paths still prefer the api route
		const api = await invoke('/api/v1.2/users')
		expect(api.headers['x-origin']?.value).toBe('api.example.com')
		expect(api.uri).toBe('/api/v1.2/users')
	})

	it('should serve subpath site assets from s3 instead of the ssr lambda', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/docs/*', JSON.stringify({ type: 'lambda', domainName: 'ssr.example.com' })],
			[
				'v1:main:/docs/*.',
				JSON.stringify({
					type: 's3',
					domainName: 'site.s3.amazonaws.com',
					rewrite: { regex: '^/docs/?(.*)$', to: '/v-abc/$1' },
				}),
			],
			[
				'v1:main:/docs/fonts/logo',
				JSON.stringify({
					type: 's3',
					domainName: 'site.s3.amazonaws.com',
					rewrite: { to: '/v-abc/fonts/logo' },
				}),
			],
		])
		const { handler } = createRouter(values)
		const invoke = async (path: string) => (await handler({ request: createRequest(path) })) as Request

		// dotted files under the subpath resolve via the asset route
		const asset = await invoke('/docs/app.js')
		expect(asset.headers['x-origin']?.value).toBe('site.s3.amazonaws.com')
		expect(asset.uri).toBe('/v-abc/app.js')

		// extensionless files resolve via their exact route
		const font = await invoke('/docs/fonts/logo')
		expect(font.headers['x-origin']?.value).toBe('site.s3.amazonaws.com')
		expect(font.uri).toBe('/v-abc/fonts/logo')

		// pages without their own route still reach the ssr lambda
		const page = await invoke('/docs/getting-started')
		expect(page.headers['x-origin']?.value).toBe('ssr.example.com')
		expect(page.uri).toBe('/docs/getting-started')
	})

	// The route table of a real site, where every top level asset folder
	// collapses into one wildcard. Each request pays one read for the active
	// deployment pointer, plus one per probed route key.
	it('should read the route store a fixed number of times per request', async () => {
		const asset = JSON.stringify({
			type: 's3',
			domainName: 'site.s3.amazonaws.com',
			rewrite: { regex: '^/?(.*)$', to: '/v-abc/$1' },
		})
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/_app/*.', asset],
			['v1:main:/country/*.', asset],
			['v1:main:/homescreen/*.', asset],
			['v1:main:/favicon.png', asset],
			['v1:main:/sportsbook-terms.pdf', asset],
			['v1:main:/*', JSON.stringify({ type: 'lambda', domainName: 'ssr.example.com' })],
		])

		const { get, handler } = createRouter(values)
		const reads = async (path: string) => {
			get.mockClear()
			await handler({ request: createRequest(path) })

			return get.mock.calls.map(call => call[0])
		}

		// the home page: 3 reads
		// old: 2 reads — ['/', '/*']
		expect(await reads('/')).toStrictEqual(['$active', 'v1:main:/', 'v1:main:/*'])

		// an ssr page: 4 reads
		// old: 3 reads — ['/casino', '/casino/*', '/*']
		expect(await reads('/casino')).toStrictEqual(['$active', 'v1:main:/casino', 'v1:main:/casino/*', 'v1:main:/*'])

		// a hashed asset inside a folder: 3 reads
		// old: 1 read — the file had its own route key
		expect(await reads('/_app/immutable/chunks/206gktiV.js')).toStrictEqual([
			'$active',
			'v1:main:/_app/immutable/chunks/206gktiV.js',
			'v1:main:/_app/*.',
		])

		// a loose root file: 2 reads
		// old: 1 read
		expect(await reads('/favicon.png')).toStrictEqual(['$active', 'v1:main:/favicon.png'])

		// an unregistered dotted path falling through to ssr: 4 reads
		// old: 2 reads — ['/robots.txt', '/*']
		expect(await reads('/robots.txt')).toStrictEqual([
			'$active',
			'v1:main:/robots.txt',
			'v1:main:/*.',
			'v1:main:/*',
		])
	})
})

describe('router route patterns', () => {
	it('should compile patterns into route keys, matchers & params', async () => {
		const { compileRoutePattern } = await import('../src/feature/router/pattern')

		expect(compileRoutePattern('/sitemap.xml')).toEqual({ key: '/sitemap.xml' })
		expect(compileRoutePattern('/files/*')).toEqual({ key: '/files/*' })
		expect(compileRoutePattern('/*')).toEqual({ key: '/*' })

		const compiled = compileRoutePattern('/sitemap/{locale}/games/{page}.xml')
		expect(compiled.key).toBe('/sitemap/*')
		expect(compiled.params).toEqual(['locale', 'page'])
		expect('/sitemap/en/games/5.xml'.match(new RegExp(compiled.match!))?.slice(1)).toEqual(['en', '5'])
		expect('/sitemap/en/static.xml'.match(new RegExp(compiled.match!))).toBeNull()

		const deep = compileRoutePattern('/files/a/*')
		expect(deep.key).toBe('/files/*')
		expect('/files/a/b/c'.match(new RegExp(deep.match!))).toBeTruthy()
		expect('/files/b/c'.match(new RegExp(deep.match!))).toBeNull()

		expect(() => compileRoutePattern('sitemap')).toThrow('must start with a slash')
		expect(() => compileRoutePattern('/{locale}/home')).toThrow('must be static')
		expect(() => compileRoutePattern('/api.v1/{id}')).toThrow(`can't contain a dot`)
		expect(() => compileRoutePattern('/x/{id}/{id}')).toThrow('Duplicate param')
	})

	it('should match route lists in order & forward params as headers', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			[
				'v1:main:/sitemap/*',
				JSON.stringify([
					{
						type: 'lambda',
						domainName: 'bundle.example.com',
						match: '^/sitemap/([^/]+)/static\\.xml$',
						params: ['locale'],
						requestHeaders: { 'x-awsless-route': 'web:route:static' },
					},
					{
						type: 'lambda',
						domainName: 'bundle.example.com',
						match: '^/sitemap/([^/]+)/games/([^/]+)\\.xml$',
						params: ['locale', 'page'],
						requestHeaders: { 'x-awsless-route': 'web:route:games' },
					},
					{
						type: 'lambda',
						domainName: 'bundle.example.com',
						requestHeaders: { 'x-awsless-route': 'web:route:fallback' },
					},
				]),
			],
			['v1:main:/*', JSON.stringify({ type: 's3', domainName: 'site.s3.amazonaws.com' })],
		])
		const { handler } = createRouter(values)
		const invoke = async (path: string, headers: Record<string, { value: string }> = {}) => {
			const request = createRequest(path)
			Object.assign(request.headers, headers)
			return (await handler({ request })) as Request
		}

		// a param route matches & forwards its params
		const games = await invoke('/sitemap/en/games/5.xml')
		expect(games.headers['x-awsless-route']?.value).toBe('web:route:games')
		expect(games.headers['x-param-locale']?.value).toBe('en')
		expect(games.headers['x-param-page']?.value).toBe('5')

		// param values are uri encoded
		const encoded = await invoke('/sitemap/en%20us/static.xml')
		expect(encoded.headers['x-awsless-route']?.value).toBe('web:route:static')
		expect(encoded.headers['x-param-locale']?.value).toBe('en%20us')

		// a client provided param header never reaches the origin
		const spoofed = await invoke('/sitemap/en/misc.bin', {
			'x-param-locale': { value: 'evil' },
			'x-param-injected': { value: 'evil' },
		})
		expect(spoofed.headers['x-awsless-route']?.value).toBe('web:route:fallback')
		expect(spoofed.headers['x-param-locale']).toBeUndefined()
		expect(spoofed.headers['x-param-injected']).toBeUndefined()

		// a trailing slash still matches the pattern
		const slash = await invoke('/sitemap/en/static.xml/')
		expect(slash.headers['x-awsless-route']?.value).toBe('web:route:static')
		expect(slash.uri).toBe('/sitemap/en/static.xml/')
	})

	it('should fall through to the next route key when no list entry matches', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			[
				'v1:main:/sitemap/*',
				JSON.stringify([
					{
						type: 'lambda',
						domainName: 'bundle.example.com',
						match: '^/sitemap/([^/]+)/static\\.xml$',
						params: ['locale'],
					},
				]),
			],
			['v1:main:/*', JSON.stringify({ type: 's3', domainName: 'site.s3.amazonaws.com' })],
		])
		const { handler } = createRouter(values)

		const request = (await handler({ request: createRequest('/sitemap/nope') })) as Request
		expect(request.headers['x-origin']?.value).toBe('site.s3.amazonaws.com')
	})

	it('should serialize stack route patterns into grouped route entries', async () => {
		const result = createTestApp({
			defaults: { router: { main: {} } },
			stacks: [
				{
					name: 'web',
					routes: {
						main: {
							'/sitemap.xml': { code: { file: { nocheck: './root.ts' } } },
							'/sitemap/{locale}/static.xml': { code: { file: { nocheck: './static.ts' } } },
							'/sitemap/*': { code: { file: { nocheck: './fallback.ts' } } },
						},
					},
				},
			],
		})
		result.ready()

		const deployment = result.app.resources.map(getMeta).find(meta => meta.type === 'route-deployment')!
		const dependencies = findInputDeps(deployment.input.routes).map(dependency => dependency.type)

		expect(dependencies).toContain('web-function-deployment-endpoint')
	})

	it('should reject stack routes for an unknown router', () => {
		expect(() =>
			createTestApp({
				defaults: { router: { main: {} } },
				stacks: [
					{
						name: 'web',
						routes: {
							other: {
								'/sitemap.xml': { code: { file: { nocheck: './root.ts' } } },
							},
						},
					},
				],
			})
		).toThrow('Router "other" is not defined on the app level.')
	})

	it('should shard a route list that outgrows a route store value', async () => {
		const result = createRouterApp({ main: {} })
		const addRoutes = result.shared.entry('router', 'addRoutes', 'main')
		const list = Array.from({ length: 20 }).map((_, i) => ({
			type: 's3' as const,
			domainName: `files-${i}.s3.amazonaws.com`,
			match: `^/files/deep/nested/folder/pattern-number-${i}/([^/]+)\\.json$`,
			params: ['name'],
		}))

		addRoutes({ '/files/*': list })
		result.ready()

		const deployment = result.app.resources.map(getMeta).find(meta => meta.type === 'route-deployment')!
		const entries = (await resolveInputs(deployment.input.routes)) as { key: string; value: string }[]

		expect(entries.find(entry => entry.key === 'main:/files/*')?.value).toBe(JSON.stringify({ list: 20 }))
		expect(entries.find(entry => entry.key === 'main:/files/*#0')?.value).toBe(JSON.stringify(list[0]))
		expect(entries.find(entry => entry.key === 'main:/files/*#19')?.value).toBe(JSON.stringify(list[19]))
	})

	it('should match sharded route lists', async () => {
		const values = new Map([
			['$active', 'v1:1'],
			['v1:main:/sitemap/*', JSON.stringify({ list: 2 })],
			[
				'v1:main:/sitemap/*#0',
				JSON.stringify({
					type: 'lambda',
					domainName: 'bundle.example.com',
					match: '^/sitemap/([^/]+)/static\\.xml$',
					params: ['locale'],
					requestHeaders: { 'x-awsless-route': 'web:route:static' },
				}),
			],
			[
				'v1:main:/sitemap/*#1',
				JSON.stringify({
					type: 'lambda',
					domainName: 'bundle.example.com',
					requestHeaders: { 'x-awsless-route': 'web:route:fallback' },
				}),
			],
		])
		const { handler } = createRouter(values)
		const invoke = async (path: string) => (await handler({ request: createRequest(path) })) as Request

		const matched = await invoke('/sitemap/en/static.xml')
		expect(matched.headers['x-awsless-route']?.value).toBe('web:route:static')
		expect(matched.headers['x-param-locale']?.value).toBe('en')

		const fallback = await invoke('/sitemap/en/other.bin')
		expect(fallback.headers['x-awsless-route']?.value).toBe('web:route:fallback')
	})

	it('should reject a single route that outgrows a route store value', () => {
		const result = createRouterApp({ main: {} })
		const addRoutes = result.shared.entry('router', 'addRoutes', 'main')

		expect(() =>
			addRoutes({
				'/files/*': {
					type: 's3',
					domainName: 'files.s3.amazonaws.com',
					rewrite: { to: `/${'x'.repeat(1000)}` },
				},
			})
		).toThrow('too large')
	})
})

describe('router password auth', () => {
	const auth = createPasswordAuth({ password: 'secret', sessionDuration: days(30), domain: 'example.com' })
	const values = new Map([
		['$active', 'v1:1'],
		['v1:main:/*', JSON.stringify({ type: 'lambda', domainName: 'bundle.lambda-url.us-east-1.on.aws' })],
		[
			'v1:main:/__awsless/login',
			JSON.stringify({
				type: 's3',
				domainName: 'assets.s3.amazonaws.com',
				rewrite: { to: '/router/main/login-abc.html' },
			}),
		],
	])
	// A session cookie the way the function issues it: expiry plus its hmac.
	const session = (auth: PasswordAuth, expires: number) => {
		return `${expires}.${crypto.createHmac('sha256', auth.secret).update(String(expires)).digest('hex')}`
	}
	const now = Math.floor(Date.now() / 1000)
	const page = (uri: string, method = 'GET') => {
		const request = createRequest(uri, 'app.example.com')

		request.method = method
		request.headers.accept = { value: 'text/html,application/xhtml+xml,*/*;q=0.8' }

		return request
	}

	it('should derive a stable cookie name & secret from the password', () => {
		const again = createPasswordAuth({ password: 'secret', sessionDuration: days(1) })
		const other = createPasswordAuth({ password: 'other', sessionDuration: days(1) })

		expect(auth.name).toBe(again.name)
		expect(auth.secret).toBe(again.secret)
		expect(auth.name).not.toBe(other.name)
		expect(auth.secret).not.toBe(other.secret)
		expect(auth.secret).not.toContain('secret')
		expect(auth.validity).toBe(30 * 24 * 60 * 60)
		expect(auth.maxAge).toBe(30 * 24 * 60 * 60)
	})

	it('should issue a browser session cookie for a temporary session', async () => {
		const temporary = createPasswordAuth({
			password: 'secret',
			sessionDuration: 'temporary',
			domain: 'example.com',
		})
		const { handler } = createRouter(values, { passwordAuth: temporary })
		const request = createRequest('/__awsless/login', 'app.example.com')

		request.method = 'POST'
		request.headers.authorization = { value: 'Password secret' }

		const result = (await handler({ request })) as Response
		const cookie = result.cookies![temporary.name]!

		// no max age, so the browser drops it when it closes
		expect(cookie.attributes).toBe('Path=/; Secure; HttpOnly; SameSite=Lax; Domain=example.com')

		// but the signed validity still caps it at a day
		const expires = Number(cookie.value.split('.')[0])

		expect(expires).toBeGreaterThanOrEqual(now + 24 * 60 * 60)
		expect(expires).toBeLessThanOrEqual(now + 24 * 60 * 60 + 5)
		expect(
			RouterDefaultSchema.parse({ main: { passwordAuth: { password: 'x', sessionDuration: 'temporary' } } })
		).toMatchObject({
			main: { passwordAuth: { sessionDuration: 'temporary' } },
		})
	})

	it('should only accept passwords that survive a fetch header', () => {
		const parse = (password: string) => RouterDefaultSchema.parse({ main: { passwordAuth: { password } } })

		expect(() => parse('secret')).not.toThrow()
		expect(() => parse('pass word')).not.toThrow()
		expect(() => parse('secret ')).toThrow('printable ascii')
		expect(() => parse('sécret')).toThrow('printable ascii')
		expect(() => parse('🔒')).toThrow('printable ascii')
	})

	it('should cap the password, which the router function carries', () => {
		const parse = (password: string) => RouterDefaultSchema.parse({ main: { passwordAuth: { password } } })

		expect(() => parse('x'.repeat(128))).not.toThrow()
		expect(() => parse('x'.repeat(129))).toThrow()
	})

	it('should serve the login page to browsers without a session', async () => {
		const { handler } = createRouter(values, { passwordAuth: auth })
		const request = page('/dashboard')

		request.querystring = { tab: { value: 'billing' } }

		const result = (await handler({ request })) as Request

		expect(result.uri).toBe('/router/main/login-abc.html')
		expect(result.headers['x-origin']?.value).toBe('assets.s3.amazonaws.com')
		expect(result.querystring).toEqual({})
	})

	it('should fail closed when the login route is not in the active table yet', async () => {
		// a deploy publishes the function before it promotes the route table
		const stale = new Map([
			['$active', 'v1:1'],
			['v1:main:/*', JSON.stringify({ type: 'lambda', domainName: 'bundle.lambda-url.us-east-1.on.aws' })],
		])
		const { handler, updateRequestOrigin } = createRouter(stale, { passwordAuth: auth })

		const result = (await handler({ request: page('/dashboard') })) as Response

		expect(result.statusCode).toBe(401)
		expect(updateRequestOrigin).not.toHaveBeenCalled()
	})

	it('should reject non page requests without a session', async () => {
		const { handler } = createRouter(values, { passwordAuth: auth })
		const request = createRequest('/api/users', 'app.example.com')

		request.headers.accept = { value: 'application/json' }

		const result = (await handler({ request })) as Response

		expect(result.statusCode).toBe(401)
		expect(result.headers?.['www-authenticate']).toBeUndefined()
	})

	it('should pass requests with a session cookie & hide the cookie from the origin', async () => {
		const { handler } = createRouter(values, { passwordAuth: auth })
		const request = page('/dashboard')

		request.cookies = { [auth.name]: { value: session(auth, now + 60) }, theme: { value: 'dark' } }

		const result = (await handler({ request })) as Request

		expect(result.uri).toBe('/dashboard')
		expect(result.cookies).toEqual({ theme: { value: 'dark' } })
	})

	it('should hand the origin the password header a session stands in for', async () => {
		const { handler } = createRouter(values, { passwordAuth: auth })
		const request = page('/dashboard')

		request.cookies = { [auth.name]: { value: session(auth, now + 60) } }

		const result = (await handler({ request })) as Request

		expect(result.headers['x-awsless-authorization']).toEqual({ value: 'Password secret' })

		// A header the viewer sent itself wins over the stand in.
		const own = page('/dashboard')

		own.cookies = { [auth.name]: { value: session(auth, now + 60) } }
		own.headers.authorization = { value: 'Bearer viewer-token' }

		const kept = (await handler({ request: own })) as Request

		expect(kept.headers['x-awsless-authorization']).toEqual({ value: 'Bearer viewer-token' })
	})

	it('should accept a valid session next to a stale cookie of the same name', async () => {
		const { handler } = createRouter(values, { passwordAuth: auth })
		const request = page('/dashboard')
		const valid = session(auth, now + 60)

		request.cookies = {
			[auth.name]: { value: 'stale-token', multiValue: [{ value: 'stale-token' }, { value: valid }] },
		}

		const result = (await handler({ request })) as Request

		expect(result.uri).toBe('/dashboard')
		expect(result.cookies).toEqual({})
	})

	it('should reject a forged or tampered session cookie', async () => {
		const { handler } = createRouter(values, { passwordAuth: auth })
		const other = createPasswordAuth({ password: 'other', sessionDuration: days(1) })
		const valid = session(auth, now + 60)

		for (const value of [
			'forged',
			// a signature from another password
			session(other, now + 60),
			// a moved expiry with the old signature
			`${now + 999999}.${valid.split('.')[1]}`,
		]) {
			const request = page('/dashboard')

			request.cookies = { [auth.name]: { value } }

			const result = (await handler({ request })) as Request

			expect(result.uri).toBe('/router/main/login-abc.html')
		}
	})

	it('should reject an expired session even while the browser still sends it', async () => {
		const short = createPasswordAuth({ password: 'secret', sessionDuration: days(1) })
		const { handler } = createRouter(values, { passwordAuth: short })
		const request = page('/dashboard')

		// issued 31 days ago for one day
		request.cookies = { [short.name]: { value: session(short, now - 30 * 24 * 60 * 60) } }

		const result = (await handler({ request })) as Request

		expect(result.uri).toBe('/router/main/login-abc.html')
	})

	it('should still accept the password header per request', async () => {
		const { handler } = createRouter(values, { passwordAuth: auth })
		const request = createRequest('/api/users', 'app.example.com')

		request.headers.authorization = { value: 'Password secret' }

		const result = (await handler({ request })) as Request

		expect(result.uri).toBe('/api/users')
		expect(result.headers['x-awsless-authorization']).toEqual({ value: 'Password secret' })
	})

	it('should accept cached basic credentials that carry the cookie password', async () => {
		const { handler } = createRouter(values, { passwordAuth: auth })
		const login = (credentials: string) => {
			const request = createRequest('/__awsless/login', 'app.example.com')

			request.method = 'POST'
			request.headers.authorization = { value: `Basic ${Buffer.from(credentials).toString('base64')}` }

			return handler({ request }) as Promise<Response>
		}

		// any username works, only the password counts
		expect((await login('old-user:secret')).statusCode).toBe(204)
		expect((await login('other:secret')).statusCode).toBe(204)
		expect((await login('old-user:wrong')).statusCode).toBe(401)
		expect((await login('secret')).statusCode).toBe(204)
	})

	it('should set a root domain session cookie on login', async () => {
		const { handler } = createRouter(values, { passwordAuth: auth })
		const request = createRequest('/__awsless/login', 'app.example.com')

		request.method = 'POST'
		request.headers.authorization = { value: 'Password secret' }

		const result = (await handler({ request })) as Response

		expect(result.statusCode).toBe(204)
		expect(result.cookies?.[auth.name]?.attributes).toBe(
			'Path=/; Secure; HttpOnly; SameSite=Lax; Domain=example.com; Max-Age=2592000'
		)

		// The session expires with the cookie & carries a signature the function accepts back.
		const value = result.cookies![auth.name]!.value
		const expires = Number(value.split('.')[0])

		expect(expires).toBeGreaterThanOrEqual(now + auth.validity)
		expect(expires).toBeLessThanOrEqual(now + auth.validity + 5)
		expect(value).toBe(session(auth, expires))
	})

	it('should reject a login with the wrong password', async () => {
		const { handler } = createRouter(values, { passwordAuth: auth })
		const request = createRequest('/__awsless/login', 'app.example.com')

		request.method = 'POST'
		request.headers.authorization = { value: 'Password wrong' }

		const result = (await handler({ request })) as Response

		expect(result.statusCode).toBe(401)
		expect(result.cookies).toBeUndefined()
	})

	it('should set a host only cookie without a router domain', async () => {
		const local = createPasswordAuth({ password: 'secret', sessionDuration: days(1) })
		const { handler } = createRouter(values, { passwordAuth: local })
		const request = createRequest('/__awsless/login')

		request.method = 'POST'
		request.headers.authorization = { value: 'Password secret' }

		const result = (await handler({ request })) as Response

		expect(result.cookies?.[local.name]?.attributes).toBe('Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400')
	})

	it('should keep the function under the cloudfront size cap with every option', () => {
		const code = getViewerRequestFunctionCode({
			router: 'main',
			blockDirectAccess: true,
			redirectWww: true,
			passwordAuth: auth,
			traceSampleRate: 0.005,
			deploymentPin: createDeploymentPin({ appId: 'app-id', domain: 'example.com' }),
		})

		expect(Buffer.byteLength(code)).toBeLessThan(10 * 1024)
		expect(code).not.toContain('\t')
	})

	it('should turn the login page into a 401 on the way to the viewer', () => {
		// oxlint-disable-next-line no-implied-eval
		const handler = new Function(`${getViewerResponseFunctionCode()}\nreturn handler;`)() as (event: {
			response: Response
		}) => Response

		const page = handler({
			response: {
				statusCode: 200,
				headers: { 'content-type': { value: 'text/html' }, 'x-amz-meta-awsless-login': { value: '1' } },
			},
		})

		expect(page.statusCode).toBe(401)
		expect(page.headers?.['x-amz-meta-awsless-login']).toBeUndefined()
		expect(page.headers?.['x-robots-tag']?.value).toBe('noindex, nofollow')
		expect(page.headers?.['cache-control']?.value).toBe('no-store')

		const site = handler({ response: { statusCode: 200, headers: { 'content-type': { value: 'text/html' } } } })

		expect(site.statusCode).toBe(200)
		expect(site.headers?.['x-robots-tag']).toBeUndefined()
	})

	it('should publish the login page to the asset bucket & route it', async () => {
		const result = createRouterApp(
			{ main: { domain: 'main', subDomain: 'app', passwordAuth: { password: 'secret' } } },
			{ domains: { main: { domain: 'example.com' } } }
		)
		result.ready()

		const resources = result.app.resources.map(getMeta)
		const page = resources.find(resource => resource.type === 'aws_s3_bucket_object')!
		const deployment = resources.find(resource => resource.type === 'route-deployment')!
		const cfFunction = resources.find(
			resource => resource.type === 'aws_cloudfront_function' && String(resource.input.code).includes('$active')
		)!

		expect(page.input.key).toMatch(/^router\/main\/login-[a-f0-9]{10}\.html$/)
		expect(page.input.contentType).toBe('text/html; charset=utf-8')
		expect(page.input.cacheControl).toBe('public, max-age=0, s-maxage=31536000')
		expect(String(page.input.content)).toContain('/__awsless/login')

		expect(String(cfFunction.input.code)).toContain('Domain=example.com')
		expect(String(cfFunction.input.code)).not.toContain('<html')
		expect(page.input.metadata).toEqual({ 'awsless-login': '1' })
		expect(page.config).toMatchObject({ createBeforeReplace: true })

		// The response function only exists for cookie auth & hangs off the viewer response.
		const functions = resources.filter(resource => resource.type === 'aws_cloudfront_function')
		const distribution = resources.find(resource => resource.type === 'aws_cloudfront_multitenant_distribution')!

		expect(functions).toHaveLength(2)
		expect(
			distribution.input.defaultCacheBehavior[0].functionAssociation.map(
				(a: { eventType: string }) => a.eventType
			)
		).toEqual(['viewer-request', 'viewer-response'])

		// CloudFront may only read the bucket prefixes the policy lists, so the page has to live in one.
		const bucket = result.app.resources.find(resource => getMeta(resource).type === 'aws_s3_bucket')!
		const policy = resources.find(resource => resource.type === 'aws_s3_bucket_policy')!

		getMeta(bucket).resolve({ arn: 'arn:aws:s3:::assets' })

		const statement = JSON.parse(await resolveInputs(policy.input.policy)).Statement[0]

		expect(statement.Resource).toContainEqual(expect.stringMatching(/\/router\/\*$/))

		// The login route targets the asset bucket & waits for the page upload.
		expect(findInputDeps(deployment.input.routes).map(dependency => dependency.type)).toContain('aws_s3_bucket')
		expect(deployment.config?.dependsOn?.map(dependency => getMeta(dependency).type)).toContain(
			'aws_s3_bucket_object'
		)
	})
})

describe('router maintenance', () => {
	const lambda = JSON.stringify({ type: 'lambda', domainName: 'bundle.lambda-url.us-east-1.on.aws' })
	const page = ['<!doctype html><html>', '<body>maintenance</body>', '</html>']

	// The same routes, once as a normal table & once as a table in maintenance.
	const live = new Map([
		['$active', 'v1:1'],
		['v1:main:/*', lambda],
	])
	const down = new Map([
		['$active', 'm1a2b3c4:2'],
		['m1a2b3c4:main:/*', lambda],
		...page.map((part, index): [string, string] => [`m1a2b3c4:main:$maintenance#${index}`, part]),
	])

	it('should answer every page load with the page of a table in maintenance', async () => {
		const { handler, updateRequestOrigin } = createRouter(down)

		for (const uri of ['/', '/dashboard', '/assets/app.js', '/__awsless/login']) {
			const result = (await handler({ request: createRequest(uri, 'app.example.com') })) as Response & {
				body?: string
			}

			expect(result.statusCode).toBe(503)
			expect(result.body).toBe(page.join(''))
			expect(result.headers?.['content-type']?.value).toBe('text/html; charset=utf-8')
			expect(result.headers?.['retry-after']?.value).toBe('300')
			// no cache downstream may hold on to the page once maintenance ends
			expect(result.headers?.['cache-control']?.value).toBe('no-store')
		}

		expect(updateRequestOrigin).not.toHaveBeenCalled()
	})

	it('should answer other methods with a bare 503', async () => {
		const { handler, updateRequestOrigin } = createRouter(down)
		const request = createRequest('/api/users', 'app.example.com')

		request.method = 'POST'

		const result = (await handler({ request })) as Response & { body?: string }

		expect(result.statusCode).toBe(503)
		expect(result.body).toBeUndefined()
		expect(result.headers?.['retry-after']?.value).toBe('300')
		expect(updateRequestOrigin).not.toHaveBeenCalled()
	})

	it('should switch with the live table instead of with the function', async () => {
		// One & the same function: only the table that the live pointer names differs.
		const code = getViewerRequestFunctionCode({ router: 'main' })
		const before = evaluate(code, live)
		const after = evaluate(code, down)

		const serving = (await before.handler({ request: createRequest('/dashboard', 'app.example.com') })) as Request
		const closed = (await after.handler({ request: createRequest('/dashboard', 'app.example.com') })) as Response

		expect(serving.uri).toBe('/dashboard')
		expect(before.updateRequestOrigin).toHaveBeenCalled()
		expect(closed.statusCode).toBe(503)
	})

	it('should put maintenance in front of the login', async () => {
		const auth = createPasswordAuth({ password: 'secret', sessionDuration: days(1) })
		const request = () => {
			const request = createRequest('/dashboard', 'app.example.com')

			request.headers.accept = { value: 'text/html' }

			return request
		}

		// in maintenance nobody gets asked for a password, & nobody gets in with one either
		const closed = createRouter(down, { passwordAuth: auth })
		const anonymous = (await closed.handler({ request: request() })) as Response
		const authorized = request()

		authorized.headers.authorization = { value: 'Password secret' }

		expect(anonymous.statusCode).toBe(503)
		expect(((await closed.handler({ request: authorized })) as Response).statusCode).toBe(503)
		expect(closed.updateRequestOrigin).not.toHaveBeenCalled()

		// until the table in maintenance is live, the password check keeps guarding the site
		const open = createRouter(live, { passwordAuth: auth })

		expect(((await open.handler({ request: request() })) as Response).statusCode).toBe(401)
	})

	it('should fail closed with a bare 503 when the table carries no page', async () => {
		const empty = new Map([
			['$active', 'm1a2b3c4:2'],
			['m1a2b3c4:main:/*', lambda],
		])
		const { handler, updateRequestOrigin } = createRouter(empty)

		const result = (await handler({ request: createRequest('/dashboard', 'app.example.com') })) as Response & {
			body?: string
		}

		expect(result.statusCode).toBe(503)
		expect(result.body).toBeUndefined()
		expect(updateRequestOrigin).not.toHaveBeenCalled()
	})

	it('should carry the flag & the page inside the route table', async () => {
		const build = (router: Record<string, unknown>) => {
			const result = createRouterApp({ main: router })
			result.ready()

			const resources = result.app.resources.map(getMeta)

			return {
				resources,
				deployment: resources.find(resource => resource.type === 'route-deployment')!,
				functions: resources.filter(resource => resource.type === 'aws_cloudfront_function'),
			}
		}

		const off = build({})
		const on = build({ maintenance: true })

		// the flag marks the table & the page rides along as rows
		expect(off.deployment.input.tablePrefix).toBeUndefined()
		expect(on.deployment.input.tablePrefix).toBe('m')

		const rows = (await resolveInputs(on.deployment.input.routes)) as { key: string; value: string }[]

		expect(rows.map(row => row.key)).toEqual(rows.map((_, index) => `main:$maintenance#${index}`))
		expect(rows.map(row => row.value).join('')).toBe(MAINTENANCE_PAGE)
		expect(rows.every(row => Buffer.byteLength(row.value) <= 1000)).toBe(true)
		await expect(resolveInputs(off.deployment.input.routes)).resolves.toEqual([])

		// nothing else moves: the same functions & no page in s3
		expect(on.functions.map(item => String(item.input.code))).toEqual(
			off.functions.map(item => String(item.input.code))
		)
		expect(
			on.resources.filter(
				resource => resource.type === 'aws_s3_bucket_object' && String(resource.input.key).startsWith('router/')
			)
		).toHaveLength(0)
		expect(RouterDefaultSchema.parse({ main: {} })).toMatchObject({ main: { maintenance: false } })
	})

	it('should keep the function under the cloudfront size cap with every option', () => {
		const code = getViewerRequestFunctionCode({
			router: 'a-router-with-quite-a-long-name',
			blockDirectAccess: true,
			redirectWww: true,
			passwordAuth: createPasswordAuth({
				password: 'a-long-password-of-thirty-two-ch',
				sessionDuration: days(30),
				domain: 'a-rather-long-domain-name.example.com',
			}),
			traceSampleRate: 0.005,
			deploymentPin: createDeploymentPin({ appId: 'app-id', domain: 'a-rather-long-domain-name.example.com' }),
		})

		expect(Buffer.byteLength(code)).toBeLessThan(10 * 1024)
	})

	it("should refuse a function over cloudfront's size cap before it's deployed", () => {
		expect(() =>
			getViewerRequestFunctionCode({
				router: 'main',
				passwordAuth: createPasswordAuth({ password: 'x'.repeat(2000), sessionDuration: days(30) }),
			})
		).toThrow(`The function of the "main" router is`)
	})
})

describe('router deployment pin', () => {
	const pin = createDeploymentPin({ appId: 'app-id', domain: 'example.com' })
	const now = Math.floor(Date.now() / 1000)

	const token = (id: string) => formatDeploymentPinToken(pin.secret, id)

	// main-2 is live, main-1 still has its table, main-0 was pruned.
	const values = new Map([
		['$active', 'live:main-2'],
		['live:main:/', route('live.example.com')],
		[`$pin:${token('main-1')}`, 'old'],
		['old:main:/', route('old.example.com')],
	])

	const sign = (value: string) => crypto.createHmac('sha256', pin.secret).update(value).digest('hex')
	const pinCookie = (id: string, expires = now + 60) => {
		const value = `${token(id)}.${expires}`

		return { value: `${value}.${sign(value)}` }
	}

	const createPinRequest = (props: { navigate?: boolean; cookie?: { value: string }; host?: string } = {}) => {
		const request = createRequest('/', props.host ?? 'app.example.com')

		request.headers['sec-fetch-mode'] = { value: props.navigate ? 'navigate' : 'cors' }

		if (props.cookie) {
			request.cookies = { [pin.name]: props.cookie }
		}

		return request
	}

	const originOf = async (request: Request, router = values) => {
		const { handler, updateRequestOrigin } = createRouter(router, { deploymentPin: pin })
		const result = await handler({ request })

		return { result, origin: updateRequestOrigin.mock.calls[0]?.[0]?.domainName as string | undefined }
	}

	it('should derive a stable cookie name & secret per app', () => {
		const again = createDeploymentPin({ appId: 'app-id' })
		const other = createDeploymentPin({ appId: 'other-app-id' })

		expect(pin.name).toBe(again.name)
		expect(pin.secret).toBe(again.secret)
		expect(pin.name).not.toBe(other.name)
		expect(pin.secret).not.toBe(other.secret)
		expect(pin.validity).toBe(12 * 60 * 60)
	})

	it('should pin a page load to the live deployment', async () => {
		const request = createPinRequest({ navigate: true })
		const { origin } = await originOf(request)
		const [value, attributes] = request.headers['x-awsless-pin']!.value.split(/; (.*)/)
		const [pinned, expires, signature] = value!.split('.')

		expect(origin).toBe('live.example.com')
		// An opaque token, never the deployment id with its branch name.
		expect(pinned).toBe(token('main-2'))
		expect(pinned).toMatch(/^[0-9a-f]{16}$/)
		expect(Number(expires)).toBeGreaterThanOrEqual(now + pin.validity)
		expect(signature).toBe(sign(`${pinned}.${expires}`))
		expect(attributes).toBe(`Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${pin.validity}; Domain=example.com`)
	})

	it('should only share the pin over the root domain on hosts under it', async () => {
		const request = createPinRequest({ navigate: true, host: 'tenant.example.org' })

		await originOf(request)

		expect(request.headers['x-awsless-pin']!.value).not.toContain('Domain=')
	})

	it("should keep a page's other requests on its deployment", async () => {
		const request = createPinRequest({ cookie: pinCookie('main-1') })
		const { origin } = await originOf(request)

		expect(origin).toBe('old.example.com')
		// The pin stays between the viewer & the router.
		expect(request.cookies?.[pin.name]).toBeUndefined()
		expect(request.headers['x-awsless-pin']).toBeUndefined()
	})

	it('should load a page from the live deployment, whatever the pin', async () => {
		const request = createPinRequest({ navigate: true, cookie: pinCookie('main-1') })
		const { origin } = await originOf(request)

		expect(origin).toBe('live.example.com')
		expect(request.headers['x-awsless-pin']!.value).toMatch(new RegExp(`^${token('main-2')}\\.`))
	})

	it('should tell a page load apart without fetch metadata by its accept header', async () => {
		const request = createRequest('/', 'app.example.com')

		request.headers.accept = { value: 'text/html,application/xhtml+xml,*/*;q=0.8' }
		request.cookies = { [pin.name]: pinCookie('main-1') }

		const { origin } = await originOf(request)

		expect(origin).toBe('live.example.com')
		expect(request.headers['x-awsless-pin']!.value).toMatch(new RegExp(`^${token('main-2')}\\.`))
	})

	it("should fall back to the live table when this edge server hasn't got the pinned one", async () => {
		const stale = new Map([...values].filter(([key]) => !key.startsWith('old:')))
		const { origin } = await originOf(createPinRequest({ cookie: pinCookie('main-1') }), stale)

		expect(origin).toBe('live.example.com')
	})

	it('should take the pin set last when a stale cookie of the same name sits next to it', async () => {
		const both = (first: { value: string }, second: { value: string }) => {
			const request = createPinRequest()

			request.cookies = { [pin.name]: { value: first.value, multiValue: [first, second] } }

			return request
		}

		// the browser sends the older cookie first
		const stale = await originOf(both(pinCookie('main-1', now + 60), pinCookie('main-2', now + 120)))
		expect(stale.origin).toBe('live.example.com')

		const fresh = await originOf(both(pinCookie('main-2', now + 60), pinCookie('main-1', now + 120)))
		expect(fresh.origin).toBe('old.example.com')

		// a forged value never wins, however late it expires
		const forged = { value: `${token('main-2')}.${now + 9999}.${'0'.repeat(64)}` }
		const valid = await originOf(both(forged, pinCookie('main-1', now + 60)))
		expect(valid.origin).toBe('old.example.com')
	})

	it("should run a pinned page's code on the live deployment", async () => {
		const lambda = (domainName: string) => JSON.stringify({ type: 'lambda', domainName })
		const withApi = new Map([
			...values,
			['live:main:/api/*', lambda('live-api.example.com')],
			['old:main:/api/*', lambda('old-api.example.com')],
		])
		const request = createPinRequest({ cookie: pinCookie('main-1') })

		request.uri = '/api/users'

		const { origin } = await originOf(request, withApi)

		expect(origin).toBe('live-api.example.com')
	})

	it("should read the live deployment's version file on a pinned page", async () => {
		const file = (domainName: string, live?: boolean) => JSON.stringify({ type: 's3', domainName, live })
		const withVersion = new Map([
			...values,
			['live:main:/_app/version.json', file('live-version.example.com', true)],
			['old:main:/_app/version.json', file('old-version.example.com', true)],
			['live:main:/_app/*.', file('live-app.example.com')],
			['old:main:/_app/*.', file('old-app.example.com')],
		])
		const load = async (uri: string) => {
			const request = createPinRequest({ cookie: pinCookie('main-1') })

			request.uri = uri

			return (await originOf(request, withVersion)).origin
		}

		// So SvelteKit sees the new deployment & reloads a page that fails on it.
		expect(await load('/_app/version.json')).toBe('live-version.example.com')
		expect(await load('/_app/immutable/chunk.js')).toBe('old-app.example.com')

		// A live deployment that dropped the file leaves the page its own copy.
		withVersion.delete('live:main:/_app/version.json')
		withVersion.delete('live:main:/_app/*.')
		expect(await load('/_app/version.json')).toBe('old-version.example.com')
	})

	const otherSecret = createDeploymentPin({ appId: 'other-app-id' }).secret
	const signedWith = (secret: string, value: string) =>
		`${value}.${crypto.createHmac('sha256', secret).update(value).digest('hex')}`

	it.each([
		['a forged', { value: `${token('main-1')}.${now + 60}.${'0'.repeat(64)}` }],
		[
			"another app's",
			{ value: signedWith(otherSecret, `${formatDeploymentPinToken(otherSecret, 'main-1')}.${now + 60}`) },
		],
		['a re-dated', { value: `${token('main-1')}.${now + 3600}.${pinCookie('main-1').value.split('.')[2]}` }],
		['a swapped', { value: `${token('main-1')}.${now + 60}.${pinCookie('main-2').value.split('.')[2]}` }],
		['an expired', pinCookie('main-1', now - 1)],
		['a pruned', pinCookie('main-0')],
		['a malformed', { value: 'main-1' }],
	])('should send %s pin to the live deployment', async (_, cookie) => {
		const { origin } = await originOf(createPinRequest({ cookie }))

		expect(origin).toBe('live.example.com')
	})

	it('should never pin past maintenance', async () => {
		const live = new Map([...values, ['$active', 'mlive:main-2']])
		const { result } = await originOf(createPinRequest({ cookie: pinCookie('main-1') }), live)

		expect((result as Response).statusCode).toBe(503)

		const pinnedToMaintenance = new Map([...values, [`$pin:${token('main-1')}`, 'mold']])
		const { origin } = await originOf(createPinRequest({ cookie: pinCookie('main-1') }), pinnedToMaintenance)

		expect(origin).toBe('live.example.com')
	})

	it('should drop a pin header the viewer sent', async () => {
		const request = createPinRequest()

		request.headers['x-awsless-pin'] = { value: 'main-1.0.0; Path=/' }
		await originOf(request)

		expect(request.headers['x-awsless-pin']).toBeUndefined()
	})

	it('should set the pin cookie on the way to the viewer', () => {
		// oxlint-disable-next-line no-implied-eval
		const handler = new Function(
			`${getViewerResponseFunctionCode({ deploymentPin: pin })}\nreturn handler;`
		)() as (event: { request: { headers: Record<string, { value: string }> }; response: Response }) => Response

		const page = handler({
			request: { headers: { 'x-awsless-pin': { value: 'main-2.1.abc; Path=/; Secure' } } },
			response: { statusCode: 200, headers: {} },
		})

		expect(page.cookies?.[pin.name]).toEqual({ value: 'main-2.1.abc', attributes: 'Path=/; Secure' })

		const file = handler({ request: { headers: {} }, response: { statusCode: 200, headers: {} } })

		expect(file.cookies).toBeUndefined()
	})
})

describe('router waf', () => {
	it("should create a router's web acl in us-east-1, where cloudfront reads it", () => {
		const result = createRouterApp({ main: { waf: { ddosProtection: { sensitivity: {} } } }, plain: {} })
		result.ready()

		const acls = listResources(result.app, 'aws_wafv2_web_acl')

		expect(acls).toHaveLength(1)
		expect(acls[0]!.input.scope).toBe('CLOUDFRONT')
		expect(acls[0]!.provider).toBe('terraform:aws:global-aws')
	})

	it("should count by ip with waf's own answer by default", () => {
		const result = createRouterApp({ main: { waf: { rateLimiter: { limit: 100 } } } })
		result.ready()

		const acl = listResources(result.app, 'aws_wafv2_web_acl')[0]!.input
		const rule = acl.rule[0]

		expect(rule.statement.rateBasedStatement).toEqual({
			limit: 100,
			evaluationWindowSec: 300,
			aggregateKeyType: 'IP',
		})
		expect(rule.action).toEqual({ block: {} })
		expect(rule.visibilityConfig.sampledRequestsEnabled).toBe(false)
		expect(acl.customResponseBody).toBeUndefined()
	})

	it("should count one path's requests by a header's value and answer with a custom response", () => {
		const result = createRouterApp({
			server: {
				waf: {
					rateLimiter: {
						limit: 30000,
						window: '1 minute',
						key: { header: 'Auth-API-Key' },
						path: '/proxy',
						response: {
							status: 200,
							body: '{"capped":true}',
							headers: { 'x-limited': 'yes' },
						},
					},
				},
			},
		})
		result.ready()

		const acl = listResources(result.app, 'aws_wafv2_web_acl')[0]!.input
		const rule = acl.rule[0]

		expect(rule.statement.rateBasedStatement).toEqual({
			limit: 30000,
			evaluationWindowSec: 60,
			aggregateKeyType: 'CUSTOM_KEYS',
			customKey: [{ header: { name: 'auth-api-key', textTransformation: [{ priority: 0, type: 'NONE' }] } }],
			scopeDownStatement: {
				byteMatchStatement: {
					fieldToMatch: { uriPath: {} },
					positionalConstraint: 'EXACTLY',
					searchString: '/proxy',
					textTransformation: [{ priority: 0, type: 'NONE' }],
				},
			},
		})
		expect(rule.action).toEqual({
			block: {
				customResponse: {
					responseCode: 200,
					customResponseBodyKey: 'rateLimiter',
					responseHeader: [{ name: 'x-limited', value: 'yes' }],
				},
			},
		})
		expect(acl.customResponseBody).toEqual([
			{ key: 'rateLimiter', content: '{"capped":true}', contentType: 'APPLICATION_JSON' },
		])
	})

	it('should disable IPv6 and omit AAAA records when ipv6 is false', () => {
		const domains = { main: { domain: 'example.com' } }
		const dualStack = createRouterApp({ main: { domain: 'main' } }, { domains })
		dualStack.ready()

		expect(listResources(dualStack.app, 'aws_cloudfront_connection_group')[0]!.input.ipv6Enabled).toBe(true)
		expect(
			listResources(dualStack.app, 'aws_route53_record')
				.filter(r => r.input.name === 'example.com')
				.map(r => r.input.type)
		).toEqual(['A', 'AAAA'])

		const ipv4Only = createRouterApp({ main: { domain: 'main', subDomain: 'v4', ipv6: false } }, { domains })
		ipv4Only.ready()

		expect(listResources(ipv4Only.app, 'aws_cloudfront_connection_group')[0]!.input.ipv6Enabled).toBe(false)
		expect(
			listResources(ipv4Only.app, 'aws_route53_record')
				.filter(r => r.input.name === 'v4.example.com')
				.map(r => r.input.type)
		).toEqual(['A'])
	})
})
