import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppConfig } from '../src/config/app'
import { Deployment } from '../src/util/deployment'
import { pruneDeployments } from '../src/util/prune'

const calls: string[] = []
const record = (name: string, ...args: unknown[]) => {
	calls.push(`${name} ${JSON.stringify(args)}`)
}

vi.mock('../src/util/deployment.js', async importOriginal => ({
	...(await importOriginal<typeof import('../src/util/deployment.js')>()),
	withAppReleaseLock: async (_: unknown, callback: () => Promise<unknown>) => {
		calls.push('lock')
		const result = await callback()
		calls.push('release')
		return result
	},
	listDeployments: vi.fn(),
	readLiveDeploymentId: vi.fn(),
	selectPrunableVersions: async () => ['7'],
	pruneFunctionVersion: vi.fn(async (_: unknown, name: string, version: string) => record('version', name, version)),
	pruneDeploymentEndpoints: vi.fn(async (props: { survivingIds: Set<string> }) =>
		record('endpoints', [...props.survivingIds])
	),
	pruneSiteVersions: vi.fn(async (props: { survivingRoutes: string[] }) => record('sites', props.survivingRoutes)),
	removeDeployment: vi.fn(async (_: unknown, __: string, id: string) => record('record', id)),
}))

vi.mock('../src/util/lambda.js', () => ({
	listLambdaFunctions: async () => ['app--bundle'],
	deleteLambdaAlias: vi.fn(async (_: unknown, name: string, alias: string) => record('alias', name, alias)),
}))

vi.mock('../src/util/web-function.js', () => ({
	getEndpointRevisionId: async () => 'rev-3',
	pruneWebFunctionRevision: vi.fn(async (_: unknown, name: string, revision: string) =>
		record('revision', name, revision)
	),
}))

vi.mock('../src/formation/cloudfront-kvs.js', () => ({
	getRouteStoreArn: async (_: unknown, name: string) => (name.endsWith('gone') ? undefined : `arn:${name}`),
	pruneStoreDeployments: vi.fn(async (_: unknown, arn: string, ids: string[]) => {
		record('store', arn, ids)
		return [`${arn}:route`]
	}),
}))

const deployment = await import('../src/util/deployment.js')

const appConfig = { name: 'app', router: { main: {}, gone: {} } } as unknown as AppConfig
const clients = { appId: 'id', functionName: 'app--bundle' } as any

const item = (id: string, revision: string) => ({ id, webFunctionRevisionId: revision }) as any

describe('deployment pruning', () => {
	afterEach(() => {
		calls.length = 0
	})

	it("should sweep the routes before a pruned deployment's files & drop its record last", async () => {
		vi.mocked(deployment.listDeployments).mockResolvedValue([
			item('main-1', 'rev-1'),
			item('main-2', 'rev-2'),
			item('main-3', 'rev-3'),
		])
		vi.mocked(deployment.readLiveDeploymentId).mockResolvedValue('main-3')

		const select = vi.fn((items: Deployment[]) => items.filter(item => item.id === 'main-1'))
		const pruned = await pruneDeployments({ appConfig, clients, select })

		expect(pruned.map(item => item.id)).toEqual(['main-1'])
		// the selection runs on what's there under the lock, not on what the caller saw
		expect(select).toHaveBeenCalledWith(
			expect.arrayContaining([expect.objectContaining({ id: 'main-2' })]),
			'main-3'
		)
		expect(calls).toEqual([
			'lock',
			'alias ["app--bundle","main-1"]',
			'version ["app--bundle","7"]',
			'endpoints [["main-2","main-3"]]',
			'revision ["app--bundle--web","rev-1"]',
			'store ["arn:app--router--main",["main-1"]]',
			'sites [["arn:app--router--main:route"]]',
			'record ["main-1"]',
			'release',
		])
	})

	it('should leave the site files alone when no router store was found', async () => {
		vi.mocked(deployment.listDeployments).mockResolvedValue([item('main-1', 'rev-1'), item('main-2', 'rev-2')])
		vi.mocked(deployment.readLiveDeploymentId).mockResolvedValue('main-2')

		await pruneDeployments({
			appConfig: { name: 'app', router: { gone: {} } } as unknown as AppConfig,
			clients,
			select: items => items.filter(item => item.id === 'main-1'),
		})

		expect(calls.some(call => call.startsWith('sites'))).toBe(false)
		expect(calls.at(-2)).toBe('record ["main-1"]')
	})
})
