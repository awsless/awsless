import { createHash } from 'crypto'
import { readFile } from 'fs/promises'
import { Future } from '@terraforge/core'

// $hash reads a file as text, which gives different binary files the same hash.
export const hashFile = (path: string) => {
	return new Future<string>(async resolve => {
		const data = await readFile(path)

		resolve(createHash('sha256').update(data).digest('hex'))
	})
}
