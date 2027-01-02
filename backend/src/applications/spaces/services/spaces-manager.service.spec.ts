import { HttpException, HttpStatus } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ACTION } from '../../../common/constants.js'
import { createCacheKeySlug } from '../../../common/shared.js'
import { Cache } from '../../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import { FileError } from '../../files/core/models/file-error.js'
import { FilesQueries } from '../../files/core/services/files-queries.service.js'
import { removeFiles } from '../../files/core/utils/files.js'
import { LinksQueries } from '../../links/services/links-queries.service.js'
import { NotificationsManager } from '../../notifications/services/notifications-manager.service.js'
import type { SharePermissionTransaction } from '../../shares/interfaces/share-permissions.interface.js'
import { SharesManager } from '../../shares/services/shares-manager.service.js'
import { SharesQueries } from '../../shares/services/shares-queries.service.js'
import { MEMBER_TYPE } from '../../users/constants/member.js'
import { USER_PERMISSION, USER_ROLE } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import { UsersQueries } from '../../users/services/users-queries.service.js'
import { generateUserTest } from '../../users/utils/test.js'
import {
  SPACE_ALIAS,
  SPACE_ALL_OPERATIONS,
  SPACE_OPERATION,
  SPACE_PERMS_SEP,
  SPACE_PERSONAL,
  SPACE_REPOSITORY,
  SPACE_ROLE
} from '../constants/spaces.js'
import { createOrUpdateSpaceSchema, spaceMemberSchema } from '../dto/create-or-update-space.dto.js'
import { spaceRootFileSchema } from '../dto/space-roots.dto.js'
import { SpaceEnv } from '../models/space-env.model.js'
import { SpaceProps } from '../models/space-props.model.js'
import { SpaceModel } from '../models/space.model.js'
import { IsRealPathIsDirAndExists } from '../utils/paths.js'
import { SpacesManager } from './spaces-manager.service.js'
import { SpacesQueries } from './spaces-queries.service.js'
import { FilesQuotaManager } from '../../files/quota/services/files-quota-manager.service.js'

