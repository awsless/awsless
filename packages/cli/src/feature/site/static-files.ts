import { createHash } from 'crypto'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { glob } from 'glob'
import promiseLimit from 'p-limit'

export const listStaticFiles = (directory: string) => {
	return glob.sync('**', { cwd: directory, nodir: true }).toSorted()
}

export const hashStaticFiles = async (directory: string) => {
	const files = listStaticFiles(directory)

	// A site can be gigabytes, so only a few files are in memory at once.
	const limit = promiseLimit(16)
	let size = 0

	const hashes = await Promise.all(
		files.map(file =>
			limit(async () => {
				const data = await readFile(join(directory, file))
				size += data.byteLength

				return createHash('sha256').update(data).digest('hex')
			})
		)
	)

	const hash = createHash('sha1')

	for (const [index, file] of files.entries()) {
		hash.update(file)
		hash.update(hashes[index]!)
	}

	return { hash: hash.digest('hex'), size }
}
