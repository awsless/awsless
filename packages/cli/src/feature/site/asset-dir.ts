import { createHash, randomBytes } from 'crypto'

// A site build that puts its files in this dir, under its own build id, gets
// them served by url alone. Every deployment's router has the same route for
// it, so a page loaded before a deploy keeps finding its own files.
export const ASSET_DIR_ENV = 'AWSLESS_ASSET_DIR'

// The first path segment names the site, since a route key can only
// wildcard the first segment & every site needs a key of its own.
export const getSiteAssetPrefix = (stackName: string, siteId: string) => {
	return `_dpl-${createHash('sha256').update(`${stackName}:${siteId}`).digest('hex').slice(0, 8)}`
}

// A fresh build gets a fresh id, so two builds of the same source never mix
// their files in one folder.
export const createSiteBuildId = () => {
	return randomBytes(6).toString('hex')
}

export const formatSiteAssetDir = (prefix: string, buildId: string) => {
	return `${prefix}/${buildId}`
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Turns /<site path>/<prefix>/<build id>/<file> into that build's own folder.
export const formatSiteAssetRewrite = (props: { sitePath: string; prefix: string; folder: string }) => {
	const path = props.sitePath === '/' ? '' : escape(props.sitePath)

	return {
		regex: `^${path}/(${escape(props.prefix)}/([0-9a-f]+)/.*)$`,
		to: `/${props.folder}v-$2/$1`,
	}
}
