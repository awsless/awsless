import {
	CreateWebFunctionEndpointCommand,
	DeleteWebFunctionEndpointCommand,
	GetWebFunctionEndpointCommand,
	LambdaWebClient,
	UpdateWebFunctionEndpointCommand,
} from '@aws-sdk/client-lambda-web'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLambdaProvider } from '../src/formation/lambda'
import { formatDeploymentEndpointName } from '../src/util/name'
import { credentials, notFound, sent } from './_kit'

// A web function's endpoints by name, with the revision each one serves.
const mockLambdaWeb = (endpoints: Record<string, string> = {}, options: { quotaExceeded?: boolean } = {}) => {
	const send = vi.spyOn(LambdaWebClient.prototype, 'send').mockImplementation(async (command: any) => {
		const { endpointName } = command.input

		if (command instanceof CreateWebFunctionEndpointCommand) {
			if (options.quotaExceeded) {
				throw notFound('ServiceQuotaExceededException')
			}

			if (endpoints[endpointName!]) {
				throw notFound('ConflictException')
			}

			endpoints[endpointName!] = command.input.revisionWeights![0]!.revisionId!

			return {}
		}

		if (command instanceof UpdateWebFunctionEndpointCommand) {
			endpoints[endpointName!] = command.input.revisionWeights![0]!.revisionId!

			return {}
		}

		if (command instanceof DeleteWebFunctionEndpointCommand) {
			if (!endpoints[endpointName!]) {
				throw notFound()
			}

			delete endpoints[endpointName!]

			return {}
		}

		if (command instanceof GetWebFunctionEndpointCommand) {
			if (!endpoints[endpointName!]) {
				throw notFound()
			}

			return {
				state: 'Active',
				updateStatus: 'Successful',
				domainName: `${endpointName}.web.lambda.test`,
				endpointArn: `arn:aws:lambda:us-east-1:123456789012:web-function:test/endpoint/${endpointName}`,
				revisionWeights: [{ revisionId: endpoints[endpointName!], weight: 100 }],
			}
		}

		throw new Error('Unexpected command')
	})

	return { endpoints, send }
}

const provider = () => createLambdaProvider({ credentials, region: 'us-east-1' })

describe('web function deployment endpoint', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("should serve the deployment's revision on an endpoint of its own", async () => {
		const { endpoints } = mockLambdaWeb({ router: 'rev-1' })

		const result = await provider().createResource({
			type: 'web-function-deployment-endpoint',
			state: { functionName: 'test', endpointName: 'main-2', revisionId: 'rev-2' },
		})

		expect(result.state.domainName).toBe('main-2.web.lambda.test')
		// The live endpoint waits for the promotion.
		expect(endpoints).toEqual({ router: 'rev-1', 'main-2': 'rev-2' })
	})

	it('should keep the previous deployment serving for its route table', async () => {
		const { endpoints } = mockLambdaWeb({ 'main-1': 'rev-1' })

		const result = await provider().updateResource({
			type: 'web-function-deployment-endpoint',
			priorState: {
				functionName: 'test',
				endpointName: 'main-1',
				revisionId: 'rev-1',
				domainName: 'main-1.web.lambda.test',
				endpointArn: 'arn',
				oldEndpoints: [],
			},
			proposedState: { functionName: 'test', endpointName: 'main-2', revisionId: 'rev-2' },
		})

		expect(result.state.oldEndpoints).toEqual(['main-1'])
		expect(endpoints).toEqual({ 'main-1': 'rev-1', 'main-2': 'rev-2' })
	})

	it('should repoint the endpoint of a re-run deployment to its new revision', async () => {
		const { endpoints } = mockLambdaWeb({ 'local-0': 'rev-1' })

		await provider().createResource({
			type: 'web-function-deployment-endpoint',
			state: { functionName: 'test', endpointName: 'local-0', revisionId: 'rev-2' },
		})

		expect(endpoints).toEqual({ 'local-0': 'rev-2' })
	})

	it('should point at prune when the function has no room for another endpoint', async () => {
		mockLambdaWeb({}, { quotaExceeded: true })

		await expect(
			provider().createResource({
				type: 'web-function-deployment-endpoint',
				state: { functionName: 'test', endpointName: 'main-2', revisionId: 'rev-2' },
			})
		).rejects.toThrow('awsless prune')
	})

	it('should delete every tracked endpoint, also those prune deleted already', async () => {
		const { endpoints, send } = mockLambdaWeb({ router: 'rev-2', 'main-2': 'rev-2' })

		await provider().deleteResource({
			type: 'web-function-deployment-endpoint',
			state: {
				functionName: 'test',
				endpointName: 'main-2',
				revisionId: 'rev-2',
				domainName: 'main-2.web.lambda.test',
				endpointArn: 'arn',
				oldEndpoints: ['main-1'],
			},
		})

		expect(sent(send, DeleteWebFunctionEndpointCommand).map(command => command.input.endpointName)).toEqual([
			'main-2',
			'main-1',
		])
		expect(endpoints).toEqual({ router: 'rev-2' })
	})
})

describe('deployment endpoint name', () => {
	it('should be the deployment id', () => {
		expect(formatDeploymentEndpointName('main-12')).toBe('main-12')
	})

	it('should fit a long branch name in 64 characters, stable & distinct', () => {
		const a = formatDeploymentEndpointName(`feature-${'x'.repeat(80)}-1`)
		const b = formatDeploymentEndpointName(`feature-${'x'.repeat(80)}-2`)

		expect(a).toHaveLength(64)
		expect(a).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_-]*[a-zA-Z0-9]$/)
		expect(a).not.toBe(b)
		expect(formatDeploymentEndpointName(`feature-${'x'.repeat(80)}-1`)).toBe(a)
	})
})
