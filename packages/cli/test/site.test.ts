import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { findInputDeps, getMeta, resolveInputs } from '@terraforge/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build, BuildProps } from '../src/build'
import { findVersionFiles, planStaticRoutes } from '../src/feature/site/static-routes'
import { directories, setRoot } from '../src/util/path'
import { createTestApp, listResources } from './_kit'

const code = { file: { nocheck: './echo.ts' } }

describe('site ssr', () => {
	it('registers a plain ssr into the shared bundle', () => {
		const result = createTestApp({
			defaults: { router: { main: {} } },
			stacks: [
				{
					name: 'stack-1',
					sites: {
						web: { router: 'main', path: '/', ssr: { code } },
					},
				},
			],
		})
		result.ready()

		const metas = result.app.resources.map(getMeta)
		const lambda = metas.find(
			meta =>
				meta.type === 'aws_lambda_function' &&
				meta.input.functionName === 'test-app--stack-1--function--web-ssr'
		)

		expect(lambda).toBeUndefined()
	})

	it('deploys a sandboxed ssr as a web function of its own', () => {
		const result = createTestApp({
			defaults: { router: { main: {} } },
			stacks: [
				{
					name: 'stack-1',
					sites: {
						web: {
							router: 'main',
							path: '/',
							ssr: { code, timeout: '20 seconds', sandbox: { functions: ['stack-1:other'] } },
						},
					},
				},
			],
		})
		result.ready()

		const metas = result.app.resources.map(getMeta)
		const named = (type: string, name: string) => {
			return metas.find(meta => meta.type === type && meta.input.functionName === name)
		}

		// Never a lambda behind a function url again.
		expect(named('aws_lambda_function', 'test-app--stack-1--function--web-ssr')).toBeUndefined()
		expect(metas.some(meta => meta.type === 'function-deployment')).toBe(false)

		// A revision & an endpoint name their function by reference.
		const of = (type: string, name: string) => {
			return metas.find(
				meta =>
					meta.type === type &&
					findInputDeps(meta.input.functionName).includes(named('aws_lambdaweb_function', name)!)
			)
		}

		const revision = of('aws_lambdaweb_function_revision', 'test-app--stack-1--site--web')!
		const shared = of('aws_lambdaweb_function_revision', 'test-app--bundle--web')!
		const [service] = revision.input.serviceConfig

		expect(named('aws_lambdaweb_function', 'test-app--stack-1--site--web')).toBeDefined()
		expect(service.timeoutSeconds).toBe(20)
		expect(service.environmentVariables).toMatchObject({
			APP: 'test-app',
			AWS_LAMBDA_NODEJS_ENTRYPOINT: 'index.mjs',
			AWSLESS_WEB_FUNCTION_NAME: 'test-app--stack-1--site--web',
		})

		// A web function refuses an empty env value, which a sandbox without
		// configs sets: the sandbox's env is baked into the code archive.
		const proxy = named('aws_lambda_function', 'test-app--stack-1--sandbox-proxy--site-web')!

		expect(proxy).toBeDefined()

		expect(Object.values(service.environmentVariables)).not.toContain('')
		expect(service.environmentVariables.CONFIGS).toBeUndefined()
		expect(service.environmentVariables.SANDBOX_PROXY).toBeUndefined()

		// Its own code & role, on the app's one network connector.
		expect(findInputDeps(service.executionRoleArn)).not.toEqual(
			findInputDeps(shared.input.serviceConfig[0].executionRoleArn)
		)
		expect(findInputDeps(revision.input.buildConfig)).not.toEqual(findInputDeps(shared.input.buildConfig))
		expect(findInputDeps(service.egressNetworkConnectorArn)).toEqual(
			findInputDeps(shared.input.serviceConfig[0].egressNetworkConnectorArn)
		)
		expect(metas.filter(meta => meta.type === 'aws_lambdacore_network_connector')).toHaveLength(1)

		// Only the site's router may call its endpoint, and its route names it.
		const endpoint = of('aws_lambdaweb_function_endpoint', 'test-app--stack-1--site--web')!
		const policy = metas.find(
			meta => meta.type === 'aws_lambdaweb_resource_policy' && findInputDeps(meta.input.policy).includes(endpoint)
		)!

		expect(findInputDeps(policy.input.policy).map(dependency => dependency.type)).toContain(
			'aws_cloudfront_multitenant_distribution'
		)

		const routes = metas.find(meta => meta.type === 'route-deployment')!

		const ownEndpoint = metas.find(
			meta =>
				meta.type === 'web-function-deployment-endpoint' &&
				findInputDeps(meta.input.functionName).some(
					dep => dep.input.functionName === 'test-app--stack-1--site--web'
				)
		)!

		expect(findInputDeps(routes.input.routes)).toContain(ownEndpoint)
		expect(routes.config?.dependsOn?.map(getMeta)).toEqual(expect.arrayContaining([revision, policy]))
	})

	it('refuses the lambda settings a web function has none of', () => {
		const createWith = (ssr: object) => {
			return createTestApp({
				defaults: { router: { main: {} } },
				stacks: [{ name: 'stack-1', sites: { web: { router: 'main', path: '/', ssr: { code, ...ssr } } } }],
			})
		}

		for (const ssr of [{ memorySize: '512 MB' }, { runtime: 'nodejs22.x' }, { layers: ['sharp'] }]) {
			expect(() => createWith(ssr)).toThrow()
		}
	})
})

