import multipart from '@fastify/multipart'
import { createMock } from '@golevelup/ts-vitest'
import type { ExecutionContext } from '@nestjs/common'
import { HttpStatus, StandardSchemaValidationPipe } from '@nestjs/common'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test, type TestingModule } from '@nestjs/testing'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { Agent, type ClientRequest, type OutgoingHttpHeaders, request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { AuthBasicGuard } from '../../../authentication/guards/auth-basic.guard.js'
import { configuration } from '../../../configuration/config.environment.js'
import { FILE_ERROR } from '../core/constants/errors.js'
import { API_FILES_OPERATION_UPLOAD, API_FILES_OPERATION_UPLOAD_SESSION } from '../core/constants/routes.js'
import { FilesManager } from '../core/services/files-manager.service.js'
import { FilesLockManager } from '../locks/services/files-lock-manager.service.js'
import { SpaceGuard } from '../../spaces/guards/space.guard.js'
import { SpaceEnv } from '../../spaces/models/space-env.model.js'
import { USER_PERMISSION } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import { WebDAVMethods } from '../../webdav/services/webdav-methods.service.js'
import { bootstrapWebDAV } from '../../webdav/utils/bootstrap.js'
import { WebDAVController } from '../../webdav/webdav.controller.js'
import { FilesOperationsController } from './files-operations.controller.js'
import { FilesOperations } from './services/files-operations.service.js'
import { FilesUploadSessionManager } from './services/files-upload-session-manager.service.js'
import { FilesTasksManager } from '../tasks/services/files-tasks-manager.service.js'
import { FilesVersions } from '../versions/services/files-versions.service.js'

const DESTINATION = 'files/personal/upload-session-e2e.bin'
const MAX_UPLOAD_SIZE = 256 * 1024
const USER = new UserModel({ id: '1', login: 'upload-session-e2e', permissions: USER_PERMISSION.WEBDAV })

describe('File uploads (e2e)', () => {
  const originalMaxUploadSize = configuration.applications.files.transfers.maxUploadSize
  const filesLockManager = {
    create: vi.fn().mockResolvedValue([true, { key: 'upload-lock' }]),
    removeLock: vi.fn().mockResolvedValue(true)
  }
  let app: NestFastifyApplication
  let space: SpaceEnv
  let storageRoot: string

  beforeAll(async () => {
    configuration.applications.files.transfers.maxUploadSize = MAX_UPLOAD_SIZE
    storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-in-upload-session-e2e-'))
    space = makeSpace(storageRoot)
    const requestContext = {
      canActivate(context: ExecutionContext): true {
        const request = context.switchToHttp().getRequest()
        request.user = USER
        request.space = space
        return true
      }
    }
    const testingModuleBuilder = Test.createTestingModule({
      controllers: [FilesOperationsController, WebDAVController],
      providers: [
        FilesOperations,
        FilesUploadSessionManager,
        WebDAVMethods,
        { provide: FilesVersions, useValue: { prepareWrite: vi.fn(), recordWrite: vi.fn() } },
        { provide: FilesLockManager, useValue: filesLockManager },
        FilesManager,
        { provide: FilesTasksManager, useValue: {} }
      ]
    }).useMocker(() => createMock())
    testingModuleBuilder.overrideGuard(SpaceGuard).useValue(requestContext)
    testingModuleBuilder.overrideGuard(AuthBasicGuard).useValue(requestContext)
    const module: TestingModule = await testingModuleBuilder.compile()
    module.useLogger(['fatal'])

    const adapter = new FastifyAdapter()
    app = module.createNestApplication<NestFastifyApplication>(adapter)
    bootstrapWebDAV(app, adapter.getInstance())
    adapter.getInstance().addContentTypeParser('*', (_request, _payload, done) => done(null))
    await app.register(multipart, { limits: { fileSize: configuration.applications.files.transfers.maxUploadSize } })
    app.useGlobalPipes(new StandardSchemaValidationPipe())
    await app.listen(0, '127.0.0.1')
  })

  afterAll(async () => {
    try {
      await app.close()
    } finally {
      configuration.applications.files.transfers.maxUploadSize = originalMaxUploadSize
      await fs.rm(storageRoot, { force: true, recursive: true })
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    space = makeSpace(storageRoot)
    filesLockManager.create.mockResolvedValue([true, { key: 'upload-lock' }])
    filesLockManager.removeLock.mockResolvedValue(true)
  })

  afterEach(() => vi.restoreAllMocks())

  it('creates with the first chunk and publishes with the last chunk', async () => {
    const uploadId = crypto.randomUUID()
    const sessionUrl = `${API_FILES_OPERATION_UPLOAD_SESSION}/${uploadId}/${DESTINATION}`

    const firstChunk = await app.inject({
      method: 'POST',
      url: sessionUrl,
      headers: {
        'content-length': '3',
        'content-type': 'application/octet-stream',
        'upload-length': '6',
        'upload-offset': '0'
      },
      payload: Buffer.from('abc')
    })
    expect(firstChunk.statusCode).toBe(HttpStatus.CREATED)
    expect(firstChunk.headers['upload-length']).toBe('6')
    expect(firstChunk.headers['upload-offset']).toBe('3')
    expect(firstChunk.headers['upload-state']).toBe('uploading')

    const uploading = await app.inject({ method: 'HEAD', url: sessionUrl })
    expect(uploading.statusCode).toBe(HttpStatus.NO_CONTENT)
    expect(uploading.headers['upload-offset']).toBe('3')
    expect(uploading.headers['upload-state']).toBe('uploading')

    const lastChunk = await app.inject({
      method: 'PATCH',
      url: sessionUrl,
      headers: {
        'content-length': '3',
        'content-type': 'application/octet-stream',
        'upload-length': '6',
        'upload-offset': '3'
      },
      payload: Buffer.from('def')
    })
    expect(lastChunk.statusCode).toBe(HttpStatus.NO_CONTENT)
    expect(lastChunk.headers['upload-offset']).toBe('6')
    expect(lastChunk.headers['upload-state']).toBe('complete')

    const completed = await app.inject({ method: 'HEAD', url: sessionUrl })
    expect(completed.statusCode).toBe(HttpStatus.NOT_FOUND)
    await expect(fs.readFile(space.realPath, 'utf8')).resolves.toBe('abcdef')
    expect(filesLockManager.create).toHaveBeenCalledOnce()
    expect(filesLockManager.removeLock).toHaveBeenCalledOnce()
  })

  it('reuses the HTTP connection after rejecting an upload session over quota', async () => {
    space = makeSpace(storageRoot, 'session-over-quota.bin', 2)
    const url = new URL(`${API_FILES_OPERATION_UPLOAD_SESSION}/${crypto.randomUUID()}/${space.url}`, await app.getUrl())
    const { rejected, next } = await uploadAndProbeConnection(
      url,
      'POST',
      { 'content-type': 'application/octet-stream', 'upload-length': '3', 'upload-offset': '0' },
      ['a', 'b']
    )

    expect(rejected.status).toBe(HttpStatus.INSUFFICIENT_STORAGE)
    expect(JSON.parse(rejected.body)).toMatchObject({ message: FILE_ERROR.STORAGE_QUOTA_EXCEEDED })
    expect(next.status).toBe(HttpStatus.NOT_FOUND)
    expect(next.socket).toBe(rejected.socket)
  })

  it('reuses the HTTP connection after rejecting a ranged WebDAV PUT over quota', async () => {
    space = makeSpace(storageRoot, 'webdav-over-quota.bin', 2)
    const { rejected, next } = await uploadAndProbeConnection(
      new URL(`/webdav/personal/${path.basename(space.realPath)}`, await app.getUrl()),
      'PUT',
      { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-1/3' },
      ['a', 'b']
    )

    expect(rejected.status).toBe(HttpStatus.INSUFFICIENT_STORAGE)
    expect(rejected.body).toBe(FILE_ERROR.STORAGE_QUOTA_EXCEEDED)
    expect(next.status).toBe(HttpStatus.NOT_FOUND)
    expect(next.socket).toBe(rejected.socket)
  })

  it.each([
    { quota: 16, fileBytes: 64, status: HttpStatus.INSUFFICIENT_STORAGE, message: FILE_ERROR.STORAGE_QUOTA_EXCEEDED },
    { quota: 0, fileBytes: MAX_UPLOAD_SIZE + 1, status: HttpStatus.PAYLOAD_TOO_LARGE, message: FILE_ERROR.MAX_FILE_SIZE_EXCEEDED }
  ])('reuses the HTTP connection after rejecting a multipart upload with $status', async ({ quota, fileBytes, status, message }) => {
    const fileName = `multipart-${status}.bin`
    space = makeSpace(storageRoot, fileName, quota)
    const boundary = 'upload-e2e-boundary'
    const file = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\n\r\n${'x'.repeat(fileBytes)}`
    const isSizeLimit = status === HttpStatus.PAYLOAD_TOO_LARGE
    const nextPartDisposition = isSizeLimit ? 'name="file"; filename="discarded.bin"' : 'name="field"'
    const nextPart = `\r\n--${boundary}\r\nContent-Disposition: form-data; ${nextPartDisposition}\r\n\r\n`
    // The 413 requires the first part to end. The unread second file then fills Busboy's buffers.
    const initialBody = isSizeLimit ? file + nextPart : file
    const remainingBody = `${isSizeLimit ? 'x'.repeat(MAX_UPLOAD_SIZE) : `${nextPart}discarded`}\r\n--${boundary}--\r\n`
    const origin = await app.getUrl()
    const { rejected, next } = await uploadAndProbeConnection(
      new URL(`${API_FILES_OPERATION_UPLOAD}/${space.url}`, origin),
      'POST',
      { 'content-type': `multipart/form-data; boundary=${boundary}` },
      [initialBody, remainingBody],
      new URL(`${API_FILES_OPERATION_UPLOAD_SESSION}/${crypto.randomUUID()}/${space.url}`, origin)
    )

    expect(rejected.status).toBe(status)
    expect(JSON.parse(rejected.body)).toMatchObject({ message })
    expect(next.status).toBe(HttpStatus.NOT_FOUND)
    expect(next.socket).toBe(rejected.socket)
    await expect(fs.stat(space.realPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  function makeSpace(root: string, fileName = path.basename(DESTINATION), storageQuota = 0): SpaceEnv {
    return {
      dbFile: { path: fileName },
      envPermissions: 'a:m',
      id: 1,
      alias: 'external',
      inFilesRepository: true,
      inPersonalSpace: false,
      inSharesList: false,
      inSharesRepository: false,
      inTrashRepository: false,
      realBasePath: root,
      realPath: path.join(root, fileName),
      root: { externalPath: root },
      url: `files/personal/${fileName}`,
      storageQuota,
      storageUsage: 0,
      willExceedQuota: SpaceEnv.prototype.willExceedQuota
    } as unknown as SpaceEnv
  }
})

async function uploadAndProbeConnection(
  uploadUrl: URL,
  method: 'POST' | 'PUT',
  headers: OutgoingHttpHeaders,
  [initialBody, remainingBody]: [string, string],
  probeUrl = uploadUrl
) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  try {
    const upload = request(uploadUrl, {
      method,
      headers: { ...headers, 'content-length': Buffer.byteLength(initialBody) + Buffer.byteLength(remainingBody) },
      agent,
      signal: AbortSignal.timeout(3000)
    })
    // Send the end of the body only after the server starts responding.
    const rejection = readReply(upload, remainingBody)
    upload.write(initialBody)
    const rejected = await rejection

    const probe = request(probeUrl, { method: 'HEAD', agent, signal: AbortSignal.timeout(3000) })
    const reply = readReply(probe)
    probe.end()
    return { rejected, next: await reply }
  } finally {
    agent.destroy()
  }
}

function readReply(client: ClientRequest, remainingBody?: string) {
  return new Promise<{ status: number | undefined; body: string; socket: ClientRequest['socket'] }>((resolve, reject) => {
    client.once('error', reject)
    client.once('response', (response) => {
      const { socket, statusCode } = response
      if (remainingBody !== undefined) client.end(remainingBody)
      text(response).then((body) => resolve({ status: statusCode, body, socket }), reject)
    })
  })
}
