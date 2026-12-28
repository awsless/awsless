import { createHash } from 'crypto'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashFile } from '../src/util/hash'
import { createTestApp, listResources } from './_kit'

describe('hash of static files', () => {
	let root: string

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), 'awsless-hash-'))
	})

	afterAll(async () => {
		await rm(root, { recursive: true, force: true })
	})

	it('should hash the bytes of the static files of images & stores', async () => {
		const origin = { static: { nocheck: root } }

		// Both bytes are invalid text, so reading the file as text hides the change.
		for (const byte of [0xff, 0xfe]) {
			const data = Buffer.from([0x89, byte])
			await writeFile(join(root, 'logo.png'), data)

			const { app, ready } = createTestApp({
				app: { router: { main: {} } },
				stacks: [
					{
						name: 'stack-1',
						images: {
							photos: { router: 'main', path: '/photos', presets: {}, extensions: { webp: {} }, origin },
						},
						stores: { files: origin },
					},
				],
			})

			ready()

			const files = listResources(app, 'aws_s3_bucket_object').filter(
				meta => meta.input.source === join(root, 'logo.png')
			)

			expect(await Promise.all(files.map(meta => meta.input.sourceHash))).toStrictEqual(
				Array(2).fill(createHash('sha256').update(data).digest('hex'))
			)
		}
	})

	it('should fail on a file that is gone', async () => {
		await expect(Promise.resolve(hashFile(join(root, 'missing.png')))).rejects.toThrow('ENOENT')
	})
})
