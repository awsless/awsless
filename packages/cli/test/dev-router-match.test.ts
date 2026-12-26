import { describe, expect, it, vi } from 'vitest'
import { compileRoutes, createMediaEvent, createRoutedRequest } from '../src/dev/router'
import { DevRoute } from '../src/feature'
import { compileRoutePattern } from '../src/feature/router/pattern'
import { getViewerRequestFunctionCode } from '../src/feature/router/router-code'

type ViewerRequest = {
	uri: string
	method: string
	headers: Record<string, { value: string }>
	querystring: Record<string, unknown>
}

// The same route table, once as the dev routes & once as the key
// value store the deployed viewer function reads - so both sides can
// resolve the same paths & their answers can be compared.
const table: { pattern: string; rawKey?: boolean }[] = [
	{ pattern: '/' },
	{ pattern: '/about' },
	{ pattern: '/favicon.png' },
	{ pattern: '/api/*' },
	{ pattern: '/users/{id}' },
	{ pattern: '/users/{id}/posts/{post}' },
	{ pattern: '/users/*' },
	{ pattern: '/docs/*' },
	{ pattern: '/docs/*.', rawKey: true },
	{ pattern: '/_app/*.', rawKey: true },
	{ pattern: '/*' },
]

const devRoutes: DevRoute[] = table.map(({ pattern, rawKey }) => ({
	routerId: 'main',
	pattern,
	rawKey,
	routeKey: `stack:${pattern}`,
}))

const storeValues = () => {
	const lists = new Map<string, Record<string, unknown>[]>()

	for (const { pattern, rawKey } of table) {
		const compiled = rawKey ? { key: pattern } : compileRoutePattern(pattern)
		const list = lists.get(compiled.key) ?? []

		// The raw asset routes are s3 origins on the deployed side.
		list.push({
			type: rawKey ? 's3' : 'lambda',
			domainName: `stack:${pattern}`,
			...('match' in compiled && compiled.match ? { match: compiled.match } : {}),
			...('params' in compiled && compiled.params ? { params: compiled.params } : {}),
		})

		lists.set(compiled.key, list)
	}

	const values = new Map([['$active', 'v1:1']])

	for (const [key, list] of lists) {
		// The deployment writes regex routes ahead of the plain wildcard,
		// exactly like the dev matcher sorts its lists.
		const sorted = list.toSorted((a, b) => Number(!a.match) - Number(!b.match))

		values.set(`v1:main:${key}`, JSON.stringify(sorted.length === 1 ? sorted[0] : sorted))
	}

	return values
}

const viewer = (values: Map<string, string>) => {
	const get = vi.fn(async (key: string, options?: { format?: string }) => {
		const value = values.get(key)

		if (value === undefined) {
			throw new Error(`Unknown key: ${key}`)
		}

		return options?.format === 'json' ? JSON.parse(value) : value
	})
	const cf = { kvs: () => ({ get }), updateRequestOrigin: vi.fn() }
	const code = getViewerRequestFunctionCode({ router: 'main' })

	// oxlint-disable-next-line no-implied-eval
	return new Function('cf', `${code.replace(/import cf from ?"cloudfront";/, '')}\nreturn handler;`)(cf) as (event: {
		request: ViewerRequest
	}) => Promise<ViewerRequest | { statusCode: number }>
}

const resolveDeployed = async (path: string, method = 'GET') => {
	const handler = viewer(storeValues())
	const result = await handler({ request: { uri: path, method, headers: {}, querystring: {} } })

	if (!('headers' in result)) {
		return undefined
	}

	const params: Record<string, string> = {}

	for (const [name, header] of Object.entries(result.headers)) {
		if (name.startsWith('x-param-')) {
			params[name.slice('x-param-'.length)] = decodeURIComponent(header.value)
		}
	}

	return { routeKey: result.headers['x-origin']!.value, params }
}

const resolveLocal = (path: string, method = 'GET') => {
	const result = compileRoutes(devRoutes)(path, method)

	return result ? { routeKey: result.routeKey, params: result.params } : undefined
}

