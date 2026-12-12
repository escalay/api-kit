import { createSharingClient } from '../kit/browser/sharing-client'
import { features } from './features'

/** Invitations and members for a space. @example await sharing.members(spaceId) */
export const sharing = createSharingClient({ fetchImpl: features.watchFetch((...args) => fetch(...args)) })
