import type { MiddlewareStack } from '@aws-sdk/types'

const isSocketClosed = (error: unknown): boolean => {
	if (!error || typeof error !== 'object') {
		return false
	}

	return (
		(error as { code?: string }).code === 'ERR_SOCKET_CLOSED' ||
		isSocketClosed((error as { cause?: unknown }).cause)
	)
}

// A kept-alive socket the server already closed fails the write, so the
// request never reached AWS & even a mutation is safe to send again.
export const retrySocketErrors = <T extends { middlewareStack: MiddlewareStack<any, any> }>(client: T): T => {
	client.middlewareStack.add(
		next => async args => {
			try {
				return await next(args)
			} catch (error) {
				if (isSocketClosed(error)) {
					;(error as { $retryable?: object }).$retryable = {}
				}

				throw error
			}
		},
		// Only around sending: a socket closing while the response is read
		// might follow a request that went through.
		{ step: 'deserialize', priority: 'low', name: 'awslessRetrySocketErrors' }
	)

	return client
}
