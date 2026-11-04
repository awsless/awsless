import { join } from 'path'
import { loadWorkspace } from '@awsless/ts-file-cache'
import { describe, expect, it } from 'vitest'
import { createTestApp, findStatements, listResources } from './_kit'

const code = { file: { nocheck: './server.ts' } }

describe('instance', () => {
	it('runs the program as a single fargate task with its own queue', () => {
		const { app, shared } = createTestApp({
			stacks: [{ name: 'stack-1', instances: { worker: { code } } }],
		})

		const task = listResources(app, 'aws_ecs_task_definition')[0]!
		const service = listResources(app, 'aws_ecs_service')[0]!
		const target = listResources(app, 'aws_appautoscaling_target')[0]!
		const queue = listResources(app, 'aws_sqs_queue')[0]!

		expect(listResources(app, 'aws_ecs_cluster')[0]!.input.name).toBe('test-app-instance')
		expect(task.input.family).toBe('test-app--stack-1--instance--worker')
		expect(task.input.cpu).toBe('256')
		expect(task.input.memory).toBe('512')
		expect(task.input.runtimePlatform.cpuArchitecture).toBe('ARM64')
		expect(service.input.desiredCount).toBe(1)
		expect(service.input.deploymentMaximumPercent).toBe(100)
		expect(service.input.deploymentMinimumHealthyPercent).toBe(0)
		expect(target.input.minCapacity).toBe(1)
		expect(target.input.maxCapacity).toBe(1)
		expect(listResources(app, 'aws_appautoscaling_policy')).toHaveLength(0)
		expect(queue.input.name).toBe('test-app--stack-1--instance--worker')

		expect(findStatements(shared, 'sqs:SendMessage')).toHaveLength(1)
	})

	it('starts the new task before stopping the old one on a rolling deploy', () => {
		const { app } = createTestApp({
			stacks: [{ name: 'stack-1', instances: { worker: { code, deploymentStrategy: 'rolling' } } }],
		})

		const service = listResources(app, 'aws_ecs_service')[0]!

		expect(service.input.desiredCount).toBe(1)
		expect(service.input.deploymentMaximumPercent).toBe(200)
		expect(service.input.deploymentMinimumHealthyPercent).toBe(100)
	})

	it('runs as many tasks as the count', () => {
		const { app } = createTestApp({
			stacks: [{ name: 'stack-1', instances: { worker: { code, count: 2 } } }],
		})

		const service = listResources(app, 'aws_ecs_service')[0]!
		const target = listResources(app, 'aws_appautoscaling_target')[0]!

		expect(service.input.desiredCount).toBe(2)
		expect(target.input.minCapacity).toBe(2)
		expect(target.input.maxCapacity).toBe(2)
	})

	it('replaces the tasks on deploy by default', () => {
		const { app } = createTestApp({
			stacks: [{ name: 'stack-1', instances: { worker: { code } } }],
		})

		const service = listResources(app, 'aws_ecs_service')[0]!

		expect(service.input.deploymentMinimumHealthyPercent).toBe(0)
		expect(service.input.deploymentMaximumPercent).toBe(100)
	})

	it('takes the count & deployment strategy from the app defaults', () => {
		const { app } = createTestApp({
			defaults: { instance: { count: 2, deploymentStrategy: 'rolling' } },
			stacks: [{ name: 'stack-1', instances: { worker: { code } } }],
		})

		const service = listResources(app, 'aws_ecs_service')[0]!

		expect(service.input.desiredCount).toBe(2)
		expect(service.input.deploymentMinimumHealthyPercent).toBe(100)
	})

	it('prefers the instance options over the app defaults', () => {
		const { app } = createTestApp({
			defaults: { instance: { count: 2, deploymentStrategy: 'rolling' } },
			stacks: [{ name: 'stack-1', instances: { worker: { code, count: 1, deploymentStrategy: 'replace' } } }],
		})

		const service = listResources(app, 'aws_ecs_service')[0]!

		expect(service.input.desiredCount).toBe(1)
		expect(service.input.deploymentMinimumHealthyPercent).toBe(0)
	})

	it('keeps the autoscaling target on the count with a rolling deploy', () => {
		const { app } = createTestApp({
			stacks: [{ name: 'stack-1', instances: { worker: { code, count: 3, deploymentStrategy: 'rolling' } } }],
		})

		const target = listResources(app, 'aws_appautoscaling_target')[0]!

		expect(target.input.minCapacity).toBe(3)
		expect(target.input.maxCapacity).toBe(3)
	})

	it.each([{ count: 0 }, { count: 1.5 }, { count: 11 }, { deploymentStrategy: 'blue-green' }])('rejects %o', options => {
		expect(() =>
			createTestApp({
				stacks: [{ name: 'stack-1', instances: { worker: { code, ...options } } }],
			})
		).toThrow()
	})

	it('creates the roles & log group of the task', () => {
		const { app } = createTestApp({
			stacks: [{ name: 'stack-1', instances: { worker: { code, log: '3 days' } } }],
		})

		const roles = listResources(app, 'aws_iam_role').filter(
			meta => meta.input.description === 'test-app--stack-1--instance--worker'
		)
		const logGroup = listResources(app, 'aws_cloudwatch_log_group').find(
			meta => meta.input.name === '/aws/ecs/test-app--stack-1--instance--worker'
		)!

		expect(roles).toHaveLength(2)
		expect(roles.every(meta => meta.input.name.length <= 64)).toBe(true)
		expect(logGroup.input.retentionInDays).toBe(3)
	})

	it('rebuilds the executable when the architecture changes', async () => {
		const workspace = await loadWorkspace(process.cwd())
		const file = join(process.cwd(), 'test', '_fixture', 'bundle', 'handlers.ts')

		const fingerprint = async (architecture: 'arm64' | 'x86_64') => {
			const { builders } = createTestApp({
				stacks: [
					{ name: 'stack-1', instances: { worker: { code: { file: { nocheck: file } }, architecture } } },
				],
			})
			const build = builders.find(entry => entry.type === 'instance')!
			let version: string | undefined

			await build.builder(
				async fingerprint => {
					version = fingerprint

					return { size: 'n/a' }
				},
				{ workspace }
			)

			return version
		}

		const arm = await fingerprint('arm64')
		const x86 = await fingerprint('x86_64')

		expect(arm).toBeDefined()
		expect(arm).toBe(await fingerprint('arm64'))
		expect(arm).not.toBe(x86)
	})

	it('disables logging with a zero retention', () => {
		const { app } = createTestApp({
			stacks: [{ name: 'stack-1', instances: { worker: { code, log: false } } }],
		})

		expect(
			listResources(app, 'aws_cloudwatch_log_group').some(meta => meta.input.name.startsWith('/aws/ecs/'))
		).toBe(false)
	})
})
