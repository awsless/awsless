import {
	AddPermissionCommand,
	CreateAliasCommand,
	CreateFunctionUrlConfigCommand,
	DeleteFunctionUrlConfigCommand,
	GetFunctionUrlConfigCommand,
	LambdaClient,
	PutFunctionEventInvokeConfigCommand,
	UpdateAliasCommand,
} from '@aws-sdk/client-lambda'
import { LambdaWebClient } from '@aws-sdk/client-lambda-web'
import { createCustomProvider, createCustomResourceClass, Input, OptionalOutput, Output } from '@terraforge/core'
import { z } from 'zod'
import { isError, ProviderProps } from '../util/aws.js'
import { getLambdaAlias, LIVE_LAMBDA_ALIAS } from '../util/lambda.js'
import { deleteEndpoint, getEndpointRevisionId, putDeploymentEndpoint } from '../util/web-function.js'

// The per deployment alias carries the async retry & on-failure config
// and is what the prune command deletes.

type DeploymentAliasInput = {
	functionName: Input<string>
	functionVersion: Input<string>
	id: Input<string>
	onFailureArn?: Input<string>
}

export const DeploymentAlias = createCustomResourceClass<DeploymentAliasInput, {}>('lambda', 'deployment-alias')

// Reads the current live alias target, so the declarative live alias
// keeps serving the promoted deployment while a new one is staged.

type LiveTargetInput = {
	functionName: Input<string>
	functionVersion: Input<string>
}

type LiveTargetOutput = {
	liveDescription: OptionalOutput<string>
	liveVersion: Output<string>
}

export const LiveTarget = createCustomResourceClass<LiveTargetInput, LiveTargetOutput>('lambda', 'live-target')

// Reads the revision the web function's endpoint serves, so the endpoint
// keeps serving the promoted deployment while a new one is staged; a new
// endpoint takes the deployment's own revision. Every deployment reads it again.

type WebFunctionLiveRevisionInput = {
	functionName: Input<string>
	endpointName: Input<string>
	revisionId: Input<string>
	deploymentId: Input<string>
}

type WebFunctionLiveRevisionOutput = {
	liveRevisionId: Output<string>
}

export const WebFunctionLiveRevision = createCustomResourceClass<
	WebFunctionLiveRevisionInput,
	WebFunctionLiveRevisionOutput
>('lambda', 'web-function-live-revision')

// A deployment's own endpoint on a web function, on its revision. The
// previous deployments' endpoints stay for the route tables still calling
// them; prune deletes them.

type WebFunctionDeploymentEndpointInput = {
	functionName: Input<string>
	endpointName: Input<string>
	revisionId: Input<string>
}

type WebFunctionDeploymentEndpointOutput = {
	domainName: Output<string>
	endpointArn: Output<string>
}

export const WebFunctionDeploymentEndpoint = createCustomResourceClass<
	WebFunctionDeploymentEndpointInput,
	WebFunctionDeploymentEndpointOutput
>('lambda', 'web-function-deployment-endpoint')

// The function url & cloudfront permissions that make a deployment
// alias reachable as a router origin.

type FunctionDeploymentInput = {
	functionName: Input<string>
	id: Input<string>
	sourceArns: Input<Input<string>[]>
}

type FunctionDeploymentOutput = {
	url: Output<string>
}

export const FunctionDeployment = createCustomResourceClass<FunctionDeploymentInput, FunctionDeploymentOutput>(
	'lambda',
	'function-deployment'
)

// How often a throttled delete is tried, with up to 8 seconds in between.
const THROTTLE_ATTEMPTS = 10

