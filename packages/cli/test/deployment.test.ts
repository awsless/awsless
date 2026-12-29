import { CloudFrontClient, DescribeKeyValueStoreCommand as DescribeStoreCommand } from '@aws-sdk/client-cloudfront'
import {
	CloudFrontKeyValueStoreClient,
	DescribeKeyValueStoreCommand,
	GetKeyCommand,
	UpdateKeysCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore'
import {
	CreateAliasCommand,
	DeleteAliasCommand,
	DeleteFunctionEventInvokeConfigCommand,
	DeleteFunctionUrlConfigCommand,
	GetAliasCommand,
	GetFunctionCommand,
	LambdaClient,
	ListAliasesCommand,
	ListFunctionsCommand,
	ListVersionsByFunctionCommand,
	UpdateAliasCommand,
} from '@aws-sdk/client-lambda'
import { LambdaWebClient } from '@aws-sdk/client-lambda-web'
import { STSClient } from '@aws-sdk/client-sts'
import { DynamoDBClient } from '@awsless/dynamodb'
import { subHours } from 'date-fns'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppConfig } from '../src/config/app'
import { getDeploymentPinToken } from '../src/feature/router/deployment-pin'
import { clearAwsCache } from '../src/util/aws'
import {
	AUTO_PRUNE_BATCH,
	AUTO_PRUNE_KEEP,
	claimDeployment,
	Deployment,
	isDeploymentBusy,
	listDeployments,
	preflightDeployment,
	previousDeploymentId,
	promoteAppDeployment,
	promoteDeployment,
	pruneDeploymentEndpoints,
	readDeployedFunctionVersions,
	readDeployedWebFunctionRevisions,
	selectAutoPrunableDeployments,
	selectPrunableDeployments,
	selectPrunableVersions,
	slugifyBranch,
} from '../src/util/deployment'
import { pruneWebFunctionRevision } from '../src/util/web-function'
import { notFound } from './_kit'

const mocks = vi.hoisted(() => ({
	isCommitMerged: vi.fn(() => false),
}))

vi.mock('../src/util/git', async importOriginal => {
	const mod = await importOriginal<typeof import('../src/util/git')>()

	return { ...mod, isCommitMerged: mocks.isCommitMerged }
})

const appId = 'app-id'
const functionName = 'app--bundle--event'

type Attr = { S?: string; N?: string; BOOL?: boolean; M?: Record<string, Attr> }

const fromAttr = (value: Attr): unknown =>
	'S' in value
		? value.S
		: 'N' in value
			? Number(value.N)
			: 'M' in value
				? Object.fromEntries(Object.entries(value.M!).map(([key, item]) => [key, fromAttr(item)]))
				: value.BOOL
const toAttr = (value: unknown): Attr =>
	typeof value === 'string'
		? { S: value }
		: typeof value === 'number'
			? { N: String(value) }
			: typeof value === 'object' && value !== null
				? { M: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toAttr(item)])) }
				: { BOOL: !!value }
const toItem = (row: Record<string, unknown>) =>
	Object.fromEntries(
		Object.entries(row)
			.filter(([, value]) => value !== undefined)
			.map(([key, value]) => [key, toAttr(value)])
	)
const fromItem = (item: Record<string, Attr>) =>
	Object.fromEntries(Object.entries(item).map(([key, value]) => [key, fromAttr(value)]))

const seedRow = (row: Partial<Deployment> & { branch: string; seq: number }): Deployment => ({
	appId,
	id: `${row.branch}-${row.seq}`,
	createdAt: '2026-07-16T00:00:00.000Z',
	...row,
})

type Alias = { FunctionVersion: string; Description: string }