describe(SpacesManager.name, () => {
  let spacesManager: SpacesManager
  let spacesQueries: SpacesQueries
  let sharesManager: SharesManager
  let userTest: UserModel
  const spaceAlias = 'project'
  const tmpDir = os.tmpdir()
  const setCache = vi.fn().mockResolvedValue(undefined)
  const setQuotaExceeded = vi.fn().mockResolvedValue(undefined)

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: DB_TOKEN_PROVIDER,
          useValue: {
            select: vi.fn().mockReturnThis(),
            from: vi.fn().mockReturnThis(),
            where: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue([{ versionsEnabled: false }]),
            transaction: vi.fn()
          }
        },
        {
          provide: Cache,
          useValue: {
            genSlugKey: (...args: unknown[]) => createCacheKeySlug(args),
            get: () => undefined,
            set: setCache,
            del: vi.fn().mockResolvedValue(true)
          }
        },
        {
          provide: NotificationsManager,
          useValue: {}
        },
        {
          provide: FilesQuotaManager,
          useValue: { setQuotaExceeded, updateStorageQuota: vi.fn().mockResolvedValue(undefined) }
        },
        SpacesManager,
        SpacesQueries,
        UsersQueries,
        SharesManager,
        SharesQueries,
        FilesQueries,
        LinksQueries
      ]
    }).compile()

    module.useLogger(['fatal'])
    spacesManager = module.get<SpacesManager>(SpacesManager)
    spacesQueries = module.get<SpacesQueries>(SpacesQueries)
    sharesManager = module.get<SharesManager>(SharesManager)
    userTest = new UserModel(generateUserTest())
  })

  afterAll(async () => {
    await removeFiles(userTest.homePath)
    await removeFiles(SpaceModel.getHomePath(spaceAlias))
  })

  it('should reject an invalid space path with a bad request', async () => {
    await expect(spacesManager.spaceEnv(userTest, ['invalid'])).rejects.toMatchObject({
      status: HttpStatus.BAD_REQUEST,
      message: 'Space path is not valid'
    })
  })

  describe('resolveAccessibleSpace', () => {
    const user = new UserModel({ ...generateUserTest(), permissions: USER_PERMISSION.SHARES })
    const shareSegments = [SPACE_REPOSITORY.SHARES, 'example-share']

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should reject a resolved personal space when the user only has share access', async () => {
      const personalSpace = new SpaceEnv({ inPersonalSpace: true, inSharesRepository: true })
      vi.spyOn(spacesManager, 'spaceEnv').mockResolvedValueOnce(personalSpace)

      await expect(spacesManager.resolveAccessibleSpace(user, shareSegments)).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN })
    })

    it('should allow a resolved share when the user only has share access', async () => {
      const share = new SpaceEnv({ inSharesRepository: true }, null, false)
      vi.spyOn(spacesManager, 'spaceEnv').mockResolvedValueOnce(share)

      await expect(spacesManager.resolveAccessibleSpace(user, shareSegments)).resolves.toBe(share)
    })

    it('should require spaces permission for a collaborative trash', async () => {
      const member = new UserModel({ ...generateUserTest(), permissions: USER_PERMISSION.PERSONAL_SPACE })
      const trash = new SpaceEnv({ enabled: true, inTrashRepository: true })
      const spaceEnv = vi.spyOn(spacesManager, 'spaceEnv').mockResolvedValue(trash)
      const trashSegments = [SPACE_REPOSITORY.TRASH, spaceAlias]

      await expect(spacesManager.resolveAccessibleSpace(member, trashSegments)).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN })
      expect(spaceEnv).not.toHaveBeenCalled()

      member.applications = [USER_PERMISSION.SPACES]
      await expect(spacesManager.resolveAccessibleSpace(member, trashSegments)).resolves.toBe(trash)
    })
  })

  describe('captureSpaceGroupRevocation', () => {
    afterEach(() => vi.restoreAllMocks())

    it('removes only the anchors and share branches that lose their last grant', async () => {
      const space = { id: '100', alias: spaceAlias, name: 'Project' }
      const users = ['42', '43', '44']
      const memberships = [
        { userId: '42', groupId: '50' },
        { userId: '43', groupId: '50' },
        { userId: '44', groupId: '51' }
      ]
      const tx = {} as SharePermissionTransaction['tx']
      const transaction: SharePermissionTransaction = { tx, shareCache: { aliases: new Set(), identities: false }, afterCommit: [] }
      const notify = vi.fn().mockResolvedValue(undefined)
      const manager = new SpacesManager(spacesQueries, spacesManager['usersQueries'], sharesManager, spacesManager['filesQuotaManager'], {
        create: notify
      } as unknown as NotificationsManager)
      vi.spyOn(spacesQueries, 'spaceGroupGrants').mockResolvedValueOnce([
        { space, groupId: '50', permissions: [SPACE_OPERATION.ADD, SPACE_OPERATION.MODIFY].join(SPACE_PERMS_SEP) },
        { space, groupId: '51', permissions: SPACE_OPERATION.DELETE }
      ])
      const remainingGrants = vi
        .spyOn(spacesQueries, 'spaceUserGrants')
        .mockResolvedValueOnce([
          spaceMemberSchema.parse({ id: '43', type: MEMBER_TYPE.USER, permissions: SPACE_OPERATION.MODIFY }),
          spaceMemberSchema.parse({ id: '44', type: MEMBER_TYPE.USER, spaceRole: SPACE_ROLE.IS_MANAGER })
        ])
      vi.spyOn(spacesQueries, 'getSpaceRoots').mockResolvedValueOnce(
        users.map((id) => ({ id, alias: `root-${id}`, name: `Root ${id}`, permissions: '', owner: { id }, file: null }))
      )
      const removeRootShares = vi.spyOn(sharesManager, 'removeSharesFromSpaceRoot').mockResolvedValue(undefined)
      const removeRoot = vi.spyOn(spacesQueries, 'removeRoot').mockResolvedValue(true)
      const updateShares = vi.spyOn(sharesManager, 'updateSharesFromSpace').mockResolvedValue(undefined)
      const clearMemberCaches = vi.spyOn(spacesQueries, 'clearSpaceMemberCaches').mockResolvedValue(undefined)
      const clearRootPermissions = vi.spyOn(spacesQueries, 'clearCachePermissionEntries').mockResolvedValue(undefined)
      vi.spyOn(spacesQueries, 'getSpaceMemberIds').mockResolvedValue({ userIds: ['43'], groupIds: ['52'] })
      const groupMembers = vi.spyOn(spacesManager['usersQueries'], 'groupMemberships').mockResolvedValueOnce([{ groupId: '52', userId: '44' }])

      const revoke = await manager.captureSpaceGroupRevocation(memberships, transaction)

      expect(remainingGrants).not.toHaveBeenCalled()

      await revoke()

      expect(removeRootShares).toHaveBeenCalledExactlyOnceWith(space.id, '42', transaction)
      expect(removeRoot).toHaveBeenCalledExactlyOnceWith(space.id, '42', tx)
      expect(updateShares).toHaveBeenCalledExactlyOnceWith(
        space.id,
        { usersWithoutAccess: new Set(['42']), reducedPermissions: [{ ids: ['43'], rmPermissions: [SPACE_OPERATION.ADD] }] },
        transaction
      )
      expect(clearMemberCaches).not.toHaveBeenCalled()
      expect(clearRootPermissions).not.toHaveBeenCalled()
      expect(notify).not.toHaveBeenCalled()

      await Promise.all(transaction.afterCommit.map((effect) => effect()))

      expect(clearMemberCaches).toHaveBeenCalledExactlyOnceWith('*', users)
      expect(clearRootPermissions).toHaveBeenCalledExactlyOnceWith(space.alias)
      expect(groupMembers).toHaveBeenCalledExactlyOnceWith(['52'])
      expect(notify).toHaveBeenCalledExactlyOnceWith(['44', '43'], expect.objectContaining({ element: 'Root 42' }), expect.anything())
    })
  })

  describe('updateRoots', () => {
    afterEach(() => vi.restoreAllMocks())

    it.each([
      { outcome: 'ignores a permission change on another owner’s root', ownerId: '6', name: 'Anchor', expectedUpdates: [] },
      { outcome: 'still renames another owner’s root', ownerId: '6', name: 'Renamed', expectedUpdates: [{ name: 'Renamed' }] },
      { outcome: 'lets the owner change permissions', ownerId: '5', name: 'Anchor', expectedUpdates: [{ permissions: SPACE_OPERATION.MODIFY }] },
      {
        outcome: 'ignores an administrator’s permission change on another owner’s root',
        ownerId: '6',
        name: 'Anchor',
        role: USER_ROLE.ADMINISTRATOR,
        expectedUpdates: []
      },
      { outcome: 'only renames an external root for a space manager', ownerId: null, name: 'Renamed', expectedUpdates: [{ name: 'Renamed' }] },
      {
        outcome: 'lets an administrator change external root permissions',
        ownerId: null,
        name: 'Anchor',
        role: USER_ROLE.ADMINISTRATOR,
        expectedUpdates: [{ permissions: '' }]
      }
    ])('$outcome', async ({ ownerId, name, role = USER_ROLE.USER, expectedUpdates }) => {
      const user = new UserModel({ id: '5', role })
      const root = {
        id: '10',
        alias: 'anchor',
        name: 'Anchor',
        permissions: ownerId === null ? SPACE_OPERATION.MODIFY : '',
        externalPath: ownerId === null ? tmpDir : null,
        file: null
      }
      const space = new SpaceProps({ id: '42', alias: spaceAlias, name: 'Project', roots: [{ ...root, owner: { id: ownerId } }] })
      const tx = {} as SharePermissionTransaction['tx']
      vi.spyOn(sharesManager['db'], 'transaction').mockImplementationOnce((work) => work(tx))
      const lockRootOwner = vi.spyOn(spacesQueries, 'lockRootOwner').mockResolvedValueOnce({ ownerId })
      const updateRoot = vi.spyOn(spacesQueries, 'updateRoot').mockResolvedValueOnce(true)
      const propagate = vi.spyOn(sharesManager, 'updateSharesFromSpaceRoots').mockResolvedValueOnce(undefined)
      const purge = vi.spyOn(spacesQueries, 'clearCachePermissionEntries').mockResolvedValueOnce(undefined)

      await spacesManager['updateRoots'](
        user,
        space,
        space.roots,
        [{ ...root, name, owner: { id: user.id }, permissions: ownerId === null ? '' : SPACE_OPERATION.MODIFY }],
        [root.alias],
        [root.name]
      )

      expect(lockRootOwner).toHaveBeenCalledExactlyOnceWith(space.id, root.id, tx)
      expect(updateRoot.mock.calls).toEqual(expectedUpdates.map((changes) => [changes, { id: root.id, spaceId: space.id }, tx]))
      expect(propagate).toHaveBeenCalledTimes(expectedUpdates.length)
      expect(purge).toHaveBeenCalledTimes(expectedUpdates.length)
    })

    it('ignores an unavailable external root without file metadata', async () => {
      const admin = new UserModel({ ...generateUserTest(), role: USER_ROLE.ADMINISTRATOR })
      const space = new SpaceProps({ id: '42', alias: spaceAlias, name: 'Project' })
      const externalPath = path.join(tmpDir, 'unavailable-space-root')
      const { roots } = createOrUpdateSpaceSchema.parse({
        name: space.name,
        managers: [{ id: userTest.id, type: MEMBER_TYPE.USER }],
        roots: [{ id: '', alias: 'external', name: 'External', externalPath, permissions: SPACE_OPERATION.MODIFY }]
      })
      vi.spyOn(fs, 'access').mockRejectedValueOnce(new Error('External root unavailable'))

      await expect(spacesManager['validateNewRoots'](admin, space, [], roots!, [], [])).resolves.toEqual([])
    })

    it('removes anchors before external roots and invalidates their permissions after commit', async () => {
      const external = { id: '10', alias: 'external', name: 'External', permissions: '', externalPath: tmpDir, file: null }
      const anchor = { id: '11', alias: 'anchor', name: 'Anchor', permissions: '', file: { id: '15', path: 'moved' } }
      const space = new SpaceProps({ id: '42', alias: spaceAlias, name: 'Project', roots: [external, anchor] })
      const tx = {} as SharePermissionTransaction['tx']
      const commit = vi.fn()
      const transaction = vi.spyOn(sharesManager['db'], 'transaction').mockImplementationOnce(async (work) => {
        const result = await work(tx)
        commit()
        return result
      })
      vi.spyOn(sharesManager, 'removeSharesFromSpaceRoot').mockResolvedValue(undefined)
      const removeRoot = vi.spyOn(spacesQueries, 'removeRoot').mockResolvedValue(true)
      const purge = vi.spyOn(spacesQueries, 'clearCachePermissionEntries').mockResolvedValue(undefined)
      vi.spyOn(spacesQueries, 'getSpaceMemberIds').mockResolvedValue({ userIds: [], groupIds: [] })

      await spacesManager['updateRoots'](userTest, space, space.roots, [], [external.alias, anchor.alias])

      expect(transaction).toHaveBeenCalledOnce()
      expect(removeRoot.mock.calls).toEqual([
        [space.id, anchor.id, tx],
        [space.id, external.id, tx]
      ])
      expect(purge).toHaveBeenCalledExactlyOnceWith(space.alias)
      expect(commit).toHaveBeenCalledBefore(purge)
    })
  })

  it('should preserve quota infrastructure errors for the HTTP boundary', async () => {
    const connectionError = Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' })
    const queryError = new Error('Failed query: select value from cache\nparams: quota-user-1', { cause: connectionError })
    setQuotaExceeded.mockRejectedValueOnce(queryError)

    await expect(spacesManager.spaceEnv(userTest, [SPACE_REPOSITORY.FILES, SPACE_ALIAS.PERSONAL])).rejects.toBe(queryError)
  })

  it('should prevent path traversal', () => {
    const createOrUpdateSpaceDto = createOrUpdateSpaceSchema.parse({
      name: '../../../foo/..bar',
      alias: '../../bar.',
      managers: [spaceMemberSchema.parse({ id: userTest.id, type: MEMBER_TYPE.USER })]
    })
    expect(createOrUpdateSpaceDto.name).toEqual('foobar')
    expect(createOrUpdateSpaceDto.alias).toEqual('bar')
    const spaceRootFileDto = spaceRootFileSchema.parse({ id: '-1', path: '../../foo/bar' })
    expect(spaceRootFileDto.path).toEqual('foo/bar')
    const spaceRootFileDto2 = spaceRootFileSchema.parse({
      id: '-1',
      path: `${SPACE_REPOSITORY.FILES}/${SPACE_ALIAS.PERSONAL}/../../../foo/bar`
    })
    expect(spaceRootFileDto2.path).toEqual('foo/bar')
  })

  it('should validate the permissions on personal & shares space', async () => {
    const personalSpace = (await spacesManager.spaceEnv(userTest, ['files', SPACE_ALIAS.PERSONAL]))!
    expect(personalSpace.envPermissions).toBe(
      Object.values(SPACE_OPERATION)
        .filter((p) => p !== SPACE_OPERATION.DELETE)
        .join(SPACE_PERMS_SEP)
    )
    const personalTrash = (await spacesManager.spaceEnv(userTest, ['trash', SPACE_ALIAS.PERSONAL]))!
    expect(personalTrash.envPermissions).toBe(SPACE_ALL_OPERATIONS)
    const sharesSpace = (await spacesManager.spaceEnv(userTest, ['shares']))!
    expect(sharesSpace.envPermissions).toBe('')
  })

  it('should count only browsable trash entries', async () => {
    const personalUser = new UserModel({ ...userTest, permissions: USER_PERMISSION.PERSONAL_SPACE })
    await fs.mkdir(userTest.trashPath, { recursive: true })
    const listSpaces = vi.spyOn(spacesManager, 'listSpaces').mockResolvedValue([])

    try {
      await fs.writeFile(path.join(userTest.trashPath, 'visible.txt'), '')
      await fs.writeFile(path.join(userTest.trashPath, '.hidden'), '')
      await fs.symlink('visible.txt', path.join(userTest.trashPath, 'file-link'))
      const trashes = await spacesManager.listTrashes(personalUser)

      expect(listSpaces).not.toHaveBeenCalled()
      expect(trashes).toHaveLength(1)
      expect(trashes[0]).toMatchObject({ alias: SPACE_ALIAS.PERSONAL, nb: 2 })
    } finally {
      listSpaces.mockRestore()
      await removeFiles(userTest.trashPath)
    }
  })

  it("should validate (or not) the user's personal space (files & trash repositories)", async () => {
    setCache.mockClear()
    for (const repository of [SPACE_REPOSITORY.FILES, SPACE_REPOSITORY.TRASH]) {
      const spaceEnv = (await spacesManager.spaceEnv(userTest, [repository, SPACE_ALIAS.PERSONAL, 'foo', 'bar']))!
      expect(spaceEnv.versionsEnabled).toBe(false)
      expect(spaceEnv.root).toBeUndefined()
      expect(spaceEnv.envPermissions).toBe(SPACE_ALL_OPERATIONS)
      await expect(IsRealPathIsDirAndExists(spaceEnv.realPath)).rejects.toThrow()
      const repoPath = UserModel.getRepositoryPath(userTest.login, spaceEnv.inTrashRepository)
      await fs.mkdir(path.join(repoPath, 'foo', 'bar'), { recursive: true })
      await expect(IsRealPathIsDirAndExists(spaceEnv.realPath)).resolves.toBeUndefined()
      await removeFiles(path.join(repoPath, 'foo', 'bar'))
      try {
        await IsRealPathIsDirAndExists(spaceEnv.realPath)
      } catch (e) {
        expect(e).toBeInstanceOf(FileError)
      }
    }
    expect(setCache.mock.calls).toEqual([
      [`spacesqueries:permissions:${userTest.id}:personal:~null`, { ...SPACE_PERSONAL, versionsEnabled: false }, expect.any(Number)],
      [`spacesqueries:permissions:${userTest.id}:personal:~null`, { ...SPACE_PERSONAL, versionsEnabled: false }, expect.any(Number)]
    ])
  })

  it(`should validate (or not) the space : ${spaceAlias} (files & trash repositories)`, async () => {
    const permissions: Partial<SpaceEnv> = {
      id: '1',
      alias: spaceAlias,
      name: spaceAlias,
      enabled: true,
      permissions: 'a:d:m:so',
      role: 0
    }
    spacesQueries.permissions = vi.fn().mockReturnValue(permissions)
    for (const repository of [SPACE_REPOSITORY.FILES, SPACE_REPOSITORY.TRASH]) {
      const spaceEnv = (await spacesManager.spaceEnv(userTest, [repository, spaceAlias, 'foo', 'bar']))!
      await expect(IsRealPathIsDirAndExists(spaceEnv.realPath)).rejects.toThrow()
      const repoPath = SpaceModel.getRepositoryPath(spaceAlias, spaceEnv.inTrashRepository)
      await fs.mkdir(path.join(repoPath, spaceEnv.root!.alias, ...spaceEnv.paths), { recursive: true })
      await expect(IsRealPathIsDirAndExists(spaceEnv.realPath)).resolves.toBeUndefined()
      await removeFiles(path.join(repoPath, spaceEnv.root!.alias, ...spaceEnv.paths))
    }
  })

  it(`should validate (or not) the space : ${spaceAlias} with a root (an external dir)`, async () => {
    const permissions: Partial<SpaceEnv> = {
      id: '1',
      alias: spaceAlias,
      name: spaceAlias,
      permissions: SPACE_ALL_OPERATIONS,
      root: { id: '1', alias: 'foo', name: 'foo', externalPath: tmpDir, permissions: SPACE_ALL_OPERATIONS }
    }
    spacesQueries.permissions = vi.fn().mockReturnValueOnce(permissions)
    const spaceEnv = (await spacesManager.spaceEnv(userTest, [SPACE_REPOSITORY.FILES, spaceAlias, 'foo', 'bar']))!
    const rootPath = path.join(tmpDir, ...spaceEnv.paths)
    await fs.mkdir(rootPath, { recursive: true })
    await expect(IsRealPathIsDirAndExists(spaceEnv.realPath)).resolves.toBeUndefined()
    await removeFiles(rootPath)
    await expect(IsRealPathIsDirAndExists(spaceEnv.realPath)).rejects.toThrow()
  })

  it(`should validate (or not) the space : ${spaceAlias} with a root (a file/directory from user)`, async () => {
    const permissions: Partial<SpaceEnv> = {
      id: '1',
      alias: spaceAlias,
      name: spaceAlias,
      permissions: SPACE_ALL_OPERATIONS,
      root: {
        id: '1',
        alias: 'document',
        name: 'document',
        file: { id: null, path: '/foo', inTrash: false },
        owner: { id: userTest.id, login: userTest.login },
        permissions: SPACE_ALL_OPERATIONS
      }
    }
    spacesQueries.permissions = vi.fn().mockReturnValueOnce(permissions)
    const spaceEnv = (await spacesManager.spaceEnv(userTest, [SPACE_REPOSITORY.FILES, spaceAlias, 'document', 'bar']))!
    await fs.mkdir(path.join(UserModel.getFilesPath(userTest.login), 'foo', 'bar'), { recursive: true })
    await expect(IsRealPathIsDirAndExists(spaceEnv.realPath)).resolves.toBeUndefined()
    await removeFiles(path.join(UserModel.getFilesPath(userTest.login), 'foo', 'bar'))
    await expect(IsRealPathIsDirAndExists(spaceEnv.realPath)).rejects.toThrow()
    delete (spaceEnv.root!.file as { path?: string }).path
    try {
      await IsRealPathIsDirAndExists(spaceEnv.realPath)
    } catch (e) {
      expect(e).toBeInstanceOf(FileError)
    }
  })

  it('should list spaces as admin using spacesAsAdmin query', async () => {
    const spaces = [{ id: '1', alias: 's1' }]
    const spy = vi.spyOn(spacesQueries, 'spacesAsAdmin').mockResolvedValueOnce(spaces as any)

    const result = await spacesManager.listSpacesAsAdmin()

    expect(spy).toHaveBeenCalled()
    expect(result).toBe(spaces)
  })

  it('should get a space with admin-or-manager access check', async () => {
    const admin = { id: '99', isAdmin: true } as UserModel
    const space = { id: '9007199254740993', alias: 'space-5', roots: [] }
    const spy = vi.spyOn(spacesQueries, 'getSpaceAsAdminOrManager').mockResolvedValueOnce(space as any)

    const result = await spacesManager.getSpace(admin, space.id)

    expect(spy).toHaveBeenCalledWith(admin, space.id)
    expect(result).toBe(space)
  })

  it('should throw Forbidden when user is neither admin nor manager for space shares', async () => {
    vi.spyOn(spacesQueries, 'userIsAdminOrSpaceManager').mockResolvedValueOnce(false)

    await expect(spacesManager.listSpaceShares(userTest, '10')).rejects.toEqual(new HttpException('Unauthorized', HttpStatus.FORBIDDEN))
  })

  describe('createSpace', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('does not commit the space or create its directories when the initial group lookup fails', async () => {
      const admin = new UserModel({ ...generateUserTest(), role: USER_ROLE.ADMINISTRATOR })
      const input = createOrUpdateSpaceSchema.parse({
        name: 'New project',
        managers: [{ id: userTest.id, type: MEMBER_TYPE.USER }],
        members: [{ id: '61', type: MEMBER_TYPE.GROUP }]
      })
      const write = vi
        .fn()
        .mockResolvedValueOnce([{ insertId: '42' }])
        .mockResolvedValue([{ affectedRows: 1 }])
      const tx = { insert: vi.fn().mockReturnValue({ values: write }) } as unknown as SharePermissionTransaction['tx']
      const commit = vi.fn()
      vi.spyOn(sharesManager['db'], 'transaction').mockImplementationOnce(async (work) => {
        const result = await work(tx)
        commit()
        return result
      })
      vi.spyOn(spacesManager['usersQueries'], 'usersHaveRole').mockResolvedValueOnce(true)
      vi.spyOn(spacesManager['usersQueries'], 'usersWhitelist').mockResolvedValueOnce([userTest.id])
      vi.spyOn(spacesManager['usersQueries'], 'groupsWhitelist').mockResolvedValueOnce(['61'])
      const groupMemberships = vi.spyOn(spacesManager['usersQueries'], 'groupMemberships').mockRejectedValueOnce(new Error('Group lookup failed'))
      vi.spyOn(spacesQueries, 'spaceExistsForAlias').mockResolvedValueOnce(undefined)
      const makePaths = vi.spyOn(SpaceModel, 'makePaths').mockResolvedValueOnce(undefined)

      await expect(spacesManager.createSpace(admin, input)).rejects.toMatchObject({
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'Unable to create space'
      })

      expect(groupMemberships).toHaveBeenCalledExactlyOnceWith(['61'], undefined, tx)
      expect(commit).not.toHaveBeenCalled()
      expect(makePaths).not.toHaveBeenCalled()
    })
  })

  describe('updateSpace', () => {
    afterEach(() => vi.restoreAllMocks())

    it.each([{}, { roots: null }])('rejects an update without a root list (%j) before writing', async (rootFields) => {
      const space = new SpaceProps({ id: '42', alias: spaceAlias, name: 'Project' })
      vi.spyOn(spacesQueries, 'getSpaceAsAdminOrManager').mockResolvedValueOnce(space)
      vi.spyOn(spacesManager['usersQueries'], 'usersHaveRole').mockResolvedValueOnce(true)
      const updateSpace = vi.spyOn(spacesQueries, 'updateSpace').mockResolvedValue(false)
      const input = createOrUpdateSpaceSchema.parse({
        name: space.name,
        description: 'Updated description',
        managers: [{ id: userTest.id, type: MEMBER_TYPE.USER }],
        ...rootFields
      })

      await expect(spacesManager.updateSpace(userTest, space.id, input)).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST })
      expect(updateSpace).not.toHaveBeenCalled()
    })

    it.each(['members', 'managers', 'links'])('does not add an invisible user from %s with a link ID', async (collection) => {
      const manager = { id: userTest.id, type: MEMBER_TYPE.USER, name: userTest.login, description: null, spaceRole: SPACE_ROLE.IS_MANAGER }
      const space = new SpaceProps({ id: '42', alias: spaceAlias, name: 'Project', storageQuota: null, members: [manager] })
      vi.spyOn(spacesQueries, 'getSpaceAsAdminOrManager').mockResolvedValue(space)
      vi.spyOn(spacesQueries, 'updateSpace').mockResolvedValueOnce(true)
      vi.spyOn(spacesQueries, 'clearSpaceMemberCaches').mockResolvedValueOnce(undefined)
      vi.spyOn(spacesManager['usersQueries'], 'usersHaveRole').mockResolvedValueOnce(true)
      vi.spyOn(spacesManager['usersQueries'], 'usersWhitelist').mockResolvedValueOnce([manager.id])
      vi.spyOn(spacesManager['usersQueries'], 'groupsWhitelist').mockResolvedValueOnce([])
      const updateMembers = vi.spyOn(spacesQueries, 'updateMembers').mockResolvedValueOnce({
        status: {
          [ACTION.ADD]: { userIds: [], groupIds: [] },
          [ACTION.UPDATE]: { userIds: [], groupIds: [] },
          [ACTION.DELETE]: { userIds: [], groupIds: [] }
        },
        applied: []
      })

      const hiddenMember = { id: '9007199254740993', type: MEMBER_TYPE.USER, linkId: '42' }
      const dto = createOrUpdateSpaceSchema.parse({
        name: space.name,
        managers: collection === 'managers' ? [manager, hiddenMember] : [manager],
        members: collection === 'members' ? [hiddenMember] : [],
        links: collection === 'links' ? [hiddenMember] : [],
        roots: []
      })

      await spacesManager.updateSpace(userTest, space.id, dto)

      expect(updateMembers).toHaveBeenCalledExactlyOnceWith(space.id, [], [], [], undefined)
    })

    it('notifies only the first saved grant and the loss of the last grant', async () => {
      const author = new UserModel({ ...generateUserTest(false), id: '7' })
      const member = (id: string, type: MEMBER_TYPE = MEMBER_TYPE.USER) => ({
        id,
        type,
        name: id,
        description: null,
        permissions: '',
        spaceRole: SPACE_ROLE.IS_MEMBER,
        linkSettings: null
      })
      const actor = { ...member(author.id), spaceRole: SPACE_ROLE.IS_MANAGER }
      const direct = member('42')
      const removedDirect = member('49')
      const alreadyAbsent = member('59')
      const removedGroup = member('50', MEMBER_TYPE.GROUP)
      const remainingGroup = member('51', MEMBER_TYPE.GROUP)
      const addedGroup = member('52', MEMBER_TYPE.PGROUP)
      const addedDirect = { ...member('48'), spaceRole: SPACE_ROLE.IS_MANAGER }
      const failedAddition = member('58')
      const space = new SpaceProps({
        id: '100',
        alias: spaceAlias,
        name: 'Project',
        members: [actor, direct, removedDirect, alreadyAbsent, removedGroup, remainingGroup]
      })
      const tx = {} as SharePermissionTransaction['tx']
      vi.spyOn(sharesManager['db'], 'transaction').mockImplementationOnce((work) => work(tx))
      vi.spyOn(sharesManager, 'updateSharesFromSpace').mockResolvedValueOnce(undefined)
      vi.spyOn(spacesQueries, 'clearSpaceMemberCaches').mockResolvedValueOnce(undefined)
      const usersQueries = spacesManager['usersQueries']
      vi.spyOn(usersQueries, 'usersWhitelist').mockResolvedValueOnce([addedDirect.id, failedAddition.id])
      vi.spyOn(usersQueries, 'groupsWhitelist').mockResolvedValueOnce([addedGroup.id])
      const memberships = [
        { groupId: removedGroup.id, userId: '43' },
        { groupId: removedGroup.id, userId: '44' },
        { groupId: removedGroup.id, userId: '46' },
        { groupId: remainingGroup.id, userId: '44' },
        { groupId: remainingGroup.id, userId: '45' },
        { groupId: addedGroup.id, userId: '42' },
        { groupId: addedGroup.id, userId: '45' },
        { groupId: addedGroup.id, userId: '46' },
        { groupId: addedGroup.id, userId: '47' },
        { groupId: addedGroup.id, userId: addedDirect.id },
        { groupId: addedGroup.id, userId: author.id }
      ]
      const groupMemberships = vi
        .spyOn(usersQueries, 'groupMemberships')
        .mockImplementation(async (groupIds, userIds) =>
          memberships.filter(({ groupId, userId }) => groupIds.includes(groupId) && (!userIds || userIds.includes(userId)))
        )
      vi.spyOn(spacesQueries, 'updateMembers').mockResolvedValueOnce({
        status: {
          [ACTION.ADD]: { userIds: [addedDirect.id], groupIds: [addedGroup.id] },
          [ACTION.UPDATE]: { userIds: [], groupIds: [] },
          [ACTION.DELETE]: { userIds: [removedDirect.id], groupIds: [removedGroup.id] }
        },
        applied: [
          { action: ACTION.ADD, member: addedGroup },
          { action: ACTION.ADD, member: addedDirect },
          { action: ACTION.DELETE, member: removedGroup },
          { action: ACTION.DELETE, member: removedDirect },
          { action: ACTION.DELETE, member: alreadyAbsent }
        ]
      })
      const notify = vi.fn().mockResolvedValue(undefined)
      const manager = new SpacesManager(spacesQueries, usersQueries, sharesManager, spacesManager['filesQuotaManager'], {
        create: notify
      } as unknown as NotificationsManager)

      await manager['updateMembers'](author, space, [actor, direct, remainingGroup, addedGroup, addedDirect, failedAddition])

      expect(groupMemberships).toHaveBeenLastCalledWith([remainingGroup.id], ['48', '45', '47'])
      expect(notify).toHaveBeenCalledTimes(2)
      expect(notify).toHaveBeenNthCalledWith(1, ['48', '47'], expect.objectContaining({ element: space.name }), { action: ACTION.ADD })
      expect(notify).toHaveBeenNthCalledWith(2, ['49', '43'], expect.objectContaining({ element: space.name }), { action: ACTION.DELETE })
    })
  })

  describe('deleteSpace', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should await permission cache invalidation after permanently deleting the space', async () => {
      const admin = new UserModel({ ...generateUserTest(), role: USER_ROLE.ADMINISTRATOR })
      const space = new SpaceProps({ id: '42', alias: spaceAlias, name: 'Project' })
      vi.spyOn(spacesQueries, 'getSpaceAsAdminOrManager').mockResolvedValueOnce(space)
      vi.spyOn(spacesQueries, 'getSpaceMemberIds').mockResolvedValueOnce({ groupIds: ['52'], userIds: ['43', '44'] })
      const groupMembers = vi.spyOn(spacesManager['usersQueries'], 'groupMemberships').mockResolvedValueOnce([{ groupId: '52', userId: '44' }])
      const notify = vi.fn().mockResolvedValue(undefined)
      const manager = new SpacesManager(spacesQueries, spacesManager['usersQueries'], sharesManager, spacesManager['filesQuotaManager'], {
        create: notify
      } as unknown as NotificationsManager)
      vi.spyOn(sharesManager, 'deleteAllLinkMembers').mockResolvedValueOnce(undefined)
      const removeShares = vi.spyOn(sharesManager, 'removeSharesFromSpace').mockResolvedValueOnce(undefined)
      vi.spyOn(fs, 'access').mockRejectedValueOnce(new Error('Space directory does not exist'))

      const tx = {} as SharePermissionTransaction['tx']
      let finishInvalidation!: () => void
      const deleteRecord = vi.spyOn(spacesQueries, 'deleteSpace').mockResolvedValueOnce(true)
      const invalidate = vi
        .spyOn(spacesQueries, 'clearCachePermissions')
        .mockReturnValueOnce(new Promise<void>((resolve) => (finishInvalidation = resolve)))
      vi.spyOn(sharesManager['db'], 'transaction').mockImplementationOnce(async (work) => {
        const result = await work(tx)
        expect(removeShares).toHaveBeenCalledBefore(deleteRecord)
        expect(deleteRecord).toHaveBeenCalledExactlyOnceWith(space.id, true, tx)
        expect(invalidate).not.toHaveBeenCalled()
        return result
      })
      let completed = false
      const deletion = manager.deleteSpace(admin, space.id, { deleteNow: true }).then(() => {
        completed = true
      })

      try {
        await Promise.race([deletion, new Promise<void>((resolve) => setImmediate(resolve))])
        expect(invalidate).toHaveBeenCalledExactlyOnceWith(space.alias)
        expect(completed).toBe(false)
      } finally {
        finishInvalidation()
        await deletion
      }
      expect(groupMembers).toHaveBeenCalledExactlyOnceWith(['52'])
      expect(notify).toHaveBeenCalledExactlyOnceWith(['44', '43'], expect.objectContaining({ element: space.name }), {
        action: ACTION.DELETE_PERMANENTLY
      })
    })
  })

  describe('alias generation', () => {
    const currentSpaceId = '42'
    const currentRootId = '24'
    const name = 'Lébà est chez moi'
    const alias = 'leba-est-chez-moi'
    const uniqueSpaceAlias = (value: string): Promise<string> => (spacesManager as any).uniqueSpaceAlias(value, currentSpaceId)

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('skips an alias whose old space directory is still on disk', async () => {
      vi.spyOn(spacesQueries, 'spaceExistsForAlias').mockResolvedValue(undefined)
      vi.spyOn(fs, 'access').mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Directory not found'))

      await expect(spacesManager['uniqueSpaceAlias']('Project')).resolves.toBe('project-1')
    })

    it('should normalize the renamed space name and numeric suffix before checking availability', async () => {
      const spaceExistsSpy = vi.spyOn(spacesQueries, 'spaceExistsForAlias').mockResolvedValueOnce(undefined)

      await expect(uniqueSpaceAlias(`${name}-2`)).resolves.toBe(alias)
      expect(spaceExistsSpy).toHaveBeenCalledWith(alias, currentSpaceId)
      spaceExistsSpy.mockRestore()
    })

    it('should accept a space alias of exactly 255 UTF-8 bytes', async () => {
      vi.spyOn(spacesQueries, 'spaceExistsForAlias').mockResolvedValueOnce(undefined)
      const name = '漢'.repeat(85)

      await expect(uniqueSpaceAlias(name)).resolves.toBe(name)
    })

    it.each([
      ['漢'.repeat(86), '漢'.repeat(85)],
      ['가'.repeat(86), '\u1100\u1161'.repeat(42)],
      ['a'.repeat(256), 'a'.repeat(255)]
    ])('should truncate an oversized space alias without splitting graphemes', async (name, expectedAlias) => {
      const spaceExistsSpy = vi.spyOn(spacesQueries, 'spaceExistsForAlias').mockResolvedValueOnce(undefined)

      await expect(uniqueSpaceAlias(name)).resolves.toBe(expectedAlias)
      expect(spaceExistsSpy).toHaveBeenCalledExactlyOnceWith(expectedAlias, currentSpaceId)
    })

    it('should resolve collisions using truncated aliases with suffixes inside the byte limit', async () => {
      const spaceExistsSpy = vi
        .spyOn(spacesQueries, 'spaceExistsForAlias')
        .mockResolvedValueOnce({ id: '1' })
        .mockResolvedValueOnce({ id: '2' })
        .mockResolvedValueOnce(undefined)
      const name = '漢'.repeat(85)

      await expect(uniqueSpaceAlias(name)).resolves.toBe(`${'漢'.repeat(84)}-2`)
      expect(spaceExistsSpy.mock.calls).toEqual([
        [name, currentSpaceId],
        [`${'漢'.repeat(84)}-1`, currentSpaceId],
        [`${'漢'.repeat(84)}-2`, currentSpaceId]
      ])
    })

    it('should reserve additional suffix bytes when collisions reach two digits', async () => {
      const spaceExistsSpy = vi.spyOn(spacesQueries, 'spaceExistsForAlias').mockResolvedValue(undefined)
      for (let count = 0; count < 10; count += 1) {
        spaceExistsSpy.mockResolvedValueOnce({ id: '1' })
      }

      await expect(uniqueSpaceAlias('a'.repeat(255))).resolves.toBe(`${'a'.repeat(252)}-10`)
      expect(spaceExistsSpy).toHaveBeenCalledTimes(11)
      expect(spaceExistsSpy).toHaveBeenNthCalledWith(10, `${'a'.repeat(253)}-9`, currentSpaceId)
      expect(spaceExistsSpy).toHaveBeenNthCalledWith(11, `${'a'.repeat(252)}-10`, currentSpaceId)
      for (const [alias] of spaceExistsSpy.mock.calls) {
        expect(Buffer.byteLength(alias, 'utf8')).toBeLessThanOrEqual(255)
      }
    })

    it('should resolve collisions when a single grapheme exceeds the byte limit', async () => {
      const spaceExistsSpy = vi.spyOn(spacesQueries, 'spaceExistsForAlias').mockResolvedValueOnce({ id: '1' }).mockResolvedValueOnce(undefined)

      await expect(uniqueSpaceAlias('\u1100'.repeat(86))).resolves.toBe('space-1')
      expect(spaceExistsSpy.mock.calls).toEqual([
        ['space', currentSpaceId],
        ['space-1', currentSpaceId]
      ])
    })

    it('should ignore symbols when allocating the space alias byte budget', async () => {
      const spaceExistsSpy = vi.spyOn(spacesQueries, 'spaceExistsForAlias').mockResolvedValueOnce({ id: '1' }).mockResolvedValueOnce(undefined)

      await expect(uniqueSpaceAlias(`${'📷'.repeat(64)}a`)).resolves.toBe('a-1')
      expect(spaceExistsSpy.mock.calls).toEqual([
        ['a', currentSpaceId],
        ['a-1', currentSpaceId]
      ])
    })

    it('should exclude the current root when checking its alias', async () => {
      const rootExistsSpy = vi.spyOn(spacesQueries, 'spaceRootExistsForAlias').mockResolvedValueOnce(undefined)

      await expect(spacesManager.uniqueRootAlias('1', alias, [], true, currentRootId)).resolves.toBeNull()
      expect(rootExistsSpy).toHaveBeenCalledWith('1', alias, currentRootId)
      rootExistsSpy.mockRestore()
    })

    it('should remove accents while normalizing case, numeric suffix and extension, excluding the current root', async () => {
      const rootExistsSpy = vi.spyOn(spacesQueries, 'spaceRootExistsForAlias').mockResolvedValue(undefined)

      await expect(spacesManager.uniqueRootAlias(currentSpaceId, 'Rapport E\u0301TE\u0301-2.PDF', [], true, currentRootId, true)).resolves.toBe(
        'rapport-ete.pdf'
      )
      expect(rootExistsSpy).toHaveBeenCalledExactlyOnceWith(currentSpaceId, 'rapport-ete.pdf', currentRootId)
    })

    it('should bound a normalized root alias to 255 characters', async () => {
      const rootExistsSpy = vi.spyOn(spacesQueries, 'spaceRootExistsForAlias').mockResolvedValue(undefined)
      const expectedAlias = 'a'.repeat(255)

      await expect(spacesManager.uniqueRootAlias(currentSpaceId, 'a'.repeat(256), [], true, currentRootId, true)).resolves.toBe(expectedAlias)
      expect(rootExistsSpy).toHaveBeenCalledExactlyOnceWith(currentSpaceId, expectedAlias, currentRootId)
    })

    it.each([
      ['rapport.---', 'rapport'],
      ['---.pdf', 'pdf']
    ])('should normalize the whole root alias %s when its name or extension cannot form a slug', async (requestedAlias, normalizedAlias) => {
      const rootExistsSpy = vi.spyOn(spacesQueries, 'spaceRootExistsForAlias').mockResolvedValue(undefined)

      await expect(spacesManager.uniqueRootAlias(currentSpaceId, requestedAlias, [], true, undefined, true)).resolves.toBe(normalizedAlias)
      expect(rootExistsSpy).toHaveBeenCalledExactlyOnceWith(currentSpaceId, normalizedAlias, undefined)
    })

    it('should remove accents before resolving database collisions with a suffix before the extension', async () => {
      const rootExistsSpy = vi.spyOn(spacesQueries, 'spaceRootExistsForAlias').mockResolvedValueOnce({ id: '1' }).mockResolvedValueOnce(undefined)
      const aliasesAndNames = ['Rapport été.PDF', 'rapport-été.pdf']

      await expect(spacesManager.uniqueRootAlias(currentSpaceId, 'Rapport été-2.PDF', aliasesAndNames, true, currentRootId, true)).resolves.toBe(
        'rapport-ete-1.pdf'
      )
      expect(rootExistsSpy.mock.calls).toEqual([
        [currentSpaceId, 'rapport-ete.pdf', currentRootId],
        [currentSpaceId, 'rapport-ete-1.pdf', currentRootId]
      ])
      expect(aliasesAndNames).toEqual(['Rapport été.PDF', 'rapport-été.pdf'])
    })

    it.each([
      ['가.pdf', '\u1100\u1161.PDF', '\u1100\u1161-1.pdf'],
      ['\u1100\u1161.pdf', '가.PDF', '\u1100\u1161-1.pdf']
    ])('should avoid equivalent file names after normalizing %s', async (requestedAlias, fileName, expectedAlias) => {
      const rootExistsSpy = vi.spyOn(spacesQueries, 'spaceRootExistsForAlias').mockResolvedValue(undefined)

      await expect(spacesManager.uniqueRootAlias(currentSpaceId, requestedAlias, [fileName], true, currentRootId, true)).resolves.toBe(expectedAlias)
      expect(rootExistsSpy).toHaveBeenCalledExactlyOnceWith(currentSpaceId, expectedAlias, currentRootId)
    })

    it.each([
      ['café.pdf', 'CAFE\u0301.PDF', 'cafe-1.pdf'],
      ['cafe\u0301.pdf', 'CAFÉ.PDF', 'cafe-1.pdf']
    ])('should resolve canonically equivalent file-name collisions when browsing %s', async (requestedAlias, fileName, expectedAlias) => {
      const rootExistsSpy = vi.spyOn(spacesQueries, 'spaceRootExistsForAlias').mockResolvedValue(undefined)

      await expect(spacesManager.uniqueRootAlias(currentSpaceId, requestedAlias, [fileName], true, currentRootId)).resolves.toBe(expectedAlias)
      expect(rootExistsSpy).toHaveBeenCalledExactlyOnceWith(currentSpaceId, expectedAlias, currentRootId)
    })

    it('should reject root aliases without any letters or numbers before querying the database', async () => {
      const rootExistsSpy = vi.spyOn(spacesQueries, 'spaceRootExistsForAlias').mockResolvedValue(undefined)

      await expect(spacesManager.uniqueRootAlias(currentSpaceId, '---', [], true, undefined, true)).rejects.toEqual(
        new HttpException('Name must contain at least one letter or number', HttpStatus.BAD_REQUEST)
      )
      expect(rootExistsSpy).not.toHaveBeenCalled()
    })

    it.each(['Rapport été-2.PDF', 'cafe\u0301.pdf'])('should preserve the available Unicode alias %s when browsing', async (alias) => {
      const rootExistsSpy = vi.spyOn(spacesQueries, 'spaceRootExistsForAlias').mockResolvedValue(undefined)

      await expect(spacesManager.uniqueRootAlias(currentSpaceId, alias, [], true)).resolves.toBeNull()
      expect(rootExistsSpy).toHaveBeenCalledExactlyOnceWith(currentSpaceId, alias, undefined)
    })

    it('should keep compatibility-equivalent file names distinct when browsing a legacy alias', async () => {
      const rootExistsSpy = vi.spyOn(spacesQueries, 'spaceRootExistsForAlias').mockResolvedValue(undefined)

      await expect(spacesManager.uniqueRootAlias(currentSpaceId, 'ﬃ.pdf', ['ffi.pdf'], true)).resolves.toBeNull()
      expect(rootExistsSpy).toHaveBeenCalledExactlyOnceWith(currentSpaceId, 'ﬃ.pdf', undefined)
    })
  })
})
