import { HttpException, HttpStatus } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { Test, TestingModule } from '@nestjs/testing'
import { FastifyReply } from 'fastify'
import fs from 'node:fs/promises'
import { Readable } from 'node:stream'
import { TOKEN_TYPE } from '../../../../authentication/interfaces/token.interface.js'
import { convertHumanTimeToSeconds } from '../../../../common/functions.js'
import { currentTimeStamp } from '../../../../common/shared.js'
import { configuration } from '../../../../configuration/config.environment.js'
import { SPACE_OPERATION } from '../../../spaces/constants/spaces.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import type { UserModel } from '../../../users/models/user.model.js'
import { DEPTH, LOCK_SCOPE } from '../../../webdav/constants/webdav.js'
import { FILE_MODE } from '../../core/constants/operations.js'
import type { FileLock } from '../../locks/interfaces/file-lock.interface.js'
import { FileLockProps } from '../../core/interfaces/file-props.interface.js'
import { FileError } from '../../core/models/file-error.js'
import { LockConflict } from '../../locks/models/file-lock-error.js'
import { FilesLockManager } from '../../locks/services/files-lock-manager.service.js'
import * as filesUtils from '../../core/utils/files.js'
import { FilesVersionStore } from '../../versions/services/files-version-store.service.js'
import { FilesVersions } from '../../versions/services/files-versions.service.js'
import { CollaboraOnlineManager } from './collabora-online-manager.service.js'
import { COLLABORA_APP_LOCK, COLLABORA_HEADERS, COLLABORA_LOCK_ACTION, COLLABORA_TOKEN_MAX_TTL_SECONDS } from './collabora-online.constants.js'
import type { FastifyCollaboraOnlineSpaceRequest } from './collabora-online.interface.js'
import { API_COLLABORA_ONLINE_FILES } from './collabora-online.routes.js'

vi.mock('../../core/utils/files.js')
vi.mock('node:fs/promises')
vi.mock('../../../users/utils/avatar.js')

