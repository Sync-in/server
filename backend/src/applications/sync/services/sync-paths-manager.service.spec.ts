import { HttpStatus } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { currentTimeStamp } from '../../../common/shared.js'
import type { FileProps } from '../../files/core/interfaces/file-props.interface.js'
import { FilesQueries } from '../../files/core/services/files-queries.service.js'
import { getProps, isPathExists, isPathIsDir } from '../../files/core/utils/files.js'
import { NotificationsManager } from '../../notifications/services/notifications-manager.service.js'
import { SpacesManager } from '../../spaces/services/spaces-manager.service.js'
import { getEnvPermissions } from '../../spaces/utils/permissions.js'
import { UsersQueries } from '../../users/services/users-queries.service.js'
import { SyncPathsManager } from './sync-paths-manager.service.js'
import { SyncQueries } from './sync-queries.service.js'
import { Mock } from 'vitest'

// Mock modules used directly inside SyncPathsManager
vi.mock('../../../common/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../common/shared.js')>()
  return {
    ...actual,
    currentTimeStamp: vi.fn(() => 1000)
  }
})

vi.mock('../../files/core/utils/files.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../files/core/utils/files.js')>()
  return {
    ...actual,
    isPathExists: vi.fn(),
    isPathIsDir: vi.fn(),
    getProps: vi.fn(),
    sanitizePath: vi.fn((p: string) => p)
  }
})

vi.mock('../../spaces/utils/permissions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../spaces/utils/permissions.js')>()
  return {
    ...actual,
    getEnvPermissions: vi.fn(() => 'server-perms')
  }
})

vi.mock('../constants/sync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../constants/sync.js')>()
  return {
    ...actual,
    SYNC_PATH_REPOSITORY: {
      SPACES: ['spaces'],
      PERSONAL: ['personal'],
      SHARES: ['shares']
    }
  }
})

vi.mock('../../notifications/constants/notifications.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../notifications/constants/notifications.js')>()
  return {
    ...actual,
    NOTIFICATION_APP: { SYNC: 'SYNC' },
    NOTIFICATION_APP_EVENT: { SYNC: { DELETE: 'DELETE', CREATE: 'CREATE', UPDATE: 'UPDATE' } }
  }
})

