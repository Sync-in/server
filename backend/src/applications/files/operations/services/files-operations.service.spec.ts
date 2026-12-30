import { HttpException, HttpStatus } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import type { FastifyReply } from 'fastify'
import { EventEmitter, once } from 'node:events'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type { Mock } from 'vitest'
import { Cache } from '../../../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../../../infrastructure/database/constants.js'
import { NotificationsManager } from '../../../notifications/services/notifications-manager.service.js'
import { SharesManager } from '../../../shares/services/shares-manager.service.js'
import { SPACE_REPOSITORY, SPACE_ROLE } from '../../../spaces/constants/spaces.js'
import type { FastifySpaceRequest } from '../../../spaces/interfaces/space-request.interface.js'
import { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { SpaceModel } from '../../../spaces/models/space.model.js'
import { SpacesManager } from '../../../spaces/services/spaces-manager.service.js'
import { SpacesQueries } from '../../../spaces/services/spaces-queries.service.js'
import { USER_PERMISSION, USER_ROLE } from '../../../users/constants/user.js'
import { UserModel } from '../../../users/models/user.model.js'
import { UsersQueries } from '../../../users/services/users-queries.service.js'
import { generateUserTest } from '../../../users/utils/test.js'
import { TAR_EXTENSION } from '../../core/constants/compress.js'
import { type CompressFileDto, compressFileSchema, type CopyMoveFileDto, copyMoveFileSchema } from '../dto/file-operations.dto.js'
import { FileError } from '../../core/models/file-error.js'
import { FilesManager } from '../../core/services/files-manager.service.js'
import { maxMultipartPartsExceededError } from '../../core/utils/errors.js'
import * as filesUtils from '../../core/utils/files.js'
import { FilesOperations } from './files-operations.service.js'
import { FilesQuotaManager } from '../../quota/services/files-quota-manager.service.js'

describe(FilesOperations.name, () => {
  let filesMethods: FilesOperations
  let spacesManager: SpacesManager
  let filesQuotaManager: FilesQuotaManager
  let filesManager: { compress: Mock; copyMove: Mock; delete: Mock; saveMultipart: Mock; sendFileFromSpace: Mock }
  let sendFileChecks: Mock
  let userTest: UserModel
  const getFileProps = vi.fn<SpaceEnv['getFileProps']>()
  const spaceEnv = new SpaceEnv(
    {
      id: '1',
      alias: 'project',
      name: 'project',
      repository: SPACE_REPOSITORY.FILES,
      inFilesRepository: true,
      enabled: true,
      permissions: 'a:d:m:so',
      role: 0,
      realBasePath: SpaceModel.getFilesPath('project'),
      realPath: path.join(SpaceModel.getFilesPath('project'), 'foo'),
      url: `${SPACE_REPOSITORY.FILES}/project/foo`,
      paths: ['foo'],
      getFileProps
    },
    null,
    false
  )

  beforeAll(async () => {
    sendFileChecks = vi.fn()
    filesManager = {
      compress: vi.fn(),
      copyMove: vi.fn(),
      delete: vi.fn(),
      saveMultipart: vi.fn(),
      sendFileFromSpace: vi.fn().mockReturnValue({ checks: sendFileChecks })
    }
    const module: TestingModule = await Test.createTestingModule({
      imports: [],
      providers: [
        FilesOperations,
        SpacesManager,
        { provide: DB_TOKEN_PROVIDER, useValue: {} },
        {
          provide: Cache,
          useValue: { get: () => null }
        },
        {
          provide: NotificationsManager,
          useValue: {}
        },
        { provide: UsersQueries, useValue: {} },
        { provide: SharesManager, useValue: {} },
        { provide: FilesQuotaManager, useValue: {} },
        {
          provide: SpacesQueries,
          useValue: {
            permissions: () => spaceEnv
          }
        },
        {
          provide: FilesManager,
          useValue: filesManager
        }
      ]
    }).compile()

    module.useLogger(['fatal'])
    filesMethods = module.get<FilesOperations>(FilesOperations)
    spacesManager = module.get<SpacesManager>(SpacesManager)
    filesQuotaManager = module.get<FilesQuotaManager>(FilesQuotaManager)
    userTest = new UserModel(generateUserTest())
    // mock
    filesQuotaManager.updateSpacesQuota = vi.fn().mockReturnValue(undefined)
  })

  it('should be defined', () => {
    expect(filesMethods).toBeDefined()
    expect(spacesManager).toBeDefined()
    expect(userTest).toBeDefined()
  })

  it('waits for the multipart parts limit response before closing a connection past the discard limit', async () => {
    const socket = Object.assign(new EventEmitter(), { destroyed: false, end: vi.fn(), destroy: vi.fn() })
    const raw = Object.assign(new PassThrough(), { httpVersionMajor: 1, headers: { 'transfer-encoding': 'chunked' }, socket })
    const response = new Writable({ autoDestroy: false })
    const req = { raw, user: userTest, space: spaceEnv, isMultipart: () => true } as unknown as FastifySpaceRequest
    const res = { raw: response } as unknown as FastifyReply
    filesManager.saveMultipart.mockRejectedValueOnce(maxMultipartPartsExceededError())

    try {
      await expect(filesMethods.upload(req, res)).rejects.toMatchObject({ status: HttpStatus.PAYLOAD_TOO_LARGE })

      const received = once(raw, 'data')
      raw.write(Buffer.alloc(2 * 1024 * 1024 + 1))
      await received

      expect(socket.end).not.toHaveBeenCalled()
      const replyFinished = once(response, 'finish')
      response.end()
      await replyFinished
      expect(socket.end).toHaveBeenCalledOnce()
    } finally {
      socket.emit('close')
      raw.destroy()
    }
  })

  it('should validate the target before returning its properties and permissions', async () => {
    const props = {
      id: '-1',
      path: '.',
      name: 'file.txt',
      isDir: false,
      size: 4,
      ctime: 1,
      mtime: 2,
      mime: 'text-plain'
    }
    getFileProps.mockResolvedValueOnce(props)

    await expect(filesMethods.getProps(spaceEnv)).resolves.toEqual({ file: props, permissions: 'a:d:m:so' })

    expect(filesManager.sendFileFromSpace).toHaveBeenCalledWith(spaceEnv)
    expect(sendFileChecks).toHaveBeenCalledOnce()
    expect(getFileProps).toHaveBeenCalledOnce()
  })

  it('should expose the visible root metadata returned by the space environment', async () => {
    const props = {
      id: '-1',
      path: 'storage',
      name: 'internal.md',
      isDir: false,
      size: 4,
      ctime: 1,
      mtime: 2,
      mime: 'text-markdown'
    }
    const root = { alias: 'notes', name: 'Notes.md' }
    const getFileRootContext = vi.fn<SpaceEnv['getFileRootContext']>().mockReturnValue(root)
    const rootSpace = new SpaceEnv(
      {
        ...spaceEnv,
        getFileRootContext,
        getFileProps: vi.fn().mockResolvedValue(props)
      },
      null,
      false
    )

    await expect(filesMethods.getProps(rootSpace)).resolves.toEqual({
      file: { ...props, name: 'Notes.md' },
      permissions: 'a:d:m:so',
      root
    })
    expect(getFileRootContext).toHaveBeenCalledOnce()
  })

  it('should preserve the download validation errors when loading properties', async () => {
    const getPropsCallCount = getFileProps.mock.calls.length
    sendFileChecks.mockRejectedValueOnce(new FileError(HttpStatus.NOT_FOUND, 'Location not found'))

    await expect(filesMethods.getProps(spaceEnv)).rejects.toEqual(new HttpException('Location not found', HttpStatus.NOT_FOUND))

    expect(getFileProps).toHaveBeenCalledTimes(getPropsCallCount)
  })

  it('should avoid path traversal on CopyMove action', async () => {
    const copyMoveFileDto: CopyMoveFileDto = { dstDirectory: '../../../foo', dstName: '../bar/../', overwrite: false }
    expect(() => copyMoveFileSchema.parse(copyMoveFileDto)).toThrow()
    await expect((filesMethods as any).copyMove(userTest, spaceEnv, copyMoveFileDto, false)).rejects.toThrow(/is not valid/i)
  })

  describe('copy and move destinations', () => {
    const destinationName = 'destination.txt'
    const dto = copyMoveFileSchema.parse({ dstDirectory: 'files/project', dstName: destinationName, overwrite: true })

    beforeEach(() => {
      filesManager.copyMove.mockClear()
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it.each([
      { scenario: 'missing', destination: null, status: HttpStatus.NOT_FOUND },
      { scenario: 'disabled', destination: new SpaceEnv({ ...spaceEnv, enabled: false }, null, false), status: HttpStatus.FORBIDDEN }
    ])('should reject a $scenario destination before copying', async ({ destination, status }) => {
      vi.spyOn(spacesManager, 'spaceEnv').mockResolvedValueOnce(destination)

      await expect(filesMethods.copy(userTest, spaceEnv, dto)).rejects.toMatchObject({ status })
      expect(filesManager.copyMove).not.toHaveBeenCalled()
    })

    it.each(['copy', 'move'] as const)('should use the validated destination for %s', async (operation) => {
      const destination = new SpaceEnv({ ...spaceEnv, realPath: path.join(spaceEnv.realBasePath, destinationName) }, null, false)
      const resolveSpace = vi.spyOn(spacesManager, 'spaceEnv').mockResolvedValueOnce(destination)
      vi.spyOn(filesUtils, 'isPathIsDir').mockResolvedValueOnce(false)
      const signal = new AbortController().signal

      await expect(filesMethods[operation](userTest, spaceEnv, dto, signal)).resolves.toMatchObject({
        path: dto.dstDirectory,
        name: destinationName
      })
      expect(resolveSpace).toHaveBeenCalledExactlyOnceWith(userTest, ['files', 'project', destinationName])
      expect(filesManager.copyMove).toHaveBeenCalledExactlyOnceWith(
        userTest,
        spaceEnv,
        destination,
        operation === 'move',
        true,
        false,
        undefined,
        signal
      )
    })
  })

  it('should reject invalid names and source paths on Compress action', async () => {
    const compressFileDto: CompressFileDto = {
      name: '../../archive',
      compressInDirectory: false,
      compression: false,
      files: [{ name: '../../foo', rootAlias: undefined } as any],
      extension: TAR_EXTENSION
    }
    expect(() => compressFileSchema.parse(compressFileDto)).toThrow()
    await expect(filesMethods.compress(userTest, spaceEnv, compressFileDto)).rejects.toThrow(/is not valid/i)
    compressFileDto.files[0].name = 'foo'
    compressFileDto.files[0].path = '../../../bar/../'
    await expect(filesMethods.compress(userTest, spaceEnv, compressFileDto)).rejects.toThrow(/is not valid/i)
    compressFileDto.files[0].path = 'unknown/project/foo'
    await expect(filesMethods.compress(userTest, spaceEnv, compressFileDto)).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST })
  })

  describe('compression sources', () => {
    beforeEach(() => {
      filesManager.compress.mockClear()
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it.each([
      { requester: 'guest', role: USER_ROLE.GUEST, repository: SPACE_REPOSITORY.TRASH },
      { requester: 'user without share access', role: USER_ROLE.USER, repository: SPACE_REPOSITORY.SHARES }
    ])('should deny $repository sources before resolving them for a $requester', async ({ role, repository }) => {
      const user = new UserModel({ ...generateUserTest(), role, permissions: USER_PERMISSION.SPACES })
      const resolveSpace = vi.spyOn(spacesManager, 'spaceEnv').mockResolvedValue(null)
      const dto: CompressFileDto = {
        compressInDirectory: false,
        compression: false,
        extension: TAR_EXTENSION,
        files: [{ name: 'note.txt', path: `${repository}/other/note.txt`, rootAlias: '' }]
      }

      await expect(filesMethods.compress(user, spaceEnv, dto)).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN })

      expect(resolveSpace).not.toHaveBeenCalled()
      expect(filesManager.compress).not.toHaveBeenCalled()
    })

    it.each([
      {
        scenario: 'a disabled share',
        file: { name: 'note.txt', path: 'shares/other/note.txt', rootAlias: '' },
        resolvedSpace: new SpaceEnv({ alias: 'other', repository: SPACE_REPOSITORY.SHARES, inSharesRepository: true, enabled: false }),
        status: HttpStatus.FORBIDDEN
      },
      {
        scenario: 'an unavailable anchor',
        file: { name: 'note.txt', rootAlias: 'note' },
        resolvedSpace: null,
        status: HttpStatus.NOT_FOUND
      }
    ])('should reject $scenario before creating an archive', async ({ file, resolvedSpace, status }) => {
      vi.spyOn(spacesManager, 'spaceEnv').mockResolvedValueOnce(resolvedSpace)
      const dto: CompressFileDto = {
        compressInDirectory: false,
        compression: false,
        extension: TAR_EXTENSION,
        files: [{ ...file }]
      }

      await expect(filesMethods.compress(userTest, spaceEnv, dto)).rejects.toMatchObject({ status })

      expect(filesManager.compress).not.toHaveBeenCalled()
    })

    it('should reject a relative source outside an external child share without checking its existence', async () => {
      const externalPath = path.resolve('external-storage')
      const share = new SpaceEnv(
        {
          id: '2',
          alias: 'child-share',
          name: 'Documents',
          permissions: '',
          role: SPACE_ROLE.IS_MEMBER,
          root: {
            id: '3',
            alias: 'documents',
            name: 'Documents',
            permissions: '',
            externalPath,
            file: { id: '3', path: 'documents', inTrash: false }
          }
        },
        null,
        false
      )
      share.setup(userTest, SPACE_REPOSITORY.SHARES, null, [], [SPACE_REPOSITORY.SHARES, share.alias])
      const isPathExists = vi.spyOn(filesUtils, 'isPathExists').mockResolvedValue(false)
      const dto: CompressFileDto = {
        compressInDirectory: false,
        compression: false,
        extension: TAR_EXTENSION,
        files: [{ name: 'outside.txt', rootAlias: '' }]
      }

      await expect(filesMethods.compress(userTest, share, dto)).rejects.toBeInstanceOf(HttpException)
      expect(isPathExists).not.toHaveBeenCalledWith(path.join(externalPath, 'outside.txt'))
      expect(filesManager.compress).not.toHaveBeenCalled()
    })

    it('should export authorized files from anchored roots, shares and trash', async () => {
      const anchoredFile = path.join(SpaceModel.getFilesPath('storage'), 'private-note.txt')
      const sharedDirectory = SpaceModel.getFilesPath('shared-storage')
      const trashedDirectory = SpaceModel.getRepositoryPath('project', true)
      const resolveSpace = vi
        .spyOn(spacesManager, 'spaceEnv')
        .mockResolvedValueOnce(new SpaceEnv({ ...spaceEnv, realBasePath: anchoredFile, realPath: anchoredFile }))
        .mockResolvedValueOnce(
          new SpaceEnv({
            repository: SPACE_REPOSITORY.SHARES,
            inSharesRepository: true,
            realBasePath: sharedDirectory,
            realPath: path.join(sharedDirectory, 'report.txt')
          })
        )
        .mockResolvedValueOnce(
          new SpaceEnv({
            repository: SPACE_REPOSITORY.TRASH,
            inTrashRepository: true,
            realBasePath: trashedDirectory,
            realPath: path.join(trashedDirectory, 'deleted.txt')
          })
        )
      vi.spyOn(filesUtils, 'isPathExists').mockResolvedValue(true)
      const dto: CompressFileDto = {
        compressInDirectory: false,
        compression: false,
        extension: TAR_EXTENSION,
        files: [
          { name: 'local.txt', rootAlias: '' },
          { name: 'note.txt', rootAlias: 'note' },
          { name: 'report.txt', path: '/shares/other//report.txt', rootAlias: 'other' },
          { name: 'deleted.txt', path: 'trash/project/deleted.txt', rootAlias: '' }
        ]
      }

      await filesMethods.compress(userTest, spaceEnv, dto)

      expect(resolveSpace).toHaveBeenCalledTimes(3)
      expect(resolveSpace).toHaveBeenNthCalledWith(1, userTest, ['files', 'project', 'note'])
      expect(resolveSpace).toHaveBeenNthCalledWith(2, userTest, ['shares', 'other', 'report.txt'])
      expect(resolveSpace).toHaveBeenNthCalledWith(3, userTest, ['trash', 'project', 'deleted.txt'])
      expect(filesManager.compress).toHaveBeenCalledExactlyOnceWith(
        userTest,
        spaceEnv,
        expect.objectContaining({
          files: [
            { name: 'local.txt', rootAlias: '', path: path.join(spaceEnv.realBasePath, 'local.txt') },
            { name: 'note.txt', rootAlias: 'note', path: anchoredFile },
            { name: 'report.txt', rootAlias: 'other', path: path.join(sharedDirectory, 'report.txt') },
            { name: 'deleted.txt', rootAlias: '', path: path.join(trashedDirectory, 'deleted.txt') }
          ]
        }),
        undefined
      )
    })
  })

  it('should preserve the cancellation reason from an abort error', async () => {
    const controller = new AbortController()
    const reason = new Error('Cancelled')
    const abortError = Object.assign(new Error('The operation was aborted', { cause: reason }), {
      code: 'ABORT_ERR',
      name: 'AbortError'
    })
    controller.abort(reason)
    filesManager.delete.mockRejectedValueOnce(abortError)

    await expect(filesMethods.delete(userTest, spaceEnv, null, controller.signal)).rejects.toBe(reason)
  })

  it('should keep a late operation error after the signal was aborted', async () => {
    const controller = new AbortController()
    const operationError = new Error('source cleanup failed')
    controller.abort(new Error('Cancelled'))
    filesManager.delete.mockRejectedValueOnce(operationError)

    await expect(filesMethods.delete(userTest, spaceEnv, null, controller.signal)).rejects.toMatchObject({
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error'
    })
  })
})
