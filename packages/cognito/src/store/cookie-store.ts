import cookie from 'js-cookie'
import { Store, StoreData } from './store'

const browser = typeof window !== 'undefined'

// Browsers drop a cookie over 4096 bytes, and the name & attributes count too.
// A longer value continues in the cookies `name~1`, `name~2`, ...
const maxSize = 3500

export class CookieStore implements Store {
	private serverSideData: StoreData = {}

	constructor(private prefix = '') {}

	hydrate(serverSideData: StoreData) {
		this.serverSideData = serverSideData

		return this
	}

	private read(name: string) {
		return browser ? cookie.get(name) : this.serverSideData[name]
	}

	private write(name: string, value: string) {
		if (browser) {
			cookie.set(name, value, {
				secure: location.hostname !== 'localhost',
				expires: 3650,
				sameSite: 'strict',
			})
		} else {
			this.serverSideData[name] = value
		}
	}

	private delete(name: string) {
		if (browser) {
			cookie.remove(name)
		} else {
			delete this.serverSideData[name]
		}
	}

	private deleteFrom(name: string, index: number) {
		while (typeof this.read(`${name}~${index}`) !== 'undefined') {
			this.delete(`${name}~${index++}`)
		}
	}

	get<T>(key: string) {
		const name = this.prefix + key
		let value = this.read(name)

		if (typeof value === 'undefined') {
			return
		}

		for (let index = 1; ; index++) {
			const part = this.read(`${name}~${index}`)

			if (typeof part === 'undefined') {
				break
			}

			value += part
		}

		try {
			return JSON.parse(value) as T
		} catch {
			return value as T
		}
	}

	set(key: string, value: unknown) {
		const name = this.prefix + key
		const parts = ['']
		let size = 0

		for (const char of JSON.stringify(value)) {
			// The cookie holds the encoded value, so that is the size that counts.
			const length = encodeURIComponent(char).length

			if (size + length > maxSize) {
				parts.push('')
				size = 0
			}

			parts[parts.length - 1] += char
			size += length
		}

		parts.forEach((part, index) => {
			this.write(index === 0 ? name : `${name}~${index}`, part)
		})

		// A shorter value must not be read together with what is left of a longer one.
		this.deleteFrom(name, parts.length)

		return this
	}

	remove(key: string) {
		const name = this.prefix + key

		this.delete(name)
		this.deleteFrom(name, 1)

		return this
	}
}
