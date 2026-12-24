import { execFile } from 'child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { pathToFileURL } from 'url'
import { promisify } from 'util'
import { loadWorkspace } from '@awsless/ts-file-cache'
import JSZip from 'jszip'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build, getBuildPath } from '../src/build'
import { zipWithEnvFile } from '../src/feature/bundle/build/zip'
import { buildBundle, BundleHandler } from '../src/feature/bundle/util'
import { EventFunctionSchema } from '../src/feature/function/schema'
import { directories, setRoot } from '../src/util/path'
import { createTestApp } from './_kit'

const run = promisify(execFile)

describe('include files', { timeout: 60_000 }, () => {
	const previousRoot = directories.root
	let workspace: Awaited<ReturnType<typeof loadWorkspace>>
	let root: string

	const path = (...names: string[]) => join(root, ...names)

	const write = async (name: string, data: string, mode = 0o644) => {
		await mkdir(dirname(path(name)), { recursive: true })
		await writeFile(path(name), data)
		await chmod(path(name), mode)
	}

	// A handler that runs the included program, the way an app would.
	beforeAll(async () => {
		workspace = await loadWorkspace(process.cwd())
		// Inside the package, because the entry of a function imports awsless.
		await mkdir(join(previousRoot, '.awsless/temp'), { recursive: true })
		root = await mkdtemp(join(previousRoot, '.awsless/temp/include-files-'))
		setRoot(root)

		await write('engine/run', '#!/bin/sh\necho "engine one"\n', 0o755)
		await write('engine/data/words.txt', 'words')
		await write('engine/.DS_Store', 'junk')
		await write(
			'handler.ts',
			`import { execFileSync } from 'node:child_process'
			import { join } from 'node:path'
			export default () => execFileSync(join(import.meta.dirname, 'engine/run')).toString()`
		)
	})

	afterAll(async () => {
		setRoot(previousRoot)
		await rm(root, { recursive: true, force: true })
	})

	const handler = (includeFiles: BundleHandler['includeFiles'], id = 'run'): BundleHandler => ({
		routeKey: `stack:function:${id}`,
		file: path('handler.ts'),
		exportName: 'default',
		includeFiles,
	})

	const buildHandlers = (...handlers: BundleHandler[]) => {
		const runtime = join(previousRoot, 'dist/handlers/bundle.js')

		return build('bundle', 'test', buildBundle({ name: 'test', runtime, minify: false, zip: true, handlers }), {
			workspace,
		})
	}

	const readHash = () => readFile(getBuildPath('bundle', 'test', 'HASH'), 'utf8')

	const unzip = async (archive: string) => {
		const folder = await mkdtemp(path('unzipped-'))
		const file = join(folder, 'deploy.zip')
		await writeFile(file, await zipWithEnvFile(await readFile(archive), Buffer.from('export default {}')))
		await run('unzip', ['-q', file, '-d', folder])

		return folder
	}

	it('should run an included program from the deployed archive', async () => {
		const include = [{ key: 'engine', file: path('engine') }]
		await buildHandlers(handler(include), handler(include, 'again'))

		const folder = await unzip(getBuildPath('bundle', 'test', 'code.zip'))
		const bundle = await import(pathToFileURL(join(folder, 'index.mjs')).href)

		await expect(bundle.default({ '$awsless-route': 'stack:function:run', event: {} }, {})).resolves.toBe(
			'engine one\n'
		)
		expect(await readFile(join(folder, 'engine/data/words.txt'), 'utf8')).toBe('words')
		expect(await readdir(join(folder, 'engine'))).not.toContain('.DS_Store')

		// Lambda runs the code as another user.
		expect((await stat(join(folder, 'engine/run'))).mode & 0o777).toBe(0o755)
		expect((await stat(join(folder, 'index.mjs'))).mode & 0o004).toBe(0o004)
	})

	it('should build again when an included file changes', async () => {
		const include = [{ key: 'engine', file: path('engine') }]
		const before = await readHash()

		expect(await buildHandlers(handler(include), handler(include, 'again'))).toMatchObject({ cached: true })
		await write('engine/run', '#!/bin/sh\necho "engine two"\n', 0o755)
		expect(await buildHandlers(handler(include), handler(include, 'again'))).toMatchObject({ cached: false })
		expect(await readHash()).not.toBe(before)

		// The local worker runs it from the build folder.
		const { stdout } = await run(getBuildPath('bundle', 'test', 'files/engine/run'))
		expect(stdout).toBe('engine two\n')
	})

	it('should remove files that are no longer included', async () => {
		await buildHandlers(handler([{ key: 'words.txt', file: path('engine/data/words.txt') }]))

		expect(await readFile(getBuildPath('bundle', 'test', 'files/words.txt'), 'utf8')).toBe('words')
		await expect(stat(getBuildPath('bundle', 'test', 'files/engine/run'))).rejects.toThrow('ENOENT')
	})

	it('should swap a file for a folder and back', async () => {
		const file = [{ key: 'swap', file: path('engine/run') }]
		const folder = [{ key: 'swap', file: path('engine') }]
		const files = getBuildPath('bundle', 'test', 'files')

		await buildHandlers(handler(file))
		await buildHandlers(handler(folder))
		expect(await readdir(join(files, 'swap'))).toEqual(['data', 'run'])

		await buildHandlers(handler(file))
		expect((await stat(join(files, 'swap'))).isFile()).toBe(true)

		await buildHandlers(handler(folder))
		await buildHandlers(handler([]))
		expect(await readdir(files)).not.toContain('swap')
	})

	it.each([
		['engine/run', 'as "engine/run"'],
		['engine/run/more', 'both as a file and as a folder'],
		['index.mjs', 'the code has a file with that name'],
		['INDEX.mjs', 'the code has a file with that name'],
		['index.mjs.map', 'the code has a file with that name'],
		['index.mjs/more', 'the code has a file with that name'],
	])('should refuse "%s" when the name is taken', async (key, message) => {
		await expect(
			buildHandlers(
				handler([{ key: 'engine', file: path('engine') }]),
				handler([{ key, file: path('handler.ts') }], 'other')
			)
		).rejects.toThrow(message)
	})

	it('should name the file that is missing', async () => {
		await expect(buildHandlers(handler([{ key: 'a', file: path('missing') }]))).rejects.toThrow(
			`Can't include "${path('missing')}"`
		)
	})

	it('should refuse an empty folder', async () => {
		await mkdir(path('empty'), { recursive: true })
		await expect(buildHandlers(handler([{ key: 'empty', file: path('empty') }]))).rejects.toThrow('is empty')
	})

	it('should include files in a function with a lambda of its own', async () => {
		const { builders } = createTestApp({
			stacks: [
				{
					name: 'stack',
					functions: {
						run: {
							memorySize: '1 GB',
							code: {
								file: { nocheck: path('handler.ts') },
								includeFiles: [{ key: 'engine', file: { nocheck: path('engine') } }],
							},
						},
					},
				},
			],
		})
		const { type, name, builder } = builders.find(({ name }) => name.endsWith('--function--run'))!

		expect(await build(type, name, builder, { workspace })).toMatchObject({ cached: false })

		const archive = await JSZip.loadAsync(await readFile(getBuildPath(type, name, 'code.zip')))
		expect(archive.file('engine/run')!.unixPermissions).toBe(0o100755)

		const before = await readFile(getBuildPath(type, name, 'HASH'), 'utf8')
		await write('engine/run', '#!/bin/sh\necho "engine three"\n', 0o755)

		expect(await build(type, name, builder, { workspace })).toMatchObject({ cached: false })
		expect(await readFile(getBuildPath(type, name, 'HASH'), 'utf8')).not.toBe(before)
	})

	it.each(['/engine', '../engine', 'data/../engine', './engine', 'engine/', ''])(
		'should refuse the key "%s"',
		key => {
			const code = { file: { nocheck: './a.ts' }, includeFiles: [{ key, file: { nocheck: './b' } }] }

			expect(() => EventFunctionSchema.parse({ code })).toThrow('Must be a relative path')
		}
	)
})
