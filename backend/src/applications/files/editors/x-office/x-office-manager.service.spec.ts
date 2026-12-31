import { HttpService } from '@nestjs/axios'
import { HttpException, HttpStatus, StreamableFile } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { Test, TestingModule } from '@nestjs/testing'
import { AxiosResponse } from 'axios'
import type { FastifyReply } from 'fastify'
import fs from 'node:fs/promises'
import { Readable } from 'stream'
import { Mocked } from 'vitest'
import { TOKEN_TYPE } from '../../../../authentication/interfaces/token.interface.js'
import { currentTimeStamp, SERVER_NAME } from '../../../../common/shared.js'
import { configuration } from '../../../../configuration/config.environment.js'
import { Cache } from '../../../../infrastructure/cache/cache.service.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import type { UserModel } from '../../../users/models/user.model.js'
import { DEPTH, LOCK_SCOPE } from '../../../webdav/constants/webdav.js'
import { FILE_MODE } from '../../core/constants/operations.js'
import type { FileLock } from '../../locks/interfaces/file-lock.interface.js'
import { LockConflict } from '../../locks/models/file-lock-error.js'
import { FilesLockManager } from '../../locks/services/files-lock-manager.service.js'
import { maxFileSizeExceededError } from '../../core/utils/errors.js'
import * as filesUtils from '../../core/utils/files.js'
import { FilesOperations } from '../../operations/services/files-operations.service.js'
import { FilesVersionStore } from '../../versions/services/files-version-store.service.js'
import { FilesVersions } from '../../versions/services/files-versions.service.js'
import { XOfficeManager } from './x-office-manager.service.js'
import { EURO_OFFICE_DOCKER_PROXY_PATH, ONLY_OFFICE_APP_LOCK, ONLY_OFFICE_DOCKER_PROXY_PATH } from './x-office.constants.js'
import type { FastifyXOfficeRequest, XOfficeUser } from './x-office.interfaces.js'
import { API_X_OFFICE_CALLBACK, API_X_OFFICE_DOCUMENT } from './x-office.routes.js'

vi.mock('../../core/utils/files.js')
vi.mock('../../../users/utils/avatar.js', () => ({
  getAvatarBase64: vi.fn().mockResolvedValue('data:image/png;base64,iVBORw0KGgo=')
}))

