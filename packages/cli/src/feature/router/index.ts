import { createHash } from 'crypto'
import { days, seconds, toSeconds, years } from '@awsless/duration'
import { aws } from '@terraforge/aws'
import { DataSource, Group, Input, Output, Resource } from '@terraforge/core'
import { constantCase, kebabCase } from 'change-case'
import { ExpectedError, FileError } from '../../error.js'
import { defineFeature } from '../../feature.js'
import { RouteDeployment } from '../../formation/cloudfront-kvs.js'
import { FunctionDeployment } from '../../formation/lambda.js'
import { formatGlobalResourceName } from '../../util/name.js'
import { DEPLOYMENT_ID_HEADER, registerBundleFunction, ROUTE_HEADER } from '../bundle/util/index.js'
import { formatFullDomainName, getDomainNameById } from '../domain/util.js'
import { createStandaloneWebFunction, isStandaloneWebFunction } from '../function/util/index.js'
import { createDeploymentPin } from './deployment-pin.js'
import { createMaintenanceEntries, MAINTENANCE_TABLE_PREFIX } from './maintenance.js'
import { createPasswordAuth, LOGIN_PAGE, LOGIN_PAGE_METADATA, LOGIN_PATH } from './password-auth.js'
import { compileRoutePattern, formatPatternRouteKey } from './pattern.js'
import {
	assertRouteValueSize,
	createRouteStoreEntries,
	hasRoute,
	isEventFunctionRoute,
	isWebFunctionRoute,
	Route,
} from './route.js'
import { getViewerRequestFunctionCode, getViewerResponseFunctionCode } from './router-code.js'

// The error status codes CloudFront caches by itself.
const CACHED_ERROR_CODES = [400, 403, 404, 405, 414, 416, 500, 501, 502, 503, 504] as const

