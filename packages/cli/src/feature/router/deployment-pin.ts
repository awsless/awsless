import { createHmac } from 'crypto'
import { hours, toSeconds } from '@awsless/duration'

// The viewer request function hands the signed cookie to the viewer
// response function, which is the only one that can set it.
export const DEPLOYMENT_PIN_HEADER = 'x-awsless-pin'

// How long a page keeps getting its own deployment's files & code. It also
// bounds how long a viewer can hold on to a deployment that was replaced.
export const DEPLOYMENT_PIN_VALIDITY = hours(12)

export type DeploymentPin = {
	name: string
	// The viewer request function signs the pinned deployment & its expiry with this secret.
	secret: string
	// The root domain lets every router of the app on it share the pin.
	domain?: string
	validity: number
}

const getPinSecret = (appId: string) => {
	return createHmac('sha256', appId).update('awsless:router:deployment-pin:secret').digest('hex')
}

// A deployment id names the branch it came from, so viewers get this opaque
// token instead. The router function derives the same one from the live id.
export const formatDeploymentPinToken = (secret: string, deploymentId: string) => {
	return createHmac('sha256', secret).update(`token:${deploymentId}`).digest('hex').slice(0, 16)
}

export const getDeploymentPinToken = (appId: string, deploymentId: string) => {
	return formatDeploymentPinToken(getPinSecret(appId), deploymentId)
}

// A deployment is app wide, so one cookie per app pins every router the
// same way. The app's id keeps apps on one root domain from pinning each other.
export const createDeploymentPin = (props: { appId: string; domain?: string }): DeploymentPin => {
	return {
		name: `awsless-dpl-${createHmac('sha256', props.appId).update('awsless:router:deployment-pin:cookie').digest('hex').slice(0, 8)}`,
		secret: getPinSecret(props.appId),
		domain: props.domain,
		validity: toSeconds(DEPLOYMENT_PIN_VALIDITY),
	}
}
