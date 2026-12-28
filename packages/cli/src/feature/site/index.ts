import { existsSync } from 'fs'
import { readFile } from 'fs/promises'
import { dirname, join } from 'path'
import { Group } from '@terraforge/core'
import { getBuildPath } from '../../build/index.js'
import { ExpectedError } from '../../error.js'
import { defineFeature } from '../../feature.js'
import { SiteDeployment } from '../../formation/s3.js'
import { getCredentials } from '../../util/aws.js'
import { formatByteSize } from '../../util/byte-size.js'
import { generateCacheKey } from '../../util/cache.js'
import { formatLocalResourceName } from '../../util/name.js'
import { directories } from '../../util/path.js'
import { getFeatureFolder } from '../asset/index.js'
import { formatRouteKey, registerBundleFunction, ROUTE_HEADER } from '../bundle/util/index.js'
import { createStandaloneWebFunction, isStandaloneWebFunction } from '../function/util/index.js'
import { Route } from '../router/route.js'
import {
	ASSET_DIR_ENV,
	createSiteBuildId,
	formatSiteAssetDir,
	formatSiteAssetRewrite,
	getSiteAssetPrefix,
} from './asset-dir.js'
import { binPath, siteOnDev } from './dev.js'
import { hashStaticFiles, listStaticFiles } from './static-files.js'
import { planStaticRoutes } from './static-routes.js'

const readBuildId = async (name: string) => {
	try {
		return (await readFile(getBuildPath('site', name, 'BUILD_ID'), 'utf8')).trim()
	} catch {
		return
	}
}

