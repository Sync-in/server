import { createMock } from '@golevelup/ts-vitest'
import type { DBTransaction } from '../../../infrastructure/database/interfaces/database.interface.js'
import type { SharePermissionTransaction } from '../../shares/interfaces/share-permissions.interface.js'
import type { SharesManager } from '../../shares/services/shares-manager.service.js'
import type { SpacesManager } from '../../spaces/services/spaces-manager.service.js'
import { GroupsManager } from './groups-manager.service.js'
import type { UsersQueries } from './users-queries.service.js'

describe(GroupsManager.name, () => {
  it('revokes implicit share rights after the administrator is demoted without removing group memberships', async () => {
    const tx = {} as DBTransaction
    const transaction: SharePermissionTransaction = { tx, afterCommit: [], shareCache: { aliases: new Set(), identities: false } }
    const usersQueries = createMock<UsersQueries>({ groupMemberships: vi.fn().mockResolvedValue([]) })
    const spacesManager = createMock<SpacesManager>()
    const sharesManager = createMock<SharesManager>({
      inPermissionTransaction: async <T>(work: (transaction: SharePermissionTransaction) => Promise<T>) => work(transaction),
      revokeAdminShareAccess: vi.fn().mockResolvedValue(undefined)
    })
    const manager = new GroupsManager(usersQueries, spacesManager, sharesManager)
    const demoteAdministrator = vi.fn().mockResolvedValue(undefined)

    await manager.revokeMemberships([], ['42'], demoteAdministrator, '42')

    expect(demoteAdministrator).toHaveBeenCalledWith(tx, false)
    expect(sharesManager.revokeAdminShareAccess).toHaveBeenCalledWith('42', transaction)
    expect(demoteAdministrator).toHaveBeenCalledBefore(vi.mocked(sharesManager.revokeAdminShareAccess))
    expect(spacesManager.captureSpaceGroupRevocation).not.toHaveBeenCalled()
    expect(sharesManager.captureShareGroupRevocation).not.toHaveBeenCalled()
  })

  it('captures both grants before removing memberships and revokes them in the same transaction', async () => {
    const tx = {} as DBTransaction
    const transaction: SharePermissionTransaction = { tx, afterCommit: [], shareCache: { aliases: new Set(), identities: false } }
    const memberships = [{ groupId: '5', userId: '42' }]
    const revokeSpaceAccess = vi.fn().mockResolvedValue(undefined)
    const revokeShareAccess = vi.fn().mockResolvedValue(undefined)
    const usersQueries = createMock<UsersQueries>({
      groupMemberships: vi.fn().mockResolvedValue(memberships),
      clearWhiteListCaches: vi.fn().mockResolvedValue(undefined),
      clearWebDAVAuthCache: vi.fn().mockResolvedValue(undefined)
    })
    const spacesManager = createMock<SpacesManager>({ captureSpaceGroupRevocation: vi.fn().mockResolvedValue(revokeSpaceAccess) })
    const sharesManager = createMock<SharesManager>({
      inPermissionTransaction: async <T>(work: (transaction: SharePermissionTransaction) => Promise<T>) => work(transaction),
      captureShareGroupRevocation: vi.fn().mockResolvedValue(revokeShareAccess)
    })
    const manager = new GroupsManager(usersQueries, spacesManager, sharesManager)
    const removeMembership = vi.fn().mockResolvedValue(true)

    await expect(manager.revokeMemberships(['5'], ['42'], removeMembership)).resolves.toBe(true)

    expect(usersQueries.groupMemberships).toHaveBeenCalledWith(['5'], ['42'], tx)
    expect(spacesManager.captureSpaceGroupRevocation).toHaveBeenCalledWith(memberships, transaction)
    expect(sharesManager.captureShareGroupRevocation).toHaveBeenCalledWith(memberships, transaction)
    expect(vi.mocked(spacesManager.captureSpaceGroupRevocation)).toHaveBeenCalledBefore(removeMembership)
    expect(vi.mocked(sharesManager.captureShareGroupRevocation)).toHaveBeenCalledBefore(removeMembership)
    expect(removeMembership).toHaveBeenCalledWith(tx, true)
    expect(removeMembership).toHaveBeenCalledBefore(revokeSpaceAccess)
    expect(removeMembership).toHaveBeenCalledBefore(revokeShareAccess)
    expect(usersQueries.clearWhiteListCaches).not.toHaveBeenCalled()
    expect(usersQueries.clearWebDAVAuthCache).not.toHaveBeenCalled()
    await Promise.all(transaction.afterCommit.map((effect) => effect()))
    expect(usersQueries.clearWhiteListCaches).toHaveBeenCalledWith(['42'])
    expect(usersQueries.clearWebDAVAuthCache).toHaveBeenCalledExactlyOnceWith(['42'])
  })
})
