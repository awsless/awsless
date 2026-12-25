import { createHash } from 'crypto'
import { readFile } from 'fs/promises'
import { aws } from '@terraforge/aws'
import { Group } from '@terraforge/core'
import { getBuildPath } from '../../build/index.js'
import { defineFeature } from '../../feature.js'
import { formatByteSize } from '../../util/byte-size.js'
import { shortId } from '../../util/id.js'
import { formatGlobalResourceName } from '../../util/name.js'
import { LayerProps } from './schema.js'

export const layerFeature = defineFeature({
	name: 'layer',
	onApp(ctx) {
		const layers = Object.entries(ctx.appConfig.layers ?? {})

		if (layers.length === 0) {
			return
		}

		for (const [id, _props] of layers) {
			const props = _props as LayerProps
			const group = new Group(ctx.base, 'layer', id)

			// A deploy only gets a few seconds to resolve a hash, which can be
			// too short for a big zip. Nothing is uploaded locally.
			// Any site build can make the zip, so it runs after all of them.
			if (!ctx.dev) {
				ctx.registerBuild(
					'layer',
					id,
					async build => {
						const file = await readFile(props.file)
						const hash = createHash('sha256').update(file).digest('hex')

						return build(hash, async write => {
							await write('HASH', hash)

							return {
								size: formatByteSize(file.byteLength),
							}
						})
					},
					{ order: 1 }
				)
			}

			const sourceHash = $file(getBuildPath('layer', id, 'HASH'))

			const zip = new aws.s3.BucketObject(
				group,
				'zip',
				{
					bucket: ctx.shared.get('asset', 'bucket').name,
					key: `layer/${id}.zip`,
					contentType: 'application/zip',
					source: props.file,
					sourceHash,
				},
				{
					replaceOnChanges: ['bucket', 'key'],
				}
			)

			const layer = new aws.lambda.LayerVersion(
				group,
				'layer',
				{
					layerName: formatGlobalResourceName({
						appName: ctx.appConfig.name,
						resourceType: 'layer',
						resourceName: shortId(id),
					}),
					description: id,
					compatibleArchitectures: props.architecture ? [props.architecture] : undefined,
					compatibleRuntimes: props.runtimes,
					s3Bucket: zip.bucket,
					s3ObjectVersion: zip.versionId,
					s3Key: zip.key,
					sourceCodeHash: sourceHash,
					skipDestroy: true,
				},
				{
					dependsOn: [zip],
					replaceOnChanges: ['sourceCodeHash', 's3ObjectVersion'],
				}
			)

			ctx.shared.add('layer', 'arn', id, layer.arn)
			ctx.shared.add('layer', 'packages', id, props.packages ?? [id])
		}
	},
})
