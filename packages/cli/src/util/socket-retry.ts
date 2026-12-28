import type { MiddlewareStack } from '@aws-sdk/types'

// A kept-alive socket that the server already closed fails the next request
// with these codes, which the sdk's own retry doesn't count as transient.
const SOCKET_ERROR_CODES = ['ERR_SOCKET_CLOSED', 'ECONNABORTED']

const isSocketError = (error: unknown) => {
	return !!error && typeof error === 'object' && SOCKET_ERROR_CODES.includes((error as { code?: string }).code ?? '')
}

// Lets the sdk retry a request whose socket was closed under it, which
// mostly happens before the request ever went out. Long runs of calls like a
// prune otherwise fail on one stale socket.
export const retrySocketErrors = <T extends { middlewareStack: MiddlewareStack<any, any> }>(client: T): T => {
	client.middlewareStack.add(
		next => async args => {
			try {
				return await next(args)
			} catch (error) {
				if (isSocketError(error)) {
					;(error as { $retryable?: object }).$retryable = {}
				}

				throw error
			}
		},
		// Below the retry middleware, so it sees the error before the retry decision.
		{ step: 'deserialize', name: 'awslessRetrySocketErrors' }
	)

	return client
}
