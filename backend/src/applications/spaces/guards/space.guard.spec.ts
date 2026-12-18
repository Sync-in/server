import { createMock, DeepMocked } from '@golevelup/ts-vitest'
import { ExecutionContext, HttpException, HttpStatus, Logger } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { intersectPermissions } from '../../../common/shared.js'
import { Cache } from '../../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import { FilesQueries } from '../../files/core/services/files-queries.service.js'
import * as filesUtils from '../../files/core/utils/files.js'
import { LinksQueries } from '../../links/services/links-queries.service.js'
import { NotificationsManager } from '../../notifications/services/notifications-manager.service.js'
import { SHARE_ALL_OPERATIONS } from '../../shares/constants/shares.js'
import { SharesManager } from '../../shares/services/shares-manager.service.js'
import { SharesQueries } from '../../shares/services/shares-queries.service.js'
import { SyncContext } from '../../sync/decorators/sync-context.decorator.js'
import { USER_PERMISSION, USER_ROLE } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import { UsersQueries } from '../../users/services/users-queries.service.js'
import { generateUserTest } from '../../users/utils/test.js'
import { WebDAVContext } from '../../webdav/decorators/webdav-context.decorator.js'
import { SPACE_ALIAS, SPACE_ALL_OPERATIONS, SPACE_OPERATION, SPACE_PERMS_SEP, SPACE_PERSONAL, SPACE_REPOSITORY } from '../constants/spaces.js'
import { ExistingFileSpacePermission } from '../decorators/space-existing-file-permission.decorator.js'
import { OverrideSpacePermission } from '../decorators/space-override-permission.decorator.js'
import { SkipSpaceGuard } from '../decorators/space-skip-guard.decorator.js'
import { SkipSpacePermissionsCheck } from '../decorators/space-skip-permissions.decorator.js'
import { FastifySpaceRequest } from '../interfaces/space-request.interface.js'
import { SpaceEnv } from '../models/space-env.model.js'
import { SpacesManager } from '../services/spaces-manager.service.js'
import { SpacesQueries } from '../services/spaces-queries.service.js'
import { SpaceGuard } from './space.guard.js'
import { FilesQuotaManager } from '../../files/quota/services/files-quota-manager.service.js'