const mockAws = (rows: Deployment[] = [], functionVersions: Record<string, string[]> = {}) => {
	const manifest = new Map<string, Record<string, unknown>>(rows.map(row => [row.id, { ...row }]))
	const stores = new Map<string, Map<string, string>>()
	// The stand-alone functions next to the bundle, with their aliases.
	const functions = new Map<string, Map<string, Alias>>()
	let live: { FunctionVersion: string; Description: string } | undefined = {
		FunctionVersion: '1',
		Description: 'main-1',
	}
	let failStore: string | undefined
	let failAlias = false
	let failMarkPromoted = false
	let missingVersion = false
	let raceFirstClaim = false
	let missingTable = false
	let aliasUpdates = 0

	const getStore = (arn: string) => {
		if (!stores.has(arn)) {
			stores.set(arn, new Map())
		}

		return stores.get(arn)!
	}

	vi.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async (command: any) => {
		const name = command.constructor.name
		const input = command.input

		if (name === 'GetItemCommand') {
			const item = manifest.get(fromAttr(input.Key.id) as string)

			return item ? { Item: toItem(item) } : {}
		}

		if (name === 'QueryCommand') {
			if (missingTable) {
				throw notFound('ResourceNotFoundException')
			}

			const values = Object.values(input.ExpressionAttributeValues ?? {}).map(value => fromAttr(value as Attr))
			const prefix = values.find(value => typeof value === 'string' && value.endsWith('-')) as string | undefined
			let items = [...manifest.values()].toSorted((a, b) => String(a.id).localeCompare(String(b.id)))

			if (prefix) {
				items = items.filter(item => String(item.id).startsWith(prefix))
			}

			if (input.ScanIndexForward === false) {
				items.reverse()
			}

			// Pages like dynamodb: the last key of a full page comes back
			// as LastEvaluatedKey & the next query starts after it.
			const limit = input.Limit ?? 100
			const start = input.ExclusiveStartKey
				? items.findIndex(item => item.id === fromAttr(input.ExclusiveStartKey.id)) + 1
				: 0
			const page = items.slice(start, start + limit)
			const more = start + limit < items.length

			return {
				Items: page.map(toItem),
				LastEvaluatedKey: more ? { appId: toAttr(appId), id: toAttr(page.at(-1)!.id) } : undefined,
			}
		}

		if (name === 'PutItemCommand') {
			const item = fromItem(input.Item)
			const id = item.id as string

			if (raceFirstClaim) {
				raceFirstClaim = false
				manifest.set(id, item)
				throw notFound('ConditionalCheckFailedException')
			}

			if (input.ConditionExpression?.includes('attribute_not_exists') && manifest.has(id)) {
				throw notFound('ConditionalCheckFailedException')
			}

			manifest.set(id, item)

			return {}
		}

		if (name === 'UpdateItemCommand') {
			if (failMarkPromoted) {
				failMarkPromoted = false
				throw new Error('Manifest update failed')
			}

			const id = fromAttr(input.Key.id) as string
			const item = manifest.get(id)

			if (input.ConditionExpression?.includes('attribute_exists') && !item) {
				throw notFound('ConditionalCheckFailedException')
			}

			const names = input.ExpressionAttributeNames ?? {}
			const values = input.ExpressionAttributeValues ?? {}

			for (const [, nameAlias, valueAlias] of String(input.UpdateExpression).matchAll(/(#\w+) = (:\w+)/g)) {
				item![names[nameAlias!] as string] = fromAttr(values[valueAlias!] as Attr)
			}

			return {}
		}

		if (name === 'DeleteItemCommand') {
			manifest.delete(fromAttr(input.Key.id) as string)

			return {}
		}

		throw new Error(`Unexpected DynamoDB command: ${name}`)
	})

	vi.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({ Account: '123456789012' }))

	// The store of a router resolves by name & only exists once seeded.
	vi.spyOn(CloudFrontClient.prototype, 'send').mockImplementation(async (command: any) => {
		if (command instanceof DescribeStoreCommand) {
			const arn = `arn:aws:cloudfront::123456789012:key-value-store/${command.input.Name}`

			if (!stores.has(arn)) {
				throw notFound('EntityNotFound')
			}

			return { KeyValueStore: { Name: command.input.Name, ARN: arn } }
		}

		throw new Error(`Unexpected CloudFront command: ${command.constructor.name}`)
	})

	vi.spyOn(CloudFrontKeyValueStoreClient.prototype, 'send').mockImplementation(async (command: any) => {
		if (command instanceof GetKeyCommand) {
			const value = getStore(command.input.KvsARN!).get(command.input.Key!)

			if (value === undefined) {
				throw notFound()
			}

			return { Value: value }
		}

		if (command instanceof DescribeKeyValueStoreCommand) {
			return { ETag: 'etag' }
		}

		if (command instanceof UpdateKeysCommand) {
			const activates = command.input.Puts?.some(
				item => item.Key === '$active' && item.Value!.endsWith(':main-2')
			)

			if (failStore === command.input.KvsARN! && activates) {
				throw new Error('KVS update failed')
			}

			const store = getStore(command.input.KvsARN!)

			for (const item of command.input.Puts ?? []) {
				store.set(item.Key!, item.Value!)
			}

			for (const item of command.input.Deletes ?? []) {
				store.delete(item.Key!)
			}

			return { ETag: 'etag' }
		}

		throw new Error(`Unexpected KVS command: ${command.constructor.name}`)
	})

	vi.spyOn(LambdaClient.prototype, 'send').mockImplementation(async (command: any) => {
		const aliases = functions.get(command.input?.FunctionName)

		if (command instanceof GetAliasCommand) {
			if (aliases) {
				const alias = aliases.get(command.input.Name!)

				if (!alias) {
					throw notFound()
				}

				return alias
			}

			if (command.input.Name === 'live' && live) {
				return live
			}

			throw notFound()
		}

		if (
			command instanceof DeleteFunctionUrlConfigCommand ||
			command instanceof DeleteFunctionEventInvokeConfigCommand
		) {
			throw notFound()
		}

		if (command instanceof DeleteAliasCommand) {
			aliases?.delete(command.input.Name!)

			return {}
		}

		if (command instanceof ListVersionsByFunctionCommand) {
			return { Versions: Object.keys(functionVersions).map(version => ({ Version: version })) }
		}

		if (command instanceof ListAliasesCommand) {
			const version = command.input.FunctionVersion

			return {
				Aliases: Object.entries(functionVersions)
					.filter(([key]) => !version || key === version)
					.flatMap(([key, names]) => names.map(name => ({ Name: name, FunctionVersion: key }))),
			}
		}

		if (command instanceof ListFunctionsCommand) {
			return { Functions: [functionName, ...functions.keys()].map(FunctionName => ({ FunctionName })) }
		}

		if (command instanceof GetFunctionCommand) {
			if (missingVersion) {
				throw notFound()
			}

			return {}
		}

		if (command instanceof UpdateAliasCommand) {
			if (aliases) {
				if (!aliases.has(command.input.Name!)) {
					throw notFound()
				}

				aliases.set(command.input.Name!, {
					FunctionVersion: command.input.FunctionVersion!,
					Description: command.input.Description!,
				})

				return {}
			}

			if (command.input.Name === 'live') {
				aliasUpdates += 1

				if (!live) {
					throw notFound()
				}

				live = {
					FunctionVersion: command.input.FunctionVersion!,
					Description: command.input.Description!,
				}

				if (failAlias) {
					failAlias = false
					throw new Error('Alias update failed')
				}
			}

			return {}
		}

		if (command instanceof CreateAliasCommand) {
			if (aliases) {
				aliases.set(command.input.Name!, {
					FunctionVersion: command.input.FunctionVersion!,
					Description: command.input.Description!,
				})

				return {}
			}

			if (command.input.Name === 'live') {
				aliasUpdates += 1
				live = {
					FunctionVersion: command.input.FunctionVersion!,
					Description: command.input.Description!,
				}
			}

			return {}
		}

		throw new Error(`Unexpected Lambda command: ${command.constructor.name}`)
	})

	return {
		manifest,
		stores,
		functions,
		addFunction(name: string, aliases: Record<string, Alias>) {
			functions.set(name, new Map(Object.entries(aliases)))
		},
		get alias() {
			return live
		},
		get aliasUpdates() {
			return aliasUpdates
		},
		setFailStore(arn: string) {
			failStore = arn
		},
		setFailAlias() {
			failAlias = true
		},
		setFailMarkPromoted() {
			failMarkPromoted = true
		},
		setMissingVersion() {
			missingVersion = true
		},
		setRaceFirstClaim() {
			raceFirstClaim = true
		},
		setMissingTable() {
			missingTable = true
		},
		removeAlias() {
			live = undefined
		},
		setLiveDescription(description: string) {
			live!.Description = description
		},
	}
}

