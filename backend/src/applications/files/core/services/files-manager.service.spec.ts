import { HttpService } from '@nestjs/axios'
import { HttpStatus } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { lookup } from 'node:dns/promises'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import * as imageUtils from '../../../../common/image.js'
import { configuration } from '../../../../configuration/config.environment.js'
import type { DBTransaction } from '../../../../infrastructure/database/interfaces/database.interface.js'
import { NotificationsManager } from '../../../notifications/services/notifications-manager.service.js'
import type { SharePermissionTransaction } from '../../../shares/interfaces/share-permissions.interface.js'
import { SharesManager } from '../../../shares/services/shares-manager.service.js'
import { SharesQueries } from '../../../shares/services/shares-queries.service.js'
import { SpacesManager } from '../../../spaces/services/spaces-manager.service.js'
import { SpacesQueries } from '../../../spaces/services/spaces-queries.service.js'
import { SPACE_OPERATION, SPACE_REPOSITORY, SPACE_SHARES } from '../../../spaces/constants/spaces.js'
import { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { SpaceModel } from '../../../spaces/models/space.model.js'
import * as spacesPathUtils from '../../../spaces/utils/paths.js'
import * as spacesPermsUtils from '../../../spaces/utils/permissions.js'
import { DEPTH } from '../../../webdav/constants/webdav.js'
import { ACTION } from '../../../../common/constants.js'
import { SERVER_NAME } from '../../../../common/shared.js'
import { downloadFileSchema } from '../../operations/dto/file-operations.dto.js'
import { FileEvent, FileTaskEvent } from '../events/file-events.js'
import { DestinationChangedError, FileError, SourceCleanupError } from '../models/file-error.js'
import { LockConflict } from '../../locks/models/file-lock-error.js'
import { SendFile } from '../utils/send-file.js'
import * as unzipUtils from '../utils/unzip-file.js'
import * as untarUtils from '../utils/untar-file.js'
import * as filesUtils from '../utils/files.js'
import * as tarUtils from '../utils/tar-file.js'
import * as zipUtils from '../utils/zip-file.js'
import { FilesLockManager } from '../../locks/services/files-lock-manager.service.js'
import { FilesManager } from './files-manager.service.js'
import { FilesQueries } from './files-queries.service.js'
import { FilesTasksTransfer } from '../../tasks/services/files-tasks-transfer.service.js'
import { FilesVersions } from '../../versions/services/files-versions.service.js'
import type { FileVersionWrite } from '../../versions/interfaces/file-version.interface.js'
import { Mock } from 'vitest'
import { FILE_ERROR } from '../constants/errors.js'
import { TEMPORARY_PATH } from '../constants/files.js'
import { FILE_OPERATION } from '../constants/operations.js'

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn()
}))

