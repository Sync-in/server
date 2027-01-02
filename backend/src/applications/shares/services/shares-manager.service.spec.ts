import { HttpException, HttpStatus } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { ACTION } from '../../../common/constants.js'
import * as commonFunctions from '../../../common/functions.js'
import { intersectPermissions } from '../../../common/shared.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import type { DBTransaction } from '../../../infrastructure/database/interfaces/database.interface.js'
import { LINK_TYPE } from '../../links/constants/links.js'
import { LinksQueries } from '../../links/services/links-queries.service.js'
import { NOTIFICATION_APP_EVENT } from '../../notifications/constants/notifications.js'
import { NotificationsManager } from '../../notifications/services/notifications-manager.service.js'
import { SPACE_OPERATION } from '../../spaces/constants/spaces.js'
import { SpaceEnv } from '../../spaces/models/space-env.model.js'
import { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import * as permissionsUtils from '../../spaces/utils/permissions.js'
import { MEMBER_TYPE } from '../../users/constants/member.js'
import { GUEST_PERMISSION, USER_ROLE } from '../../users/constants/user.js'
import { UsersQueries } from '../../users/services/users-queries.service.js'
import { SHARE_ALL_OPERATIONS } from '../constants/shares.js'
import { createOrUpdateShareSchema } from '../dto/create-or-update-share.dto.js'
import { SharesManager } from './shares-manager.service.js'
import { SharesQueries } from './shares-queries.service.js'
import { FilesQuotaManager } from '../../files/quota/services/files-quota-manager.service.js'
import * as filesUtils from '../../files/core/utils/files.js'
import { UserModel } from '../../users/models/user.model.js'

// Mock classes and utility modules used by SharesManager
vi.mock('../../spaces/models/space-env.model.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../spaces/models/space-env.model.js')>()
  return {
    SpaceEnv: class extends actual.SpaceEnv {
      override envPermissions = 'ENV_PERMS'
      override setPermissions = vi.fn()
    }
  }
})

vi.mock('../../spaces/utils/permissions.js', () => ({
  havePermission: vi.fn(),
  haveSpacePermission: vi.fn(),
  removePermissions: vi.fn(() => 'trimmed')
}))

vi.mock('../../../common/functions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../common/functions.js')>()
  return {
    ...actual,
    generateShortUUID: vi.fn(),
    hashPassword: vi.fn()
  }
})

vi.mock('../../../common/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../common/shared.js')>()
  return {
    ...actual,
    intersectPermissions: vi.fn()
  }
})