const seedManifest = () => [
	seedRow({
		branch: 'main',
		seq: 1,
		createdAt: '2026-07-16T00:01:00.000Z',
		functionVersion: '1',
		promotedAt: '2026-07-16T00:01:30.000Z',
	}),
	seedRow({ branch: 'main', seq: 2, createdAt: '2026-07-16T00:02:00.000Z', functionVersion: '2' }),
	seedRow({ branch: 'main', seq: 3, createdAt: '2026-07-16T00:03:00.000Z', functionVersion: '3' }),
]

// An app with routers: every deployment has a web function revision too.
const seedRouterManifest = () =>
	seedManifest().map(row => ({ ...row, webFunctionRevisionId: `rev-${row.functionVersion}` }))

// The web function's endpoint, serving one revision.
const mockEndpoint = (
	revisionId: string,
	{ missingRevisionIds = [] as string[], onUpdate = (_revisionId: string) => {} } = {}
) => {
	const endpoint = { revisionId, updates: [] as string[] }

	vi.spyOn(LambdaWebClient.prototype, 'send').mockImplementation(async (command: any) => {
		const name = command.constructor.name

		if (name === 'GetWebFunctionRevisionCommand') {
			if (missingRevisionIds.includes(command.input.revisionId)) {
				throw Object.assign(new Error('Revision not found'), { name: 'ResourceNotFoundException' })
			}

			return {}
		}

		if (name === 'UpdateWebFunctionEndpointCommand') {
			onUpdate(command.input.revisionWeights[0].revisionId)
			endpoint.revisionId = command.input.revisionWeights[0].revisionId
			endpoint.updates.push(endpoint.revisionId)
		}

		return {
			revisionWeights: [{ revisionId: endpoint.revisionId, weight: 100 }],
			updateStatus: 'Successful',
		}
	})

	return endpoint
}

const clients = () => ({
	kvs: new CloudFrontKeyValueStoreClient({ region: 'us-east-1' }),
	lambda: new LambdaClient({ region: 'us-east-1' }),
	lambdaWeb: new LambdaWebClient({ region: 'us-east-1' }),
	dynamo: new DynamoDBClient({ region: 'us-east-1' }),
	appId,
	appName: 'app',
	functionName,
})

const seedStore = (stores: Map<string, Map<string, string>>, name = 'store') => {
	const arn = `arn:aws:cloudfront::123456789012:key-value-store/${name}`
	stores.set(
		arn,
		new Map([
			['$active', 'aaaaaaaa:main-1'],
			['$deploy:main-1', 'aaaaaaaa:1'],
			['$deploy:main-2', 'bbbbbbbb:2'],
		])
	)

	return {
		arn,
		deployment: { id: 'main-2', table: 'bbbbbbbb', functionVersion: '2' },
	}
}

describe('deployment keys', () => {
	it('should keep the branch name, replacing chars a lambda alias rejects', () => {
		expect(slugifyBranch('awsless-next-2')).toBe('awsless-next-2')
		expect(slugifyBranch('feature/foo-bar')).toBe('feature-foo-bar')
		expect(slugifyBranch('Feat_X')).toBe('Feat_X')
		expect(slugifyBranch(undefined)).toBe('local')
		expect(slugifyBranch('***')).toBe('local')
	})
})

