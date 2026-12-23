import { HttpException, HttpStatus } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import * as commonFunctions from '../../../common/functions.js'
import { intersectPermissions } from '../../../common/shared.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import { LINK_TYPE } from '../../links/constants/links.js'
import { LinksQueries } from '../../links/services/links-queries.service.js'
import { NotificationsManager } from '../../notifications/services/notifications-manager.service.js'
import { SPACE_OPERATION } from '../../spaces/constants/spaces.js'
import { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import * as permissionsUtils from '../../spaces/utils/permissions.js'
import { GUEST_PERMISSION } from '../../users/constants/user.js'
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

  // Mocks
  const notificationsManagerMock = {
    create: vi.fn().mockResolvedValue(undefined),
    sendEmailNotification: vi.fn().mockResolvedValue(undefined)
  }

  const spacesQueriesMock = {
    permissions: vi.fn(),
    getOrCreateSpaceFile: vi.fn()
  }

  const usersQueriesMock = {
    createUserOrGuest: vi.fn(),
    deleteGuestLink: vi.fn(),
    usersWhitelist: vi.fn().mockResolvedValue([]),
    groupsWhitelist: vi.fn().mockResolvedValue([]),
    allUserIdsFromGroupsAndSubGroups: vi.fn().mockResolvedValue([])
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
    selectShares: vi.fn(),
    deleteShare: vi.fn(),
    updateMember: vi.fn(),
    updateMembers: vi.fn(),
    shareExistsForOwner: vi.fn(),
    childExistsForShareOwner: vi.fn(),
    shareExistsForAlias: vi.fn(),
    clearCacheIdentities: vi.fn().mockResolvedValue(true),
    clearCachePermissions: vi.fn().mockResolvedValue(true)
  }

  const user = { id: '1', isAdmin: false } as any

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: DB_TOKEN_PROVIDER, useValue: {} },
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
    it('intersects permissions and returns updated link object', async () => {
      const baseLink: any = {
        id: '7',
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
      vi.spyOn(service, 'getShareLink').mockResolvedValueOnce({ file: { permissions: 'SHARE_PERMS' } } as any)
      vi.mocked(intersectPermissions).mockReturnValue('INTERSECTED')
      linksQueriesMock.updateLinkFromSpaceOrShare.mockResolvedValueOnce(undefined)

      const dto: any = {
        permissions: 'NEW_PERMS',
        language: 'fr',
        isActive: false
      }

      const result = await service.updateLinkFromSpaceOrShare(user, '7', '55', LINK_TYPE.SHARE, dto, true)

      expect(linksQueriesMock.updateLinkFromSpaceOrShare).toHaveBeenCalled()
      expect(result.permissions).toBe('INTERSECTED')
      expect(result.language).toBe('fr')
      expect(result.isActive).toBe(false)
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

    it('deletes links and removes shares when authorized (asAdmin)', async () => {
      const deleteLinksSpy = vi.spyOn(service, 'deleteAllLinkMembers').mockResolvedValue(void 0)
      const removeSpy = vi.spyOn<any, any>(service as any, 'removeShareFromOwners').mockResolvedValue(void 0)

      await service.deleteShare(user, '456', true)

      expect(deleteLinksSpy).toHaveBeenCalledWith('456', expect.anything())
      expect(removeSpy).toHaveBeenCalledWith('456', 'all', false, user.id)
    })
  })

  describe('deleteLinkMembers', () => {
    it('keeps the link user record when its home cannot be removed', async () => {
      const cleanupError = new Error('cleanup failed')
      vi.spyOn(UserModel, 'getLinkHomePath').mockReturnValue('/data/links/42')
      vi.spyOn(filesUtils, 'removeFiles').mockRejectedValueOnce(cleanupError)

      await expect(service.deleteLinkMembers([{ id: '42', linkId: '7' }] as any)).rejects.toBe(cleanupError)

      expect(filesUtils.removeFiles).toHaveBeenCalledWith('/data/links/42')
      expect(usersQueriesMock.deleteGuestLink).not.toHaveBeenCalled()
    })

    it('removes the link user only after its home was removed', async () => {
      vi.spyOn(UserModel, 'getLinkHomePath').mockReturnValue('/data/links/42')
      const removeHome = vi.spyOn(filesUtils, 'removeFiles').mockResolvedValueOnce(undefined)
      usersQueriesMock.deleteGuestLink.mockResolvedValueOnce(undefined)

      await service.deleteLinkMembers([{ id: '42', linkId: '7' }] as any)

      expect(removeHome).toHaveBeenCalledWith('/data/links/42')
      expect(usersQueriesMock.deleteGuestLink).toHaveBeenCalledWith('42')
      expect(removeHome.mock.invocationCallOrder[0]).toBeLessThan(usersQueriesMock.deleteGuestLink.mock.invocationCallOrder[0])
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
