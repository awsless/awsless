import { userInfo } from 'node:os'
import { CloudFrontClient } from '@aws-sdk/client-cloudfront'
import { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore'
import { DeleteFunctionCommand, GetFunctionCommand, LambdaClient } from '@aws-sdk/client-lambda'
import { LambdaWebClient } from '@aws-sdk/client-lambda-web'
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import {
	AnyTable,
	define,
	deleteItem,
	DynamoDBClient,
	getItem,
	number,
	object,
	optional,
	putItem,
	query,
	record,
	string,
	updateItem,
} from '@awsless/dynamodb'
import { StateBackend } from '@terraforge/core'
import { isAfter, isBefore, subHours } from 'date-fns'
import { AppConfig } from '../config/app.js'
import { ExpectedError } from '../error.js'
import { getDeploymentPinToken } from '../feature/router/deployment-pin.js'
import {
	getRouteStoreArn,
	readActiveDeploymentId,
	readRouteDeployment,
	setActiveRouteDeployment,
	StagedRouteDeployment,
} from '../formation/cloudfront-kvs.js'
import { getAccountId, getCredentials, isError } from './aws.js'
import { currentBranch, currentCommit, currentCommitMessage, isCommitMerged } from './git.js'
import { createKvsClient } from './kvs.js'
import {
	deleteLambdaAlias,
	getLambdaAlias,
	listLambdaAliases,
	listLambdaFunctions,
	listLambdaVersions,
	LIVE_LAMBDA_ALIAS,
	upsertLambdaAlias,
} from './lambda.js'
import {
	formatDeploymentEndpointName,
	formatGlobalResourceName,
	generateGlobalAppId,
	getAppNamePrefix,
	getEventFunctionName,
	getWebFunctionName,
	WEB_FUNCTION_ENDPOINT_NAME,
} from './name.js'
import { retrySocketErrors } from './socket-retry.js'
import {
	deleteEndpoint,
	getEndpointRevisionId,
	hasWebFunctionRevision,
	listEndpointNames,
	setEndpointRevisionId,
} from './web-function.js'
import { createDeploymentBackends, getAppReleaseLockUrn } from './workspace.js'

// ------------------------------------------------------------
// A deployment id '<branch>-<seq>' doubles as the lambda alias name,
// which only allows [a-zA-Z0-9-_].
export const slugifyBranch = (branch?: string) => {
	return (branch ?? '').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'local'
}

// ------------------------------------------------------------
// The manifest record: a functionVersion means deployed, a promotedAt
// means it went live.

const table = define('awsless-deployments', {
	hash: 'appId',
	sort: 'id',
	schema: object({
		appId: string(),
		id: string(),
		branch: string(),
		seq: number(),
		createdAt: string(),
		user: optional(string()),
		commit: optional(string()),
		message: optional(string()),
		functionVersion: optional(string()),
		webFunctionRevisionId: optional(string()),
		// The revision of every web function a handler has of its own, by its name.
		webFunctionRevisions: optional(record(string())),
		promotedAt: optional(string()),
	}),
})

// Explicit types keep the deep table inference out of the emitted declarations.
export type Deployment = {
	appId: string
	id: string
	branch: string
	seq: number
	createdAt: string
	user?: string
	commit?: string
	message?: string
	functionVersion?: string
	webFunctionRevisionId?: string
	webFunctionRevisions?: Record<string, string>
	promotedAt?: string
}

export const deploymentsTable: AnyTable = table

const latestBranchDeployment = async (client: DynamoDBClient, appId: string, branch: string) => {
	const items = await listDeployments(client, appId, branch)

	return items.toSorted((a, b) => b.seq - a.seq)[0]
}

// The claim happens after the tests, so the run's start time is what
// orders it: a slower older run must not outrank a release that started later.
export const claimDeployment = async (props: {
	client: DynamoDBClient
	appId: string
	startedAt?: Date
}): Promise<Deployment> => {
	const branch = slugifyBranch(currentBranch())

	// Retry when a concurrent deploy claims the same sequence number.
	while (true) {
		const latest = await latestBranchDeployment(props.client, props.appId, branch)
		const seq = (latest?.seq ?? 0) + 1
		const deployment: Deployment = {
			appId: props.appId,
			id: `${branch}-${seq}`,
			branch,
			seq,
			createdAt: (props.startedAt ?? new Date()).toISOString(),
			user: currentUser(),
			commit: currentCommit(),
			message: currentCommitMessage(),
		}

		try {
			await putItem(table, deployment, {
				when: e => e.id.notExists(),
				client: props.client,
			})
		} catch (error) {
			if (isError(error, 'ConditionalCheckFailedException')) {
				continue
			}

			throw error
		}

		return deployment
	}
}

// Containers can run as a uid without a passwd entry, which makes the lookup throw.
const currentUser = () => {
	try {
		return userInfo().username
	} catch {
		return
	}
}

// Non-deploy commands build the same graph as the last deploy of the branch.
export const currentDeployment = async (client: DynamoDBClient, appId: string) => {
	return latestBranchDeployment(client, appId, slugifyBranch(currentBranch()))
}

export const getDeployment = async (client: DynamoDBClient, appId: string, id: string) => {
	return getItem(table, { appId, id }, { client })
}

export const listDeployments = async (
	client: DynamoDBClient,
	appId: string,
	branch?: string
): Promise<Deployment[]> => {
	const items: Deployment[] = []
	let cursor: string | undefined

	do {
		let result
		try {
			result = await query(
				table,
				{ appId },
				{
					where: branch ? e => e.id.startsWith(`${branch}-`) : undefined,
					consistentRead: true,
					limit: 100,
					cursor,
					client,
				}
			)
		} catch (error) {
			// The manifest table only exists after the first deploy.
			if (isError(error, 'ResourceNotFoundException')) {
				return []
			}

			throw error
		}
		items.push(...result.items)
		cursor = result.cursor
	} while (cursor)

	// The id prefix also matches longer branch names like '<branch>-2'.
	return items
		.filter(item => !branch || item.branch === branch)
		.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export const markDeployed = async (props: {
	client: DynamoDBClient
	appId: string
	id: string
	functionVersion: string
	webFunctionRevisionId?: string
	webFunctionRevisions?: Record<string, string>
}) => {
	await updateItem(
		table,
		{ appId: props.appId, id: props.id },
		{
			update: e => [
				e.functionVersion.set(props.functionVersion),
				...(props.webFunctionRevisionId ? [e.webFunctionRevisionId.set(props.webFunctionRevisionId)] : []),
				...(Object.keys(props.webFunctionRevisions ?? {}).length > 0
					? [e.webFunctionRevisions.set(props.webFunctionRevisions!)]
					: []),
			],
			when: e => e.id.exists(),
			client: props.client,
		}
	)
}

const markPromoted = async (client: DynamoDBClient, appId: string, id: string) => {
	await updateItem(
		table,
		{ appId, id },
		{
			update: e => e.promotedAt.set(new Date().toISOString()),
			when: e => e.id.exists(),
			client,
		}
	)
}

export const removeDeployment = async (client: DynamoDBClient, appId: string, id: string) => {
	await deleteItem(table, { appId, id }, { client })
}

// ------------------------------------------------------------
// Pruning policy

export type PruneOptions = {
	branch?: string
	keep: number
	main: string
}

// A record without a function version is either still running or abandoned.
const BUSY_WINDOW_HOURS = 24

export const isDeploymentBusy = (item: Deployment, now = new Date()) => {
	return !item.functionVersion && isAfter(new Date(item.createdAt), subHours(now, BUSY_WINDOW_HOURS))
}

// A deploy that finished but hasn't gone live yet is about to, so only an old one counts as abandoned.
const isDeploymentPending = (item: Deployment, now: Date) => {
	return !item.promotedAt && isAfter(new Date(item.createdAt), subHours(now, BUSY_WINDOW_HOURS))
}

// The newest promoted deployment besides the live one, which a rollback goes back to.
const findRollbackTarget = (items: Deployment[], liveId: string | undefined) => {
	return items
		.filter(item => item.promotedAt && item.id !== liveId)
		.toSorted((a, b) => b.promotedAt!.localeCompare(a.promotedAt!))[0]
}

// How many deployments a deploy keeps: the live one & the ones that were live
// right before it, so a rollback can go back more than one step.
export const AUTO_PRUNE_KEEP = 5

// The most a deploy prunes, oldest first. An app with years of deployments
// catches up over a few deploys instead of holding the release lock for one.
export const AUTO_PRUNE_BATCH = 50

// What a deploy prunes after it went live: every deployment but the last ones
// that went live. A deploy that hasn't gone live yet is never touched.
export const selectAutoPrunableDeployments = (items: Deployment[], liveId: string | undefined, now = new Date()) => {
	// Without a live deployment, there's no telling which ones were live last.
	if (!liveId) {
		return []
	}

	const kept = new Set([
		liveId,
		...items
			.filter(item => item.promotedAt && item.id !== liveId)
			.toSorted((a, b) => b.promotedAt!.localeCompare(a.promotedAt!))
			.slice(0, AUTO_PRUNE_KEEP - 1)
			.map(item => item.id),
	])

	return items
		.filter(item => !kept.has(item.id) && !isDeploymentPending(item, now))
		.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
		.slice(0, AUTO_PRUNE_BATCH)
}

export const selectPrunableDeployments = (items: Deployment[], liveId: string | undefined, options: PruneOptions) => {
	// The live deployment & the newest other promoted deployment
	// always survive, so a rollback keeps a target.
	const rollbackTarget = findRollbackTarget(items, liveId)

	const keep = Math.max(1, options.keep)
	const mainSlug = slugifyBranch(options.main)
	const keptMain = new Set(
		items
			.filter(item => item.branch === mainSlug && item.functionVersion)
			.map(item => item.seq)
			.toSorted((a, b) => b - a)
			.slice(0, keep)
	)
	return items.filter(item => {
		if (item.id === liveId || item.id === rollbackTarget?.id || isDeploymentBusy(item)) {
			return false
		}

		if (options.branch && item.branch !== slugifyBranch(options.branch)) {
			return false
		}

		// deploys that never finished are abandoned after a day
		if (!item.functionVersion) {
			return true
		}

		if (item.branch === mainSlug) {
			return !keptMain.has(item.seq)
		}

		// branch deployments are prunable once their commit is merged,
		// or right away when the branch was named explicitly
		if (options.branch) {
			return true
		}

		return item.commit ? isCommitMerged(item.commit, options.main) : false
	})
}

export const pruneFunctionVersion = async (lambda: LambdaClient, functionName: string, version: string) => {
	// The remaining aliases of the version, like the hash named router
	// aliases, block its deletion & nothing else references them.
	for (const alias of await listLambdaAliases(lambda, functionName, version)) {
		if (alias.Name && alias.Name !== LIVE_LAMBDA_ALIAS) {
			await deleteLambdaAlias(lambda, functionName, alias.Name)
		}
	}

	try {
		await lambda.send(
			new DeleteFunctionCommand({
				FunctionName: functionName,
				Qualifier: version,
			})
		)
	} catch (error) {
		if (!isError(error, 'ResourceNotFoundException')) {
			throw error
		}
	}
}

// The function versions whose aliases reference neither a surviving
// deployment nor the live alias. Orphans without any alias are
// prunable as well.
export const selectPrunableVersions = async (props: {
	lambda: LambdaClient
	functionName: string
	survivingIds: Set<string>
}) => {
	// One listing of all aliases: asking per version costs a call for every
	// version, & a backlog of deployments leaves thousands.
	const referenced = new Set<string>()

	for (const alias of await listLambdaAliases(props.lambda, props.functionName)) {
		if (alias.Name === LIVE_LAMBDA_ALIAS || (alias.Name && props.survivingIds.has(alias.Name))) {
			for (const version of [
				alias.FunctionVersion,
				...Object.keys(alias.RoutingConfig?.AdditionalVersionWeights ?? {}),
			]) {
				if (version) {
					referenced.add(version)
				}
			}
		}
	}

	return (await listLambdaVersions(props.lambda, props.functionName)).filter(version => !referenced.has(version))
}

// A revision can't be deleted while an endpoint serves it, so prune deletes
// the endpoints first. Those of deployments the manifest no longer knows,
// from an interrupted deploy or prune, go along.
export const pruneDeploymentEndpoints = async (props: {
	lambdaWeb: LambdaWebClient
	functionNames: Iterable<string>
	survivingIds: Iterable<string>
}) => {
	const kept = new Set([WEB_FUNCTION_ENDPOINT_NAME, ...Array.from(props.survivingIds, formatDeploymentEndpointName)])

	for (const functionName of new Set(props.functionNames)) {
		for (const endpointName of await listEndpointNames(props.lambdaWeb, functionName)) {
			if (!kept.has(endpointName)) {
				await deleteEndpoint(props.lambdaWeb, functionName, endpointName)
			}
		}
	}
}

// Every site deploy uploads its files under a content-hashed
// 'site/<stack>/<id>/v-<hash>/' prefix that route table rewrites point
// at, so prefixes without a surviving route reference are garbage.
export const pruneSiteVersions = async (props: { s3: S3Client; bucket: string; survivingRoutes: string[] }) => {
	const referenced = new Set<string>()

	for (const value of props.survivingRoutes) {
		let parsed: unknown

		try {
			parsed = JSON.parse(value)
		} catch {
			continue
		}

		for (const route of Array.isArray(parsed) ? parsed : [parsed]) {
			const to = (route as { rewrite?: { to?: unknown } })?.rewrite?.to

			if (typeof to !== 'string') {
				continue
			}

			const parts = to.replace(/^\//, '').split('/')

			if (parts[0] === 'site' && parts[3]?.startsWith('v-')) {
				referenced.add(parts.slice(0, 4).join('/'))
			}
		}
	}

	const unreferenced = new Map<string, { keys: string[]; newest: Date }>()
	let cursor: string | undefined

	do {
		let page
		try {
			page = await props.s3.send(
				new ListObjectsV2Command({
					Bucket: props.bucket,
					Prefix: 'site/',
					ContinuationToken: cursor,
				})
			)
		} catch (error) {
			// Apps without sites never made the shared bucket.
			if (isError(error, 'NoSuchBucket')) {
				return
			}

			throw error
		}
		cursor = page.NextContinuationToken

		for (const object of page.Contents ?? []) {
			const key = object.Key!
			const parts = key.split('/')
			const prefix = parts.slice(0, 4).join('/')

			if (!parts[3]?.startsWith('v-') || referenced.has(prefix)) {
				continue
			}

			const modified = object.LastModified ?? new Date()
			const entry = unreferenced.get(prefix) ?? { keys: [], newest: modified }
			entry.keys.push(key)
			entry.newest = isAfter(modified, entry.newest) ? modified : entry.newest
			unreferenced.set(prefix, entry)
		}
	} while (cursor)

	// A fresh prefix may belong to a crashed deploy whose retry reuses it
	// without re-uploading, so only day-old prefixes are garbage.
	const cutoff = subHours(new Date(), 24)
	const garbage = [...unreferenced.values()]
		.filter(entry => isBefore(entry.newest, cutoff))
		.flatMap(entry => entry.keys)

	for (let index = 0; index < garbage.length; index += 1000) {
		await props.s3.send(
			new DeleteObjectsCommand({
				Bucket: props.bucket,
				Delete: { Objects: garbage.slice(index, index + 1000).map(key => ({ Key: key })) },
			})
		)
	}
}

// ------------------------------------------------------------
// Several deployments can share one function version, so the live
// alias description names the deployment that is live.

export const readLiveDeploymentId = async (lambda: LambdaClient, functionName: string) => {
	return (await getLambdaAlias(lambda, functionName, LIVE_LAMBDA_ALIAS))?.Description || undefined
}

// ------------------------------------------------------------
// Deployment summary

type DeploymentState = Awaited<ReturnType<StateBackend['get']>>

const readStateNodes = (state: DeploymentState) => {
	const stacks = Object.values(state?.stacks ?? {}) as Array<{
		nodes: Record<string, { type: string; output: Record<string, string | undefined> }>
	}>

	return stacks.flatMap(stack => Object.entries(stack.nodes))
}

// The published version of every lambda in a deployment is part of
// the state, keyed by function name.
export const readDeployedFunctionVersions = (state: DeploymentState) => {
	const functions: Record<string, string> = {}

	for (const [, node] of readStateNodes(state)) {
		if (node.type !== 'aws_lambda_function') {
			continue
		}

		const { functionName, version, publish } = node.output

		if (publish && functionName && version && version !== '$LATEST') {
			functions[functionName] = version
		}
	}

	return functions
}

// The revision of every web function in a deployment, by its function's
// name, which promotion puts live.
export const readDeployedWebFunctionRevisions = (state: DeploymentState) => {
	const revisions: Record<string, string> = {}

	for (const [, node] of readStateNodes(state)) {
		const { functionName, revisionId } = node.output

		if (node.type === 'aws_lambdaweb_function_revision' && functionName && revisionId) {
			revisions[functionName] = revisionId
		}
	}

	return revisions
}

// ------------------------------------------------------------
// Promotion

type RouteStoreTarget = {
	arn: string
	deployment: StagedRouteDeployment
}

// The deployment that went live before the current one.
export const previousDeploymentId = async (props: {
	lambda: LambdaClient
	dynamo: DynamoDBClient
	appId: string
	functionName: string
}) => {
	const liveId = await readLiveDeploymentId(props.lambda, props.functionName)
	const previous =
		liveId &&
		(await listDeployments(props.dynamo, props.appId))
			.filter(item => item.promotedAt && item.functionVersion)
			.toSorted((a, b) => b.promotedAt!.localeCompare(a.promotedAt!))
			.find(item => item.id !== liveId)

	if (!previous) {
		throw new ExpectedError(`There is no previous deployment to rollback to.`)
	}

	return previous.id
}

// A slow deploy must not stage itself over a newer release, and the
// release lock is a lease it can lose mid-apply, so this runs twice.
const rejectStaleDeployment = async (props: {
	dynamo: DynamoDBClient
	appId: string
	liveId?: string
	deployment: Deployment
}) => {
	if (!props.liveId || props.liveId === props.deployment.id) {
		return
	}

	const live = await getDeployment(props.dynamo, props.appId, props.liveId)

	if (live?.promotedAt && live.promotedAt > props.deployment.createdAt) {
		throw new ExpectedError(`A newer deployment is already live.`)
	}
}

export const preflightDeployment = async (props: {
	lambda: LambdaClient
	dynamo: DynamoDBClient
	appId: string
	functionName: string
	deployment: Deployment
}) => {
	await rejectStaleDeployment({
		dynamo: props.dynamo,
		appId: props.appId,
		liveId: await readLiveDeploymentId(props.lambda, props.functionName),
		deployment: props.deployment,
	})
}

export const promoteDeployment = async (props: {
	kvs: CloudFrontKeyValueStoreClient
	lambda: LambdaClient
	lambdaWeb: LambdaWebClient
	dynamo: DynamoDBClient
	appId: string
	appName: string
	functionName: string
	id: string
	stores?: RouteStoreTarget[]
	rejectStale?: boolean
}) => {
	const stores = props.stores ?? []
	const deployment = await getDeployment(props.dynamo, props.appId, props.id)
	const functionVersion = deployment?.functionVersion

	if (!deployment) {
		throw new ExpectedError(`Deployment "${props.id}" doesn't exist.`)
	}

	if (!functionVersion) {
		throw new ExpectedError(`Deployment "${props.id}" hasn't finished deploying.`)
	}

	for (const store of stores) {
		if (store.deployment.functionVersion !== functionVersion) {
			throw new ExpectedError(`The routes don't share the deployed function version.`)
		}
	}

	const alias = await getLambdaAlias(props.lambda, props.functionName, LIVE_LAMBDA_ALIAS)
	const liveId = alias?.Description || undefined

	// The active routes of every store are read up front, so a failed
	// promotion can restore each store to what it served before.
	const activeRoutes = new Map<string, StagedRouteDeployment | undefined>()

	for (const store of stores) {
		const activeId = await readActiveDeploymentId(props.kvs, store.arn)
		const active = activeId !== undefined ? await readRouteDeployment(props.kvs, store.arn, activeId) : undefined

		activeRoutes.set(store.arn, active)
	}

	if (props.rejectStale) {
		await rejectStaleDeployment({ dynamo: props.dynamo, appId: props.appId, liveId, deployment })
	}

	try {
		await props.lambda.send(
			new GetFunctionCommand({
				FunctionName: props.functionName,
				Qualifier: functionVersion,
			})
		)
	} catch (error) {
		if (isError(error, 'ResourceNotFoundException')) {
			throw new ExpectedError(`The function version "${functionVersion}" of this deployment no longer exists.`)
		}

		throw error
	}

	const webFunctionName = getWebFunctionName(props.appName)
	const webFunctionRevisionId = deployment.webFunctionRevisionId

	// An app with routers has a web function, which serves their bundle routes.
	if (stores.length > 0 && !webFunctionRevisionId) {
		throw new ExpectedError(`Deployment "${props.id}" has no web function revision for its routes.`)
	}

	if (
		webFunctionRevisionId &&
		!(await hasWebFunctionRevision(props.lambdaWeb, webFunctionName, webFunctionRevisionId))
	) {
		throw new ExpectedError(
			`The web function revision "${webFunctionRevisionId}" of this deployment no longer exists.`
		)
	}

	// The web functions handlers have of their own flip with the same routes.
	const ownWebFunctions = Object.entries(deployment.webFunctionRevisions ?? {})

	for (const [name, revisionId] of ownWebFunctions) {
		if (!(await hasWebFunctionRevision(props.lambdaWeb, name, revisionId))) {
			throw new ExpectedError(
				`The revision "${revisionId}" of the web function "${name}" of this deployment no longer exists.`
			)
		}
	}

	let wasAliasUpdateStarted = false
	let previousWebFunctionRevisionId: string | undefined
	let wasEndpointUpdateStarted = false

	// The endpoints that were moved, with the revision to put back.
	const flippedEndpoints: { functionName: string; revisionId: string }[] = []

	const flippedStores: RouteStoreTarget[] = []
	const flipped: { functionName: string; liveVersion?: string; liveDescription?: string }[] = []

	try {
		// The live aliases of the stand-alone lambdas flip first & the
		// bundle alias last, since the bundle is the async entry point.
		for (const name of await listLambdaFunctions(props.lambda, getAppNamePrefix(props.appName))) {
			if (name === props.functionName) {
				continue
			}

			const target = await getLambdaAlias(props.lambda, name, props.id)

			if (!target?.FunctionVersion) {
				continue
			}

			const current = await getLambdaAlias(props.lambda, name, LIVE_LAMBDA_ALIAS)

			if (current?.FunctionVersion === target.FunctionVersion && current?.Description === props.id) {
				continue
			}

			flipped.push({
				functionName: name,
				liveVersion: current?.FunctionVersion,
				liveDescription: current?.Description,
			})

			await upsertLambdaAlias(props.lambda, {
				functionName: name,
				functionVersion: target.FunctionVersion,
				name: LIVE_LAMBDA_ALIAS,
				description: props.id,
			})
		}

		// The route tables call each deployment's own endpoints, so this one
		// flip moves a page & its assets together.
		for (const store of stores) {
			if (activeRoutes.get(store.arn)?.id !== store.deployment.id) {
				flippedStores.push(store)
				await setActiveRouteDeployment(
					props.kvs,
					store.arn,
					store.deployment,
					getDeploymentPinToken(props.appId, props.id)
				)
			}
		}

		// The live endpoints only serve route tables from before deployments
		// had endpoints of their own, so they follow the routes.
		if (webFunctionRevisionId) {
			previousWebFunctionRevisionId = await getEndpointRevisionId(
				props.lambdaWeb,
				webFunctionName,
				WEB_FUNCTION_ENDPOINT_NAME
			)

			if (previousWebFunctionRevisionId !== webFunctionRevisionId) {
				wasEndpointUpdateStarted = true
				await setEndpointRevisionId(
					props.lambdaWeb,
					webFunctionName,
					WEB_FUNCTION_ENDPOINT_NAME,
					webFunctionRevisionId
				)
			}
		}

		for (const [name, revisionId] of ownWebFunctions) {
			const previous = await getEndpointRevisionId(props.lambdaWeb, name, WEB_FUNCTION_ENDPOINT_NAME)

			if (previous !== revisionId) {
				// A new endpoint took this revision at its creation, so one without
				// a previous revision has nothing to go back to.
				if (previous) {
					flippedEndpoints.push({ functionName: name, revisionId: previous })
				}

				await setEndpointRevisionId(props.lambdaWeb, name, WEB_FUNCTION_ENDPOINT_NAME, revisionId)
			}
		}

		if (alias?.FunctionVersion !== functionVersion || alias?.Description !== props.id) {
			wasAliasUpdateStarted = true
			await upsertLambdaAlias(props.lambda, {
				functionName: props.functionName,
				functionVersion,
				name: LIVE_LAMBDA_ALIAS,
				description: props.id,
			})
		}

		// Record the promotion in the manifest last, so a failed write
		// rolls back the routes & alias with it.
		await markPromoted(props.dynamo, props.appId, props.id)
	} catch (error) {
		// A live alias that didn't exist before is deleted again, so a
		// function doesn't stay pointed at the failed deployment.
		const revertLiveAlias = (item: { functionName: string; liveVersion?: string; liveDescription?: string }) =>
			item.liveVersion
				? upsertLambdaAlias(props.lambda, {
						functionName: item.functionName,
						functionVersion: item.liveVersion,
						name: LIVE_LAMBDA_ALIAS,
						description: item.liveDescription ?? '',
					})
				: deleteLambdaAlias(props.lambda, item.functionName, LIVE_LAMBDA_ALIAS)

		const rollback = [
			...flippedStores.map(store => setActiveRouteDeployment(props.kvs, store.arn, activeRoutes.get(store.arn))),
			...(wasEndpointUpdateStarted && previousWebFunctionRevisionId
				? [
						setEndpointRevisionId(
							props.lambdaWeb,
							webFunctionName,
							WEB_FUNCTION_ENDPOINT_NAME,
							previousWebFunctionRevisionId
						),
					]
				: []),
			...flippedEndpoints.map(item =>
				setEndpointRevisionId(props.lambdaWeb, item.functionName, WEB_FUNCTION_ENDPOINT_NAME, item.revisionId)
			),
			...(wasAliasUpdateStarted
				? [
						revertLiveAlias({
							functionName: props.functionName,
							liveVersion: alias?.FunctionVersion,
							liveDescription: alias?.Description,
						}),
					]
				: []),
			...flipped.map(revertLiveAlias),
		]
		const failures = (await Promise.allSettled(rollback))
			.filter(result => result.status === 'rejected')
			.map(result => result.reason)

		if (failures.length > 0) {
			throw new AggregateError(
				[error, ...failures],
				`Deployment promotion failed and couldn't be fully reverted.`,
				{ cause: error }
			)
		}

		throw error
	}
}

const activateDeployment = async (props: { appConfig: AppConfig; id?: string; rejectStale?: boolean }) => {
	const region = props.appConfig.region
	const credentials = await getCredentials(props.appConfig.profile)
	const accountId = await getAccountId(credentials, region)
	const appId = generateGlobalAppId({ accountId, region, appName: props.appConfig.name })
	const cloudfront = retrySocketErrors(new CloudFrontClient({ credentials, region: 'us-east-1' }))
	const kvs = createKvsClient({ credentials, region })
	const lambda = retrySocketErrors(new LambdaClient({ credentials, region }))
	const lambdaWeb = retrySocketErrors(new LambdaWebClient({ credentials, region }))
	const dynamo = retrySocketErrors(new DynamoDBClient({ credentials, region }))
	const functionName = getEventFunctionName(props.appConfig.name)

	const id = props.id ?? (await previousDeploymentId({ lambda, dynamo, appId, functionName }))
	const stores: RouteStoreTarget[] = []

	for (const routerId of Object.keys(props.appConfig.router ?? {})) {
		const storeArn = await getRouteStoreArn(
			cloudfront,
			formatGlobalResourceName({
				appName: props.appConfig.name,
				resourceType: 'router',
				resourceName: routerId,
			})
		)

		if (!storeArn) {
			throw new ExpectedError(`The "${routerId}" router hasn't been deployed yet. Run "awsless deploy" first.`)
		}

		const routes = await readRouteDeployment(kvs, storeArn, id)

		if (!routes) {
			throw new ExpectedError(`Deployment "${id}" doesn't exist for the "${routerId}" router.`)
		}

		stores.push({ arn: storeArn, deployment: routes })
	}

	await promoteDeployment({
		kvs,
		lambda,
		lambdaWeb,
		dynamo,
		appId,
		appName: props.appConfig.name,
		functionName,
		id,
		stores,
		rejectStale: props.rejectStale,
	})

	return id
}

// The caller must hold the app release lock.
export const promoteAppDeployment = (props: { appConfig: AppConfig; id: string }) => {
	return activateDeployment({ ...props, rejectStale: true })
}

export const rollbackAppDeployment = (props: { appConfig: AppConfig; id?: string }) => {
	return withAppReleaseLock(props.appConfig, () => activateDeployment(props))
}

export const withAppReleaseLock = async <T>(appConfig: AppConfig, callback: () => Promise<T>) => {
	const credentials = await getCredentials(appConfig.profile)
	const accountId = await getAccountId(credentials, appConfig.region)
	const { lock } = createDeploymentBackends({ credentials, accountId, region: appConfig.region })
	const appId = generateGlobalAppId({ accountId, region: appConfig.region, appName: appConfig.name })
	const release = await lock.lock(getAppReleaseLockUrn(appId))

	try {
		return await callback()
	} finally {
		await release()
	}
}