describe('prune selection', () => {
	const build = (props: Partial<Deployment> & Pick<Deployment, 'id'>): Deployment => ({
		appId,
		branch: 'main',
		seq: 1,
		createdAt: new Date().toISOString(),
		...props,
	})

	const options = { keep: 10, main: 'main' }
	const stale = () => subHours(new Date(), 25).toISOString()

	it('should treat a claimed deploy without a function version as busy', () => {
		expect(isDeploymentBusy(build({ id: 'main-1' }))).toBe(true)
		expect(isDeploymentBusy(build({ id: 'main-1', functionVersion: '1' }))).toBe(false)
		expect(isDeploymentBusy(build({ id: 'main-1', createdAt: stale() }))).toBe(false)
	})

	it('should never prune a busy deployment', () => {
		expect(selectPrunableDeployments([build({ id: 'main-1' })], undefined, options)).toEqual([])
	})

	it('should never prune a busy deployment, not even with --branch', () => {
		const prunable = selectPrunableDeployments([build({ id: 'main-1' })], undefined, {
			...options,
			branch: 'main',
		})

		expect(prunable).toEqual([])
	})

	it('should prune an unfinished deploy once it is abandoned', () => {
		const items = [build({ id: 'main-1', createdAt: stale() })]

		expect(selectPrunableDeployments(items, undefined, options).map(item => item.id)).toEqual(['main-1'])
	})

	it('should prune a finished deployment with --branch', () => {
		const items = [build({ id: 'feat-1', branch: 'feat', functionVersion: '1' })]
		const prunable = selectPrunableDeployments(items, undefined, { ...options, branch: 'feat' })

		expect(prunable.map(item => item.id)).toEqual(['feat-1'])
	})

	it('should prune a branch deployment once its commit landed on main', () => {
		const items = [
			build({ id: 'feat-1', branch: 'feat', functionVersion: '1', commit: 'merged' }),
			build({ id: 'feat-2', branch: 'feat', seq: 2, functionVersion: '2', commit: 'open' }),
			build({ id: 'feat-3', branch: 'feat', seq: 3, functionVersion: '3' }),
		]

		mocks.isCommitMerged.mockImplementation(((commit: string) => commit === 'merged') as never)

		expect(selectPrunableDeployments(items, undefined, options).map(item => item.id)).toEqual(['feat-1'])
		expect(mocks.isCommitMerged).toHaveBeenCalledWith('merged', 'main')
	})

	it('should honour --keep when pruning the main branch', () => {
		const items = [
			build({ id: 'main-1', functionVersion: '1' }),
			build({ id: 'main-2', seq: 2, functionVersion: '2' }),
			build({ id: 'main-3', seq: 3, functionVersion: '3' }),
		]
		const prunable = selectPrunableDeployments(items, undefined, { ...options, keep: 2, branch: 'main' })

		expect(prunable.map(item => item.id)).toEqual(['main-1'])
	})

	it('should keep the live deployment & the rollback target', () => {
		const items = [
			build({ id: 'main-1', functionVersion: '1', promotedAt: '2026-01-01T00:00:00.000Z' }),
			build({ id: 'main-2', seq: 2, functionVersion: '2', promotedAt: '2026-01-02T00:00:00.000Z' }),
		]

		expect(selectPrunableDeployments(items, 'main-2', { ...options, branch: 'main' })).toEqual([])
	})

	const promoted = (seq: number, day: number) =>
		build({ id: `main-${seq}`, seq, functionVersion: String(seq), promotedAt: `2026-01-0${day}T00:00:00.000Z` })

	it('should auto prune every deployment but the last five that went live', () => {
		const items = [
			promoted(1, 1),
			build({ id: 'feat-1', branch: 'feat', functionVersion: '9', promotedAt: '2026-01-02T00:00:00.000Z' }),
			promoted(2, 3),
			// finished, but never went live
			build({ id: 'feat-2', branch: 'feat', seq: 2, functionVersion: '10', createdAt: stale() }),
			promoted(3, 4),
			promoted(4, 5),
			promoted(5, 6),
		]

		expect(AUTO_PRUNE_KEEP).toBe(5)
		// the oldest go first
		expect(selectAutoPrunableDeployments(items, 'main-5').map(item => item.id)).toEqual(['feat-2', 'main-1'])
	})

	it('should keep the deployments that went live last, after a rollback too', () => {
		// main-1 was rolled back to, so it went live after all the others.
		const items = [promoted(1, 7), promoted(2, 2), promoted(3, 6), promoted(4, 3), promoted(5, 4), promoted(6, 5)]

		expect(selectAutoPrunableDeployments(items, 'main-1').map(item => item.id)).toEqual(['main-2'])
	})

	it("should never auto prune another deploy that's still running", () => {
		const items = [
			build({ id: 'main-1', functionVersion: '1', promotedAt: '2026-01-01T00:00:00.000Z' }),
			build({ id: 'main-2', seq: 2, functionVersion: '2', promotedAt: '2026-01-02T00:00:00.000Z' }),
			build({ id: 'feat-1', branch: 'feat' }),
		]

		expect(selectAutoPrunableDeployments(items, 'main-2')).toEqual([])
	})

	it("should never auto prune another deploy that finished but hasn't gone live yet", () => {
		const items = [
			build({ id: 'main-1', functionVersion: '1', promotedAt: '2026-01-01T00:00:00.000Z' }),
			build({ id: 'main-2', seq: 2, functionVersion: '2', promotedAt: '2026-01-02T00:00:00.000Z' }),
			build({ id: 'feat-1', branch: 'feat', functionVersion: '3', createdAt: new Date().toISOString() }),
			// one that never went live a day later was abandoned
			build({ id: 'feat-2', branch: 'feat', seq: 2, functionVersion: '4', createdAt: stale() }),
		]

		expect(selectAutoPrunableDeployments(items, 'main-2').map(item => item.id)).toEqual(['feat-2'])
	})

	it('should auto prune a big backlog in batches, oldest first', () => {
		const old = Array.from({ length: 60 }, (_, index) =>
			build({
				id: `feat-${index}`,
				branch: 'feat',
				seq: index,
				functionVersion: String(index),
				promotedAt: '2026-01-01T00:00:00.000Z',
				createdAt: subHours(new Date(), 100 - index).toISOString(),
			})
		)
		const items = [
			...old.toReversed(),
			build({ id: 'main-1', functionVersion: '99', promotedAt: '2026-02-01T00:00:00.000Z' }),
		]
		const pruned = selectAutoPrunableDeployments(items, 'main-1')

		expect(AUTO_PRUNE_BATCH).toBe(50)
		expect(pruned).toHaveLength(50)
		expect(pruned[0]!.id).toBe('feat-0')
		expect(pruned.at(-1)!.id).toBe('feat-49')
	})

	it('should not auto prune without a live deployment', () => {
		const items = [build({ id: 'main-1', functionVersion: '1', promotedAt: '2026-01-01T00:00:00.000Z' })]

		expect(selectAutoPrunableDeployments(items, undefined)).toEqual([])
	})

	it('should sweep every version without a surviving deployment alias', async () => {
		mockAws([], {
			'1': ['live'],
			'2': ['main-2'],
			'3': ['main-3'],
			'9': [],
		})
		const { lambda } = clients()

		const versions = await selectPrunableVersions({
			lambda,
			functionName,
			survivingIds: new Set(['main-3']),
		})

		// Version 1 backs the live alias, version 3 backs a surviving
		// deployment & version 9 is an orphan without any alias.
		expect(versions).toEqual(['2', '9'])

		vi.restoreAllMocks()
	})

	it("should list a function's aliases once, however many versions it has", async () => {
		mockAws([], Object.fromEntries(Array.from({ length: 200 }, (_, i) => [String(i + 1), [`main-${i + 1}`]])))
		const { lambda } = clients()
		const send = vi.mocked(LambdaClient.prototype.send)

		const versions = await selectPrunableVersions({ lambda, functionName, survivingIds: new Set(['main-200']) })
		const listings = send.mock.calls.filter(([command]) => command instanceof ListAliasesCommand)

		expect(versions).toHaveLength(199)
		expect(listings).toHaveLength(1)
		expect((listings[0]![0] as ListAliasesCommand).input.FunctionVersion).toBeUndefined()

		vi.restoreAllMocks()
	})

	it('should read the published lambda versions from the state', () => {
		const state = {
			stacks: {
				stack: {
					nodes: {
						'urn:bundle': {
							type: 'aws_lambda_function',
							output: { functionName: 'app--bundle--event', version: '62', publish: true },
						},
						'urn:ssr': {
							type: 'aws_lambda_function',
							output: { functionName: 'app--stack--function--ssr', version: '4', publish: true },
						},
						'urn:proxy': {
							type: 'aws_lambda_function',
							output: { functionName: 'app--stack--function--proxy', version: '$LATEST', publish: false },
						},
						'urn:alias': { type: 'aws_lambda_alias', output: {} },
					},
				},
			},
		}

		expect(readDeployedFunctionVersions(state as never)).toEqual({
			'app--bundle--event': '62',
			'app--stack--function--ssr': '4',
		})
	})
})