describe(SharesManager.name, () => {
  let service: SharesManager
  const tx = {} as DBTransaction

  // Mocks
  const databaseMock = { transaction: (work: (transaction: DBTransaction) => Promise<unknown>) => work(tx) }
  const notificationsManagerMock = {
    create: vi.fn().mockResolvedValue(undefined),
    sendEmailNotification: vi.fn().mockResolvedValue(undefined)
  }

  const spacesQueriesMock = {
    permissions: vi.fn(),
    getOrCreateSpaceFile: vi.fn(),
    clearSpaceMemberCaches: vi.fn().mockResolvedValue(undefined)
  }

  const usersQueriesMock = {
    createUserOrGuest: vi.fn(),
    deleteGuestLink: vi.fn(),
    usersWhitelist: vi.fn().mockResolvedValue([]),
    groupsWhitelist: vi.fn().mockResolvedValue([]),
    groupMemberships: vi.fn().mockResolvedValue([]),
    adminUserIds: vi.fn()
  }

  const linksQueriesMock = {
    isUniqueUUID: vi.fn(),
    isReservedUUID: vi.fn(),
    allLinksFromSpaceOrShare: vi.fn(),
    createLinkToSpaceOrShare: vi.fn(),
    updateLinkFromSpaceOrShare: vi.fn(),
    linkFromShare: vi.fn(),
    linkFromSpace: vi.fn()
  }

  const sharesQueriesMock = {
    permissions: vi.fn(),
    findHighestParentShare: vi.fn(),
    shareEnv: vi.fn(),
    listShareLinks: vi.fn(),
    getShareWithMembers: vi.fn(),
    createShare: vi.fn(),
    updateShare: vi.fn(),
    fileDeletionDependencies: vi.fn(),
    selectShares: vi.fn(),
    selectShareGroupGrants: vi.fn(),
    selectShareUserGrants: vi.fn(),
    selectChildShareOwners: vi.fn(),
    selectParentSharesFromSpaceId: vi.fn(),
    childShareAliasesForInvalidation: vi.fn(),
    sharesCascadingFromShares: vi.fn(),
    sharesCascadingFromChildren: vi.fn(),
    deleteShare: vi.fn(),
    membersFromChildSharesPermissions: vi.fn(),
    membersFromSharesPermissions: vi.fn(),
    updateMember: vi.fn(),
    updateMembers: vi.fn(),
    shareExistsForOwner: vi.fn(),
    childExistsForShareOwner: vi.fn(),
    shareExistsForAlias: vi.fn(),
    clearCacheIdentities: vi.fn().mockResolvedValue(true),
    clearCachePermissions: vi.fn().mockResolvedValue(true),
    clearCachePermissionEntries: vi.fn().mockResolvedValue(undefined)
  }

  const user = { id: '1', isAdmin: false } as any

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: DB_TOKEN_PROVIDER, useValue: databaseMock },
        {
          provide: FilesQuotaManager,
          useValue: { updateStorageQuota: vi.fn().mockResolvedValue(undefined) }
        },
        { provide: NotificationsManager, useValue: notificationsManagerMock },
        { provide: SpacesQueries, useValue: spacesQueriesMock },
        { provide: UsersQueries, useValue: usersQueriesMock },
        { provide: LinksQueries, useValue: linksQueriesMock },
        { provide: SharesQueries, useValue: sharesQueriesMock },
        SharesManager
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<SharesManager>(SharesManager)
  })

  beforeEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('should be defined', () => {
    expect(service).toBeDefined()
  })

  it('only reads grants for affected reshare owners and clears the cache for every former member', async () => {
    sharesQueriesMock.selectShareGroupGrants.mockResolvedValueOnce([
      { shareId: '51', ownerId: '1', groupId: '21', permissions: 'm' },
      { shareId: '52', ownerId: '1', groupId: '22', permissions: 'm' }
    ])
    sharesQueriesMock.selectChildShareOwners.mockResolvedValueOnce([
      { parentId: '51', ownerId: '41' },
      { parentId: '52', ownerId: '41' }
    ])
    sharesQueriesMock.selectShareUserGrants.mockResolvedValueOnce([{ id: '41', permissions: '' }])
    sharesQueriesMock.membersFromChildSharesPermissions.mockResolvedValueOnce([])

    await service.inPermissionTransaction(async (transaction) => {
      const revoke = await service.captureShareGroupRevocation(
        [
          { groupId: '21', userId: '41' },
          { groupId: '22', userId: '42' }
        ],
        transaction
      )
      await revoke()
      expect(sharesQueriesMock.clearCachePermissions).not.toHaveBeenCalled()
    })

    expect(sharesQueriesMock.selectChildShareOwners).toHaveBeenCalledExactlyOnceWith(['51', '52'], ['41', '42'], tx)
    expect(sharesQueriesMock.selectShareUserGrants).toHaveBeenCalledExactlyOnceWith('51', ['41'], tx)
    expect(sharesQueriesMock.clearCachePermissions).toHaveBeenCalledExactlyOnceWith('*', ['41', '42'])
  })

  describe('setAllowedPermissions', () => {
    it('sets all operations when the user is the file owner (personal space case)', async () => {
      const share: any = { file: { ownerId: user.id, permissions: '' } }
      await service.setAllowedPermissions(user, share)
      expect(share.file.permissions).toBe(SHARE_ALL_OPERATIONS)
    })

    it('uses space permissions when file has a space alias', async () => {
      spacesQueriesMock.permissions.mockResolvedValueOnce({ any: 'thing' })
      const share: any = {
        file: { ownerId: '999', space: { alias: 'space-1', root: { alias: 'root' } }, permissions: undefined }
      }
      await service.setAllowedPermissions(user, share)
      expect(spacesQueriesMock.permissions).toHaveBeenCalledWith(user.id, 'space-1', 'root')
      expect(share.file.ownerId).toBeNull()
      expect(share.file.permissions).toBe('ENV_PERMS')
    })

    it('uses parent share permissions when parent alias is present', async () => {
      sharesQueriesMock.permissions.mockResolvedValueOnce({ permissions: 'PARENT_PERMS' })
      const share: any = {
        ownerId: '77',
        parent: { alias: 'parent-share' },
        file: { permissions: undefined }
      }
      await service.setAllowedPermissions(user, share)
      expect(sharesQueriesMock.permissions).toHaveBeenCalledWith(user.id, 'parent-share', +user.isAdmin)
      expect(share.file.permissions).toBe('PARENT_PERMS')
    })

    it('throws Bad Request when missing required information', async () => {
      const share: any = { file: {}, parent: {} }
      await expect(service.setAllowedPermissions(user, share)).rejects.toEqual(new HttpException('Missing information', HttpStatus.BAD_REQUEST))
    })
  })

  describe('createShare', () => {
    it.each([
      { description: 'omitted', space: { alias: 'space-1' }, rootAlias: null },
      { description: 'null', space: { alias: 'space-1', root: null }, rootAlias: null },
      { description: 'empty', space: { alias: 'space-1', root: { alias: '' } }, rootAlias: null },
      { description: 'named', space: { alias: 'space-1', root: { alias: 'root' } }, rootAlias: 'root' }
    ])('uses the same alias for space permissions and path resolution ($description root)', async ({ space, rootAlias }) => {
      sharesQueriesMock.shareExistsForAlias.mockResolvedValueOnce(false)
      spacesQueriesMock.permissions.mockResolvedValueOnce({
        id: '7',
        alias: space.alias,
        root: rootAlias ? { id: '9', alias: rootAlias, externalPath: '/mnt/space-root' } : undefined
      })
      vi.mocked(permissionsUtils.havePermission).mockReturnValueOnce(true)
      const setPaths = vi.spyOn(SpaceEnv.prototype, 'setPaths')
      vi.spyOn(filesUtils, 'isPathExists').mockResolvedValueOnce(false)

      const dto = createOrUpdateShareSchema.parse({
        name: 'Shared file',
        file: { id: '42', path: rootAlias ? `${rootAlias}/file.txt` : 'file.txt', space }
      })

      await expect(service.createShare(user, dto)).rejects.toEqual(new HttpException('The location does not exist', HttpStatus.NOT_FOUND))
      expect(spacesQueriesMock.permissions).toHaveBeenCalledExactlyOnceWith(user.id, space.alias, rootAlias)
      expect(setPaths).toHaveBeenCalledExactlyOnceWith(user, rootAlias, ['file.txt'])
    })

    it('forbids creating a share from a space without the share outside permission', async () => {
      sharesQueriesMock.shareExistsForAlias.mockResolvedValueOnce(undefined)
      spacesQueriesMock.permissions.mockResolvedValueOnce({ id: '7', alias: 'space-1' })
      vi.mocked(permissionsUtils.havePermission).mockReturnValueOnce(false)

      const createShareDto: any = {
        name: 'Shared file',
        enabled: true,
        externalPath: null,
        file: {
          id: '42',
          ownerId: null,
          path: 'root/file.txt',
          space: { alias: 'space-1', root: { alias: 'root' } }
        },
        members: [],
        links: []
      }

      await expect(service.createShare(user, createShareDto)).rejects.toEqual(
        new HttpException('You are not allowed to do this action', HttpStatus.FORBIDDEN)
      )
      expect(permissionsUtils.havePermission).toHaveBeenCalledWith('ENV_PERMS', SPACE_OPERATION.SHARE_OUTSIDE)
      expect(sharesQueriesMock.createShare).not.toHaveBeenCalled()
    })

    it('forbids creating a share from a disabled space even with the share outside permission', async () => {
      sharesQueriesMock.shareExistsForAlias.mockResolvedValueOnce(false)
      spacesQueriesMock.permissions.mockResolvedValueOnce({ id: '7', alias: 'space-1', enabled: false })
      vi.mocked(permissionsUtils.havePermission).mockReturnValueOnce(true)

      const dto = createOrUpdateShareSchema.parse({
        name: 'Shared file',
        enabled: true,
        file: { id: '42', path: 'file.txt', space: { alias: 'space-1' } }
      })

      await expect(service.createShare(user, dto)).rejects.toEqual(new HttpException('Space is disabled', HttpStatus.FORBIDDEN))
      expect(sharesQueriesMock.createShare).not.toHaveBeenCalled()
    })
  })

  describe('getShareWithMembers', () => {
    it('returns the share and calls setAllowedPermissions', async () => {
      const share: any = { id: '10', file: {} }
      sharesQueriesMock.getShareWithMembers.mockResolvedValueOnce(share)
      const spy = vi.spyOn(service, 'setAllowedPermissions').mockResolvedValueOnce(void 0)

      const result = await service.getShareWithMembers(user, '10', true)

      expect(result).toBe(share)
      expect(spy).toHaveBeenCalledWith(user, share, true)
    })

    it('throws Forbidden when share is not found or not authorized', async () => {
      sharesQueriesMock.getShareWithMembers.mockResolvedValueOnce(null)
      await expect(service.getShareWithMembers(user, '99', false)).rejects.toEqual(new HttpException('Unauthorized', HttpStatus.FORBIDDEN))
    })
  })

  describe('updateShare link permission delegation', () => {
    it('intersects new link permissions before creating the link', async () => {
      const share = { id: '10', name: 'Share', file: { permissions: 'so' }, members: [] } as any
      const link = { id: '-1', permissions: 'a:m:d', linkSettings: { uuid: 'new-link' } } as any
      vi.spyOn(service, 'getShareWithMembers').mockResolvedValue(share)
      sharesQueriesMock.updateShare.mockResolvedValueOnce(true)
      vi.mocked(intersectPermissions).mockReturnValueOnce('')
      const createLinkSpy = vi.spyOn<any, any>(service as any, 'createLinkFromSpaceOrShare').mockResolvedValue(void 0)
      vi.spyOn<any, any>(service as any, 'notifyGuestLink').mockResolvedValue(void 0)

      await service.updateShare(user, share.id, { name: share.name, members: [], links: [link] } as any)

      expect(intersectPermissions).toHaveBeenCalledWith('so', 'a:m:d')
      expect(createLinkSpy).toHaveBeenCalledWith(user, 'new-link', share.id, LINK_TYPE.SHARE, expect.objectContaining({ permissions: '' }))
    })

    it.each(['members', 'links'])('does not add an invisible user from %s with a link ID', async (collection) => {
      const link = { id: '3', type: MEMBER_TYPE.USER, linkId: '4', permissions: '' }
      const share = { id: '10', alias: 'share', name: 'Share', storageQuota: null, file: { ownerId: user.id }, members: [link] }
      sharesQueriesMock.getShareWithMembers.mockResolvedValueOnce(share).mockResolvedValueOnce(share)
      sharesQueriesMock.updateShare.mockResolvedValueOnce(true)
      sharesQueriesMock.updateMembers.mockResolvedValueOnce({ status: {}, applied: [] })
      usersQueriesMock.usersWhitelist.mockResolvedValueOnce([])
      vi.mocked(intersectPermissions).mockReturnValueOnce('').mockReturnValueOnce('')

      const hiddenMember = { id: '2', type: MEMBER_TYPE.USER, linkId: '42' }
      const dto = createOrUpdateShareSchema.parse({
        name: share.name,
        members: collection === 'members' ? [hiddenMember] : [],
        links: collection === 'links' ? [link, hiddenMember] : [link]
      })

      await service.updateShare(user, share.id, dto)

      expect(sharesQueriesMock.updateMembers).toHaveBeenCalledExactlyOnceWith(share.id, [], [], [], undefined)
    })
  })

  it('clears cached denials when adding a member to a share', async () => {
    const member = { id: '2', type: MEMBER_TYPE.USER, permissions: SPACE_OPERATION.MODIFY }
    const share = { id: '10', alias: 'share', name: 'Share', storageQuota: null, file: { ownerId: user.id }, members: [] }
    sharesQueriesMock.getShareWithMembers.mockResolvedValueOnce(share).mockResolvedValueOnce(share)
    sharesQueriesMock.updateShare.mockResolvedValueOnce(true)
    usersQueriesMock.usersWhitelist.mockResolvedValueOnce([member.id])
    vi.mocked(intersectPermissions).mockReturnValueOnce(member.permissions)
    sharesQueriesMock.updateMembers.mockResolvedValueOnce({
      status: {
        [ACTION.ADD]: { userIds: [member.id], groupIds: [] },
        [ACTION.UPDATE]: { userIds: [], groupIds: [] },
        [ACTION.DELETE]: { userIds: [], groupIds: [] }
      },
      applied: [{ action: ACTION.ADD, member }]
    })

    await service.updateShare(user, share.id, createOrUpdateShareSchema.parse({ name: share.name, members: [member] }))

    expect(sharesQueriesMock.clearCachePermissions).toHaveBeenCalledExactlyOnceWith(share.alias)
    expect(sharesQueriesMock.updateMembers.mock.invocationCallOrder[0]).toBeLessThan(
      sharesQueriesMock.clearCachePermissions.mock.invocationCallOrder[0]
    )
  })

  it('uses the loss-of-parent message only for the reshare whose owner actually lost access', async () => {
    const previousGroup = { id: '20', type: MEMBER_TYPE.GROUP, permissions: SPACE_OPERATION.MODIFY }
    const nextGroup = { ...previousGroup, id: '21' }
    const directMember = { ...previousGroup, id: '5', type: MEMBER_TYPE.USER }
    const share = {
      id: '10',
      ownerId: '2',
      alias: 'share',
      name: 'Share',
      storageQuota: null,
      file: { ownerId: user.id },
      members: [previousGroup, directMember]
    }
    const child = { id: '11', ownerId: '4', alias: 'child', name: 'Child share', parentId: share.id, userId: '4', linkId: null }
    const descendant = { ...child, id: '12', ownerId: '8', alias: 'descendant', name: 'Descendant share', parentId: child.id, userId: '8' }
    const memberships = [
      ...['2', '3', '4', '5'].map((userId) => ({ userId, groupId: previousGroup.id })),
      ...['3', '6'].map((userId) => ({ userId, groupId: nextGroup.id }))
    ]
    const findMemberships = async (groupIds: string[], userIds?: string[]) =>
      memberships.filter(({ groupId, userId }) => groupIds.includes(groupId) && (!userIds || userIds.includes(userId)))
    usersQueriesMock.groupMemberships
      .mockImplementationOnce(findMemberships)
      .mockImplementationOnce(findMemberships)
      .mockImplementationOnce(findMemberships)
    usersQueriesMock.groupsWhitelist.mockResolvedValueOnce([nextGroup.id])
    sharesQueriesMock.getShareWithMembers.mockResolvedValueOnce(share).mockResolvedValueOnce(share)
    sharesQueriesMock.updateShare.mockResolvedValueOnce(true)
    sharesQueriesMock.updateMembers.mockResolvedValueOnce({
      status: {
        [ACTION.ADD]: { userIds: [], groupIds: [nextGroup.id] },
        [ACTION.UPDATE]: { userIds: [], groupIds: [] },
        [ACTION.DELETE]: { userIds: [], groupIds: [previousGroup.id] }
      },
      applied: [
        { action: ACTION.ADD, member: nextGroup },
        { action: ACTION.DELETE, member: previousGroup }
      ]
    })
    sharesQueriesMock.sharesCascadingFromChildren.mockResolvedValueOnce([child, descendant])
    sharesQueriesMock.deleteShare.mockResolvedValueOnce(true).mockResolvedValueOnce(true)
    vi.mocked(intersectPermissions).mockReturnValueOnce(nextGroup.permissions).mockReturnValueOnce(directMember.permissions)

    await service.updateShare(user, share.id, createOrUpdateShareSchema.parse({ name: share.name, members: [nextGroup, directMember] }))

    expect(notificationsManagerMock.create).toHaveBeenCalledTimes(4)
    expect(notificationsManagerMock.create).toHaveBeenCalledWith(['6'], expect.objectContaining({ element: share.name }), {
      author: user,
      action: ACTION.ADD
    })
    expect(notificationsManagerMock.create).toHaveBeenCalledWith([share.ownerId, '4'], expect.objectContaining({ element: share.name }), {
      author: user,
      action: ACTION.DELETE
    })
    expect(notificationsManagerMock.create).toHaveBeenCalledWith(
      [child.ownerId],
      expect.objectContaining({ element: child.name, event: NOTIFICATION_APP_EVENT.SHARES_WITHOUT_OWNER[ACTION.DELETE_PERMANENTLY] }),
      { author: undefined, action: ACTION.DELETE_PERMANENTLY }
    )
    expect(notificationsManagerMock.create).toHaveBeenCalledWith(
      [descendant.ownerId],
      expect.objectContaining({ element: descendant.name, event: NOTIFICATION_APP_EVENT.SHARES_WITHOUT_OWNER[ACTION.DELETE] }),
      { author: undefined, action: ACTION.DELETE }
    )
  })

  it.each([
    { ownerId: '3', change: 'gains' },
    { ownerId: '5', change: 'loses' }
  ])('notifies a reshare owner who $change access and scopes unchanged groups to affected users', async ({ ownerId }) => {
    const stableGroup = { id: '20', type: MEMBER_TYPE.GROUP, permissions: SPACE_OPERATION.MODIFY }
    const userGrant = { type: MEMBER_TYPE.USER, permissions: stableGroup.permissions }
    const addedMembers = [
      { ...userGrant, id: '2' },
      { ...userGrant, id: '3' }
    ]
    const removedMembers = [
      { ...userGrant, id: '4' },
      { ...userGrant, id: '5' }
    ]
    const share = {
      id: '10',
      ownerId,
      alias: 'share',
      name: 'Share',
      storageQuota: null,
      parent: { id: '9', alias: 'parent', ownerId: user.id },
      file: {},
      members: [stableGroup, ...removedMembers]
    }
    const members = [stableGroup, ...addedMembers]
    usersQueriesMock.usersWhitelist.mockResolvedValueOnce(addedMembers.map(({ id }) => id))
    usersQueriesMock.groupMemberships.mockResolvedValueOnce([{ groupId: stableGroup.id, userId: '4' }]).mockResolvedValueOnce([
      { groupId: stableGroup.id, userId: '2' },
      { groupId: stableGroup.id, userId: '4' }
    ])
    sharesQueriesMock.getShareWithMembers.mockResolvedValueOnce(share).mockResolvedValueOnce({ ...share, members })
    sharesQueriesMock.childExistsForShareOwner.mockResolvedValueOnce(true)
    sharesQueriesMock.permissions
      .mockResolvedValueOnce({ permissions: SHARE_ALL_OPERATIONS })
      .mockResolvedValueOnce({ permissions: SHARE_ALL_OPERATIONS })
    sharesQueriesMock.updateShare.mockResolvedValueOnce(true)
    sharesQueriesMock.updateMembers.mockResolvedValueOnce({
      status: {
        [ACTION.ADD]: { userIds: ['2', '3'], groupIds: [] },
        [ACTION.UPDATE]: { userIds: [], groupIds: [] },
        [ACTION.DELETE]: { userIds: ['4', '5'], groupIds: [] }
      },
      applied: [
        ...addedMembers.map((member) => ({ action: ACTION.ADD, member })),
        ...removedMembers.map((member) => ({ action: ACTION.DELETE, member }))
      ]
    })
    sharesQueriesMock.sharesCascadingFromChildren.mockResolvedValueOnce([])
    for (const member of members) vi.mocked(intersectPermissions).mockReturnValueOnce(member.permissions)

    await service.updateChildShare(user, share.parent.id, share.id, createOrUpdateShareSchema.parse({ name: share.name, members }))

    expect(usersQueriesMock.groupMemberships).toHaveBeenCalledTimes(2)
    expect(usersQueriesMock.groupMemberships).toHaveBeenNthCalledWith(1, [stableGroup.id], ['4', '5'], tx)
    expect(usersQueriesMock.groupMemberships).toHaveBeenNthCalledWith(2, [stableGroup.id], ['2', '3', '4', '5'])
    expect(notificationsManagerMock.create).toHaveBeenCalledTimes(2)
    expect(notificationsManagerMock.create).toHaveBeenCalledWith(['3'], expect.objectContaining({ element: share.name }), {
      author: user,
      action: ACTION.ADD
    })
    expect(notificationsManagerMock.create).toHaveBeenCalledWith(['5'], expect.objectContaining({ element: share.name }), {
      author: user,
      action: ACTION.DELETE
    })
  })

  describe('updateShare group removal', () => {
    afterEach(() => {
      usersQueriesMock.groupsWhitelist.mockReset().mockResolvedValue([])
      vi.mocked(permissionsUtils.removePermissions).mockReset().mockReturnValue('trimmed')
    })

    it.each([
      { outcome: 'removes MODIFY when the other group is only visible', remainingGroupMembership: false, insertedPermissions: undefined },
      { outcome: 'keeps MODIFY when the other group still grants it', remainingGroupMembership: true, insertedPermissions: undefined },
      {
        outcome: 'removes MODIFY when only the first of two replacement group entries was inserted',
        remainingGroupMembership: true,
        insertedPermissions: SPACE_OPERATION.ADD
      }
    ])('$outcome', async ({ remainingGroupMembership, insertedPermissions }) => {
      const alice = { id: '2', type: MEMBER_TYPE.USER, permissions: SPACE_OPERATION.SHARE_OUTSIDE }
      const removedGroup = { id: '20', type: MEMBER_TYPE.GROUP, permissions: SPACE_OPERATION.MODIFY }
      const remainingGroup = { id: '30', type: MEMBER_TYPE.GROUP, permissions: SPACE_OPERATION.MODIFY }
      const insertedGroup = insertedPermissions ? { ...remainingGroup, permissions: insertedPermissions, linkSettings: null } : undefined
      const requestedMembers = [alice, ...(insertedGroup ? [insertedGroup] : []), remainingGroup]
      const share = {
        id: '10',
        alias: 'share',
        name: 'Share',
        storageQuota: null,
        file: { ownerId: user.id },
        members: [alice, removedGroup, ...(insertedGroup ? [] : [remainingGroup])]
      }
      const childMember = {
        id: '61',
        userId: '3',
        userPermissions: `${SPACE_OPERATION.ADD}:${SPACE_OPERATION.MODIFY}`,
        shareId: '51',
        shareAlias: 'descendant',
        shareName: 'Descendant share'
      }
      const childGroupMember = {
        ...childMember,
        id: '62',
        userId: null,
        shareId: '52',
        shareAlias: 'group-descendant',
        shareName: 'Group descendant share'
      }
      sharesQueriesMock.getShareWithMembers.mockResolvedValueOnce(share).mockResolvedValueOnce(share)
      sharesQueriesMock.updateShare.mockResolvedValueOnce(true)
      sharesQueriesMock.updateMembers.mockResolvedValueOnce({
        status: {
          [ACTION.ADD]: { userIds: [], groupIds: insertedGroup ? [insertedGroup.id] : [] },
          [ACTION.UPDATE]: { userIds: [], groupIds: [] },
          [ACTION.DELETE]: { userIds: [], groupIds: [removedGroup.id] }
        },
        applied: [
          ...(insertedGroup ? [{ action: ACTION.ADD, member: insertedGroup }] : []),
          { action: ACTION.DELETE, member: { id: removedGroup.id, type: removedGroup.type } }
        ]
      })
      sharesQueriesMock.membersFromChildSharesPermissions.mockResolvedValue([childMember, childGroupMember])
      sharesQueriesMock.updateMember.mockResolvedValue(true)
      usersQueriesMock.groupsWhitelist.mockResolvedValue([remainingGroup.id])
      usersQueriesMock.groupMemberships
        .mockResolvedValueOnce([{ userId: alice.id, groupId: removedGroup.id }])
        .mockResolvedValueOnce(remainingGroupMembership ? [{ userId: alice.id, groupId: remainingGroup.id }] : [])
        .mockResolvedValueOnce([{ userId: alice.id, groupId: removedGroup.id }])
      if (!insertedGroup) {
        usersQueriesMock.groupMemberships.mockResolvedValueOnce(remainingGroupMembership ? [{ userId: alice.id, groupId: remainingGroup.id }] : [])
      }
      for (const member of requestedMembers) vi.mocked(intersectPermissions).mockReturnValueOnce(member.permissions)
      vi.mocked(permissionsUtils.removePermissions).mockReturnValue(SPACE_OPERATION.ADD)
      await service.updateShare(user, share.id, createOrUpdateShareSchema.parse({ name: share.name, members: requestedMembers }))

      expect(notificationsManagerMock.create).not.toHaveBeenCalled()
      expect(sharesQueriesMock.clearCacheIdentities).toHaveBeenCalledExactlyOnceWith()
      if (remainingGroupMembership && !insertedGroup) {
        expect(sharesQueriesMock.updateMember).not.toHaveBeenCalled()
        expect(sharesQueriesMock.clearCachePermissionEntries).toHaveBeenCalledExactlyOnceWith(new Set([share.alias]))
      } else {
        expect(sharesQueriesMock.membersFromChildSharesPermissions).toHaveBeenCalledWith(share.id, [alice.id], SPACE_OPERATION.MODIFY, tx)
        expect(sharesQueriesMock.updateMember).toHaveBeenCalledWith({ permissions: SPACE_OPERATION.ADD }, { id: childMember.id }, tx)
        expect(sharesQueriesMock.updateMember).toHaveBeenCalledWith({ permissions: SPACE_OPERATION.ADD }, { id: childGroupMember.id }, tx)
        expect(sharesQueriesMock.clearCachePermissionEntries).toHaveBeenCalledExactlyOnceWith(
          new Set([share.alias, childMember.shareAlias, childGroupMember.shareAlias])
        )
      }
    })
  })

  it('keeps child shares when an administrator loses explicit membership in an external root', async () => {
    const admin = new UserModel({ id: '1', role: USER_ROLE.ADMINISTRATOR })
    const removedAdmin = { id: '2', type: MEMBER_TYPE.USER, permissions: SPACE_OPERATION.MODIFY }
    const share = {
      id: '10',
      alias: 'archive',
      name: 'Archive',
      ownerId: null,
      externalPath: '/mnt/archive',
      storageQuota: null,
      file: {},
      members: [removedAdmin]
    }
    sharesQueriesMock.getShareWithMembers.mockResolvedValueOnce(share).mockResolvedValueOnce(share)
    sharesQueriesMock.updateShare.mockResolvedValueOnce(true)
    sharesQueriesMock.updateMembers.mockResolvedValueOnce({
      status: {
        [ACTION.ADD]: { userIds: [], groupIds: [] },
        [ACTION.UPDATE]: { userIds: [], groupIds: [] },
        [ACTION.DELETE]: { userIds: [removedAdmin.id], groupIds: [] }
      },
      applied: [{ action: ACTION.DELETE, member: { id: removedAdmin.id, type: removedAdmin.type } }]
    })
    usersQueriesMock.adminUserIds.mockResolvedValueOnce([removedAdmin.id]).mockResolvedValueOnce([removedAdmin.id])
    await service.updateShare(admin, share.id, createOrUpdateShareSchema.parse({ name: share.name, externalPath: share.externalPath }))

    expect(sharesQueriesMock.sharesCascadingFromChildren).not.toHaveBeenCalled()
    expect(sharesQueriesMock.membersFromChildSharesPermissions).not.toHaveBeenCalled()
    expect(notificationsManagerMock.create).not.toHaveBeenCalled()
  })

  it('waits for invalidation of the revoked permissions before returning the updated share', async () => {
    const member = { id: '2', type: MEMBER_TYPE.USER, permissions: `${SPACE_OPERATION.MODIFY}:${SPACE_OPERATION.SHARE_OUTSIDE}` }
    const share = { id: '10', alias: 'share', name: 'Share', storageQuota: null, file: { ownerId: user.id }, members: [member] }
    const updatedMember = { ...member, permissions: SPACE_OPERATION.SHARE_OUTSIDE }
    const descendant = {
      id: '61',
      userId: null,
      userPermissions: `${SPACE_OPERATION.ADD}:${SPACE_OPERATION.MODIFY}`,
      shareId: '51',
      shareAlias: 'descendant',
      shareName: 'Descendant share'
    }
    sharesQueriesMock.getShareWithMembers.mockResolvedValueOnce(share).mockResolvedValueOnce({ ...share, members: [updatedMember] })
    sharesQueriesMock.updateShare.mockResolvedValueOnce(true)
    sharesQueriesMock.updateMembers.mockResolvedValueOnce({
      status: {
        [ACTION.ADD]: { userIds: [], groupIds: [] },
        [ACTION.UPDATE]: { userIds: [member.id], groupIds: [] },
        [ACTION.DELETE]: { userIds: [], groupIds: [] }
      },
      applied: [{ action: ACTION.UPDATE, member, changes: { permissions: updatedMember.permissions } }]
    })
    sharesQueriesMock.membersFromChildSharesPermissions.mockResolvedValueOnce([descendant])
    vi.mocked(intersectPermissions).mockReturnValueOnce(updatedMember.permissions)
    vi.mocked(permissionsUtils.removePermissions).mockReturnValueOnce(SPACE_OPERATION.ADD)

    sharesQueriesMock.updateMember.mockResolvedValueOnce(true)
    let finishInvalidation!: () => void
    sharesQueriesMock.clearCachePermissionEntries.mockReturnValueOnce(new Promise<void>((resolve) => (finishInvalidation = resolve)))

    let completed = false
    const request = service
      .updateShare(user, share.id, createOrUpdateShareSchema.parse({ name: share.name, members: [updatedMember] }))
      .then((result) => {
        completed = true
        return result
      })
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(sharesQueriesMock.clearCachePermissionEntries).toHaveBeenCalledExactlyOnceWith(new Set([share.alias, descendant.shareAlias]))
      expect(completed).toBe(false)
    } finally {
      finishInvalidation()
      await request
    }
    expect(await request).toMatchObject({ members: [updatedMember] })
  })

  it('invalidates deleted and reduced space-share branches together after commit and before notifications', async () => {
    const firstDeleted = { id: '30', ownerId: '2', alias: 'deleted-first', name: 'First deleted share', parentId: null, shareExternalId: null }
    const secondDeleted = { id: '31', ownerId: '3', alias: 'deleted-second', name: 'Second deleted share', parentId: null, shareExternalId: null }
    const deletedChild = { ...firstDeleted, id: '32', alias: 'deleted-child', name: 'Deleted reshare', parentId: firstDeleted.id }
    const firstReduced = { id: '40', ownerId: '4', alias: 'reduced-first', name: 'First reduced share' }
    const secondReduced = { id: '41', ownerId: '5', alias: 'reduced-second', name: 'Second reduced share' }
    const reducedMembers = [firstReduced, secondReduced].map(({ id, alias, name }, index) => ({
      id: `${61 + index}`,
      userId: '7',
      userPermissions: `${SPACE_OPERATION.ADD}:${SPACE_OPERATION.MODIFY}`,
      shareId: id,
      shareAlias: alias,
      shareName: name
    }))
    sharesQueriesMock.selectParentSharesFromSpaceId.mockResolvedValueOnce([firstDeleted, firstReduced, secondDeleted, secondReduced])
    sharesQueriesMock.sharesCascadingFromShares.mockResolvedValueOnce([
      { ...firstDeleted, userId: '7' },
      { ...deletedChild, userId: null },
      { ...secondDeleted, userId: '8' }
    ])
    sharesQueriesMock.deleteShare.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true)
    sharesQueriesMock.membersFromSharesPermissions.mockResolvedValueOnce(reducedMembers)
    sharesQueriesMock.updateMember.mockResolvedValueOnce(true).mockResolvedValueOnce(true)
    vi.mocked(permissionsUtils.removePermissions).mockReturnValueOnce(SPACE_OPERATION.ADD).mockReturnValueOnce(SPACE_OPERATION.ADD)

    vi.spyOn(databaseMock, 'transaction').mockImplementationOnce(async (work) => {
      const result = await work(tx)
      expect(sharesQueriesMock.clearCachePermissionEntries).not.toHaveBeenCalled()
      expect(sharesQueriesMock.clearCacheIdentities).not.toHaveBeenCalled()
      expect(notificationsManagerMock.create).not.toHaveBeenCalled()
      return result
    })

    let finishInvalidation!: () => void
    sharesQueriesMock.clearCachePermissionEntries.mockReturnValueOnce(new Promise<void>((resolve) => (finishInvalidation = resolve)))
    const changes = service.inPermissionTransaction((transaction) =>
      service.updateSharesFromSpace(
        '99',
        {
          usersWithoutAccess: new Set([firstDeleted.ownerId, secondDeleted.ownerId]),
          reducedPermissions: [{ ids: [firstReduced.ownerId, secondReduced.ownerId], rmPermissions: [SPACE_OPERATION.MODIFY] }]
        },
        transaction
      )
    )
    try {
      await Promise.race([changes, new Promise<void>((resolve) => setImmediate(resolve))])
      expect(sharesQueriesMock.clearCachePermissionEntries).toHaveBeenCalledExactlyOnceWith(
        new Set([firstDeleted.alias, secondDeleted.alias, deletedChild.alias, firstReduced.alias, secondReduced.alias])
      )
      expect(notificationsManagerMock.create).not.toHaveBeenCalled()
    } finally {
      finishInvalidation()
      await changes
    }

    expect(sharesQueriesMock.clearCacheIdentities).toHaveBeenCalledExactlyOnceWith()
    expect(notificationsManagerMock.create).toHaveBeenCalledWith(
      ['7', firstDeleted.ownerId],
      expect.objectContaining({ element: firstDeleted.name }),
      { author: undefined, action: ACTION.DELETE }
    )
    expect(sharesQueriesMock.clearCacheIdentities.mock.invocationCallOrder[0]).toBeLessThan(
      notificationsManagerMock.create.mock.invocationCallOrder[0]
    )
  })

  describe('generateLinkUUID', () => {
    it('loops until a unique UUID is found', async () => {
      vi.mocked(commonFunctions.generateShortUUID).mockReturnValueOnce('aaa').mockReturnValueOnce('bbb')

      linksQueriesMock.isUniqueUUID.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

      const { uuid } = await service.generateLinkUUID(user.id)

      expect(linksQueriesMock.isUniqueUUID).toHaveBeenCalledTimes(2)
      expect(linksQueriesMock.isUniqueUUID).toHaveBeenNthCalledWith(1, user.id, 'aaa')
      expect(linksQueriesMock.isUniqueUUID).toHaveBeenNthCalledWith(2, user.id, 'bbb')
      expect(uuid).toBe('bbb')
    })
  })

  describe('getShareLink', () => {
    it('returns the share link and trims unsupported permissions', async () => {
      const shareLink: any = { id: '5', file: { permissions: 'ORIG' } }
      sharesQueriesMock.listShareLinks.mockResolvedValueOnce(shareLink)
      const spy = vi.spyOn(service, 'setAllowedPermissions').mockResolvedValueOnce(void 0)

      const result = await service.getShareLink(user, '5')

      expect(spy).toHaveBeenCalledWith(user, shareLink, false)
      expect(result).toBe(shareLink)
      expect(result.file.permissions).toBe('trimmed')
      expect(vi.mocked(permissionsUtils.removePermissions).mock.calls[0][0]).toBe('ORIG')
    })

    it('throws Forbidden when link is not found', async () => {
      sharesQueriesMock.listShareLinks.mockResolvedValueOnce(null)
      await expect(service.getShareLink(user, '123')).rejects.toEqual(new HttpException('Unauthorized', HttpStatus.FORBIDDEN))
    })
  })

  describe('updateLinkFromSpaceOrShare (from API)', () => {
    it.each([false, true])('intersects permissions and returns the updated link (admin: %s)', async (isAdmin) => {
      const actor = { ...user, isAdmin }
      const baseLink: any = {
        id: '7',
        userId: '42',
        name: 'old',
        email: 'x@x',
        requireAuth: false,
        limitAccess: null,
        expiresAt: null,
        permissions: 'OLD',
        shareName: 'OldShare',
        shareDescription: 'OldDesc'
      }
      vi.spyOn(service, 'getLinkFromSpaceOrShare').mockResolvedValueOnce(baseLink)
      const getShareLink = vi.spyOn(service, 'getShareLink').mockResolvedValueOnce({ file: { permissions: 'SHARE_PERMS' } } as any)
      vi.mocked(intersectPermissions).mockReturnValue('INTERSECTED')
      const persistenceCompleted = vi.fn()
      linksQueriesMock.updateLinkFromSpaceOrShare.mockImplementationOnce(async () => {
        await Promise.resolve()
        persistenceCompleted()
      })

      const dto: any = {
        permissions: 'NEW_PERMS',
        language: 'fr',
        isActive: false
      }

      const result = await service.updateLinkFromSpaceOrShare(actor, '7', '55', LINK_TYPE.SHARE, dto, true)

      expect(getShareLink).toHaveBeenCalledWith(actor, '55', isAdmin)
      expect(linksQueriesMock.updateLinkFromSpaceOrShare).toHaveBeenCalled()
      expect(result.permissions).toBe('INTERSECTED')
      expect(result.language).toBe('fr')
      expect(result.isActive).toBe(false)
      expect(sharesQueriesMock.clearCachePermissions).toHaveBeenCalledExactlyOnceWith('*', [baseLink.userId])
      expect(persistenceCompleted.mock.invocationCallOrder[0]).toBeLessThan(sharesQueriesMock.clearCachePermissions.mock.invocationCallOrder[0])
    })

    it('invalidates the old and new share aliases after saving the renamed link', async () => {
      const link = { id: '7', userId: '42', permissions: SPACE_OPERATION.MODIFY }
      const share = { id: '55', alias: 'old-share' }
      linksQueriesMock.linkFromShare.mockResolvedValueOnce(link)
      sharesQueriesMock.selectShares.mockResolvedValueOnce([share])
      sharesQueriesMock.shareExistsForAlias.mockResolvedValueOnce(undefined)
      const persistenceCompleted = vi.fn()
      linksQueriesMock.updateLinkFromSpaceOrShare.mockImplementationOnce(async () => {
        await Promise.resolve()
        persistenceCompleted()
      })

      await service.updateLinkFromSpaceOrShare(user, link.id, share.id, LINK_TYPE.SHARE, { shareName: 'New share' }, true)

      expect(linksQueriesMock.updateLinkFromSpaceOrShare).toHaveBeenCalledExactlyOnceWith(
        link,
        share.id,
        {},
        {},
        { name: 'New share', alias: 'new-share' },
        {}
      )
      expect(sharesQueriesMock.clearCachePermissions).toHaveBeenCalledExactlyOnceWith([share.alias, 'new-share'])
      expect(persistenceCompleted.mock.invocationCallOrder[0]).toBeLessThan(sharesQueriesMock.clearCachePermissions.mock.invocationCallOrder[0])
    })
  })

  describe('createGuestLink', () => {
    it('creates guest link with hashed password and returns created user info', async () => {
      vi.mocked(commonFunctions.hashPassword).mockResolvedValue('HASHED')
      vi.mocked(commonFunctions.generateShortUUID).mockReturnValue('RANDOMSEQ')
      usersQueriesMock.createUserOrGuest.mockResolvedValueOnce('99')

      const guest = await service.createGuestLink(GUEST_PERMISSION.SHARES, 'plaintext', 'en', true)

      expect(usersQueriesMock.createUserOrGuest).toHaveBeenCalled()
      expect(guest.id).toBe('99')
      expect(guest.password).toBe('HASHED')
      expect(guest.role).toBeDefined()
      expect(guest.permissions).toBe(GUEST_PERMISSION.SHARES)
      expect(guest.language).toBe('en')
      expect(guest.isActive).toBe(true)
    })

    it('generates a random password and defaults isActive when not provided', async () => {
      vi.mocked(commonFunctions.hashPassword).mockResolvedValue('HASHED-RAND')
      vi.mocked(commonFunctions.generateShortUUID).mockReturnValueOnce('RANDOMSEQ')
      usersQueriesMock.createUserOrGuest.mockResolvedValueOnce('123')

      const guest = await service.createGuestLink(GUEST_PERMISSION.SPACES)

      expect(commonFunctions.hashPassword).toHaveBeenCalled()
      expect(guest.id).toBe('123')
      expect(guest.isActive).toBe(true)
      expect(guest.language).toBeNull()
    })
  })

  describe('getLinkFromSpaceOrShare', () => {
    it('returns a link guest for SPACE type', async () => {
      const lg = { id: '11' }
      linksQueriesMock.linkFromSpace.mockResolvedValueOnce(lg)

      const res = await service.getLinkFromSpaceOrShare(user, '11', '22', LINK_TYPE.SPACE)

      expect(res).toBe(lg)
      expect(linksQueriesMock.linkFromSpace).toHaveBeenCalledWith(user, '11', '22')
      expect(linksQueriesMock.linkFromShare).not.toHaveBeenCalled()
    })

    it('returns a link guest for SHARE type with an id outside the safe integer range', async () => {
      const lg = { id: '9007199254740993' }
      linksQueriesMock.linkFromShare.mockResolvedValueOnce(lg)

      const res = await service.getLinkFromSpaceOrShare(user, '9007199254740993', '44', LINK_TYPE.SHARE)

      expect(res).toBe(lg)
      expect(linksQueriesMock.linkFromShare).toHaveBeenCalledWith(user, '9007199254740993', '44')
      expect(linksQueriesMock.linkFromSpace).not.toHaveBeenCalled()
    })

    it('throws when link not found', async () => {
      linksQueriesMock.linkFromSpace.mockResolvedValueOnce(null)

      await expect(service.getLinkFromSpaceOrShare(user, '55', '66', LINK_TYPE.SPACE)).rejects.toEqual(
        new HttpException('Link not found', HttpStatus.NOT_FOUND)
      )
    })
  })

  describe('updateLinkFromSpaceOrShare (additional branches)', () => {
    it('returns null when no diff and not from API', async () => {
      const link: any = { id: '1', name: 'n', email: 'e', requireAuth: false, limitAccess: null, expiresAt: null }
      vi.spyOn(service, 'getLinkFromSpaceOrShare').mockResolvedValueOnce(link)

      const result = await service.updateLinkFromSpaceOrShare(user, '1', '2', LINK_TYPE.SHARE, {}, false)

      expect(result).toBeNull()
      expect(linksQueriesMock.updateLinkFromSpaceOrShare).not.toHaveBeenCalled()
    })

    it('hashes password and does not leak it when fromAPI is true', async () => {
      const link: any = { id: '1' }
      vi.spyOn(service, 'getLinkFromSpaceOrShare').mockResolvedValueOnce(link)
      vi.mocked(commonFunctions.hashPassword).mockResolvedValueOnce('HASHED')
      vi.mocked(linksQueriesMock.updateLinkFromSpaceOrShare).mockImplementation(async (_link: any, _spaceOrShareId: string, updateUser: any) => {
        // Assert at call time before the service deletes the password
        expect(updateUser).toMatchObject({ password: 'HASHED' })
        return
      })

      const result = await service.updateLinkFromSpaceOrShare(user, '1', '2', LINK_TYPE.SHARE, { password: 'secret' }, true)

      expect(linksQueriesMock.updateLinkFromSpaceOrShare).toHaveBeenCalled()
      // The returned link must not leak password
      expect(result).toBe(link)
      expect((result as any).password).toBeUndefined()
    })

    it('updates multiple link/user fields and ignores equal expiresAt', async () => {
      const base = {
        id: '9',
        name: 'a',
        email: 'b',
        requireAuth: false,
        limitAccess: null,
        expiresAt: { date: '2025-01-01' }
      }
      vi.spyOn(service, 'getLinkFromSpaceOrShare').mockResolvedValueOnce(base as any)
      linksQueriesMock.updateLinkFromSpaceOrShare.mockResolvedValueOnce(undefined)

      const dto = {
        name: 'a2',
        email: 'b2',
        requireAuth: true,
        limitAccess: 5,
        expiresAt: { date: '2025-01-01' } // equal, should be ignored
      }

      await service.updateLinkFromSpaceOrShare(user, '9', '99', LINK_TYPE.SHARE, dto as any, false)

      const [, , , updateLink] = vi.mocked(linksQueriesMock.updateLinkFromSpaceOrShare).mock.calls[0].slice(0, 5)
      expect(updateLink).toMatchObject({
        name: 'a2',
        email: 'b2',
        requireAuth: true,
        limitAccess: 5
      })
      expect(updateLink.expiresAt).toBeUndefined()
    })

    it('ignores API permissions updates for SPACE links', async () => {
      const link: any = {
        id: '1',
        permissions: 'OLD',
        name: 'n',
        email: 'e',
        requireAuth: false,
        limitAccess: null,
        expiresAt: null
      }
      vi.spyOn(service, 'getLinkFromSpaceOrShare').mockResolvedValueOnce(link)
      const getShareLinkSpy = vi.spyOn(service, 'getShareLink')

      const result = await service.updateLinkFromSpaceOrShare(user, '1', '2', LINK_TYPE.SPACE, { permissions: 'NEW' } as any, true)

      expect(getShareLinkSpy).not.toHaveBeenCalled()
      expect(linksQueriesMock.updateLinkFromSpaceOrShare).not.toHaveBeenCalled()
      expect(result).toBe(link)
      expect(result.permissions).toBe('OLD')
    })
  })

  describe('setAllowedPermissions (additional branches)', () => {
    it('sets all operations when share has externalPath and user is admin', async () => {
      const admin = { id: '10', isAdmin: true } as any
      const share: any = { externalPath: '/ext', file: {} }
      await service.setAllowedPermissions(admin, share)
      expect(share.file.permissions).toBe(SHARE_ALL_OPERATIONS)
    })

    it('throws NOT_FOUND when space permissions are missing', async () => {
      spacesQueriesMock.permissions.mockResolvedValueOnce(null)
      const share: any = { file: { space: { alias: 'space-x', root: { alias: 'r' } } } }

      await expect(service.setAllowedPermissions(user, share)).rejects.toEqual(new HttpException('Space not found', HttpStatus.NOT_FOUND))
    })

    it('throws NOT_FOUND when parent share permissions are missing', async () => {
      sharesQueriesMock.permissions.mockResolvedValueOnce(null)
      const share: any = { ownerId: '42', parent: { alias: 'parent' }, file: {} }

      await expect(service.setAllowedPermissions(user, share)).rejects.toEqual(new HttpException('Share not found', HttpStatus.NOT_FOUND))
    })

    it('uses owner permissions when asAdmin is true', async () => {
      const asAdminUser = { id: '3', isAdmin: false } as any
      sharesQueriesMock.permissions.mockResolvedValueOnce({ permissions: 'ADMIN_PARENT' })
      const share: any = { ownerId: '77', parent: { alias: 'pa' }, file: {} }

      await service.setAllowedPermissions(asAdminUser, share, true)

      expect(sharesQueriesMock.permissions).toHaveBeenCalledWith('77', 'pa', +asAdminUser.isAdmin)
      expect(share.file.permissions).toBe('ADMIN_PARENT')
    })

    it('uses owner permissions on space when asAdmin is true', async () => {
      const asAdminUser = { id: '3', isAdmin: false } as any
      spacesQueriesMock.permissions.mockResolvedValueOnce({ any: 'thing' })
      const share: any = {
        ownerId: '88',
        file: { ownerId: '999', space: { alias: 'space-1', root: { alias: 'root' } }, permissions: undefined }
      }

      await service.setAllowedPermissions(asAdminUser, share, true)

      expect(spacesQueriesMock.permissions).toHaveBeenCalledWith('88', 'space-1', 'root')
      expect(share.file.ownerId).toBeNull()
      expect(share.file.permissions).toBe('ENV_PERMS')
    })
  })

  describe('getShareLink (additional branch)', () => {
    it('does not trim permissions if file.permissions is falsy', async () => {
      const shareLink: any = { id: '7', file: {} }
      sharesQueriesMock.listShareLinks.mockResolvedValueOnce(shareLink)
      const spy = vi.spyOn(service, 'setAllowedPermissions').mockResolvedValueOnce(void 0)

      const res = await service.getShareLink(user, '7')

      expect(spy).toHaveBeenCalledWith(user, shareLink, false)
      expect(res).toBe(shareLink)
      expect(permissionsUtils.removePermissions).not.toHaveBeenCalled()
    })
  })

  describe('deleteShare', () => {
    it('throws Forbidden when user is not admin and not owner', async () => {
      sharesQueriesMock.shareExistsForOwner.mockResolvedValueOnce(false)

      await expect(service.deleteShare({ id: '2', isAdmin: false } as any, '123')).rejects.toEqual(
        new HttpException('Unauthorized', HttpStatus.FORBIDDEN)
      )
    })

    it('revokes direct and descendant links before cleaning their homes, even if cleanup fails', async () => {
      const share = { id: '456', ownerId: user.id, alias: 'share', name: 'Share', parentId: null, shareExternalId: null, userId: '42', linkId: '7' }
      const child = { ...share, id: '457', alias: 'descendant', parentId: share.id, userId: '43', linkId: '8' }
      const cleanupError = new Error('cleanup failed')
      sharesQueriesMock.sharesCascadingFromShares.mockResolvedValueOnce([share, child])
      sharesQueriesMock.deleteShare.mockResolvedValueOnce(true).mockResolvedValueOnce(true)
      usersQueriesMock.deleteGuestLink.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
      vi.spyOn(UserModel, 'getLinkHomePath').mockImplementation((id) => `/data/links/${id}`)
      const removeHome = vi.spyOn(filesUtils, 'removeFiles').mockResolvedValue(undefined).mockRejectedValueOnce(cleanupError)
      const logError = vi.spyOn(service['logger'], 'error').mockImplementation(() => undefined)
      const invalidationCompleted = vi.fn()
      sharesQueriesMock.clearCachePermissions.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve))
        invalidationCompleted()
      })

      await expect(service.deleteShare(user, share.id, true)).resolves.toBeUndefined()

      expect(usersQueriesMock.deleteGuestLink.mock.calls).toEqual([
        ['42', tx],
        ['43', tx]
      ])
      expect(sharesQueriesMock.clearCachePermissions).toHaveBeenCalledExactlyOnceWith('*', ['42', '43'])
      expect(usersQueriesMock.deleteGuestLink).toHaveBeenCalledBefore(sharesQueriesMock.clearCachePermissions)
      expect(invalidationCompleted).toHaveBeenCalledBefore(removeHome)
      expect(removeHome.mock.calls).toEqual([['/data/links/42'], ['/data/links/43']])
      expect(notificationsManagerMock.create).not.toHaveBeenCalled()
      expect(logError).toHaveBeenCalledWith(expect.objectContaining({ msg: expect.stringContaining(cleanupError.message) }))
    })

    it('notifies descendant owners and deduplicates direct and group recipients after deletion', async () => {
      const share = { id: '456', ownerId: user.id, alias: 'share', name: 'Share', parentId: null, shareExternalId: null, userId: null }
      const child = {
        id: '51',
        ownerId: '2',
        alias: 'descendant',
        name: 'Descendant share',
        parentId: share.id,
        shareExternalId: share.id,
        userId: null
      }
      const leaf = {
        id: '52',
        ownerId: '2',
        alias: 'without-members',
        name: 'Share without members',
        parentId: child.id,
        shareExternalId: share.id,
        userId: null
      }
      sharesQueriesMock.sharesCascadingFromShares.mockResolvedValueOnce([share, { ...child, groupId: '20' }, { ...child, userId: '3' }, leaf])
      sharesQueriesMock.deleteShare.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true)
      usersQueriesMock.groupMemberships.mockResolvedValueOnce([
        { groupId: '20', userId: '3' },
        { groupId: '20', userId: '4' },
        { groupId: '20', userId: user.id }
      ])

      await service.deleteShare(user, share.id, true)

      expect(sharesQueriesMock.clearCachePermissionEntries).toHaveBeenCalledExactlyOnceWith(new Set([share.alias, child.alias, leaf.alias]))
      expect(usersQueriesMock.groupMemberships).toHaveBeenCalledExactlyOnceWith(['20'], undefined, tx)
      expect(notificationsManagerMock.create).toHaveBeenCalledTimes(2)
      expect(notificationsManagerMock.create).toHaveBeenCalledWith(['3', '4', child.ownerId], expect.objectContaining({ element: child.name }), {
        author: undefined,
        action: ACTION.DELETE
      })
      expect(notificationsManagerMock.create).toHaveBeenCalledWith([leaf.ownerId], expect.objectContaining({ element: leaf.name }), {
        author: undefined,
        action: ACTION.DELETE
      })
      expect(sharesQueriesMock.clearCachePermissionEntries.mock.invocationCallOrder[0]).toBeLessThan(
        notificationsManagerMock.create.mock.invocationCallOrder[0]
      )
    })

    it('notifies a reshare owner only once with the neutral message when another owner deletes it', async () => {
      const child = { id: '51', ownerId: '2', alias: 'child', name: 'Child share', parentId: '40', userId: '2', linkId: null }
      sharesQueriesMock.childExistsForShareOwner.mockResolvedValueOnce(true)
      sharesQueriesMock.sharesCascadingFromShares.mockResolvedValueOnce([child])
      sharesQueriesMock.deleteShare.mockResolvedValueOnce(true)

      await service.deleteChildShare(user, child.parentId, child.id)

      expect(notificationsManagerMock.create).toHaveBeenCalledExactlyOnceWith(
        [child.ownerId],
        expect.objectContaining({ element: child.name, event: NOTIFICATION_APP_EVENT.SHARES_WITHOUT_OWNER[ACTION.DELETE] }),
        { author: undefined, action: ACTION.DELETE }
      )
    })

    it('notifies a member without sending a separate owner notification when deleting the shared file', async () => {
      const child = { id: '51', ownerId: '2', alias: 'child', name: 'Child share', parentId: '40', userId: '3', linkId: null }
      sharesQueriesMock.fileDeletionDependencies.mockResolvedValueOnce({ shares: [child], spaceAliases: [] })
      sharesQueriesMock.deleteShare.mockResolvedValueOnce(true)

      await service.inPermissionTransaction((transaction) =>
        service.removeSharesFromFile({ path: 'example.txt', inTrash: false }, false, transaction)
      )

      expect(notificationsManagerMock.create).toHaveBeenCalledExactlyOnceWith(['3'], expect.objectContaining({ element: child.name }), {
        author: undefined,
        action: ACTION.DELETE
      })
    })

    it('keeps all link homes when a descendant guest account deletion fails', async () => {
      const share = { id: '456', ownerId: user.id, alias: 'share', name: 'Share', parentId: null, shareExternalId: null, userId: '42', linkId: '7' }
      const child = { ...share, id: '457', alias: 'descendant', parentId: share.id, userId: '43', linkId: '8' }
      sharesQueriesMock.sharesCascadingFromShares.mockResolvedValueOnce([share, child])
      sharesQueriesMock.deleteShare.mockResolvedValueOnce(true).mockResolvedValueOnce(true)
      usersQueriesMock.deleteGuestLink.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('database deletion failed'))
      const removeHome = vi.spyOn(filesUtils, 'removeFiles').mockResolvedValue(undefined)

      await expect(service.deleteShare(user, share.id, true)).rejects.toEqual(
        new HttpException('Unable to delete share', HttpStatus.INTERNAL_SERVER_ERROR)
      )

      expect(usersQueriesMock.deleteGuestLink.mock.calls).toEqual([
        ['42', tx],
        ['43', tx]
      ])
      expect(removeHome).not.toHaveBeenCalled()
      expect(sharesQueriesMock.clearCachePermissions).not.toHaveBeenCalled()
      expect(sharesQueriesMock.clearCachePermissionEntries).not.toHaveBeenCalled()
      expect(sharesQueriesMock.clearCacheIdentities).not.toHaveBeenCalled()
    })
  })

  describe('deleteLinkMembers', () => {
    it('keeps the link user record when its home cannot be removed', async () => {
      const cleanupError = new Error('cleanup failed')
      vi.spyOn(UserModel, 'getLinkHomePath').mockReturnValue('/data/links/42')
      vi.spyOn(filesUtils, 'removeFiles').mockRejectedValueOnce(cleanupError)

      await expect(service.deleteLinkMembers([{ id: '42', linkId: '7' }], LINK_TYPE.SHARE)).rejects.toBe(cleanupError)

      expect(filesUtils.removeFiles).toHaveBeenCalledWith('/data/links/42')
      expect(usersQueriesMock.deleteGuestLink).not.toHaveBeenCalled()
      expect(sharesQueriesMock.clearCachePermissions).not.toHaveBeenCalled()
    })

    it('removes the link home before the user and waits for permission invalidation across all aliases', async () => {
      vi.spyOn(UserModel, 'getLinkHomePath').mockReturnValue('/data/links/42')
      const removeHome = vi.spyOn(filesUtils, 'removeFiles').mockResolvedValueOnce(undefined)
      usersQueriesMock.deleteGuestLink.mockResolvedValueOnce(undefined)
      const invalidationCompleted = vi.fn()
      sharesQueriesMock.clearCachePermissions.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve))
        invalidationCompleted()
      })

      await service.deleteLinkMembers([{ id: '42', linkId: '7' }], LINK_TYPE.SHARE)

      expect(removeHome).toHaveBeenCalledWith('/data/links/42')
      expect(removeHome).toHaveBeenCalledBefore(usersQueriesMock.deleteGuestLink)
      expect(sharesQueriesMock.clearCachePermissions).toHaveBeenCalledExactlyOnceWith('*', ['42'])
      expect(usersQueriesMock.deleteGuestLink).toHaveBeenCalledBefore(sharesQueriesMock.clearCachePermissions)
      expect(invalidationCompleted).toHaveBeenCalledOnce()
    })

    it('invalidates the deleted space link before reporting a later deletion failure', async () => {
      const deletionError = new Error('database deletion failed')
      vi.spyOn(UserModel, 'getLinkHomePath').mockReturnValue('/data/links/guest')
      vi.spyOn(filesUtils, 'removeFiles').mockResolvedValue(undefined)
      linksQueriesMock.allLinksFromSpaceOrShare.mockResolvedValueOnce([
        { id: '42', linkId: '7' },
        { id: '43', linkId: '8' }
      ])
      usersQueriesMock.deleteGuestLink.mockResolvedValueOnce(undefined).mockRejectedValueOnce(deletionError)

      const invalidationCompleted = vi.fn()
      spacesQueriesMock.clearSpaceMemberCaches.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve))
        invalidationCompleted()
      })

      await expect(service.deleteAllLinkMembers('10', LINK_TYPE.SPACE)).rejects.toBe(deletionError)

      expect(spacesQueriesMock.clearSpaceMemberCaches).toHaveBeenCalledExactlyOnceWith('*', ['42'])
      expect(invalidationCompleted).toHaveBeenCalledOnce()
    })
  })

  describe('createChildShare with external storage', () => {
    beforeEach(() => {
      vi.mocked(permissionsUtils.haveSpacePermission).mockReturnValueOnce(true)
      vi.spyOn(filesUtils, 'isPathExists').mockResolvedValue(true)
      sharesQueriesMock.findHighestParentShare.mockResolvedValueOnce('10')
      sharesQueriesMock.shareEnv.mockResolvedValueOnce({
        id: '10',
        fileId: null,
        inSharesRepository: true,
        root: { externalPath: '/mnt/archive' }
      })
      sharesQueriesMock.shareExistsForAlias.mockResolvedValueOnce(false)
      sharesQueriesMock.createShare.mockResolvedValueOnce('12')
      sharesQueriesMock.getShareWithMembers.mockResolvedValueOnce({ id: '12', file: { ownerId: user.id } })
    })

    it('reshares the virtual storage root without a file record', async () => {
      sharesQueriesMock.permissions.mockResolvedValueOnce({
        id: '10',
        enabled: true,
        permissions: SPACE_OPERATION.SHARE_OUTSIDE,
        root: { id: null, externalPath: '/mnt/archive' }
      })
      const dto = createOrUpdateShareSchema.parse({ name: 'External archive', parent: { alias: 'archive' }, file: { id: '-3', path: '.' } })

      await service.createChildShare(user, dto)

      expect(spacesQueriesMock.getOrCreateSpaceFile).not.toHaveBeenCalled()
      expect(sharesQueriesMock.createShare).toHaveBeenCalledWith(
        expect.objectContaining({ parentId: '10', externalPath: '/mnt/archive', fileId: null })
      )
    })

    it('retains the file record when resharing an anchored external folder', async () => {
      sharesQueriesMock.permissions.mockResolvedValueOnce({
        id: '11',
        enabled: true,
        permissions: SPACE_OPERATION.SHARE_OUTSIDE,
        root: { id: '42', externalPath: '/mnt/archive', file: { path: 'documents' } }
      })
      const getProps = vi.spyOn(filesUtils, 'getProps').mockResolvedValueOnce({
        name: 'documents',
        path: '.',
        isDir: true,
        size: 0,
        ctime: 0,
        mtime: 0,
        mime: ''
      })
      spacesQueriesMock.getOrCreateSpaceFile.mockResolvedValueOnce('42')
      const dto = createOrUpdateShareSchema.parse({ name: 'Documents', parent: { alias: 'documents' }, file: { id: '-3', path: '.' } })

      await service.createChildShare(user, dto)

      expect(getProps).toHaveBeenCalledWith('/mnt/archive/documents', 'documents')
      expect(spacesQueriesMock.getOrCreateSpaceFile).toHaveBeenCalledWith(
        dto.file?.id,
        expect.objectContaining({ name: 'documents' }),
        expect.objectContaining({ shareExternalId: '10', path: 'documents' }),
        { rejectIdMismatch: true }
      )
      expect(sharesQueriesMock.createShare).toHaveBeenCalledWith(
        expect.objectContaining({ parentId: '11', externalPath: '/mnt/archive', fileId: '42' })
      )
    })
  })

  describe('child share wrappers', () => {
    it('getChildShare returns share link when isLink = true', async () => {
      sharesQueriesMock.childExistsForShareOwner.mockResolvedValueOnce(true)
      const getShareLinkSpy = vi.spyOn(service, 'getShareLink').mockResolvedValueOnce({ id: '99' } as any)

      const res = await service.getChildShare(user, '1', '99', true)
      expect(res).toEqual({ id: '99' })
      expect(getShareLinkSpy).toHaveBeenCalledWith(user, '99', true)
    })

    it('getChildShare returns child share when isLink = false', async () => {
      sharesQueriesMock.childExistsForShareOwner.mockResolvedValueOnce(true)
      const getShareSpy = vi.spyOn(service, 'getShareWithMembers').mockResolvedValueOnce({ id: '100' } as any)

      const res = await service.getChildShare(user, '1', '100', false)
      expect(res).toEqual({ id: '100' })
      expect(getShareSpy).toHaveBeenCalledWith(user, '100', true)
    })

    it('updateChildShare forwards update and deleteChildShare forwards delete', async () => {
      sharesQueriesMock.childExistsForShareOwner.mockResolvedValue(true)
      const updateSpy = vi.spyOn(service, 'updateShare').mockResolvedValueOnce({ id: '200' } as any)
      const deleteSpy = vi.spyOn(service, 'deleteShare').mockResolvedValueOnce(void 0)

      await service.updateChildShare(user, '1', '200', {} as any)
      expect(updateSpy).toHaveBeenCalledWith(user, '200', {} as any, true)

      await service.deleteChildShare(user, '1', '200')
      expect(deleteSpy).toHaveBeenCalledWith(user, '200', true)
    })

    it('throws Forbidden when not allowed to manage child share', async () => {
      sharesQueriesMock.childExistsForShareOwner.mockResolvedValueOnce(false)
      await expect(service.getChildShare(user, '1', '2', false)).rejects.toEqual(new HttpException('Unauthorized', HttpStatus.FORBIDDEN))
    })
  })

  describe('createOrUpdateLinksAsMembers', () => {
    it('creates new links for a provisional id and notifies guest', async () => {
      const createLinkSpy = vi.spyOn<any, any>(service as any, 'createLinkFromSpaceOrShare').mockResolvedValue(void 0)
      const notifySpy = vi.spyOn<any, any>(service as any, 'notifyGuestLink').mockResolvedValue(void 0)

      const links = [{ id: '-1', linkId: '-1', linkSettings: { uuid: 'u', email: 'e', permissions: 'p' }, permissions: 'p' }] as any

      const res = await service.createOrUpdateLinksAsMembers(user, { id: '1', name: 'S' } as any, LINK_TYPE.SHARE, links)

      expect(res).toEqual([])
      expect(createLinkSpy).toHaveBeenCalled()
      expect(notifySpy).toHaveBeenCalled()
    })

    it('updates modified links and returns them along with unmodified ones', async () => {
      const updateLinkSpy = vi.spyOn(service, 'updateLinkFromSpaceOrShare').mockResolvedValue(void 0 as never)

      const members = await service.createOrUpdateLinksAsMembers(user, { id: '1', name: 'S' } as any, LINK_TYPE.SHARE, [
        { id: '2', linkId: '9007199254740993', permissions: 'p', linkSettings: { name: 'new' } },
        { id: '3', linkId: '3', permissions: 'q' } // unmodified
      ] as any)

      expect(updateLinkSpy).toHaveBeenCalledWith(user, '9007199254740993', '1', LINK_TYPE.SHARE, { name: 'new' })
      expect(members).toHaveLength(2)
      expect(members.map((m: any) => m.id)).toEqual(['2', '3'])
    })
  })

  describe('generateLinkUUID (additional)', () => {
    it('returns immediately when the first UUID is unique', async () => {
      vi.mocked(commonFunctions.generateShortUUID).mockReturnValueOnce('only-one')
      linksQueriesMock.isUniqueUUID.mockResolvedValueOnce(true)

      const { uuid } = await service.generateLinkUUID(user.id)

      expect(uuid).toBe('only-one')
      expect(linksQueriesMock.isUniqueUUID).toHaveBeenCalledTimes(1)
      expect(linksQueriesMock.isUniqueUUID).toHaveBeenCalledWith(user.id, 'only-one')
    })
  })

  describe('alias generation', () => {
    const currentShareId = '42'
    const uniqueShareAlias = (name: string): Promise<string> => (service as any).uniqueShareAlias(name, currentShareId)

    it('normalizes aliases and resolves collisions while excluding the current share', async () => {
      sharesQueriesMock.shareExistsForAlias.mockResolvedValueOnce({ id: '30' }).mockResolvedValueOnce(undefined)

      await expect(uniqueShareAlias('DócS-2')).resolves.toBe('docs-1')
      expect(sharesQueriesMock.shareExistsForAlias.mock.calls).toEqual([
        ['docs', currentShareId],
        ['docs-1', currentShareId]
      ])
    })

    it('bounds long aliases before checking availability and adding a collision suffix', async () => {
      sharesQueriesMock.shareExistsForAlias.mockResolvedValueOnce({ id: '30' }).mockResolvedValueOnce(undefined)

      await expect(uniqueShareAlias('a'.repeat(256))).resolves.toBe(`${'a'.repeat(253)}-1`)
      expect(sharesQueriesMock.shareExistsForAlias.mock.calls).toEqual([
        ['a'.repeat(255), currentShareId],
        [`${'a'.repeat(253)}-1`, currentShareId]
      ])
    })

    it('rejects an invalid alias without checking database availability', async () => {
      await expect(uniqueShareAlias('---')).rejects.toEqual(
        new HttpException('Name must contain at least one letter or number', HttpStatus.BAD_REQUEST)
      )
      expect(sharesQueriesMock.shareExistsForAlias).not.toHaveBeenCalled()
    })
  })
})