describe(XOfficeManager.name, () => {
  let service: XOfficeManager
  let cache: Mocked<Cache>
  let httpService: Mocked<HttpService>
  let jwtService: Mocked<JwtService>
  let filesLockManager: Mocked<FilesLockManager>
  let filesMethods: Mocked<FilesOperations>
  let filesVersions: FilesVersions
  let versionStore: FilesVersionStore
  const revisionContent = vi.fn<FilesVersionStore['revisionContent']>()
  const downloadRevision = vi.fn<FilesVersions['download']>()
  const saveEditorFile = vi.fn<FilesVersions['saveEditorFile']>().mockResolvedValue(undefined)
  let previousEnabled: boolean
  let previousPublicUrl: string | null
  let previousSyncInUrl: string | null

  const mockUser = {
    id: '1',
    login: 'testuser',
    email: 'test@example.com',
    fullName: 'Test User',
    language: 'en',
    role: 'user',
    applications: []
  } as unknown as UserModel

  const mockSpaceEnv = {
    realPath: '/real/path/document.docx',
    relativeUrl: '/document.docx',
    url: 'space/document.docx',
    dbFile: {
      directory: '/space',
      name: 'document.docx',
      storageId: 1,
      storageTypeId: 1
    },
    permissions: 'r,m,d',
    envPermissions: 'r,m,d'
  } as unknown as SpaceEnv

  const mockRequest = {
    headers: {
      'user-agent': 'Mozilla/5.0'
    }
  } as any

  beforeEach(async () => {
    const { getExtensionWithoutDot } = await vi.importActual<typeof filesUtils>('../../core/utils/files.js')
    vi.mocked(filesUtils.getExtensionWithoutDot).mockImplementation(getExtensionWithoutDot)
    previousEnabled = configuration.applications.files.editors.onlyoffice.enabled
    previousPublicUrl = configuration.applications.files.editors.onlyoffice.publicUrl
    previousSyncInUrl = configuration.applications.files.editors.onlyoffice.syncInUrl
    configuration.applications.files.editors.onlyoffice.enabled = true
    configuration.applications.files.editors.onlyoffice.publicUrl = null
    configuration.applications.files.editors.onlyoffice.syncInUrl = null

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        XOfficeManager,
        {
          provide: Cache,
          useValue: {
            get: vi.fn(),
            set: vi.fn(),
            del: vi.fn()
          }
        },
        {
          provide: HttpService,
          useValue: {
            axiosRef: vi.fn()
          }
        },
        {
          provide: JwtService,
          useValue: {
            signAsync: vi.fn(),
            verifyAsync: vi.fn()
          }
        },
        {
          provide: FilesLockManager,
          useValue: {
            checkConflicts: vi.fn(),
            convertLockToFileLockProps: vi.fn(),
            create: vi.fn(),
            getLocksByPath: vi.fn(),
            removeLock: vi.fn(),
            isPathLocked: vi.fn()
          }
        },
        { provide: FilesOperations, useValue: { headOrGet: vi.fn() } },
        { provide: FilesVersions, useValue: { download: downloadRevision, saveEditorFile } },
        { provide: FilesVersionStore, useValue: { revisionContent } }
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<XOfficeManager>(XOfficeManager)
    cache = module.get(Cache)
    httpService = module.get(HttpService)
    jwtService = module.get(JwtService)
    filesLockManager = module.get(FilesLockManager)
    filesMethods = module.get(FilesOperations)
    filesVersions = module.get(FilesVersions)
    versionStore = module.get(FilesVersionStore)
  })

  afterEach(() => {
    configuration.applications.files.editors.onlyoffice.enabled = previousEnabled
    configuration.applications.files.editors.onlyoffice.publicUrl = previousPublicUrl
    configuration.applications.files.editors.onlyoffice.syncInUrl = previousSyncInUrl
    vi.clearAllMocks()
  })

  it('builds the conversion endpoint without a double slash', () => {
    configuration.applications.files.editors.onlyoffice.publicUrl = 'https://office.example.test/subpath/'
    const configuredService = new XOfficeManager(httpService, cache, jwtService, filesLockManager, filesMethods, filesVersions, versionStore)

    expect((configuredService as any).convertUrl).toBe('https://office.example.test/subpath/ConvertService.ashx')
  })

  describe('getDocument', () => {
    const publicUrl = 'https://sync.example'
    const req = {
      headers: { authorization: 'Bearer office-token' },
      params: { '*': 'space/lébà.docx' },
      space: { url: 'space/lébà.docx' },
      user: mockUser,
      url: `${API_X_OFFICE_DOCUMENT}/space/l%C3%A9b%C3%A0.docx?token=sync-in-token`
    } as unknown as FastifyXOfficeRequest
    const res = {} as FastifyReply
    let previousPublicUrl: typeof configuration.server.publicUrl

    beforeEach(() => {
      previousPublicUrl = configuration.server.publicUrl
      configuration.server.publicUrl = publicUrl
    })

    afterEach(() => {
      configuration.server.publicUrl = previousPublicUrl
    })

    it('serves the signed request through a private URL when a public URL is configured', async () => {
      jwtService.verifyAsync.mockResolvedValue({ exp: currentTimeStamp() + 60, payload: { url: `http://192.168.1.10:8080${req.url}` } })
      const stream = new StreamableFile(Buffer.from('document'))
      filesMethods.headOrGet.mockResolvedValue(stream)

      await expect(service.getDocument(req, res)).resolves.toBe(stream)

      expect(jwtService.verifyAsync).toHaveBeenCalledWith('office-token', { secret: configuration.applications.files.editors.onlyoffice.secret })
      expect(filesMethods.headOrGet).toHaveBeenCalledWith(req, res)
    })

    it('serves the same document when the path encoding and other query parameters differ', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        exp: currentTimeStamp() + 60,
        payload: { url: `${publicUrl}${req.url.replace('l%C3%A9b%C3%A0.docx', 'l%c3%a9b%c3%a0.docx')}` }
      })
      const request = { ...req, url: `${req.url}&cache=1` }
      const stream = new StreamableFile(Buffer.from('document'))
      filesMethods.headOrGet.mockResolvedValue(stream)

      await expect(service.getDocument(request, res)).resolves.toBe(stream)
      expect(filesMethods.headOrGet).toHaveBeenCalledWith(request, res)
    })

    it('serves a signed revision request only for the path bound to the session', async () => {
      const request = {
        ...req,
        user: { ...mockUser, onlyOfficeRevision: { spaceUrl: req.space.url, revisionId: 'revision-id' } } as XOfficeUser
      }
      const stream = new StreamableFile(Buffer.from('revision'))
      jwtService.verifyAsync.mockResolvedValue({ exp: currentTimeStamp() + 60, payload: { url: `${publicUrl}${request.url}` } })
      downloadRevision.mockResolvedValueOnce(stream)

      await expect(service.getDocument(request, res)).resolves.toBe(stream)
      await expect(service.getDocument({ ...request, space: { url: 'space/other.docx' } as SpaceEnv }, res)).rejects.toThrow(
        'Document does not match the revision session'
      )
      expect(downloadRevision).toHaveBeenCalledExactlyOnceWith(request, res, 'revision-id')
      expect(filesMethods.headOrGet).not.toHaveBeenCalled()
    })

    it('serves a signed live preview request only for the path bound to the session', async () => {
      const request = { ...req, user: { ...mockUser, onlyOfficePreview: req.space.url } as XOfficeUser }
      const stream = new StreamableFile(Buffer.from('document'))
      jwtService.verifyAsync.mockResolvedValue({ exp: currentTimeStamp() + 60, payload: { url: `${publicUrl}${request.url}` } })
      filesMethods.headOrGet.mockResolvedValueOnce(stream)

      await expect(service.getDocument(request, res)).resolves.toBe(stream)
      await expect(service.getDocument({ ...request, space: { url: 'space/other.docx' } as SpaceEnv }, res)).rejects.toThrow(
        'Document does not match the preview session'
      )
      expect(filesMethods.headOrGet).toHaveBeenCalledExactlyOnceWith(request, res)
      expect(downloadRevision).not.toHaveBeenCalled()
    })

    it('rejects a request without a document server bearer token', async () => {
      await expect(service.getDocument({ ...req, headers: {} }, res)).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED })

      expect(jwtService.verifyAsync).not.toHaveBeenCalled()
      expect(filesMethods.headOrGet).not.toHaveBeenCalled()
    })

    it('rejects a verified token without an expiration', async () => {
      jwtService.verifyAsync.mockResolvedValue({ payload: { url: `${publicUrl}${req.url}` } })

      await expect(service.getDocument(req, res)).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED })

      expect(filesMethods.headOrGet).not.toHaveBeenCalled()
    })

    it.each([
      req.url.replace('sync-in-token', 'another-token'),
      req.url.replace('l%C3%A9b%C3%A0.docx', 'another.docx'),
      req.url.replace('/document/', '/callback/'),
      `${req.url}&token=another-token`
    ])('rejects a token signed for a different request target (%s)', async (requestTarget) => {
      jwtService.verifyAsync.mockResolvedValue({ exp: currentTimeStamp() + 60, payload: { url: `${publicUrl}${requestTarget}` } })

      await expect(service.getDocument(req, res)).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED })

      expect(filesMethods.headOrGet).not.toHaveBeenCalled()
    })
  })

  describe('getSettings', () => {
    const mtime = new Date('2025-01-01T12:00:00.000Z')

    beforeEach(() => {
      vi.mocked(filesUtils.isPathExists).mockResolvedValue(true)
      vi.spyOn(fs, 'stat').mockResolvedValue({ isDirectory: () => false, size: 42, mtime } as Awaited<ReturnType<typeof fs.stat>>)
      filesLockManager.checkConflicts.mockResolvedValue(undefined)
      jwtService.signAsync.mockResolvedValue('mock-token')
      cache.get.mockResolvedValue(null)
      cache.set.mockResolvedValue(undefined as never)
      vi.mocked(filesUtils.genEtag).mockReturnValue('mock-etag')
    })

    afterEach(() => {
      vi.mocked(fs.stat).mockRestore()
    })

    it('uses a scoped token and a separate read-only document key for an archived revision', async () => {
      const revisionId = '20250101T120000000Z-00000000-0000-4000-8000-000000000001'
      const revision = { spaceUrl: mockSpaceEnv.url, revisionId }
      revisionContent.mockResolvedValueOnce({ path: '/archive/content', size: 42, capturedAt: '2025-01-01T12:00:00.000Z' })
      vi.mocked(filesUtils.genHash).mockReturnValueOnce('archived-document-key')

      const { config, hasLock } = await service.getSettings(mockUser, mockSpaceEnv, mockRequest, revisionId)

      expect(revisionContent).toHaveBeenCalledWith(mockUser, mockSpaceEnv, revisionId)
      expect(config.document).toMatchObject({ key: 'archived-document-key', permissions: { edit: false } })
      expect(config.editorConfig?.mode).toBe(FILE_MODE.VIEW)
      expect(config.editorConfig?.callbackUrl).toBeUndefined()
      expect(hasLock).toBe(false)
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({ tokenType: TOKEN_TYPE.ONLY_OFFICE, identity: expect.objectContaining({ onlyOfficeRevision: revision }) }),
        expect.any(Object)
      )
      await expect(service.callBack({ ...mockUser, onlyOfficeRevision: revision } as XOfficeUser, mockSpaceEnv, 'token')).rejects.toThrow(
        'File revisions are read-only'
      )
    })

    it('serves the current file with a scoped preview token and no editor callback', async () => {
      vi.mocked(filesUtils.genUniqHashFromFileDBProps).mockReturnValueOnce('current-file-id')
      vi.mocked(filesUtils.genHash).mockReturnValueOnce('live-preview-key')

      const settings = await service.getSettings(mockUser, mockSpaceEnv, mockRequest, undefined, true)

      expect(settings.config.document).toMatchObject({ key: 'live-preview-key', permissions: { edit: false } })
      expect(settings.config.editorConfig).toMatchObject({ mode: FILE_MODE.VIEW, customization: { forcesave: false } })
      expect(settings.config.editorConfig?.callbackUrl).toBeUndefined()
      expect(settings.hasLock).toBe(false)
      expect(fs.stat).toHaveBeenCalledExactlyOnceWith(mockSpaceEnv.realPath)
      expect(filesUtils.isPathExists).not.toHaveBeenCalled()
      expect(filesUtils.genEtag).toHaveBeenCalledWith({ size: 42, mtime: mtime.getTime() }, undefined, false)
      expect(filesUtils.genHash).toHaveBeenCalledWith('current-file-id:preview:mock-etag', 'sha256')
      expect(filesLockManager.checkConflicts).not.toHaveBeenCalled()
      expect(revisionContent).not.toHaveBeenCalled()
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          tokenType: TOKEN_TYPE.ONLY_OFFICE,
          identity: expect.objectContaining({ onlyOfficePreview: mockSpaceEnv.url })
        }),
        expect.any(Object)
      )
      await expect(service.callBack({ ...mockUser, onlyOfficePreview: mockSpaceEnv.url } as XOfficeUser, mockSpaceEnv, 'token')).rejects.toThrow(
        'File preview is read-only'
      )
    })

    it('should return editor settings for editable document', async () => {
      const request = {
        ...mockRequest,
        headers: { ...mockRequest.headers, origin: 'https://request.example', host: 'request.example' }
      }
      const result = await service.getSettings(mockUser, mockSpaceEnv, request)

      expect(result.documentServerUrl).toBe(`${configuration.server.publicUrl}${ONLY_OFFICE_DOCKER_PROXY_PATH}`)
      expect(result.config.document?.url).toBe(
        new URL(`${API_X_OFFICE_DOCUMENT}/${mockSpaceEnv.url}?token=mock-token`, configuration.server.publicUrl).toString()
      )
      expect(result.config.editorConfig?.callbackUrl).toBe(
        new URL(`${API_X_OFFICE_CALLBACK}/${mockSpaceEnv.url}?token=mock-token`, configuration.server.publicUrl).toString()
      )
      expect(result.config.documentType).toBe('word')
      expect(result.config.editorConfig!.mode).toBe(FILE_MODE.EDIT)
      expect(result.config.document!.permissions!.edit).toBe(true)
      expect(result.hasLock).toBe(false)
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          tokenType: TOKEN_TYPE.ONLY_OFFICE
        }),
        expect.any(Object)
      )
    })

    it('uses the EuroOffice proxy when no public URL is configured for EuroOffice', async () => {
      const previousEuroOfficeConfig = configuration.applications.files.editors.eurooffice
      configuration.applications.files.editors.onlyoffice.enabled = false
      configuration.applications.files.editors.eurooffice = {
        ...previousEuroOfficeConfig,
        enabled: true,
        publicUrl: null,
        syncInUrl: null,
        secret: 'euro-office-test-secret'
      }

      try {
        const euroOfficeService = new XOfficeManager(httpService, cache, jwtService, filesLockManager, filesMethods, filesVersions, versionStore)
        const { documentServerUrl } = await euroOfficeService.getSettings(mockUser, mockSpaceEnv, mockRequest)

        expect(documentServerUrl).toBe(`${configuration.server.publicUrl}${EURO_OFFICE_DOCKER_PROXY_PATH}`)
      } finally {
        configuration.applications.files.editors.eurooffice = previousEuroOfficeConfig
      }
    })

    it('uses the editor-facing Sync-in URL for the document and callback while keeping browser URLs public', async () => {
      configuration.applications.files.editors.onlyoffice.publicUrl = 'https://office.example.test/onlyoffice'
      configuration.applications.files.editors.onlyoffice.syncInUrl = 'http://sync-in:8080'

      const { config, documentServerUrl } = await service.getSettings(mockUser, mockSpaceEnv, mockRequest)

      expect(documentServerUrl).toBe('https://office.example.test/onlyoffice')
      expect(config.document?.url).toBe(`http://sync-in:8080${API_X_OFFICE_DOCUMENT}/${mockSpaceEnv.url}?token=mock-token`)
      expect(config.editorConfig?.callbackUrl).toBe(`http://sync-in:8080${API_X_OFFICE_CALLBACK}/${mockSpaceEnv.url}?token=mock-token`)
      const publicFileUrl = new URL(`${API_X_OFFICE_DOCUMENT}/${mockSpaceEnv.url}?token=mock-token`, configuration.server.publicUrl).toString()
      expect(config.editorConfig?.embedded).toMatchObject({ embedUrl: publicFileUrl, saveUrl: publicFileUrl, shareUrl: publicFileUrl })
    })

    it('should throw error if document does not exist', async () => {
      vi.mocked(fs.stat).mockRejectedValueOnce(Object.assign(new Error('File not found'), { code: 'ENOENT' }))
      vi.mocked(filesUtils.isPathExists).mockResolvedValueOnce(false)

      await expect(service.getSettings(mockUser, mockSpaceEnv, mockRequest)).rejects.toThrow(
        new HttpException('Document not found', HttpStatus.BAD_REQUEST)
      )
    })

    it('should throw error if path is a directory', async () => {
      vi.mocked(fs.stat).mockResolvedValueOnce({ isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>)

      await expect(service.getSettings(mockUser, mockSpaceEnv, mockRequest)).rejects.toThrow(
        new HttpException('Document must be a file', HttpStatus.BAD_REQUEST)
      )
    })

    it('should throw error if document extension is not supported', async () => {
      const unsupportedSpaceEnv = {
        ...mockSpaceEnv,
        realPath: '/real/path/document.xyz'
      } as unknown as SpaceEnv

      await expect(service.getSettings(mockUser, unsupportedSpaceEnv, mockRequest)).rejects.toThrow(
        new HttpException('Document not supported', HttpStatus.BAD_REQUEST)
      )
    })

    it('should set mode to VIEW when file has lock conflict', async () => {
      const mockLock = {
        key: 'lock-key',
        app: ONLY_OFFICE_APP_LOCK,
        owner: { id: '2', login: 'otheruser' }
      } as any
      const lockError = new LockConflict(mockLock, 'File is locked')
      filesLockManager.checkConflicts.mockRejectedValue(lockError)
      filesLockManager.convertLockToFileLockProps.mockReturnValue({
        owner: { id: '2', login: 'otheruser' }
      } as any)

      const result = await service.getSettings(mockUser, mockSpaceEnv, mockRequest)

      expect(result.config.editorConfig!.mode).toBe(FILE_MODE.VIEW)
      expect(result.config.document!.permissions!.edit).toBe(false)
      expect(result.hasLock).toBeDefined()
    })

    it('should set mode to VIEW when user does not have modify permissions', async () => {
      const viewOnlySpaceEnv = {
        ...mockSpaceEnv,
        permissions: 'r',
        envPermissions: 'r'
      } as unknown as SpaceEnv

      const result = await service.getSettings(mockUser, viewOnlySpaceEnv, mockRequest)

      expect(result.config.editorConfig!.mode).toBe(FILE_MODE.VIEW)
      expect(result.config.document!.permissions!.edit).toBe(false)
    })

    it('should set mode to VIEW when document is in trash repository', async () => {
      const trashSpaceEnv = {
        ...mockSpaceEnv,
        inTrashRepository: true
      } as unknown as SpaceEnv

      const result = await service.getSettings(mockUser, trashSpaceEnv, mockRequest)

      expect(result.config.editorConfig!.mode).toBe(FILE_MODE.VIEW)
      expect(result.config.document!.permissions!.edit).toBe(false)
      expect(filesLockManager.checkConflicts).not.toHaveBeenCalled()
    })

    it('should detect mobile user agent', async () => {
      const mobileRequest = {
        headers: {
          'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X)'
        }
      } as any

      const result = await service.getSettings(mockUser, mockSpaceEnv, mobileRequest)

      expect(result.config.type).toBe('mobile')
    })

    it('should use cached document key', async () => {
      cache.get.mockResolvedValue('cached-doc-key')

      const result = await service.getSettings(mockUser, mockSpaceEnv, mockRequest)

      expect(result.config.document!.key).toBe('cached-doc-key')
      expect(cache.set).not.toHaveBeenCalled()
    })
  })

  describe('callBack', () => {
    const mockToken = 'mock-callback-token'
    const mockDocumentUrl = 'http://localhost:3000/onlyoffice/document.docx?md5=abc123&expires=1739400549&shardkey=-33120641&filename=document.docx'
    const mockOfficeLock: FileLock = {
      lockId: 'lock-id',
      owner: { id: mockUser.id, login: mockUser.login, email: mockUser.email, fullName: mockUser.fullName },
      dbFilePath: 'space/document.docx',
      key: 'lock-key',
      app: ONLY_OFFICE_APP_LOCK,
      depth: DEPTH.RESOURCE,
      expiration: currentTimeStamp() + 300
    }

    beforeEach(() => {
      filesLockManager.removeLock.mockResolvedValue(true)
      filesLockManager.getLocksByPath.mockResolvedValue([])
      filesLockManager.isPathLocked.mockResolvedValue(false)
      cache.del.mockResolvedValue(true)
      vi.mocked(filesUtils.writeUploadFromStream).mockResolvedValue(undefined)
      vi.mocked(filesUtils.fileSize).mockResolvedValue(12)
      vi.mocked(filesUtils.removeFiles).mockResolvedValue(undefined)
    })

    it('rejects a callback with an invalid document server token', async () => {
      jwtService.verifyAsync.mockRejectedValue(new Error('Invalid signature'))

      await expect(service.callBack(mockUser, mockSpaceEnv, mockToken)).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED })
    })

    const mockSuccessfulDownload = () => {
      httpService.axiosRef.mockResolvedValue({
        data: Readable.from(['mock content']),
        headers: { 'content-length': '12' },
        status: 200,
        statusText: 'OK',
        config: {} as any
      } as AxiosResponse)
    }

    const expectSuccessfulSaveCallback = async (url: string, callbackData: Record<string, any> = {}) => {
      jwtService.verifyAsync.mockResolvedValue({
        status: 2,
        actions: [],
        users: [],
        notmodified: false,
        url,
        ...callbackData
      })
      mockSuccessfulDownload()

      const result = await service.callBack(mockUser, mockSpaceEnv, mockToken)

      expect(result).toEqual({ error: 0 })
      expect(httpService.axiosRef).toHaveBeenCalledWith(expect.objectContaining({ url, maxRedirects: 0 }))
      expect(filesUtils.writeUploadFromStream).toHaveBeenCalledWith(
        expect.stringContaining('sync-in-xoffice-'),
        expect.anything(),
        expect.objectContaining({ limiter: expect.objectContaining({ consume: expect.any(Function) }) })
      )
      expect(saveEditorFile).toHaveBeenCalledExactlyOnceWith(mockUser, mockSpaceEnv, expect.stringContaining('sync-in-xoffice-'), 12)
      expect(vi.mocked(filesUtils.fileSize).mock.invocationCallOrder[0]).toBeLessThan(saveEditorFile.mock.invocationCallOrder[0])
    }

    it('should allow internal container document downloads when the editor public URL is not configured', async () => {
      const internalDocumentUrl = 'http://onlyoffice/document.docx?md5=abc123&expires=1739400549&shardkey=-33120641&filename=document.docx'
      await expectSuccessfulSaveCallback(internalDocumentUrl)
    })

    it('should allow document downloads from the public editor origin with a rewritten path', async () => {
      configuration.applications.files.editors.onlyoffice.publicUrl = 'https://office.example.com/onlyoffice'
      const rewrittenPathUrl =
        'https://office.example.com/cache/files/document.docx?md5=abc123&expires=1739400549&shardkey=-33120641&filename=document.docx'
      await expectSuccessfulSaveCallback(rewrittenPathUrl)
    })

    it('should handle status 2 (document closed without changes)', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        status: 2,
        actions: [],
        users: [],
        notmodified: true
      })

      const result = await service.callBack(mockUser, mockSpaceEnv, mockToken)

      expect(result).toEqual({ error: 0 })
      expect(httpService.axiosRef).not.toHaveBeenCalled()
    })

    it('should handle status 3 (error saving document)', async () => {
      await expectSuccessfulSaveCallback(mockDocumentUrl, { status: 3 })
    })

    it('should handle status 4 (document closed with no changes)', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        status: 4,
        actions: []
      })

      const result = await service.callBack(mockUser, mockSpaceEnv, mockToken)

      expect(result).toEqual({ error: 0 })
    })

    it('should keep the document key while an exact file lock remains', async () => {
      jwtService.verifyAsync.mockResolvedValue({ status: 4, actions: [] })
      filesLockManager.isPathLocked.mockResolvedValue(true)

      const result = await service.callBack(mockUser, mockSpaceEnv, mockToken)

      expect(result).toEqual({ error: 0 })
      expect(filesLockManager.isPathLocked).toHaveBeenCalledWith(mockSpaceEnv.dbFile)
      expect(cache.del).not.toHaveBeenCalled()
    })

    it('should handle status 6 (force save)', async () => {
      await expectSuccessfulSaveCallback(mockDocumentUrl, { status: 6 })
    })

    it('should handle status 7 (error force saving)', async () => {
      await expectSuccessfulSaveCallback(mockDocumentUrl, { status: 7 })
    })

    it('should handle user connect action (type 1)', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        status: 1,
        actions: [{ type: 1, userid: '1' }],
        users: ['1']
      })
      filesLockManager.create.mockResolvedValue([true, {} as any])

      const result = await service.callBack(mockUser, mockSpaceEnv, mockToken)

      expect(result).toEqual({ error: 0 })
      expect(filesLockManager.create).toHaveBeenCalledWith(
        mockUser,
        mockSpaceEnv.dbFile,
        ONLY_OFFICE_APP_LOCK,
        DEPTH.RESOURCE,
        {
          lockRoot: null,
          lockToken: null,
          lockScope: LOCK_SCOPE.SHARED
        },
        expect.any(Number)
      )
    })

    it('should handle user disconnect action (type 0)', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        status: 1,
        actions: [{ type: 0, userid: '1' }],
        users: undefined
      })
      filesLockManager.getLocksByPath.mockResolvedValue([mockOfficeLock])

      const result = await service.callBack(mockUser, mockSpaceEnv, mockToken)

      expect(result).toEqual({ error: 0 })
      expect(filesLockManager.removeLock).toHaveBeenCalledWith(mockSpaceEnv.dbFile, expect.objectContaining({ key: 'lock-key' }))
    })

    it('should keep a restore lock owned by the disconnecting user', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        status: 1,
        actions: [{ type: 0, userid: '1' }]
      })
      filesLockManager.getLocksByPath.mockResolvedValue([{ ...mockOfficeLock, key: 'restore-lock-key', app: SERVER_NAME }])

      const result = await service.callBack(mockUser, mockSpaceEnv, mockToken)

      expect(result).toEqual({ error: 0 })
      expect(filesLockManager.removeLock).not.toHaveBeenCalled()
    })

    it('should return error when callback fails', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        status: 2,
        actions: [],
        notmodified: false,
        url: mockDocumentUrl
      })
      httpService.axiosRef.mockRejectedValue(new Error('Network error'))

      const result = await service.callBack(mockUser, mockSpaceEnv, mockToken)

      expect(result).toHaveProperty('error')
      expect(result.error).not.toBe(0)
    })

    it('should reject an oversized editor document and remove the temporary file', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        status: 2,
        actions: [],
        notmodified: false,
        url: mockDocumentUrl
      })
      mockSuccessfulDownload()
      vi.mocked(filesUtils.writeUploadFromStream).mockRejectedValueOnce(maxFileSizeExceededError())

      const result = await service.callBack(mockUser, mockSpaceEnv, mockToken)

      expect(result).toEqual({ error: 'unable to download document : File size limit exceeded' })
      expect(filesUtils.removeFiles).toHaveBeenCalledWith(expect.stringContaining('sync-in-xoffice-'))
      expect(saveEditorFile).not.toHaveBeenCalled()
    })

    it('should reject an editor document above the remaining quota before writing', async () => {
      const quotaSpace = { ...mockSpaceEnv, storageQuota: 12, storageUsage: 1 } as unknown as SpaceEnv
      jwtService.verifyAsync.mockResolvedValue({
        status: 2,
        actions: [],
        notmodified: false,
        url: mockDocumentUrl
      })
      mockSuccessfulDownload()

      const result = await service.callBack(mockUser, quotaSpace, mockToken)

      expect(result).toEqual({ error: 'unable to download document : Storage quota exceeded' })
      expect(filesUtils.writeUploadFromStream).not.toHaveBeenCalled()
      expect(filesUtils.removeFiles).toHaveBeenCalledWith(expect.stringContaining('sync-in-xoffice-'))
      expect(saveEditorFile).not.toHaveBeenCalled()
    })

    it('should reject document downloads from unexpected hosts when the editor public URL is configured', async () => {
      configuration.applications.files.editors.onlyoffice.publicUrl = 'http://localhost:3000/onlyoffice'
      jwtService.verifyAsync.mockResolvedValue({
        status: 2,
        actions: [],
        users: [],
        notmodified: false,
        url: 'http://internal-service.local/document.docx?md5=abc123&expires=1739400549&shardkey=-33120641&filename=document.docx'
      })

      const result = await service.callBack(mockUser, mockSpaceEnv, mockToken)

      expect(result).toEqual({ error: 'document download url is not allowed' })
      expect(httpService.axiosRef).not.toHaveBeenCalled()
    })

    it('should throw error when file lock creation fails', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        status: 1,
        actions: [{ type: 1, userid: '1' }],
        users: ['1']
      })
      filesLockManager.create.mockResolvedValue([false, null as never])

      const result = await service.callBack(mockUser, mockSpaceEnv, mockToken)

      expect(result).toHaveProperty('error')
      expect(result.error).not.toBe(0)
    })
  })
})
