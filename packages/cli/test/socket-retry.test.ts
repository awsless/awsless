import { Readable } from 'stream'
import { DeleteAliasCommand, GetAliasCommand, LambdaClient } from '@aws-sdk/client-lambda'
import { describe, expect, it } from 'vitest'
import { retrySocketErrors } from '../src/util/socket-retry'

const socketClosed = () => Object.assign(new Error('Socket is closed'), { code: 'ERR_SOCKET_CLOSED' })

// A client whose requests fail with the given errors first, then succeed.
const createClient = (errors: Error[], body: () => Readable = () => Readable.from([])) => {
	let calls = 0
	const client = new LambdaClient({
		region: 'us-east-1',
		credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
		requestHandler: {
			handle: async () => {
				calls++
				const error = errors.shift()

				if (error) {
					throw error
				}

				return { response: { statusCode: 200, headers: {}, body: body() } }
			},
		},
	})

	return { client, calls: () => calls }
}

describe('socket error retry', () => {
	it('should retry a request whose socket was closed under it', async () => {
		const { client, calls } = createClient([socketClosed()])

		await retrySocketErrors(client).send(new DeleteAliasCommand({ FunctionName: 'fn', Name: 'main-1' }))

		expect(calls()).toBe(2)
	})

	it('should find a closed socket under the error that wraps it', async () => {
		const { client, calls } = createClient([new Error('send failed', { cause: socketClosed() })])

		await retrySocketErrors(client).send(new DeleteAliasCommand({ FunctionName: 'fn', Name: 'main-1' }))

		expect(calls()).toBe(2)
	})

	it('should never repeat a request whose response was cut off, since it may have gone through', async () => {
		const cutOff = () =>
			new Readable({
				read() {
					this.destroy(socketClosed())
				},
			})
		const { client, calls } = createClient([], cutOff)

		await expect(
			retrySocketErrors(client).send(new GetAliasCommand({ FunctionName: 'fn', Name: 'main-1' }))
		).rejects.toThrow()
		expect(calls()).toBe(1)
	})

	it('should leave other errors to the sdk', async () => {
		const { client, calls } = createClient([new Error('broken')])

		await expect(
			retrySocketErrors(client).send(new DeleteAliasCommand({ FunctionName: 'fn', Name: 'main-1' }))
		).rejects.toThrow('broken')
		expect(calls()).toBe(1)
	})

	it('should fail without it', async () => {
		const { client } = createClient([socketClosed()])

		await expect(client.send(new DeleteAliasCommand({ FunctionName: 'fn', Name: 'main-1' }))).rejects.toThrow(
			'Socket is closed'
		)
	})
})
