import { Injectable } from '@nestjs/common'
import type { DBTransaction } from '../../../infrastructure/database/interfaces/database.interface.js'
import { SharesManager } from '../../shares/services/shares-manager.service.js'
import { SpacesManager } from '../../spaces/services/spaces-manager.service.js'
import { UsersQueries } from './users-queries.service.js'

@Injectable()
export class GroupsManager {
  constructor(
    private readonly usersQueries: UsersQueries,
    private readonly spacesManager: SpacesManager,
    private readonly sharesManager: SharesManager
  ) {}

  revokeMemberships<T>(
    groupIds: string[] | ((tx: DBTransaction) => Promise<string[]>),
    userIds: string[] | undefined,
    change: (tx: DBTransaction) => Promise<T>,
    formerAdminId?: string
  ): Promise<T> {
    return this.sharesManager.inPermissionTransaction(async (transaction) => {
      const memberships = await this.usersQueries.groupMemberships(
        typeof groupIds === 'function' ? await groupIds(transaction.tx) : groupIds,
        userIds,
        transaction.tx
      )
      if (!memberships.length && !formerAdminId) return change(transaction.tx)

      // Capture the grants first, since deleting a group also deletes its grants.
      const revokeSpaceAccess = memberships.length ? await this.spacesManager.captureSpaceGroupRevocation(memberships, transaction) : undefined
      const revokeShareAccess = memberships.length ? await this.sharesManager.captureShareGroupRevocation(memberships, transaction) : undefined
      const result = await change(transaction.tx)
      if (result !== false) {
        await revokeSpaceAccess?.()
        await revokeShareAccess?.()
        if (formerAdminId) await this.sharesManager.revokeAdminShareAccess(formerAdminId, transaction)
        if (memberships.length) {
          const affectedUsers = [...new Set(memberships.map(({ userId }) => userId))]
          transaction.afterCommit.push(() => this.usersQueries.clearWhiteListCaches(affectedUsers))
        }
      }
      return result
    })
  }
}
