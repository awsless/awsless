import { extname } from 'path'
import { contentType, lookup } from 'mime-types'

// A Brotli file counts as the file inside it, because the browser unpacks it.
const withoutEncoding = (file: string) => {
	return getContentEncoding(file) ? file.slice(0, -extname(file).length) : file
}

export const getContentEncoding = (file: string) => {
	return extname(file) === '.br' ? 'br' : undefined
}

export const getCacheControl = (file: string) => {
	switch (lookup(withoutEncoding(file))) {
		case false:
		case 'text/html':
		case 'application/json':
		case 'application/manifest+json':
		case 'application/manifest':
		case 'text/markdown':
			return 's-maxage=31536000, max-age=0'

		default:
			return `public, max-age=31536000, immutable`
	}
}

export const getContentType = (file: string) => {
	return contentType(extname(withoutEncoding(file))) || 'text/html; charset=utf-8'
}