describe('site static files', () => {
	const previousRoot = directories.root
	let root: string

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), 'awsless-site-'))
		setRoot(root)

		await mkdir(join(root, 'static/images'), { recursive: true })
		await writeFile(join(root, 'static/index.html'), '<h1>Hello</h1>')
		await writeFile(join(root, 'static/images/logo.png'), Buffer.from([0x89, 0xff]))
	})

	afterAll(async () => {
		setRoot(previousRoot)
		await rm(root, { recursive: true, force: true })
	})

	const createSite = (props: { dev?: boolean } = {}) => {
		return createTestApp({
			dev: props.dev,
			defaults: { router: { main: {} } },
			stacks: [
				{
					name: 'stack-1',
					sites: {
						web: { router: 'main', path: '/', static: { nocheck: join(root, 'static') } },
					},
				},
			],
		})
	}

	// The same steps as a deploy: build, ready, and then resolve the version.
	const deploy = async () => {
		const { app, builders, ready } = createSite()
		const { type, name, builder } = builders.find(builder => builder.type === 'site-static')!
		const result = await build(type, name, builder, {} as BuildProps)

		ready()

		const [deployment] = listResources(app, 'site-deployment')

		return { cached: result?.cached, version: (await deployment!.input.version) as string }
	}

	it('should hash the files in a build step, so the deploy only reads the version', async () => {
		const first = await deploy()

		// Changing this value uploads every site again.
		expect(first).toStrictEqual({ cached: false, version: 'ff5e827bb08116b8836d2c57dffa0063566a8298' })
		expect(await deploy()).toStrictEqual({ cached: true, version: first.version })
	})

	it('should give a new version for every changed, added & renamed file', async () => {
		const versions = new Set([(await deploy()).version])

		// Both bytes are invalid text, so reading the file as text hides this change.
		await writeFile(join(root, 'static/images/logo.png'), Buffer.from([0x89, 0xfe]))
		versions.add((await deploy()).version)

		await writeFile(join(root, 'static/one.txt'), 'text')
		versions.add((await deploy()).version)

		await rm(join(root, 'static/one.txt'))
		await writeFile(join(root, 'static/two.txt'), 'text')
		versions.add((await deploy()).version)

		expect(versions.size).toBe(4)
	})

	it('should hash after every site build, because any of them can make the files', () => {
		const router = { router: 'main' }
		const { builders } = createTestApp({
			defaults: { router: { main: {} } },
			app: { layers: { sharp: { file: { nocheck: './sharp.zip' } } } },
			stacks: [
				{ name: 'stack-1', sites: { one: { ...router, path: '/one', static: { nocheck: './dist/one' } } } },
				{
					name: 'stack-2',
					sites: {
						two: { ...router, path: '/two', build: { command: 'build', cacheKey: { nocheck: './src' } } },
					},
				},
			],
		})

		const types = builders.map(builder => builder.type)

		expect(types.filter(type => ['site', 'site-static', 'layer', 'bundle'].includes(type))).toStrictEqual([
			'site',
			'layer',
			'site-static',
			'bundle',
		])
	})

	it('should not hash the files in the local dev environment', () => {
		const { builders } = createSite({ dev: true })

		expect(builders.some(builder => builder.type === 'site-static')).toBe(false)
	})
})

