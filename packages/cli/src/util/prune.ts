import type { createClients } from '../cli/command/util.js'
import { AppConfig } from '../config/app.js'
import { getRouteStoreArn, pruneStoreDeployments } from '../formation/cloudfront-kvs.js'
import {
	Deployment,
	listDeployments,
	pruneDeploymentEndpoints,
	pruneFunctionVersion,
	pruneSiteVersions,
	readLiveDeploymentId,
	removeDeployment,
	selectPrunableVersions,
	withAppReleaseLock,
} from './deployment.js'
import { deleteLambdaAlias, listLambdaFunctions } from './lambda.js'
import { formatGlobalResourceName, getAppNamePrefix, getWebFunctionName, WEB_FUNCTION_ENDPOINT_NAME } from './name.js'
import { getEndpointRevisionId, pruneWebFunctionRevision } from './web-function.js'

type Clients = Awaited<ReturnType<typeof createClients>>

/**
 * Deletes the selected deployments & everything only they still hold on to.
 * The selection runs under the release lock, so no deploy or rollback moves
 * the live deployment in between. Returns the deployments it pruned.
 */
export const pruneDeployments = async (props: {
	appConfig: AppConfig
	clients: Clients
	select: (items: Deployment[], liveId: string | undefined) => Deployment[]
}) => {
	const { appConfig, select } = props
	const { appId, functionName, dynamo, lambda, lambdaWeb, kvs, cloudfront, s3 } = props.clients

	return withAppReleaseLock(appConfig, async () => {
		const [items, liveId] = await Promise.all([
			listDeployments(dynamo, appId),
			readLiveDeploymentId(lambda, functionName),
		])

		const prune = select(items, liveId)
		const survivingIds = new Set(items.filter(item => !prune.includes(item)).map(item => item.id))

		// The aliases of the pruned deployments go first, so
		// their function versions lose their references &
		// become deletable.
		for (const name of await listLambdaFunctions(lambda, getAppNamePrefix(appConfig.name))) {
			for (const item of prune) {
				await deleteLambdaAlias(lambda, name, item.id)
			}

			for (const version of await selectPrunableVersions({
				lambda,
				functionName: name,
				survivingIds,
			})) {
				await pruneFunctionVersion(lambda, name, version)
			}
		}

		// The web functions' revisions of the pruned deployments, but
		// never one a surviving deployment, or its endpoint, still has.
		const revisionsOf = (item: Deployment): Record<string, string> => ({
			...item.webFunctionRevisions,
			...(item.webFunctionRevisionId ? { [getWebFunctionName(appConfig.name)]: item.webFunctionRevisionId } : {}),
		})

		const surviving = new Set(
			items
				.filter(item => survivingIds.has(item.id))
				.flatMap(item => Object.entries(revisionsOf(item)))
				.map(([name, revisionId]) => `${name}:${revisionId}`)
		)

		await pruneDeploymentEndpoints({
			lambdaWeb,
			functionNames: items.flatMap(item => Object.keys(revisionsOf(item))),
			survivingIds,
		})

		const liveRevisions = new Map<string, string | undefined>()

		for (const item of prune) {
			for (const [name, revisionId] of Object.entries(revisionsOf(item))) {
				if (!liveRevisions.has(name)) {
					liveRevisions.set(name, await getEndpointRevisionId(lambdaWeb, name, WEB_FUNCTION_ENDPOINT_NAME))
				}

				if (!surviving.has(`${name}:${revisionId}`) && liveRevisions.get(name) !== revisionId) {
					await pruneWebFunctionRevision(lambdaWeb, name, revisionId)
				}
			}
		}

		// the route store entries & orphaned route tables,
		// swept per router store
		const survivingRoutes: string[] = []
		let sweptStores = false

		for (const routerId of Object.keys(appConfig.router ?? {})) {
			const storeArn = await getRouteStoreArn(
				cloudfront,
				formatGlobalResourceName({
					appName: appConfig.name,
					resourceType: 'router',
					resourceName: routerId,
				})
			)

			if (!storeArn) {
				continue
			}

			sweptStores = true
			survivingRoutes.push(
				...(await pruneStoreDeployments(
					kvs,
					storeArn,
					prune.map(item => item.id)
				))
			)
		}

		if (sweptStores) {
			// the site versions that no surviving route table references
			await pruneSiteVersions({
				s3,
				bucket: formatGlobalResourceName({
					appName: appConfig.name,
					resourceType: 'store',
					resourceName: 'assets',
					postfix: appId,
				}),
				survivingRoutes,
			})
		}

		// the manifest records go last, so an interrupted
		// prune can simply be re-run
		for (const item of prune) {
			await removeDeployment(dynamo, appId, item.id)
		}

		return prune
	})
}
