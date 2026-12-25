import { createHash } from 'crypto'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { build, BuildProps } from '../src/build'
import { shortId } from '../src/util/id'
import { directories, setRoot } from '../src/util/path'
import { createTestApp, listResources } from './_kit'

const code = { file: { nocheck: './handler.ts' } }
const layers = { sharp: { file: { nocheck: './sharp.zip' }, packages: ['sharp'] } }

describe('layer', () => {
	it('publishes a layer version from the zip', () => {
		const { app, shared } = createTestApp({ app: { layers } })

		const layer = listResources(app, 'aws_lambda_layer_version')[0]!
		const zip = listResources(app, 'aws_s3_bucket_object').find(meta => meta.input.key === 'layer/sharp.zip')

		expect(layer.input.layerName).toBe(`test-app--layer--${shortId('sharp')}`)
		expect(layer.input.description).toBe('sharp')
		expect(zip).toBeDefined()
		expect(shared.entry('layer', 'packages', 'sharp')).toEqual(['sharp'])
	})

	it('hashes the zip in a build step, so the deploy only reads the hash', async () => {
		const previousRoot = directories.root
		const root = await mkdtemp(join(tmpdir(), 'awsless-layer-'))
		const file = join(root, 'chromium.zip')
		setRoot(root)

		// The same steps as a deploy. The id has a folder in it, like a scoped package.
		const deploy = async () => {
			const { app, builders } = createTestApp({
				app: { layers: { '@scope/chromium': { file: { nocheck: file } } } },
			})
			const { type, name, builder } = builders.find(builder => builder.type === 'layer')!
			await build(type, name, builder, {} as BuildProps)

			const layer = listResources(app, 'aws_lambda_layer_version')[0]!
			const zip = listResources(app, 'aws_s3_bucket_object').find(
				meta => meta.input.contentType === 'application/zip'
			)!

			return [await zip.input.sourceHash, await layer.input.sourceCodeHash]
		}

		try {
			// Both bytes are invalid text, so reading the zip as text hides the change.
			for (const byte of [0xff, 0xfe]) {
				const data = Buffer.from([0x50, 0x4b, byte])
				const hash = createHash('sha256').update(data).digest('hex')
				await writeFile(file, data)

				expect(await deploy()).toStrictEqual([hash, hash])
			}
		} finally {
			setRoot(previousRoot)
			await rm(root, { recursive: true, force: true })
		}
	})

	it('does not hash the zip in the local dev environment', () => {
		const { builders } = createTestApp({ dev: true, app: { layers } })

		expect(builders.some(builder => builder.type === 'layer')).toBe(false)
	})

	it('attaches the layer to a stand-alone function', () => {
		const { app } = createTestApp({
			app: { layers },
			stacks: [{ name: 'stack-1', functions: { echo: { code, layers: ['sharp'] } } }],
		})

		const lambda = listResources(app, 'aws_lambda_function').find(
			meta => meta.input.functionName === 'test-app--stack-1--function--echo'
		)!

		expect(lambda.input.layers).toHaveLength(1)
	})

	it('rejects an unknown layer', () => {
		expect(() =>
			createTestApp({
				stacks: [{ name: 'stack-1', functions: { echo: { code, layers: ['missing'] } } }],
			})
		).toThrow('Layer "missing" is not defined')
	})
})