describe('deployed web function revisions', () => {
	it("should read every web function's revision by its function's name", () => {
		const state = {
			stacks: {
				base: {
					nodes: {
						shared: {
							type: 'aws_lambdaweb_function_revision',
							output: { functionName: 'app--bundle--web', revisionId: 'rev-7' },
						},
						unfinished: { type: 'aws_lambdaweb_function_revision', output: { functionName: 'app--x' } },
					},
				},
				site: {
					nodes: {
						own: {
							type: 'aws_lambdaweb_function_revision',
							output: { functionName: 'app--site--site--app', revisionId: 'rev-3' },
						},
						other: { type: 'aws_lambda_function', output: { functionName: 'app--bundle--event' } },
					},
				},
			},
		}

		expect(readDeployedWebFunctionRevisions(state as never)).toEqual({
			'app--bundle--web': 'rev-7',
			'app--site--site--app': 'rev-3',
		})
	})
})

describe('deployment claims', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('should claim sequential numbers per branch', async () => {
		const aws = mockAws()
		const { dynamo } = clients()

		const first = await claimDeployment({ client: dynamo, appId })
		const second = await claimDeployment({ client: dynamo, appId })

		expect(first.seq).toBe(1)
		expect(second.seq).toBe(2)
		expect(second.branch).toBe(first.branch)
		expect(aws.manifest.size).toBe(2)
	})

	it('should retry a lost claim race with the next number', async () => {
		const aws = mockAws()
		const { dynamo } = clients()
		aws.setRaceFirstClaim()

		const deployment = await claimDeployment({ client: dynamo, appId })

		expect(deployment.seq).toBe(2)
		expect(aws.manifest.size).toBe(2)
	})

	it('should stamp the claim with the run start so a slower older run cannot outrank a newer release', async () => {
		mockAws()
		const { dynamo } = clients()
		const startedAt = new Date('2026-01-01T00:00:00.000Z')

		const deployment = await claimDeployment({ client: dynamo, appId, startedAt })

		expect(deployment.createdAt).toBe(startedAt.toISOString())
	})

	it('should ignore sibling branches that share the id prefix', async () => {
		const aws = mockAws()
		const { dynamo } = clients()

		const first = await claimDeployment({ client: dynamo, appId })
		const sibling = seedRow({ branch: `${first.branch}-extra`, seq: 99 })
		aws.manifest.set(sibling.id, { ...sibling })

		const second = await claimDeployment({ client: dynamo, appId })

		expect(second.seq).toBe(2)
	})
})

describe('deployment listing', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('should follow the pages of a long manifest', async () => {
		const rows = Array.from({ length: 150 }, (_, index) =>
			seedRow({ branch: 'main', seq: index + 1, createdAt: new Date(index * 1000).toISOString() })
		)
		mockAws(rows)
		const { dynamo } = clients()

		const items = await listDeployments(dynamo, appId)

		expect(items).toHaveLength(150)
		expect(items[0]?.seq).toBe(150)

		const queries = vi.mocked(DynamoDBClient.prototype.send).mock.calls.map(([command]) => (command as any).input)

		expect(queries.length).toBeGreaterThanOrEqual(2)
		expect(queries[0].ExclusiveStartKey).toBeUndefined()
		expect(queries[1].ExclusiveStartKey).toBeDefined()
	})

	it('should treat a missing manifest table as empty', async () => {
		const aws = mockAws(seedManifest())
		aws.setMissingTable()

		await expect(listDeployments(clients().dynamo, appId)).resolves.toEqual([])
	})
})