describe(FilesManager.name, () => {
  let service: FilesManager
  let filesVersions: FilesVersions
  let filesTasksTransfer: { copy: Mock; move: Mock; delete: Mock; createByteProgressHandler: Mock; createExtractionProgressHandler: Mock }
  let http: { axiosRef: Mock }
  const lookupMock = lookup as Mock
  let filesQueries: { moveFiles: Mock; deleteFiles: Mock; selectFileLocations: Mock }
  let sharesQueries: { permissionAliasesForFile: Mock; clearCachePermissionEntries: Mock }
  let sharesManager: { inPermissionTransaction: Mock; removeSharesFromFile: Mock }
  let spacesQueries: { clearCachePermissionEntries: Mock }
  let spacesManager: { spaceEnv: Mock; resolveAccessibleSpace: Mock; hasRootAlias: Mock }
  let notificationsManager: { create: Mock }
  let filesLockManager: {
    create: Mock
    checkConflicts: Mock
    removeLock: Mock
    createOrRefresh: Mock
    getLocksByPath: Mock
    isSameLockResource: Mock
    prepareCleanup: Mock
    convertLockToFileLockProps: Mock
  }

  const user = { id: '7', login: 'john', tmpPath: '/data/users/john/tmp', preferences: { showHiddenFiles: false } } as any
  const targetTmpRoot = '/data/users/john/tmp'
  const targetTrashDbScope = { ownerId: '7', spaceId: null, spaceExternalRootId: null, shareExternalId: null, inTrash: true }
  const tx = {} as DBTransaction
  const temporaryPath = (operation: FILE_OPERATION, executionId: string, name: string, parentPath = targetTmpRoot, userId = user.id): string =>
    path.join(parentPath, `${filesUtils.temporaryFilePrefix(userId, operation, executionId)}${path.basename(name)}`)

  const makeSpace = (overrides: Record<string, any> = {}) =>
    ({
      id: 1,
      alias: 'personal',
      enabled: true,
      repository: 'files',
      url: 'files/personal/file.txt',
      realPath: '/data/users/john/files/file.txt',
      realBasePath: '/data/users/john/files',
      dbFile: { ownerId: '7', path: 'file.txt', inTrash: false },
      inPersonalSpace: true,
      inTrashRepository: false,
      quotaIsExceeded: false,
      storageQuota: null,
      willExceedQuota: vi.fn().mockReturnValue(false),
      task: undefined,
      ...overrides
    }) as any

  const setPathExists = (values: Record<string, boolean>, fallback = false) => {
    vi.mocked(filesUtils.isPathExists).mockImplementation(async (p: string) => (p in values ? values[p] : fallback))
  }

  const prepareFileTransfer = (srcPath: string, dstPath: string, dstExists = false) => {
    setPathExists({ [srcPath]: true, [path.dirname(dstPath)]: true, [dstPath]: dstExists }, false)
    vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false)
  }

  const makeLockCleanup = () => ({ remove: vi.fn().mockResolvedValue(undefined) })

  const makeTrashSpace = (overrides: Record<string, any> = {}) =>
    makeSpace({
      repository: 'trash',
      url: 'trash/personal/file.txt',
      realPath: '/data/users/john/trash/file.txt',
      realBasePath: '/data/users/john/trash',
      dbFile: { ownerId: '7', path: 'file.txt', inTrash: true },
      inTrashRepository: true,
      ...overrides
    })

  const expectNoWriteOperations = () => {
    expect(filesUtils.writeUploadFromStream).not.toHaveBeenCalled()
    expect(filesUtils.makeDir).not.toHaveBeenCalled()
    expect(filesUtils.createEmptyFile).not.toHaveBeenCalled()
    expect(filesUtils.copyFileContentToExisting).not.toHaveBeenCalled()
    expect(fs.copyFile).not.toHaveBeenCalled()
    expect(filesUtils.copyFiles).not.toHaveBeenCalled()
    expect(filesUtils.truncateExistingFile).not.toHaveBeenCalled()
    expect(filesUtils.moveFiles).not.toHaveBeenCalled()
    expect(filesUtils.removeFiles).not.toHaveBeenCalled()
    expect(filesTasksTransfer.copy).not.toHaveBeenCalled()
    expect(filesTasksTransfer.move).not.toHaveBeenCalled()
    expect(filesTasksTransfer.delete).not.toHaveBeenCalled()
    expect(filesLockManager.create).not.toHaveBeenCalled()
    expect(filesLockManager.createOrRefresh).not.toHaveBeenCalled()
    expect(filesLockManager.checkConflicts).not.toHaveBeenCalled()
  }

  beforeEach(async () => {
    http = { axiosRef: vi.fn() }
    lookupMock.mockResolvedValue([{ address: '8.8.8.8', family: 4 }])
    filesQueries = {
      moveFiles: vi.fn().mockResolvedValue(undefined),
      deleteFiles: vi.fn().mockResolvedValue(undefined),
      selectFileLocations: vi.fn().mockResolvedValue([])
    }
    sharesQueries = {
      permissionAliasesForFile: vi.fn().mockResolvedValue({ shareAliases: [], spaceAliases: [] }),
      clearCachePermissionEntries: vi.fn().mockResolvedValue(undefined)
    }
    sharesManager = {
      inPermissionTransaction: vi.fn(async (work: (transaction: SharePermissionTransaction) => Promise<void>) => {
        const transaction: SharePermissionTransaction = { tx, shareCache: { aliases: new Set(), identities: false }, afterCommit: [] }
        await work(transaction)
        await Promise.all(transaction.afterCommit.map((effect) => effect()))
      }),
      removeSharesFromFile: vi.fn().mockResolvedValue([])
    }
    spacesQueries = { clearCachePermissionEntries: vi.fn().mockResolvedValue(undefined) }
    spacesManager = {
      spaceEnv: vi.fn().mockResolvedValue(makeSpace()),
      resolveAccessibleSpace: vi.fn(),
      hasRootAlias: vi.fn().mockResolvedValue(false)
    }
    notificationsManager = {
      create: vi.fn().mockResolvedValue(undefined)
    }
    filesTasksTransfer = {
      copy: vi.fn().mockImplementation(async (_user: any, srcSpace: any, _dstSpace: any, options: any) => {
        srcSpace.task.props = { ...srcSpace.task.props, progress: 40, size: 40, totalSize: 100 }
        if (options.destinationMode === 'replace') await options.deleteDestination()
      }),
      move: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      createByteProgressHandler: vi.fn((space) =>
        vi.fn((bytes: number) => {
          space.task.props.size = (space.task.props.size || 0) + bytes
        })
      ),
      createExtractionProgressHandler: vi.fn().mockReturnValue(vi.fn())
    }
    filesLockManager = {
      create: vi.fn().mockResolvedValue([true, { key: 'lock-1' }]),
      checkConflicts: vi.fn().mockResolvedValue(undefined),
      removeLock: vi.fn().mockResolvedValue(true),
      createOrRefresh: vi.fn().mockResolvedValue([false, { key: 'lock-2' }]),
      getLocksByPath: vi.fn().mockResolvedValue([]),
      isSameLockResource: vi.fn().mockReturnValue(false),
      prepareCleanup: vi.fn().mockImplementation(async () => makeLockCleanup()),
      convertLockToFileLockProps: vi.fn().mockReturnValue({ owner: { id: '7', login: 'john' }, app: 'Sync-in', isExclusive: true })
    }

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: FilesQueries, useValue: filesQueries },
        { provide: SharesManager, useValue: sharesManager },
        { provide: SharesQueries, useValue: sharesQueries },
        { provide: SpacesQueries, useValue: spacesQueries },
        { provide: SpacesManager, useValue: spacesManager },
        { provide: NotificationsManager, useValue: notificationsManager },
        { provide: HttpService, useValue: http },
        { provide: FilesLockManager, useValue: filesLockManager },
        { provide: FilesTasksTransfer, useValue: filesTasksTransfer },
        {
          provide: FilesVersions,
          useValue: {
            prepareWrite: vi.fn(),
            recordWrite: vi.fn(),
            recordFailedWrite: vi.fn(),
            moveWithHistory: vi.fn(async (_user, _source, _destination, move: () => Promise<unknown>) => move()),
            removeWithHistory: vi.fn(async (_target, remove: () => Promise<void>) => remove()),
            createWithHistory: vi.fn(async (_user, _space, create: () => Promise<void>) => {
              await create()
            }),
            createDirectoryWithHistory: vi.fn<FilesVersions['createDirectoryWithHistory']>(async (_user, space, directoryPath = space.realPath) => {
              await filesUtils.makeDir(directoryPath, true)
            }),
            writeInPlace: vi.fn(async (_user, _space, write: () => Promise<void>) => {
              await write()
            })
          }
        },
        FilesManager
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<FilesManager>(FilesManager)
    filesVersions = module.get(FilesVersions)

    vi.spyOn(filesUtils, 'isPathExists').mockResolvedValue(true)
    vi.spyOn(filesUtils, 'isPathIsDir').mockResolvedValue(false)
    vi.spyOn(fs, 'copyFile').mockResolvedValue(undefined)
    vi.spyOn(filesUtils, 'makeDir').mockResolvedValue('/tmp' as any)
    vi.spyOn(filesUtils, 'temporaryFilePath').mockImplementation((parentPath, userId, targetPath, operation, executionId = 'direct-id') =>
      temporaryPath(operation as FILE_OPERATION, executionId, targetPath, parentPath, userId)
    )
    vi.spyOn(filesUtils, 'makeTemporaryDirectory').mockImplementation(async (parentPath, userId, targetPath, operation, executionId = 'direct-id') =>
      temporaryPath(operation as FILE_OPERATION, executionId, targetPath, parentPath, userId)
    )
    vi.spyOn(filesUtils, 'writeUploadFromStream').mockResolvedValue(undefined)
    vi.spyOn(filesUtils, 'moveFiles').mockResolvedValue(undefined)
    vi.spyOn(filesUtils, 'publishStagedUpload').mockResolvedValue(undefined)
    vi.spyOn(filesUtils, 'moveFilesWithCleanup').mockImplementation((source, destination, overwrite) =>
      filesUtils.moveFiles(source, destination, overwrite).then(() => undefined)
    )
    vi.spyOn(filesUtils, 'copyFiles').mockResolvedValue(undefined)
    vi.spyOn(filesUtils, 'removeFiles').mockResolvedValue(undefined)
    vi.spyOn(filesUtils, 'touchFile').mockResolvedValue(undefined)
    vi.spyOn(filesUtils, 'createEmptyFile').mockResolvedValue(undefined)
    vi.spyOn(filesUtils, 'copyFileContentToExisting').mockResolvedValue(undefined)
    vi.spyOn(filesUtils, 'truncateExistingFile').mockResolvedValue(undefined)
    vi.spyOn(filesUtils, 'fileSize').mockResolvedValue(100)
    vi.spyOn(filesUtils, 'dirSize').mockResolvedValue([123, {}] as any)
    vi.spyOn(filesUtils, 'uniqueFilePathFromDir').mockResolvedValue('/tmp/unique-path.txt')
    vi.spyOn(filesUtils, 'uniqueDatedFilePath').mockResolvedValue({ isDir: false, path: '/trash/file-2026.txt' })
    vi.spyOn(tarUtils, 'createTar').mockResolvedValue(undefined)
    vi.spyOn(zipUtils, 'createZip').mockResolvedValue(undefined)
    vi.spyOn(filesUtils, 'getMimeType').mockReturnValue('image-png')
    vi.spyOn(spacesPermsUtils, 'canAccessToSpace').mockReturnValue(true)
    vi.spyOn(spacesPermsUtils, 'haveSpaceEnvPermissions').mockReturnValue(true)
    vi.spyOn(spacesPathUtils, 'trashTargetFromSpace').mockReturnValue({
      dbScope: targetTrashDbScope,
      mode: 'trash',
      path: '/data/users/john/trash',
      temporaryRoot: targetTmpRoot
    })
    vi.spyOn(spacesPathUtils, 'ensureTemporaryRootFromSpace').mockResolvedValue(targetTmpRoot)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('should be defined', () => {
    expect(service).toBeDefined()
  })

  it('prepares a chunked PUT by moving a conflicting destination directory to the trash', async () => {
    const space = makeSpace()
    const parentPath = path.dirname(space.realPath)
    const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValue(undefined)
    setPathExists({ [space.realPath]: true, [parentPath]: true }, false)
    vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (rPath: string) => rPath === space.realPath || rPath === parentPath)

    await service.prepareUploadOverwriteDestination(user, space)

    expect(deleteSpy).toHaveBeenCalledWith(user, space, undefined, undefined, { preserveExactLocks: true })
  })

  it('prepares a chunked PUT by deleting its immediate parent file', async () => {
    const space = makeSpace({ realPath: '/data/users/john/files/folder/file.txt', url: 'files/personal/folder/file.txt' })
    const parentPath = path.dirname(space.realPath)
    const parentSpace = makeSpace({ realPath: parentPath, url: 'files/personal/folder' })
    const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValue(undefined)
    setPathExists({ [space.realPath]: false, [parentPath]: true }, false)
    vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(false)
    spacesManager.resolveAccessibleSpace.mockResolvedValueOnce(parentSpace)

    await service.prepareUploadOverwriteDestination(user, space)

    expect(spacesManager.resolveAccessibleSpace).toHaveBeenCalledWith(user, ['files', 'personal', 'folder'])
    expect(deleteSpy).toHaveBeenCalledWith(user, parentSpace)
  })

  it.each(['destination directory', 'parent file'])('requires DELETE before replacing a %s in a chunked PUT', async (conflict) => {
    const space = makeSpace({ realPath: '/data/users/john/files/folder/file.txt', url: 'files/personal/folder/file.txt' })
    const parentSpace = makeSpace({ realPath: path.dirname(space.realPath), url: 'files/personal/folder' })
    const isDirectory = conflict === 'destination directory'
    setPathExists({ [space.realPath]: isDirectory, [parentSpace.realPath]: true })
    vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(isDirectory)
    spacesManager.resolveAccessibleSpace.mockResolvedValue(parentSpace)
    vi.mocked(spacesPermsUtils.haveSpaceEnvPermissions).mockReturnValueOnce(false)
    const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValue(undefined)

    await expect(service.prepareUploadOverwriteDestination(user, space)).rejects.toMatchObject({ httpCode: HttpStatus.FORBIDDEN })

    expect(spacesPermsUtils.haveSpaceEnvPermissions).toHaveBeenCalledWith(isDirectory ? space : parentSpace, SPACE_OPERATION.DELETE)
    expect(deleteSpy).not.toHaveBeenCalled()
  })

  it.each([true, false])('protects the external share root from deletion in a chunked PUT (directory: %s)', async (isDirectory) => {
    const space = makeSpace({
      repository: SPACE_REPOSITORY.SHARES,
      inSharesRepository: true,
      inPersonalSpace: false,
      paths: [],
      realBasePath: '/mnt/archive',
      realPath: '/mnt/archive/report',
      root: { externalPath: '/mnt/archive', file: { path: 'report' } }
    })
    setPathExists({ [space.realPath]: true, [path.dirname(space.realPath)]: true })
    vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (rPath: string) => rPath !== space.realPath || isDirectory)
    const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValue(undefined)

    if (isDirectory) {
      await expect(service.prepareUploadOverwriteDestination(user, space)).rejects.toMatchObject({ httpCode: HttpStatus.FORBIDDEN })
    } else {
      await expect(service.prepareUploadOverwriteDestination(user, space)).resolves.toBeUndefined()
    }
    expect(spacesPermsUtils.haveSpaceEnvPermissions).not.toHaveBeenCalled()
    expect(deleteSpy).not.toHaveBeenCalled()
  })

  it('sendFileFromSpace should return a SendFile instance', () => {
    const space = makeSpace()
    const sendFile = service.sendFileFromSpace(space, 'download.txt')
    expect(sendFile).toBeInstanceOf(SendFile)
  })

  describe('saveMultipart', () => {
    it.each(['POST', 'PUT', 'PATCH'])('should reject a %s whose multipart body has no file part', async (method) => {
      const space = makeSpace()
      setPathExists({ [path.dirname(space.realPath)]: true, [space.realPath]: true }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === path.dirname(space.realPath))

      const req = {
        method,
        files: vi.fn().mockImplementation(async function* () {
          yield* []
        })
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(new FileError(HttpStatus.BAD_REQUEST, FILE_ERROR.NO_FILE_PROVIDED))

      expect(req.files).toHaveBeenCalled()
      expectNoWriteOperations()
    })

    it('should allow POST into an existing multipart root when the resolved destination is new', async () => {
      const space = makeSpace({
        url: 'files/personal/folder',
        realPath: '/data/users/john/files/folder',
        dbFile: { ownerId: '7', path: 'folder', inTrash: false }
      })
      const parentPath = path.dirname(space.realPath)
      const destination = path.join(space.realPath, 'new.txt')
      const file = Readable.from(['content'])
      setPathExists({ [parentPath]: true, [space.realPath]: true, [destination]: false }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === parentPath || p === space.realPath)

      const req = {
        method: 'POST',
        files: vi.fn().mockImplementation(async function* () {
          yield { filename: 'folder/new.txt', file }
        })
      }

      await service.saveMultipart(user, space, req as any)

      const tmpWritePath = vi.mocked(filesUtils.writeUploadFromStream).mock.calls[0][0] as string
      expect(req.files).toHaveBeenCalled()
      expect(tmpWritePath.startsWith(`${targetTmpRoot}${path.sep}`)).toBe(true)
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledWith(
        tmpWritePath,
        file,
        expect.objectContaining({ limiter: expect.objectContaining({ consume: expect.any(Function) }) })
      )
      expect(filesUtils.publishStagedUpload).toHaveBeenCalledWith(tmpWritePath, destination, false)
      expect(filesUtils.removeFiles).not.toHaveBeenCalledWith(tmpWritePath)
      expect(vi.mocked(filesUtils.writeUploadFromStream).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(filesUtils.publishStagedUpload).mock.invocationCallOrder[0]
      )
    })

    it.each([
      {
        name: 'missing parent',
        pathExists: (space: any) => ({ [space.realPath]: false, [path.dirname(space.realPath)]: false }),
        isDir: () => true,
        expected: new FileError(HttpStatus.BAD_REQUEST, 'Parent must exists')
      },
      {
        name: 'parent file',
        pathExists: (space: any) => ({ [space.realPath]: false, [path.dirname(space.realPath)]: true }),
        isDir: () => false,
        expected: new FileError(HttpStatus.BAD_REQUEST, 'Parent must be a directory')
      }
    ])('should reject POST when target root has $name', async ({ pathExists, isDir, expected }) => {
      const space = makeSpace()
      setPathExists(pathExists(space), false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async () => isDir())

      const req = {
        method: 'POST',
        files: vi.fn().mockImplementation(async function* () {
          yield { filename: path.basename(space.realPath), file: Readable.from(['content']) }
        })
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(expected)

      expect(req.files).not.toHaveBeenCalled()
      expectNoWriteOperations()
    })

    it('should write one PATCH part and emit update event', async () => {
      const space = makeSpace({
        url: 'files/personal/report.txt',
        realPath: '/data/users/john/files/report.txt',
        dbFile: { ownerId: '7', path: 'report.txt' }
      })
      setPathExists({ [path.dirname(space.realPath)]: true, [space.realPath]: true, [user.tmpPath]: true }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === path.dirname(space.realPath))
      const emitSpy = vi.spyOn(FileEvent, 'emit')

      const req = {
        method: 'PATCH',
        files: async function* () {
          yield { filename: 'ignored-on-patch.txt', file: Readable.from(['content']) }
        }
      }

      await service.saveMultipart(user, space, req as any)

      const tmpWritePath = vi.mocked(filesUtils.writeUploadFromStream).mock.calls[0][0] as string
      expect(filesLockManager.createOrRefresh).toHaveBeenCalled()
      expect(tmpWritePath.startsWith(`${targetTmpRoot}${path.sep}`)).toBe(true)
      expect(path.basename(tmpWritePath)).toMatch(/^server-user-7-upload-[a-z0-9-]+-report\.txt$/)
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledWith(
        tmpWritePath,
        expect.anything(),
        expect.objectContaining({ limiter: expect.objectContaining({ consume: expect.any(Function) }) })
      )
      expect(filesUtils.publishStagedUpload).toHaveBeenCalledWith(tmpWritePath, '/data/users/john/files/report.txt', true)
      expect(emitSpy).toHaveBeenCalledWith(
        'event',
        expect.objectContaining({ action: ACTION.UPDATE, rPath: '/data/users/john/files/report.txt', source: 'editor' })
      )
    })

    it('should reject PATCH when destination does not exist', async () => {
      const space = makeSpace({
        url: 'files/personal/report.txt',
        realPath: '/data/users/john/files/report.txt',
        dbFile: { ownerId: '7', path: 'report.txt' }
      })
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      setPathExists({ [path.dirname(space.realPath)]: true, [space.realPath]: false }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === path.dirname(space.realPath))

      const req = {
        method: 'PATCH',
        files: async function* () {
          yield { filename: 'ignored-on-patch.txt', file: Readable.from(['content']) }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(new FileError(HttpStatus.NOT_FOUND, 'Location not found'))

      expect(filesUtils.writeUploadFromStream).not.toHaveBeenCalled()
      expect(filesUtils.publishStagedUpload).not.toHaveBeenCalled()
      expect(filesUtils.removeFiles).not.toHaveBeenCalled()
      expect(filesLockManager.createOrRefresh).not.toHaveBeenCalled()
      expect(emitSpy).not.toHaveBeenCalled()
    })

    it('should write PUT to a temporary file before moving it to the destination', async () => {
      const space = makeSpace()
      const file = Readable.from(['content'])
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      const versionWrite = {} as FileVersionWrite
      vi.mocked(filesVersions.prepareWrite).mockResolvedValueOnce(versionWrite)
      setPathExists({ [space.realPath]: true, [path.dirname(space.realPath)]: true, [user.tmpPath]: true }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === path.dirname(space.realPath))

      const req = {
        method: 'PUT',
        files: async function* () {
          yield { filename: path.basename(space.realPath), file }
        }
      }

      await service.saveMultipart(user, space, req as any)

      const tmpWritePath = vi.mocked(filesUtils.writeUploadFromStream).mock.calls[0][0] as string
      expect(tmpWritePath.startsWith(`${targetTmpRoot}${path.sep}`)).toBe(true)
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledWith(
        tmpWritePath,
        file,
        expect.objectContaining({ limiter: expect.objectContaining({ consume: expect.any(Function) }) })
      )
      expect(filesUtils.publishStagedUpload).toHaveBeenCalledWith(tmpWritePath, space.realPath, true)
      expect(filesVersions.prepareWrite).toHaveBeenCalledWith(user, space, space.realPath, tmpWritePath)
      expect(filesVersions.recordWrite).toHaveBeenCalledWith(versionWrite, user)
      const publicationOrder = vi.mocked(filesUtils.publishStagedUpload).mock.invocationCallOrder[0]
      expect(vi.mocked(filesVersions.prepareWrite).mock.invocationCallOrder[0]).toBeLessThan(publicationOrder)
      expect(vi.mocked(filesVersions.recordWrite).mock.invocationCallOrder[0]).toBeGreaterThan(publicationOrder)
      expect(filesUtils.removeFiles).not.toHaveBeenCalled()
      expect(emitSpy).toHaveBeenCalledWith('event', expect.objectContaining({ action: ACTION.UPDATE, rPath: space.realPath }))
      expect(emitSpy).not.toHaveBeenCalledWith('event', expect.objectContaining({ source: 'editor' }))
    })

    it('should create missing destination directory and release created lock for POST nested upload', async () => {
      const space = makeSpace({
        url: 'files/personal/folder',
        realPath: '/data/users/john/files/folder',
        dbFile: { ownerId: '7', path: 'folder', inTrash: false }
      })
      const partFileName = 'folder/file.txt'
      const dstDir = space.realPath
      const dstFile = path.join(dstDir, 'file.txt')
      const file = Readable.from(['content'])
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      setPathExists(
        {
          [space.realPath]: false,
          [path.dirname(space.realPath)]: true,
          [dstDir]: false,
          [dstFile]: false
        },
        false
      )
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === path.dirname(space.realPath))
      filesLockManager.create.mockResolvedValueOnce([true, { key: 'lock-created' }])

      const req = {
        method: 'POST',
        files: async function* () {
          yield { filename: partFileName, file }
        }
      }

      await service.saveMultipart(user, space, req as any)

      const tmpWritePath = vi.mocked(filesUtils.writeUploadFromStream).mock.calls[0][0] as string
      expect(filesVersions.createDirectoryWithHistory).toHaveBeenCalledExactlyOnceWith(user, space, dstDir)
      expect(filesUtils.makeDir).toHaveBeenCalledWith(dstDir, true)
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledWith(
        tmpWritePath,
        file,
        expect.objectContaining({ limiter: expect.objectContaining({ consume: expect.any(Function) }) })
      )
      expect(tmpWritePath.startsWith(`${targetTmpRoot}${path.sep}`)).toBe(true)
      expect(filesUtils.publishStagedUpload).toHaveBeenCalledWith(tmpWritePath, dstFile, false)
      expect(filesLockManager.removeLock).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'folder/file.txt' }),
        expect.objectContaining({ key: 'lock-created' })
      )
      expect(emitSpy).toHaveBeenCalledWith('event', expect.objectContaining({ action: ACTION.ADD, rPath: dstFile }))
    })

    it('should share the remaining quota across multipart files', async () => {
      const space = makeSpace({
        url: 'files/personal/folder',
        realPath: '/data/users/john/files/folder',
        dbFile: { ownerId: '7', path: 'folder', inTrash: false },
        storageQuota: 5,
        storageUsage: 0
      })
      const parentPath = path.dirname(space.realPath)
      const firstPath = path.join(space.realPath, 'one.bin')
      const secondPath = path.join(space.realPath, 'two.bin')
      setPathExists({ [space.realPath]: false, [parentPath]: true, [firstPath]: false, [secondPath]: false }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === parentPath)
      vi.mocked(filesUtils.writeUploadFromStream).mockImplementation(async (_path, _stream, options) => {
        options.limiter.consume(3)
      })

      const req = {
        method: 'POST',
        files: async function* () {
          yield { filename: 'folder/one.bin', file: Readable.from(['one']) }
          yield { filename: 'folder/two.bin', file: Readable.from(['two']) }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(
        new FileError(HttpStatus.INSUFFICIENT_STORAGE, FILE_ERROR.STORAGE_QUOTA_EXCEEDED)
      )

      const firstTmpWritePath = vi.mocked(filesUtils.writeUploadFromStream).mock.calls[0][0] as string
      const secondTmpWritePath = vi.mocked(filesUtils.writeUploadFromStream).mock.calls[1][0] as string
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledTimes(2)
      expect(filesUtils.publishStagedUpload).toHaveBeenCalledTimes(1)
      expect(filesUtils.publishStagedUpload).toHaveBeenCalledWith(firstTmpWritePath, firstPath, false)
      expect(filesUtils.removeFiles).toHaveBeenCalledWith(secondTmpWritePath)
    })

    it('should reject POST when resolved multipart destination already exists', async () => {
      const space = makeSpace()
      const parentPath = path.dirname(space.realPath)
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      vi.mocked(filesUtils.isPathExists).mockImplementation(async (p: string) => {
        if (p === space.realPath) return true
        return p === parentPath
      })
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === parentPath)

      const req = {
        method: 'POST',
        files: async function* () {
          yield { filename: path.basename(space.realPath), file: Readable.from(['content']) }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(
        new FileError(HttpStatus.METHOD_NOT_ALLOWED, 'Resource already exists')
      )

      expect(filesUtils.writeUploadFromStream).not.toHaveBeenCalled()
      expect(filesUtils.publishStagedUpload).not.toHaveBeenCalled()
      expect(filesUtils.removeFiles).not.toHaveBeenCalled()
      expect(filesLockManager.createOrRefresh).not.toHaveBeenCalled()
      expect(emitSpy).not.toHaveBeenCalled()
    })

    it('should reject multipart publication when the exclusive destination lock is already held', async () => {
      const space = makeSpace()
      const parentPath = path.dirname(space.realPath)
      filesLockManager.create.mockResolvedValueOnce([false, { key: 'existing-lock', owner: { id: user.id } }])
      setPathExists({ [space.realPath]: false, [parentPath]: true }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === parentPath)

      const req = {
        method: 'POST',
        files: async function* () {
          yield { filename: path.basename(space.realPath), file: Readable.from(['content']) }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toBeInstanceOf(LockConflict)

      expect(filesUtils.writeUploadFromStream).not.toHaveBeenCalled()
      expect(filesLockManager.removeLock).not.toHaveBeenCalled()
    })

    it('should not overwrite or remove a destination created concurrently with multipart POST', async () => {
      const space = makeSpace()
      const parentPath = path.dirname(space.realPath)
      const concurrentCreationError = new Error('dest already exists.')
      setPathExists({ [space.realPath]: false, [parentPath]: true }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === parentPath)
      vi.mocked(filesUtils.publishStagedUpload).mockRejectedValueOnce(concurrentCreationError)
      vi.mocked(filesUtils.removeFiles).mockRejectedValueOnce(new Error('Unable to remove staging file'))

      const req = {
        method: 'POST',
        files: async function* () {
          yield { filename: path.basename(space.realPath), file: Readable.from(['content']) }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(
        new FileError(HttpStatus.METHOD_NOT_ALLOWED, 'Resource already exists')
      )

      const tmpWritePath = vi.mocked(filesUtils.writeUploadFromStream).mock.calls[0][0] as string
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledWith(
        tmpWritePath,
        expect.anything(),
        expect.objectContaining({ limiter: expect.objectContaining({ consume: expect.any(Function) }) })
      )
      expect(filesUtils.publishStagedUpload).toHaveBeenCalledWith(tmpWritePath, space.realPath, false)
      expect(filesUtils.removeFiles).toHaveBeenCalledWith(tmpWritePath)
      expect(filesUtils.removeFiles).not.toHaveBeenCalledWith(space.realPath)
    })

    it('should reject multipart path traversal before checking destination path', async () => {
      const space = makeSpace()
      const parentPath = path.dirname(space.realPath)
      const forbiddenFile = path.resolve(`${parentPath}${path.sep}`, '../escape.txt')
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      setPathExists({ [space.realPath]: false, [parentPath]: true }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === parentPath)

      const req = {
        method: 'POST',
        files: async function* () {
          yield { filename: '../escape.txt', file: Readable.from(['content']) }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(new FileError(HttpStatus.FORBIDDEN, 'Location is not allowed'))

      expect(filesUtils.isPathExists).not.toHaveBeenCalledWith(forbiddenFile)
      expect(filesUtils.isPathIsDir).not.toHaveBeenCalledWith(forbiddenFile)
      expect(filesUtils.writeUploadFromStream).not.toHaveBeenCalled()
      expect(filesUtils.publishStagedUpload).not.toHaveBeenCalled()
      expect(filesLockManager.createOrRefresh).not.toHaveBeenCalled()
      expect(emitSpy).not.toHaveBeenCalled()
    })

    it('should reject a multipart destination outside the resource selected by the URL', async () => {
      const space = makeSpace()
      const parentPath = path.dirname(space.realPath)
      const siblingFile = path.join(parentPath, 'sibling.txt')
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      setPathExists({ [space.realPath]: false, [parentPath]: true }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === parentPath)

      const req = {
        method: 'POST',
        files: async function* () {
          yield { filename: 'sibling.txt', file: Readable.from(['content']) }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(new FileError(HttpStatus.FORBIDDEN, 'Location is not allowed'))

      expect(filesUtils.isPathExists).not.toHaveBeenCalledWith(siblingFile)
      expectNoWriteOperations()
      expect(emitSpy).not.toHaveBeenCalled()
    })

    it('should reject a multipart upload under a declared root alias before writing', async () => {
      const filesPath = SpaceModel.getFilesPath('team')
      const parentPath = path.dirname(filesPath)
      const space = makeSpace({ alias: 'team', realBasePath: filesPath, realPath: filesPath, inFilesRepository: true, inPersonalSpace: false })
      setPathExists({ [parentPath]: true })
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === parentPath)
      spacesManager.hasRootAlias.mockResolvedValueOnce(true)

      const req = {
        method: 'POST',
        files: async function* () {
          yield { filename: path.join(path.basename(filesPath), 'docs', 'notes.txt'), file: Readable.from(['content']) }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(
        new FileError(HttpStatus.CONFLICT, 'A space root already has this name')
      )
      expect(spacesManager.hasRootAlias).toHaveBeenCalledExactlyOnceWith(space.id, 'docs')
      expectNoWriteOperations()
    })

    it('should reject an internal temporary multipart destination', async () => {
      const space = makeSpace({
        realBasePath: '/data/external',
        realPath: '/data/external/upload'
      })
      const parentPath = path.dirname(space.realPath)
      const internalFile = path.join(space.realPath, TEMPORARY_PATH.STORAGE, 'session.json')
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      setPathExists({ [space.realPath]: false, [parentPath]: true }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === parentPath)

      const req = {
        method: 'POST',
        files: async function* () {
          yield {
            filename: path.join(path.basename(space.realPath), TEMPORARY_PATH.STORAGE, 'session.json'),
            file: Readable.from(['content'])
          }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(
        new FileError(HttpStatus.FORBIDDEN, 'Internal temporary locations are not accessible')
      )

      expect(filesUtils.isPathExists).not.toHaveBeenCalledWith(internalFile)
      expectNoWriteOperations()
      expect(emitSpy).not.toHaveBeenCalled()
    })

    it('should keep existing destination untouched when PUT upload is too large', async () => {
      const space = makeSpace()
      const file = Readable.from(['content']) as Readable & { truncated: boolean }
      file.truncated = true
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      setPathExists({ [space.realPath]: true, [path.dirname(space.realPath)]: true, [user.tmpPath]: true }, false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => p === path.dirname(space.realPath))

      const req = {
        method: 'PUT',
        files: async function* () {
          yield { filename: path.basename(space.realPath), file }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(
        new FileError(HttpStatus.PAYLOAD_TOO_LARGE, FILE_ERROR.MAX_FILE_SIZE_EXCEEDED)
      )

      const tmpWritePath = vi.mocked(filesUtils.writeUploadFromStream).mock.calls[0][0] as string
      expect(tmpWritePath.startsWith(`${targetTmpRoot}${path.sep}`)).toBe(true)
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledWith(
        tmpWritePath,
        file,
        expect.objectContaining({ limiter: expect.objectContaining({ consume: expect.any(Function) }) })
      )
      expect(filesUtils.removeFiles).toHaveBeenCalledWith(tmpWritePath)
      expect(filesUtils.removeFiles).not.toHaveBeenCalledWith(space.realPath)
      expect(filesUtils.publishStagedUpload).not.toHaveBeenCalled()
      expect(emitSpy).not.toHaveBeenCalled()
    })

    it('should reject truncated multipart file as payload too large', async () => {
      const space = makeSpace({
        url: 'files/personal/too-big.bin',
        realPath: '/data/users/john/files/too-big.bin',
        dbFile: { ownerId: '7', path: 'too-big.bin', inTrash: false }
      })
      const dstFile = space.realPath
      const file = Readable.from(['content']) as Readable & { truncated: boolean }
      file.truncated = true
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      setPathExists({ [space.realPath]: false, [path.dirname(space.realPath)]: true, [dstFile]: false }, false)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(true)

      const req = {
        method: 'POST',
        files: vi.fn().mockImplementation(async function* () {
          yield { filename: 'too-big.bin', file }
        })
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toEqual(
        new FileError(HttpStatus.PAYLOAD_TOO_LARGE, FILE_ERROR.MAX_FILE_SIZE_EXCEEDED)
      )

      const tmpWritePath = vi.mocked(filesUtils.writeUploadFromStream).mock.calls[0][0] as string
      expect(req.files).toHaveBeenCalled()
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledWith(
        tmpWritePath,
        file,
        expect.objectContaining({ limiter: expect.objectContaining({ consume: expect.any(Function) }) })
      )
      expect(tmpWritePath.startsWith(`${targetTmpRoot}${path.sep}`)).toBe(true)
      expect(filesUtils.publishStagedUpload).not.toHaveBeenCalled()
      expect(filesUtils.removeFiles).toHaveBeenCalledWith(tmpWritePath)
      expect(filesUtils.removeFiles).not.toHaveBeenCalledWith(dstFile)
      expect(emitSpy).not.toHaveBeenCalled()
    })

    it.each([
      { code: 'FST_REQ_FILE_TOO_LARGE', expectedMessage: FILE_ERROR.MAX_FILE_SIZE_EXCEEDED },
      { code: 'FST_FIELDS_LIMIT', expectedMessage: FILE_ERROR.MAX_MULTIPART_PARTS_EXCEEDED },
      { code: 'FST_FILES_LIMIT', expectedMessage: FILE_ERROR.MAX_MULTIPART_PARTS_EXCEEDED },
      { code: 'FST_PARTS_LIMIT', expectedMessage: FILE_ERROR.MAX_MULTIPART_PARTS_EXCEEDED }
    ])('should map multipart iterator error $code to payload too large', async ({ code, expectedMessage }) => {
      const space = makeSpace()
      const error = Object.assign(new Error('Multipart limit exceeded'), { code, statusCode: HttpStatus.PAYLOAD_TOO_LARGE })
      setPathExists({ [space.realPath]: false, [path.dirname(space.realPath)]: true }, false)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(true)

      const req = {
        method: 'POST',
        files: vi.fn().mockImplementation(async function* () {
          yield* []
          throw error
        })
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toMatchObject({
        httpCode: HttpStatus.PAYLOAD_TOO_LARGE,
        message: expectedMessage
      })

      expect(filesUtils.writeUploadFromStream).not.toHaveBeenCalled()
    })

    it.each([
      {
        name: 'existing destination directory',
        partFileName: 'file.txt',
        pathExists: (space: any) => ({
          [space.realPath]: true,
          [path.dirname(space.realPath)]: true,
          [user.tmpPath]: true
        }),
        isDir: (space: any, p: string) => p === space.realPath || p === path.dirname(space.realPath)
      },
      {
        name: 'destination parent file',
        partFileName: 'folder/file.txt',
        pathExists: (space: any) => ({
          [path.join(path.dirname(space.realPath), 'folder')]: true,
          [user.tmpPath]: true
        }),
        isDir: () => false
      }
    ])('should cleanup temporary file when PUT move fails after deleting $name', async ({ partFileName, pathExists, isDir }) => {
      const targetName = partFileName.split('/')[0]
      const space = makeSpace({
        url: `files/personal/${targetName}`,
        realPath: path.join('/data/users/john/files', targetName),
        dbFile: { ownerId: '7', path: targetName, inTrash: false }
      })
      const file = Readable.from(['content'])
      const error = new Error('move failed')
      const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValue(undefined)
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      setPathExists(pathExists(space), false)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (p: string) => isDir(space, p))
      vi.mocked(filesUtils.publishStagedUpload).mockRejectedValueOnce(error)

      const req = {
        method: 'PUT',
        files: async function* () {
          yield { filename: partFileName, file }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toBe(error)

      const tmpWritePath = vi.mocked(filesUtils.writeUploadFromStream).mock.calls[0][0] as string
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledWith(
        tmpWritePath,
        file,
        expect.objectContaining({ limiter: expect.objectContaining({ consume: expect.any(Function) }) })
      )
      expect(deleteSpy).toHaveBeenCalledTimes(1)
      expect(filesUtils.publishStagedUpload).toHaveBeenCalledWith(tmpWritePath, expect.stringContaining(path.basename(partFileName)), true)
      expect(filesUtils.removeFiles).toHaveBeenCalledWith(tmpWritePath)
      expect(emitSpy).not.toHaveBeenCalled()
      expect(vi.mocked(filesUtils.writeUploadFromStream).mock.invocationCallOrder[0]).toBeLessThan(deleteSpy.mock.invocationCallOrder[0])
      expect(deleteSpy.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(filesUtils.publishStagedUpload).mock.invocationCallOrder[0])
    })

    it.each([
      { conflict: 'a destination directory', filename: 'folder', isDirectory: true },
      { conflict: 'a parent file', filename: 'folder/file.txt', isDirectory: false }
    ])('should require DELETE before replacing $conflict in multipart PUT', async ({ filename, isDirectory }) => {
      const space = makeSpace({
        url: 'files/personal/folder',
        realPath: '/data/users/john/files/folder'
      })
      setPathExists({ [space.realPath]: true })
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(isDirectory)
      vi.mocked(spacesPermsUtils.haveSpaceEnvPermissions).mockReturnValueOnce(false)
      const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValue(undefined)
      const req = {
        method: 'PUT',
        files: async function* () {
          yield { filename, file: Readable.from(['content']) }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toMatchObject({ httpCode: HttpStatus.FORBIDDEN })

      expect(spacesPermsUtils.haveSpaceEnvPermissions).toHaveBeenCalledWith(space, SPACE_OPERATION.DELETE)
      expect(deleteSpy).not.toHaveBeenCalled()
      expect(filesUtils.writeUploadFromStream).not.toHaveBeenCalled()
      expect(filesUtils.publishStagedUpload).not.toHaveBeenCalled()
    })

    it('should reject a multipart replacement when the resolved deletion target differs from the conflict', async () => {
      const space = makeSpace({
        url: 'files/personal/folder',
        realPath: '/data/users/john/files/folder'
      })
      setPathExists({ [path.join(space.realPath, 'item')]: true })
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(true)
      spacesManager.resolveAccessibleSpace.mockResolvedValueOnce(makeSpace({ realPath: '/data/users/john/files/other' }))
      const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValue(undefined)
      const req = {
        method: 'PUT',
        files: async function* () {
          yield { filename: 'folder/item', file: Readable.from(['content']) }
        }
      }

      await expect(service.saveMultipart(user, space, req as any)).rejects.toMatchObject({ httpCode: HttpStatus.FORBIDDEN })

      expect(spacesManager.resolveAccessibleSpace).toHaveBeenCalledWith(user, ['files', 'personal', 'folder', 'item'])
      expect(deleteSpy).not.toHaveBeenCalled()
      expect(filesUtils.publishStagedUpload).not.toHaveBeenCalled()
    })

    it('should recreate a destination directory after deleting a parent file in an aliased share', async () => {
      const space = makeSpace({
        alias: 'team',
        repository: SPACE_REPOSITORY.SHARES,
        url: 'shares/team',
        realBasePath: '/mnt/archive',
        realPath: '/mnt/archive/documents',
        inPersonalSpace: false,
        inSharesRepository: true,
        root: { externalPath: '/mnt/archive', file: { path: 'documents' } },
        dbFile: { shareExternalId: '12', path: 'documents', inTrash: false }
      })
      const dstDir = path.join(space.realPath, 'folder')
      const dstFile = path.join(dstDir, 'file.txt')
      const parentSpace = makeSpace({
        ...space,
        url: 'shares/team/folder',
        realPath: dstDir,
        dbFile: { ...space.dbFile, path: 'documents/folder' }
      })
      spacesManager.resolveAccessibleSpace.mockResolvedValueOnce(parentSpace)
      const file = Readable.from(['content'])
      const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValue(undefined)
      let dstDirExistsChecks = 0
      vi.mocked(filesUtils.isPathExists).mockImplementation(async (p: string) => {
        if (p === dstDir) {
          dstDirExistsChecks++
          return dstDirExistsChecks === 1
        }
        return false
      })
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async () => false)

      const req = {
        method: 'PUT',
        files: async function* () {
          yield { filename: 'documents/folder/file.txt', file }
        }
      }

      await service.saveMultipart(user, space, req as any)

      const tmpWritePath = vi.mocked(filesUtils.writeUploadFromStream).mock.calls[0][0] as string
      const makeDirMock = vi.mocked(filesUtils.makeDir)
      const dstDirMakeCallIndex = makeDirMock.mock.calls.findIndex(([rPath]) => rPath === dstDir)
      expect(spacesManager.resolveAccessibleSpace).toHaveBeenCalledWith(user, ['shares', 'team', 'folder'])
      expect(deleteSpy).toHaveBeenCalledExactlyOnceWith(user, parentSpace)
      expect(filesUtils.makeDir).toHaveBeenCalledWith(dstDir, true)
      expect(filesUtils.publishStagedUpload).toHaveBeenCalledWith(tmpWritePath, dstFile, true)
      expect(dstDirMakeCallIndex).toBeGreaterThanOrEqual(0)
      expect(deleteSpy.mock.invocationCallOrder[0]).toBeLessThan(makeDirMock.mock.invocationCallOrder[dstDirMakeCallIndex])
      expect(makeDirMock.mock.invocationCallOrder[dstDirMakeCallIndex]).toBeLessThan(
        vi.mocked(filesUtils.publishStagedUpload).mock.invocationCallOrder[0]
      )
    })
  })

  describe('touch', () => {
    it('should fail when location does not exist', async () => {
      const space = makeSpace()
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(false)

      await expect(service.touch(user, space, 123456)).rejects.toEqual(new FileError(HttpStatus.NOT_FOUND, 'Location not found'))
    })

    it('should check locks and update mtime', async () => {
      const space = makeSpace()
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true)

      await service.touch(user, space, 111)

      expect(filesLockManager.checkConflicts).toHaveBeenCalledWith(space.dbFile, DEPTH.RESOURCE, { userId: '7' })
      expect(filesUtils.touchFile).toHaveBeenCalledWith(space.realPath, 111)
    })
  })

  describe('creation', () => {
    it.each([false, true])('mkFile should track completed overwrites (mtime failure: %s)', async (mtimeFails) => {
      const space = makeSpace()
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false)
      vi.mocked(spacesPermsUtils.haveSpaceEnvPermissions).mockImplementation((_space, permission) => permission === SPACE_OPERATION.MODIFY)
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      const mtimeError = new Error('Unable to set mtime')
      const versionTarget = { type: 'user' as const, id: user.id, login: user.login, relativePath: 'file.txt' }
      if (mtimeFails) vi.mocked(filesUtils.touchFile).mockRejectedValueOnce(mtimeError)

      vi.mocked(filesVersions.writeInPlace).mockImplementationOnce(async (_user, _space, write) => {
        expect(filesUtils.touchFile).not.toHaveBeenCalled()
        await write()
        expect(filesUtils.touchFile).toHaveBeenCalledWith(space.realPath, 1710000400)
        return versionTarget
      })

      const result = service.mkFile(user, space, true, true, false, 1710000400)
      if (mtimeFails) await expect(result).rejects.toBe(mtimeError)
      else await expect(result).resolves.toBeUndefined()

      expect(filesUtils.truncateExistingFile).toHaveBeenCalledWith(space.realPath)
      expect(spacesPermsUtils.haveSpaceEnvPermissions).toHaveBeenCalledWith(space, SPACE_OPERATION.MODIFY)
      expect(emitSpy).toHaveBeenCalledWith('event', { user, space, action: ACTION.UPDATE, rPath: space.realPath, versionTarget })
    })

    it('mkFile should reject add-only users when overwriting an existing file', async () => {
      const space = makeSpace()
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false)
      vi.mocked(spacesPermsUtils.haveSpaceEnvPermissions).mockImplementation((_space, permission) => permission === SPACE_OPERATION.ADD)

      await expect(service.mkFile(user, space, true)).rejects.toEqual(
        new FileError(HttpStatus.FORBIDDEN, 'You are not allowed to overwrite the destination')
      )

      expect(filesUtils.truncateExistingFile).not.toHaveBeenCalled()
    })

    it.each([
      ['doc.docx', 'sample.docx'],
      ['diagram.drawio', 'sample.drawio']
    ])('mkFile should use the %s sample document when requested', async (fileName, sampleName) => {
      const space = makeSpace({ realPath: `/data/users/john/files/${fileName}` })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(false)
      const emitSpy = vi.spyOn(FileEvent, 'emit')

      await service.mkFile(user, space, false, true, true)

      expect(filesVersions.createWithHistory).toHaveBeenCalledWith(user, space, expect.any(Function))
      expect(fs.copyFile).toHaveBeenCalledWith(
        expect.stringContaining(`assets/samples/${sampleName}`),
        `/data/users/john/files/${fileName}`,
        fs.constants.COPYFILE_EXCL
      )
      expect(emitSpy).toHaveBeenCalledWith('event', { user, space, action: ACTION.ADD, rPath: space.realPath })
    })

    it('mkFile should report a concurrent destination change without creating or truncating another resource', async () => {
      const space = makeSpace()
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(false)
      vi.mocked(filesUtils.createEmptyFile).mockRejectedValueOnce(Object.assign(new Error('Destination exists'), { code: 'EEXIST' }))

      await expect(service.mkFile(user, space, true)).rejects.toEqual(
        new FileError(HttpStatus.CONFLICT, 'The destination changed during the operation')
      )

      expect(filesUtils.truncateExistingFile).not.toHaveBeenCalled()
    })

    it('mkFile should not recreate an existing file that disappears before truncation', async () => {
      const space = makeSpace()
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false)
      vi.mocked(filesUtils.truncateExistingFile).mockRejectedValueOnce(new DestinationChangedError())

      await expect(service.mkFile(user, space, true)).rejects.toEqual(
        new FileError(HttpStatus.CONFLICT, 'The destination changed during the operation')
      )

      expect(filesUtils.createEmptyFile).not.toHaveBeenCalled()
    })

    it('mkDir should check conflicts and create directory', async () => {
      const space = makeSpace({ realPath: '/data/users/john/files/folder' })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(false).mockResolvedValueOnce(true)

      await service.mkDir(user, space, false, { depth: DEPTH.INFINITY, lockTokens: ['lt1'] })

      expect(filesLockManager.checkConflicts).toHaveBeenCalledWith(space.dbFile, DEPTH.INFINITY, { userId: '7', lockTokens: ['lt1'] })
      expect(filesVersions.createWithHistory).toHaveBeenCalledWith(user, space, expect.any(Function))
      expect(filesUtils.makeDir).toHaveBeenCalledWith('/data/users/john/files/folder', false)
    })

    it('mkDir should reconcile history when creating a directory recursively', async () => {
      const space = makeSpace({ realPath: '/data/users/john/files/folder/nested' })

      await service.mkDir(user, space, true)

      expect(filesVersions.createDirectoryWithHistory).toHaveBeenCalledWith(user, space)
      expect(filesUtils.makeDir).toHaveBeenCalledWith(space.realPath, true)
    })
  })

  describe('write protection in trash repository', () => {
    it.each([
      {
        name: 'saveMultipart',
        run: (space: any) =>
          service.saveMultipart(user, space, {
            method: 'POST',
            files: async function* () {
              yield { filename: 'file.txt', file: Readable.from(['x']) }
            }
          } as any)
      },
      {
        name: 'touch',
        run: (space: any) => service.touch(user, space, 111)
      },
      {
        name: 'mkFile',
        run: (space: any) => service.mkFile(user, space)
      },
      {
        name: 'mkDir',
        run: (space: any) => service.mkDir(user, space)
      },
      {
        name: 'downloadFromUrl',
        run: (space: any) => service.downloadFromUrl(user, space, { url: 'https://example.org/file.txt' })
      },
      {
        name: 'compress',
        run: (space: any) =>
          service.compress(user, space, {
            name: 'archive',
            extension: 'tar',
            compression: false,
            compressInDirectory: true,
            files: [{ name: 'file.txt', path: '/data/users/john/files/file.txt' }]
          } as any)
      },
      {
        name: 'decompress',
        run: (space: any) => service.decompress(user, space)
      },
      {
        name: 'copyMove',
        run: (space: any) => {
          const src = makeSpace({
            id: 31,
            url: 'files/personal/src.txt',
            realPath: '/data/users/john/files/src.txt',
            realBasePath: '/data/users/john/files',
            dbFile: { ownerId: '7', path: 'src.txt', inTrash: false }
          })
          return service.copyMove(user, src, space, false)
        }
      }
    ])('should reject $name in trash repository', async ({ run }) => {
      const space = makeTrashSpace()
      await expect(run(space)).rejects.toEqual(new FileError(HttpStatus.FORBIDDEN, 'The trash is read-only'))
      expectNoWriteOperations()
    })
  })

  describe('copyMove', () => {
    it('should copy file and emit add event', async () => {
      const src = makeSpace({
        id: '',
        url: 'files/personal/src.txt',
        realPath: '/data/users/john/files/src.txt',
        realBasePath: '/data/users/john/files',
        dbFile: { ownerId: '7', path: 'src.txt', inTrash: false }
      })
      const dst = makeSpace({
        id: '',
        url: 'files/personal/dst.txt',
        realPath: '/data/users/john/files/dst.txt',
        realBasePath: '/data/users/john/files',
        dbFile: { ownerId: '7', path: 'dst.txt', inTrash: false },
        storageQuota: null
      })
      setPathExists(
        {
          [src.realPath]: true,
          [path.dirname(dst.realPath)]: true,
          [dst.realPath]: false
        },
        false
      )
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false)
      const emitSpy = vi.spyOn(FileEvent, 'emit')

      await service.copyMove(user, src, dst, false)

      expect(filesLockManager.checkConflicts).toHaveBeenCalledWith(dst.dbFile, DEPTH.RESOURCE, { userId: '7', lockTokens: undefined })
      expect(filesVersions.createWithHistory).toHaveBeenCalledWith(user, dst, expect.any(Function))
      expect(filesUtils.copyFiles).toHaveBeenCalledWith(src.realPath, dst.realPath, false, false)
      expect(filesTasksTransfer.copy).not.toHaveBeenCalled()
      expect(emitSpy).toHaveBeenCalledWith('event', { user, space: dst, action: ACTION.ADD, rPath: dst.realPath })
    })

    it('should report a WebDAV precondition failure if a destination appears during creation', async () => {
      const src = makeSpace({ realPath: '/data/users/john/files/src.txt' })
      const dst = makeSpace({ realPath: '/data/users/john/files/dst.txt' })
      prepareFileTransfer(src.realPath, dst.realPath)
      vi.mocked(filesUtils.copyFiles).mockRejectedValueOnce(Object.assign(new Error('Target already exists'), { code: 'ERR_FS_CP_EEXIST' }))

      await expect(service.copyMove(user, src, dst, false, true, false, { depth: DEPTH.RESOURCE, lockTokens: [] })).rejects.toEqual(
        new FileError(HttpStatus.PRECONDITION_FAILED, 'The destination already exists')
      )

      expect(filesUtils.copyFiles).toHaveBeenCalledWith(src.realPath, dst.realPath, false, false)
    })

    it('should return a conflict if an existing-file update loses its destination', async () => {
      const src = makeSpace({ realPath: '/data/users/john/files/src.txt' })
      const dst = makeSpace({ realPath: '/data/users/john/files/dst.txt' })
      prepareFileTransfer(src.realPath, dst.realPath, true)
      vi.mocked(filesUtils.copyFileContentToExisting).mockRejectedValueOnce(new DestinationChangedError())

      await expect(service.copyMove(user, src, dst, false, true)).rejects.toEqual(
        new FileError(HttpStatus.CONFLICT, 'The destination changed during the operation')
      )

      expect(filesUtils.copyFiles).not.toHaveBeenCalled()
    })

    it('should not misclassify a missing source as a changed destination', async () => {
      const src = makeSpace({ realPath: '/data/users/john/files/src.txt' })
      const dst = makeSpace({ realPath: '/data/users/john/files/dst.txt' })
      const sourceError = Object.assign(new Error('Source disappeared'), { code: 'ENOENT' })
      prepareFileTransfer(src.realPath, dst.realPath, true)
      vi.mocked(filesUtils.copyFileContentToExisting).mockRejectedValueOnce(sourceError)

      await expect(service.copyMove(user, src, dst, false, true)).rejects.toBe(sourceError)
    })

    describe('destination permissions', () => {
      it.each([
        { operation: 'copy', isMove: false },
        { operation: 'move', isMove: true }
      ])('should reject a $operation to the shares list before checking the filesystem', async ({ isMove }) => {
        const destination = new SpaceEnv(SPACE_SHARES, null, false)
        destination.setup(user, SPACE_REPOSITORY.SHARES, null, [], [SPACE_REPOSITORY.SHARES])

        await expect(service.copyMove(user, makeSpace(), destination, isMove)).rejects.toMatchObject({
          httpCode: HttpStatus.NOT_FOUND,
          message: 'Destination space not found'
        })

        expect(filesUtils.isPathExists).not.toHaveBeenCalled()
        expectNoWriteOperations()
      })

      it.each([
        { operation: 'copy', isMove: false },
        { operation: 'move', isMove: true }
      ])('should reject a $operation to a disabled destination', async ({ isMove }) => {
        const src = makeSpace({ url: 'files/personal/src.txt', realPath: '/data/users/john/files/src.txt' })
        const dst = makeSpace({
          enabled: false,
          inPersonalSpace: false,
          url: 'files/project/dst.txt',
          realPath: '/data/spaces/project/files/dst.txt'
        })
        prepareFileTransfer(src.realPath, dst.realPath)

        await expect(service.copyMove(user, src, dst, isMove)).rejects.toMatchObject({
          httpCode: HttpStatus.FORBIDDEN,
          message: 'Space is disabled'
        })

        expectNoWriteOperations()
      })

      it('should check add permission before reporting that a destination exists', async () => {
        const src = makeSpace({ realPath: '/data/users/john/files/src.txt' })
        const dst = makeSpace({ realPath: '/data/users/john/files/dst.txt' })
        prepareFileTransfer(src.realPath, dst.realPath, true)
        vi.mocked(spacesPermsUtils.haveSpaceEnvPermissions).mockReturnValue(false)

        await expect(service.copyMove(user, src, dst, false)).rejects.toEqual(
          new FileError(HttpStatus.FORBIDDEN, 'You are not allowed to copy/move on the destination')
        )

        expect(filesUtils.copyFiles).not.toHaveBeenCalled()
      })

      it('should not create Sync parent directories before add permission is granted', async () => {
        const src = makeSpace({ url: 'files/personal/src.txt', realPath: '/data/users/john/files/src.txt' })
        const dst = makeSpace({ url: 'files/personal/missing/dst.txt', realPath: '/data/users/john/files/missing/dst.txt' })
        setPathExists({ [src.realPath]: true, [path.dirname(dst.realPath)]: false, [dst.realPath]: false }, false)
        vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false)
        vi.mocked(spacesPermsUtils.haveSpaceEnvPermissions).mockReturnValue(false)

        await expect(service.copyMove(user, src, dst, false, true, true)).rejects.toEqual(
          new FileError(HttpStatus.FORBIDDEN, 'You are not allowed to copy/move on the destination')
        )

        expect(filesVersions.createDirectoryWithHistory).not.toHaveBeenCalled()
        expect(filesUtils.makeDir).not.toHaveBeenCalled()
      })

      it('should reconcile history for missing Sync parent directories after permissions and locks are checked', async () => {
        const src = makeSpace({ url: 'files/personal/src.txt', realPath: '/data/users/john/files/src.txt' })
        const dst = makeSpace({ url: 'files/personal/missing/dst.txt', realPath: '/data/users/john/files/missing/dst.txt', envPermissions: 'a' })
        setPathExists({ [src.realPath]: true, [path.dirname(dst.realPath)]: false, [dst.realPath]: false }, false)
        vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false)
        vi.mocked(spacesPermsUtils.haveSpaceEnvPermissions).mockImplementation((_space, permission) => permission === SPACE_OPERATION.ADD)

        await service.copyMove(user, src, dst, false, true, true)

        expect(filesVersions.createDirectoryWithHistory).toHaveBeenCalledExactlyOnceWith(user, dst, '/data/users/john/files/missing')
        expect(dst.realPath).toBe('/data/users/john/files/missing/dst.txt')
        expect(filesUtils.makeDir).toHaveBeenCalledWith(path.dirname(dst.realPath), true)
        expect(filesLockManager.checkConflicts.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(filesUtils.makeDir).mock.invocationCallOrder[0])
        expect(filesUtils.copyFiles).toHaveBeenCalledWith(src.realPath, dst.realPath, false, false)
      })

      it('should require only modify when copying over an existing file', async () => {
        const src = makeSpace({
          realPath: '/data/users/john/files/src.txt',
          dbFile: { ownerId: '7', path: 'src.txt', inTrash: false }
        })
        const dst = makeSpace({
          realPath: '/data/users/john/files/dst.txt',
          dbFile: { ownerId: '7', path: 'dst.txt', inTrash: false }
        })
        prepareFileTransfer(src.realPath, dst.realPath, true)
        vi.mocked(spacesPermsUtils.haveSpaceEnvPermissions).mockImplementation((_space, permission) => permission === SPACE_OPERATION.MODIFY)
        const deleteSpy = vi.spyOn(service, 'delete')
        const emitSpy = vi.spyOn(FileEvent, 'emit')

        await service.copyMove(user, src, dst, false, true)

        expect(spacesPermsUtils.haveSpaceEnvPermissions).toHaveBeenCalledWith(dst, SPACE_OPERATION.MODIFY)
        expect(spacesPermsUtils.haveSpaceEnvPermissions).not.toHaveBeenCalledWith(dst, SPACE_OPERATION.ADD)
        expect(spacesPermsUtils.haveSpaceEnvPermissions).not.toHaveBeenCalledWith(dst, SPACE_OPERATION.DELETE)
        expect(deleteSpy).not.toHaveBeenCalled()
        expect(filesUtils.copyFileContentToExisting).toHaveBeenCalledWith(src.realPath, dst.realPath)
        expect(emitSpy).toHaveBeenCalledWith('event', { user, space: dst, action: ACTION.UPDATE, rPath: dst.realPath })
      })

      it('should require delete and add when a copy replaces a directory', async () => {
        const src = makeSpace({ realPath: '/data/users/john/files/src.txt' })
        const dst = makeSpace({ realPath: '/data/users/john/files/destination' })
        setPathExists({ [src.realPath]: true, [path.dirname(dst.realPath)]: true, [dst.realPath]: true }, false)
        vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
        vi.mocked(spacesPermsUtils.haveSpaceEnvPermissions).mockImplementation(
          (_space, permission) => permission === SPACE_OPERATION.ADD || permission === SPACE_OPERATION.DELETE
        )
        const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValue(undefined)

        await service.copyMove(user, src, dst, false, true)

        expect(spacesPermsUtils.haveSpaceEnvPermissions).toHaveBeenCalledWith(dst, SPACE_OPERATION.ADD)
        expect(spacesPermsUtils.haveSpaceEnvPermissions).toHaveBeenCalledWith(dst, SPACE_OPERATION.DELETE)
        expect(deleteSpy).toHaveBeenCalledWith(user, dst, undefined, undefined, { preserveExactLocks: true })
        expect(filesUtils.copyFiles).toHaveBeenCalledWith(src.realPath, dst.realPath, true, false)
      })

      it.each([
        { operation: 'copy over an existing file', isMove: false, destinationIsDirectory: false },
        { operation: 'copy over an existing directory', isMove: false, destinationIsDirectory: true },
        { operation: 'move over an existing file', isMove: true, destinationIsDirectory: false }
      ])('should reject an add-only user attempting to $operation', async ({ isMove, destinationIsDirectory }) => {
        const src = makeSpace({ realPath: '/data/users/john/files/src.txt' })
        const dst = makeSpace({ realPath: '/data/users/john/files/destination' })
        prepareFileTransfer(src.realPath, dst.realPath, true)
        vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(destinationIsDirectory)
        vi.mocked(spacesPermsUtils.haveSpaceEnvPermissions).mockImplementation((_space, permission) => permission === SPACE_OPERATION.ADD)

        await expect(service.copyMove(user, src, dst, isMove, true)).rejects.toMatchObject({
          httpCode: HttpStatus.FORBIDDEN,
          message: 'You are not allowed to copy/move on the destination'
        })
        expectNoWriteOperations()
      })
    })

    it('should move across spaces, update the database and invalidate the affected shares', async () => {
      const src = makeSpace({
        id: 21,
        url: 'files/personal/src.txt',
        realPath: '/src-base/src.txt',
        realBasePath: '/src-base',
        dbFile: { ownerId: '7', path: 'src.txt', inTrash: false }
      })
      const dst = makeSpace({
        id: '22',
        url: 'files/project/dst.txt',
        realPath: '/dst-base/dst.txt',
        realBasePath: '/dst-base',
        dbFile: { ownerId: null, spaceId: '22', path: 'dst.txt', inTrash: false },
        storageQuota: null
      })
      setPathExists(
        {
          [src.realPath]: true,
          [path.dirname(dst.realPath)]: true,
          [dst.realPath]: false
        },
        false
      )
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false)
      const sourceLockCleanup = makeLockCleanup()
      filesLockManager.prepareCleanup.mockResolvedValueOnce(sourceLockCleanup)
      sharesQueries.permissionAliasesForFile.mockResolvedValueOnce({ shareAliases: ['source-share'], spaceAliases: ['anchored-space'] })
      const emitSpy = vi.spyOn(FileEvent, 'emit')

      await service.copyMove(user, src, dst, true)

      expect(filesLockManager.prepareCleanup).toHaveBeenCalledWith(user, src.dbFile, {
        includeExact: true,
        includeDescendants: false
      })
      expect(filesLockManager.prepareCleanup.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(filesUtils.moveFiles).mock.invocationCallOrder[0])
      expect(filesUtils.moveFiles).toHaveBeenCalledWith('/src-base/src.txt', '/dst-base/dst.txt', false)
      expect(sourceLockCleanup.remove).toHaveBeenCalledOnce()
      expect(vi.mocked(filesUtils.moveFiles).mock.invocationCallOrder[0]).toBeLessThan(sourceLockCleanup.remove.mock.invocationCallOrder[0])
      expect(filesTasksTransfer.move).not.toHaveBeenCalled()
      expect(filesQueries.moveFiles).toHaveBeenCalledWith(src.dbFile, dst.dbFile, false)
      expect(sharesQueries.clearCachePermissionEntries).toHaveBeenCalledWith(['source-share'])
      expect(filesQueries.moveFiles).toHaveBeenCalledBefore(sharesQueries.clearCachePermissionEntries)
      expect(spacesQueries.clearCachePermissionEntries).toHaveBeenCalledWith('anchored-space')
      expect(filesQueries.moveFiles).toHaveBeenCalledBefore(spacesQueries.clearCachePermissionEntries)
      expect(emitSpy).toHaveBeenCalledWith('event', { user, space: src, action: ACTION.DELETE_PERMANENTLY, rPath: '/src-base/src.txt' })
      expect(emitSpy).toHaveBeenCalledWith('event', { user, space: dst, action: ACTION.ADD, rPath: '/dst-base/dst.txt' })
    })

    describe('source locks', () => {
      it('should clean exact and descendant source locks after moving a directory', async () => {
        const src = makeSpace({
          realPath: '/data/users/john/files/source',
          dbFile: { ownerId: '7', path: 'source', inTrash: false }
        })
        const dst = makeSpace({
          realPath: '/data/users/john/files/destination',
          dbFile: { ownerId: '7', path: 'destination', inTrash: false }
        })
        const sourceLockCleanup = makeLockCleanup()
        setPathExists(
          {
            [src.realPath]: true,
            [path.dirname(dst.realPath)]: true,
            [dst.realPath]: false
          },
          false
        )
        vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(true)
        filesLockManager.prepareCleanup.mockResolvedValueOnce(sourceLockCleanup)

        await service.copyMove(user, src, dst, true)

        expect(filesLockManager.prepareCleanup).toHaveBeenCalledWith(user, src.dbFile, {
          includeExact: true,
          includeDescendants: true
        })
        expect(filesLockManager.prepareCleanup.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(filesUtils.moveFiles).mock.invocationCallOrder[0])
        expect(sourceLockCleanup.remove).toHaveBeenCalledOnce()
      })

      it('should preserve locks when moving only changes the resource path casing', async () => {
        const src = makeSpace({
          url: 'files/personal/code.ts',
          realPath: '/data/users/john/files/code.ts',
          dbFile: { ownerId: '7', path: 'code.ts', inTrash: false }
        })
        const dst = makeSpace({
          url: 'files/personal/code.TS',
          realPath: '/data/users/john/files/code.TS',
          dbFile: { ownerId: '7', path: 'code.TS', inTrash: false }
        })
        prepareFileTransfer(src.realPath, dst.realPath, true)
        filesLockManager.isSameLockResource.mockReturnValueOnce(true)
        const deleteSpy = vi.spyOn(service, 'delete')

        await service.copyMove(user, src, dst, true, true)

        expect(filesLockManager.isSameLockResource).toHaveBeenCalledWith(src.dbFile, dst.dbFile)
        expect(deleteSpy).not.toHaveBeenCalled()
        expect(filesUtils.moveFiles).toHaveBeenCalledWith(src.realPath, dst.realPath, true)
        expect(filesLockManager.prepareCleanup).not.toHaveBeenCalled()
        expect(filesQueries.moveFiles).toHaveBeenCalledWith(src.dbFile, dst.dbFile, false)
      })

      it('should not preserve locks for caseless physical paths in different lock scopes', async () => {
        const src = makeSpace({
          url: 'files/personal/report.txt',
          realPath: '/data/Roots/report.txt',
          dbFile: { ownerId: '7', path: 'report.txt', inTrash: false }
        })
        const dst = makeSpace({
          url: 'files/project/report.txt',
          realPath: '/data/roots/report.txt',
          dbFile: { ownerId: null, spaceId: '22', path: 'report.txt', inTrash: false }
        })
        const sourceLockCleanup = makeLockCleanup()
        prepareFileTransfer(src.realPath, dst.realPath, true)
        filesLockManager.prepareCleanup.mockResolvedValueOnce(sourceLockCleanup)
        const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValue(undefined)

        await service.copyMove(user, src, dst, true, true)

        expect(filesLockManager.isSameLockResource).toHaveBeenCalledWith(src.dbFile, dst.dbFile)
        expect(filesLockManager.prepareCleanup).toHaveBeenCalledWith(user, src.dbFile, {
          includeExact: true,
          includeDescendants: false
        })
        expect(deleteSpy).toHaveBeenCalledWith(user, dst, undefined, undefined, { preserveExactLocks: true })
        expect(sourceLockCleanup.remove).toHaveBeenCalledOnce()
      })
    })

    describe('trash restoration', () => {
      const prepareExternalRootOverwriteRestore = (task?: Record<string, any>, destinationName = 'report.txt') => {
        const trashDbScope = { ownerId: null, spaceId: '11', spaceExternalRootId: null, shareExternalId: null, inTrash: true }
        const src = makeSpace({
          id: '11',
          repository: 'trash',
          url: 'trash/project/documents/report.txt',
          inTrashRepository: true,
          inPersonalSpace: false,
          realPath: '/data/spaces/project/trash/documents/report.txt',
          realBasePath: '/data/spaces/project/trash',
          dbFile: { ...trashDbScope, path: 'documents/report.txt' },
          task
        })
        const dst = makeSpace({
          id: '11',
          url: `files/project/archive/documents/${destinationName}`,
          inPersonalSpace: false,
          realPath: `/mnt/archive/documents/${destinationName}`,
          realBasePath: '/mnt/archive',
          dbFile: {
            ownerId: null,
            spaceId: '11',
            spaceExternalRootId: '22',
            shareExternalId: null,
            path: `documents/${destinationName}`,
            inTrash: false
          }
        })
        const datedTrashFile = '/data/spaces/project/trash/documents/report-2026.txt'
        vi.mocked(spacesPathUtils.trashTargetFromSpace).mockReturnValueOnce({
          dbScope: trashDbScope,
          mode: 'trash',
          path: '/data/spaces/project/trash',
          temporaryRoot: '/data/spaces/project/tmp'
        })
        setPathExists(
          {
            [src.realPath]: true,
            [path.dirname(src.realPath)]: true,
            [path.dirname(dst.realPath)]: true,
            [dst.realPath]: true,
            [datedTrashFile]: false
          },
          false
        )
        vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(false)
        vi.mocked(filesUtils.uniqueDatedFilePath).mockResolvedValueOnce({ isDir: false, path: datedTrashFile })
        return {
          datedTrashDb: { ...trashDbScope, path: 'documents/report-2026.txt' },
          datedTrashFile,
          dst,
          src
        }
      }

      it('should reject copying or moving the trash root', async () => {
        const trashRoot = makeTrashSpace({
          url: 'trash/personal',
          realPath: '/data/users/john/trash',
          dbFile: { ...targetTrashDbScope, path: '.' },
          paths: []
        })
        const destination = makeSpace({ realPath: '/data/users/john/files/restored-trash' })

        await expect(service.copyMove(user, trashRoot, destination, false)).rejects.toEqual(
          new FileError(HttpStatus.METHOD_NOT_ALLOWED, 'The trash root cannot be copied or moved')
        )
        await expect(service.copyMove(user, trashRoot, destination, true)).rejects.toEqual(
          new FileError(HttpStatus.METHOD_NOT_ALLOWED, 'The trash root cannot be copied or moved')
        )

        expect(filesUtils.copyFiles).not.toHaveBeenCalled()
        expect(filesUtils.moveFiles).not.toHaveBeenCalled()
      })

      it('should restore a space-trash entry into an external root with the destination db scope', async () => {
        const src = makeSpace({
          id: '11',
          repository: 'trash',
          url: 'trash/project/documents/report.txt',
          inTrashRepository: true,
          inPersonalSpace: false,
          realPath: '/data/spaces/project/trash/documents/report.txt',
          realBasePath: '/data/spaces/project/trash',
          dbFile: {
            ownerId: null,
            spaceId: '11',
            spaceExternalRootId: null,
            shareExternalId: null,
            path: 'documents/report.txt',
            inTrash: true
          }
        })
        const dst = makeSpace({
          id: '11',
          url: 'files/project/archive/restored/report.txt',
          inPersonalSpace: false,
          realPath: '/mnt/archive/restored/report.txt',
          realBasePath: '/mnt/archive',
          dbFile: {
            ownerId: null,
            spaceId: '11',
            spaceExternalRootId: '22',
            shareExternalId: null,
            path: 'restored/report.txt',
            inTrash: false
          }
        })
        prepareFileTransfer(src.realPath, dst.realPath)

        await service.copyMove(user, src, dst, true)

        expect(filesUtils.moveFiles).toHaveBeenCalledWith(src.realPath, dst.realPath, false)
        expect(filesQueries.moveFiles).toHaveBeenCalledWith(src.dbFile, dst.dbFile, false)
      })

      it.each(['report.txt', 'REPORT.txt'])('should clear destination permissions before restoring over %s', async (destinationName) => {
        const { datedTrashDb, datedTrashFile, dst, src } = prepareExternalRootOverwriteRestore(undefined, destinationName)
        const trashCandidate = path.join(path.dirname(src.realPath), destinationName)
        if (trashCandidate !== src.realPath) vi.spyOn(fs, 'realpath').mockResolvedValue(src.realPath)
        const contents = new Map([
          [src.realPath.toLowerCase(), 'trashed content'],
          [dst.realPath.toLowerCase(), 'active content']
        ])
        const moveContent = async (source: string, destination: string): Promise<void> => {
          const content = contents.get(source.toLowerCase())
          if (content === undefined) throw new Error(`Missing file ${source}`)
          contents.delete(source.toLowerCase())
          contents.set(destination.toLowerCase(), content)
        }
        sharesQueries.permissionAliasesForFile.mockImplementation(async (file) =>
          file.path === dst.dbFile.path && !file.inTrash
            ? { shareAliases: ['destination-share'], spaceAliases: ['destination-anchor-space'] }
            : { shareAliases: [], spaceAliases: [] }
        )
        const replacementSteps: string[] = []
        filesQueries.moveFiles.mockImplementationOnce(async () => {
          await setImmediate()
          replacementSteps.push('database')
        })
        sharesQueries.clearCachePermissionEntries.mockImplementationOnce(async () => {
          expect(replacementSteps).toContain('database')
          await setImmediate()
          replacementSteps.push('share permissions')
        })
        spacesQueries.clearCachePermissionEntries.mockImplementationOnce(async () => {
          expect(replacementSteps).toContain('database')
          await setImmediate()
          replacementSteps.push('space permissions')
        })
        vi.mocked(filesUtils.moveFiles)
          .mockImplementationOnce(moveContent)
          .mockImplementationOnce(async (source, destination) => {
            expect(replacementSteps).toEqual(expect.arrayContaining(['share permissions', 'space permissions']))
            await moveContent(source, destination)
          })

        await service.copyMove(user, src, dst, true, true)

        expect(contents.get(dst.realPath.toLowerCase())).toBe('trashed content')
        expect(contents.get(datedTrashFile.toLowerCase())).toBe('active content')
        expect(filesUtils.uniqueDatedFilePath).toHaveBeenCalledWith(trashCandidate, false)
        expect(filesUtils.moveFiles).toHaveBeenCalledTimes(2)
        expect(filesUtils.moveFiles).toHaveBeenNthCalledWith(1, dst.realPath, datedTrashFile, true)
        expect(filesUtils.moveFiles).toHaveBeenNthCalledWith(2, src.realPath, dst.realPath, true)
        expect(filesQueries.moveFiles).toHaveBeenCalledTimes(2)
        expect(filesQueries.moveFiles).toHaveBeenNthCalledWith(1, dst.dbFile, datedTrashDb, false)
        expect(filesQueries.moveFiles).toHaveBeenNthCalledWith(2, src.dbFile, dst.dbFile, false)
        expect(sharesQueries.clearCachePermissionEntries).toHaveBeenCalledWith(['destination-share'])
        expect(spacesQueries.clearCachePermissionEntries).toHaveBeenCalledWith('destination-anchor-space')
      })

      it('should update an occupied external-root file without deleting it', async () => {
        const { dst, src } = prepareExternalRootOverwriteRestore()

        await service.copyMove(user, src, dst, false, true)

        expect(filesUtils.moveFiles).not.toHaveBeenCalled()
        expect(filesUtils.copyFileContentToExisting).toHaveBeenCalledWith(src.realPath, dst.realPath)
        expect(filesQueries.moveFiles).not.toHaveBeenCalled()
      })

      it('should preserve the trash source until an overwrite move task commits', async () => {
        const task = { id: 'task-restore', type: FILE_OPERATION.MOVE, cacheKey: 'task-restore', props: {} }
        const { datedTrashDb, datedTrashFile, dst, src } = prepareExternalRootOverwriteRestore(task)
        const signal = new AbortController().signal
        filesTasksTransfer.move.mockImplementationOnce(async (...args: any[]) => {
          const deleteDestination = args[6] as () => Promise<void>
          await deleteDestination()
          return undefined
        })

        await service.copyMove(user, src, dst, true, true, false, undefined, signal)

        expect(filesTasksTransfer.move).toHaveBeenCalledWith(user, src, dst, true, false, signal, expect.any(Function), undefined)
        expect(filesUtils.moveFiles).toHaveBeenCalledOnce()
        expect(filesUtils.moveFiles).toHaveBeenCalledWith(dst.realPath, datedTrashFile, true)
        expect(filesQueries.moveFiles).toHaveBeenCalledTimes(2)
        expect(filesQueries.moveFiles).toHaveBeenNthCalledWith(1, dst.dbFile, datedTrashDb, false)
        expect(filesQueries.moveFiles).toHaveBeenNthCalledWith(2, src.dbFile, dst.dbFile, false)
      })
    })

    it.each([false, true])('should update the database before reporting a move source cleanup failure (task: %s)', async (taskMove) => {
      const src = makeSpace({
        url: 'files/source/src.txt',
        realPath: '/src-base/src.txt',
        dbFile: { ownerId: '7', path: 'src.txt', inTrash: false },
        ...(taskMove && { task: { id: 'task-move', type: FILE_OPERATION.MOVE, cacheKey: 'task-move', props: {} } })
      })
      const dst = makeSpace({
        url: 'files/destination/dst.txt',
        realPath: '/dst-base/dst.txt',
        dbFile: { ownerId: '7', path: 'dst.txt', inTrash: false }
      })
      const signal = taskMove ? new AbortController().signal : undefined
      const cause = new Error('cleanup failed')
      const cleanupError = new SourceCleanupError(src.realPath, dst.realPath, { cause })
      const sourceLockCleanup = makeLockCleanup()
      prepareFileTransfer(src.realPath, dst.realPath)
      filesLockManager.prepareCleanup.mockResolvedValueOnce(sourceLockCleanup)
      if (taskMove) filesTasksTransfer.move.mockResolvedValueOnce(cleanupError)
      else vi.mocked(filesUtils.moveFilesWithCleanup).mockResolvedValueOnce(cleanupError)

      await expect(service.copyMove(user, src, dst, true, false, false, undefined, signal)).rejects.toBe(taskMove ? cleanupError : cause)

      expect(filesLockManager.prepareCleanup).toHaveBeenCalledWith(user, src.dbFile, {
        includeExact: true,
        includeDescendants: false
      })
      if (taskMove) expect(filesTasksTransfer.move).toHaveBeenCalledWith(user, src, dst, false, false, signal, expect.any(Function), undefined)
      else expect(filesUtils.moveFilesWithCleanup).toHaveBeenCalledWith(src.realPath, dst.realPath, false, undefined)
      expect(filesVersions.moveWithHistory).toHaveBeenCalledWith(
        user,
        { scope: src, path: src.realPath },
        { scope: dst, path: dst.realPath },
        expect.any(Function)
      )
      expect(filesUtils.moveFiles).not.toHaveBeenCalled()
      expect(sourceLockCleanup.remove).not.toHaveBeenCalled()
      expect(filesQueries.moveFiles).toHaveBeenCalledWith(src.dbFile, dst.dbFile, false)
    })

    it('should use the regular move path for a non-cancellable move task', async () => {
      const src = makeSpace({
        realPath: '/data/users/john/files/src.txt',
        dbFile: { ownerId: '7', path: 'src.txt', inTrash: false },
        task: { id: 'task-move', type: FILE_OPERATION.MOVE, cacheKey: 'task-move', props: {} }
      })
      const dst = makeSpace({
        realPath: '/data/users/john/files/dst.txt',
        dbFile: { ownerId: '7', path: 'dst.txt', inTrash: false }
      })
      prepareFileTransfer(src.realPath, dst.realPath)

      await service.copyMove(user, src, dst, true)

      expect(filesUtils.moveFiles).toHaveBeenCalledWith(src.realPath, dst.realPath, false)
      expect(filesTasksTransfer.move).not.toHaveBeenCalled()
    })

    it.each([false, true])('should track a direct copy overwrite without deleting the destination (mtime failure: %s)', async (mtimeFails) => {
      const src = makeSpace({
        realPath: '/data/users/john/files/src.txt',
        dbFile: { ownerId: '7', path: 'src.txt', inTrash: false }
      })
      const dst = makeSpace({
        realPath: '/data/users/john/files/dst.txt',
        dbFile: { ownerId: '7', path: 'dst.txt', inTrash: false }
      })
      prepareFileTransfer(src.realPath, dst.realPath, true)
      const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValueOnce(undefined)
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      const dav = { depth: DEPTH.RESOURCE as const, lockTokens: ['destination-token'] }
      const versionTarget = { type: 'user' as const, id: user.id, login: user.login, relativePath: 'dst.txt' }
      const mtimeError = new Error('Unable to set mtime')
      if (mtimeFails) vi.mocked(filesUtils.touchFile).mockRejectedValueOnce(mtimeError)
      vi.mocked(filesVersions.writeInPlace).mockImplementationOnce(async (_user, _space, write) => {
        expect(filesUtils.copyFileContentToExisting).not.toHaveBeenCalled()
        expect(filesUtils.touchFile).not.toHaveBeenCalled()
        await write()
        expect(filesUtils.touchFile).toHaveBeenCalledWith(dst.realPath, 1710000500)
        return versionTarget
      })

      const result = service.copyMove(user, src, dst, false, true, false, dav, undefined, 1710000500)
      if (mtimeFails) await expect(result).rejects.toBe(mtimeError)
      else await expect(result).resolves.toBeUndefined()

      expect(deleteSpy).not.toHaveBeenCalled()
      expect(filesVersions.writeInPlace).toHaveBeenCalledWith(user, dst, expect.any(Function), { path: src.realPath })
      expect(filesUtils.copyFileContentToExisting).toHaveBeenCalledWith(src.realPath, dst.realPath)
      expect(filesTasksTransfer.copy).not.toHaveBeenCalled()
      expect(emitSpy).toHaveBeenCalledWith('event', { user, space: dst, action: ACTION.UPDATE, rPath: dst.realPath, versionTarget })
    })

    it('should preserve the existing destination during a file overwrite task', async () => {
      const src = makeSpace({
        realPath: '/data/users/john/files/src.txt',
        dbFile: { ownerId: '7', path: 'src.txt', inTrash: false },
        task: { id: 'task-copy', type: FILE_OPERATION.COPY, cacheKey: 'task-copy', props: {} }
      })
      const dst = makeSpace({
        realPath: '/data/users/john/files/dst.txt',
        dbFile: { ownerId: '7', path: 'dst.txt', inTrash: false }
      })
      prepareFileTransfer(src.realPath, dst.realPath, true)
      const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValueOnce(undefined)
      const signal = new AbortController().signal
      const dav = { depth: DEPTH.RESOURCE as const, lockTokens: ['destination-token'] }

      await service.copyMove(user, src, dst, false, true, false, dav, signal)

      expect(filesTasksTransfer.copy).toHaveBeenCalledWith(user, src, dst, {
        deleteDestination: expect.any(Function),
        destinationMode: 'update',
        isDirectory: false,
        overwrite: true,
        overwriteFile: expect.any(Function),
        recursive: false,
        signal
      })
      expect(deleteSpy).not.toHaveBeenCalled()
      expect(src.task.props).toMatchObject({ progress: 40, size: 40, totalSize: 100 })
    })

    it('should delete an existing directory before publishing a copy task', async () => {
      const src = makeSpace({
        realPath: '/data/users/john/files/src.txt',
        dbFile: { ownerId: '7', path: 'src.txt', inTrash: false },
        task: { id: 'task-copy', type: FILE_OPERATION.COPY, cacheKey: 'task-copy', props: {} }
      })
      const dst = makeSpace({
        realPath: '/data/users/john/files/destination',
        dbFile: { ownerId: '7', path: 'destination', inTrash: false }
      })
      setPathExists({ [src.realPath]: true, [path.dirname(dst.realPath)]: true, [dst.realPath]: true }, false)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
      const deleteSpy = vi.spyOn(service, 'delete').mockResolvedValueOnce(undefined)
      const signal = new AbortController().signal

      await service.copyMove(user, src, dst, false, true, false, undefined, signal)

      expect(filesTasksTransfer.copy).toHaveBeenCalledWith(user, src, dst, {
        deleteDestination: expect.any(Function),
        destinationMode: 'replace',
        isDirectory: false,
        overwrite: true,
        recursive: false,
        signal
      })
      expect(deleteSpy).toHaveBeenCalledWith(user, dst, undefined, undefined, { preserveExactLocks: true })
    })
  })

  describe('delete', () => {
    it('should empty all trash-root entries through a task without deleting the root', async () => {
      const trashRoot = makeTrashSpace({
        url: 'trash/personal',
        realPath: '/data/users/john/trash',
        dbFile: { ...targetTrashDbScope, path: '.' },
        paths: [],
        task: { id: 'empty-trash', type: FILE_OPERATION.DELETE, cacheKey: 'empty-trash', props: {} }
      })
      const entries = [
        { name: 'old.txt', isDirectory: () => false, isFile: () => true },
        { name: 'archive', isDirectory: () => true, isFile: () => false },
        { name: '.hidden', isDirectory: () => false, isFile: () => true },
        { name: '.sync-in-tmp', isDirectory: () => true, isFile: () => false }
      ] as any
      vi.spyOn(fs, 'readdir').mockResolvedValueOnce(entries)
      vi.mocked(filesUtils.isPathExists).mockResolvedValue(true)
      vi.mocked(filesUtils.isPathIsDir).mockImplementation(async (filePath: string) => filePath.endsWith('/archive'))
      spacesManager.spaceEnv.mockImplementation(async (_user: any, segments: string[]) => {
        const name = segments.at(-1) as string
        return makeTrashSpace({
          url: segments.join('/'),
          realPath: path.join(trashRoot.realPath, name),
          dbFile: { ...targetTrashDbScope, path: name },
          paths: [name]
        })
      })
      await service.delete(user, trashRoot)

      expect(spacesManager.spaceEnv).toHaveBeenCalledTimes(3)
      expect(spacesManager.spaceEnv).toHaveBeenNthCalledWith(1, user, ['trash', 'personal', 'old.txt'])
      expect(spacesManager.spaceEnv).toHaveBeenNthCalledWith(2, user, ['trash', 'personal', 'archive'])
      expect(spacesManager.spaceEnv).toHaveBeenNthCalledWith(3, user, ['trash', 'personal', '.hidden'])
      expect(filesUtils.removeFiles).toHaveBeenCalledWith('/data/users/john/trash/old.txt')
      expect(filesUtils.removeFiles).toHaveBeenCalledWith('/data/users/john/trash/archive')
      expect(filesUtils.removeFiles).toHaveBeenCalledWith('/data/users/john/trash/.hidden')
      expect(filesUtils.removeFiles).not.toHaveBeenCalledWith(trashRoot.realPath)
      expect(filesQueries.deleteFiles).toHaveBeenCalledTimes(3)
    })

    it('should empty the trash root synchronously and forward WebDAV lock tokens', async () => {
      const trashRoot = makeTrashSpace({
        url: 'trash/personal',
        realPath: '/data/users/john/trash',
        dbFile: { ...targetTrashDbScope, path: '.' },
        paths: []
      })
      const childSpace = makeTrashSpace({
        url: 'trash/personal/old.txt',
        realPath: '/data/users/john/trash/old.txt',
        dbFile: { ...targetTrashDbScope, path: 'old.txt' },
        paths: ['old.txt']
      })
      vi.spyOn(fs, 'readdir').mockResolvedValueOnce([{ name: 'old.txt', isDirectory: () => false, isFile: () => true }] as any)
      vi.mocked(filesUtils.isPathExists).mockResolvedValue(true)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(false)
      spacesManager.spaceEnv.mockResolvedValueOnce(childSpace)
      sharesManager.removeSharesFromFile.mockResolvedValueOnce(['anchored-space'])

      await service.delete(user, trashRoot, { lockTokens: ['webdav-token'] })

      expect(filesUtils.removeFiles).toHaveBeenCalledWith(childSpace.realPath)
      expect(filesUtils.removeFiles).not.toHaveBeenCalledWith(trashRoot.realPath)
      expect(filesLockManager.checkConflicts).toHaveBeenCalledWith(trashRoot.dbFile, DEPTH.RESOURCE, {
        userId: user.id,
        lockTokens: ['webdav-token']
      })
      expect(filesLockManager.checkConflicts).toHaveBeenCalledWith(childSpace.dbFile, DEPTH.RESOURCE, {
        userId: user.id,
        lockTokens: ['webdav-token']
      })
      expect(sharesManager.removeSharesFromFile).toHaveBeenCalledExactlyOnceWith(childSpace.dbFile, false, expect.objectContaining({ tx }), undefined)
      expect(filesQueries.deleteFiles).toHaveBeenCalledExactlyOnceWith(childSpace.dbFile, false, tx, undefined)
      expect(spacesQueries.clearCachePermissionEntries).toHaveBeenCalledWith('anchored-space')
      expect(filesQueries.deleteFiles).toHaveBeenCalledBefore(vi.mocked(filesUtils.removeFiles))
      expect(vi.mocked(filesUtils.removeFiles)).toHaveBeenCalledBefore(spacesQueries.clearCachePermissionEntries)
    })

    it('should reject an exact trash-root lock before enumerating its children', async () => {
      const trashRoot = makeTrashSpace({
        url: 'trash/personal',
        realPath: '/data/users/john/trash',
        dbFile: { ...targetTrashDbScope, path: '.' },
        paths: []
      })
      const lockError = new LockConflict({ dbFilePath: '.' } as any, 'Lock conflict')
      const readdirSpy = vi.spyOn(fs, 'readdir')
      filesLockManager.checkConflicts.mockRejectedValueOnce(lockError)

      await expect(service.delete(user, trashRoot, { lockTokens: [] })).rejects.toBe(lockError)

      expect(filesLockManager.checkConflicts).toHaveBeenCalledWith(trashRoot.dbFile, DEPTH.RESOURCE, {
        userId: user.id,
        lockTokens: []
      })
      expect(readdirSpy).not.toHaveBeenCalled()
    })

    it('should preserve WebDAV errors when emptying the trash synchronously', async () => {
      const trashRoot = makeTrashSpace({ url: 'trash/personal', realPath: '/data/users/john/trash', paths: [] })
      const childSpace = makeTrashSpace({
        url: 'trash/personal/locked',
        realPath: '/data/users/john/trash/locked',
        dbFile: { ...targetTrashDbScope, path: 'locked' },
        paths: ['locked']
      })
      const lockError = new LockConflict({ dbFilePath: 'locked' } as any, 'Lock conflict')
      vi.spyOn(fs, 'readdir').mockResolvedValueOnce([{ name: 'locked', isDirectory: () => true, isFile: () => false }] as any)
      vi.mocked(filesUtils.isPathExists).mockResolvedValue(true)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(true)
      spacesManager.spaceEnv.mockResolvedValueOnce(childSpace)
      filesLockManager.checkConflicts.mockResolvedValueOnce(undefined).mockRejectedValueOnce(lockError)

      await expect(service.delete(user, trashRoot, { lockTokens: [] })).rejects.toBe(lockError)

      expect(filesUtils.removeFiles).not.toHaveBeenCalled()
    })

    it('should abort before filesystem deletion when the exact locks cannot be captured', async () => {
      const space = makeTrashSpace({ realPath: '/data/users/john/trash/locked-directory' })
      const error = new RangeError('Too many locks')
      vi.mocked(filesUtils.isPathExists).mockResolvedValue(true)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(true)
      filesLockManager.prepareCleanup.mockRejectedValueOnce(error)

      await expect(service.delete(user, space)).rejects.toBe(error)

      expect(filesUtils.removeFiles).not.toHaveBeenCalled()
    })

    it('should remove the shares and database entries before permanently deleting a directory in trash', async () => {
      const space = makeTrashSpace({
        realPath: '/data/users/john/trash/folder',
        dbFile: { ...targetTrashDbScope, path: 'folder' }
      })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(true)
      const lockCleanup = makeLockCleanup()
      filesLockManager.prepareCleanup.mockResolvedValueOnce(lockCleanup)
      const emitSpy = vi.spyOn(FileEvent, 'emit')

      await service.delete(user, space)

      expect(filesUtils.removeFiles).toHaveBeenCalledWith(space.realPath)
      expect(filesVersions.removeWithHistory).toHaveBeenCalledWith({ user, space }, expect.any(Function))
      expect(filesLockManager.checkConflicts).toHaveBeenCalledWith(space.dbFile, DEPTH.RESOURCE, {
        userId: user.id,
        lockTokens: undefined
      })
      expect(filesLockManager.prepareCleanup).toHaveBeenCalledWith(user, space.dbFile, {
        includeExact: true,
        includeDescendants: true
      })
      expect(sharesManager.removeSharesFromFile).toHaveBeenCalledExactlyOnceWith(space.dbFile, true, expect.objectContaining({ tx }), undefined)
      expect(filesQueries.deleteFiles).toHaveBeenCalledExactlyOnceWith(space.dbFile, true, tx, undefined)
      expect(sharesManager.removeSharesFromFile).toHaveBeenCalledBefore(filesQueries.deleteFiles)
      expect(filesQueries.deleteFiles).toHaveBeenCalledBefore(vi.mocked(filesUtils.removeFiles))
      expect(lockCleanup.remove).toHaveBeenCalledOnce()
      expect(vi.mocked(filesUtils.removeFiles).mock.invocationCallOrder[0]).toBeLessThan(lockCleanup.remove.mock.invocationCallOrder[0])
      expect(emitSpy).toHaveBeenCalledWith('event', { user, space, action: ACTION.DELETE_PERMANENTLY, rPath: space.realPath })
    })

    it('should leave a trash item in place if its database cleanup fails', async () => {
      const space = makeTrashSpace()
      const lockCleanup = makeLockCleanup()
      const error = new Error('Unable to delete file records')
      vi.mocked(filesUtils.isPathExists).mockResolvedValue(true)
      filesLockManager.prepareCleanup.mockResolvedValue(lockCleanup)
      sharesManager.removeSharesFromFile.mockResolvedValue(['anchored-space'])
      filesQueries.deleteFiles.mockRejectedValueOnce(error)
      const emitSpy = vi.spyOn(FileEvent, 'emit')

      await expect(service.delete(user, space)).rejects.toBe(error)

      expect(filesUtils.removeFiles).not.toHaveBeenCalled()
      expect(spacesQueries.clearCachePermissionEntries).not.toHaveBeenCalled()
      expect(lockCleanup.remove).not.toHaveBeenCalled()
      expect(emitSpy).not.toHaveBeenCalled()
    })

    it('should preserve exact locks while deleting an overwritten directory and clean its descendants', async () => {
      const space = makeTrashSpace({
        realPath: '/data/users/john/trash/folder',
        dbFile: { ...targetTrashDbScope, path: 'folder' }
      })
      const lockCleanup = makeLockCleanup()
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(true)
      filesLockManager.prepareCleanup.mockResolvedValueOnce(lockCleanup)

      await service.delete(user, space, { lockTokens: ['destination-token'] }, undefined, { preserveExactLocks: true })

      expect(filesLockManager.checkConflicts).toHaveBeenCalledWith(space.dbFile, DEPTH.RESOURCE, {
        userId: user.id,
        lockTokens: ['destination-token']
      })
      expect(filesLockManager.prepareCleanup).toHaveBeenCalledWith(user, space.dbFile, {
        includeExact: false,
        includeDescendants: true
      })
      expect(lockCleanup.remove).toHaveBeenCalledOnce()
    })

    it('should reject before deleting when the trash target is not available', async () => {
      const space = makeSpace({ realPath: '/data/users/john/files/no-trash.txt', inTrashRepository: false })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false)
      vi.mocked(spacesPathUtils.trashTargetFromSpace).mockReturnValueOnce(null)
      const emitSpy = vi.spyOn(FileEvent, 'emit')

      await expect(service.delete(user, space)).rejects.toMatchObject({
        name: FileError.name,
        httpCode: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'Unable to resolve trash target'
      })

      expect(filesUtils.makeDir).not.toHaveBeenCalled()
      expect(filesUtils.removeFiles).not.toHaveBeenCalled()
      expect(filesUtils.moveFiles).not.toHaveBeenCalled()
      expect(filesTasksTransfer.delete).not.toHaveBeenCalled()
      expect(filesQueries.deleteFiles).not.toHaveBeenCalled()
      expect(emitSpy).not.toHaveBeenCalled()
    })

    it('should permanently delete external share content using its original database scope', async () => {
      const space = makeSpace({
        realPath: '/mnt/share/document.txt',
        inPersonalSpace: false,
        inSharesRepository: true,
        root: { externalPath: '/mnt/share' },
        dbFile: { shareExternalId: '12', path: 'document.txt', inTrash: false }
      })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(false)
      vi.mocked(spacesPathUtils.trashTargetFromSpace).mockRestore()
      const emitSpy = vi.spyOn(FileEvent, 'emit')

      await service.delete(user, space)

      expect(filesUtils.removeFiles).toHaveBeenCalledWith(space.realPath)
      expect(filesUtils.moveFiles).not.toHaveBeenCalled()
      expect(filesTasksTransfer.delete).not.toHaveBeenCalled()
      expect(sharesManager.removeSharesFromFile).toHaveBeenCalledExactlyOnceWith(space.dbFile, false, expect.objectContaining({ tx }), undefined)
      expect(filesQueries.deleteFiles).toHaveBeenCalledExactlyOnceWith(space.dbFile, false, tx, undefined)
      expect(emitSpy).toHaveBeenCalledWith('event', { user, space, action: ACTION.DELETE_PERMANENTLY, rPath: space.realPath })
    })

    it('should update the database before reporting an abortable delete source cleanup failure', async () => {
      const space = makeSpace({
        realPath: '/data/users/john/files/document.txt',
        dbFile: { ownerId: '7', path: 'documents/document.txt', inTrash: false },
        task: { id: 'task-delete', type: FILE_OPERATION.DELETE, cacheKey: 'task-delete', props: {} }
      })
      const trashFile = '/data/users/john/trash/documents/document.txt'
      const signal = new AbortController().signal
      const cleanupError = new SourceCleanupError(space.realPath, trashFile, { cause: new Error('cleanup failed') })
      prepareFileTransfer(space.realPath, trashFile)
      filesTasksTransfer.delete.mockResolvedValueOnce(cleanupError)

      await expect(service.delete(user, space, undefined, signal)).rejects.toBe(cleanupError)

      expect(filesTasksTransfer.delete).toHaveBeenCalledWith(user.id, space, trashFile, targetTmpRoot, false, signal, expect.any(Function), undefined)
      expect(filesUtils.moveFiles).not.toHaveBeenCalled()
      expect(filesQueries.moveFiles).toHaveBeenCalledWith(space.dbFile, { ...targetTrashDbScope, path: 'documents/document.txt' }, false)
      expect(filesQueries.deleteFiles).not.toHaveBeenCalled()
    })

    it('should purge only missing trash references when reusing a path with a case variant', async () => {
      const space = makeSpace({
        realPath: '/data/users/john/files/documents/REPORT.txt',
        dbFile: { ownerId: '7', path: 'documents/REPORT.txt', inTrash: false }
      })
      const trashFile = '/data/users/john/trash/documents/REPORT.txt'
      const existingTrashFile = '/data/users/john/trash/documents/report.txt'
      const trashDb = { ...targetTrashDbScope, path: 'documents/REPORT.txt' }
      prepareFileTransfer(space.realPath, trashFile)
      filesQueries.selectFileLocations.mockResolvedValueOnce([
        { id: '21', path: 'documents', name: 'report.txt' },
        { id: '22', path: 'documents', name: 'REPORT.txt' }
      ])
      vi.spyOn(filesUtils, 'fileStats').mockImplementation(async (realPath) => {
        if (realPath === existingTrashFile) return { isFile: () => true } as Awaited<ReturnType<typeof filesUtils.fileStats>>
      })
      sharesManager.removeSharesFromFile.mockResolvedValueOnce(['anchored-space'])
      const emitSpy = vi.spyOn(FileEvent, 'emit')

      await service.delete(user, space)

      expect(filesUtils.moveFiles).toHaveBeenCalledWith(space.realPath, trashFile, true)
      expect(filesTasksTransfer.delete).not.toHaveBeenCalled()
      expect(filesQueries.moveFiles).toHaveBeenCalledWith(space.dbFile, trashDb, false)
      expect(sharesManager.removeSharesFromFile).toHaveBeenCalledExactlyOnceWith(trashDb, undefined, expect.objectContaining({ tx }), ['22'])
      expect(filesQueries.deleteFiles).toHaveBeenCalledExactlyOnceWith(trashDb, undefined, tx, ['22'])
      expect(spacesQueries.clearCachePermissionEntries).toHaveBeenCalledWith('anchored-space')
      expect(spacesQueries.clearCachePermissionEntries).toHaveBeenCalledBefore(vi.mocked(filesUtils.moveFiles))
      expect(emitSpy).toHaveBeenCalledWith('event', { user, space, action: ACTION.DELETE, rPath: trashFile })
    })

    it('should rename a dangling trash symlink before moving a file with the same name', async () => {
      const space = makeSpace({
        realPath: '/data/users/john/files/report.txt',
        dbFile: { ownerId: '7', path: 'report.txt', inTrash: false }
      })
      const trashFile = '/data/users/john/trash/report.txt'
      const datedTrashFile = '/data/users/john/trash/report-2026.txt'
      prepareFileTransfer(space.realPath, trashFile)
      vi.spyOn(filesUtils, 'fileStats')
        .mockResolvedValue(undefined)
        .mockResolvedValueOnce({ isSymbolicLink: () => true } as Awaited<ReturnType<typeof filesUtils.fileStats>>)
      vi.mocked(filesUtils.uniqueDatedFilePath).mockResolvedValueOnce({ isDir: false, path: datedTrashFile })

      await service.delete(user, space)

      expect(filesUtils.uniqueDatedFilePath).toHaveBeenCalledExactlyOnceWith(trashFile, false)
      expect(filesUtils.moveFiles).toHaveBeenNthCalledWith(1, trashFile, datedTrashFile)
      expect(filesUtils.moveFiles).toHaveBeenNthCalledWith(2, space.realPath, trashFile, true)
    })

    it('should namespace an external-root entry in the space trash and preserve a collision', async () => {
      const sourceDb = {
        ownerId: null,
        spaceId: '11',
        spaceExternalRootId: '22',
        shareExternalId: null,
        path: 'documents/report.txt',
        inTrash: false
      }
      const trashDbScope = { ownerId: null, spaceId: '11', spaceExternalRootId: null, shareExternalId: null, inTrash: true }
      const trashDb = { ...trashDbScope, path: 'archive/documents/report.txt' }
      const space = makeSpace({
        id: '11',
        alias: 'project',
        inFilesRepository: true,
        inPersonalSpace: false,
        realPath: '/mnt/archive/documents/report.txt',
        root: { id: '22', alias: 'archive', externalPath: '/mnt/archive' },
        dbFile: sourceDb
      })
      const trashFile = '/data/spaces/project/trash/archive/documents/report.txt'
      const renamedTrashFile = '/data/spaces/project/trash/archive/documents/report-2026.txt'
      vi.mocked(spacesPathUtils.trashTargetFromSpace).mockReturnValueOnce({
        dbScope: trashDbScope,
        mode: 'trash',
        path: '/data/spaces/project/trash',
        temporaryRoot: '/data/spaces/project/tmp'
      })
      prepareFileTransfer(space.realPath, trashFile, true)
      vi.mocked(filesUtils.uniqueDatedFilePath).mockResolvedValueOnce({ isDir: false, path: renamedTrashFile })
      vi.spyOn(filesUtils, 'fileStats').mockResolvedValue(undefined)
      filesQueries.selectFileLocations.mockResolvedValueOnce([{ id: '23', path: 'archive/documents', name: 'report-2026.txt' }])
      sharesQueries.permissionAliasesForFile.mockImplementation(async (file) =>
        file.inTrash && file.path === trashDb.path
          ? { shareAliases: ['existing-trash-share'], spaceAliases: [] }
          : { shareAliases: [], spaceAliases: [] }
      )

      await service.delete(user, space)

      expect(filesUtils.moveFiles).toHaveBeenNthCalledWith(1, trashFile, renamedTrashFile)
      expect(filesUtils.moveFiles).toHaveBeenNthCalledWith(2, space.realPath, trashFile, true)
      expect(filesVersions.moveWithHistory).toHaveBeenNthCalledWith(
        1,
        user,
        { scope: space, path: space.realPath },
        { scope: trashDb, path: trashFile },
        expect.any(Function)
      )
      expect(filesVersions.moveWithHistory).toHaveBeenNthCalledWith(
        2,
        user,
        { scope: trashDb, path: trashFile },
        { scope: { ...trashDbScope, path: 'archive/documents/report-2026.txt' }, path: renamedTrashFile },
        expect.any(Function)
      )
      expect(filesQueries.moveFiles).toHaveBeenNthCalledWith(1, trashDb, { ...trashDbScope, path: 'archive/documents/report-2026.txt' }, false)
      expect(filesQueries.moveFiles).toHaveBeenNthCalledWith(2, sourceDb, trashDb, false)
      expect(filesQueries.deleteFiles).toHaveBeenCalledExactlyOnceWith(
        { ...trashDbScope, path: 'archive/documents/report-2026.txt' },
        undefined,
        tx,
        ['23']
      )
      expect(sharesQueries.clearCachePermissionEntries).toHaveBeenNthCalledWith(1, ['existing-trash-share'])
      expect(sharesQueries.clearCachePermissionEntries.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(filesUtils.moveFiles).mock.invocationCallOrder[1]
      )
    })
  })

  describe('downloadFromUrl', () => {
    describe('dto validation', () => {
      it('should accept http and https schemes', () => {
        expect(downloadFileSchema.parse({ url: 'https://example.org/file.txt' }).url).toBe('https://example.org/file.txt')
        expect(downloadFileSchema.parse({ url: 'http://example.org/file.txt' }).url).toBe('http://example.org/file.txt')
      })

      it('should reject non-http(s) schemes', () => {
        const invalidUrls = ['ftp://example.org/file.txt', 'file:///tmp/file.txt', 'ws://example.org/file.txt']
        for (const url of invalidUrls) {
          expect(() => downloadFileSchema.parse({ url })).toThrow()
        }
      })
    })

    it('should throw conflict when lock cannot be created', async () => {
      const space = makeSpace()
      filesLockManager.create.mockResolvedValueOnce([false, { key: 'other', owner: { id: '99' } }])

      await expect(service.downloadFromUrl(user, space, { url: 'https://example.org/file.txt' })).rejects.toBeInstanceOf(LockConflict)
    })

    it('should publish a download directly inside a native space root and emit task events', async () => {
      const filesPath = SpaceModel.getFilesPath('project')
      const destinationPath = path.join(filesPath, 'download-1.txt')
      const space = makeSpace({
        alias: 'project',
        url: 'files/project/download.txt',
        realPath: path.join(filesPath, 'download.txt'),
        realBasePath: filesPath,
        inPersonalSpace: false,
        inFilesRepository: true,
        paths: [],
        task: { id: 'task-1', type: FILE_OPERATION.DOWNLOAD, cacheKey: 'task-1', props: {} }
      })
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce(destinationPath)
      http.axiosRef
        .mockResolvedValueOnce({
          headers: { 'content-length': '55' },
          request: { socket: { remoteAddress: '8.8.8.8' } }
        })
        .mockResolvedValueOnce({
          data: Readable.from(['abc']),
          request: { socket: { remoteAddress: '8.8.8.8' } }
        })
      const taskEmitSpy = vi.spyOn(FileTaskEvent, 'emit')
      const fileEmitSpy = vi.spyOn(FileEvent, 'emit')
      const signal = new AbortController().signal

      await service.downloadFromUrl(user, space, { url: 'https://example.org/file.txt' }, signal)

      expect(space.task.props).toMatchObject({ progress: 1, size: 0, totalSize: 55 })
      expect(taskEmitSpy).toHaveBeenCalledWith('startWatch', space, destinationPath)
      expect(filesUtils.temporaryFilePath).toHaveBeenCalledWith(targetTmpRoot, user.id, destinationPath, FILE_OPERATION.DOWNLOAD, 'task-1')
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledWith(
        temporaryPath(FILE_OPERATION.DOWNLOAD, 'task-1', 'download-1.txt'),
        expect.anything(),
        expect.objectContaining({ limiter: expect.objectContaining({ consume: expect.any(Function) }), onProgress: expect.any(Function) })
      )
      expect(filesTasksTransfer.createByteProgressHandler).toHaveBeenCalledWith(space)
      expect(filesVersions.createWithHistory).toHaveBeenCalledExactlyOnceWith(user, space, expect.any(Function), {
        destinationPath,
        signal
      })
      expect(filesUtils.moveFiles).toHaveBeenCalledWith(temporaryPath(FILE_OPERATION.DOWNLOAD, 'task-1', 'download-1.txt'), destinationPath)
      expect(filesLockManager.create).toHaveBeenCalledWith(
        user,
        expect.objectContaining({ path: 'download-1.txt' }),
        expect.any(String),
        DEPTH.RESOURCE
      )
      expect(filesLockManager.removeLock).toHaveBeenCalledWith(space.dbFile, expect.objectContaining({ key: 'lock-1' }))
      expect(fileEmitSpy).toHaveBeenCalledWith('event', { user, space, action: ACTION.ADD, rPath: destinationPath })
    })

    it('should reject a remote download exceeding maxUploadSize before GET', async () => {
      const space = makeSpace()
      const tmpPath = `${targetTmpRoot}/server-user-7-download-direct-id-download.txt`
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce('/tmp/download.txt')
      vi.mocked(filesUtils.temporaryFilePath).mockReturnValueOnce(tmpPath)
      http.axiosRef.mockResolvedValueOnce({
        headers: { 'content-length': `${configuration.applications.files.transfers.maxUploadSize + 1}` },
        request: { socket: { remoteAddress: '8.8.8.8' } }
      })

      await expect(service.downloadFromUrl(user, space, { url: 'https://example.org/file.txt' })).rejects.toEqual(
        new FileError(HttpStatus.PAYLOAD_TOO_LARGE, FILE_ERROR.MAX_FILE_SIZE_EXCEEDED)
      )

      expect(http.axiosRef).toHaveBeenCalledTimes(1)
      expect(filesUtils.writeUploadFromStream).not.toHaveBeenCalled()
      expect(filesUtils.removeFiles).toHaveBeenCalledWith(tmpPath)
      expect(filesLockManager.removeLock).toHaveBeenCalledWith(space.dbFile, expect.objectContaining({ key: 'lock-1' }))
    })

    it('should cleanup partial file and skip ADD event when download write fails', async () => {
      const error = new FileError(HttpStatus.PAYLOAD_TOO_LARGE, FILE_ERROR.MAX_FILE_SIZE_EXCEEDED)
      const space = makeSpace()
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce('/tmp/download.txt')
      vi.mocked(filesUtils.temporaryFilePath).mockReturnValueOnce(`${targetTmpRoot}/server-user-7-download-direct-id-download.txt`)
      vi.mocked(filesUtils.writeUploadFromStream).mockRejectedValueOnce(error)
      http.axiosRef
        .mockResolvedValueOnce({
          headers: { 'content-length': '55' },
          request: { socket: { remoteAddress: '8.8.8.8' } }
        })
        .mockResolvedValueOnce({
          data: Readable.from(['abc']),
          request: { socket: { remoteAddress: '8.8.8.8' } }
        })
      const fileEmitSpy = vi.spyOn(FileEvent, 'emit')

      await expect(service.downloadFromUrl(user, space, { url: 'https://example.org/file.txt' })).rejects.toBe(error)

      expect(filesUtils.removeFiles).toHaveBeenCalledWith(`${targetTmpRoot}/server-user-7-download-direct-id-download.txt`)
      expect(filesUtils.moveFiles).not.toHaveBeenCalled()
      expect(filesLockManager.removeLock).toHaveBeenCalledWith(space.dbFile, expect.objectContaining({ key: 'lock-1' }))
      expect(fileEmitSpy).not.toHaveBeenCalledWith('event', { user, space, action: ACTION.ADD, rPath: '/tmp/download.txt' })
    })

    it('should cleanup temporary file and skip ADD event when publishing download fails', async () => {
      const error = new Error('move failed')
      const space = makeSpace()
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce('/tmp/download.txt')
      vi.mocked(filesUtils.temporaryFilePath).mockReturnValueOnce(`${targetTmpRoot}/server-user-7-download-direct-id-download.txt`)
      vi.mocked(filesUtils.moveFiles).mockRejectedValueOnce(error)
      http.axiosRef
        .mockResolvedValueOnce({
          headers: { 'content-length': '55' },
          request: { socket: { remoteAddress: '8.8.8.8' } }
        })
        .mockResolvedValueOnce({
          data: Readable.from(['abc']),
          request: { socket: { remoteAddress: '8.8.8.8' } }
        })
      const fileEmitSpy = vi.spyOn(FileEvent, 'emit')

      await expect(service.downloadFromUrl(user, space, { url: 'https://example.org/file.txt' })).rejects.toBe(error)

      expect(filesUtils.removeFiles).toHaveBeenCalledWith(`${targetTmpRoot}/server-user-7-download-direct-id-download.txt`)
      expect(filesLockManager.removeLock).toHaveBeenCalledWith(space.dbFile, expect.objectContaining({ key: 'lock-1' }))
      expect(fileEmitSpy).not.toHaveBeenCalledWith('event', { user, space, action: ACTION.ADD, rPath: '/tmp/download.txt' })
    })
  })

  describe.each([
    {
      target: 'an external child share',
      overrides: {
        repository: SPACE_REPOSITORY.SHARES,
        url: 'shares/archive',
        realPath: '/mnt/archive/archive.zip',
        realBasePath: '/mnt/archive',
        inPersonalSpace: false,
        inSharesRepository: true,
        paths: [],
        root: { externalPath: '/mnt/archive', file: { path: 'archive.zip' } }
      }
    },
    {
      target: 'an anchored space root',
      overrides: {
        url: 'files/project/archive',
        realPath: '/data/users/john/files/archive.zip',
        realBasePath: '/data/users/john/files/archive.zip',
        inPersonalSpace: false,
        inFilesRepository: true,
        paths: []
      }
    }
  ])('generated destinations targeting $target', ({ overrides }) => {
    it.each([
      {
        operation: 'download from URL',
        run: (space: SpaceEnv) => service.downloadFromUrl(user, space, { url: 'https://example.org/file.txt' })
      },
      {
        operation: 'in-place compression',
        run: (space: SpaceEnv) =>
          service.compress(user, space, {
            name: 'archive',
            extension: 'zip',
            compression: false,
            compressInDirectory: true,
            files: [{ name: 'archive.zip', rootAlias: '', path: space.realPath }]
          })
      },
      {
        operation: 'extraction',
        run: (space: SpaceEnv) => service.decompress(user, space)
      }
    ])('should reject $operation before looking for a destination', async ({ run }) => {
      const extractZip = vi.spyOn(unzipUtils, 'extractZip').mockResolvedValue(undefined)

      await expect(run(makeSpace(overrides))).rejects.toMatchObject({ httpCode: HttpStatus.FORBIDDEN })
      expect(filesUtils.uniqueFilePathFromDir).not.toHaveBeenCalled()
      expect(http.axiosRef).not.toHaveBeenCalled()
      expect(zipUtils.createZip).not.toHaveBeenCalled()
      expect(extractZip).not.toHaveBeenCalled()
      expectNoWriteOperations()
    })
  })

  describe('compress', () => {
    const compressionTask = (id = 'task-export') => ({ id, type: FILE_OPERATION.COMPRESS, cacheKey: id, props: {} })

    it('should export an archive from a share root and emit task events', async () => {
      const tarSpy = vi.mocked(tarUtils.createTar).mockImplementationOnce(async (_outputPath, _entries, _gzip, _signal, onProgress) => {
        onProgress?.(Buffer.byteLength('content'))
      })
      const space = makeSpace({
        repository: SPACE_REPOSITORY.SHARES,
        url: 'shares/documents',
        realPath: '/mnt/archive/documents',
        realBasePath: '/mnt/archive',
        inPersonalSpace: false,
        inSharesRepository: true,
        paths: [],
        task: { id: 'task-c', type: FILE_OPERATION.COMPRESS, cacheKey: 'task-c', props: {} }
      })
      const dto = {
        name: 'archive',
        extension: 'tar',
        compression: true,
        compressInDirectory: false,
        files: [
          { path: '/mnt/archive/documents/dir', name: 'dir', rootAlias: null },
          { path: '/mnt/archive/documents/file.txt', name: 'file.txt', rootAlias: null }
        ]
      } as any
      const taskEmitSpy = vi.spyOn(FileTaskEvent, 'emit')

      await service.compress(user, space, dto)

      const archivePath = temporaryPath(FILE_OPERATION.COMPRESS, 'task-c', 'archive.tgz', user.tmpPath)
      expect(tarSpy).toHaveBeenCalledWith(archivePath, dto.files, true, undefined, expect.any(Function), undefined)
      expect(taskEmitSpy).toHaveBeenCalledWith('startWatch', space, path.join(user.tmpPath, 'archive.tgz'))
      expect(filesUtils.temporaryFilePath).toHaveBeenCalledWith(user.tmpPath, user.id, 'archive.tgz', FILE_OPERATION.COMPRESS, 'task-c')
      expect(space.task.props.size).toBe(Buffer.byteLength('content'))
      expect(filesUtils.uniqueFilePathFromDir).not.toHaveBeenCalled()
      expect(filesUtils.moveFiles).not.toHaveBeenCalled()
    })

    it('should require an explicit task for an archive export', async () => {
      const space = makeSpace({ realPath: '/data/users/john/files/source.txt' })
      const dto = {
        name: 'archive',
        extension: 'tar',
        compression: true,
        compressInDirectory: false,
        files: [{ path: '/data/users/john/files/source.txt', name: 'source.txt', rootAlias: null }]
      } as any

      await expect(service.compress(user, space, dto)).rejects.toEqual(
        new FileError(HttpStatus.BAD_REQUEST, 'Archive export requires an explicit task')
      )
      expect(tarUtils.createTar).not.toHaveBeenCalled()
      expect(zipUtils.createZip).not.toHaveBeenCalled()
    })

    it('should allow archive export from trash as an explicit task', async () => {
      const archivePath = '/data/users/john/tmp/server-user-7-compress-task-export-archive-trash.tgz'
      vi.mocked(filesUtils.temporaryFilePath).mockReturnValueOnce(archivePath)
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      const space = makeTrashSpace({
        url: 'trash/personal/source.txt',
        realPath: '/data/users/john/trash/source.txt',
        dbFile: { ownerId: '7', path: 'source.txt', inTrash: true },
        task: compressionTask()
      })
      const dto = {
        name: 'archive-trash',
        extension: 'tar',
        compression: true,
        compressInDirectory: false,
        files: [{ path: '/data/users/john/trash/source.txt', name: 'source.txt', rootAlias: null }]
      } as any

      await expect(service.compress(user, space, dto)).resolves.toBeUndefined()
      expect(filesLockManager.create).not.toHaveBeenCalled()
      expect(tarUtils.createTar).toHaveBeenCalledWith(archivePath, dto.files, true, undefined, expect.any(Function), undefined)
      expect(filesUtils.moveFiles).not.toHaveBeenCalled()
      expect(emitSpy).not.toHaveBeenCalled()
    })

    it('should cleanup temporary archive and skip ADD event when publishing archive fails', async () => {
      const error = new Error('move failed')
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce('/tmp/archive.tgz')
      const archivePath = `${targetTmpRoot}/server-user-7-compress-direct-id-archive.tgz`
      vi.mocked(filesUtils.temporaryFilePath).mockReturnValueOnce(archivePath)
      vi.mocked(filesUtils.moveFiles).mockRejectedValueOnce(error)
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      const space = makeSpace({ realPath: '/data/users/john/files/source.txt' })
      const dto = {
        name: 'archive',
        extension: 'tar',
        compression: true,
        compressInDirectory: true,
        files: [{ path: '/data/users/john/files/source.txt', name: 'source.txt', rootAlias: null }]
      } as any

      await expect(service.compress(user, space, dto)).rejects.toBe(error)

      expect(filesUtils.removeFiles).toHaveBeenCalledWith(archivePath)
      expect(emitSpy).not.toHaveBeenCalledWith('event', { user, space, action: ACTION.ADD, rPath: '/tmp/archive.tgz' })
    })

    it('should cleanup temporary archive when TAR creation fails', async () => {
      const error = new Error('archive failed')
      const archivePath = '/data/users/john/tmp/server-user-7-compress-task-export-archive.tgz'
      vi.mocked(filesUtils.temporaryFilePath).mockReturnValueOnce(archivePath)
      vi.mocked(tarUtils.createTar).mockRejectedValueOnce(error)
      const emitSpy = vi.spyOn(FileEvent, 'emit')
      const space = makeSpace({ realPath: '/data/users/john/files/source.txt', task: compressionTask() })
      const dto = {
        name: 'archive',
        extension: 'tar',
        compression: true,
        compressInDirectory: false,
        files: [{ path: '/data/users/john/files/source.txt', name: 'source.txt', rootAlias: null }]
      } as any

      await expect(service.compress(user, space, dto)).rejects.toBe(error)

      expect(filesUtils.removeFiles).toHaveBeenCalledWith(archivePath)
      expect(filesUtils.moveFiles).not.toHaveBeenCalled()
      expect(emitSpy).not.toHaveBeenCalledWith('event', { user, space, action: ACTION.ADD, rPath: '/tmp/archive.tgz' })
    })

    it('should preserve task cancellation while cleaning the temporary archive', async () => {
      const controller = new AbortController()
      const reason = new Error('Cancelled')
      const archivePath = '/data/users/john/tmp/server-user-7-compress-task-export-archive.tar'
      vi.mocked(filesUtils.temporaryFilePath).mockReturnValueOnce(archivePath)
      vi.mocked(tarUtils.createTar).mockRejectedValueOnce(reason)
      const space = makeSpace({ realPath: '/data/users/john/files/source.txt', task: compressionTask() })
      const dto = {
        name: 'archive',
        extension: 'tar',
        compression: false,
        compressInDirectory: false,
        files: [{ path: '/data/users/john/files/source.txt', name: 'source.txt', rootAlias: null }]
      } as any

      controller.abort(reason)
      await expect(service.compress(user, space, dto, controller.signal)).rejects.toBe(reason)
      expect(tarUtils.createTar).toHaveBeenCalledWith(archivePath, dto.files, false, controller.signal, expect.any(Function), undefined)
      expect(filesUtils.removeFiles).toHaveBeenCalledWith(archivePath)
    })

    it('should limit an archive to the known remaining quota', async () => {
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce('/data/users/john/files/archive.tar')
      const archivePath = `${targetTmpRoot}/server-user-7-compress-direct-id-archive.tar`
      vi.mocked(filesUtils.temporaryFilePath).mockReturnValueOnce(archivePath)
      const space = makeSpace({
        realPath: '/data/users/john/files/source.txt',
        storageQuota: 100,
        storageUsage: 40
      })
      const dto = {
        name: 'archive',
        extension: 'tar',
        compression: false,
        compressInDirectory: true,
        files: [{ path: '/data/users/john/files/source.txt', name: 'source.txt', rootAlias: null }]
      } as any

      await service.compress(user, space, dto)

      expect(tarUtils.createTar).toHaveBeenCalledWith(archivePath, dto.files, false, undefined, undefined, 60)
      expect(filesVersions.createWithHistory).toHaveBeenCalledExactlyOnceWith(user, space, expect.any(Function), {
        destinationPath: '/data/users/john/files/archive.tar',
        signal: undefined
      })
    })

    it('should create a compressed ZIP archive with a zero quota treated as unlimited', async () => {
      const archivePath = '/data/users/john/tmp/server-user-7-compress-task-export-archive.zip'
      vi.mocked(filesUtils.temporaryFilePath).mockReturnValueOnce(archivePath)
      const space = makeSpace({ realPath: '/data/users/john/files/source.txt', task: compressionTask(), storageQuota: 0, storageUsage: 40 })
      const dto = {
        name: 'archive.zip',
        extension: 'zip',
        compression: true,
        compressInDirectory: false,
        files: [{ path: '/data/users/john/files/source.txt', name: 'source.txt', rootAlias: null }]
      } as any

      await service.compress(user, space, dto)

      expect(zipUtils.createZip).toHaveBeenCalledWith(archivePath, dto.files, true, undefined, expect.any(Function), undefined)
      expect(tarUtils.createTar).not.toHaveBeenCalled()
      expect(filesUtils.moveFiles).not.toHaveBeenCalled()
    })
  })

  describe('decompress', () => {
    it('should extract zip inside a shared folder and release the lock', async () => {
      const space = makeSpace({
        repository: SPACE_REPOSITORY.SHARES,
        url: 'shares/documents/archive.zip',
        realPath: '/data/users/john/files/archive.zip',
        inPersonalSpace: false,
        inSharesRepository: true,
        paths: ['archive.zip'],
        task: { id: 'task-d', type: FILE_OPERATION.DECOMPRESS, cacheKey: 'task-d', props: {} }
      })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce('/data/users/john/files/archive')
      const unzipSpy = vi.spyOn(unzipUtils, 'extractZip').mockResolvedValueOnce(undefined)
      const taskEmitSpy = vi.spyOn(FileTaskEvent, 'emit')

      await service.decompress(user, space)

      const extractionPath = temporaryPath(FILE_OPERATION.DECOMPRESS, 'task-d', 'archive')
      expect(filesUtils.makeTemporaryDirectory).toHaveBeenCalledWith(
        targetTmpRoot,
        user.id,
        '/data/users/john/files/archive',
        FILE_OPERATION.DECOMPRESS,
        'task-d'
      )
      expect(filesLockManager.create).toHaveBeenCalledWith(user, space.dbFile, SERVER_NAME, DEPTH.RESOURCE)
      expect(filesTasksTransfer.createExtractionProgressHandler).toHaveBeenCalledWith(space)
      expect(unzipSpy).toHaveBeenCalledWith('/data/users/john/files/archive.zip', extractionPath, undefined, undefined, expect.any(Function))
      expect(filesVersions.createWithHistory).toHaveBeenCalledExactlyOnceWith(user, space, expect.any(Function), {
        destinationPath: '/data/users/john/files/archive',
        signal: undefined
      })
      expect(filesUtils.moveFiles).toHaveBeenCalledWith(extractionPath, '/data/users/john/files/archive')
      expect(taskEmitSpy).toHaveBeenCalledWith('startWatch', space, '/data/users/john/files/archive')
      expect(filesLockManager.removeLock).toHaveBeenCalledWith(space.dbFile, expect.objectContaining({ key: 'lock-1' }))
    })

    it('should extract tar formats with a zero quota treated as unlimited', async () => {
      const space = makeSpace({ realPath: '/data/users/john/files/archive.tar.gz', storageQuota: 0, storageUsage: 40 })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce('/data/users/john/files/archive')
      vi.mocked(filesUtils.makeTemporaryDirectory).mockResolvedValueOnce(`${targetTmpRoot}/server-user-7-decompress-direct-id-archive`)
      const untarSpy = vi.spyOn(untarUtils, 'extractTar').mockResolvedValueOnce(undefined)

      await service.decompress(user, space)

      expect(untarSpy).toHaveBeenCalledWith(
        '/data/users/john/files/archive.tar.gz',
        `${targetTmpRoot}/server-user-7-decompress-direct-id-archive`,
        undefined,
        undefined,
        undefined
      )
      expect(filesUtils.moveFiles).toHaveBeenCalledWith(
        `${targetTmpRoot}/server-user-7-decompress-direct-id-archive`,
        '/data/users/john/files/archive'
      )
    })

    it('should limit extracted size to the known remaining quota', async () => {
      const space = makeSpace({ realPath: '/data/users/john/files/archive.zip', storageQuota: 100, storageUsage: 40 })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce('/data/users/john/files/archive')
      vi.mocked(filesUtils.makeTemporaryDirectory).mockResolvedValueOnce(`${targetTmpRoot}/server-user-7-decompress-direct-id-archive`)
      const unzipSpy = vi.spyOn(unzipUtils, 'extractZip').mockResolvedValueOnce(undefined)

      await service.decompress(user, space)

      expect(unzipSpy).toHaveBeenCalledWith(
        '/data/users/john/files/archive.zip',
        `${targetTmpRoot}/server-user-7-decompress-direct-id-archive`,
        60,
        undefined,
        undefined
      )
    })

    it('should remove partial extraction and skip add event on failure', async () => {
      const space = makeSpace({ realPath: '/data/users/john/files/archive.zip' })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true)
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce('/data/users/john/files/archive')
      vi.mocked(filesUtils.makeTemporaryDirectory).mockResolvedValueOnce(`${targetTmpRoot}/server-user-7-decompress-direct-id-archive`)
      const error = new Error('extraction failed')
      vi.spyOn(unzipUtils, 'extractZip').mockRejectedValueOnce(error)
      const emitSpy = vi.spyOn(FileEvent, 'emit')

      await expect(service.decompress(user, space)).rejects.toBe(error)

      expect(filesUtils.removeFiles).toHaveBeenCalledWith(`${targetTmpRoot}/server-user-7-decompress-direct-id-archive`)
      expect(filesUtils.removeFiles).not.toHaveBeenCalledWith('/data/users/john/files/archive')
      expect(filesLockManager.removeLock).toHaveBeenCalledWith(space.dbFile, expect.objectContaining({ key: 'lock-1' }))
      expect(emitSpy).not.toHaveBeenCalledWith('event', {
        user,
        space,
        action: ACTION.ADD,
        rPath: '/data/users/john/files/archive'
      })
    })

    it('should remove temporary extraction when move fails', async () => {
      const space = makeSpace({ realPath: '/data/users/john/files/archive.zip' })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce('/data/users/john/files/archive')
      vi.mocked(filesUtils.makeTemporaryDirectory).mockResolvedValueOnce(`${targetTmpRoot}/server-user-7-decompress-direct-id-archive`)
      const error = new Error('move failed')
      vi.spyOn(unzipUtils, 'extractZip').mockResolvedValueOnce(undefined)
      vi.mocked(filesUtils.moveFiles).mockRejectedValueOnce(error)

      await expect(service.decompress(user, space)).rejects.toBe(error)

      expect(filesUtils.removeFiles).toHaveBeenCalledWith(`${targetTmpRoot}/server-user-7-decompress-direct-id-archive`)
      expect(filesUtils.removeFiles).not.toHaveBeenCalledWith('/data/users/john/files/archive')
      expect(filesLockManager.removeLock).toHaveBeenCalledWith(space.dbFile, expect.objectContaining({ key: 'lock-1' }))
    })

    it('should keep an existing destination when publishing extraction', async () => {
      const space = makeSpace({ realPath: '/data/users/john/files/archive.zip' })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true).mockResolvedValueOnce(true)
      vi.mocked(filesUtils.uniqueFilePathFromDir).mockResolvedValueOnce('/data/users/john/files/archive')
      vi.mocked(filesUtils.makeTemporaryDirectory).mockResolvedValueOnce(`${targetTmpRoot}/server-user-7-decompress-direct-id-archive`)
      vi.spyOn(unzipUtils, 'extractZip').mockResolvedValueOnce(undefined)

      await expect(service.decompress(user, space)).rejects.toEqual(new FileError(HttpStatus.CONFLICT, 'The destination already exists'))

      expect(filesUtils.removeFiles).toHaveBeenCalledWith(`${targetTmpRoot}/server-user-7-decompress-direct-id-archive`)
      expect(filesUtils.removeFiles).not.toHaveBeenCalledWith('/data/users/john/files/archive')
      expect(filesUtils.moveFiles).not.toHaveBeenCalled()
    })
  })

  describe('generateThumbnail', () => {
    it.each([
      { extension: 'png', mimeType: 'image-png' },
      { extension: 'svg', mimeType: 'image-svg+xml' }
    ])('should return the generated thumbnail for a $extension image', async ({ extension, mimeType }) => {
      const space = makeSpace({ realPath: `/data/users/john/files/image.${extension}` })
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(true)
      vi.mocked(filesUtils.getMimeType).mockReturnValueOnce(mimeType)
      const stream = Readable.from(['img'])
      const thumbnail = { mimeType: 'image/webp', size: 3, stream }
      const generateThumbnailSpy = vi.spyOn(imageUtils, 'generateThumbnail').mockResolvedValueOnce(thumbnail)

      const result = await service.generateThumbnail(space, 256)

      expect(result).toBe(thumbnail)
      expect(generateThumbnailSpy).toHaveBeenCalledWith(space.realPath, 256, mimeType)
    })
  })

  describe('locking', () => {
    it('lock should fail if resource does not exist', async () => {
      const space = makeSpace()
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(false)

      await expect(service.lock(user, space)).rejects.toEqual(new FileError(HttpStatus.BAD_REQUEST, 'Lock refresh must specify an existing resource'))
    })

    it('unlock should remove owned locks and reject stale or foreign locks', async () => {
      const space = makeSpace()
      vi.mocked(filesUtils.isPathExists).mockResolvedValue(true)
      filesLockManager.getLocksByPath.mockResolvedValueOnce([{ key: 'l1', owner: { id: '7' } }])

      await service.unlock(user, space)
      expect(filesLockManager.removeLock).toHaveBeenCalledWith(space.dbFile, expect.objectContaining({ key: 'l1' }))

      const staleLock = { key: 'stale', owner: { id: '7' } }
      filesLockManager.getLocksByPath.mockResolvedValueOnce([staleLock])
      filesLockManager.removeLock.mockResolvedValueOnce(false)
      await expect(service.unlock(user, space)).rejects.toEqual(new LockConflict(staleLock as any, 'Conflicting lock'))

      filesLockManager.getLocksByPath.mockResolvedValueOnce([{ key: 'l2', owner: { id: '99', login: 'alice' } }])
      await expect(service.unlock(user, space)).rejects.toEqual(
        new LockConflict({ key: 'l2', owner: { id: '99', login: 'alice' } } as any, 'Conflicting lock')
      )
    })

    it('unlockRequest should throw when lock list is empty and notify foreign owner otherwise', async () => {
      const space = makeSpace()
      filesLockManager.getLocksByPath.mockResolvedValueOnce([])
      await expect(service.unlockRequest(user, space)).rejects.toEqual(new FileError(HttpStatus.NOT_FOUND, 'Lock not found'))

      filesLockManager.getLocksByPath.mockResolvedValueOnce([{ key: 'l3', owner: { id: '42' } }])
      await service.unlockRequest(user, space)
      expect(notificationsManager.create).toHaveBeenCalledWith(
        ['42'],
        expect.objectContaining({ element: 'file.txt', url: 'files/personal' }),
        expect.objectContaining({ author: user })
      )
    })
  })

  describe('getSize', () => {
    it('should return directory size or file size depending on target type', async () => {
      const space = makeSpace()
      vi.mocked(filesUtils.isPathExists).mockResolvedValue(true)
      vi.mocked(filesUtils.isPathIsDir).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      vi.mocked(filesUtils.dirSize).mockResolvedValueOnce([500, {}])
      vi.mocked(filesUtils.fileSize).mockResolvedValueOnce(20)

      await expect(service.getSize(space)).resolves.toBe(500)
      await expect(service.getSize(space)).resolves.toBe(20)
    })
  })
})
