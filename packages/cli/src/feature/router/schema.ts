import { days, minutes, parse } from '@awsless/duration'
import { z } from 'zod'
import { durationMax, durationMin, DurationSchema } from '../../config/schema/duration.js'
import { ResourceIdSchema } from '../../config/schema/resource-id.js'
import { WebFunctionSchema } from '../function/schema.js'
import { compileRoutePattern } from './pattern.js'

const ErrorResponsePathSchema = z
	.string()
	.describe(
		[
			'The path to the custom error page that you want to return to the viewer when your origin returns the HTTP status code specified.',
			'- We recommend that you store custom error pages in an Amazon S3 bucket.',
			"If you store custom error pages on an HTTP server and the server starts to return 5xx errors, CloudFront can't get the files that you want to return to viewers because the origin server is unavailable.",
		].join('\n')
	)

const StatusCodeSchema = z
	.number()
	.int()
	.positive()
	.optional()
	.describe(
		[
			'The HTTP status code that you want CloudFront to return to the viewer along with the custom error page.',
			'There are a variety of reasons that you might want CloudFront to return a status code different from the status code that your origin returned to CloudFront, for example:',
			'- Some Internet devices (some firewalls and corporate proxies, for example) intercept HTTP 4xx and 5xx and prevent the response from being returned to the viewer.',
			"If you substitute 200, the response typically won't be intercepted.",
			`- If you don't care about distinguishing among different client errors or server errors, you can specify 400 or 500 as the ResponseCode for all 4xx or 5xx errors.`,
			`- You might want to return a 200 status code (OK) and static website so your customers don't know that your website is down.`,
		].join('\n')
	)

const MinTTLSchema = DurationSchema.describe(
	'The minimum amount of time, that you want to cache the error response. When this time period has elapsed, CloudFront queries your origin to see whether the problem that caused the error has been resolved and the requested object is now available.'
)

const ErrorResponseSchema = z
	.union([
		ErrorResponsePathSchema,
		z.object({
			path: ErrorResponsePathSchema.optional(),
			statusCode: StatusCodeSchema.optional(),
			minTTL: MinTTLSchema.optional(),
		}),
	])
	.optional()