describe('dev router route store matcher', () => {
	const cases: [string, string | undefined, Record<string, string>?][] = [
		['/', 'stack:/'],
		['/about', 'stack:/about'],
		['/about/', 'stack:/about'],
		['/favicon.png', 'stack:/favicon.png'],
		['/api/v1/things', 'stack:/api/*'],
		['/api/v1.2/users', 'stack:/api/*'],
		['/users/42', 'stack:/users/{id}', { id: '42' }],
		['/users/42/', 'stack:/users/{id}', { id: '42' }],
		['/users/42/posts/7', 'stack:/users/{id}/posts/{post}', { id: '42', post: '7' }],
		['/users/42/settings', 'stack:/users/*'],
		['/docs/getting-started', 'stack:/docs/*'],
		['/docs/app.js', 'stack:/docs/*.'],
		['/_app/immutable/chunk.js', 'stack:/_app/*.'],
		['/manifest.json', 'stack:/*'],
		['/unknown/path', 'stack:/*'],
	]

	it.each(cases)('should resolve %s like the deployed viewer function', async (path, routeKey, params = {}) => {
		const expected = routeKey ? { routeKey, params } : undefined

		expect(resolveLocal(path)).toEqual(expected)
		await expect(resolveDeployed(path)).resolves.toEqual(expected)
	})

	// The asset routes are s3 origins, which the viewer only serves for
	// GET & HEAD - a write falls through to the lambda routes.
	const writes: [string, string][] = [
		['/docs/app.js', 'stack:/docs/*'],
		['/_app/immutable/chunk.js', 'stack:/*'],
		['/users/42', 'stack:/users/{id}'],
	]

	it.each(writes)('should route a POST to %s past the asset routes like the viewer', async (path, routeKey) => {
		expect(resolveLocal(path, 'POST')?.routeKey).toBe(routeKey)
		expect((await resolveDeployed(path, 'POST'))?.routeKey).toBe(routeKey)
		expect(resolveLocal(path, 'HEAD')?.routeKey).toBe(resolveLocal(path)?.routeKey)
	})

	it('should return nothing without a catch-all route', () => {
		const match = compileRoutes(devRoutes.filter(route => route.pattern !== '/*'))

		expect(match('/unknown/path')).toBeUndefined()
		expect(match('/manifest.json')).toBeUndefined()
		expect(match('/about')).toMatchObject({ routeKey: 'stack:/about' })
	})

	it('should carry the proxy target & rewrite of a route', () => {
		const match = compileRoutes([
			{
				routerId: 'main',
				pattern: '/site/*',
				proxy: 'http://127.0.0.1:5173',
				rewrite: { regex: '^/site', to: '' },
			},
		])

		expect(match('/site/index.html')).toEqual({
			routeKey: undefined,
			proxy: 'http://127.0.0.1:5173',
			params: {},
			rewrite: { regex: '^/site', to: '' },
		})
	})
})

describe('dev router routed request', () => {
	it('should keep the host of a path that starts with two slashes', () => {
		const url = new URL('http://localhost:4610//other/path?x=1')
		const request = createRoutedRequest(new Request(url), { routeKey: 'api:route:x', params: {} }, url, '127.0.0.1')

		expect(request.url).toBe('http://localhost:4610//other/path?x=1')
	})

	it('should name the host & protocol the caller used, unless a proxy in front already did', () => {
		const url = new URL('http://localhost:4610/page')
		const route = { routeKey: 'api:route:x', params: {} }

		const direct = createRoutedRequest(new Request(url), route, url, '127.0.0.1')

		expect(direct.headers.get('x-forwarded-host')).toBe('localhost:4610')
		expect(direct.headers.get('x-forwarded-proto')).toBe('http')

		const tunnelled = createRoutedRequest(
			new Request(url, { headers: { 'x-forwarded-host': 'my.tunnel.dev', 'x-forwarded-proto': 'https' } }),
			route,
			url,
			'127.0.0.1'
		)

		expect(tunnelled.headers.get('x-forwarded-host')).toBe('my.tunnel.dev')
		expect(tunnelled.headers.get('x-forwarded-proto')).toBe('https')
	})
})

describe('dev router media event', () => {
	it("should hand an image or icon server the route's rewritten path, like its function url", () => {
		const match = compileRoutes([
			{
				routerId: 'main',
				pattern: '/img/*',
				routeKey: 'stack:image:photos',
				eventFunction: true,
				rewrite: { regex: '^/img/(.*)$', to: '/$1' },
			},
		])

		const url = new URL('http://localhost:4610/img/large/cat.webp')
		const route = match(url.pathname)!

		expect(route.eventFunction).toBe(true)
		expect(createMediaEvent(new Request(url), route, url)).toEqual({
			rawPath: '/large/cat.webp',
			headers: { 'x-awsless-route': 'stack:image:photos' },
			requestContext: { http: { method: 'GET' } },
		})
	})
})