describe(CollaboraOnlineManager.name, () => {
  let service: CollaboraOnlineManager
  let filesLockManager: FilesLockManager
  let jwtService: JwtService
  const revisionContent = vi.fn<FilesVersionStore['revisionContent']>()
  const saveEditorFile = vi.fn<FilesVersions['saveEditorFile']>().mockResolvedValue(undefined)

  const mockUser: UserModel = {
    id: '1',
    login: 'testuser',
    email: 'test@example.com',
    fullName: 'Test User',
    language: 'en',
    role: 1,
    applications: [],
    exp: currentTimeStamp() + 3600
  } as unknown as UserModel

  const mockSpace = {
    realPath: '/path/to/document.docx',
    url: '/files/document.docx',
    envPermissions: '',
    dbFile: {
      path: '/document.docx',
      ownerId: '1',
      name: 'document.docx'
    }
  } as unknown as SpaceEnv

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CollaboraOnlineManager,
        {
          provide: JwtService,
          useValue: {
            signAsync: vi.fn().mockResolvedValue('mock-jwt-token')
          }
        },
        {
          provide: FilesLockManager,
          useValue: {
            checkConflicts: vi.fn(),
            convertLockToFileLockProps: vi.fn(),
            create: vi.fn(),
            removeLockByToken: vi.fn(),
            getLocksByPath: vi.fn(),
            refreshLockByToken: vi.fn()
          }
        },
        { provide: FilesVersions, useValue: { saveEditorFile } },
        { provide: FilesVersionStore, useValue: { revisionContent } }
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<CollaboraOnlineManager>(CollaboraOnlineManager)
    filesLockManager = module.get<FilesLockManager>(FilesLockManager)
    jwtService = module.get<JwtService>(JwtService)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('should be defined', () => {
    expect(service).toBeDefined()
  })

  describe('getSettings', () => {
    const configuredLifetime = convertHumanTimeToSeconds(configuration.auth.token.refresh.expiration)
    const mtime = new Date('2025-01-01T12:00:00.000Z')

    beforeEach(async () => {
      const { getExtensionWithoutDot } = await vi.importActual<typeof filesUtils>('../../core/utils/files.js')
      vi.mocked(filesUtils.getExtensionWithoutDot).mockImplementation(getExtensionWithoutDot)
      vi.useFakeTimers()
      vi.spyOn(filesUtils, 'isPathExists').mockResolvedValue(true)
      vi.mocked(fs.stat).mockResolvedValue({ isDirectory: () => false, size: 42, mtime } as Awaited<ReturnType<typeof fs.stat>>)
      vi.spyOn(filesUtils, 'genUniqHashFromFileDBProps').mockReturnValue('file-hash-123')
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it.each([
      { name: 'the canonical Sync-in URL', publicUrl: null, syncInUrl: null },
      { name: 'separate editor and WOPI URLs', publicUrl: 'https://collabora.example.test', syncInUrl: 'http://sync-in:8080' }
    ])('should return edit settings using $name', async ({ publicUrl, syncInUrl }) => {
      const spaceWithPermissions = {
        ...mockSpace,
        envPermissions: SPACE_OPERATION.MODIFY
      } as unknown as SpaceEnv

      vi.spyOn(filesLockManager, 'checkConflicts').mockResolvedValue(undefined)

      const previousCollaboraConfig = configuration.applications.files.editors.collabora
      configuration.applications.files.editors.collabora = { ...previousCollaboraConfig, publicUrl, syncInUrl }
      const result = await service.getSettings(mockUser, spaceWithPermissions).finally(() => {
        configuration.applications.files.editors.collabora = previousCollaboraConfig
      })

      expect(result).toEqual({
        documentServerUrl: expect.stringContaining('file-hash-123'),
        mode: FILE_MODE.EDIT,
        hasLock: false
      })
      const editorUrl = new URL(result.documentServerUrl)
      expect(editorUrl.origin).toBe(new URL(publicUrl ?? configuration.server.publicUrl).origin)
      expect(editorUrl.searchParams.get('WOPISrc')).toBe(
        new URL(`${API_COLLABORA_ONLINE_FILES}/file-hash-123`, syncInUrl ?? configuration.server.publicUrl).toString()
      )
      expect(filesLockManager.checkConflicts).toHaveBeenCalledWith(
        mockSpace.dbFile,
        DEPTH.RESOURCE,
        expect.objectContaining({
          userId: mockUser.id,
          app: COLLABORA_APP_LOCK,
          lockScope: LOCK_SCOPE.SHARED
        })
      )
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          tokenType: TOKEN_TYPE.COLLABORA_ONLINE,
          identity: expect.objectContaining({ postMessageOrigin: new URL(configuration.server.publicUrl).origin })
        }),
        expect.any(Object)
      )
    })

    it.each([
      { limit: 'remaining session lifetime', sessionLifetime: 60, expectedLifetime: 60 },
      { limit: 'configured lifetime', sessionLifetime: configuredLifetime + 60, expectedLifetime: configuredLifetime }
    ])('should use the $limit in the JWT and editor URL', async ({ sessionLifetime, expectedLifetime }) => {
      const currentTime = currentTimeStamp()
      const expiresAt = currentTime + expectedLifetime
      const user = { ...mockUser, exp: currentTime + sessionLifetime } as unknown as UserModel

      const result = await service.getSettings(user, mockSpace)

      expect(jwtService.signAsync).toHaveBeenCalledWith(expect.objectContaining({ tokenType: TOKEN_TYPE.COLLABORA_ONLINE, exp: expiresAt }), {
        secret: configuration.auth.token.access.secret
      })
      const editorUrl = new URL(result.documentServerUrl)
      expect(editorUrl.searchParams.get('access_token')).toBe('mock-jwt-token')
      expect(editorUrl.searchParams.get('access_token_ttl')).toBe(String(expiresAt * 1000))
    })

    it('should cap the token lifetime at 24 days to stay below browser setTimeout overflow', async () => {
      const previousRefreshConfig = configuration.auth.token.refresh
      configuration.auth.token.refresh = { ...previousRefreshConfig, expiration: '30d' }
      let cappedService: CollaboraOnlineManager
      try {
        cappedService = new CollaboraOnlineManager(
          jwtService,
          filesLockManager,
          { saveEditorFile } as unknown as FilesVersions,
          { revisionContent } as unknown as FilesVersionStore
        )
      } finally {
        configuration.auth.token.refresh = previousRefreshConfig
      }

      const currentTime = currentTimeStamp()
      const expectedExpiresAt = currentTime + COLLABORA_TOKEN_MAX_TTL_SECONDS
      const user = { ...mockUser, exp: currentTime + 26 * 24 * 60 * 60 } as unknown as UserModel

      const result = await cappedService.getSettings(user, mockSpace)

      expect(jwtService.signAsync).toHaveBeenCalledWith(expect.objectContaining({ tokenType: TOKEN_TYPE.COLLABORA_ONLINE, exp: expectedExpiresAt }), {
        secret: configuration.auth.token.access.secret
      })
      const editorUrl = new URL(result.documentServerUrl)
      expect(editorUrl.searchParams.get('access_token_ttl')).toBe(String(expectedExpiresAt * 1000))
    })

    it.each([
      { state: 'missing', remaining: undefined },
      { state: 'expired', remaining: 0 },
      { state: 'fractional', remaining: 60.5 },
      { state: 'unsafe', remaining: Number.MAX_SAFE_INTEGER }
    ])('should reject a $state session expiration', async ({ remaining }) => {
      const exp = remaining === undefined ? undefined : currentTimeStamp() + remaining
      const user = { ...mockUser, exp } as unknown as UserModel

      await expect(service.getSettings(user, mockSpace)).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED })
      expect(jwtService.signAsync).not.toHaveBeenCalled()
    })

    it('serves revision metadata in a distinct read-only session even for users who can edit the current file', async () => {
      const revisionId = '20250101T120000000Z-00000000-0000-4000-8000-000000000001'
      const capturedAt = '2025-01-01T12:00:00.000Z'
      const space = { ...mockSpace, realPath: '/path/to/document.DOCX', envPermissions: SPACE_OPERATION.MODIFY } as SpaceEnv
      const archive = { path: '/archive/content', size: 42, capturedAt }
      revisionContent.mockResolvedValueOnce(archive).mockResolvedValueOnce(archive)
      vi.mocked(filesUtils.genHash).mockReturnValueOnce('revision-document-id')

      const settings = await service.getSettings(mockUser, space, revisionId)
      expect(settings).toMatchObject({ documentServerUrl: expect.stringContaining('revision-document-id'), mode: FILE_MODE.VIEW, hasLock: false })
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({ identity: expect.objectContaining({ revisionId, dbFileHash: 'revision-document-id' }) }),
        expect.any(Object)
      )

      const request = {
        user: { ...mockUser, revisionId },
        space,
        params: { dbFileHash: 'revision-document-id' }
      } as FastifyCollaboraOnlineSpaceRequest
      await expect(service.checkFileInfo(request)).resolves.toMatchObject({
        Size: 42,
        Version: 'revision-document-id',
        LastModifiedTime: capturedAt,
        ReadOnly: true,
        UserCanWrite: false,
        SupportsLocks: false
      })
      await expect(service.saveDocument(request)).rejects.toThrow('File revisions are read-only')
      await expect(service.manageLock(request, {} as FastifyReply)).rejects.toThrow('File revisions are read-only')
    })

    it('serves the current file in a read-only preview session without checking editor locks', async () => {
      const space = { ...mockSpace, envPermissions: SPACE_OPERATION.MODIFY } as SpaceEnv
      vi.mocked(filesUtils.genEtag).mockReturnValue('current-etag')
      vi.mocked(filesUtils.genHash).mockReturnValueOnce('live-preview-id')

      const settings = await service.getSettings(mockUser, space, undefined, true)
      expect(settings).toMatchObject({ documentServerUrl: expect.stringContaining('live-preview-id'), mode: FILE_MODE.VIEW, hasLock: false })
      expect(fs.stat).toHaveBeenCalledExactlyOnceWith(space.realPath)
      expect(filesUtils.isPathExists).not.toHaveBeenCalled()
      expect(filesUtils.genEtag).toHaveBeenCalledWith({ size: 42, mtime: mtime.getTime() }, undefined, false)
      expect(filesUtils.genHash).toHaveBeenCalledWith('file-hash-123:preview:current-etag', 'sha256')
      expect(filesLockManager.checkConflicts).not.toHaveBeenCalled()
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({ identity: expect.objectContaining({ readOnly: true, dbFileHash: 'live-preview-id' }) }),
        expect.any(Object)
      )

      const request = { user: { ...mockUser, readOnly: true }, space } as FastifyCollaboraOnlineSpaceRequest
      await expect(service.checkFileInfo(request)).resolves.toMatchObject({
        Size: 42,
        ReadOnly: true,
        UserCanWrite: false,
        SupportsUpdate: false,
        SupportsLocks: false
      })
      expect(revisionContent).not.toHaveBeenCalled()
      await expect(service.saveDocument(request)).rejects.toThrow('File preview is read-only')
      await expect(service.manageLock(request, {} as FastifyReply)).rejects.toThrow('File preview is read-only')
    })

    it('should return settings with view mode when lock conflict exists', async () => {
      const spaceWithPermissions = {
        ...mockSpace,
        envPermissions: SPACE_OPERATION.MODIFY
      } as unknown as SpaceEnv

      const mockLock = { userId: '2', options: { lockToken: 'token-123' } }
      const mockFileLockProps: FileLockProps = {
        owner: {
          id: '2',
          login: 'otheruser',
          email: 'other@example.com',
          fullName: 'Other User'
        },
        app: COLLABORA_APP_LOCK,
        isExclusive: false
      }

      vi.spyOn(filesLockManager, 'checkConflicts').mockRejectedValue(new LockConflict(mockLock as any, 'conflict'))
      vi.spyOn<{ convertLockToFileLockProps: (lock: FileLock) => FileLockProps }, 'convertLockToFileLockProps'>(
        filesLockManager,
        'convertLockToFileLockProps'
      ).mockReturnValue(mockFileLockProps)

      const result = await service.getSettings(mockUser, spaceWithPermissions)

      expect(result.mode).toBe(FILE_MODE.VIEW)
      expect(result.hasLock).toEqual(mockFileLockProps)
    })

    it('should return view mode when user does not have modify permissions', async () => {
      const spaceWithoutPermissions = {
        ...mockSpace,
        envPermissions: ''
      } as unknown as SpaceEnv

      const result = await service.getSettings(mockUser, spaceWithoutPermissions)

      expect(result.mode).toBe(FILE_MODE.VIEW)
      expect(filesLockManager.checkConflicts).not.toHaveBeenCalled()
    })

    it('should return view mode when document is in trash repository', async () => {
      const trashSpace = {
        ...mockSpace,
        envPermissions: SPACE_OPERATION.MODIFY,
        inTrashRepository: true
      } as unknown as SpaceEnv

      const result = await service.getSettings(mockUser, trashSpace)

      expect(result.mode).toBe(FILE_MODE.VIEW)
      expect(filesLockManager.checkConflicts).not.toHaveBeenCalled()
    })

    it('should throw error when document extension is not supported', async () => {
      const spaceWithUnsupportedFile = {
        ...mockSpace,
        realPath: '/path/to/document.xyz'
      } as unknown as SpaceEnv

      await expect(service.getSettings(mockUser, spaceWithUnsupportedFile)).rejects.toThrow(
        new HttpException('Document not supported', HttpStatus.BAD_REQUEST)
      )
    })

    it('should throw error when document does not exist', async () => {
      vi.mocked(fs.stat).mockRejectedValueOnce(Object.assign(new Error('File not found'), { code: 'ENOENT' }))
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(false)

      await expect(service.getSettings(mockUser, mockSpace)).rejects.toThrow(new HttpException('Document not found', HttpStatus.NOT_FOUND))
    })

    it('should throw error when path is a directory', async () => {
      vi.mocked(fs.stat).mockResolvedValueOnce({ isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>)

      await expect(service.getSettings(mockUser, mockSpace)).rejects.toThrow(new HttpException('Document must be a file', HttpStatus.BAD_REQUEST))
    })
  })

  describe('checkFileInfo', () => {
    it('should return file information', async () => {
      const mockStats = {
        size: 1024,
        mtime: new Date('2024-01-01T10:00:00Z')
      }

      const mockRequest = {
        user: { ...mockUser, postMessageOrigin: 'https://domain.com' },
        space: {
          ...mockSpace,
          envPermissions: SPACE_OPERATION.MODIFY
        }
      } as unknown as FastifyCollaboraOnlineSpaceRequest

      vi.spyOn(fs, 'stat').mockResolvedValue(mockStats as any)
      vi.spyOn(filesUtils, 'fileName').mockReturnValue('document.docx')
      vi.spyOn(filesUtils, 'genEtag').mockReturnValue('etag-123')
      const { getAvatarBase64 } = await import('../../../users/utils/avatar.js')
      vi.mocked(getAvatarBase64).mockResolvedValue('base64-avatar')

      const result = await service.checkFileInfo(mockRequest)

      expect(result).toEqual({
        BaseFileName: 'document.docx',
        BreadcrumbDocName: '\u00a0',
        Version: 'etag-123',
        OwnerId: '1',
        Size: 1024,
        LastModifiedTime: '2024-01-01T10:00:00.000Z',
        UserId: '1',
        UserFriendlyName: 'Test User (test@example.com)',
        ReadOnly: false,
        PostMessageOrigin: 'https://domain.com',
        UserExtraInfo: { avatar: 'base64-avatar' },
        UserCanNotWriteRelative: true,
        UserCanWrite: true,
        UserCanRename: false,
        SupportsUpdate: true,
        SupportsRename: false,
        SupportsExport: true,
        SupportsCoauth: true,
        SupportsLocks: true,
        SupportsGetLock: true
      })
    })

    it('should set UserCanWrite to false when user does not have modify permissions', async () => {
      const mockStats = {
        size: 1024,
        mtime: new Date('2024-01-01T10:00:00Z')
      }

      const mockRequest = {
        user: mockUser,
        space: {
          ...mockSpace,
          envPermissions: ''
        }
      } as unknown as FastifyCollaboraOnlineSpaceRequest

      vi.spyOn(fs, 'stat').mockResolvedValue(mockStats as any)
      vi.spyOn(filesUtils, 'fileName').mockReturnValue('document.docx')
      vi.spyOn(filesUtils, 'genEtag').mockReturnValue('etag-123')
      const { getAvatarBase64 } = await import('../../../users/utils/avatar.js')
      vi.mocked(getAvatarBase64).mockResolvedValue('base64-avatar')

      const result = await service.checkFileInfo(mockRequest)

      expect(result.UserCanWrite).toBe(false)
    })

    it('should set UserCanWrite to false when document is in trash repository', async () => {
      const mockStats = {
        size: 1024,
        mtime: new Date('2024-01-01T10:00:00Z')
      }

      const mockRequest = {
        user: mockUser,
        space: {
          ...mockSpace,
          envPermissions: SPACE_OPERATION.MODIFY,
          inTrashRepository: true
        }
      } as unknown as FastifyCollaboraOnlineSpaceRequest

      vi.spyOn(fs, 'stat').mockResolvedValue(mockStats as any)
      vi.spyOn(filesUtils, 'fileName').mockReturnValue('document.docx')
      vi.spyOn(filesUtils, 'genEtag').mockReturnValue('etag-123')
      const { getAvatarBase64 } = await import('../../../users/utils/avatar.js')
      vi.mocked(getAvatarBase64).mockResolvedValue('base64-avatar')

      const result = await service.checkFileInfo(mockRequest)

      expect(result.UserCanWrite).toBe(false)
    })
  })

  describe('saveDocument', () => {
    beforeEach(() => {
      vi.spyOn(filesUtils, 'isPathExists').mockResolvedValue(true)
      vi.mocked(fs.stat).mockResolvedValue({ isDirectory: () => false } as Awaited<ReturnType<typeof fs.stat>>)
      vi.spyOn(filesUtils, 'fileName').mockReturnValue('document.docx')
      vi.spyOn(filesUtils, 'uniqueFilePathFromDir').mockResolvedValue('/tmp/document-unique.docx')
      vi.spyOn(filesUtils, 'writeUploadFromStream').mockResolvedValue(undefined)
      vi.spyOn(filesUtils, 'removeFiles').mockResolvedValue(undefined)
    })

    it('should save document successfully', async () => {
      const mockStats = {
        isDirectory: () => false,
        mtime: new Date('2024-01-01T11:00:00Z')
      }

      const mockRequest = {
        user: mockUser,
        space: mockSpace,
        headers: {
          'content-length': '1024'
        },
        raw: new Readable()
      } as unknown as FastifyCollaboraOnlineSpaceRequest

      vi.spyOn(fs, 'stat').mockResolvedValue(mockStats as any)
      vi.spyOn(filesUtils, 'fileSize').mockResolvedValue(1024)

      const result = await service.saveDocument(mockRequest)

      expect(result).toEqual({
        LastModifiedTime: '2024-01-01T11:00:00.000Z'
      })
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledWith(
        '/tmp/document-unique.docx',
        mockRequest.raw,
        expect.objectContaining({ limiter: expect.objectContaining({ consume: expect.any(Function) }) })
      )
      expect(saveEditorFile).toHaveBeenCalledExactlyOnceWith(mockUser, mockSpace, '/tmp/document-unique.docx', 1024)
      expect(vi.mocked(filesUtils.fileSize).mock.invocationCallOrder[0]).toBeLessThan(saveEditorFile.mock.invocationCallOrder[0])
      expect(filesUtils.removeFiles).toHaveBeenCalledWith('/tmp/document-unique.docx')
    })

    it('should throw error when document size mismatch', async () => {
      const mockRequest = {
        user: mockUser,
        space: mockSpace,
        headers: {
          'content-length': '1024',
          [COLLABORA_HEADERS.Timestamp]: '2024-01-01T10:00:00.000Z'
        },
        raw: new Readable()
      } as unknown as FastifyCollaboraOnlineSpaceRequest

      vi.spyOn(filesUtils, 'fileSize').mockResolvedValue(512)
      vi.spyOn(fs, 'stat').mockResolvedValue({ isDirectory: () => false, mtime: new Date('2024-01-01T10:00:00.000Z') } as any)

      await expect(service.saveDocument(mockRequest)).rejects.toThrow(new HttpException('Size Mismatch', HttpStatus.BAD_REQUEST))
      expect(saveEditorFile).not.toHaveBeenCalled()
      expect(filesUtils.removeFiles).toHaveBeenCalledWith('/tmp/document-unique.docx')
    })

    it('should reject a known document size above the remaining quota before writing', async () => {
      const mockRequest = {
        user: mockUser,
        space: { ...mockSpace, storageQuota: 10, storageUsage: 9 },
        headers: { 'content-length': '2' },
        raw: new Readable()
      } as unknown as FastifyCollaboraOnlineSpaceRequest

      await expect(service.saveDocument(mockRequest)).rejects.toThrow(new HttpException('Storage quota exceeded', HttpStatus.INSUFFICIENT_STORAGE))

      expect(filesUtils.writeUploadFromStream).not.toHaveBeenCalled()
      expect(filesUtils.removeFiles).toHaveBeenCalledWith('/tmp/document-unique.docx')
    })

    it('should preserve the upload size error and remove the temporary file', async () => {
      const mockRequest = {
        user: mockUser,
        space: mockSpace,
        headers: {},
        raw: new Readable()
      } as unknown as FastifyCollaboraOnlineSpaceRequest

      vi.mocked(filesUtils.writeUploadFromStream).mockRejectedValueOnce(new FileError(HttpStatus.PAYLOAD_TOO_LARGE, 'File size limit exceeded'))

      await expect(service.saveDocument(mockRequest)).rejects.toThrow(new HttpException('File size limit exceeded', HttpStatus.PAYLOAD_TOO_LARGE))
      expect(filesUtils.removeFiles).toHaveBeenCalledWith('/tmp/document-unique.docx')
      expect(saveEditorFile).not.toHaveBeenCalled()
    })

    it('should throw error when timestamp mismatch', async () => {
      const mockRequest = {
        user: mockUser,
        space: mockSpace,
        headers: {
          'content-length': '1024',
          [COLLABORA_HEADERS.Timestamp]: '2024-01-01T10:00:00.000Z'
        },
        raw: new Readable()
      } as unknown as FastifyCollaboraOnlineSpaceRequest

      vi.spyOn(fs, 'stat').mockResolvedValue({ isDirectory: () => false, mtime: new Date('2024-01-01T11:00:00.000Z') } as any)

      await expect(service.saveDocument(mockRequest)).rejects.toThrow(new HttpException({ LOOLStatusCode: 1010 }, HttpStatus.CONFLICT))
    })

    it('should throw error when document does not exist', async () => {
      const mockRequest = {
        user: mockUser,
        space: mockSpace,
        headers: {
          'content-length': '1024'
        },
        raw: new Readable()
      } as unknown as FastifyCollaboraOnlineSpaceRequest

      vi.mocked(fs.stat).mockRejectedValueOnce(Object.assign(new Error('File not found'), { code: 'ENOENT' }))
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(false)

      await expect(service.saveDocument(mockRequest)).rejects.toThrow(new HttpException('Document not found', HttpStatus.NOT_FOUND))
    })
  })

  describe('manageLock', () => {
    const mockReply = {
      header: vi.fn().mockReturnThis()
    } as unknown as FastifyReply

    describe('LOCK action', () => {
      it('should create a new lock', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.LOCK,
            [COLLABORA_HEADERS.LockToken]: 'new-lock-token'
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest

        vi.spyOn(filesLockManager, 'refreshLockByToken').mockResolvedValue([false, null])
        vi.spyOn(filesLockManager, 'create').mockResolvedValue([true, {} as any])

        await service.manageLock(mockRequest, mockReply)

        expect(filesLockManager.create).toHaveBeenCalledWith(
          mockUser,
          mockSpace.dbFile,
          COLLABORA_APP_LOCK,
          DEPTH.RESOURCE,
          expect.objectContaining({
            lockToken: 'new-lock-token',
            lockScope: LOCK_SCOPE.SHARED
          }),
          expect.any(Number)
        )
      })

      it('should refresh existing lock', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.LOCK,
            [COLLABORA_HEADERS.LockToken]: 'existing-lock-token'
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest

        const existingLock = { key: 'lock-key', options: { lockToken: 'existing-lock-token' } }
        vi.spyOn(filesLockManager, 'refreshLockByToken').mockResolvedValue([true, existingLock as any])

        await service.manageLock(mockRequest, mockReply)

        expect(filesLockManager.refreshLockByToken).toHaveBeenCalledWith(mockSpace.dbFile, 'existing-lock-token', expect.any(Number))
        expect(filesLockManager.create).not.toHaveBeenCalled()
      })

      it('should reject a stale existing lock handle', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.LOCK,
            [COLLABORA_HEADERS.LockToken]: 'stale-lock-token'
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest
        const existingLock = { key: 'lock-key', options: { lockToken: 'stale-lock-token' } }
        vi.spyOn(filesLockManager, 'refreshLockByToken').mockResolvedValue([false, existingLock as any])

        await expect(service.manageLock(mockRequest, mockReply)).rejects.toThrow(new HttpException('Lock not found', HttpStatus.CONFLICT))
      })

      it('should throw conflict when lock creation fails', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.LOCK,
            [COLLABORA_HEADERS.LockToken]: 'new-lock-token'
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest

        const conflictingLock = { options: { lockToken: 'conflicting-token' } }
        vi.spyOn(filesLockManager, 'refreshLockByToken').mockResolvedValue([false, null])
        vi.spyOn(filesLockManager, 'create').mockResolvedValue([false, conflictingLock as any])

        await expect(service.manageLock(mockRequest, mockReply)).rejects.toThrow(new HttpException('The file is locked', HttpStatus.CONFLICT))
        expect(mockReply.header).toHaveBeenCalledWith(COLLABORA_HEADERS.LockToken, 'conflicting-token')
      })

      it('should throw error when lock token is missing', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.LOCK
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest

        await expect(service.manageLock(mockRequest, mockReply)).rejects.toThrow(new HttpException('Lock token is required', HttpStatus.CONFLICT))
      })
    })

    describe('UNLOCK action', () => {
      it('should remove existing lock', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.UNLOCK,
            [COLLABORA_HEADERS.LockToken]: 'lock-token-to-remove'
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest

        const existingLock = { key: 'lock-key', options: { lockToken: 'lock-token-to-remove' } }
        vi.spyOn(filesLockManager, 'removeLockByToken').mockResolvedValue([true, existingLock as any])

        await service.manageLock(mockRequest, mockReply)

        expect(filesLockManager.removeLockByToken).toHaveBeenCalledWith(mockSpace.dbFile, 'lock-token-to-remove')
      })

      it('should reject a stale lock handle during unlock', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.UNLOCK,
            [COLLABORA_HEADERS.LockToken]: 'stale-lock-token'
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest
        vi.spyOn(filesLockManager, 'removeLockByToken').mockResolvedValue([false, { key: 'lock-key' } as any])

        await expect(service.manageLock(mockRequest, mockReply)).rejects.toThrow(new HttpException('Lock not found', HttpStatus.CONFLICT))
      })

      it('should throw error when lock does not exist', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.UNLOCK,
            [COLLABORA_HEADERS.LockToken]: 'non-existent-token'
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest

        vi.spyOn(filesLockManager, 'removeLockByToken').mockResolvedValue([false, null])

        await expect(service.manageLock(mockRequest, mockReply)).rejects.toThrow(new HttpException('Lock not found', HttpStatus.CONFLICT))
      })
    })

    describe('GET_LOCK action', () => {
      it('should return lock token when lock exists', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.GET_LOCK
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest

        const existingLock = { options: { lockToken: 'existing-lock-token' } }
        vi.spyOn(filesLockManager, 'getLocksByPath').mockResolvedValue([existingLock as any])

        await service.manageLock(mockRequest, mockReply)

        expect(mockReply.header).toHaveBeenCalledWith(COLLABORA_HEADERS.LockToken, 'existing-lock-token')
      })

      it('should not set header when no lock exists', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.GET_LOCK
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest

        vi.spyOn(filesLockManager, 'getLocksByPath').mockResolvedValue([])

        await service.manageLock(mockRequest, mockReply)

        expect(mockReply.header).not.toHaveBeenCalled()
      })
    })

    describe('REFRESH_LOCK action', () => {
      it('should refresh existing lock', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.REFRESH_LOCK,
            [COLLABORA_HEADERS.LockToken]: 'lock-token-to-refresh'
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest

        const existingLock = { key: 'lock-key', options: { lockToken: 'lock-token-to-refresh' } }
        vi.spyOn(filesLockManager, 'refreshLockByToken').mockResolvedValue([true, existingLock as any])

        await service.manageLock(mockRequest, mockReply)

        expect(filesLockManager.refreshLockByToken).toHaveBeenCalledWith(mockSpace.dbFile, 'lock-token-to-refresh', expect.any(Number))
      })

      it('should reject a stale lock handle during refresh', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.REFRESH_LOCK,
            [COLLABORA_HEADERS.LockToken]: 'stale-lock-token'
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest
        vi.spyOn(filesLockManager, 'refreshLockByToken').mockResolvedValue([false, { key: 'lock-key' } as any])

        await expect(service.manageLock(mockRequest, mockReply)).rejects.toThrow(new HttpException('Lock not found', HttpStatus.CONFLICT))
      })

      it('should throw error when lock does not exist', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: COLLABORA_LOCK_ACTION.REFRESH_LOCK,
            [COLLABORA_HEADERS.LockToken]: 'non-existent-token'
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest

        vi.spyOn(filesLockManager, 'refreshLockByToken').mockResolvedValue([false, null])

        await expect(service.manageLock(mockRequest, mockReply)).rejects.toThrow(new HttpException('Lock not found', HttpStatus.CONFLICT))
      })
    })

    describe('Unknown action', () => {
      it('should throw error for unknown lock action', async () => {
        const mockRequest = {
          user: mockUser,
          space: mockSpace,
          headers: {
            [COLLABORA_HEADERS.Action]: 'UNKNOWN_ACTION'
          }
        } as unknown as FastifyCollaboraOnlineSpaceRequest

        await expect(service.manageLock(mockRequest, mockReply)).rejects.toThrow(new HttpException('Unknown lock action', HttpStatus.BAD_REQUEST))
      })
    })
  })
})