describe('site static routes', () => {
	it('should give root sites per asset dir routes so dotted paths can fall through to ssr', () => {
		const plan = planStaticRoutes(
			[
				'index.html',
				'blog/index.html',
				'llms',
				'favicon.png',
				'terms.pdf',
				'_app/immutable/chunk.js',
				'country/at.svg',
				'homescreen/icon-192.png',
			],
			'/'
		)

		expect(plan.files).toStrictEqual({
			'/': 'index.html',
			'/blog': 'blog/index.html',
			'/llms': 'llms',
			'/favicon.png': 'favicon.png',
			'/terms.pdf': 'terms.pdf',
		})
		expect(plan.dirs).toStrictEqual(['/_app/*.', '/country/*.', '/homescreen/*.'])
		expect(plan.catchAll).toBeUndefined()
	})

	it('should give files inside a dotted dir an exact route', () => {
		const plan = planStaticRoutes(['assets.v2/logo.svg'], '/')

		expect(plan.files).toStrictEqual({
			'/assets.v2/logo.svg': 'assets.v2/logo.svg',
		})
		expect(plan.dirs).toStrictEqual([])
	})

	it("should find SvelteKit's version files next to their immutable dir", () => {
		const files = [
			'_app/version.json',
			'_app/immutable/entry/start.js',
			'docs/app/version.json',
			'docs/app/immutable/entry/start.BxCJ9_2m.js',
			'assets/version.json',
			'assets/immutable/chunk.js',
			'api/version.json',
			'version.json',
		]

		expect(findVersionFiles(files)).toStrictEqual(['_app/version.json', 'docs/app/version.json'])
	})

	it('should keep the single catch-all for sites mounted on a sub path', () => {
		const plan = planStaticRoutes(['index.html', 'favicon.png', '_app/chunk.js'], '/docs')

		expect(plan.files).toStrictEqual({
			'/docs': 'index.html',
		})
		expect(plan.dirs).toStrictEqual([])
		expect(plan.catchAll).toBe('/docs/*.')
	})
})

describe('site version file', () => {
	const previousRoot = directories.root
	let root: string

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), 'awsless-site-version-'))
		setRoot(root)

		await mkdir(join(root, 'static/_app/immutable'), { recursive: true })
		await writeFile(join(root, 'static/_app/version.json'), '{"version":"1"}')
		await mkdir(join(root, 'static/_app/immutable/entry'), { recursive: true })
		await writeFile(join(root, 'static/_app/immutable/entry/start.js'), 'export {}')
	})

	afterAll(async () => {
		setRoot(previousRoot)
		await rm(root, { recursive: true, force: true })
	})

	it.each(['/', '/docs'])('should serve the version file of a site on %s from the live deployment', async path => {
		const { app, builders, ready } = createTestApp({
			defaults: { router: { main: {} } },
			stacks: [
				{
					name: 'stack-1',
					sites: { web: { router: 'main', path, static: { nocheck: join(root, 'static') } } },
				},
			],
		})
		const { type, name, builder } = builders.find(builder => builder.type === 'site-static')!

		await build(type, name, builder, {} as BuildProps)
		ready()

		// Stand in for the deploy, which fills in these outputs.
		for (const bucket of listResources(app, 'aws_s3_bucket')) {
			bucket.resolve({ bucketRegionalDomainName: 'assets.s3.amazonaws.com' })
		}

		const [deployment] = listResources(app, 'site-deployment')
		const version = (await deployment!.input.version) as string
		deployment!.resolve({ version })

		const [routeDeployment] = listResources(app, 'route-deployment')
		const rows = (await resolveInputs(routeDeployment!.input.routes)) as { key: string; value: string }[]
		const row = rows.find(row => row.key === `main:${join(path, '_app/version.json')}`)

		expect(JSON.parse(row!.value)).toMatchObject({
			type: 's3',
			live: true,
			rewrite: { to: `/site/stack-1/web/v-${version}/_app/version.json` },
		})
	})
})
