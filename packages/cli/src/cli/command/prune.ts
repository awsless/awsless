import { log, prompt } from '@awsless/clui'
import { Command, InvalidArgumentError } from 'commander'
import { Cancelled } from '../../error.js'
import {
	listDeployments,
	PruneOptions,
	readLiveDeploymentId,
	selectPrunableDeployments,
} from '../../util/deployment.js'
import { pruneDeployments } from '../../util/prune.js'
import { layout } from '../ui/complex/layout.js'
import { color } from '../ui/style.js'
import { createClients } from './util.js'

export const prune = (program: Command) => {
	program
		.command('prune')
		.option('--branch <branch>', 'Only prune the deployments of the given branch')
		.option(
			'--keep <count>',
			'How many deployments of the main branch to keep',
			value => {
				const keep = Number(value)

				if (!Number.isInteger(keep) || keep < 1) {
					throw new InvalidArgumentError('Expected a positive number.')
				}

				return keep
			},
			10
		)
		.option('--main <branch>', 'The branch that merged work lands on', 'main')
		.description('Delete old deployments & the resources they hold on to')
		.action(async (options: PruneOptions) => {
			await layout('prune', async ({ appConfig }) => {
				const clients = await createClients(appConfig)
				const { appId, functionName, dynamo, lambda } = clients

				const [items, liveId] = await Promise.all([
					listDeployments(dynamo, appId),
					readLiveDeploymentId(lambda, functionName),
				])

				// The garbage sweeps below still run without prunable
				// deployments, so leftovers of earlier prunes get collected.
				const prunable = selectPrunableDeployments(items, liveId, options)

				if (prunable.length > 0) {
					log.message(prunable.map(item => color.label(item.id)).join('\n'))

					if (!process.env.SKIP_PROMPT) {
						const ok = await prompt.confirm({
							message: `Are you sure you want to delete these ${prunable.length} deployments?`,
						})

						if (!ok) {
							throw new Cancelled()
						}
					}
				}

				await log.task({
					initialMessage: 'Pruning the deployments',
					successMessage: 'Done pruning the deployments.',
					task: async () => {
						const confirmed = new Set(prunable.map(item => item.id))

						// Redone under the lock, narrowed to what was confirmed.
						await pruneDeployments({
							appConfig,
							clients,
							select: (freshItems, freshLiveId) =>
								selectPrunableDeployments(freshItems, freshLiveId, options).filter(item =>
									confirmed.has(item.id)
								),
						})
					},
				})

				return prunable.length > 0 ? `Pruned ${prunable.length} deployments.` : `Nothing to prune.`
			})
		})
}
