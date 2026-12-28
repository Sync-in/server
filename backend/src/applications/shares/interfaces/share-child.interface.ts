import type { ACTION } from '../../../common/constants.js'
import type { File } from '../../files/core/schemas/file.interface.js'
import type { ShareMembers } from '../schemas/share-members.interface.js'
import type { Share } from '../schemas/share.interface.js'
import type { ShareSelection } from './share-identity.interface.js'

export interface ShareChildQuery extends Pick<Share, 'id' | 'parentId' | 'type' | 'alias' | 'name'> {
  type: number
  alias: string
  name: string
  ownerLogin: string | null
  ownerFullName: string | null
  ownerEmail: string | null
  fileMime: string | null
}

export interface ShareChildMember {
  id: string
  userId: string | null
  userPermissions: string
  shareId: Share['id']
  shareAlias: string
  shareName: string
}

export type ShareDeletionRow = ShareSelection &
  Pick<Share, 'parentId'> &
  Pick<ShareMembers, 'userId' | 'linkId'> &
  Pick<File, 'shareExternalId'> & { anchorShareExternalId: File['shareExternalId'] }

export interface ShareDeletionNotifications {
  actorId?: string
  notifyMembers?: boolean
  branchOwnerAction?: ACTION.DELETE | ACTION.DELETE_PERMANENTLY | null
}