export const routerFeature = defineFeature({
	name: 'router',
	onApp(ctx) {
		const routers = Object.entries(ctx.appConfig.router ?? {})

		// Every router keeps its routes in its own store, so one router
		// can never crowd another out of the 5MB store cap.
		const routes: Record<string, Record<string, Route | Route[]>> = {}
		const routeDependencies: Record<string, Set<Resource | DataSource>> = {}
		const routeStores: Record<string, aws.cloudfront.KeyValueStore> = {}
		const routerGroups: Record<string, Group> = {}

		const distributionIds: Output<string>[] = []

		for (const [id, props] of routers) {
			const group = new Group(ctx.base, 'router', id)

			routerGroups[id] = group
			routes[id] = {}
			routeDependencies[id] = new Set()

			const name = formatGlobalResourceName({
				appName: ctx.app.name,
				resourceType: 'router',
				resourceName: id,
			})

			// ------------------------------------------------------------
			// Route Store

			const routeStore = new aws.cloudfront.KeyValueStore(
				group,
				'routes',
				{ name },
				{
					replaceOnChanges: ['name'],
					createBeforeReplace: true,
					import: ctx.import ? name : undefined,
				}
			)

			routeStores[id] = routeStore

			// ------------------------------------------------------------
			// Password Auth

			const passwordAuth = props.passwordAuth
				? createPasswordAuth({
						password: props.passwordAuth.password,
						sessionDuration: props.passwordAuth.sessionDuration,
						// The root domain lets every subdomain share the session.
						domain: props.domain ? getDomainNameById(ctx.appConfig, props.domain) : undefined,
					})
				: undefined

			const deploymentPin = createDeploymentPin({
				appId: ctx.appId,
				domain: props.domain ? getDomainNameById(ctx.appConfig, props.domain) : undefined,
			})

			// ------------------------------------------------------------
			// Router Pages

			// A page the router serves itself from the asset bucket, behind a reserved route.
			const publishPage = (
				logicalId: string,
				slug: string,
				html: string,
				metadata: Record<string, string>,
				route: string
			) => {
				const bucket = ctx.shared.get('asset', 'bucket')
				const version = createHash('sha1').update(html).digest('hex').slice(0, 10)
				const key = `router/${kebabCase(id)}/${slug}-${version}.html`

				const page = new aws.s3.BucketObject(
					group,
					logicalId,
					{
						bucket: bucket.name,
						key,
						content: html,
						contentType: 'text/html; charset=utf-8',
						metadata,
						// The page is served under the url the viewer asked for,
						// so only the edge may cache it, never the browser.
						cacheControl: 'public, max-age=0, s-maxage=31536000',
					},
					{
						replaceOnChanges: ['bucket', 'key'],
						// The old page must outlive the route switch, or viewers
						// get an s3 access denied during the deploy.
						createBeforeReplace: true,
					}
				)

				routes[id]![`${id}:${route}`] = {
					type: 's3',
					domainName: bucket.regionalDomainName,
					rewrite: { to: `/${key}` },
				}

				routeDependencies[id]!.add(page)
				routeDependencies[id]!.add(bucket.policy)
			}

			if (passwordAuth) {
				publishPage('login-page', 'login', LOGIN_PAGE, LOGIN_PAGE_METADATA, LOGIN_PATH)
			}

			const responseFunctionName = formatGlobalResourceName({
				appName: ctx.app.name,
				resourceType: 'router',
				resourceName: id,
				postfix: 'response',
			})

			// It sets the deployment pin, & the login page leaves s3 as a 200 & gets its real status on the way out.
			const responseFunction = new aws.cloudfront.Function(
				group,
				'response-function',
				{
					name: responseFunctionName,
					runtime: 'cloudfront-js-2.0',
					code: getViewerResponseFunctionCode({ deploymentPin }),
					publish: true,
				},
				{
					import: ctx.import ? responseFunctionName : undefined,
				}
			)

			// the function names are capped at 64 characters
			const cfFunction = new aws.cloudfront.Function(
				group,
				'function',
				{
					name,
					runtime: 'cloudfront-js-2.0',
					code: getViewerRequestFunctionCode({
						router: id,
						blockDirectAccess: !!props.domain,
						redirectWww: !!props.domain && props.redirectWww,
						passwordAuth,
						deploymentPin,
						traceSampleRate:
							typeof ctx.appConfig.tracing === 'object' ? ctx.appConfig.tracing.sampleRate : undefined,
					}),
					publish: true,
					keyValueStoreAssociations: [routeStore.arn],
				},
				{
					import: ctx.import ? name : undefined,
				}
			)

			// ------------------------------------------------------------
			// Add routes API

			ctx.shared.add('router', 'addRoutes', id, (newRoutes, options) => {
				const routerRoutes = routes[id]!

				for (const [key, route] of Object.entries(newRoutes)) {
					if (Object.hasOwn(routerRoutes, `${id}:${key}`)) {
						throw new ExpectedError(`Duplicate route key: ${key} in the "${id}" router`)
					}

					assertRouteValueSize(`${id}:${key}`, route)
					routerRoutes[`${id}:${key}`] = route
				}

				for (const dependency of options?.dependsOn ?? []) {
					routeDependencies[id]!.add(dependency)
				}
			})

			// ------------------------------------------------------------
			// Cache Policy

			const cache = new aws.cloudfront.CachePolicy(group, 'cache', {
				name,
				minTtl: toSeconds(seconds(0)),
				maxTtl: toSeconds(days(365)),
				defaultTtl: toSeconds(days(0)),
				parametersInCacheKeyAndForwardedToOrigin: {
					enableAcceptEncodingBrotli: true,
					enableAcceptEncodingGzip: true,
					cookiesConfig: {
						cookieBehavior: props.cache?.cookies ? 'whitelist' : 'none',
						cookies: {
							items: props.cache?.cookies,
						},
					},
					headersConfig: {
						headerBehavior: 'whitelist',
						headers: {
							items: [
								//
								...(props.cache?.headers ?? []),
								'x-origin',
								// host dependent SSR responses must be cached
								// per deployment url host
								'x-forwarded-host',
							],
						},
					},
					queryStringsConfig: {
						queryStringBehavior: props.cache?.queries ? 'whitelist' : 'none',
						queryStrings: {
							items: props.cache?.queries,
						},
					},
				},
			})

			// ------------------------------------------------------------
			// Origin Request Policy

			const originRequest = new aws.cloudfront.OriginRequestPolicy(group, 'request', {
				name,
				// Named headers leave the viewer's host out as well, and take the
				// two the router's function adds for a bundle's routing with them.
				headersConfig: props.originHeaders
					? {
							headerBehavior: 'whitelist',
							headers: {
								items: [...props.originHeaders, ROUTE_HEADER, DEPLOYMENT_ID_HEADER],
							},
						}
					: {
							headerBehavior: 'allExcept',
							headers: {
								items: ['host'],
							},
						},
				cookiesConfig: {
					cookieBehavior: 'all',
				},
				queryStringsConfig: {
					queryStringBehavior: 'all',
				},
			})

			// ------------------------------------------------------------
			// Response Headers Policy

			const responseHeaders = new aws.cloudfront.ResponseHeadersPolicy(group, 'response', {
				name,
				corsConfig: {
					originOverride: props.cors.override,
					accessControlMaxAgeSec: toSeconds(props.cors.maxAge),
					accessControlAllowHeaders: { items: props.cors.headers },
					accessControlAllowMethods: { items: props.cors.methods },
					accessControlAllowOrigins: { items: props.cors.origins },
					accessControlExposeHeaders: { items: props.cors.exposeHeaders },
					accessControlAllowCredentials: props.cors.credentials,
				},
				removeHeadersConfig: {
					// A web function answers with its own log stream & request
					// id, which name the function and its revision to any caller.
					items: [
						{ header: 'server' },
						{ header: 'lambda-web-logstream' },
						{ header: 'lambda-web-request-id' },
					],
				},
				securityHeadersConfig: {
					contentTypeOptions: {
						override: false,
					},
					frameOptions: {
						override: false,
						frameOption: 'SAMEORIGIN',
					},
					referrerPolicy: {
						override: false,
						referrerPolicy: 'same-origin',
					},
					strictTransportSecurity: {
						override: false,
						preload: true,
						accessControlMaxAgeSec: toSeconds(years(1)),
						includeSubdomains: true,
					},
					xssProtection: {
						override: false,
						modeBlock: true,
						protection: true,
					},
				},
			})

			const wafSettingsConfig = props.waf

			const wafRules: aws.wafv2.WebAclInput['rule'] = []

			const rateLimiter = wafSettingsConfig?.rateLimiter

			if (rateLimiter) {
				const { key, path, response } = rateLimiter

				wafRules.push({
					name: 'rateLimiter',
					priority: 3,
					statement: {
						rateBasedStatement: {
							limit: rateLimiter.limit,
							evaluationWindowSec: toSeconds(rateLimiter.window),
							...(key === 'ip'
								? { aggregateKeyType: 'IP' }
								: {
										aggregateKeyType: 'CUSTOM_KEYS',
										customKey: [
											{
												header: {
													name: key.header.toLowerCase(),
													textTransformation: [{ priority: 0, type: 'NONE' }],
												},
											},
										],
									}),
							...(path
								? {
										scopeDownStatement: {
											byteMatchStatement: {
												fieldToMatch: { uriPath: {} },
												positionalConstraint: 'EXACTLY',
												searchString: path,
												textTransformation: [{ priority: 0, type: 'NONE' }],
											},
										},
									}
								: {}),
						},
					},
					action: {
						block: response
							? {
									customResponse: {
										responseCode: response.status,
										customResponseBodyKey: 'rateLimiter',
										responseHeader: Object.entries(response.headers).map(([name, value]) => ({
											name,
											value,
										})),
									},
								}
							: {},
					},
					visibilityConfig: {
						// Samples keep every header of a limited request, secrets like API keys
						// and cookies included: the metrics count what the rule matched.
						sampledRequestsEnabled: false,
						cloudwatchMetricsEnabled: rateLimiter.visibility,
						metricName: `${name}-wafv2-rateLimiter`,
					},
				})
			}

			if (wafSettingsConfig?.botProtection) {
				wafRules.push({
					name: 'AWSManagedRulesBotControlRuleGroup',
					priority: 2,
					statement: {
						managedRuleGroupStatement: {
							name: 'AWSManagedRulesBotControlRuleSet',
							vendorName: 'AWS',
							managedRuleGroupConfigs: [
								{
									awsManagedRulesBotControlRuleSet: {
										inspectionLevel: wafSettingsConfig.botProtection.inspectionLevel,
									},
								},
							],
						},
					},
					overrideAction: {
						none: {},
					},
					visibilityConfig: {
						sampledRequestsEnabled: true,
						cloudwatchMetricsEnabled: wafSettingsConfig.botProtection.visibility,
						metricName: `${name}-wafv2-BotControlRuleSetMetric`,
					},
				})
			}

			if (wafSettingsConfig?.ddosProtection) {
				wafRules.push({
					name: 'AWSManagedRulesAntiDDoSRuleGroup',
					priority: 1,
					statement: {
						managedRuleGroupStatement: {
							name: 'AWSManagedRulesAntiDDoSRuleSet',
							vendorName: 'AWS',
							managedRuleGroupConfigs: [
								{
									awsManagedRulesAntiDdosRuleSet: {
										clientSideActionConfig: {
											challenge: {
												usageOfAction: 'ENABLED',
												sensitivity: wafSettingsConfig.ddosProtection.sensitivity.challenge,
												exemptUriRegularExpression: [
													{
														regexString: wafSettingsConfig.ddosProtection.exemptUriRegex,
													},
												],
											},
										},
										sensitivityToBlock: wafSettingsConfig.ddosProtection.sensitivity.block,
									},
								},
							],
						},
					},
					overrideAction: {
						none: {},
					},
					visibilityConfig: {
						sampledRequestsEnabled: true,
						cloudwatchMetricsEnabled: wafSettingsConfig.ddosProtection.visibility,
						metricName: `${name}-wafv2-AntiDDoSRuleSetMetric`,
					},
				})
			}

			let waf: aws.wafv2.WebAcl | undefined

			if (wafRules.length && wafSettingsConfig) {
				waf = new aws.wafv2.WebAcl(
					group,
					'waf',
					{
						name: `${name}-wafv2`,
						scope: 'CLOUDFRONT',
						defaultAction: {
							allow: {},
						},
						description: 'AWS Managed Rules Rule Set',
						rule: wafRules,
						customResponseBody: rateLimiter?.response
							? [
									{
										key: 'rateLimiter',
										content: rateLimiter.response.body,
										contentType: rateLimiter.response.contentType,
									},
								]
							: undefined,
						captchaConfig: {
							immunityTimeProperty: {
								immunityTime: toSeconds(wafSettingsConfig.captchaImmunityTime),
							},
						},
						challengeConfig: {
							immunityTimeProperty: {
								immunityTime: toSeconds(wafSettingsConfig.challengeImmunityTime),
							},
						},
						visibilityConfig: {
							sampledRequestsEnabled: false,
							cloudwatchMetricsEnabled: false,
							metricName: `${name}-wafv2-AWSManagedRulesWebACL`,
						},
					},
					// A web ACL for CloudFront only exists in us-east-1.
					{ provider: 'global-aws' }
				)
			}

			// ------------------------------------------------------------
			// CDN Distribution

			const defaultCacheBehavior = {
				compress: true,
				targetOriginId: 'default',
				functionAssociation: [
					{
						eventType: 'viewer-request',
						functionArn: cfFunction.arn,
					},
					{
						eventType: 'viewer-response',
						functionArn: responseFunction.arn,
					},
				],
				originRequestPolicyId: originRequest.id,
				cachePolicyId: cache.id,
				responseHeadersPolicyId: responseHeaders.id,
				viewerProtocolPolicy: 'redirect-to-https',
				allowedMethods: [
					{
						items: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'OPTIONS', 'DELETE'],
						cachedMethods: ['GET', 'HEAD'],
					},
				],
			}

			const distribution = new aws.cloudfront.MultitenantDistribution(group, 'distribution', {
				tags: {
					name,
				},
				comment: name,
				enabled: true,
				viewerCertificate: [{ cloudfrontDefaultCertificate: true }],
				// A copy of the default behavior, as the provider can't take a distribution's last
				// behavior away: given none, it keeps the old ones (terraform-provider-aws 6.72.0).
				cacheBehavior: [{ ...defaultCacheBehavior, pathPattern: '/*' }],
				origin: [
					{
						id: 'default',
						domainName: 'placeholder.awsless.dev',
						customOriginConfig: [
							{
								httpPort: 80,
								httpsPort: 443,
								originProtocolPolicy: 'http-only',
								originReadTimeout: 20,
								originSslProtocols: ['TLSv1.2'],
							},
						],
					},
				],
				// CloudFront keeps an origin's error for 10 seconds by default, under a cache key
				// without the query or the caller's credentials. Only the codes `errors` names get
				// an entry: a list with a caching time for every code was refused by CloudFront for
				// a multi-tenant distribution ("list of custom error responses ... not valid").
				customErrorResponse: CACHED_ERROR_CODES.flatMap(errorCode => {
					const item = props.errors?.[errorCode]

					if (item === undefined) {
						return []
					}

					if (typeof item === 'string') {
						return [
							{
								errorCode,
								errorCachingMinTtl: undefined,
								responseCode: errorCode.toString(),
								responsePagePath: item,
							},
						]
					}

					return [
						{
							errorCode,
							errorCachingMinTtl: item.minTTL ? toSeconds(item.minTTL) : undefined,
							// CloudFront takes a response code only with a page to answer.
							responseCode: item.path ? (item.statusCode?.toString() ?? errorCode.toString()) : undefined,
							responsePagePath: item.path,
						},
					]
				}),

				restrictions: [
					{
						geoRestriction: [
							{
								restrictionType: props.geoRestrictions.length > 0 ? 'blacklist' : 'none',
								items: props.geoRestrictions,
							},
						],
					},
				],
				defaultCacheBehavior: [defaultCacheBehavior],
				webAclId: waf?.arn,
			})

			ctx.shared.add('router', 'id', id, distribution.id)
			distributionIds.push(distribution.id)

			// ------------------------------------------------------------
			// Link to Route53

			if (props.domain) {
				const domainName = formatFullDomainName(ctx.appConfig, props.domain, props.subDomain)
				const wwwDomainName = props.redirectWww ? `www.${domainName}` : undefined
				const certificateArn = ctx.shared.entry('domain', `global-certificate-arn`, props.domain)
				const zoneId = ctx.shared.entry('domain', 'zone-id', props.domain)

				const connectionGroup = new aws.cloudfront.ConnectionGroup(group, 'connection-group', {
					name,
					ipv6Enabled: props.ipv6,
				})

				new aws.cloudfront.DistributionTenant(group, `tenant`, {
					name,
					enabled: true,
					distributionId: distribution.id,
					connectionGroupId: connectionGroup.id,
					domain: [
						//
						{ domain: domainName },
						...(wwwDomainName ? [{ domain: wwwDomainName }] : []),
					],
					customizations: [{ certificate: [{ arn: certificateArn }] }],
				})

				for (const [recordId, recordName] of [
					['record', domainName],
					...(wwwDomainName ? [['www-record', wwwDomainName]] : []),
				] as const) {
					new aws.route53.Record(
						group,
						recordId,
						{
							zoneId,
							type: 'A',
							name: recordName,
							alias: {
								name: connectionGroup.routingEndpoint,
								zoneId: 'Z2FDTNDATAQYW2',
								evaluateTargetHealth: false,
							},
						},
						{
							replaceOnChanges: ['name', 'type', 'zoneId', 'alias'],
						}
					)

					if (props.ipv6) {
						new aws.route53.Record(
							group,
							`${recordId}-ipv6`,
							{
								zoneId,
								type: 'AAAA',
								name: recordName,
								alias: {
									name: connectionGroup.routingEndpoint,
									zoneId: 'Z2FDTNDATAQYW2',
									evaluateTargetHealth: false,
								},
							},
							{
								replaceOnChanges: ['name', 'type', 'zoneId', 'alias'],
							}
						)
					}
				}

				ctx.bind(`ROUTER_${constantCase(id)}_ENDPOINT`, domainName)
				ctx.shared.add('router', 'endpoint', id, domainName)
			}
		}

		if (routers.length > 0) {
			ctx.onReadyLast(() => {
				const bundle = ctx.shared.get('bundle', 'main')
				const eventFunction = ctx.shared.get('bundle', 'event-function')
				const webFunction = ctx.shared.get('bundle', 'web-function')

				// The event function's url for the routes that need its layers, one
				// per deployment for its route table. It sits in a group of the app's
				// own, so renaming a router can't recreate it.
				let eventFunctionUrlHost: Input<string> | undefined
				const eventFunctionDependencies: Resource[] = []

				if (routers.some(([id]) => hasRoute(routes[id]!, isEventFunctionRoute))) {
					const deployment = new FunctionDeployment(
						new Group(ctx.base, 'router', 'shared'),
						'function-deployment',
						{
							functionName: eventFunction.lambda.functionName,
							id: ctx.deploymentId ?? 'local-0',
							sourceArns: distributionIds.map(distributionId =>
								distributionId.pipe(id => `arn:aws:cloudfront::${ctx.accountId}:distribution/${id}`)
							),
						},
						{
							dependsOn: [eventFunction.deployment],
						}
					)

					eventFunctionUrlHost = deployment.url.pipe(url => url.split('/')[2]!)
					eventFunctionDependencies.push(bundle.policy, eventFunction.alias, deployment)
				}

				for (const [id, props] of routers) {
					const dependencies = routeDependencies[id]!
					const hasWebFunctionRoutes = hasRoute(routes[id]!, isWebFunctionRoute)

					// Only routers that route into the bundle wait until CloudFront may call it.
					if (hasWebFunctionRoutes) {
						dependencies.add(bundle.policy)
						dependencies.add(webFunction.revision)
						dependencies.add(webFunction.endpoint)
						dependencies.add(webFunction.policy)
					}

					if (hasRoute(routes[id]!, isEventFunctionRoute)) {
						for (const dependency of eventFunctionDependencies) {
							dependencies.add(dependency)
						}
					}

					new RouteDeployment(
						routerGroups[id]!,
						'deployment',
						{
							// non-deploy commands build the graph but never apply it
							deploymentId: ctx.deploymentId ?? 'local-0',
							storeArn: routeStores[id]!.arn,
							functionVersion: eventFunction.lambda.version,
							// Maintenance is a property of the route table, so it starts & ends
							// when the table is promoted instead of when a function propagates.
							...(props.maintenance ? { tablePrefix: MAINTENANCE_TABLE_PREFIX } : {}),
							routes: $resolve(
								[
									routes[id]!,
									hasWebFunctionRoutes ? webFunction.endpoint.domainName : undefined,
									eventFunctionUrlHost,
								],
								(routes, webFunctionDomainName, eventFunctionUrlHost) => {
									// A bundle route's origin, with the deployment that wrote it:
									// the cache key, so a deploy serves fresh responses.
									const withOrigin = (route: Route): Route => {
										// A handler with a web function of its own names its endpoint itself.
										if (isWebFunctionRoute(route)) {
											return {
												...route,
												domainName: route.domainName ?? webFunctionDomainName,
												deploymentId: ctx.deploymentId ?? 'local-0',
											}
										}

										return isEventFunctionRoute(route)
											? { ...route, domainName: eventFunctionUrlHost }
											: route
									}

									return [
										...Object.entries(routes).flatMap(([key, route]) =>
											createRouteStoreEntries(
												key,
												Array.isArray(route) ? route.map(withOrigin) : withOrigin(route)
											)
										),
										...(props.maintenance ? createMaintenanceEntries(id) : []),
									]
								}
							),
						},
						{
							dependsOn: Array.from(dependencies),
						}
					)
				}
			})
		}
	},
	onStack(ctx) {
		for (const [id, patterns] of Object.entries(ctx.stackConfig.routes ?? {})) {
			if (!ctx.appConfig.router?.[id]) {
				throw new FileError(ctx.stackConfig.file, `Router "${id}" is not defined on the app level.`)
			}

			const addRoutes = ctx.shared.entry('router', 'addRoutes', id)
			const grouped: Record<string, Route[]> = {}
			const dependsOn: Resource[] = []

			for (const [pattern, props] of Object.entries(patterns)) {
				const compiled = compileRoutePattern(pattern)
				const routeKey = formatPatternRouteKey(ctx.stack.name, pattern)

				// A config of its own deploys the route as a web function of its
				// own; locally every route runs in the one bundle worker.
				const webFunction =
					isStandaloneWebFunction(props) && !ctx.dev
						? createStandaloneWebFunction(ctx, {
								kind: 'route',
								id: routeKey.split(':')[2]!,
								routeKey,
								router: id,
								local: props,
							})
						: undefined

				if (webFunction) {
					dependsOn.push(webFunction.revision, webFunction.endpoint, webFunction.policy)
				} else {
					registerBundleFunction(ctx, routeKey, props)
				}

				grouped[compiled.key] ??= []
				grouped[compiled.key]!.push({
					type: 'web-function',
					forwardHost: true,
					urlEncodedQueryString: true,
					match: compiled.match,
					params: compiled.params,
					domainName: webFunction?.endpoint.domainName,
					requestHeaders: {
						[ROUTE_HEADER]: routeKey,
					},
				})
			}

			// Patterns that share a route key match in order of definition,
			// with the basic wildcard route last.
			const merged: Record<string, Route | Route[]> = {}

			for (const [key, list] of Object.entries(grouped)) {
				if (list.length === 1) {
					merged[key] = list[0]!
				} else {
					merged[key] = [...list.filter(route => route.match), ...list.filter(route => !route.match)]
				}
			}

			addRoutes(merged, { dependsOn })
		}
	},
	onDev(ctx) {
		// Register every route pattern on the local dev router with the
		// same route key derivation as the deployed route store.
		for (const stackConfig of ctx.stackConfigs) {
			for (const [id, patterns] of Object.entries(stackConfig.routes ?? {})) {
				for (const pattern of Object.keys(patterns)) {
					ctx.addRoute({
						routerId: id,
						pattern,
						routeKey: formatPatternRouteKey(stackConfig.name, pattern),
					})
				}
			}
		}
	},
})