describe('deployment activation', () => {
	const appConfig = {
		name: 'app',
		region: 'us-east-1',
		profile: 'test',
		router: { main: {} },
	} as unknown as AppConfig

	afterEach(() => {
		vi.restoreAllMocks()
		clearAwsCache()
	})

	// The activation resolves its own clients, so the credentials come
	// from the environment instead of the keychain.
	process.env.AWS_ACCESS_KEY_ID = 'test'
	process.env.AWS_SECRET_ACCESS_KEY = 'test'

	it('should refuse to activate when the router store was never deployed', async () => {
		mockAws(seedManifest())

		await expect(promoteAppDeployment({ appConfig, id: 'main-2' })).rejects.toThrow(
			`The "main" router hasn't been deployed yet`
		)
	})

	it('should refuse to activate a deployment the router store never staged', async () => {
		const aws = mockAws(seedRouterManifest())
		seedStore(aws.stores, 'app--router--main')

		await expect(promoteAppDeployment({ appConfig, id: 'main-3' })).rejects.toThrow(
			`Deployment "main-3" doesn't exist for the "main" router`
		)
	})

	it('should switch the router store of every router to the deployment', async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores, 'app--router--main')
		mockEndpoint('rev-1')

		await expect(promoteAppDeployment({ appConfig, id: 'main-2' })).resolves.toBe('main-2')

		expect(aws.stores.get(store.arn)?.get('$active')).toBe('bbbbbbbb:main-2')
		expect(aws.alias?.FunctionVersion).toBe('2')
	})
})

describe('deployment promotion', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('should switch the routes before updating the live alias once', async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores)
		mockEndpoint('rev-1')

		await promoteDeployment({
			...clients(),
			id: 'main-2',
			stores: [store],
			rejectStale: true,
		})

		expect(aws.stores.get(store.arn)?.get('$active')).toBe('bbbbbbbb:main-2')
		expect(aws.alias).toEqual({
			FunctionVersion: '2',
			Description: 'main-2',
		})
		expect(aws.aliasUpdates).toBe(1)
		expect(aws.manifest.get('main-2')?.promotedAt).toBeDefined()
	})

	it("should let viewers pin the deployment once it's live", async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores)
		mockEndpoint('rev-1')

		await promoteDeployment({ ...clients(), id: 'main-2', stores: [store] })

		expect(aws.stores.get(store.arn)?.get(`$pin:${getDeploymentPinToken(appId, 'main-2')}`)).toBe('bbbbbbbb')
	})

	it('should leave everything untouched when the route switch fails', async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores)
		mockEndpoint('rev-1')
		aws.setFailStore(store.arn)

		await expect(
			promoteDeployment({
				...clients(),
				id: 'main-2',
				stores: [store],
			})
		).rejects.toThrow('KVS update failed')

		expect(aws.stores.get(store.arn)?.get('$active')).toBe('aaaaaaaa:main-1')
		expect(aws.alias?.FunctionVersion).toBe('1')
		expect(aws.aliasUpdates).toBe(0)
	})

	it('should preflight the function version before changing the routes', async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores)
		mockEndpoint('rev-1')
		aws.setMissingVersion()

		await expect(
			promoteDeployment({
				...clients(),
				id: 'main-2',
				stores: [store],
			})
		).rejects.toThrow('function version "2"')

		expect(aws.stores.get(store.arn)?.get('$active')).toBe('aaaaaaaa:main-1')
		expect(aws.aliasUpdates).toBe(0)
	})

	it('should restore the routes and the prior alias after an alias failure', async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores)
		mockEndpoint('rev-1')
		aws.setFailAlias()

		await expect(
			promoteDeployment({
				...clients(),
				id: 'main-2',
				stores: [store],
			})
		).rejects.toThrow('Alias update failed')

		expect(aws.stores.get(store.arn)?.get('$active')).toBe('aaaaaaaa:main-1')
		expect(aws.alias).toEqual({
			FunctionVersion: '1',
			Description: 'main-1',
		})
		expect(aws.aliasUpdates).toBe(2)
	})

	it('should restore traffic and leave the target unpromoted when the manifest write fails', async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores)
		mockEndpoint('rev-1')
		aws.setFailMarkPromoted()

		await expect(
			promoteDeployment({
				...clients(),
				id: 'main-2',
				stores: [store],
			})
		).rejects.toThrow('Manifest update failed')

		expect(aws.stores.get(store.arn)?.get('$active')).toBe('aaaaaaaa:main-1')
		expect(aws.alias?.FunctionVersion).toBe('1')
		expect(aws.manifest.get('main-2')?.promotedAt).toBeUndefined()
	})

	it('should restore the live aliases of the other functions after a failure', async () => {
		const aws = mockAws(seedManifest())
		const ssr = 'app--stack--function--ssr'
		aws.addFunction(ssr, {
			live: { FunctionVersion: '4', Description: 'main-1' },
			'main-2': { FunctionVersion: '5', Description: '' },
		})
		aws.setFailMarkPromoted()

		await expect(
			promoteDeployment({
				...clients(),
				id: 'main-2',
			})
		).rejects.toThrow('Manifest update failed')

		expect(aws.functions.get(ssr)?.get('live')).toEqual({ FunctionVersion: '4', Description: 'main-1' })
		expect(aws.alias?.FunctionVersion).toBe('1')
	})

	it('should delete the live aliases it created after a failure', async () => {
		const aws = mockAws(seedManifest())
		const ssr = 'app--stack--function--ssr'
		aws.addFunction(ssr, {
			'main-2': { FunctionVersion: '5', Description: '' },
		})
		aws.setFailMarkPromoted()

		await expect(
			promoteDeployment({
				...clients(),
				id: 'main-2',
			})
		).rejects.toThrow('Manifest update failed')

		expect(aws.functions.get(ssr)?.has('live')).toBe(false)
		expect(aws.alias?.FunctionVersion).toBe('1')
	})

	it('should reject a stale async-only promotion', async () => {
		const aws = mockAws(seedManifest())

		await promoteDeployment({
			...clients(),
			id: 'main-3',
		})

		await expect(
			promoteDeployment({
				...clients(),
				id: 'main-2',
				rejectStale: true,
			})
		).rejects.toThrow('A newer deployment is already live')

		expect(aws.alias?.FunctionVersion).toBe('3')
		expect(aws.aliasUpdates).toBe(1)
	})

	it('should preflight the candidate against the live promotion time', async () => {
		const aws = mockAws(seedManifest())
		const candidate = aws.manifest.get('main-2') as Deployment

		await promoteDeployment({
			...clients(),
			id: 'main-3',
		})

		await expect(preflightDeployment({ ...clients(), deployment: candidate })).rejects.toThrow(
			'A newer deployment is already live'
		)

		aws.setLiveDescription('legacy description')
		await expect(preflightDeployment({ ...clients(), deployment: candidate })).resolves.toBeUndefined()
	})

	it('should skip staged deployments that were never promoted', async () => {
		const aws = mockAws(seedManifest())

		await promoteDeployment({
			...clients(),
			id: 'main-3',
		})

		await expect(previousDeploymentId(clients())).resolves.toBe('main-1')
		expect(aws.manifest.get('main-2')?.promotedAt).toBeUndefined()
	})

	it('should recreate a missing live alias after deployment', async () => {
		const aws = mockAws(seedManifest())
		aws.removeAlias()

		await promoteDeployment({
			...clients(),
			id: 'main-2',
		})

		expect(aws.alias).toEqual({
			FunctionVersion: '2',
			Description: 'main-2',
		})
		expect(aws.aliasUpdates).toBe(2)
	})

	it('should rollback an async-only app to the previously promoted deployment', async () => {
		const aws = mockAws(seedManifest())

		await promoteDeployment({
			...clients(),
			id: 'main-2',
		})

		await promoteDeployment({
			...clients(),
			id: 'main-3',
		})

		const previous = await previousDeploymentId(clients())

		expect(previous).toBe('main-2')

		await promoteDeployment({
			...clients(),
			id: previous,
		})

		expect(aws.alias).toEqual({
			FunctionVersion: '2',
			Description: 'main-2',
		})
	})
})