// The route matcher only probes single segment mounts, and treats a dotted
// first segment as a file at the root.
export const RouteSchema = z
	.string()
	.regex(/^\//, 'Route must start with a slash (/)')
	.regex(/^\/([^/*.]+)?$/, 'Router paths mount a single segment without dots, like "/api".')

export const RoutesSchema = z
	.record(
		ResourceIdSchema.describe('The router id to add your routes to.'),
		z
			.record(z.string().regex(/^\//, 'Route must start with a slash (/)'), WebFunctionSchema)
			.superRefine((routes, ctx) => {
				for (const pattern of Object.keys(routes)) {
					try {
						compileRoutePattern(pattern)
					} catch (error) {
						ctx.addIssue({
							code: z.ZodIssueCode.custom,
							path: [pattern],
							message: error instanceof Error ? error.message : `Invalid route pattern: ${pattern}`,
						})
					}
				}
			})
			.describe(
				[
					'Define the routes and the lambda function that should handle them.',
					'Routes can be an exact path like "/sitemap.xml", a wildcard like "/sitemap/*", or contain params like "/sitemap/{locale}/{page}.xml".',
					'Param values are passed to the function as "x-param-[NAME]" request headers.',
				].join('\n')
			)
	)
	.optional()
	.describe('Add routes to your global Router that link a path pattern to a lambda function.')

const VisibilitySchema = z.boolean().default(false).describe('Whether to enable CloudWatch metrics for the WAF rule.')

const WafSettingsSchema = z
	.object({
		rateLimiter: z
			.object({
				limit: z
					.number()
					.min(10)
					.max(2_000_000_000)
					.default(10)
					.describe(
						'The limit on requests during the specified evaluation window for a single aggregation instance for the rate-based rule.'
					),
				window: z
					.union([
						z.literal('1 minute'),
						z.literal('2 minutes'),
						z.literal('5 minutes'),
						z.literal('10 minutes'),
					])
					.default('5 minutes')
					.transform(v => parse(v))
					.describe(
						'The amount of time, in seconds, that AWS WAF should include in its request counts, looking back from the current time.'
					),
				key: z
					.union([z.literal('ip'), z.object({ header: z.string().min(1) })])
					.default('ip')
					.describe(
						"What the requests are counted by: the caller's ip, or the value of a header (like an API key header). Requests without the header aren't counted."
					),
				path: z
					.string()
					.startsWith('/')
					.optional()
					.describe('Only count requests to this exact path. All paths by default.'),
				response: z
					.object({
						status: z.number().int().min(200).max(599).describe('The status code of the answer.'),
						body: z.string().max(4096).describe('The body of the answer.'),
						contentType: z
							.enum(['json', 'text', 'html'])
							.default('json')
							.transform(v => ({ json: 'APPLICATION_JSON', text: 'TEXT_PLAIN', html: 'TEXT_HTML' })[v])
							.describe('The content type of the body.'),
						headers: z
							.record(z.string(), z.string())
							.default({})
							.describe('Extra headers on the answer.'),
					})
					.optional()
					.describe("The answer to a limited request. WAF's own 403 by default."),
				visibility: VisibilitySchema,
			})
			.optional()
			.describe(
				'A rate-based rule counts incoming requests and rate limits requests when they are coming at too fast a rate.'
			),
		ddosProtection: z
			.object({
				sensitivity: z.object({
					challenge: z
						.enum(['low', 'medium', 'high'])
						.default('low')
						.transform(v => v.toUpperCase())
						.describe('The sensitivity level for challenge requests.'),
					block: z
						.enum(['low', 'medium', 'high'])
						.default('low')
						.transform(v => v.toUpperCase())
						.describe('The sensitivity level for block requests.'),
				}),
				exemptUriRegex: z.string().default('^$'),
				visibility: VisibilitySchema,
			})
			.optional()
			.describe(
				'Provides protection against DDoS attacks targeting the application layer, also known as Layer 7 attacks. Uses 50 WCU.'
			),
		botProtection: z
			.object({
				inspectionLevel: z
					.enum(['common', 'targeted'])
					.default('common')
					.transform(v => v.toUpperCase()),
				visibility: VisibilitySchema,
			})
			.optional()
			.describe(
				'Provides protection against automated bots that can consume excess resources, skew business metrics, cause downtime, or perform malicious activities. Bot Control provides additional visibility through Amazon CloudWatch and generates labels that you can use to control bot traffic to your applications. Uses 50 WCU.'
			),
		captchaImmunityTime: DurationSchema.refine(durationMin(minutes(1)), 'Minimum timeout duration is 1 minute')
			.refine(durationMax(days(3)), 'Maximum timeout duration is 3 days')
			.prefault('5 minutes')
			.describe(
				'The amount of time that a CAPTCHA timestamp is considered valid by AWS WAF. The default setting is 5 minutes.'
			),
		challengeImmunityTime: DurationSchema.refine(durationMin(minutes(1)), 'Minimum timeout duration is 1 minute')
			.refine(durationMax(days(3)), 'Maximum timeout duration is 3 days')
			.prefault('5 minutes')
			.describe(
				'The amount of time that a challenge timestamp is considered valid by AWS WAF. The default setting is 5 minutes.'
			),
	})
	.describe(
		"WAF settings for the router. Each rule consumes Web ACL capacity units (WCUs). The total WCUs for a web ACL can't exceed 5000. Using over 1500 WCUs affects your costs."
	)

export const RouterDefaultSchema = z
	.record(
		ResourceIdSchema,
		z
			.object({
				domain: ResourceIdSchema.describe('The domain id to link your Router.').optional(),
				subDomain: z.string().optional(),

				redirectWww: z
					.boolean()
					.default(false)
					.describe('Redirect all www subdomain requests to your root domain.'),

				ipv6: z
					.boolean()
					.default(true)
					.describe(
						'Enable IPv6 on the CloudFront connection group and publish AAAA DNS records. Set to false for an IPv4-only endpoint.'
					),

				originHeaders: z
					.array(z.string().regex(/^[a-z0-9-]+$/, 'A header name is lowercase letters, digits and dashes.'))
					.min(1)
					.max(8)
					.refine(names => new Set(names).size === names.length, 'A header is named once.')
					.refine(
						names => !names.some(name => name === 'host' || /^x-(awsless|param)-/.test(name)),
						`The viewer's host breaks a Lambda origin, and the router's own headers are added for you.`
					)
					.optional()
					.describe(
						[
							'The request headers the routes receive, by name: the viewer\'s own, like "origin" and "user-agent", and the ones CloudFront adds, like "cloudfront-viewer-address".',
							'It is the only way to a header CloudFront adds on request, like "cloudfront-viewer-ja4-fingerprint".',
							'Without it the routes get every viewer header but the host, and the viewer location and device headers of CloudFront.',
							'With it they get these alone, so such a router loses route params, the viewer\'s authorization header, the trace sampling rate, websockets and rpc\'s viewer facts, unless their headers are named.',
							'CloudFront takes 10 a router, of which the router keeps 2 for its own routing.',
						].join('\n')
					),

				waf: WafSettingsSchema.optional(),

				geoRestrictions: z
					.array(z.string().length(2).toUpperCase())
					.default([])
					.describe('Specifies a blacklist of countries that should be blocked.'),

				errors: z
					.object({
						400: ErrorResponseSchema.describe('Customize a `400 Bad Request` response.'),
						403: ErrorResponseSchema.describe('Customize a `403 Forbidden` response.'),
						404: ErrorResponseSchema.describe('Customize a `404 Not Found` response.'),
						405: ErrorResponseSchema.describe('Customize a `405 Method Not Allowed` response.'),
						414: ErrorResponseSchema.describe('Customize a `414 Request-URI` response.'),
						416: ErrorResponseSchema.describe('Customize a `416 Range Not` response.'),
						500: ErrorResponseSchema.describe('Customize a `500 Internal Server` response.'),
						501: ErrorResponseSchema.describe('Customize a `501 Not Implemented` response.'),
						502: ErrorResponseSchema.describe('Customize a `502 Bad Gateway` response.'),
						503: ErrorResponseSchema.describe('Customize a `503 Service Unavailable` response.'),
						504: ErrorResponseSchema.describe('Customize a `504 Gateway Timeout` response.'),
					})
					.optional()
					.describe('Customize the error responses for specific HTTP status codes.'),

				cors: z
					.object({
						override: z.boolean().default(false),
						maxAge: DurationSchema.prefault('365 days'),
						exposeHeaders: z.string().array().default(['*']),
						credentials: z.boolean().default(false),
						headers: z.string().array().default(['*']),
						origins: z.string().array().default(['*']),
						methods: z
							.enum(['GET', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'ALL'])
							.array()
							.default(['ALL']),
					})
					.prefault({})
					.describe('Specify the cors headers.'),

				maintenance: z
					.boolean()
					.default(false)
					.describe(
						'Take the router offline: every request gets a maintenance page with a 503 status until the flag is turned off again.'
					),

				passwordAuth: z
					.object({
						password: z
							.string()
							.min(1)
							// The router function carries it & has to stay under CloudFront's 10KB cap.
							.max(128)
							// The login page sends the password in a fetch header, which
							// only carries printable ascii & drops surrounding whitespace.
							.regex(
								/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/,
								'The password may only contain printable ascii characters, without leading or trailing spaces.'
							)
							.describe('The password that grants a session.'),
						sessionDuration: z
							.union([z.literal('temporary'), DurationSchema])
							.prefault('30 days')
							.describe(
								[
									'How long a session stays valid.',
									'Use "temporary" for a session cookie that the browser drops when it closes, which is capped at 1 day.',
								].join('\n')
							),
					})
					.optional()
					.describe(
						[
							'Enable password authentication for the router.',
							'Browsers without a session see a login page, and a correct password sets a session cookie that is shared with every subdomain of the router domain that uses the same password.',
							'Scripts can authenticate per request with an "authorization" header with the value "Password [YOUR_PASSWORD]", and basic credentials that carry the password are accepted as well.',
							'The router reserves the "/__awsless/login" path for the session.',
						].join('\n')
					),

				cache: z
					.object({
						cookies: z
							.string()
							.array()
							.optional()
							.describe('Specifies the cookies that CloudFront includes in the cache key.'),
						headers: z
							.string()
							.array()
							.optional()
							.describe('Specifies the headers that CloudFront includes in the cache key.'),
						queries: z
							.string()
							.array()
							.optional()
							.describe('Specifies the query values that CloudFront includes in the cache key.'),
					})
					.optional()
					.describe(
						'Specifies the cookies, headers, and query values that CloudFront includes in the cache key.'
					),
			})
			.superRefine((props, ctx) => {
				if (props.redirectWww && !props.domain) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: ['redirectWww'],
						message: 'The redirectWww option requires a domain to be set.',
					})
				}

				if (props.redirectWww && props.subDomain) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: ['redirectWww'],
						message: `The redirectWww option can't be combined with a subDomain, because the domain certificate only covers single level subdomains.`,
					})
				}
			})
	)
	.optional()
	.describe(`Define the global Router. Backed by AWS CloudFront.`)
