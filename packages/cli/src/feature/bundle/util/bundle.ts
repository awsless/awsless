import { createHash } from 'crypto'
import { readFile, rm, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { generateDependencyHash, generateFileHash } from '@awsless/ts-file-cache'
import { glob } from 'glob'
import { Builder, getBuildPath } from '../../../build/index.js'
import { AppContext, StackContext } from '../../../feature.js'
import { formatByteSize } from '../../../util/byte-size.js'
import { createTempFolder } from '../../../util/temp.js'
import { assertUniqueNames, IncludeFile, listParents, loadIncludedFiles } from '../build/include.js'
import { bundleTypeScriptWithRolldown, formatRouteModuleId } from '../build/rolldown.js'
import { zipFiles } from '../build/zip.js'

// The route protocol strings live in the awsless lib, shared with the handlers.
export { DEPLOYMENT_ID_HEADER, formatRouteKey, ROUTE_HEADER } from 'awsless'

// The web function starts this file of the same code archive, which
// serves the bundle's handler over HTTP (AWS_LAMBDA_NODEJS_ENTRYPOINT).
export const WEB_FUNCTION_ENTRY_FILE = 'web-function.mjs'

const WEB_FUNCTION_ENTRY = `import handler, { startWebFunctionServer } from './index.mjs'

startWebFunctionServer(handler)
`

export type BundleHandler = {
	routeKey: string
	file: string // The file path of the handler code.
	exportName: string // The name of the exported method within the handler code.
	external?: string[]
	importAsString?: string[]
	includeFiles?: IncludeFile[]
	moduleSideEffects?: string[]
}

export const parseExportName = (handler: string) => {
	return handler.split('.').slice(1).join('.') || 'default'
}

export const registerBundleFunction = (
	ctx: StackContext | AppContext,
	routeKey: string,
	props: {
		code: Omit<BundleHandler, 'routeKey' | 'exportName'>
		handler?: string
	}
) => {
	const bundle = ctx.shared.get('bundle', 'main')

	bundle.addHandler({
		routeKey,
		file: props.code.file,
		exportName: parseExportName(props.handler ?? ctx.appConfig.function.handler),
		external: props.code.external,
		importAsString: props.code.importAsString,
		includeFiles: props.code.includeFiles,
		moduleSideEffects: props.code.moduleSideEffects,
	})

	return bundle
}

export const buildBundle = (props: {
	name: string
	minify?: boolean
	external?: string[]
	handlers: BundleHandler[]

	// The code archive is only needed for deploys - dev rebuilds skip
	// the compression to keep reloads fast.
	zip?: boolean

	// Overwrite the bundle runtime location for testing purposes.
	runtime?: string
}): Builder => {
	return async (build, { workspace }) => {
		const runtime = props.runtime ?? join(dirname(fileURLToPath(import.meta.url)), '/handlers/bundle.js')
		const handlers = [...props.handlers].toSorted((a, b) => a.routeKey.localeCompare(b.routeKey))

		// Every route key maps to a lazy import, so a cold start only loads
		// the handler being dispatched. The import query gives each route a
		// private copy of its handler module, so module level state can't
		// leak between routes sharing a file, while everything the handler
		// imports still dedupes into shared chunks.
		const entries = handlers.map(({ routeKey, file, exportName }) => {
			const virtualFile = JSON.stringify(formatRouteModuleId(file, routeKey))

			return `\t${JSON.stringify(routeKey)}: () => import(${virtualFile}).then(module => module[${JSON.stringify(exportName)}]),`
		})

		const entry = `import env from './awsless-env.mjs'

// The environment must be applied before the runtime & handlers are
// loaded, so the real lambda environment always wins over the bundled
// environment.
for (const name in env) {
	process.env[name] ??= env[name]
}

const runtime = await import(${JSON.stringify(runtime)})

// The local dev worker tags console output with the active route. A
// lazy accessor instead of a re-export, since a static re-export would
// hoist the runtime import above the env application.
export const getCurrentRoute = () => runtime.getCurrentRoute?.()

// The web function's entry (web-function.mjs) serves this same bundle over HTTP.
export const startWebFunctionServer = runtime.startWebFunctionServer

// The local dev worker serves a router request the way the web function does.
export const createWebRequest = runtime.createWebRequest
export const writeWebResponse = runtime.writeWebResponse

export default runtime.createBundle({
${entries.join('\n')}
})
`
		// Handlers next to the runtime are prebuilt dist/handlers files outside the ts workspace.
		const hashes = await Promise.all([
			readFile(runtime),
			...handlers.map(handler =>
				dirname(handler.file) === dirname(runtime)
					? readFile(handler.file)
					: generateFileHash(workspace, handler.file)
			),
		])

		const included = await loadIncludedFiles(handlers.flatMap(handler => handler.includeFiles ?? []))

		const hash = createHash('sha1')
			.update(entry)
			.update(WEB_FUNCTION_ENTRY)
			.update(included.hash)
			// The trailing number versions the build output format - bump it
			// when the written artifacts change, so stale caches missing the
			// new artifacts rebuild.
			.update(
				JSON.stringify([
					props.external,
					props.minify,
					handlers.map(h => [h.external, h.importAsString, h.moduleSideEffects]),
					props.zip ?? false,
					5,
				])
			)

		// The prebuilt runtime imports the awsless package from the
		// project's node_modules (see resolveFromRoot), outside the
		// workspace hashes - its subtree hash covers everything the runtime
		// can pull in.
		hash.update(generateDependencyHash(workspace, 'awsless') ?? '')

		for (const item of hashes) {
			hash.update(item)
		}

		const fingerprint = hash.digest('hex')

		return build(fingerprint, async write => {
			await using temp = await createTempFolder(`bundle--${props.name}`)
			const entryFile = join(temp.path, 'entry.ts')

			await writeFile(entryFile, entry)

			const importAsString = handlers.flatMap(handler => handler.importAsString ?? [])
			const moduleSideEffects = handlers.flatMap(handler => handler.moduleSideEffects ?? [])

			const bundle = await bundleTypeScriptWithRolldown({
				file: entryFile,
				minify: props.minify,
				external: [
					'./awsless-env.mjs', // The env file is generated at deploy time.
					...(props.external ?? []),
					...handlers.flatMap(handler => handler.external ?? []),
				],
				importAsString: importAsString.length > 0 ? importAsString : undefined,
				moduleSideEffects: moduleSideEffects.length > 0 ? moduleSideEffects : undefined,
				// The web function's runtime has no AWS SDK of its own.
				bundleAwsSdk: true,
				// The runtime & its sibling handlers must import the app's own
				// awsless, the one the app's handlers import.
				resolveFromRoot: [dirname(runtime)],
			})

			// The new output lands next to the old chunks before the stale
			// ones go: the dev worker of the previous build still lazily
			// imports its route chunks until its restart, so the folder
			// must never be empty in between.
			const filesDir = getBuildPath('bundle', props.name, 'files')
			const files = [
				...bundle.files,
				{ name: WEB_FUNCTION_ENTRY_FILE, code: Buffer.from(WEB_FUNCTION_ENTRY), map: undefined },
			]
			const current = new Set([
				...files.flatMap(file => [file.name, `${file.name}.map`]),
				...included.files.map(file => file.name),
			])

			assertUniqueNames(files, included.files)

			const folders = listParents([...current])
			const remove = async (isUnwanted: (name: string, isFolder: boolean) => boolean) => {
				const entries = await glob('**/*', { cwd: filesDir, dot: true, withFileTypes: true })
				const unwanted = entries.filter(entry => isUnwanted(entry.relativePosix(), entry.isDirectory()))

				await Promise.all(unwanted.map(entry => rm(entry.fullpath(), { recursive: true, force: true })))
			}

			// A folder can't take the place of a file, or the other way around.
			await remove((name, isFolder) => (isFolder ? current.has(name) : folders.has(name)))

			// The code archive is compressed here, in the cached build phase -
			// the deploy-time resolve only injects the env file into it.
			const archive = props.zip
				? await zipFiles([...files.map(file => ({ name: file.name, code: file.code })), ...included.files])
				: undefined

			await Promise.all([
				// The web function's entry & the included files are part of the archive, so they're part of its hash.
				write(
					'HASH',
					createHash('sha1')
						.update(bundle.hash)
						.update(WEB_FUNCTION_ENTRY)
						.update(included.hash)
						.digest('hex')
				),
				archive && write('code.zip', archive),
				...files.map(file => write(`files/${file.name}`, file.code)),
				...files.map(file => file.map && write(`files/${file.name}.map`, file.map)),
				...included.files.map(file => write(`files/${file.name}`, file.code, file.mode)),
			])

			await remove((name, isFolder) => !(isFolder ? folders : current).has(name))

			return {
				size: formatByteSize(
					[...bundle.files, ...included.files].reduce((total, file) => total + file.code.byteLength, 0)
				),
			}
		})
	}
}