export const siteFeature = defineFeature({
	name: 'site',
	onDev: siteOnDev,
	onStack(ctx) {
		for (const [id, props] of Object.entries(ctx.stackConfig.sites ?? {})) {
			const group = new Group(ctx.stack, 'site', id)

			const name = formatLocalResourceName({
				appName: ctx.app.name,
				stackName: ctx.stack.name,
				resourceType: 'site',
				resourceName: id,
			})

			const addRoutes = ctx.shared.entry('router', 'addRoutes', props.router)
			const routeKey = props.path.endsWith('/') ? `${props.path}*` : `${props.path}/*`
			const assetPrefix = getSiteAssetPrefix(ctx.stack.name, id)

			// ------------------------------------------------------------
			// Build your site

			// A site with a dev command is fully served by its own dev
			// server locally, so the local dev environment never needs its
			// build output & skips the (expensive) build entirely.
			if (props.build && !(ctx.dev && props.dev)) {
				const buildProps = props.build
				ctx.registerBuild('site', name, async build => {
					const fingerprint = await generateCacheKey(buildProps.cacheKey)

					return build(fingerprint, async write => {
						const buildId = createSiteBuildId()
						const credentialProvider = await getCredentials(ctx.appConfig.profile)
						const credentials = await credentialProvider()

						const cwd = join(directories.root, dirname(ctx.stackConfig.file))
						const env: Record<string, string | undefined> = {
							...process.env,

							// Resolve bins from every ancestor node_modules/.bin, like npm scripts do.
							PATH: binPath(cwd),

							// Never inherit NODE_ENV=test from an in-process test run, it would flip the Config proxy into mock mode mid-build.
							NODE_ENV: 'production',

							// The build reads configs & resources through the same
							// runtime as the handlers, with the deployer's credentials.
							APP: ctx.appConfig.name,
							AWS_REGION: ctx.appConfig.region,
							AWS_ACCOUNT_ID: ctx.accountId,
							AWS_ACCESS_KEY_ID: credentials.accessKeyId,
							AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
							AWS_SESSION_TOKEN: credentials.sessionToken,

							[ASSET_DIR_ENV]: formatSiteAssetDir(assetPrefix, buildId),
						}

						// Vitest stamps these on the whole CLI process during
						// in-process test runs; a build inheriting them would
						// flip the runtime into test mode.
						delete env.TEST
						delete env.VITEST

						// Announce the config names for just the site build.

						const configs = props.build?.configs ?? []

						if (configs.length > 0) {
							env.CONFIGS = configs.join(',')
						}

						const instance = Bun.spawn(buildProps.command.split(' '), {
							cwd,
							env,
							stdout: 'pipe',
							stderr: 'pipe',
						})

						// Read stdout & stderr while the build runs, otherwise
						// the build hangs once its output fills the pipe buffer.
						const [output, errors] = await Promise.all([
							new Response(instance.stdout).text(),
							new Response(instance.stderr).text(),
							instance.exited,
						])

						// A killed build reports a null exit code.
						if (instance.exitCode !== 0) {
							const reason = instance.signalCode ? ` (${instance.signalCode})` : ''

							throw new ExpectedError(
								`Site build failed${reason}:\n${(errors.trim() || output.trim()).slice(-2000)}`
							)
						}

						await write('HASH', fingerprint)
						await write('BUILD_ID', buildId)

						return {
							size: 'n/a',
						}
					})
				})
			}

			// ------------------------------------------------------------
			// Server Side Rendering

			if (props.ssr && ctx.dev && props.dev) {
				// The site dev server renders ssr itself locally, so the ssr
				// handler stays out of the local dev bundle - often the
				// biggest part of the bundle build.
			} else if (props.ssr && isStandaloneWebFunction(props.ssr) && !ctx.dev) {
				// A config of its own deploys the ssr as a web function of its
				// own, which the router reaches like the shared one.
				const bundleRouteKey = formatRouteKey(ctx.stack.name, 'site', id)
				const webFunction = createStandaloneWebFunction(ctx, {
					kind: 'site',
					id,
					routeKey: bundleRouteKey,
					router: props.router,
					local: props.ssr,
				})

				addRoutes(
					{
						[routeKey]: {
							type: 'web-function',
							forwardHost: true,
							urlEncodedQueryString: true,
							domainName: webFunction.endpoint.domainName,
							requestHeaders: {
								[ROUTE_HEADER]: bundleRouteKey,
							},
						},
					},
					{ dependsOn: [webFunction.revision, webFunction.endpoint, webFunction.policy] }
				)
			} else if (props.ssr) {
				const ssr = props.ssr
				const bundleRouteKey = formatRouteKey(ctx.stack.name, 'site', id)

				registerBundleFunction(ctx, bundleRouteKey, ssr)

				addRoutes({
					[routeKey]: {
						type: 'web-function',
						forwardHost: true,
						urlEncodedQueryString: true,

						// The custom route header tells the bundle which site to render.
						requestHeaders: {
							[ROUTE_HEADER]: bundleRouteKey,
						},
					},
				})
			}

			// ------------------------------------------------------------
			// Static Assets

			if (props.static) {
				const staticDir = props.static
				const bucket = ctx.shared.get('asset', 'bucket')
				const folder = getFeatureFolder('site', ctx.stack.name, id)

				// ------------------------------------------------------------
				// Hash the static files

				// A deploy only gets a few seconds to resolve a version, which is
				// too short for a big site. Nothing is uploaded locally.
				// Any site build can make the files, so it runs after all of them.
				if (!ctx.dev) {
					ctx.registerBuild(
						'site-static',
						name,
						async build => {
							// A build that put its files in its asset dir names its own
							// folder, since that's the folder its urls point at.
							const buildId = props.build ? await readBuildId(name) : undefined

							if (buildId && existsSync(join(staticDir, formatSiteAssetDir(assetPrefix, buildId)))) {
								return build(buildId, async write => {
									await write('HASH', buildId)

									return {
										size: 'n/a',
									}
								})
							}

							const { hash, size } = await hashStaticFiles(staticDir)

							return build(hash, async write => {
								await write('HASH', hash)

								return {
									size: formatByteSize(size),
								}
							})
						},
						{ order: 1 }
					)
				}

				// ------------------------------------------------------------
				// Get all static files

				ctx.onReady(() => {
					if (typeof props.static === 'string') {
						const files = listStaticFiles(staticDir)
						const version = $file(getBuildPath('site-static', name, 'HASH'))
						const deployment = new SiteDeployment(group, 'deployment', {
							bucket: bucket.name,
							prefix: folder,
							source: staticDir,
							version,
						})

						const staticRoutes: Record<string, Route | Route[]> = {}
						const plan = planStaticRoutes(files, props.path)

						// The same in every deployment, so any of them serves any build's files.
						const buildRewrite = formatSiteAssetRewrite({
							sitePath: props.path,
							prefix: assetPrefix,
							folder,
						})
						const buildRoute: Route = {
							type: 's3',
							domainName: bucket.regionalDomainName,
							rewrite: buildRewrite,
						}

						for (const [routeFileKey, file] of Object.entries(plan.files)) {
							staticRoutes[routeFileKey] = {
								type: 's3',
								domainName: bucket.regionalDomainName,
								rewrite: { to: $interpolate`/${folder}v-${deployment.version}/${file}` },
							}
						}

						const pathPattern = props.path === '/' ? '' : props.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
						const assetRoute: Route = {
							type: 's3',
							domainName: bucket.regionalDomainName,
							rewrite: {
								regex: `^${pathPattern}/?(.*)$`,
								to: $interpolate`/${folder}v-${deployment.version}/$1`,
							},
						}

						const buildRouteKey = join(props.path, assetPrefix, '*')

						for (const routeDirKey of plan.dirs) {
							// The build's own dir only holds the live build, the build route has them all.
							if (props.build && routeDirKey === `${buildRouteKey}.`) {
								continue
							}

							staticRoutes[routeDirKey] = assetRoute
						}

						if (plan.catchAll) {
							staticRoutes[plan.catchAll] = props.build
								? [{ ...buildRoute, match: buildRewrite.regex }, assetRoute]
								: assetRoute
						} else if (props.build) {
							staticRoutes[buildRouteKey] = buildRoute
						}

						addRoutes(staticRoutes, { dependsOn: [deployment, bucket.policy] })
					}
				})
			}
		}
	},
})