describe('web function promotion', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("should put the deployment's revision live with its routes", async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores)
		const endpoint = mockEndpoint('rev-1')

		await promoteDeployment({
			...clients(),
			id: 'main-2',
			stores: [store],
		})

		expect(endpoint.updates).toEqual(['rev-2'])
		expect(aws.alias?.FunctionVersion).toBe('2')
	})

	it('should leave an endpoint alone that already serves the revision', async () => {
		const aws = mockAws(seedRouterManifest())
		const endpoint = mockEndpoint('rev-2')

		await promoteDeployment({
			...clients(),
			id: 'main-2',
			stores: [seedStore(aws.stores)],
		})

		expect(endpoint.updates).toEqual([])
	})

	// The route tables call each deployment's own endpoint, so they alone
	// decide which deployment serves a page & its assets.
	it('should flip the routes before the live endpoint', async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores)
		const activeAtUpdate: (string | undefined)[] = []

		mockEndpoint('rev-1', { onUpdate: () => activeAtUpdate.push(aws.stores.get(store.arn)?.get('$active')) })

		await promoteDeployment({ ...clients(), id: 'main-2', stores: [store] })

		expect(activeAtUpdate).toHaveLength(1)
		expect(activeAtUpdate[0]).toMatch(/:main-2$/)
	})

	it('should leave the live endpoint alone when the routes fail to flip', async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores)
		const endpoint = mockEndpoint('rev-1')

		aws.setFailStore(store.arn)

		await expect(
			promoteDeployment({
				...clients(),
				id: 'main-2',
				stores: [store],
			})
		).rejects.toThrow()

		expect(endpoint.updates).toEqual([])
		expect(endpoint.revisionId).toBe('rev-1')
	})

	it('should put the routes back when the live endpoint fails to flip', async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores)

		mockEndpoint('rev-1', {
			onUpdate: revisionId => {
				if (revisionId === 'rev-2') {
					throw new Error('Endpoint update failed')
				}
			},
		})

		await expect(promoteDeployment({ ...clients(), id: 'main-2', stores: [store] })).rejects.toThrow(
			'Endpoint update failed'
		)

		expect(aws.stores.get(store.arn)?.get('$active')).toBe('aaaaaaaa:main-1')
		expect(aws.aliasUpdates).toBe(0)
	})

	it('should refuse routes without a web function revision', async () => {
		const aws = mockAws(seedManifest())
		const store = seedStore(aws.stores)

		await expect(promoteDeployment({ ...clients(), id: 'main-2', stores: [store] })).rejects.toThrow(
			'has no web function revision'
		)

		expect(aws.stores.get(store.arn)?.get('$active')).toBe('aaaaaaaa:main-1')
		expect(aws.aliasUpdates).toBe(0)
	})

	it('should preflight the revision before changing the routes', async () => {
		const aws = mockAws(seedRouterManifest())
		const store = seedStore(aws.stores)
		const endpoint = mockEndpoint('rev-1', { missingRevisionIds: ['rev-2'] })

		await expect(promoteDeployment({ ...clients(), id: 'main-2', stores: [store] })).rejects.toThrow(
			'The web function revision "rev-2" of this deployment no longer exists.'
		)

		expect(endpoint.updates).toEqual([])
		expect(aws.stores.get(store.arn)?.get('$active')).toBe('aaaaaaaa:main-1')
		expect(aws.aliasUpdates).toBe(0)
	})
})

