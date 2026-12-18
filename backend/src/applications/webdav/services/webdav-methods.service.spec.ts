import { HttpException, HttpStatus } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { HTTP_VERSION } from '../../applications.constants.js'
import type { FileLock } from '../../files/locks/interfaces/file-lock.interface.js'
import { FileError } from '../../files/core/models/file-error.js'
import { LockConflict } from '../../files/locks/models/file-lock-error.js'
import { FilesLockManager } from '../../files/locks/services/files-lock-manager.service.js'
import { FilesManager } from '../../files/core/services/files-manager.service.js'
import { dirName, genEtag, isPathExists, removeFiles } from '../../files/core/utils/files.js'
import { SPACE_REPOSITORY } from '../../spaces/constants/spaces.js'
import * as PathsUtils from '../../spaces/utils/paths.js'
import { haveSpaceEnvPermissions } from '../../spaces/utils/permissions.js'
import { DEPTH, LOCK_DISCOVERY_PROP, PROPSTAT, STANDARD_PROPS } from '../constants/webdav.js'
import * as IfHeaderUtils from '../utils/if-header.js'
import { WebDAVMethods } from './webdav-methods.service.js'
import { WebDAVSpaces } from './webdav-spaces.service.js'
import { Mocked } from 'vitest'

// Mock external dependencies
vi.mock('../../files/core/utils/files.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../files/core/utils/files.js')>()
  return {
    ...actual,
    isPathExists: vi.fn().mockReturnValue(false),
    isPathIsDir: vi.fn(),
    fileName: vi.fn().mockReturnValue('fileName'),
    dirName: vi.fn(),
    genEtag: vi.fn().mockReturnValue('W/"etag-123"'),
    removeFiles: vi.fn(() => Promise.resolve()),
    temporaryFilePath: vi.fn().mockReturnValue('/space/tmp/server-user-1-upload-id-file.txt')
  }
})

vi.mock('../../spaces/utils/permissions.js', () => ({
  haveSpaceEnvPermissions: vi.fn()
}))

vi.mock('../../spaces/utils/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../spaces/utils/paths.js')>()
  return { ...actual, dbFileFromSpace: vi.fn(), ensureTemporaryRootFromSpace: vi.fn().mockResolvedValue('/space/tmp') }
})

vi.mock('../decorators/if-header.decorator.js', () => ({
  IfHeaderDecorator: () => (_target?: any, _key?: string, _desc?: any) => undefined
}))

