import { useSharing as useSharingWith } from '../kit/browser/sharing-react'
import { sharing } from './sharing'

/** Manage the selected space as its owner. @example const { invites, members } = useSharing(spaceId) */
export const useSharing = (spaceId: string | null, limit?: number) => useSharingWith(sharing, spaceId, { limit })