export const createLambdaProvider = ({ credentials, region }: ProviderProps) => {
	const lambda = new LambdaClient({ credentials, region })
	const lambdaWeb = new LambdaWebClient({ credentials, region })
	const webFunctionLiveRevisionInputSchema = z.object({
		functionName: z.string(),
		endpointName: z.string(),
		revisionId: z.string(),
		deploymentId: z.string(),
	})
	const readWebFunctionLiveRevision = async (state: z.output<typeof webFunctionLiveRevisionInputSchema>) => {
		const liveRevisionId = await getEndpointRevisionId(lambdaWeb, state.functionName, state.endpointName)

		return { ...state, liveRevisionId: liveRevisionId ?? state.revisionId }
	}
	const deploymentEndpointInputSchema = z.object({
		functionName: z.string(),
		endpointName: z.string(),
		revisionId: z.string(),
	})
	const deploymentEndpointStateSchema = deploymentEndpointInputSchema.extend({
		domainName: z.string(),
		endpointArn: z.string(),
		oldEndpoints: z.array(z.string()).default([]),
	})
	const deploymentAliasInputSchema = z.object({
		functionName: z.string(),
		functionVersion: z.string(),
		id: z.string(),
		onFailureArn: z.string().optional(),
	})
	const liveTargetInputSchema = z.object({
		functionName: z.string(),
		functionVersion: z.string(),
	})
	const functionDeploymentInputSchema = z.object({
		functionName: z.string(),
		id: z.string(),
		sourceArns: z.array(z.string()),
	})
	const functionDeploymentStateSchema = functionDeploymentInputSchema.extend({
		url: z.string(),
		oldDeployments: z.array(z.string()).default([]),
	})
	const createDeploymentAlias = async (state: z.output<typeof deploymentAliasInputSchema>) => {
		try {
			await lambda.send(
				new CreateAliasCommand({
					FunctionName: state.functionName,
					FunctionVersion: state.functionVersion,
					Name: state.id,
				})
			)
		} catch (error) {
			if (!isError(error, 'ResourceConflictException')) {
				throw error
			}

			// A re-run of an interrupted deploy finds its alias in place.
			await lambda.send(
				new UpdateAliasCommand({
					FunctionName: state.functionName,
					FunctionVersion: state.functionVersion,
					Name: state.id,
				})
			)
		}

		await lambda.send(
			new PutFunctionEventInvokeConfigCommand({
				FunctionName: state.functionName,
				Qualifier: state.id,
				MaximumRetryAttempts: 2,
				DestinationConfig: state.onFailureArn
					? {
							OnFailure: {
								Destination: state.onFailureArn,
							},
						}
					: undefined,
			})
		)

		return state
	}
	const readLiveTarget = async (state: z.output<typeof liveTargetInputSchema>) => {
		const result = await getLambdaAlias(lambda, state.functionName, LIVE_LAMBDA_ALIAS)

		return {
			...state,
			liveDescription: result?.Description,
			liveVersion: result?.FunctionVersion ?? state.functionVersion,
		}
	}
	const createFunctionDeployment = async (state: z.output<typeof functionDeploymentInputSchema>) => {
		let url: string

		try {
			const result = await lambda.send(
				new CreateFunctionUrlConfigCommand({
					FunctionName: state.functionName,
					Qualifier: state.id,
					AuthType: 'AWS_IAM',
				})
			)

			url = result.FunctionUrl!
		} catch (error) {
			if (!isError(error, 'ResourceConflictException')) {
				throw error
			}

			const result = await lambda.send(
				new GetFunctionUrlConfigCommand({
					FunctionName: state.functionName,
					Qualifier: state.id,
				})
			)

			url = result.FunctionUrl!
		}

		const addPermission = async (props: {
			statementId: string
			action: string
			sourceArn: string
			functionUrlAuthType?: 'AWS_IAM'
			invokedViaFunctionUrl?: boolean
		}) => {
			for (let attempt = 1; ; attempt++) {
				try {
					await lambda.send(
						new AddPermissionCommand({
							FunctionName: state.functionName,
							Qualifier: state.id,
							StatementId: props.statementId,
							Action: props.action,
							Principal: 'cloudfront.amazonaws.com',
							SourceArn: props.sourceArn,
							FunctionUrlAuthType: props.functionUrlAuthType,
							InvokedViaFunctionUrl: props.invokedViaFunctionUrl,
						})
					)

					return
				} catch (error) {
					if (!isError(error, 'ResourceConflictException')) {
						throw error
					}

					// A reused deployment id already carries the statement.
					if (error.message.includes('already exists')) {
						return
					}

					// Lambda reports the same conflict while another writer is
					// updating the policy, which would silently drop the
					// permission if we treated it as "already exists".
					if (attempt >= 5) {
						throw error
					}

					await new Promise(resolve => setTimeout(resolve, attempt * 500))
				}
			}
		}

		// Policy writes on one function conflict with each other, so the
		// permissions are added one at a time. The statement id carries the
		// distribution id, so an existing statement on a reused deployment
		// id is guaranteed to grant the same distribution.
		for (const sourceArn of state.sourceArns) {
			const distributionId = sourceArn.split('/').at(-1)

			await addPermission({
				statementId: `cloudfront-url-${distributionId}`,
				action: 'lambda:InvokeFunctionUrl',
				functionUrlAuthType: 'AWS_IAM',
				sourceArn,
			})

			await addPermission({
				statementId: `cloudfront-invoke-${distributionId}`,
				action: 'lambda:InvokeFunction',
				invokedViaFunctionUrl: true,
				sourceArn,
			})
		}

		return url
	}
	// A function that goes takes the url of every deployment it ever had with
	// it, more calls than Lambda's rate limit and the sdk's own retries allow.
	const isThrottled = (error: unknown) => {
		return (
			isError(error, 'TooManyRequestsException') ||
			isError(error, 'ThrottlingException') ||
			(error instanceof Error && error.message.includes('Rate exceeded'))
		)
	}

	const deleteFunctionUrl = async (functionName: string, qualifier: string) => {
		for (let attempt = 1; ; attempt++) {
			try {
				await lambda.send(
					new DeleteFunctionUrlConfigCommand({
						FunctionName: functionName,
						Qualifier: qualifier,
					})
				)

				return
			} catch (error) {
				if (isError(error, 'ResourceNotFoundException')) {
					return
				}

				if (!isThrottled(error) || attempt === THROTTLE_ATTEMPTS) {
					throw error
				}

				await new Promise(resolve => setTimeout(resolve, Math.min(500 * 2 ** (attempt - 1), 8000)))
			}
		}
	}
	return createCustomProvider('lambda', {
		// Backwards compatibility for old states, can be removed later.
		'update-function-code': {},
		'bundle-deployment': {},
		'version-event-invoke-config': {},
		'deployment-alias': {
			async createResource(props) {
				const state = deploymentAliasInputSchema.parse(props.state)

				return createDeploymentAlias(state)
			},
			async updateResource(props) {
				const proposed = deploymentAliasInputSchema.parse(props.proposedState)

				return createDeploymentAlias(proposed)
			},
		},
		'live-target': {
			async createResource(props) {
				const state = liveTargetInputSchema.parse(props.state)

				return readLiveTarget(state)
			},
			async updateResource(props) {
				const proposed = liveTargetInputSchema.parse(props.proposedState)

				return readLiveTarget(proposed)
			},
		},
		'web-function-live-revision': {
			async createResource(props) {
				return readWebFunctionLiveRevision(webFunctionLiveRevisionInputSchema.parse(props.state))
			},
			async updateResource(props) {
				return readWebFunctionLiveRevision(webFunctionLiveRevisionInputSchema.parse(props.proposedState))
			},
		},
		'web-function-deployment-endpoint': {
			async createResource(props) {
				const state = deploymentEndpointInputSchema.parse(props.state)

				return {
					...state,
					...(await putDeploymentEndpoint(lambdaWeb, state)),
					oldEndpoints: [],
				}
			},
			async updateResource(props) {
				const prior = deploymentEndpointStateSchema.parse(props.priorState)
				const proposed = deploymentEndpointInputSchema.parse(props.proposedState)
				const oldEndpoints = prior.oldEndpoints.filter(item => item !== proposed.endpointName)

				if (proposed.endpointName !== prior.endpointName) {
					oldEndpoints.push(prior.endpointName)
				}

				return {
					...proposed,
					...(await putDeploymentEndpoint(lambdaWeb, proposed)),
					oldEndpoints,
				}
			},
			async deleteResource(props) {
				const state = deploymentEndpointStateSchema.parse(props.state)

				for (const name of new Set([state.endpointName, ...state.oldEndpoints])) {
					await deleteEndpoint(lambdaWeb, state.functionName, name)
				}
			},
		},
		'function-deployment': {
			async createResource(props) {
				const state = functionDeploymentInputSchema.parse(props.state)
				const url = await createFunctionDeployment(state)

				return {
					...state,
					url,
					oldDeployments: [],
				}
			},
			async updateResource(props) {
				const prior = functionDeploymentStateSchema.parse(props.priorState)
				const proposed = functionDeploymentInputSchema.parse(props.proposedState)
				const url = await createFunctionDeployment(proposed)
				const oldDeployments = prior.oldDeployments.filter(item => item !== proposed.id)

				if (proposed.id !== prior.id) {
					oldDeployments.push(prior.id)
				}

				return {
					...proposed,
					url,
					oldDeployments,
				}
			},
			async deleteResource(props) {
				const state = functionDeploymentStateSchema.parse(props.state)

				for (const id of new Set([state.id, ...state.oldDeployments])) {
					await deleteFunctionUrl(state.functionName, id)
				}
			},
		},
	})
}