describe('WebDAVMethods', () => {
  let service: WebDAVMethods
  let filesManager: Mocked<FilesManager>
  let filesLockManager: Mocked<FilesLockManager>
  let webDAVSpaces: Mocked<WebDAVSpaces>

  // Helper to create a mocked response object
  const createMockResponse = () => {
    const res: any = {
      statusCode: undefined,
      body: undefined,
      headers: {} as Record<string, string>,
      contentType: undefined,
      status(code: number) {
        this.statusCode = code
        return this
      },
      send(payload?: any) {
        this.body = payload
        return this
      },
      header(name: string, value: string) {
        this.headers[name.toLowerCase()] = value
        return this
      },
      type(ct: string) {
        this.contentType = ct
        return this
      }
    }
    return res
  }

  // Helper to create a base request object
  const createBaseRequest = (overrides: Partial<any> = {}) =>
    ({
      method: 'GET',
      headers: {},
      raw: { httpVersionMajor: 1 },
      user: { id: '1', login: 'test-user', fullName: 'Test User', email: 'test-user@sync-in.com', tmpPath: '/tmp/test-user' },
      dav: {
        url: '/webdav/test/file.txt',
        depth: '0',
        httpVersion: HTTP_VERSION,
        body: '<lockinfo/>',
        lock: {
          timeout: 60,
          lockscope: 'exclusive',
          owner: 'test-user',
          token: 'opaquelocktoken:abc123'
        },
        ifHeaders: []
      },
      space: {
        id: '1',
        alias: 'test-space',
        url: '/webdav/test/file.txt',
        realPath: '/real/path/to/file.txt',
        inSharesList: false,
        dbFile: { path: 'file.txt', spaceId: '1', inTrash: false }
      },
      ...overrides
    }) as any

  beforeEach(async () => {
    // Initialize mocks
    filesManager = {
      sendFileFromSpace: vi.fn(),
      mkFile: vi.fn(),
      saveStream: vi.fn(),
      delete: vi.fn(),
      touch: vi.fn(),
      mkDir: vi.fn(),
      copyMove: vi.fn()
    } as any

    filesLockManager = {
      create: vi.fn(),
      removeLockByToken: vi.fn(),
      browseLocks: vi.fn(),
      browseParentChildLocks: vi.fn(),
      checkConflicts: vi.fn(),
      getLocksByPath: vi.fn(),
      getLockByToken: vi.fn(),
      refreshLockByToken: vi.fn(),
      genDAVToken: vi.fn().mockReturnValue('opaquelocktoken:new-token')
    } as any

    webDAVSpaces = {
      propfind: vi.fn(),
      spaceEnv: vi.fn()
    } as any

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebDAVMethods,
        { provide: WebDAVSpaces, useValue: webDAVSpaces },
        { provide: FilesManager, useValue: filesManager },
        { provide: FilesLockManager, useValue: filesLockManager }
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<WebDAVMethods>(WebDAVMethods)

    // Reset global mocks
    vi.clearAllMocks()
    vi.mocked(isPathExists).mockResolvedValue(true)
    vi.mocked(dirName).mockReturnValue('/real/path/to')
    vi.mocked(haveSpaceEnvPermissions).mockReturnValue(true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('Service initialization', () => {
    it('should be defined', () => {
      expect(service).toBeDefined()
      expect(service).toBeInstanceOf(WebDAVMethods)
    })
  })

  describe('headOrGet', () => {
    describe('Success cases', () => {
      it('should stream file when repository is FILES and not in shares list', async () => {
        const req = createBaseRequest()
        const res = createMockResponse()
        const streamable = { stream: 'file-content' }
        const sendFile = {
          checks: vi.fn().mockResolvedValue(undefined),
          stream: vi.fn().mockResolvedValue(streamable)
        }
        filesManager.sendFileFromSpace.mockReturnValue(sendFile as any)

        const result = await service.headOrGet(req, res, SPACE_REPOSITORY.FILES)

        expect(filesManager.sendFileFromSpace).toHaveBeenCalledWith(req.space)
        expect(sendFile.checks).toHaveBeenCalledTimes(1)
        expect(sendFile.stream).toHaveBeenCalledWith(req, res)
        expect(result).toBe(streamable)
      })
    })

    describe('Error cases', () => {
      it('should return 403 when repository is not FILES', async () => {
        const req = createBaseRequest()
        const res = createMockResponse()

        await service.headOrGet(req, res, 'OTHER_REPO')

        expect(res.statusCode).toBe(HttpStatus.FORBIDDEN)
        expect(res.body).toBe('Not allowed on this resource')
      })

      it('should return 403 when resource is in shares list', async () => {
        const req = createBaseRequest({ space: { ...createBaseRequest().space, inSharesList: true } })
        const res = createMockResponse()

        await service.headOrGet(req, res, SPACE_REPOSITORY.FILES)

        expect(res.statusCode).toBe(HttpStatus.FORBIDDEN)
        expect(res.body).toBe('Not allowed on this resource')
      })

      it('should handle errors from sendFile.checks', async () => {
        const req = createBaseRequest()
        const res = createMockResponse()
        const error = new Error('File check failed')
        const sendFile = {
          checks: vi.fn().mockRejectedValue(error),
          stream: vi.fn()
        }
        filesManager.sendFileFromSpace.mockReturnValue(sendFile as any)
        vi.spyOn<any, any>(service, 'handleError').mockReturnValue('error-handled')

        const result = await service.headOrGet(req, res, SPACE_REPOSITORY.FILES)

        expect(result).toBe('error-handled')
      })

      it('should handle errors from sendFile.stream', async () => {
        const req = createBaseRequest()
        const res = createMockResponse()
        const error = new Error('Stream failed')
        const sendFile = {
          checks: vi.fn().mockResolvedValue(undefined),
          stream: vi.fn().mockRejectedValue(error)
        }
        filesManager.sendFileFromSpace.mockReturnValue(sendFile as any)
        vi.spyOn<any, any>(service, 'handleError').mockReturnValue('error-handled')

        const result = await service.headOrGet(req, res, SPACE_REPOSITORY.FILES)

        expect(result).toBe('error-handled')
      })
    })
  })

  describe('lock', () => {
    describe('Lock refresh (without body)', () => {
      it('should return 400 if resource does not exist for lock refresh', async () => {
        vi.mocked(isPathExists).mockResolvedValue(false)
        const req = createBaseRequest({ dav: { ...createBaseRequest().dav, body: undefined } })
        const res = createMockResponse()

        await service.lock(req, res)

        expect(res.statusCode).toBe(HttpStatus.BAD_REQUEST)
        expect(res.body).toBe('Lock refresh must specify an existing resource')
      })

      it('should delegate to lockRefresh when resource exists and no body', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest({ dav: { ...createBaseRequest().dav, body: undefined } })
        const res = createMockResponse()
        const lockRefreshSpy = vi.spyOn<any, any>(service, 'lockRefresh').mockResolvedValue('refresh-ok')

        const result = await service.lock(req, res)

        expect(lockRefreshSpy).toHaveBeenCalledWith(req, res, req.space.dbFile)
        expect(result).toBe('refresh-ok')
      })
    })

    describe('Lock creation on existing resource', () => {
      it('should create lock successfully and return 200', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest()
        const res = createMockResponse()

        filesLockManager.create.mockImplementation(async (_user, _dbFile, _app, _depth, options, _timeout) => {
          return [
            true,
            {
              owner: { fullName: 'LockOwner', email: 'lock-owner@sync-in.com' },
              dbFilePath: _dbFile?.path,
              options: {
                lockRoot: options!.lockRoot,
                lockToken: options!.lockToken,
                lockScope: options!.lockScope,
                lockInfo: options!.lockInfo
              }
            } as Partial<FileLock>
          ] as any
        })

        await service.lock(req, res)

        expect(filesLockManager.create).toHaveBeenCalledTimes(1)
        expect(res.statusCode).toBe(HttpStatus.OK)
        expect(res.contentType).toBe('application/xml; charset=utf-8')
        expect(res.headers['lock-token']).toContain('opaquelocktoken:new-token')
        expect(res.body).toBeDefined()
        expect(typeof res.body).toBe('string')
      })
    })

    describe('Lock creation on non-existent resource', () => {
      it('should return 403 when user lacks ADD permission', async () => {
        vi.mocked(isPathExists).mockResolvedValue(false)
        vi.mocked(haveSpaceEnvPermissions).mockReturnValue(false)
        const req = createBaseRequest()
        const res = createMockResponse()

        await service.lock(req, res)

        expect(res.statusCode).toBe(HttpStatus.FORBIDDEN)
        expect(res.body).toBe('You are not allowed to do this action')
        expect(filesLockManager.create).not.toHaveBeenCalled()
      })

      it('should return 409 when parent directory does not exist', async () => {
        vi.mocked(isPathExists)
          .mockResolvedValueOnce(false) // resource
          .mockResolvedValueOnce(false) // parent
        vi.mocked(haveSpaceEnvPermissions).mockReturnValue(true)
        vi.mocked(dirName).mockReturnValue('/real/path/missing')
        const req = createBaseRequest()
        const res = createMockResponse()

        await service.lock(req, res)

        expect(res.statusCode).toBe(HttpStatus.CONFLICT)
        expect(res.body).toBe('Parent must exists')
        expect(filesLockManager.create).not.toHaveBeenCalled()
      })

      it('should create empty file and lock, return 201', async () => {
        vi.mocked(isPathExists)
          .mockResolvedValueOnce(false) // resource
          .mockResolvedValueOnce(true) // parent exists
        const req = createBaseRequest()
        const res = createMockResponse()

        filesLockManager.create.mockImplementation(async (_user, _dbFile, _app, _depth, options) => {
          return [
            true,
            {
              owner: { fullName: 'LockOwner', email: 'lock-owner@sync-in.com' },
              dbFilePath: _dbFile?.path,
              options: {
                lockRoot: options!.lockRoot,
                lockToken: options!.lockToken,
                lockScope: options!.lockScope,
                lockInfo: options!.lockInfo
              }
            }
          ] as any
        })

        await service.lock(req, res)

        expect(filesManager.mkFile).toHaveBeenCalledWith(req.user, req.space, false, false, false)
        expect(res.statusCode).toBe(HttpStatus.CREATED)
        expect(res.headers['lock-token']).toContain('opaquelocktoken:new-token')
      })
    })

    describe('Lock conflict', () => {
      it('should return 423 when lock conflict occurs', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest()
        const res = createMockResponse()

        filesLockManager.create.mockResolvedValue([
          false,
          {
            owner: { fullName: 'LockOwner', email: 'lock-owner@sync-in.com' },
            dbFilePath: 'file.txt',
            options: { lockRoot: '/webdav/locked/resource' }
          }
        ] as any)

        await service.lock(req, res)

        expect(res.statusCode).toBe(HttpStatus.LOCKED)
        expect(res.contentType).toBe('application/xml; charset=utf-8')
      })
    })
  })

  describe('unlock', () => {
    describe('Success cases', () => {
      it('should unlock resource and return 204', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const lock = {
          owner: { id: '1', login: 'test-user' },
          key: 'lock-key-123'
        } as any
        filesLockManager.removeLockByToken.mockResolvedValue([true, lock])
        const req = createBaseRequest()
        const res = createMockResponse()

        await service.unlock(req, res)

        expect(filesLockManager.removeLockByToken).toHaveBeenCalledWith(req.space.dbFile, req.dav.lock.token, req.user.id)
        expect(res.statusCode).toBe(HttpStatus.NO_CONTENT)
      })
    })

    describe('Error cases', () => {
      it('should return 404 when resource does not exist', async () => {
        vi.mocked(isPathExists).mockResolvedValue(false)
        const req = createBaseRequest()
        const res = createMockResponse()

        await service.unlock(req, res)

        expect(res.statusCode).toBe(HttpStatus.NOT_FOUND)
        expect(res.body).toBe(req.dav.url)
      })

      it('should return 409 when lock token does not exist', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.removeLockByToken.mockResolvedValue([false, null])
        const req = createBaseRequest()
        const res = createMockResponse()

        await service.unlock(req, res)

        expect(filesLockManager.removeLockByToken).toHaveBeenCalledWith(req.space.dbFile, req.dav.lock.token, req.user.id)
        expect(res.statusCode).toBe(HttpStatus.CONFLICT)
      })

      it('should return 409 when the lock handle becomes stale before deletion', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.removeLockByToken.mockResolvedValue([
          false,
          {
            owner: { id: '1', login: 'test-user' },
            key: 'stale-lock-key'
          } as any
        ])
        const req = createBaseRequest()
        const res = createMockResponse()

        await service.unlock(req, res)

        expect(res.statusCode).toBe(HttpStatus.CONFLICT)
      })

      it('should return 403 when lock owner is different user', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.removeLockByToken.mockResolvedValue([
          false,
          {
            owner: { id: '999', login: 'other-user' },
            key: 'lock-key-456'
          } as any
        ])
        const req = createBaseRequest()
        const res = createMockResponse()

        await service.unlock(req, res)

        expect(res.statusCode).toBe(HttpStatus.FORBIDDEN)
        expect(res.body).toBe('Token was created by another user')
      })
    })
  })

  describe('propfind', () => {
    describe('Base cases', () => {
      it('should return 404 when resource does not exist in FILES repository', async () => {
        vi.mocked(isPathExists).mockResolvedValue(false)
        const req = createBaseRequest({ dav: { ...createBaseRequest().dav, propfindMode: 'prop' } })
        const res = createMockResponse()

        const result = await service.propfind(req, res, SPACE_REPOSITORY.FILES)

        expect(result).toBe(res)
        expect(res.statusCode).toBe(HttpStatus.NOT_FOUND)
        expect(res.body).toBe(req.dav.url)
      })

      it('should return multistatus for shares list even when real path does not exist', async () => {
        vi.mocked(isPathExists).mockResolvedValue(false)
        const req = createBaseRequest({
          space: { ...createBaseRequest().space, inSharesList: true },
          dav: {
            ...createBaseRequest().dav,
            url: '/webdav/shares',
            propfindMode: PROPSTAT.PROPNAME
          }
        })
        const res = createMockResponse()

        webDAVSpaces.propfind.mockImplementation(async function* () {
          yield { href: '/webdav/shares', name: 'shares' }
        } as any)

        await service.propfind(req, res, SPACE_REPOSITORY.FILES)

        expect(isPathExists).not.toHaveBeenCalled()
        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
        expect(typeof res.body).toBe('string')
        expect(res.body).toContain('/webdav/shares')
      })

      it('should return multistatus with property names in PROPNAME mode', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest({
          dav: { ...createBaseRequest().dav, propfindMode: 'propname' }
        })
        const res = createMockResponse()

        webDAVSpaces.propfind.mockImplementation(async function* () {
          yield { href: '/webdav/test/file.txt', name: 'file.txt' }
        } as any)

        await service.propfind(req, res, SPACE_REPOSITORY.FILES)

        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
        expect(res.contentType).toContain('application/xml')
        expect(typeof res.body).toBe('string')
        expect(res.body).toContain('/webdav/test/file.txt')
      })

      it('should return multistatus with property values in PROP mode', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            propfindMode: 'prop',
            body: { propfind: { prop: { [STANDARD_PROPS[0]]: '' } } }
          }
        })
        const res = createMockResponse()

        webDAVSpaces.propfind.mockImplementation(async function* () {
          yield {
            href: '/webdav/test/file.txt',
            name: 'file.txt',
            getlastmodified: 'Mon, 01 Jan 2024 00:00:00 GMT'
          }
        } as any)

        await service.propfind(req, res, SPACE_REPOSITORY.FILES)

        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
        expect(res.contentType).toContain('application/xml')
        expect(typeof res.body).toBe('string')
      })
    })

    describe('Lock discovery', () => {
      it('should collect locks with depth 0', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            propfindMode: 'prop',
            depth: DEPTH.RESOURCE,
            body: { propfind: { prop: { [LOCK_DISCOVERY_PROP]: '' } } }
          }
        })
        const res = createMockResponse()

        webDAVSpaces.propfind.mockImplementation(async function* () {
          yield { href: '/webdav/test/file.txt', name: 'file.txt' }
        } as any)

        filesLockManager.browseLocks.mockResolvedValue([
          {
            owner: { fullName: 'LockOwner', email: 'lock-owner@sync-in.com' },
            options: { lockRoot: '/webdav/test/file.txt', lockToken: 'opaquelocktoken:first' }
          },
          {
            owner: { fullName: 'SecondOwner', email: 'second-owner@sync-in.com' },
            options: { lockRoot: '/webdav/test/file.txt', lockToken: 'opaquelocktoken:second' }
          }
        ] as any)

        await service.propfind(req, res, SPACE_REPOSITORY.FILES)

        expect(filesLockManager.browseLocks).toHaveBeenCalledWith(req.space.dbFile)
        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
        expect(res.body).toContain('opaquelocktoken:first')
        expect(res.body).toContain('opaquelocktoken:second')
      })

      it('should collect parent and child locks with depth infinity', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            propfindMode: 'prop',
            depth: 'infinity',
            body: { propfind: { prop: { [LOCK_DISCOVERY_PROP]: '' } } }
          }
        })
        const res = createMockResponse()

        webDAVSpaces.propfind.mockImplementation(async function* () {
          yield { href: '/webdav/test/file.txt', name: 'file.txt' }
        } as any)

        filesLockManager.browseParentChildLocks.mockResolvedValue({
          root: [
            {
              owner: { fullName: 'LockOwner', email: 'lock-owner@sync-in.com' },
              options: { lockRoot: '/webdav/test/file.txt' }
            }
          ],
          children: {}
        } as any)

        await service.propfind(req, res, SPACE_REPOSITORY.FILES)

        expect(filesLockManager.browseParentChildLocks).toHaveBeenCalledWith(req.space.dbFile)
        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
      })

      it('should keep collection and same-named child locks separate', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            url: '/webdav/test/folder',
            propfindMode: 'prop',
            depth: DEPTH.MEMBERS,
            body: { propfind: { prop: { [LOCK_DISCOVERY_PROP]: '' } } }
          },
          space: {
            ...createBaseRequest().space,
            dbFile: { path: 'folder', spaceId: '1', inTrash: false }
          }
        })
        const res = createMockResponse()

        webDAVSpaces.propfind.mockImplementation(async function* () {
          yield { href: '/webdav/test/folder/', name: 'space-alias' }
          yield { href: '/webdav/test/folder/folder', name: 'folder' }
        } as any)
        filesLockManager.browseParentChildLocks.mockResolvedValue({
          root: [
            {
              owner: { fullName: 'LockOwner', email: 'lock-owner@sync-in.com' },
              options: { lockRoot: '/webdav/test/folder', lockToken: 'opaquelocktoken:collection' }
            }
          ],
          children: {
            folder: [
              {
                owner: { fullName: 'ChildLockOwner', email: 'child-lock-owner@sync-in.com' },
                options: { lockRoot: '/webdav/test/folder/folder', lockToken: 'opaquelocktoken:child' }
              }
            ]
          }
        } as any)

        await service.propfind(req, res, SPACE_REPOSITORY.FILES)

        const rootResponse = res.body.match(/<D:response><D:href>\/webdav\/test\/folder\/<\/D:href>[\s\S]*?<\/D:response>/)?.[0]
        const childResponse = res.body.match(/<D:response><D:href>\/webdav\/test\/folder\/folder<\/D:href>[\s\S]*?<\/D:response>/)?.[0]
        expect(rootResponse).toContain('opaquelocktoken:collection')
        expect(rootResponse).not.toContain('opaquelocktoken:child')
        expect(childResponse).toContain('opaquelocktoken:child')
        expect(childResponse).not.toContain('opaquelocktoken:collection')
      })

      it('should not collect locks for PROPNAME mode', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest({
          dav: { ...createBaseRequest().dav, propfindMode: PROPSTAT.PROPNAME }
        })
        const res = createMockResponse()

        webDAVSpaces.propfind.mockImplementation(async function* () {
          yield { href: '/webdav/test', name: 'test' }
        } as any)

        await service.propfind(req, res, SPACE_REPOSITORY.FILES)

        expect(filesLockManager.browseLocks).not.toHaveBeenCalled()
        expect(filesLockManager.browseParentChildLocks).not.toHaveBeenCalled()
      })

      it('should not collect locks for shares list', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest({
          space: { ...createBaseRequest().space, inSharesList: true },
          dav: {
            ...createBaseRequest().dav,
            propfindMode: 'prop',
            body: { propfind: { prop: { [LOCK_DISCOVERY_PROP]: '' } } }
          }
        })
        const res = createMockResponse()

        webDAVSpaces.propfind.mockImplementation(async function* () {
          yield { href: '/webdav/shares', name: 'shares' }
        } as any)

        await service.propfind(req, res, SPACE_REPOSITORY.FILES)

        expect(filesLockManager.browseLocks).not.toHaveBeenCalled()
      })
    })
  })

  describe('put', () => {
    describe('Success cases', () => {
      it('should return 204 when updating existing file', async () => {
        filesManager.saveStream.mockResolvedValue(true) // file existed
        const req = createBaseRequest({ method: 'PUT' })
        const res = createMockResponse()

        const result = await service.put(req, res)

        expect(filesManager.saveStream).toHaveBeenCalledWith(
          req.user,
          req.space,
          req,
          expect.objectContaining({ dav: expect.any(Object), tmpPath: '/space/tmp/server-user-1-upload-id-file.txt' })
        )
        expect(res.statusCode).toBe(HttpStatus.NO_CONTENT)
        expect(res.headers['etag']).toBeDefined()
        expect(result).toBe(res)
      })

      it('should return 201 when creating new file', async () => {
        filesManager.saveStream.mockResolvedValue(false) // file didn't exist
        const req = createBaseRequest({ method: 'PUT' })
        const res = createMockResponse()
        vi.mocked(isPathExists).mockImplementation(async (rPath: string) => rPath === '/real/path/to')

        const result = await service.put(req, res)

        expect(filesManager.saveStream.mock.calls[0][3]).not.toHaveProperty('tmpPath')
        expect(res.statusCode).toBe(HttpStatus.CREATED)
        expect(res.headers['etag']).toBeDefined()
        expect(result).toBe(res)
      })

      it('should extract and pass lock tokens from if-headers', async () => {
        filesManager.saveStream.mockResolvedValue(true)
        const req = createBaseRequest({
          method: 'PUT',
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ token: { value: 'opaquelocktoken:xyz', mustMatch: true } }]
          }
        })
        const res = createMockResponse()
        vi.spyOn(IfHeaderUtils, 'extractAllTokens').mockReturnValue(['opaquelocktoken:xyz'])

        await service.put(req, res)

        expect(filesManager.saveStream).toHaveBeenCalledWith(
          req.user,
          req.space,
          req,
          expect.objectContaining({
            dav: expect.objectContaining({
              lockTokens: ['opaquelocktoken:xyz']
            })
          })
        )
      })

      it('should write content-range updates directly to preserve resumability', async () => {
        filesManager.saveStream.mockResolvedValue(true)
        const req = createBaseRequest({ method: 'PUT', headers: { 'content-range': 'bytes 4-7/8' } })
        const res = createMockResponse()

        await service.put(req, res)

        expect(filesManager.saveStream.mock.calls[0][3]).not.toHaveProperty('tmpPath')
      })
    })

    describe('Error handling', () => {
      it('should handle lock conflict error', async () => {
        const lockError = new LockConflict(
          {
            dbFilePath: 'file.txt',
            options: { lockRoot: '/webdav/locked' }
          } as any,
          'Lock conflict'
        )
        filesManager.saveStream.mockRejectedValue(lockError)
        const req = createBaseRequest({ method: 'PUT' })
        const res = createMockResponse()

        await service.put(req, res)

        expect(res.statusCode).toBe(HttpStatus.LOCKED)
      })

      it('should handle file error', async () => {
        const fileError = new FileError(409, 'File conflict')
        filesManager.saveStream.mockRejectedValue(fileError)
        const req = createBaseRequest({ method: 'PUT' })
        const res = createMockResponse()

        await service.put(req, res)

        expect(res.statusCode).toBe(409)
        expect(res.body).toBe('File conflict')
        expect(removeFiles).toHaveBeenCalledWith('/space/tmp/server-user-1-upload-id-file.txt')
      })

      it('should not clean up direct content-range updates after an error', async () => {
        filesManager.saveStream.mockRejectedValue(new FileError(HttpStatus.BAD_REQUEST, 'Interrupted upload'))
        const req = createBaseRequest({ method: 'PUT', headers: { 'content-range': 'bytes 4-7/8' } })
        const res = createMockResponse()

        await service.put(req, res)

        expect(removeFiles).not.toHaveBeenCalled()
      })

      it('should throw HttpException for unexpected errors', async () => {
        const unexpectedError = new Error('Unexpected error')
        filesManager.saveStream.mockRejectedValue(unexpectedError)
        const req = createBaseRequest({ method: 'PUT' })
        const res = createMockResponse()

        await expect(service.put(req, res)).rejects.toThrow(HttpException)
      })
    })
  })

  describe('delete', () => {
    describe('Success cases', () => {
      it('should delete resource and return 204', async () => {
        filesManager.delete.mockResolvedValue(undefined)
        const req = createBaseRequest({ method: 'DELETE' })
        const res = createMockResponse()

        const result = await service.delete(req, res)

        expect(filesManager.delete).toHaveBeenCalledWith(req.user, req.space, expect.objectContaining({ lockTokens: expect.any(Array) }))
        expect(res.statusCode).toBe(HttpStatus.NO_CONTENT)
        expect(result).toBe(res)
      })

      it('should extract lock tokens from if-headers', async () => {
        filesManager.delete.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'DELETE',
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ token: { value: 'opaquelocktoken:abc', mustMatch: true } }]
          }
        })
        const res = createMockResponse()
        vi.spyOn(IfHeaderUtils, 'extractAllTokens').mockReturnValue(['opaquelocktoken:abc'])

        await service.delete(req, res)

        expect(filesManager.delete).toHaveBeenCalledWith(req.user, req.space, expect.objectContaining({ lockTokens: ['opaquelocktoken:abc'] }))
      })
    })

    describe('Error handling', () => {
      it('should handle lock conflict', async () => {
        const lockError = new LockConflict(
          {
            dbFilePath: 'file.txt',
            options: { lockRoot: '/webdav/locked' }
          } as any,
          'Lock conflict'
        )
        filesManager.delete.mockRejectedValue(lockError)
        const req = createBaseRequest({ method: 'DELETE' })
        const res = createMockResponse()

        await service.delete(req, res)

        expect(res.statusCode).toBe(HttpStatus.LOCKED)
      })

      it('should handle file errors', async () => {
        const fileError = new FileError(404, 'File not found')
        filesManager.delete.mockRejectedValue(fileError)
        const req = createBaseRequest({ method: 'DELETE' })
        const res = createMockResponse()

        await service.delete(req, res)

        expect(res.statusCode).toBe(404)
        expect(res.body).toBe('File not found')
      })

      it('should throw HttpException for unexpected errors', async () => {
        const unexpectedError = new Error('Database error')
        filesManager.delete.mockRejectedValue(unexpectedError)
        const req = createBaseRequest({ method: 'DELETE' })
        const res = createMockResponse()

        await expect(service.delete(req, res)).rejects.toThrow(HttpException)
      })
    })
  })

  describe('proppatch', () => {
    describe('Base cases', () => {
      it('should return 404 when resource does not exist', async () => {
        vi.mocked(isPathExists).mockResolvedValue(false)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            body: { propertyupdate: { set: { prop: [{ lastmodified: '2024-01-01' }] } } }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(res.statusCode).toBe(HttpStatus.NOT_FOUND)
        expect(res.body).toBe(req.dav.url)
      })

      it('should return 400 for unknown action tag', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            body: { propertyupdate: { invalidaction: {} } }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(res.statusCode).toBe(HttpStatus.BAD_REQUEST)
        expect(res.body).toContain('Unknown tag')
      })

      it('should return 400 when missing prop tag', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            body: { propertyupdate: { set: { notprop: {} } } }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(res.statusCode).toBe(HttpStatus.BAD_REQUEST)
        expect(res.body).toContain('Unknown tag')
      })
    })

    describe('SET action', () => {
      it('should successfully modify lastmodified property', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.checkConflicts.mockResolvedValue(undefined)
        filesManager.touch.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            httpVersion: HTTP_VERSION,
            body: { propertyupdate: { set: { prop: [{ lastmodified: '2024-01-01' }] } } }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(filesManager.touch).toHaveBeenCalled()
        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
        expect(res.contentType).toContain('application/xml')
        expect(typeof res.body).toBe('string')
        expect(res.body).toContain('lastmodified')
        expect(res.body).toContain('200')
      })

      it('should return 207 with 403 for unsupported properties', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.checkConflicts.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            httpVersion: HTTP_VERSION,
            body: { propertyupdate: { set: { prop: [{ unsupportedProp: 'value' }] } } }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
        expect(res.body).toContain('unsupportedProp')
        expect(res.body).toContain('403')
      })

      it('should handle Win32 properties correctly', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.checkConflicts.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            httpVersion: HTTP_VERSION,
            body: { propertyupdate: { set: { prop: [{ Win32CreationTime: '2024-01-01' }] } } }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(filesManager.touch).not.toHaveBeenCalled()
        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
        expect(res.body).toContain('Win32CreationTime')
        expect(res.body).toContain('200')
      })

      it('should return 424 failed dependency when touch fails', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.checkConflicts.mockResolvedValue(undefined)
        filesManager.touch.mockRejectedValue(new Error('Touch failed'))
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            httpVersion: HTTP_VERSION,
            body: { propertyupdate: { set: { prop: [{ lastmodified: '2024-01-01' }] } } }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
        expect(res.body).toContain('424')
      })

      it('should mark supported props as 424 when unsupported prop fails', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.checkConflicts.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            httpVersion: HTTP_VERSION,
            body: {
              propertyupdate: {
                set: { prop: [{ unsupportedProp: 'fail' }, { Win32CreationTime: 'ok' }] }
              }
            }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
        expect(res.body).toContain('unsupportedProp')
        expect(res.body).toContain('403')
        expect(res.body).toContain('Win32CreationTime')
        expect(res.body).toContain('424')
      })
    })

    describe('REMOVE action', () => {
      it('should handle REMOVE action on supported property', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.checkConflicts.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            httpVersion: HTTP_VERSION,
            body: {
              propertyupdate: {
                remove: { prop: [{ Win32CreationTime: '' }] }
              }
            }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(filesManager.touch).not.toHaveBeenCalled()
        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
        expect(res.body).toContain('Win32CreationTime')
        expect(res.body).toContain('200')
      })
    })

    describe('Data normalization', () => {
      it('should normalize array of propertyupdate items', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.checkConflicts.mockResolvedValue(undefined)
        filesManager.touch.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            httpVersion: HTTP_VERSION,
            body: {
              propertyupdate: {
                set: [{ prop: { lastmodified: '2024-01-01' } }, { prop: { Win32CreationTime: 'ok' } }]
              }
            }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(filesManager.touch).toHaveBeenCalled()
        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
        expect(res.body).toContain('lastmodified')
      })

      it('should wrap single prop object into array', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.checkConflicts.mockResolvedValue(undefined)
        filesManager.touch.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            httpVersion: HTTP_VERSION,
            body: {
              propertyupdate: {
                set: { prop: { lastmodified: '2024-01-01' } }
              }
            }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(filesManager.touch).toHaveBeenCalled()
        expect(res.statusCode).toBe(HttpStatus.MULTI_STATUS)
      })
    })

    describe('Lock handling', () => {
      it('should check lock conflicts before applying changes', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        filesLockManager.checkConflicts.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            body: { propertyupdate: { set: { prop: [{ Win32CreationTime: 'ok' }] } } }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(filesLockManager.checkConflicts).toHaveBeenCalledWith(
          req.space.dbFile,
          req.dav.depth,
          expect.objectContaining({
            userId: req.user.id,
            lockTokens: expect.any(Array)
          })
        )
      })

      it('should handle lock conflict error', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const lockError = new LockConflict(
          {
            dbFilePath: 'file.txt',
            options: { lockRoot: '/webdav/locked' }
          } as any,
          'Lock conflict'
        )
        filesLockManager.checkConflicts.mockRejectedValue(lockError)
        const req = createBaseRequest({
          method: 'PROPPATCH',
          dav: {
            ...createBaseRequest().dav,
            body: { propertyupdate: { set: { prop: [{ lastmodified: '2024-01-01' }] } } }
          }
        })
        const res = createMockResponse()

        await service.proppatch(req, res)

        expect(res.statusCode).toBe(HttpStatus.LOCKED)
      })
    })
  })

  describe('mkcol', () => {
    describe('Success cases', () => {
      it('should create directory and return 201', async () => {
        filesManager.mkDir.mockResolvedValue(undefined)
        const req = createBaseRequest({ method: 'MKCOL' })
        const res = createMockResponse()

        await service.mkcol(req, res)

        expect(filesManager.mkDir).toHaveBeenCalledWith(
          req.user,
          req.space,
          false,
          expect.objectContaining({
            depth: req.dav.depth,
            lockTokens: expect.any(Array)
          })
        )
        expect(res.statusCode).toBe(HttpStatus.CREATED)
      })
    })

    describe('Error handling', () => {
      it('should handle lock conflict', async () => {
        const lockError = new LockConflict(
          {
            dbFilePath: 'dir',
            options: { lockRoot: '/webdav/locked' }
          } as any,
          'Lock conflict'
        )
        filesManager.mkDir.mockRejectedValue(lockError)
        const req = createBaseRequest({ method: 'MKCOL' })
        const res = createMockResponse()

        await service.mkcol(req, res)

        expect(res.statusCode).toBe(HttpStatus.LOCKED)
      })

      it('should handle file errors', async () => {
        const fileError = new FileError(409, 'Directory already exists')
        filesManager.mkDir.mockRejectedValue(fileError)
        const req = createBaseRequest({ method: 'MKCOL' })
        const res = createMockResponse()

        await service.mkcol(req, res)

        expect(res.statusCode).toBe(409)
        expect(res.body).toBe('Directory already exists')
      })

      it('should throw HttpException for unexpected errors', async () => {
        const unexpectedError = new Error('Filesystem error')
        filesManager.mkDir.mockRejectedValue(unexpectedError)
        const req = createBaseRequest({ method: 'MKCOL' })
        const res = createMockResponse()

        await expect(service.mkcol(req, res)).rejects.toThrow(HttpException)
      })
    })
  })

  describe('copyMove', () => {
    describe('Base cases', () => {
      it('should return 404 when destination space not found', async () => {
        webDAVSpaces.spaceEnv.mockResolvedValue(null)
        const req = createBaseRequest({
          method: 'MOVE',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: '/webdav/unknown', isMove: true, overwrite: false }
          }
        })
        const res = createMockResponse()

        await service.copyMove(req, res)

        expect(res.statusCode).toBe(HttpStatus.NOT_FOUND)
        expect(res.body).toBe('/webdav/unknown')
      })

      it.each(['COPY', 'MOVE'] as const)('should return 403 for a forbidden %s destination before checking its ETag', async (method) => {
        const destination = '/webdav/test/dest.txt'
        webDAVSpaces.spaceEnv.mockRejectedValueOnce(new FileError(HttpStatus.FORBIDDEN, 'Space is disabled'))
        const req = createBaseRequest({
          method,
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination, isMove: method === 'MOVE', overwrite: false },
            ifHeaders: [{ path: destination, etag: { value: 'W/"expected"', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        await service.copyMove(req, res)

        expect(res.statusCode).toBe(HttpStatus.FORBIDDEN)
        expect(res.body).toBe('Space is disabled')
        expect(webDAVSpaces.spaceEnv).toHaveBeenCalledExactlyOnceWith(req.user, destination)
        expect(isPathExists).not.toHaveBeenCalled()
        expect(genEtag).not.toHaveBeenCalled()
        expect(filesManager.copyMove).not.toHaveBeenCalled()
      })
    })

    describe('COPY operation', () => {
      it('should copy file and return 201 when destination does not exist', async () => {
        const dstSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/copy.txt',
          realPath: '/real/path/to/copy.txt',
          dbFile: { path: 'copy.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValue(dstSpace)
        vi.mocked(isPathExists).mockResolvedValue(false)
        vi.spyOn<any, any>(service, 'evaluateIfHeaders').mockResolvedValue(true)
        filesManager.copyMove.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'COPY',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: '/webdav/test/copy.txt', isMove: false, overwrite: false }
          }
        })
        const res = createMockResponse()

        await service.copyMove(req, res)

        expect(filesManager.copyMove).toHaveBeenCalledWith(
          req.user,
          req.space,
          dstSpace,
          false,
          false,
          false,
          expect.objectContaining({
            depth: req.dav.depth,
            lockTokens: expect.any(Array)
          })
        )
        expect(res.statusCode).toBe(HttpStatus.CREATED)
      })

      it('should copy file and return 204 when destination exists', async () => {
        const dstSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/existing.txt',
          realPath: '/real/path/to/existing.txt',
          dbFile: { path: 'existing.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValue(dstSpace)
        vi.mocked(isPathExists).mockResolvedValue(true)
        vi.spyOn<any, any>(service, 'evaluateIfHeaders').mockResolvedValue(true)
        filesManager.copyMove.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'COPY',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: '/webdav/test/existing.txt', isMove: false, overwrite: true }
          }
        })
        const res = createMockResponse()

        await service.copyMove(req, res)

        expect(res.statusCode).toBe(HttpStatus.NO_CONTENT)
      })
    })

    describe('MOVE operation', () => {
      it('should move file and return 201 when destination does not exist', async () => {
        const dstSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/moved.txt',
          realPath: '/real/path/to/moved.txt',
          dbFile: { path: 'moved.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValue(dstSpace)
        vi.mocked(isPathExists).mockResolvedValue(false)
        vi.spyOn<any, any>(service, 'evaluateIfHeaders').mockResolvedValue(true)
        filesManager.copyMove.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'MOVE',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: '/webdav/test/moved.txt', isMove: true, overwrite: false }
          }
        })
        const res = createMockResponse()

        await service.copyMove(req, res)

        expect(filesManager.copyMove).toHaveBeenCalledWith(req.user, req.space, dstSpace, true, false, false, expect.any(Object))
        expect(res.statusCode).toBe(HttpStatus.CREATED)
      })

      it('should move file and return 204 when destination exists', async () => {
        const dstSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/existing.txt',
          realPath: '/real/path/to/existing.txt',
          dbFile: { path: 'existing.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValue(dstSpace)
        vi.mocked(isPathExists).mockResolvedValue(true)
        vi.spyOn<any, any>(service, 'evaluateIfHeaders').mockResolvedValue(true)
        filesManager.copyMove.mockResolvedValue(undefined)
        const req = createBaseRequest({
          method: 'MOVE',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: '/webdav/test/existing.txt', isMove: true, overwrite: true }
          }
        })
        const res = createMockResponse()

        await service.copyMove(req, res)

        expect(res.statusCode).toBe(HttpStatus.NO_CONTENT)
      })
    })

    describe('If-Headers on copy and move', () => {
      it('should allow copying when an untagged ETag matches only the source', async () => {
        const dstSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/dest.txt',
          realPath: '/real/path/to/dest.txt',
          dbFile: { path: 'dest.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValueOnce(dstSpace)
        const sourceEtag = 'W/"source-etag"'
        const req = createBaseRequest({
          method: 'COPY',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: dstSpace.url, isMove: false, overwrite: true },
            ifHeaders: [{ etag: { value: sourceEtag, mustMatch: true } }]
          }
        })
        vi.mocked(genEtag).mockImplementationOnce((_stats, realPath) => (realPath === req.space.realPath ? sourceEtag : 'W/"destination-etag"'))
        const res = createMockResponse()

        await service.copyMove(req, res)

        expect(res.statusCode).toBe(HttpStatus.NO_CONTENT)
        expect(genEtag).toHaveBeenCalledExactlyOnceWith(null, req.space.realPath)
        expect(filesManager.copyMove).toHaveBeenCalledExactlyOnceWith(req.user, req.space, dstSpace, false, true, false, expect.any(Object))
      })

      it('should return 412 when the destination If-Header condition fails', async () => {
        const dstSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/dest.txt',
          realPath: '/real/path/to/dest.txt',
          dbFile: { path: 'dest.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValue(dstSpace)
        vi.mocked(isPathExists).mockResolvedValue(true)
        vi.mocked(PathsUtils.dbFileFromSpace).mockReturnValue(dstSpace.dbFile)
        filesLockManager.getLockByToken.mockResolvedValue(null)
        const req = createBaseRequest({
          method: 'COPY',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: '/webdav/test/dest.txt', isMove: false, overwrite: true },
            ifHeaders: [{ path: '/webdav/test/dest.txt', token: { mustMatch: true, value: 'opaquelocktoken:missing' } }]
          }
        })
        const res = createMockResponse()

        const result = await service.copyMove(req, res)

        expect(result).toBeUndefined()
        expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
      })
    })

    describe('Error handling', () => {
      it('should handle lock conflict error', async () => {
        const dstSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/dest.txt',
          realPath: '/real/path/to/dest.txt',
          dbFile: { path: 'dest.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValue(dstSpace)
        vi.spyOn<any, any>(service, 'evaluateIfHeaders').mockResolvedValue(true)
        const lockError = new LockConflict(
          {
            dbFilePath: 'dest.txt',
            options: { lockRoot: '/webdav/locked' }
          } as any,
          'Lock conflict'
        )
        filesManager.copyMove.mockRejectedValue(lockError)
        const req = createBaseRequest({
          method: 'COPY',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: '/webdav/test/dest.txt', isMove: false, overwrite: true }
          }
        })
        const res = createMockResponse()

        await service.copyMove(req, res)

        expect(res.statusCode).toBe(HttpStatus.LOCKED)
      })

      it('should handle lock conflict without lockRoot (fallback to dbFilePath)', async () => {
        const dstSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/dest.txt',
          realPath: '/real/path/to/dest.txt',
          dbFile: { path: 'dest.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValue(dstSpace)
        vi.spyOn<any, any>(service, 'evaluateIfHeaders').mockResolvedValue(true)
        const lockError = new LockConflict({ dbFilePath: 'dest.txt' } as any, 'Lock conflict')
        filesManager.copyMove.mockRejectedValue(lockError)
        const req = createBaseRequest({
          method: 'COPY',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: '/webdav/test/dest.txt', isMove: false, overwrite: true }
          }
        })
        const res = createMockResponse()

        await service.copyMove(req, res)

        expect(res.statusCode).toBe(HttpStatus.LOCKED)
      })

      it('should handle file errors', async () => {
        const dstSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/dest.txt',
          realPath: '/real/path/to/dest.txt',
          dbFile: { path: 'dest.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValue(dstSpace)
        vi.spyOn<any, any>(service, 'evaluateIfHeaders').mockResolvedValue(true)
        const fileError = new FileError(409, 'File conflict')
        filesManager.copyMove.mockRejectedValue(fileError)
        const req = createBaseRequest({
          method: 'MOVE',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: '/webdav/test/dest.txt', isMove: true, overwrite: false }
          }
        })
        const res = createMockResponse()

        await service.copyMove(req, res)

        expect(res.statusCode).toBe(409)
        expect(res.body).toBe('File conflict')
      })

      it('should throw HttpException for unexpected errors', async () => {
        const dstSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/dest.txt',
          realPath: '/real/path/to/dest.txt',
          dbFile: { path: 'dest.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValue(dstSpace)
        vi.spyOn<any, any>(service, 'evaluateIfHeaders').mockResolvedValue(true)
        const unexpectedError = new Error('Unexpected filesystem error')
        filesManager.copyMove.mockRejectedValue(unexpectedError)
        const req = createBaseRequest({
          method: 'COPY',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: '/webdav/test/dest.txt', isMove: false, overwrite: true }
          }
        })
        const res = createMockResponse()

        await expect(service.copyMove(req, res)).rejects.toThrow(HttpException)
      })

      it('should include destination URL in error log', async () => {
        const dstSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/dest.txt',
          realPath: '/real/path/to/dest.txt',
          dbFile: { path: 'dest.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValue(dstSpace)
        vi.spyOn<any, any>(service, 'evaluateIfHeaders').mockResolvedValue(true)
        const logSpy = vi.spyOn((service as any)['logger'], 'error').mockImplementation(() => undefined as any)
        filesManager.copyMove.mockRejectedValue(new Error('Copy failed'))
        const req = createBaseRequest({
          method: 'COPY',
          dav: {
            ...createBaseRequest().dav,
            copyMove: { destination: '/webdav/test/dest.txt', isMove: false, overwrite: true }
          }
        })
        const res = createMockResponse()

        try {
          await service.copyMove(req, res)
        } catch {
          // Expected to throw
        }

        expect(logSpy.mock.calls.some(([payload]) => (payload as { destinationUrl?: string })?.destinationUrl === '/webdav/test/dest.txt')).toBe(true)
      })
    })
  })

  describe('evaluateIfHeaders', () => {
    describe('Base cases', () => {
      it('should return true when no if-headers present', async () => {
        const req = createBaseRequest({ dav: { ...createBaseRequest().dav, ifHeaders: undefined } })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(true)
        expect(res.statusCode).toBeUndefined()
      })

      it('should return true when at least one condition matches', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ etag: { value: 'W/"wrong-etag"', mustMatch: true } }, { etag: { value: 'W/"etag-123"', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(true)
        expect(res.statusCode).toBeUndefined()
      })

      it.each([
        { reason: 'missing', error: null },
        { reason: 'forbidden', error: new FileError(HttpStatus.FORBIDDEN, 'Space is disabled') }
      ])('should return 412 for a $reason tagged resource', async ({ error }) => {
        if (error) {
          webDAVSpaces.spaceEnv.mockRejectedValueOnce(error)
        } else {
          webDAVSpaces.spaceEnv.mockResolvedValueOnce(null)
        }
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ path: '/webdav/other/file.txt', etag: { value: 'W/"etag-123"', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(false)
        expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
        expect(genEtag).not.toHaveBeenCalled()
      })

      it('should accept a matching condition after a forbidden tagged resource', async () => {
        webDAVSpaces.spaceEnv.mockRejectedValueOnce(new FileError(HttpStatus.FORBIDDEN, 'Space is disabled'))
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [
              { path: '/webdav/other/file.txt', etag: { value: 'W/"other-etag"', mustMatch: true } },
              { etag: { value: 'W/"etag-123"', mustMatch: true } }
            ]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(true)
        expect(res.statusCode).toBeUndefined()
        expect(genEtag).toHaveBeenCalledExactlyOnceWith(null, req.space.realPath)
      })
    })

    describe('DAV:no-lock condition', () => {
      it.each([
        ['an unlocked', null],
        ['a locked', { key: 'lock1' }]
      ])('should return false with 412 for (<DAV:no-lock>) on %s resource', async (_, lock) => {
        filesLockManager.getLocksByPath.mockResolvedValue(lock ? [lock as any] : [])
        filesLockManager.getLockByToken.mockResolvedValue(lock as any)
        const req = createBaseRequest({
          dav: { ...createBaseRequest().dav, ifHeaders: IfHeaderUtils.parseIfHeader('(<DAV:no-lock>)') }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(false)
        expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
      })

      it.each([
        ['an unlocked', null],
        ['a locked', { key: 'lock1' }]
      ])('should return true for (Not <DAV:no-lock>) on %s resource', async (_, lock) => {
        filesLockManager.getLocksByPath.mockResolvedValue(lock ? [lock as any] : [])
        filesLockManager.getLockByToken.mockResolvedValue(lock as any)
        const req = createBaseRequest({
          dav: { ...createBaseRequest().dav, ifHeaders: IfHeaderUtils.parseIfHeader('(Not <DAV:no-lock>)') }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(true)
      })

      it('should accept a tagged list containing only Not DAV:no-lock without resolving the resource', async () => {
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ path: '/webdav/test/tagged.txt', noLock: { mustMatch: false } }]
          }
        })
        const res = createMockResponse()

        await expect((service as any).evaluateIfHeaders(req, res)).resolves.toBe(true)

        expect(webDAVSpaces.spaceEnv).not.toHaveBeenCalled()
      })

      it('should still evaluate an ETag next to Not DAV:no-lock in a tagged list', async () => {
        const taggedPath = '/webdav/test/tagged.txt'
        const taggedSpace = { ...createBaseRequest().space, realPath: '/real/path/to/tagged.txt' }
        webDAVSpaces.spaceEnv.mockResolvedValueOnce(taggedSpace)
        vi.mocked(genEtag).mockReturnValueOnce('W/"actual"')
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ path: taggedPath, noLock: { mustMatch: false }, etag: { value: 'W/"expected"', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        await expect((service as any).evaluateIfHeaders(req, res)).resolves.toBe(false)

        expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
        expect(webDAVSpaces.spaceEnv).toHaveBeenCalledExactlyOnceWith(req.user, taggedPath)
        expect(genEtag).toHaveBeenCalledExactlyOnceWith(null, taggedSpace.realPath)
      })

      it('should let a list with a missing lock token fall back to (Not <DAV:no-lock>)', async () => {
        filesLockManager.getLockByToken.mockResolvedValue(null)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: IfHeaderUtils.parseIfHeader('(<opaquelocktoken:missing>) (Not <DAV:no-lock>)')
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(true)
      })

      it.each(['(<opaquelocktoken:abc> Not <DAV:no-lock>)', '(Not <DAV:no-lock> <opaquelocktoken:abc>)'])(
        'should check the lock token next to Not <DAV:no-lock> in the same list: %s',
        async (header) => {
          filesLockManager.getLockByToken.mockResolvedValue({ key: 'lock1' } as any)
          const req = createBaseRequest({ dav: { ...createBaseRequest().dav, ifHeaders: IfHeaderUtils.parseIfHeader(header) } })
          const res = createMockResponse()

          const result = await (service as any).evaluateIfHeaders(req, res)

          expect(result).toBe(true)
          expect(filesLockManager.getLockByToken).toHaveBeenCalledWith('opaquelocktoken:abc', expect.anything())
        }
      )

      it.each(['(<DAV:no-lock> Not <DAV:no-lock>)', '(Not <DAV:no-lock> <DAV:no-lock>)'])(
        'should return false with 412 when <DAV:no-lock> and Not <DAV:no-lock> are in one list: %s',
        async (header) => {
          const req = createBaseRequest({ dav: { ...createBaseRequest().dav, ifHeaders: IfHeaderUtils.parseIfHeader(header) } })
          const res = createMockResponse()

          const result = await (service as any).evaluateIfHeaders(req, res)

          expect(result).toBe(false)
          expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
        }
      )
    })

    describe('token condition', () => {
      it('should trust the exact-resource token lookup even when lockroot has an equivalent URL form', async () => {
        filesLockManager.getLockByToken.mockResolvedValue({
          options: { lockRoot: '/webdav/test/file.txt/' }
        } as any)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ token: { value: 'opaquelocktoken:abc', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(true)
      })

      it('should return false with 412 when a parent collection token is absent from the exact resource', async () => {
        filesLockManager.getLockByToken.mockResolvedValue(null)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            url: '/webdav/test/subfolder/file.txt',
            ifHeaders: [{ token: { value: 'opaquelocktoken:abc', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(false)
        expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
      })

      it('should satisfy a negated token condition when the exact resource has no matching token', async () => {
        filesLockManager.getLockByToken.mockResolvedValue(null)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ token: { value: 'opaquelocktoken:missing', mustMatch: false } }]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(true)
      })

      it('should return false with 412 when token not found', async () => {
        filesLockManager.getLockByToken.mockResolvedValue(null)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ token: { value: 'opaquelocktoken:missing', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(false)
        expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
      })

      it('should evaluate token condition with explicit path in if-header', async () => {
        const explicitSpace = {
          ...createBaseRequest().space,
          url: '/webdav/explicit/path.txt',
          realPath: '/real/path/to/explicit.txt',
          dbFile: { path: 'explicit/path.txt', spaceId: '1', inTrash: false }
        }
        webDAVSpaces.spaceEnv.mockResolvedValue(explicitSpace)
        filesLockManager.getLockByToken.mockResolvedValue({
          options: { lockRoot: '/webdav/explicit/path.txt' }
        } as any)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [
              {
                path: '/webdav/explicit/path.txt',
                token: { value: 'opaquelocktoken:xyz', mustMatch: true }
              }
            ]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(webDAVSpaces.spaceEnv).toHaveBeenCalledWith(req.user, '/webdav/explicit/path.txt')
        expect(result).toBe(true)
      })
    })

    describe('etag condition', () => {
      it('should return true when etag matches', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        vi.mocked(genEtag).mockReturnValue('W/"etag-123"')
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ etag: { value: 'W/"etag-123"', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(true)
      })

      it('should return true when etag does not match and mustMatch=false', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        vi.mocked(genEtag).mockReturnValue('W/"etag-123"')
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ etag: { value: 'W/"different"', mustMatch: false } }]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(true)
      })

      it('should return false with 412 when etag mismatches', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        vi.mocked(genEtag).mockReturnValue('W/"etag-123"')
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ etag: { value: 'W/"wrong-etag"', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(false)
        expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
      })

      it('should return false with 412 when resource does not exist (null etag)', async () => {
        vi.mocked(isPathExists).mockResolvedValue(false)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ etag: { value: 'W/"etag-123"', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(false)
        expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
      })

      it('should cache etag for multiple conditions on same path', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        vi.mocked(genEtag).mockReturnValue('W/"etag-123"')
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [{ etag: { value: 'W/"wrong1"', mustMatch: true } }, { etag: { value: 'W/"etag-123"', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(true)
        expect(genEtag).toHaveBeenCalledTimes(1) // Cached
      })

      describe('in a tagged list', () => {
        const taggedSpace = {
          ...createBaseRequest().space,
          url: '/webdav/test/other.txt',
          realPath: '/real/path/to/other.txt',
          dbFile: { path: 'other.txt', spaceId: '1', inTrash: false }
        }

        beforeEach(() => {
          webDAVSpaces.spaceEnv.mockResolvedValue(taggedSpace)
          vi.mocked(isPathExists).mockResolvedValue(true)
          vi.mocked(genEtag).mockImplementation((_file, rPath) => (rPath === taggedSpace.realPath ? 'W/"etag-other"' : 'W/"etag-123"'))
        })

        it.each([
          ['the tagged resource etag', 'W/"etag-other"', true],
          ['the request resource etag', 'W/"etag-123"', false]
        ])('should compare the etag with the tagged resource (%s)', async (_label, etag, expected) => {
          const req = createBaseRequest({
            dav: { ...createBaseRequest().dav, ifHeaders: [{ path: taggedSpace.url, etag: { value: etag, mustMatch: true } }] }
          })
          const res = createMockResponse()

          const result = await (service as any).evaluateIfHeaders(req, res)

          expect(result).toBe(expected)
          expect(genEtag).toHaveBeenCalledWith(null, taggedSpace.realPath)
        })

        it('should not reuse the etag of a previous tagged resource', async () => {
          const requestSpace = createBaseRequest().space
          webDAVSpaces.spaceEnv.mockImplementation(async (_user, path) => (path === taggedSpace.url ? taggedSpace : requestSpace))
          const req = createBaseRequest({
            dav: {
              ...createBaseRequest().dav,
              ifHeaders: [
                { path: requestSpace.url, etag: { value: 'W/"etag-other"', mustMatch: true } },
                { path: taggedSpace.url, etag: { value: 'W/"etag-other"', mustMatch: true } }
              ]
            }
          })
          const res = createMockResponse()

          const result = await (service as any).evaluateIfHeaders(req, res)

          expect(result).toBe(true)
          expect(genEtag).toHaveBeenCalledTimes(2)
        })
      })
    })

    describe('Multiple conditions', () => {
      it('should evaluate multiple conditions and return true if any matches', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        vi.mocked(PathsUtils.dbFileFromSpace).mockReturnValue({ path: 'file.txt', spaceId: '1', inTrash: false })
        filesLockManager.getLockByToken.mockResolvedValue(null)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [
              { token: { mustMatch: true, value: 'opaquelocktoken:missing' } }, // Will fail (no such lock)
              { token: { mustMatch: false, value: 'opaquelocktoken:missing' } } // Will succeed (no such lock)
            ]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(true)
      })

      it('should return false with 412 when all conditions fail', async () => {
        vi.mocked(isPathExists).mockResolvedValue(true)
        vi.mocked(genEtag).mockReturnValue('W/"etag-123"')
        filesLockManager.getLockByToken.mockResolvedValue(null)
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            ifHeaders: [
              { etag: { value: 'W/"wrong1"', mustMatch: true } },
              { etag: { value: 'W/"wrong2"', mustMatch: true } },
              { token: { value: 'opaquelocktoken:missing', mustMatch: true } }
            ]
          }
        })
        const res = createMockResponse()

        const result = await (service as any).evaluateIfHeaders(req, res)

        expect(result).toBe(false)
        expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
        expect(res.body).toBe('If header condition failed')
      })
    })
  })

  describe('lockRefresh (private method)', () => {
    describe('Parameter validation', () => {
      it('should return 400 when no if-headers present', async () => {
        const req = createBaseRequest({
          dav: { ...createBaseRequest().dav, body: undefined, ifHeaders: [] }
        })
        const res = createMockResponse()

        await (service as any).lockRefresh(req, res, req.space.dbFile)

        expect(res.statusCode).toBe(HttpStatus.BAD_REQUEST)
        expect(res.body).toContain('Expected a lock token')
      })

      it('should return 400 when more than one if-header present', async () => {
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            body: undefined,
            ifHeaders: [{ token: { value: 'token1', mustMatch: true } }, { token: { value: 'token2', mustMatch: true } }]
          }
        })
        const res = createMockResponse()

        await (service as any).lockRefresh(req, res, req.space.dbFile)

        expect(res.statusCode).toBe(HttpStatus.BAD_REQUEST)
        expect(res.body).toContain('Expected a lock token')
      })

      it('should return 400 when token extraction fails', async () => {
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            body: undefined,
            ifHeaders: [{ notAToken: true }]
          }
        })
        const res = createMockResponse()
        vi.spyOn(IfHeaderUtils, 'extractOneToken').mockImplementation(() => {
          throw new Error('No token found')
        })

        await (service as any).lockRefresh(req, res, req.space.dbFile)

        expect(res.statusCode).toBe(HttpStatus.BAD_REQUEST)
        expect(res.body).toContain('Unable to extract token')
      })
    })

    describe('Token validation', () => {
      it('should return 412 when token not found or does not match path', async () => {
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            body: undefined,
            ifHeaders: [{ token: { value: 'opaquelocktoken:missing', mustMatch: true } }]
          }
        })
        const res = createMockResponse()
        vi.spyOn(IfHeaderUtils, 'extractOneToken').mockReturnValue('opaquelocktoken:missing')
        filesLockManager.refreshLockByToken.mockResolvedValue([false, null])

        await (service as any).lockRefresh(req, res, req.space.dbFile)

        expect(filesLockManager.refreshLockByToken).toHaveBeenCalledWith(
          req.space.dbFile,
          'opaquelocktoken:missing',
          req.dav.lock.timeout,
          req.user.id
        )
        expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
      })

      it('should return 403 when lock owner is different user', async () => {
        const req = createBaseRequest({
          user: { id: '1', login: 'user1' },
          dav: {
            ...createBaseRequest().dav,
            body: undefined,
            ifHeaders: [{ token: { value: 'opaquelocktoken:abc', mustMatch: true } }]
          }
        })
        const res = createMockResponse()
        vi.spyOn(IfHeaderUtils, 'extractOneToken').mockReturnValue('opaquelocktoken:abc')
        filesLockManager.refreshLockByToken.mockResolvedValue([
          false,
          {
            owner: { id: '999', login: 'other-user' }
          } as any
        ])

        await (service as any).lockRefresh(req, res, req.space.dbFile)

        expect(res.statusCode).toBe(HttpStatus.FORBIDDEN)
        expect(res.body).toBe('Lock token does not match owner')
      })
    })

    describe('Successful refresh', () => {
      it('should refresh lock and return 200 with XML body', async () => {
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            body: undefined,
            lock: { ...createBaseRequest().dav.lock, timeout: 180 },
            ifHeaders: [{ token: { value: 'opaquelocktoken:abc', mustMatch: true } }]
          }
        })
        const res = createMockResponse()
        const mockLock = {
          owner: { id: '1', login: 'test-user' },
          options: { lockRoot: '/webdav/test/file.txt', lockToken: 'opaquelocktoken:abc' }
        }
        vi.spyOn(IfHeaderUtils, 'extractOneToken').mockReturnValue('opaquelocktoken:abc')
        filesLockManager.refreshLockByToken.mockResolvedValue([true, mockLock as any])

        await (service as any).lockRefresh(req, res, req.space.dbFile)

        expect(filesLockManager.refreshLockByToken).toHaveBeenCalledWith(req.space.dbFile, 'opaquelocktoken:abc', 180, req.user.id)
        expect(res.statusCode).toBe(HttpStatus.OK)
        expect(res.contentType).toContain('application/xml')
        expect(typeof res.body).toBe('string')
      })

      it('should use default timeout when not specified', async () => {
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            body: undefined,
            lock: { ...createBaseRequest().dav.lock, timeout: undefined },
            ifHeaders: [{ token: { value: 'opaquelocktoken:abc', mustMatch: true } }]
          }
        })
        const res = createMockResponse()
        const mockLock = {
          owner: { id: '1', login: 'test-user' },
          options: { lockRoot: '/webdav/test/file.txt' }
        }
        vi.spyOn(IfHeaderUtils, 'extractOneToken').mockReturnValue('opaquelocktoken:abc')
        filesLockManager.refreshLockByToken.mockResolvedValue([true, mockLock as any])

        await (service as any).lockRefresh(req, res, req.space.dbFile)

        expect(filesLockManager.refreshLockByToken).toHaveBeenCalledWith(req.space.dbFile, 'opaquelocktoken:abc', undefined, req.user.id)
      })

      it('should return 412 when the lock handle becomes stale before refresh', async () => {
        const req = createBaseRequest({
          dav: {
            ...createBaseRequest().dav,
            body: undefined,
            ifHeaders: [{ token: { value: 'opaquelocktoken:abc', mustMatch: true } }]
          }
        })
        const res = createMockResponse()
        vi.spyOn(IfHeaderUtils, 'extractOneToken').mockReturnValue('opaquelocktoken:abc')
        filesLockManager.refreshLockByToken.mockResolvedValue([false, { owner: { id: '1', login: 'test-user' } } as any])

        await (service as any).lockRefresh(req, res, req.space.dbFile)

        expect(res.statusCode).toBe(HttpStatus.PRECONDITION_FAILED)
      })
    })
  })

  describe('handleError (private method)', () => {
    describe('LockConflict errors', () => {
      it('should handle LockConflict with lockRoot', async () => {
        const lockError = new LockConflict(
          {
            dbFilePath: 'file.txt',
            options: { lockRoot: '/webdav/locked/resource' }
          } as any,
          'Lock conflict'
        )
        const req = createBaseRequest({ method: 'PUT' })
        const res = createMockResponse()

        const result = (service as any).handleError(req, res, lockError)

        expect(result).toBe(res)
        expect(res.statusCode).toBe(HttpStatus.LOCKED)
        expect(res.contentType).toContain('application/xml')
      })

      it('should handle LockConflict without lockRoot (fallback to dbFilePath)', async () => {
        const lockError = new LockConflict({ dbFilePath: 'file.txt' } as any, 'Lock conflict')
        const req = createBaseRequest({ method: 'DELETE' })
        const res = createMockResponse()

        const result = (service as any).handleError(req, res, lockError)

        expect(result).toBe(res)
        expect(res.statusCode).toBe(HttpStatus.LOCKED)
      })
    })

    describe('FileError errors', () => {
      it('should handle FileError and return correct status code', async () => {
        const fileError = new FileError(409, 'Conflict: file already exists')
        const req = createBaseRequest({ method: 'MKCOL' })
        const res = createMockResponse()

        const result = (service as any).handleError(req, res, fileError)

        expect(result).toBe(res)
        expect(res.statusCode).toBe(409)
        expect(res.body).toBe('Conflict: file already exists')
      })

      it('should strip additional error information after comma', async () => {
        const fileError = new FileError(404, 'File not found, /real/path/details')
        const req = createBaseRequest({ method: 'GET' })
        const res = createMockResponse()

        const result = (service as any).handleError(req, res, fileError)

        expect(result).toBe(res)
        expect(res.statusCode).toBe(404)
        expect(res.body).toBe('File not found')
      })
    })

    describe('Unexpected errors', () => {
      it('should throw HttpException for unexpected errors', () => {
        const unexpectedError = new Error('Database connection failed')
        const req = createBaseRequest({ method: 'PUT' })
        const res = createMockResponse()

        expect(() => {
          ;(service as any).handleError(req, res, unexpectedError)
        }).toThrow(HttpException)
      })

      it('should log error with method and URL', () => {
        const logSpy = vi.spyOn((service as any)['logger'], 'error').mockImplementation(() => undefined)
        const req = createBaseRequest({ method: 'PUT', dav: { ...createBaseRequest().dav, url: '/webdav/test.txt' } })
        const res = createMockResponse()
        const error = new Error('Test error')

        try {
          ;(service as any).handleError(req, res, error)
        } catch {
          // Expected to throw
        }

        expect(logSpy.mock.calls.some(([payload]) => (payload as { msg?: string })?.msg?.includes('PUT'))).toBe(true)
        expect(logSpy.mock.calls.some(([payload]) => (payload as { spaceUrl?: string })?.spaceUrl === '/webdav/test.txt')).toBe(true)
      })

      it('should include destination URL in log when provided', () => {
        const logSpy = vi.spyOn((service as any)['logger'], 'error').mockImplementation(() => undefined)
        const req = createBaseRequest({ method: 'COPY' })
        const res = createMockResponse()
        const error = new Error('Copy error')

        try {
          ;(service as any).handleError(req, res, error, '/webdav/destination.txt')
        } catch {
          // Expected to throw
        }

        expect(logSpy.mock.calls.some(([payload]) => (payload as { destinationUrl?: string })?.destinationUrl === '/webdav/destination.txt')).toBe(
          true
        )
      })
    })
  })
})
