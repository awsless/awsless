import { createHmac } from 'crypto'
import { kebabCase } from 'change-case'
import { shortId } from './id.js'

export const formatGlobalResourceName = (opt: {
	appName: string
	resourceType: string
	resourceName: string
	seperator?: string
	prefix?: string
	postfix?: string
}) => {
	return [
		//
		opt.prefix,
		opt.appName,
		opt.resourceType,
		opt.resourceName,
		opt.postfix,
	]
		.filter(v => typeof v === 'string')
		.map(v => kebabCase(v) || v)
		.join(opt.seperator ?? '--')
}

// Every resource name of an app starts with this prefix.
export const getAppNamePrefix = (appName: string) => {
	return `${kebabCase(appName)}--`
}

// The bundle's Lambda function: invokes, queues, streams, crons and the
// routes that need its layers.
export const getEventFunctionName = (appName: string) => {
	return formatGlobalResourceName({
		appName,
		resourceType: 'bundle',
		resourceName: 'event',
	})
}

// The bundle's Lambda Web Function: the routers' bundle routes over HTTP.
export const getWebFunctionName = (appName: string) => {
	return formatGlobalResourceName({
		appName,
		resourceType: 'bundle',
		resourceName: 'web',
	})
}

// The endpoint promotion moves to the live revision. Route tables written
// before deployments had endpoints of their own still call it.
export const WEB_FUNCTION_ENDPOINT_NAME = 'router'

// A deployment's own endpoint on a web function, which its route tables call,
// so a promotion moves the html & its assets in one route table flip.
// A deployment id ('<branch>-<seq>') never equals the live endpoint's name.
export const formatDeploymentEndpointName = (deploymentId: string) => {
	// Endpoint names stop at 64 characters, a branch name doesn't.
	return deploymentId.length <= 64 ? deploymentId : `${deploymentId.slice(0, 53)}-${shortId(deploymentId)}`
}

export const formatLocalResourceName = (opt: {
	appName: string
	stackName: string
	resourceType: string
	resourceName: string
	seperator?: string
	prefix?: string
	postfix?: string
}) => {
	return [
		//
		opt.prefix,
		opt.appName,
		opt.stackName,
		opt.resourceType,
		opt.resourceName,
		opt.postfix,
	]
		.filter(v => typeof v === 'string')
		.map(v => kebabCase(v) || v)
		.join(opt.seperator ?? '--')
}

// Some AWS names have a tight length limit. A name that fits stays as is,
// so resources that already exist are never renamed. A longer one becomes
// the short prefix plus an id of the full name.
export const limitResourceNameLength = (opt: { name: string; shortPrefix: string; maxLength: number }) => {
	if (opt.name.length <= opt.maxLength) {
		return opt.name
	}

	const id = shortId(opt.name)
	const prefix = opt.shortPrefix.substring(0, opt.maxLength - id.length - 1).replace(/-+$/, '')

	return `${prefix}-${id}`
}

export const generateGlobalAppId = (opt: { accountId: string; region: string; appName: string }) => {
	return createHmac('sha1', 'awsless')
		.update(opt.accountId)
		.update(opt.region)
		.update(opt.appName)
		.digest('hex')
		.substring(0, 8)
}