describe(SyncPathsManager.name, () => {
  let service: SyncPathsManager
  let spacesManager: { spaceEnv: Mock }
  let usersQueries: Record<string, Mock>
  let filesQueries: { getOrCreateSpaceFile: Mock }
  let notificationsManager: { create: Mock }
  let syncQueries: {
    getClient: Mock
    clientExistsForOwner: Mock
    createPath: Mock
    deletePath: Mock
    getPaths: Mock
    getPathSettings: Mock
    updatePathSettings: Mock
    clearCachePathSettings: Mock
  }

  const userWith = (clientId?: string) => ({ id: '1', clientId })
  const flush = () => new Promise((r) => setImmediate(r))
  beforeEach(async () => {
    spacesManager = { spaceEnv: vi.fn() }
    usersQueries = {}
    filesQueries = {
      getOrCreateSpaceFile: vi.fn()
    }
    notificationsManager = {
      create: vi.fn().mockResolvedValue(undefined)
    }
    syncQueries = {
      getClient: vi.fn(),
      clientExistsForOwner: vi.fn(),
      createPath: vi.fn(),
      deletePath: vi.fn(),
      getPaths: vi.fn(),
      getPathSettings: vi.fn(),
      updatePathSettings: vi.fn().mockResolvedValue(undefined),
      clearCachePathSettings: vi.fn()
    }
    vi.mocked(isPathExists).mockReset()
    vi.mocked(isPathIsDir).mockReset()
    vi.mocked(getProps)
      .mockReset()
      .mockResolvedValue({ id: '-1', name: 'file' } as FileProps)
    vi.mocked(getEnvPermissions).mockReset().mockReturnValue('server-perms')
    vi.mocked(currentTimeStamp).mockReset().mockReturnValue(1000)

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SyncPathsManager,
        { provide: SpacesManager, useValue: spacesManager },
        { provide: UsersQueries, useValue: usersQueries },
        { provide: FilesQueries, useValue: filesQueries },
        { provide: NotificationsManager, useValue: notificationsManager },
        { provide: SyncQueries, useValue: syncQueries }
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<SyncPathsManager>(SyncPathsManager)
  })

  it('should be defined', () => {
    expect(service).toBeDefined()
  })

  describe('createPath', () => {
    const baseReq = () =>
      ({
        user: { id: '1', clientId: 'client-1' },
        params: { '*': 'SPACES/alias/sub' },
        space: {
          realPath: '/real/path',
          quotaIsExceeded: false,
          root: { id: '1', alias: 'alias' },
          getSpaceRootId: () => '1',
          inFilesRepository: true,
          paths: ['sub'],
          dbFile: { ownerId: '1', path: '.' },
          id: '10'
        }
      }) as any

    it('should throw BAD_REQUEST when client id is missing', async () => {
      const req = baseReq()
      req.user.clientId = undefined
      await expect(service.createPath(req, { remotePath: 'x' } as any)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        message: 'Client id is missing'
      })
    })

    it('should throw INSUFFICIENT_STORAGE when storage quota is exceeded', async () => {
      const req = baseReq()
      req.space.quotaIsExceeded = true
      await expect(service.createPath(req, { remotePath: 'x' } as any)).rejects.toMatchObject({
        status: HttpStatus.INSUFFICIENT_STORAGE
      })
    })

    it.each([
      {
        title: 'NOT_FOUND when remote path does not exist',
        setup: () => vi.mocked(isPathExists).mockResolvedValue(false),
        expected: { status: HttpStatus.NOT_FOUND, message: 'Remote path not found : client/remote' }
      },
      {
        title: 'BAD_REQUEST when remote path is not a directory',
        setup: () => (vi.mocked(isPathExists).mockResolvedValue(true), vi.mocked(isPathIsDir).mockResolvedValue(false)),
        expected: { status: HttpStatus.BAD_REQUEST, message: 'Remote path must be a directory' }
      },
      {
        title: 'NOT_FOUND when client is not found',
        setup: () => (
          vi.mocked(isPathExists).mockResolvedValue(true),
          vi.mocked(isPathIsDir).mockResolvedValue(true),
          syncQueries.getClient.mockResolvedValue(null)
        ),
        expected: { status: HttpStatus.NOT_FOUND, message: 'Client not found' }
      }
    ])('should throw $title', async ({ setup, expected }) => {
      const req = baseReq()
      setup()
      await expect(service.createPath(req, { remotePath: 'client/remote' } as any)).rejects.toMatchObject(expected)
    })

    it('should create path and return id and permissions, overriding remotePath and permissions', async () => {
      const req = baseReq()
      vi.mocked(isPathExists).mockResolvedValue(true)
      vi.mocked(isPathIsDir).mockResolvedValue(true)
      vi.mocked(getEnvPermissions).mockReturnValue('env-perms')
      syncQueries.getClient.mockResolvedValue({ id: 'client-1' })
      // Spy on private getDBProps to simplify
      const getDBPropsSpy = vi.spyOn<any, any>(service as any, 'getDBProps').mockResolvedValue({ ownerId: '1' })
      syncQueries.createPath.mockResolvedValue('9007199254740993')

      const res = await service.createPath(req, { remotePath: 'client/remote', permissions: 'client-perms' } as any)
      expect(res).toEqual({ id: '9007199254740993', permissions: 'env-perms' })
      expect(syncQueries.createPath).toHaveBeenCalledWith(
        'client-1',
        { ownerId: '1' },
        expect.objectContaining({ remotePath: 'SPACES/alias/sub', permissions: 'env-perms', ignoreDelete: false })
      )

      getDBPropsSpy.mockRestore()
    })

    it('should persist ignoreDelete when explicitly enabled', async () => {
      const req = baseReq()
      vi.mocked(isPathExists).mockResolvedValue(true)
      vi.mocked(isPathIsDir).mockResolvedValue(true)
      vi.mocked(getEnvPermissions).mockReturnValue('env-perms')
      syncQueries.getClient.mockResolvedValue({ id: 'client-1' })
      vi.spyOn<any, any>(service as any, 'getDBProps').mockResolvedValue({ ownerId: '1' })
      syncQueries.createPath.mockResolvedValue('124')

      await service.createPath(req, { remotePath: 'client/remote', ignoreDelete: true } as any)

      expect(syncQueries.createPath).toHaveBeenCalledWith('client-1', { ownerId: '1' }, expect.objectContaining({ ignoreDelete: true }))
    })
  })

  describe('deletePath', () => {
    it.each([
      { user: { id: '1', clientId: undefined } as any, id: '10', status: HttpStatus.BAD_REQUEST, msg: 'Client id is missing' },
      { user: { id: '1', clientId: 'c1' } as any, id: '10', status: HttpStatus.FORBIDDEN }
    ])('should handle errors (status=$status)', async ({ user, id, status, msg }) => {
      if (status === HttpStatus.FORBIDDEN) syncQueries.clientExistsForOwner.mockResolvedValue(false)
      await expect(service.deletePath(user, id)).rejects.toMatchObject(msg ? { status, message: msg } : { status })
    })

    it('should catch errors from deletePath and throw BAD_REQUEST', async () => {
      const user: any = { id: '1', clientId: 'c1' }
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.deletePath.mockRejectedValue(new Error('db'))
      await expect(service.deletePath(user, '10')).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        message: 'Unable to remove path'
      })
      expect(syncQueries.deletePath).toHaveBeenCalledWith('c1', '10')
    })

    it('should delete path successfully when allowed', async () => {
      const user: any = { id: '1', clientId: undefined }
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.deletePath.mockResolvedValue(undefined)
      await expect(service.deletePath(user, '10', 'cX')).resolves.toBeUndefined()
      expect(syncQueries.deletePath).toHaveBeenCalledWith('cX', '10')
      expect(syncQueries.clearCachePathSettings).toHaveBeenCalledWith('cX', '10')
    })
  })

  describe('updatePath', () => {
    it('should throw FORBIDDEN when client does not belong to owner', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(false)
      await expect(service.updatePath({ id: '1' } as any, 'c1', '5', {} as any)).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN
      })
    })

    it('should throw NOT_FOUND when path settings do not exist', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPathSettings.mockResolvedValue(null)
      await expect(service.updatePath({ id: '1' } as any, 'c1', '5', {} as any)).rejects.toMatchObject({
        status: HttpStatus.NOT_FOUND,
        message: 'Sync path not found'
      })
    })

    it('should update path settings, preserve the path ID and clear the cache', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPathSettings.mockResolvedValue({
        id: '5',
        timestamp: 500,
        lastSync: 1,
        remotePath: '/a',
        permissions: 'p',
        ignoreDelete: true
      })
      syncQueries.updatePathSettings.mockResolvedValue(undefined)
      vi.mocked(currentTimeStamp).mockReturnValue(4242)

      const out = await service.updatePath({ id: '1' } as any, 'c1', '5', { id: '666', lastSync: 3, permissions: 'new' } as any)
      expect(syncQueries.updatePathSettings).toHaveBeenCalledWith(
        'c1',
        '5',
        expect.objectContaining({ id: '5', lastSync: 3, timestamp: 4242, permissions: 'new', ignoreDelete: true })
      )
      expect(syncQueries.clearCachePathSettings).toHaveBeenCalledWith('c1', '5')
      expect(out).toEqual(expect.objectContaining({ id: '5', lastSync: 3, timestamp: 4242, permissions: 'new', ignoreDelete: true }))
    })

    it('should disable ignoreDelete when false is explicitly provided', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPathSettings.mockResolvedValue({ id: '5', timestamp: 500, ignoreDelete: true })
      syncQueries.updatePathSettings.mockResolvedValue(undefined)
      vi.mocked(currentTimeStamp).mockReturnValue(4242)

      const out = await service.updatePath({ id: '1' } as any, 'c1', '5', { ignoreDelete: false } as any)

      expect(syncQueries.updatePathSettings).toHaveBeenCalledWith('c1', '5', expect.objectContaining({ ignoreDelete: false }))
      expect(out.ignoreDelete).toBe(false)
    })

    it('should clear cache and throw INTERNAL_SERVER_ERROR when update fails', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPathSettings.mockResolvedValue({ id: '5', timestamp: 500, lastSync: 1 })
      syncQueries.updatePathSettings.mockRejectedValue(new Error('db'))
      await expect(service.updatePath({ id: '1' } as any, 'c1', '5', {} as any)).rejects.toMatchObject({
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'Unable to update path'
      })
      expect(syncQueries.clearCachePathSettings).toHaveBeenCalledWith('c1', '5')
    })
  })

  describe('updatePaths', () => {
    beforeEach(() => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      spacesManager.spaceEnv.mockResolvedValue({ envPermissions: 'p' })
    })

    it('should throw when client id is missing', async () => {
      await expect(service.updatePaths(userWith(undefined) as any, [])).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        message: 'Client id is missing'
      })
    })

    it('should throw FORBIDDEN when client does not belong to owner', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(false)
      await expect(service.updatePaths(userWith('c1') as any, [])).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN
      })
    })

    it('should mark client paths as deleted and notify when no corresponding server paths (server remotePath undefined)', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([{ id: '2', settings: { timestamp: 1, lastSync: 1 }, remotePath: undefined }])
      const clientPaths = [{ id: '1', remotePath: 'SPACES/a', timestamp: 1, lastSync: 1, permissions: 'p' } as any]

      const res = await service.updatePaths(userWith('c1') as any, clientPaths)
      expect(res.delete).toEqual(['1'])
      expect(notificationsManager.create).toHaveBeenCalledTimes(1)
    })

    it('should propagate spaceEnv errors as BAD_REQUEST', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([{ id: '1', settings: { timestamp: 1, lastSync: 1 }, remotePath: 'SPACES/x' }])
      spacesManager.spaceEnv.mockRejectedValue(new Error('boom'))
      await expect(
        service.updatePaths(userWith('c1') as any, [{ id: '1', remotePath: 'SPACES/x', timestamp: 1, lastSync: 1, permissions: 'p' } as any])
      ).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        message: 'boom'
      })
    })

    it('should skip server path when space is null and mark client item as deleted', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([{ id: '2', settings: { timestamp: 1, lastSync: 1 }, remotePath: 'SPACES/x' }])
      spacesManager.spaceEnv.mockResolvedValue(null)
      const res = await service.updatePaths(userWith('c1') as any, [
        { id: '2', remotePath: 'SPACES/x', timestamp: 1, lastSync: 1, permissions: 'p' } as any
      ])
      expect(res.delete).toEqual(['2'])
      expect(notificationsManager.create).toHaveBeenCalledTimes(1)
    })

    it('should add server-only path to client with server permissions', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([{ id: '3', settings: { timestamp: 1, lastSync: 1 }, remotePath: 'SPACES/x' }])
      spacesManager.spaceEnv.mockResolvedValue({ envPermissions: 'perm-xyz' })
      const res = await service.updatePaths(userWith('c1') as any, [])
      expect(res.add).toHaveLength(1)
      expect(res.add[0]).toEqual(expect.objectContaining({ id: '3', remotePath: 'SPACES/x', permissions: 'perm-xyz' }))
    })

    it('should update server settings from client when client is newer (no hasUpdates)', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([{ id: '5', settings: { timestamp: 1, lastSync: 1, foo: 'server' }, remotePath: 'SPACES/x' }])
      spacesManager.spaceEnv.mockResolvedValue({ envPermissions: 'p' })

      const client = [{ id: '5', timestamp: 10, lastSync: 2, remotePath: 'SPACES/x', permissions: 'p', foo: 'client' } as any]
      await service.updatePaths(userWith('c1') as any, client)

      expect(syncQueries.updatePathSettings).toHaveBeenCalledWith('c1', '5', expect.objectContaining({ foo: 'client', lastSync: 2 }))
      // No client update instructions because hasUpdates=false and serverNewer=false
    })

    it('should preserve ignoreDelete when a newer legacy client omits it', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([{ id: '5', settings: { timestamp: 1, lastSync: 1, ignoreDelete: true }, remotePath: 'SPACES/x' }])
      spacesManager.spaceEnv.mockResolvedValue({ envPermissions: 'p' })

      const client = [{ id: '5', timestamp: 10, lastSync: 2, remotePath: 'SPACES/x', permissions: 'p' } as any]
      await service.updatePaths(userWith('c1') as any, client)

      expect(syncQueries.updatePathSettings).toHaveBeenCalledWith('c1', '5', expect.objectContaining({ ignoreDelete: true }))
    })

    it('should disable ignoreDelete when a newer client explicitly sends false', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([{ id: '5', settings: { timestamp: 1, lastSync: 1, ignoreDelete: true }, remotePath: 'SPACES/x' }])
      spacesManager.spaceEnv.mockResolvedValue({ envPermissions: 'p' })

      const client = [{ id: '5', timestamp: 10, lastSync: 2, remotePath: 'SPACES/x', permissions: 'p', ignoreDelete: false } as any]
      await service.updatePaths(userWith('c1') as any, client)

      expect(syncQueries.updatePathSettings).toHaveBeenCalledWith('c1', '5', expect.objectContaining({ ignoreDelete: false }))
    })

    it('should push server-newer updates to client and also remotePath/permissions corrections', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([{ id: '7', settings: { timestamp: 20, lastSync: 5, srv: true }, remotePath: 'SPACES/correct' }])
      spacesManager.spaceEnv.mockResolvedValue({ envPermissions: 'permX' })

      const client = [{ id: '7', timestamp: 10, lastSync: 5, remotePath: 'SPACES/wrong', permissions: 'old' } as any]
      const res = await service.updatePaths(userWith('c1') as any, client)

      // Should have two client updates: one full server settings + corrections, and one corrections-only
      expect(res.update).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: '7', srv: true, remotePath: 'SPACES/correct', permissions: 'permX' }),
          expect.objectContaining({ id: '7', remotePath: 'SPACES/correct', permissions: 'permX' })
        ])
      )
      expect(syncQueries.updatePathSettings).toHaveBeenCalledWith('c1', '7', expect.objectContaining({ lastSync: 5 }))
      // clear cache called for each update instruction
      expect(syncQueries.clearCachePathSettings).toHaveBeenCalledTimes(res.update.length)
      for (const u of res.update) {
        expect(syncQueries.clearCachePathSettings).toHaveBeenCalledWith('c1', u.id)
      }
    })

    it('should trigger update when lastSync differs even if timestamps and settings match', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([{ id: '9', settings: { timestamp: 10, lastSync: 1, flag: 'S' }, remotePath: 'SPACES/x' }])
      spacesManager.spaceEnv.mockResolvedValue({ envPermissions: 'p' })

      const client = [{ id: '9', timestamp: 10, lastSync: 2, remotePath: 'SPACES/x', permissions: 'p', flag: 'S' } as any]
      await service.updatePaths(userWith('c1') as any, client)
      expect(syncQueries.updatePathSettings).toHaveBeenCalledWith('c1', '9', expect.objectContaining({ lastSync: 2 }))
    })

    it('should perform no changes when client and server are identical (no-op branch)', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([{ id: '12', settings: { timestamp: 5, lastSync: 7, flag: 'A' }, remotePath: 'SPACES/x' }])
      spacesManager.spaceEnv.mockResolvedValue({ envPermissions: 'p' })

      const client = [{ id: '12', timestamp: 5, lastSync: 7, remotePath: 'SPACES/x', permissions: 'p', flag: 'A' } as any]
      const res = await service.updatePaths(userWith('c1') as any, client)

      expect(res).toEqual({ add: [], update: [], delete: [] })
      expect(syncQueries.updatePathSettings).not.toHaveBeenCalled()
    })

    it('should correct client info while keeping server settings when timestamps are equal (hasUpdates=true)', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      // Server has srv='S', client has wrong remotePath/permissions and extra clientOnly flag
      syncQueries.getPaths.mockResolvedValue([{ id: '13', settings: { timestamp: 5, lastSync: 1, srv: 'S' }, remotePath: 'SPACES/correct' }])
      spacesManager.spaceEnv.mockResolvedValue({ envPermissions: 'permX' })

      const client = [{ id: '13', timestamp: 5, lastSync: 1, remotePath: 'SPACES/wrong', permissions: 'old', clientOnly: 'C' } as any]
      const res = await service.updatePaths(userWith('c1') as any, client)

      // Server uses its own settings base (srv: 'S') with corrections applied
      expect(syncQueries.updatePathSettings).toHaveBeenCalledWith(
        'c1',
        '13',
        expect.objectContaining({ srv: 'S', lastSync: 1, remotePath: 'SPACES/correct', permissions: 'permX' })
      )
      // Client should receive corrections for remotePath and permissions
      expect(res.update).toEqual(expect.arrayContaining([expect.objectContaining({ id: '13', remotePath: 'SPACES/correct', permissions: 'permX' })]))
    })

    it('should log error when updatePathSettings rejects inside updatePaths', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([{ id: '11', settings: { timestamp: 1, lastSync: 1 }, remotePath: 'SPACES/x' }])
      spacesManager.spaceEnv.mockResolvedValue({ envPermissions: 'p' })
      // Force client newer to trigger updatePathSettings
      const client = [{ id: '11', timestamp: 10, lastSync: 2, remotePath: 'SPACES/x', permissions: 'p' } as any]
      syncQueries.updatePathSettings.mockRejectedValueOnce(new Error('db-fail'))
      const loggerSpy = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await service.updatePaths(userWith('c1') as any, client)
      // wait for microtasks to ensure .catch executed
      await flush()

      expect(loggerSpy).toHaveBeenCalled()
      expect(loggerSpy.mock.calls.some(([payload]) => (payload as { tag?: string })?.tag === 'updatePaths')).toBe(true)
    })

    it('should catch notify failure at updatePaths level when building notification fails', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      // No server paths: will mark client path as deleted and call notify
      syncQueries.getPaths.mockResolvedValue([])
      const loggerSpy = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)
      const client = [{ id: '1', remotePath: 'BAD/a/b', timestamp: 1, lastSync: 1, permissions: 'p' } as any]

      const res = await service.updatePaths(userWith('c1') as any, client)
      await flush()

      expect(res.delete).toEqual(['1'])
      expect(loggerSpy).toHaveBeenCalled()
      expect(loggerSpy.mock.calls.some(([payload]) => (payload as { tag?: string })?.tag === 'updatePaths')).toBe(true)
      expect(notificationsManager.create).not.toHaveBeenCalled()
    })

    it('should catch error inside notify when notifications creation fails', async () => {
      syncQueries.clientExistsForOwner.mockResolvedValue(true)
      syncQueries.getPaths.mockResolvedValue([])
      // Valid remotePath to build URL correctly
      const client = [{ id: '2', remotePath: 'SPACES/a', timestamp: 1, lastSync: 1, permissions: 'p' } as any]
      const loggerSpy = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)
      notificationsManager.create.mockRejectedValueOnce(new Error('notify-fail'))

      const res = await service.updatePaths(userWith('c1') as any, client)
      await flush()

      expect(res.delete).toEqual(['2'])
      expect(loggerSpy).toHaveBeenCalled()
      // error comes from notify() catch
      expect(loggerSpy.mock.calls.some(([payload]) => (payload as { tag?: string })?.tag === 'notify')).toBe(true)
    })
  })

  describe('getDBProps (private) branches', () => {
    it('should throw BAD_REQUEST for shares list selection', async () => {
      await expect((service as any).getDBProps({ inSharesList: true } as any)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        message: 'Syncing all shares is not supported. Please select a subdirectory'
      })
    })

    it('should throw BAD_REQUEST for personal space selection', async () => {
      await expect(
        (service as any).getDBProps({
          inSharesList: false,
          inPersonalSpace: true,
          paths: [],
          dbFile: { ownerId: '42' }
        } as any)
      ).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        message: 'Syncing all personal files is not supported. Please select a subdirectory'
      })
    })

    it('should return ownerId and fileId for personal space subdir', async () => {
      const getOrCreateFileIdSpy = vi.spyOn<any, any>(service as any, 'getOrCreateFileId').mockResolvedValue('77')
      const res = await (service as any).getDBProps({
        inPersonalSpace: true,
        paths: ['sub'],
        dbFile: { ownerId: '42' }
      } as any)
      expect(res).toEqual({ ownerId: '42', fileId: '77' })
      getOrCreateFileIdSpy.mockRestore()
    })

    it('should throw BAD_REQUEST for whole files repository without alias', async () => {
      await expect((service as any).getDBProps({ inFilesRepository: true, root: { alias: null }, paths: [] } as any)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        message: 'Syncing the entire space is not yet supported. Please select a subdirectory'
      })
    })

    it('should return spaceId and rootId for files repository root selection', async () => {
      const res = await (service as any).getDBProps({
        inFilesRepository: true,
        id: '5',
        root: { id: '3', alias: 'x' },
        getSpaceRootId: () => '3',
        paths: []
      } as any)
      expect(res).toEqual({ spaceId: '5', spaceRootId: '3' })
    })

    it('should return spaceId, rootId and fileId for files repository subdir or null root', async () => {
      const getOrCreateFileIdSpy = vi.spyOn<any, any>(service as any, 'getOrCreateFileId').mockResolvedValue('88')
      const res = await (service as any).getDBProps({
        inFilesRepository: true,
        id: '5',
        root: { id: '3', alias: 'x' },
        getSpaceRootId: () => '3',
        paths: ['sub']
      } as any)
      expect(res).toEqual({ spaceId: '5', spaceRootId: '3', fileId: '88' })
      getOrCreateFileIdSpy.mockRestore()
    })

    it('should return spaceId and null spaceRootId plus fileId when files repository root has no id', async () => {
      const getOrCreateFileIdSpy = vi.spyOn<any, any>(service as any, 'getOrCreateFileId').mockResolvedValue('90')
      const res = await (service as any).getDBProps({
        inFilesRepository: true,
        id: '6',
        root: { id: '', alias: 'x' },
        getSpaceRootId: () => null,
        paths: []
      } as any)
      expect(res).toEqual({ spaceId: '6', spaceRootId: null, fileId: '90' })
      getOrCreateFileIdSpy.mockRestore()
    })

    it('should return shareId only for shares repository root', async () => {
      const res = await (service as any).getDBProps({
        inSharesList: false,
        inPersonalSpace: false,
        inFilesRepository: false,
        inSharesRepository: true,
        id: '9',
        paths: []
      } as any)
      expect(res).toEqual({ shareId: '9' })
    })

    it('should return shareId and fileId for shares repository subdir', async () => {
      const getOrCreateFileIdSpy = vi.spyOn<any, any>(service as any, 'getOrCreateFileId').mockResolvedValue('55')
      const res = await (service as any).getDBProps({
        inSharesList: false,
        inPersonalSpace: false,
        inFilesRepository: false,
        inSharesRepository: true,
        id: '9',
        paths: ['sub']
      } as any)
      expect(res).toEqual({ shareId: '9', fileId: '55' })
      getOrCreateFileIdSpy.mockRestore()
    })

    it('should return undefined when no space flags match (no branch taken)', async () => {
      const res = await (service as any).getDBProps({
        inSharesList: false,
        inPersonalSpace: false,
        inFilesRepository: false,
        inSharesRepository: false,
        paths: []
      } as any)
      expect(res).toBeUndefined()
    })
  })

  describe('getOrCreateFileId (private)', () => {
    it('should resolve or create a file id from its inode', async () => {
      vi.mocked(getProps).mockResolvedValue({ id: '-101', name: 'file' } as FileProps)
      filesQueries.getOrCreateSpaceFile.mockResolvedValue('101')
      const id = await (service as any).getOrCreateFileId({
        realPath: '/rp',
        dbFile: { path: '.' }
      })
      expect(id).toBe('101')
      expect(filesQueries.getOrCreateSpaceFile).toHaveBeenCalledWith('-101', { id: '-101', name: 'file' }, { path: '.' })
    })
  })
})
