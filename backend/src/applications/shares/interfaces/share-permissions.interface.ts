import type { ACTION } from '../../../common/constants.js'
import type { DBTransaction } from '../../../infrastructure/database/interfaces/database.interface.js'
import type { ShareMemberDto } from '../dto/create-or-update-share.dto.js'

export type ShareWithFileRootPermissions<T> = T & { fileRootPermissions?: string | null }

export type ShareMemberGrant = Pick<ShareMemberDto, 'id' | 'type' | 'permissions'>

export interface MemberPermissionContext {
  ignoredUserIds?: ReadonlySet<string>
  hasImplicitAdminAccess?: boolean
  loadedGroupMemberships?: ReadonlyMap<string, string[]>
}

export interface SharePermissionTransaction {
  tx: DBTransaction
  shareCache: { aliases: Set<string>; identities: boolean }
  // Cache invalidation and notifications run after the database commits.
  afterCommit: (() => Promise<void>)[]
}

export type AppliedMemberChange<T extends Pick<ShareMemberDto, 'id' | 'type'>> =
  | { action: ACTION.ADD; member: T }
  | { action: ACTION.UPDATE; member: Pick<T, 'id' | 'type'>; changes: Partial<Omit<T, 'id' | 'type'>> }
  | { action: ACTION.DELETE; member: Pick<T, 'id' | 'type'> }

export interface UpdateMembersResult<T extends Pick<ShareMemberDto, 'id' | 'type'>> {
  status: Record<Exclude<ACTION, ACTION.DELETE_PERMANENTLY>, { userIds: string[]; groupIds: string[] }>
  applied: AppliedMemberChange<T>[]
}
