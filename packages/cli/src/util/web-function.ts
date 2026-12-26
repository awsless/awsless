import {
	CreateWebFunctionEndpointCommand,
	DeleteWebFunctionEndpointCommand,
	DeleteWebFunctionRevisionCommand,
	GetWebFunctionEndpointCommand,
	GetWebFunctionRevisionCommand,
	LambdaWebClient,
	ListWebFunctionEndpointsCommand,
	UpdateWebFunctionEndpointCommand,
	waitUntilWebFunctionEndpointActive,
	waitUntilWebFunctionEndpointDeleted,
	waitUntilWebFunctionEndpointUpdated,
} from '@aws-sdk/client-lambda-web'
import { ExpectedError } from '../error.js'
import { isError } from './aws.js'

// An endpoint update goes live once its status is Successful.
const UPDATE_WAIT_SECONDS = 300

/** The revision an endpoint sends its traffic to, if it exists & has one. */
export const getEndpointRevisionId = async (client: LambdaWebClient, functionName: string, endpointName: string) => {
	try {
		const endpoint = await client.send(new GetWebFunctionEndpointCommand({ functionName, endpointName }))

		return endpoint.revisionWeights?.find(item => item.weight === 100)?.revisionId
	} catch (error) {
		if (isError(error, 'ResourceNotFoundException')) {
			return undefined
		}

		throw error
	}
}

/** Whether a revision still exists, as prune deletes a pruned deployment's. */
export const hasWebFunctionRevision = async (client: LambdaWebClient, functionName: string, revisionId: string) => {
	try {
		await client.send(new GetWebFunctionRevisionCommand({ functionName, revisionId }))

		return true
	} catch (error) {
		if (isError(error, 'ResourceNotFoundException')) {
			return false
		}

		throw error
	}
}

/** Deletes a revision no endpoint serves; a revision that's gone already is fine. */
export const pruneWebFunctionRevision = async (client: LambdaWebClient, functionName: string, revisionId: string) => {
	try {
		await client.send(new DeleteWebFunctionRevisionCommand({ functionName, revisionId }))
	} catch (error) {
		if (!isError(error, 'ResourceNotFoundException')) {
			throw error
		}
	}
}

/** Sends all of an endpoint's traffic to one revision, & waits until it's live. */
export const setEndpointRevisionId = async (
	client: LambdaWebClient,
	functionName: string,
	endpointName: string,
	revisionId: string
) => {
	await client.send(
		new UpdateWebFunctionEndpointCommand({
			functionName,
			endpointName,
			revisionWeights: [{ revisionId, weight: 100 }],
		})
	)

	await waitUntilWebFunctionEndpointUpdated(
		{ client, maxWaitTime: UPDATE_WAIT_SECONDS },
		{ functionName, endpointName }
	)
}

/**
 * Gives a deployment an endpoint of its own on its revision & waits until it
 * serves. A re-run of an interrupted deploy finds its endpoint in place.
 */
export const putDeploymentEndpoint = async (
	client: LambdaWebClient,
	props: { functionName: string; endpointName: string; revisionId: string }
) => {
	const { functionName, endpointName, revisionId } = props

	try {
		await client.send(
			new CreateWebFunctionEndpointCommand({
				functionName,
				endpointName,
				endpointType: 'HomeRegion',
				authType: 'IamAuth',
				autoDeploymentMode: 'Disabled',
				revisionWeights: [{ revisionId, weight: 100 }],
			})
		)
	} catch (error) {
		if (isError(error, 'ServiceQuotaExceededException')) {
			throw new ExpectedError(
				`The web function "${functionName}" has no room for another deployment endpoint. Run "awsless prune" to delete old deployments.`
			)
		}

		if (!isError(error, 'ConflictException')) {
			throw error
		}
	}

	await waitUntilWebFunctionEndpointActive(
		{ client, maxWaitTime: UPDATE_WAIT_SECONDS },
		{ functionName, endpointName }
	)

	if ((await getEndpointRevisionId(client, functionName, endpointName)) !== revisionId) {
		await setEndpointRevisionId(client, functionName, endpointName, revisionId)
	}

	const endpoint = await client.send(new GetWebFunctionEndpointCommand({ functionName, endpointName }))

	return {
		domainName: endpoint.domainName!,
		endpointArn: endpoint.endpointArn!,
	}
}

/** Deletes an endpoint & waits until it's gone, so its revision becomes deletable. */
export const deleteEndpoint = async (client: LambdaWebClient, functionName: string, endpointName: string) => {
	try {
		await client.send(new DeleteWebFunctionEndpointCommand({ functionName, endpointName }))
	} catch (error) {
		if (isError(error, 'ResourceNotFoundException')) {
			return
		}

		throw error
	}

	await waitUntilWebFunctionEndpointDeleted(
		{ client, maxWaitTime: UPDATE_WAIT_SECONDS },
		{ functionName, endpointName }
	)
}

/** The names of a web function's endpoints, none for a function that's gone. */
export const listEndpointNames = async (client: LambdaWebClient, functionName: string) => {
	const names: string[] = []
	let nextToken: string | undefined

	try {
		do {
			const result = await client.send(new ListWebFunctionEndpointsCommand({ functionName, nextToken }))

			names.push(...(result.endpoints ?? []).map(item => item.endpointName!))
			nextToken = result.nextToken
		} while (nextToken)
	} catch (error) {
		if (isError(error, 'ResourceNotFoundException')) {
			return []
		}

		throw error
	}

	return names
}
