import { CookieStore } from '../src/index'

describe('CookieStore', () => {
	const cookies: Record<string, string> = {}
	const store = new CookieStore('pool.').hydrate(cookies)
	const sizes = () => Object.values(cookies).map(value => encodeURIComponent(value).length)

	it('keeps a short value in one cookie', () => {
		store.set('device', { key: 'a' })

		expect(cookies).toStrictEqual({ 'pool.device': '{"key":"a"}' })
		expect(store.get('device')).toStrictEqual({ key: 'a' })
	})

	it('spreads a long value over cookies a browser will keep', () => {
		const token = { id: 'a'.repeat(1100), access: 'b'.repeat(1200), refresh: '"é '.repeat(400) }

		store.set('token', token)

		expect(Object.keys(cookies)).toStrictEqual(['pool.device', 'pool.token', 'pool.token~1', 'pool.token~2'])
		expect(Math.max(...sizes())).toBeLessThanOrEqual(3500)
		expect(store.get('token')).toStrictEqual(token)
		expect(new CookieStore('pool.').hydrate({ ...cookies }).get('token')).toStrictEqual(token)
	})

	it('drops the cookies a shorter value no longer needs', () => {
		store.set('token', { id: 'a'.repeat(4000) })

		expect(Object.keys(cookies)).toStrictEqual(['pool.device', 'pool.token', 'pool.token~1'])
		expect(store.get('token')).toStrictEqual({ id: 'a'.repeat(4000) })

		store.set('token', { id: 'a' })

		expect(Object.keys(cookies)).toStrictEqual(['pool.device', 'pool.token'])
		expect(store.get('token')).toStrictEqual({ id: 'a' })
	})

	it('removes every cookie of a value', () => {
		store.set('token', { id: 'a'.repeat(8000) })
		store.remove('token')

		expect(cookies).toStrictEqual({ 'pool.device': '{"key":"a"}' })
		expect(store.get('token')).toBeUndefined()
	})
})