describe("promotion of a handler's own web function", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	const SITE = 'app--site--site--app'
	const SHARED = 'app--bundle--web'

	// Every deployment has a revision of the site's own web function too.
	const seedSiteManifest = () =>
		seedRouterManifest().map(row => ({ ...row, webFunctionRevisions: { [SITE]: `site-${row.functionVersion}` } }))

	// Every web function's endpoint, serving one revision each.
	const mockEndpoints = (live: Record<string, string>, { missing = [] as string[] } = {}) => {
		const updates: string[] = []

		vi.spyOn(LambdaWebClient.prototype, 'send').mockImplementation(async (command: any) => {
			const name = command.constructor.name
			const { functionName, revisionId } = command.input

			if (name === 'GetWebFunctionRevisionCommand') {
				if (missing.includes(revisionId)) {
					throw notFound('ResourceNotFoundException')
				}

				return {}
			}

			if (name === 'UpdateWebFunctionEndpointCommand') {
				live[functionName] = command.input.revisionWeights[0].revisionId
				updates.push(`${functionName}:${live[functionName]}`)
			}

			return { revisionWeights: [{ revisionId: live[functionName], weight: 100 }], updateStatus: 'Successful' }
		})

		return { live, updates }
	}

	it('should put its revision live with the shared one & the routes', async () => {
		const aws = mockAws(seedSiteManifest())
		const endpoints = mockEndpoints({ [SHARED]: 'rev-1', [SITE]: 'site-1' })

		await promoteDeployment({ ...clients(), id: 'main-2', stores: [seedStore(aws.stores)] })

		expect(endpoints.live).toEqual({ [SHARED]: 'rev-2', [SITE]: 'site-2' })
		expect(aws.alias?.FunctionVersion).toBe('2')
	})

	it('should leave an endpoint alone that already serves the revision', async () => {
		const aws = mockAws(seedSiteManifest())
		const endpoints = mockEndpoints({ [SHARED]: 'rev-2', [SITE]: 'site-2' })

		await promoteDeployment({ ...clients(), id: 'main-2', stores: [seedStore(aws.stores)] })

		expect(endpoints.updates).toEqual([])
	})

	it('should put both live revisions back when the promotion fails', async () => {
		const aws = mockAws(seedSiteManifest())
		const store = seedStore(aws.stores)
		const endpoints = mockEndpoints({ [SHARED]: 'rev-1', [SITE]: 'site-1' })

		aws.setFailStore(store.arn)

		await expect(promoteDeployment({ ...clients(), id: 'main-2', stores: [store] })).rejects.toThrow()

		expect(endpoints.live).toEqual({ [SHARED]: 'rev-1', [SITE]: 'site-1' })
	})

	it('should preflight its revision before changing anything', async () => {
		const aws = mockAws(seedSiteManifest())
		const store = seedStore(aws.stores)
		const endpoints = mockEndpoints({ [SHARED]: 'rev-1', [SITE]: 'site-1' }, { missing: ['site-2'] })

		await expect(promoteDeployment({ ...clients(), id: 'main-2', stores: [store] })).rejects.toThrow(
			`The revision "site-2" of the web function "${SITE}" of this deployment no longer exists.`
		)

		expect(endpoints.updates).toEqual([])
		expect(aws.stores.get(store.arn)?.get('$active')).toBe('aaaaaaaa:main-1')
		expect(aws.aliasUpdates).toBe(0)
	})
})

describe('web function revision pruning', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	const mockRevisionDeletionError = (name: string) => {
		vi.spyOn(LambdaWebClient.prototype, 'send').mockImplementation(async () => {
			throw notFound(name)
		})
	}

	it('should leave a revision that is gone', async () => {
		mockRevisionDeletionError('ResourceNotFoundException')
		await expect(
			pruneWebFunctionRevision(new LambdaWebClient({ region: 'us-east-1' }), 'app--bundle--web', 'rev-1')
		).resolves.toBeUndefined()
	})

	it('should fail on a revision that still has traffic, so its deployment record stays', async () => {
		mockRevisionDeletionError('ConflictException')

		await expect(
			pruneWebFunctionRevision(new LambdaWebClient({ region: 'us-east-1' }), 'app--bundle--web', 'rev-1')
		).rejects.toThrow()
	})
})

describe('deployment endpoint pruning', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	// Every web function's endpoint names, with the ones deleted.
	const mockEndpointList = (endpoints: Record<string, string[]>) => {
		const deleted: string[] = []

		vi.spyOn(LambdaWebClient.prototype, 'send').mockImplementation(async (command: any) => {
			const name = command.constructor.name
			const { functionName, endpointName } = command.input

			if (name === 'ListWebFunctionEndpointsCommand') {
				return { endpoints: (endpoints[functionName] ?? []).map(item => ({ endpointName: item })) }
			}

			if (name === 'DeleteWebFunctionEndpointCommand') {
				endpoints[functionName] = endpoints[functionName]!.filter(item => item !== endpointName)
				deleted.push(`${functionName}/${endpointName}`)

				return {}
			}

			if (name === 'GetWebFunctionEndpointCommand') {
				throw notFound()
			}

			throw new Error(`Unexpected command ${name}`)
		})

		return { endpoints, deleted }
	}

	it("should delete the endpoints of pruned & forgotten deployments, never the live one's", async () => {
		const { deleted } = mockEndpointList({
			'app--bundle--web': ['router', 'main-1', 'main-2', 'main-3', 'feature-1'],
			'app--site--web': ['router', 'main-1', 'main-3'],
		})

		await pruneDeploymentEndpoints({
			lambdaWeb: new LambdaWebClient({ region: 'us-east-1' }),
			functionNames: ['app--bundle--web', 'app--site--web', 'app--bundle--web'],
			// main-1 is pruned, feature-1 is no longer in the manifest.
			survivingIds: ['main-2', 'main-3'],
		})

		expect(deleted).toEqual(['app--bundle--web/main-1', 'app--bundle--web/feature-1', 'app--site--web/main-1'])
	})
})
