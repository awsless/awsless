import { createHash } from 'crypto'
import { readFile, stat } from 'fs/promises'
import { join } from 'path'
import { glob } from 'glob'
import { ExpectedError } from '../../../error.js'
import { File } from './zip.js'

export type IncludeFile = {
	key: string // The path in the code archive.
	file: string // A local file or folder.
}

export type IncludedFile = File & { mode: number }

const listFiles = async ({ key, file }: IncludeFile) => {
	if (!(await stat(file)).isDirectory()) {
		return [{ name: key, path: file }]
	}

	const names = await glob('**/*', {
		cwd: file,
		dot: true,
		nodir: true,
		follow: true,
		posix: true,
		ignore: '**/.DS_Store',
	})

	if (names.length === 0) {
		throw new ExpectedError(`Can't include "${file}", because the folder is empty.`)
	}

	return names.map(name => ({ name: `${key}/${name}`, path: join(file, name) }))
}

// The files that go along with the code, and a hash for when they change. The
// hash is empty without files, so it changes nothing for other functions.
export const loadIncludedFiles = async (includes: IncludeFile[] = []) => {
	const paths = new Map<string, string>()

	for (const { name, path } of (await Promise.all(includes.map(listFiles))).flat()) {
		// Handlers in the same bundle can include the same file.
		if ((paths.get(name) ?? path) !== path) {
			throw new ExpectedError(`Can't include both "${paths.get(name)}" and "${path}" as "${name}".`)
		}

		paths.set(name, path)
	}

	const files: IncludedFile[] = await Promise.all(
		[...paths]
			.toSorted(([a], [b]) => (a < b ? -1 : 1))
			.map(async ([name, path]) => ({
				name,
				code: await readFile(path),
				// Only if it can run matters, so every computer makes the same archive.
				mode: (await stat(path)).mode & 0o111 ? 0o755 : 0o644,
			}))
	)

	const hash = createHash('sha1')

	for (const { name, code, mode } of files) {
		hash.update(JSON.stringify([name, mode, code.byteLength])).update(code)
	}

	return { files, hash: files.length > 0 ? hash.digest('hex') : '' }
}

export const assertUniqueNames = (files: File[], included: File[]) => {
	const names = new Set(['awsless-env.mjs', ...files.map(file => file.name)])

	for (const { name } of included) {
		if (names.has(name)) {
			throw new ExpectedError(`Can't include a file as "${name}", because the code has a file with that name.`)
		}
	}
}