describe(SpaceGuard.name, () => {
  let spacesGuard: SpaceGuard
  let spacesManager: SpacesManager
  let spacesQueries: SpacesQueries
  let userTest: UserModel
  let context: DeepMocked<ExecutionContext>

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: DB_TOKEN_PROVIDER,
          useValue: {}
        },
        {
          provide: Cache,
          useValue: {}
        },
        {
          provide: NotificationsManager,
          useValue: {}
        },
        {
          provide: FilesQuotaManager,
          useValue: { setQuotaExceeded: () => vi.fn() }
        },
        SpaceGuard,
        SpacesManager,
        SpacesQueries,
        SharesManager,
        SharesQueries,
        FilesQueries,
        UsersQueries,
        LinksQueries
      ]
    }).compile()

    module.useLogger(['fatal'])
    spacesManager = module.get<SpacesManager>(SpacesManager)
    spacesQueries = module.get<SpacesQueries>(SpacesQueries)
    spacesGuard = module.get<SpaceGuard>(SpaceGuard)
    // mocks
    userTest = new UserModel(generateUserTest())
  })

  beforeEach(() => {
    context = createMock<ExecutionContext>()
  })

  it('should pass for a personal space', async () => {
    spacesQueries.permissions = vi.fn().mockResolvedValueOnce(SPACE_PERSONAL)
    context.switchToHttp().getRequest.mockReturnValue({
      user: userTest,
      params: { '*': 'files/personal/root/foo/bar' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)
    const req: any = context.switchToHttp().getRequest()
    expect(req.space.id).toBe('')
    expect(req.space.repository).toBe(SPACE_REPOSITORY.FILES)
    expect(req.space.alias).toBe(SPACE_ALIAS.PERSONAL)
    expect(req.space.name).toBe(SPACE_ALIAS.PERSONAL)
    expect(req.space.enabled).toBe(true)
    expect(req.space.root).toBeUndefined()
    expect(req.space.dbFile).toMatchObject({ inTrash: false, ownerId: userTest.id, path: 'root/foo/bar' })
    expect(req.space.permissions).toBe(SPACE_ALL_OPERATIONS)
    expect(req.space.envPermissions).toBe(SPACE_ALL_OPERATIONS)
    expect(req.space.inFilesRepository).toBe(true)
    expect(req.space.inPersonalSpace).toBe(true)
    expect(req.space.inTrashRepository).toBe(false)
    expect(req.space.inSharesRepository).toBe(false)
    expect(req.space.inSharesList).toBe(false)
    expect(req.space.paths).toEqual(expect.arrayContaining(['root', 'foo', 'bar']))
  })

  it('should pass for a common space', async () => {
    const fakeSpace = {
      id: '9007199254740993',
      alias: 'test',
      name: 'Test',
      enabled: true,
      permissions: ':a:d:m:so',
      role: 0
    }
    spacesQueries.permissions = vi.fn().mockReturnValueOnce(fakeSpace)
    context.switchToHttp().getRequest.mockReturnValue({
      user: userTest,
      params: { '*': 'files/test' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)
    const req: any = context.switchToHttp().getRequest()
    expect(req.space.id).toBe(fakeSpace.id)
    expect(req.space.repository).toBe(SPACE_REPOSITORY.FILES)
    expect(req.space.alias).toBe(fakeSpace.alias)
    expect(req.space.name).toBe(fakeSpace.name)
    expect(req.space.enabled).toBe(true)
    expect(req.space.root).toMatchObject({ id: '', alias: '', name: '', permissions: 'a:d:m:so' })
    expect(req.space.dbFile).toMatchObject({ inTrash: false, spaceId: fakeSpace.id, spaceExternalRootId: null, path: '.' })
    expect(req.space.permissions).toBe(SHARE_ALL_OPERATIONS)
    expect(req.space.envPermissions).not.toContain('d')
    expect(req.space.inFilesRepository).toBe(true)
    expect(req.space.inPersonalSpace).toBe(false)
    expect(req.space.inTrashRepository).toBe(false)
    expect(req.space.inSharesRepository).toBe(false)
    expect(req.space.inSharesList).toBe(false)
    expect(req.space.paths).toHaveLength(0)
  })

  it('should pass for a common space root', async () => {
    const fakeSpace = {
      id: '9007199254740993',
      alias: 'test',
      name: 'Test',
      enabled: true,
      permissions: 'a:d:m:so',
      role: 1,
      root: {
        id: '9007199254740995',
        alias: 'root',
        name: 'Root',
        permissions: 'a:d:so',
        owner: { id: '-3', login: 'johaven' },
        file: { id: '4', path: 'code', inTrash: false },
        externalPath: null
      }
    }
    spacesQueries.permissions = vi.fn().mockReturnValueOnce(fakeSpace)
    context.switchToHttp().getRequest.mockReturnValue({
      user: userTest,
      params: { '*': 'files/test/root' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)
    const req: any = context.switchToHttp().getRequest()
    expect(req.space.id).toBe(fakeSpace.id)
    expect(req.space.repository).toBe(SPACE_REPOSITORY.FILES)
    expect(req.space.alias).toBe(fakeSpace.alias)
    expect(req.space.name).toBe(fakeSpace.name)
    expect(req.space.enabled).toBe(true)
    expect(req.space.root).toMatchObject(fakeSpace.root)
    expect(req.space.dbFile).toMatchObject({ inTrash: false, ownerId: fakeSpace.root.owner.id, path: fakeSpace.root.file.path })
    expect(req.space.permissions).toBe(SPACE_ALL_OPERATIONS)
    expect(req.space.envPermissions).toBe(
      intersectPermissions(fakeSpace.permissions, fakeSpace.root.permissions)
        .split(SPACE_PERMS_SEP)
        .filter((p) => p !== SPACE_OPERATION.DELETE)
        .join(SPACE_PERMS_SEP)
    )
    expect(req.space.inFilesRepository).toBe(true)
    expect(req.space.inPersonalSpace).toBe(false)
    expect(req.space.inTrashRepository).toBe(false)
    expect(req.space.inSharesRepository).toBe(false)
    expect(req.space.inSharesList).toBe(false)
    expect(req.space.paths).toHaveLength(0)
  })

  it('should pass for a common space root with a path', async () => {
    const fakeSpace = {
      id: '9007199254740993',
      alias: 'test',
      name: 'Test',
      enabled: true,
      permissions: 'a:d:m:so',
      role: 1,
      root: {
        id: '9007199254740995',
        alias: 'root',
        name: 'Root',
        permissions: 'a:d:so',
        owner: { id: '-3', login: 'johaven' },
        file: { id: '4', path: 'code', inTrash: false },
        externalPath: null
      }
    }
    spacesQueries.permissions = vi.fn().mockReturnValueOnce(fakeSpace)
    context.switchToHttp().getRequest.mockReturnValue({
      user: userTest,
      params: { '*': 'files/test/root/path' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)
    const req: any = context.switchToHttp().getRequest()
    expect(req.space.id).toBe(fakeSpace.id)
    expect(req.space.repository).toBe(SPACE_REPOSITORY.FILES)
    expect(req.space.alias).toBe(fakeSpace.alias)
    expect(req.space.name).toBe(fakeSpace.name)
    expect(req.space.enabled).toBe(true)
    expect(req.space.root).toMatchObject(fakeSpace.root)
    expect(req.space.dbFile).toMatchObject({
      inTrash: false,
      ownerId: fakeSpace.root.owner.id,
      path: `${fakeSpace.root.file.path}/${req.space.paths[0]}`
    })
    expect(req.space.permissions).toBe(SPACE_ALL_OPERATIONS)
    expect(req.space.envPermissions).toBe(fakeSpace.root.permissions)
    expect(req.space.inFilesRepository).toBe(true)
    expect(req.space.inPersonalSpace).toBe(false)
    expect(req.space.inTrashRepository).toBe(false)
    expect(req.space.inSharesRepository).toBe(false)
    expect(req.space.inSharesList).toBe(false)
    expect(req.space.paths).toHaveLength(1)
  })

  it('should pass for a space in shares repository', async () => {
    context.switchToHttp().getRequest.mockReturnValue({
      user: userTest,
      params: { '*': 'shares' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)
    const req: any = context.switchToHttp().getRequest()
    expect(req.space.id).toBe('')
    expect(req.space.repository).toBe(SPACE_REPOSITORY.SHARES)
    expect(req.space.alias).toBe(SPACE_REPOSITORY.SHARES)
    expect(req.space.name).toBe(SPACE_REPOSITORY.SHARES)
    expect(req.space.enabled).toBe(true)
    expect(req.space.root).toBeUndefined()
    expect(req.space.dbFile).toBeUndefined()
    expect(req.space.permissions).toBe('')
    expect(req.space.envPermissions).toBe('')
    expect(req.space.inFilesRepository).toBe(false)
    expect(req.space.inPersonalSpace).toBe(false)
    expect(req.space.inTrashRepository).toBe(false)
    expect(req.space.inSharesRepository).toBe(true)
    expect(req.space.inSharesList).toBe(true)
    expect(req.space.paths).toHaveLength(0)
  })

  it('should not pass if the space is not found or not valid', async () => {
    const fakeSpace = null
    spacesQueries.permissions = vi.fn().mockReturnValueOnce(fakeSpace)
    context.switchToHttp().getRequest.mockReturnValue({
      user: userTest,
      params: { '*': 'files/foo' }
    })
    await expect(spacesGuard.canActivate(context)).rejects.toThrow(HttpException)
  })

  it.each([
    [
      'preserve HTTP exceptions raised while resolving a space',
      new HttpException('Storage quota exceeded', HttpStatus.INSUFFICIENT_STORAGE),
      HttpStatus.INSUFFICIENT_STORAGE,
      'Storage quota exceeded',
      true
    ],
    [
      'return service unavailable for a nested connection error',
      new Error('cache unavailable', { cause: Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' }) }),
      HttpStatus.SERVICE_UNAVAILABLE,
      'Service unavailable',
      false
    ],
    [
      'return an internal server error for an unexpected space error',
      new Error('unexpected failure'),
      HttpStatus.INTERNAL_SERVER_ERROR,
      'Internal server error',
      false
    ]
  ] as const)('should %s', async (_name, error, status, message, preserveError) => {
    const spaceEnv = vi.spyOn(spacesManager, 'spaceEnv').mockRejectedValueOnce(error)
    userTest.role = USER_ROLE.USER
    userTest.applications = [USER_PERMISSION.PERSONAL_SPACE]
    context.switchToHttp().getRequest.mockReturnValue({
      user: userTest,
      params: { '*': 'files/personal' }
    })

    try {
      if (preserveError) {
        await expect(spacesGuard.canActivate(context)).rejects.toBe(error)
      } else {
        await expect(spacesGuard.canActivate(context)).rejects.toMatchObject({ status, message })
      }
    } finally {
      spaceEnv.mockRestore()
    }
  })

  it('should validate (or not) the access to the space depending on the user permissions', async () => {
    // we only check the `spacesManager.checkAccessToSpace` function, ignores the `spacesManager.spaceEnv`
    userTest.applications = [USER_PERMISSION.PERSONAL_SPACE]
    for (const url of ['', 'shares/personal', 'shares/toto']) {
      context.switchToHttp().getRequest.mockReturnValue({
        user: userTest,
        params: { '*': url }
      })
      await expect(spacesGuard.canActivate(context)).rejects.toThrow(HttpException)
    }
    // should pass because it is a standard user
    // should not pass because user is a guest (and dot not have the permission to access to a personal space)
    spacesManager.spaceEnv = vi.fn().mockReturnValueOnce({ enabled: true, inPersonalSpace: true }) // only for user role
    context.switchToHttp().getRequest.mockReturnValue({
      user: userTest,
      params: { '*': 'files/personal/root/foo/bar' }
    })
    for (const userRole of [USER_ROLE.USER, USER_ROLE.GUEST]) {
      userTest.role = userRole
      if (userRole === USER_ROLE.USER) {
        expect(await spacesGuard.canActivate(context)).toBe(true)
      } else {
        await expect(spacesGuard.canActivate(context)).rejects.toThrow(HttpException)
      }
    }
  })

  it('should check user permissions on route', async () => {
    userTest.role = USER_ROLE.USER
    spacesManager.spaceEnv = vi.fn().mockReturnValue({
      enabled: true,
      inPersonalSpace: true,
      envPermissions: `${SPACE_OPERATION.MODIFY}`
    } as Partial<SpaceEnv>)
    // does not allow creation (only modify)
    context.switchToHttp().getRequest.mockReturnValueOnce({
      method: 'POST',
      user: userTest,
      params: { '*': 'files/personal' }
    })
    await expect(spacesGuard.canActivate(context)).rejects.toThrow(HttpException)

    // allows modification
    context.switchToHttp().getRequest.mockReturnValue({
      method: 'PATCH',
      user: userTest,
      params: { '*': 'files/personal' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)

    // does not allow guest (on personal space)
    userTest.role = USER_ROLE.GUEST
    await expect(spacesGuard.canActivate(context)).rejects.toThrow(HttpException)

    // allow if SkipSpacePermissionsCheck is enabled
    userTest.role = USER_ROLE.USER
    SkipSpacePermissionsCheck()(context.getHandler())
    spacesManager.spaceEnv = vi.fn().mockReturnValue({
      enabled: true,
      inPersonalSpace: true,
      envPermissions: `${SPACE_OPERATION.MODIFY}`
    } as Partial<SpaceEnv>)
    // does not allow creation but pass
    context.switchToHttp().getRequest.mockReturnValueOnce({
      method: 'POST',
      user: userTest,
      params: { '*': 'files/personal' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)
  })

  it('should fail with quota exceeded', async () => {
    userTest.role = USER_ROLE.USER
    spacesManager.spaceEnv = vi.fn().mockReturnValueOnce({
      enabled: true,
      inPersonalSpace: true,
      envPermissions: `${SPACE_OPERATION.ADD}`,
      quotaIsExceeded: true
    } as Partial<SpaceEnv>)
    context.switchToHttp().getRequest.mockReturnValueOnce({
      method: 'POST',
      user: userTest,
      params: { '*': 'files/personal' }
    })
    await expect(spacesGuard.canActivate(context)).rejects.toEqual(expect.objectContaining({ status: HttpStatus.INSUFFICIENT_STORAGE }))
  })

  it('should leave generic content-length quota enforcement to the upload consumer', async () => {
    userTest.role = USER_ROLE.USER
    const storageQuota = 12
    const storageUsage = 11
    const willExceedQuota = vi.fn((contentLength: number) => contentLength > storageQuota - storageUsage)
    spacesManager.spaceEnv = vi.fn().mockReturnValue({
      enabled: true,
      inPersonalSpace: true,
      envPermissions: `${SPACE_OPERATION.ADD}`,
      storageQuota: storageQuota,
      storageUsage: storageUsage,
      willExceedQuota
    } as Partial<SpaceEnv>)
    context.switchToHttp().getRequest.mockReturnValueOnce({
      method: 'POST',
      headers: { 'content-length': 13 },
      user: userTest,
      params: { '*': 'files/personal' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)
    expect(willExceedQuota).not.toHaveBeenCalled()
  })

  it('should fail for add and modify operations in trash repository', async () => {
    userTest.role = USER_ROLE.USER
    spacesManager.spaceEnv = vi.fn().mockReturnValue({
      enabled: true,
      inPersonalSpace: true,
      inTrashRepository: true,
      envPermissions: SPACE_ALL_OPERATIONS
    } as Partial<SpaceEnv>)
    for (const method of ['POST', 'PATCH']) {
      context.switchToHttp().getRequest.mockReturnValueOnce({
        method,
        user: userTest,
        params: { '*': 'trash/personal' }
      })
      await expect(spacesGuard.canActivate(context)).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN,
        message: 'The trash is read-only'
      })
    }
  })

  it('should deny guest and link access to the trash repository', async () => {
    spacesManager.spaceEnv = vi.fn()
    for (const role of [USER_ROLE.GUEST, USER_ROLE.LINK]) {
      userTest.role = role
      context.switchToHttp().getRequest.mockReturnValueOnce({
        method: 'GET',
        user: userTest,
        params: { '*': 'trash/project/document.txt' }
      })
      await expect(spacesGuard.canActivate(context)).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN })
    }
    expect(spacesManager.spaceEnv).not.toHaveBeenCalled()
    userTest.role = USER_ROLE.USER
  })

  it('should fail with space disabled', async () => {
    userTest.role = USER_ROLE.USER
    spacesManager.spaceEnv = vi.fn().mockReturnValueOnce({
      enabled: false,
      inPersonalSpace: true
    } as Partial<SpaceEnv>)
    context.switchToHttp().getRequest.mockReturnValueOnce({
      method: 'POST',
      user: userTest,
      params: { '*': 'files/personal' }
    })
    await expect(spacesGuard.canActivate(context)).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN })
  })

  it('should validate (or not) the webdav routes', async () => {
    userTest.role = USER_ROLE.USER
    spacesManager.spaceEnv = vi.fn().mockReturnValue({ enabled: true, inPersonalSpace: true })
    const spyUrlSegment = vi.spyOn(spacesGuard as any, 'urlSegmentsFromContext')
    WebDAVContext()(context.getHandler())
    context.switchToHttp().getRequest.mockReturnValueOnce({
      user: userTest,
      params: { '*': 'webdav/personal' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)
    expect(spyUrlSegment.mock.results[0].value).toEqual(['files', 'personal'])
    context.switchToHttp().getRequest.mockReturnValueOnce({
      user: userTest,
      params: { '*': 'webdav/files' }
    })
    await expect(spacesGuard.canActivate(context)).rejects.toThrow(HttpException)
    // reset mock
    spyUrlSegment.mockRestore()
  })

  it('should validate (or not) the sync routes', async () => {
    userTest.role = USER_ROLE.USER
    spacesManager.spaceEnv = vi.fn().mockReturnValue({ enabled: true, inPersonalSpace: true })
    const spyUrlSegment = vi.spyOn(spacesGuard as any, 'urlSegmentsFromContext')
    SyncContext()(context.getHandler())
    context.switchToHttp().getRequest.mockReturnValueOnce({
      user: userTest,
      params: { '*': 'personal/foo' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)
    expect(spyUrlSegment.mock.results[0].value).toEqual(['files', 'personal', 'foo'])
    context.switchToHttp().getRequest.mockReturnValueOnce({
      user: userTest,
      params: { '*': 'sync/files' }
    })
    await expect(spacesGuard.canActivate(context)).rejects.toThrow(HttpException)
    // reset context
    spyUrlSegment.mockRestore()
  })

  it('should allow the modify permission when using the POST method with override space permission decorator', async () => {
    userTest.role = USER_ROLE.USER
    spacesManager.spaceEnv = vi.fn().mockReturnValue({ enabled: true, inPersonalSpace: true, envPermissions: `${SPACE_OPERATION.MODIFY}` })
    OverrideSpacePermission(SPACE_OPERATION.MODIFY)(context.getHandler())
    context.switchToHttp().getRequest.mockReturnValue({
      method: 'POST',
      user: userTest,
      originalUrl: '1',
      params: { '*': 'files/personal/root' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)
    // reset context
    context = createMock<ExecutionContext>()
    spacesManager.spaceEnv = vi.fn().mockReturnValue({ enabled: true, inPersonalSpace: true, envPermissions: `${SPACE_OPERATION.ADD}` })
    await expect(spacesGuard.canActivate(context)).rejects.toThrow(HttpException)
    context.switchToHttp().getRequest.mockReturnValue({
      method: 'POST',
      user: userTest,
      originalUrl: '2',
      params: { '*': 'files/personal/root' }
    })
    expect(await spacesGuard.canActivate(context)).toBe(true)
  })

  it('should use modify for an existing file when the route declares a dynamic permission', async () => {
    userTest.role = USER_ROLE.USER
    spacesManager.spaceEnv = vi.fn().mockReturnValue({
      alias: 'personal',
      enabled: true,
      inPersonalSpace: true,
      envPermissions: `${SPACE_OPERATION.MODIFY}`,
      id: '',
      inTrashRepository: false,
      quotaIsExceeded: false,
      realPath: '/data/users/john/files/existing.txt',
      url: 'files/personal/existing.txt'
    })
    const existsSpy = vi.spyOn(filesUtils, 'isPathExists').mockResolvedValue(true)
    const isDirSpy = vi.spyOn(filesUtils, 'isPathIsDir').mockResolvedValue(false)
    ExistingFileSpacePermission(SPACE_OPERATION.MODIFY)(context.getHandler())
    context.switchToHttp().getRequest.mockReturnValue({
      method: 'POST',
      user: userTest,
      params: { '*': 'files/personal/existing.txt' }
    })

    await expect(spacesGuard.canActivate(context)).resolves.toBe(true)

    existsSpy.mockRestore()
    isDirSpy.mockRestore()
  })

  it('should keep add for a missing file when the route declares a dynamic permission', async () => {
    const logger = { warn: vi.fn() } as unknown as Logger
    const req = {
      method: 'POST',
      space: {
        alias: 'personal',
        envPermissions: `${SPACE_OPERATION.ADD}`,
        id: '',
        inTrashRepository: false,
        quotaIsExceeded: false,
        realPath: '/data/users/john/files/new.txt',
        url: 'files/personal/new.txt'
      }
    } as FastifySpaceRequest
    const existsSpy = vi.spyOn(filesUtils, 'isPathExists').mockResolvedValue(false)

    await expect(SpaceGuard.checkPermissions(req, logger, undefined, SPACE_OPERATION.MODIFY)).resolves.toBeUndefined()

    existsSpy.mockRestore()
  })

  it('should reject add-only access to an existing file when the route declares modify', async () => {
    const logger = { warn: vi.fn() } as unknown as Logger
    const req = {
      method: 'POST',
      space: {
        alias: 'personal',
        envPermissions: `${SPACE_OPERATION.ADD}`,
        id: '',
        inTrashRepository: false,
        quotaIsExceeded: false,
        realPath: '/data/users/john/files/existing.txt',
        url: 'files/personal/existing.txt'
      }
    } as FastifySpaceRequest
    const existsSpy = vi.spyOn(filesUtils, 'isPathExists').mockResolvedValue(true)
    const isDirSpy = vi.spyOn(filesUtils, 'isPathIsDir').mockResolvedValue(false)

    await expect(SpaceGuard.checkPermissions(req, logger, undefined, SPACE_OPERATION.MODIFY)).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN
    })

    existsSpy.mockRestore()
    isDirSpy.mockRestore()
  })

  it('should pass if skipSpaceGuard context is enabled', async () => {
    userTest.role = USER_ROLE.USER
    userTest.applications = [USER_PERMISSION.PERSONAL_SPACE]
    spacesManager.spaceEnv = vi.fn().mockReturnValue({ enabled: true })
    context.switchToHttp().getRequest.mockReturnValue({
      user: userTest,
      params: { '*': 'shares/personal' }
    })
    await expect(spacesGuard.canActivate(context)).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN })
    SkipSpaceGuard()(context.getHandler())
    expect(await spacesGuard.canActivate(context)).toBe(true)
  })
})
