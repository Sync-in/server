import { createMock } from '@golevelup/ts-vitest'
import { HttpStatus, StandardSchemaValidationPipe } from '@nestjs/common'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { configuration } from '../../../configuration/config.environment.js'
import { Cache } from '../../../infrastructure/cache/cache.service.js'
import type { SharePermissionTransaction } from '../../shares/interfaces/share-permissions.interface.js'
import type { SharesManager } from '../../shares/services/shares-manager.service.js'
import type { SharesQueries } from '../../shares/services/shares-queries.service.js'
import { SPACE_ALIAS, SPACE_OPERATION, SPACE_PERSONAL, SPACE_REPOSITORY, SPACE_ROLE } from '../../spaces/constants/spaces.js'
import type { FastifySpaceRequest } from '../../spaces/interfaces/space-request.interface.js'
import { SpaceEnv } from '../../spaces/models/space-env.model.js'
import { SpacesManager } from '../../spaces/services/spaces-manager.service.js'
import { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import { USER_PERMISSION, USER_PERMS_SEP, USER_ROLE } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import { XML_CONTENT_TYPE } from '../../webdav/constants/webdav.js'
import { API_FILES_OPERATION, API_FILES_OPERATION_UPLOAD_SESSION } from '../core/constants/routes.js'
import { FilesEventManager } from '../core/services/files-event-manager.service.js'
import { FilesManager } from '../core/services/files-manager.service.js'
import { FilesScheduler } from '../scheduler/files-scheduler.service.js'
import { FilesLockManager } from '../locks/services/files-lock-manager.service.js'
import { FilesOperationsController } from '../operations/files-operations.controller.js'
import { FilesOperations } from '../operations/services/files-operations.service.js'
import { FilesUploadSessionManager } from '../operations/services/files-upload-session-manager.service.js'
import type { FilesRecents } from '../recents/services/files-recents.service.js'
import { FilesTasksManager } from '../tasks/services/files-tasks-manager.service.js'
import {
  API_FILES_VERSIONS,
  API_FILES_VERSIONS_DELETE,
  API_FILES_VERSIONS_DELETE_ALL,
  API_FILES_VERSIONS_DOWNLOAD,
  API_FILES_VERSIONS_RESTORE,
  API_FILES_VERSIONS_RESTORE_COPY
} from './constants/routes.js'
import {
  FILE_VERSION_CACHE_PREFIX,
  FILE_VERSION_COPY_DESTINATION_EXISTS,
  FILE_VERSION_HISTORY_CHANGED,
  FILE_VERSION_MOVE_DIRECTORY,
  FILES_VERSIONS_DIRECTORY,
  FILES_VERSIONS_NATIVE_DIRECTORY
} from './constants/versions.js'
import { FilesVersionsController } from './files-versions.controller.js'
import type { FileVersionsPage } from './interfaces/file-version-access.interface.js'
import type { FileVersionMarker, FileVersionNode } from './interfaces/file-version.interface.js'
import { FilesVersionMaintenance } from './services/files-version-maintenance.service.js'
import { FilesVersionRestore } from './services/files-version-restore.service.js'
import { FilesVersionStore } from './services/files-version-store.service.js'
import { FilesVersions } from './services/files-versions.service.js'

describe('File versioning (e2e)', () => {
  const originalMaxUploadSize = configuration.applications.files.transfers.maxUploadSize
  const { usersPath } = configuration.applications.files
  const { enabled, minFreeSpace } = configuration.applications.files.versions
  const user = new UserModel({
    id: '1',
    login: 'restorer',
    email: 'restorer@example.test',
    firstName: 'Test',
    lastName: 'Restorer',
    role: USER_ROLE.USER,
    permissions: [USER_PERMISSION.SHARES, USER_PERMISSION.PERSONAL_SPACE].join(USER_PERMS_SEP)
  })
  const destinations = new Map<string, SpaceEnv>()
  const spacePermissions = vi.fn<SpacesQueries['permissions']>()
  const cache = { set: vi.fn().mockResolvedValue(true), keys: vi.fn(), get: vi.fn(), compareAndSwap: vi.fn().mockResolvedValue(true) }
  const locks = {
    create: vi.fn().mockResolvedValue([true, { key: 'file-lock' }]),
    removeLock: vi.fn().mockResolvedValue(true),
    checkConflicts: vi.fn().mockResolvedValue(undefined),
    prepareCleanup: vi.fn().mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) })
  }

  let app: NestFastifyApplication
  let storageRoot: string
  let requestUser = user

  beforeAll(async () => {
    configuration.applications.files.transfers.maxUploadSize = 100
    storageRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sync-in-file-versions-e2e-')))
    configuration.applications.files.usersPath = path.join(storageRoot, 'users')
    configuration.applications.files.versions.enabled = true
    configuration.applications.files.versions.minFreeSpace = 0

    const module = await Test.createTestingModule({
      controllers: [FilesOperationsController, FilesVersionsController],
      providers: [
        FilesUploadSessionManager,
        FilesOperations,
        {
          provide: FilesManager,
          inject: [SpacesManager, FilesLockManager, FilesVersions, SpacesQueries],
          useFactory: (spacesManager: SpacesManager, locks: FilesLockManager, versions: FilesVersions, spacesQueries: SpacesQueries) =>
            new FilesManager(
              {} as ConstructorParameters<typeof FilesManager>[0],
              {
                moveFiles: vi.fn().mockResolvedValue(undefined),
                deleteFiles: vi.fn().mockResolvedValue(undefined),
                selectFileLocations: vi.fn().mockResolvedValue([])
              } as unknown as ConstructorParameters<typeof FilesManager>[1],
              spacesManager,
              {} as ConstructorParameters<typeof FilesManager>[3],
              locks,
              {} as ConstructorParameters<typeof FilesManager>[5],
              versions,
              createMock<SharesQueries>({
                permissionAliasesForFile: vi.fn().mockResolvedValue({ shareAliases: [], spaceAliases: [] }),
                clearCachePermissionEntries: vi.fn().mockResolvedValue(undefined)
              }),
              spacesQueries,
              createMock<SharesManager>({
                inPermissionTransaction: <T>(work: (transaction: SharePermissionTransaction) => Promise<T>) =>
                  work({ tx: createMock(), shareCache: { aliases: new Set(), identities: false }, afterCommit: [] }),
                removeSharesFromFile: vi.fn().mockResolvedValue([])
              })
            )
        },
        { provide: FilesTasksManager, useValue: {} },
        FilesVersionStore,
        FilesVersions,
        FilesVersionRestore,
        { provide: Cache, useValue: cache },
        { provide: SpacesQueries, useValue: { permissions: spacePermissions } },
        { provide: FilesLockManager, useValue: locks },
        {
          provide: SpacesManager,
          inject: [SpacesQueries],
          useFactory: (spacesQueries: SpacesQueries) => {
            const spacesManager = new SpacesManager(spacesQueries, createMock(), createMock(), createMock(), createMock())
            spacesManager.spaceEnv = async (_user, segments) => destinations.get(segments.join('/')) ?? null
            return spacesManager
          }
        }
      ]
    }).compile()
    module.useLogger(['fatal'])

    const adapter = new FastifyAdapter()
    app = module.createNestApplication<NestFastifyApplication>(adapter)
    adapter.getInstance().addContentTypeParser('*', (_request, _payload, done) => done(null))
    adapter.getInstance().addHook('onRequest', (request, _reply, done) => {
      ;(request as FastifySpaceRequest).user = requestUser
      done()
    })
    app.useGlobalPipes(new StandardSchemaValidationPipe())
    await app.init()
    await adapter.getInstance().ready()
  })

  afterAll(async () => {
    try {
      await app?.close()
    } finally {
      configuration.applications.files.transfers.maxUploadSize = originalMaxUploadSize
      configuration.applications.files.usersPath = usersPath
      configuration.applications.files.versions.enabled = enabled
      configuration.applications.files.versions.minFreeSpace = minFreeSpace
      if (storageRoot) await fs.rm(storageRoot, { force: true, recursive: true })
    }
  })

  beforeEach(() => {
    destinations.clear()
    requestUser = user
    spacePermissions.mockReset()
    cache.set.mockClear()
    cache.compareAndSwap.mockClear()
    locks.create.mockClear()
    locks.removeLock.mockClear()
  })

  async function upload(destination: SpaceEnv, method: 'POST' | 'PUT', payload: string | Buffer, length = Buffer.byteLength(payload)) {
    const url = `${API_FILES_OPERATION_UPLOAD_SESSION}/${crypto.randomUUID()}/${destination.url}`
    const response = await app.inject({
      method,
      url,
      headers: {
        'content-length': String(Buffer.byteLength(payload)),
        'content-type': 'application/octet-stream',
        'upload-length': String(length),
        'upload-offset': '0'
      },
      payload
    })
    expect(response.statusCode, response.body).toBe(HttpStatus.CREATED)
    return { url, state: response.headers['upload-state'] }
  }

  it('keeps one file history when replacing a file through an external share and its child', async () => {
    const externalPath = path.join(storageRoot, 'versioned')
    const fileName = 'versioned.bin'
    const relativePath = path.join('documents', fileName)
    const filePath = path.join(externalPath, relativePath)
    const rootShare = new SpaceEnv({
      id: '21',
      alias: 'external',
      permissions: 'a:m',
      root: { id: '21', alias: 'external', name: 'External share', permissions: 'a:m', externalPath }
    })
    const childShare = new SpaceEnv({
      id: '22',
      alias: 'child',
      permissions: 'm',
      root: {
        id: '23',
        alias: 'child',
        name: 'Child share',
        permissions: 'm',
        externalPath,
        externalParentShareId: rootShare.id,
        file: { id: '23', path: 'documents', inTrash: false }
      }
    })
    rootShare.setup(user, SPACE_REPOSITORY.SHARES, 'documents', [fileName], ['shares', rootShare.alias, 'documents', fileName])
    childShare.setup(user, SPACE_REPOSITORY.SHARES, fileName, [], ['shares', childShare.alias, fileName])
    destinations.set(rootShare.url, rootShare)
    destinations.set(childShare.url, childShare)

    const versionsPath = path.join(externalPath, FILES_VERSIONS_DIRECTORY)
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, 'before overwrite')

    const previousMinFreeSpace = configuration.applications.files.versions.minFreeSpace
    configuration.applications.files.versions.minFreeSpace = 1
    try {
      for (const [destination, payload] of [
        [rootShare, Buffer.from('through root share')],
        [childShare, Buffer.from('through child share')]
      ] as const) {
        expect((await upload(destination, 'PUT', payload)).state).toBe('complete')
        await expect(fs.readFile(filePath)).resolves.toEqual(payload)
      }
    } finally {
      configuration.applications.files.versions.minFreeSpace = previousMinFreeSpace
    }

    expect((await fs.readdir(versionsPath)).sort()).toEqual(['active', 'pending'])
    const historyPath = path.join(versionsPath, 'active', relativePath)
    const { lineageId } = JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8'))
    const revisionsPath = path.join(historyPath, 'revisions')
    const revisions = await fs.readdir(revisionsPath)
    expect(revisions).toHaveLength(2)
    const archived = await Promise.all(
      revisions.map(async (id) => {
        const revisionPath = path.join(revisionsPath, id)
        const metadata = JSON.parse(await fs.readFile(path.join(revisionPath, 'revision.json'), 'utf8'))
        expect(metadata.lineageId).toBe(lineageId)
        return fs.readFile(path.join(revisionPath, 'content'), 'utf8')
      })
    )
    expect(archived.sort()).toEqual(['before overwrite', 'through root share'])
  })

  describe('Personal upload sessions', () => {
    let destination: SpaceEnv
    let storeRoot: string

    beforeEach(async () => {
      const fileName = `document-${crypto.randomUUID()}.txt`
      destination = new SpaceEnv(SPACE_PERSONAL, null, false)
      destination.setup(user, SPACE_REPOSITORY.FILES, null, [fileName], ['files', SPACE_ALIAS.PERSONAL, fileName])
      destinations.set(destination.url, destination)
      storeRoot = path.join(UserModel.getHomePath(user.login), FILES_VERSIONS_NATIVE_DIRECTORY)
      await fs.mkdir(path.dirname(destination.realPath), { recursive: true })
    })

    async function listRevisions() {
      const response = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${destination.url}` })
      expect(response.statusCode, response.body).toBe(HttpStatus.OK)
      return response.json<FileVersionsPage>().versions
    }

    it('lets the personal source owner delete through a share and denies other users, including administrators', async () => {
      await upload(destination, 'POST', 'original')
      await upload(destination, 'PUT', 'current')
      const [revision] = await listRevisions()
      const segments = ['shares', 'personal-file-share']
      const share = new SpaceEnv({
        id: '32',
        alias: segments[1],
        permissions: SPACE_OPERATION.MODIFY,
        root: {
          id: '5',
          alias: segments[1],
          name: 'Personal file share',
          permissions: SPACE_OPERATION.MODIFY,
          owner: { id: user.id, login: user.login },
          file: { id: '5', path: destination.dbFile.path, inTrash: false }
        }
      })
      share.setup(user, SPACE_REPOSITORY.SHARES, null, [], segments)
      destinations.set(share.url, share)
      const url = `${API_FILES_VERSIONS_DELETE}/${revision.revisionId}/${share.url}`
      requestUser = new UserModel({ id: '2', role: USER_ROLE.ADMINISTRATOR, permissions: USER_PERMISSION.SHARES })
      expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(HttpStatus.FORBIDDEN)

      requestUser = user
      expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(HttpStatus.NO_CONTENT)
      expect(await listRevisions()).toEqual([])
      await expect(fs.readFile(destination.realPath, 'utf8')).resolves.toBe('current')
    })

    it('keeps the live file on cancellation and completes an overwrite when capture is denied', async () => {
      expect((await upload(destination, 'POST', 'original')).state).toBe('complete')
      expect(await listRevisions()).toEqual([])

      const partial = await upload(destination, 'PUT', 'part', 12)
      expect(partial.state).toBe('uploading')
      const cancelled = await app.inject({ method: 'DELETE', url: partial.url })
      expect(cancelled.statusCode, cancelled.body).toBe(HttpStatus.NO_CONTENT)
      expect((await app.inject({ method: 'HEAD', url: partial.url })).statusCode).toBe(HttpStatus.NOT_FOUND)
      await expect(fs.readFile(destination.realPath, 'utf8')).resolves.toBe('original')
      expect(await listRevisions()).toEqual([])

      const openFile = fs.open
      const open = vi.spyOn(fs, 'open').mockImplementation((source, flags, mode) => {
        if (source === destination.realPath) return Promise.reject(Object.assign(new Error('Capture denied'), { code: 'EACCES' }))
        return openFile(source, flags, mode)
      })
      try {
        expect((await upload(destination, 'PUT', 'replacement')).state).toBe('complete')
        expect(open).toHaveBeenCalledWith(destination.realPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      } finally {
        open.mockRestore()
      }
      await expect(fs.readFile(destination.realPath, 'utf8')).resolves.toBe('replacement')
      expect(await listRevisions()).toEqual([])
      await expect(fs.readdir(path.join(storeRoot, 'pending'))).resolves.toEqual([])
    })

    it('starts a new history when an upload recreates a previously versioned path', async () => {
      await upload(destination, 'POST', 'first contents')
      await upload(destination, 'PUT', 'second contents')
      const revisions = await listRevisions()
      expect(revisions).toHaveLength(1)
      expect(revisions[0]).toMatchObject({ author: { login: user.login }, size: Buffer.byteLength('first contents') })
      const url = `${API_FILES_VERSIONS_DOWNLOAD}/${revisions[0].revisionId}/${destination.url}`
      const archived = await app.inject({ method: 'GET', url })
      expect(archived.statusCode, archived.body).toBe(HttpStatus.OK)
      expect(archived.body).toBe('first contents')

      await fs.unlink(destination.realPath)
      await upload(destination, 'POST', 'new file')
      expect(await listRevisions()).toEqual([])
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(HttpStatus.NOT_FOUND)
      await expect(fs.readFile(destination.realPath, 'utf8')).resolves.toBe('new file')
    })
  })

  describe('Recovering file moves', () => {
    function personalFile(name: string, repository: SPACE_REPOSITORY = SPACE_REPOSITORY.FILES): SpaceEnv {
      const space = new SpaceEnv(SPACE_PERSONAL, null, false)
      space.setup(user, repository, null, [name], [repository, SPACE_ALIAS.PERSONAL, name])
      destinations.set(space.url, space)
      return space
    }

    async function move(source: SpaceEnv, destination: SpaceEnv, overwrite = false) {
      const response = await app.inject({
        method: 'MOVE',
        url: `${API_FILES_OPERATION}/${source.url}`,
        payload: { dstDirectory: path.posix.dirname(destination.url), dstName: path.basename(destination.realPath), overwrite }
      })
      expect(response.statusCode, response.body).toBe(HttpStatus.OK)
    }

    async function trash(source: SpaceEnv) {
      const response = await app.inject({ method: 'DELETE', url: `${API_FILES_OPERATION}/${source.url}` })
      expect(response.statusCode, response.body).toBeLessThan(300)
    }

    async function expectRevision(space: SpaceEnv, content: string) {
      const history = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${space.url}` })
      expect(history.statusCode, history.body).toBe(HttpStatus.OK)
      const { versions } = history.json<FileVersionsPage>()
      expect(versions).toHaveLength(1)
      const download = await app.inject({
        method: 'GET',
        url: `${API_FILES_VERSIONS_DOWNLOAD}/${versions[0].revisionId}/${space.url}`
      })
      expect(download.statusCode, download.body).toBe(HttpStatus.OK)
      expect(download.body).toBe(content)
    }

    it('replaces a file with the incoming history and preserves the overwritten history in trash', async () => {
      const externalPath = await fs.mkdtemp(path.join(storageRoot, 'move-source-'))
      const source = new SpaceEnv({
        id: '24',
        alias: 'move-source',
        permissions: 'a:d:m',
        root: { id: '24', alias: 'move-source', name: 'Move source', permissions: 'a:d:m', externalPath }
      })
      source.setup(user, SPACE_REPOSITORY.SHARES, 'incoming.txt', [], ['shares', source.alias, 'incoming.txt'])
      destinations.set(source.url, source)

      const name = `${crypto.randomUUID()}.txt`
      const destination = personalFile(name)
      await fs.mkdir(path.dirname(destination.realPath), { recursive: true })
      await upload(source, 'POST', 'incoming archived')
      await upload(source, 'PUT', 'incoming current')
      await upload(destination, 'POST', 'overwritten archived')
      await upload(destination, 'PUT', 'overwritten current')

      await move(source, destination, true)
      await expect(fs.stat(source.realPath)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readFile(destination.realPath, 'utf8')).resolves.toBe('incoming current')
      await expectRevision(destination, 'incoming archived')

      const restored = personalFile(`restored-${name}`)
      await move(personalFile(name, SPACE_REPOSITORY.TRASH), restored)
      await expect(fs.readFile(restored.realPath, 'utf8')).resolves.toBe('overwritten current')
      await expectRevision(restored, 'overwritten archived')
    })

    it.each(['recreate', 'move again'])('recovers published history before a user can %s', async (action) => {
      const id = crypto.randomUUID()
      const source = personalFile(`${id}.txt`)
      const destination = personalFile(`${id}-moved.txt`)
      await fs.mkdir(path.dirname(source.realPath), { recursive: true })
      await upload(source, 'POST', 'archived')
      await upload(source, 'PUT', 'current')

      // Simulate interruption after the live rename, leaving the journal on disk.
      const interrupted = vi.spyOn(app.get(FilesVersionStore), 'moveHistory').mockRejectedValueOnce(new Error('Interrupted history move'))
      try {
        await move(source, destination)
        expect(interrupted).toHaveBeenCalledOnce()
      } finally {
        interrupted.mockRestore()
      }
      await expect(fs.readFile(destination.realPath, 'utf8')).resolves.toBe('current')

      if (action === 'recreate') {
        await upload(source, 'POST', 'unrelated')
        await expectRevision(destination, 'archived')
        const history = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${source.url}` })
        expect(history.statusCode, history.body).toBe(HttpStatus.OK)
        expect(history.json<FileVersionsPage>().versions).toEqual([])
      } else {
        const finalDestination = personalFile(`${id}-final.txt`)
        await move(destination, finalDestination)
        await expectRevision(finalDestination, 'archived')
      }
    })

    it('preserves both histories when the dated trash history move is interrupted', async () => {
      const id = crypto.randomUUID()
      const name = `${id}.txt`
      const source = personalFile(name)
      await fs.mkdir(path.dirname(source.realPath), { recursive: true })
      await upload(source, 'POST', 'first archived')
      await upload(source, 'PUT', 'first current')
      await trash(source)
      await upload(source, 'POST', 'second archived')
      await upload(source, 'PUT', 'second current')

      const interrupted = vi.spyOn(app.get(FilesVersionStore), 'moveHistory').mockRejectedValueOnce(new Error('Interrupted dated trash history'))
      try {
        await trash(source)
        expect(interrupted).toHaveBeenCalledTimes(2)
      } finally {
        interrupted.mockRestore()
      }
      const trashPath = UserModel.getTrashPath(user.login)
      const datedNames = (await fs.readdir(trashPath)).filter((entry) => entry.startsWith(`${id}-`))
      expect(datedNames).toHaveLength(1)

      const firstRestored = personalFile(`${id}-first-restored.txt`)
      await move(personalFile(datedNames[0], SPACE_REPOSITORY.TRASH), firstRestored)
      await expect(fs.readFile(firstRestored.realPath, 'utf8')).resolves.toBe('first current')
      await expectRevision(firstRestored, 'first archived')

      const secondRestored = personalFile(`${id}-second-restored.txt`)
      await move(personalFile(name, SPACE_REPOSITORY.TRASH), secondRestored)
      await expect(fs.readFile(secondRestored.realPath, 'utf8')).resolves.toBe('second current')
      await expectRevision(secondRestored, 'second archived')
    })

    it('moves the live file and its history when journal publication is denied', async () => {
      const id = crypto.randomUUID()
      const source = personalFile(`${id}.txt`)
      const destination = personalFile(`${id}-moved.txt`)
      await fs.mkdir(path.dirname(source.realPath), { recursive: true })
      await upload(source, 'POST', 'archived')
      await upload(source, 'PUT', 'current')

      const journals = path.join(UserModel.getHomePath(user.login), FILES_VERSIONS_NATIVE_DIRECTORY, FILE_VERSION_MOVE_DIRECTORY)
      const rename = fs.rename
      const denied = vi.spyOn(fs, 'rename').mockImplementation((from, to) => {
        if (typeof to === 'string' && path.dirname(to) === journals) {
          return Promise.reject(Object.assign(new Error('Journal publication denied'), { code: 'EACCES' }))
        }
        return rename(from, to)
      })
      try {
        await move(source, destination)
        expect(denied).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(journals))
      } finally {
        denied.mockRestore()
      }
      await expect(fs.readFile(destination.realPath, 'utf8')).resolves.toBe('current')
      await expectRevision(destination, 'archived')
    })
  })

  describe('Version access', () => {
    const FILE_NAME = 'document.txt'
    const CURRENT_CONTENT = 'current contents'
    const AUTHOR = { fullName: 'Original Author', email: 'author@example.test', login: 'author' }
    const WRITTEN_AT = '2025-01-01T10:00:00.000Z'
    const OLDEST = {
      capturedAt: '2025-01-01T12:00:00.000Z',
      revisionId: '20250101T120000000Z-00000000-0000-4000-8000-000000000001',
      content: 'first contents',
      author: { fullName: 'Earlier Author', email: 'earlier-author@example.test', login: 'earlier-author' }
    }
    const LATEST = {
      capturedAt: '2025-01-02T12:00:00.000Z',
      revisionId: '20250102T120000000Z-00000000-0000-4000-8000-000000000002',
      content: 'second contents',
      author: AUTHOR
    }

    const readOnly = `shares/read-only/${FILE_NAME}`
    const editable = `shares/editable/${FILE_NAME}`
    const restoreOldest = `${API_FILES_VERSIONS_RESTORE}/${OLDEST.revisionId}`
    const copyOldest = `${API_FILES_VERSIONS_RESTORE_COPY}/${OLDEST.revisionId}`
    const deleteOldest = `${API_FILES_VERSIONS_DELETE}/${OLDEST.revisionId}`

    let filePath: string
    let historyPath: string

    beforeEach(async () => {
      const externalPath = await fs.mkdtemp(path.join(storageRoot, 'share-'))
      filePath = path.join(externalPath, FILE_NAME)
      const storeRoot = path.join(externalPath, FILES_VERSIONS_DIRECTORY)
      historyPath = path.join(storeRoot, 'active', FILE_NAME)
      await fs.mkdir(historyPath, { recursive: true })
      await fs.writeFile(filePath, CURRENT_CONTENT)
      const current = await fs.stat(filePath, { bigint: true })
      const node: FileVersionNode = {
        formatVersion: 1,
        lineageId: '00000000-0000-4000-8000-000000000003',
        fingerprint: { size: Number(current.size), mtime: current.mtimeNs.toString() },
        writtenAt: WRITTEN_AT,
        author: AUTHOR
      }
      await fs.writeFile(path.join(historyPath, 'node.json'), JSON.stringify(node))
      for (const { revisionId, capturedAt, content, author } of [OLDEST, LATEST]) {
        const directory = path.join(historyPath, 'revisions', revisionId)
        await fs.mkdir(directory, { recursive: true })
        await fs.writeFile(path.join(directory, 'content'), content)
        await fs.writeFile(
          path.join(directory, 'revision.json'),
          JSON.stringify({ ...node, revisionId, capturedAt, author, fingerprint: { ...node.fingerprint, size: Buffer.byteLength(content) } })
        )
      }

      for (const [id, alias, permissions] of [
        ['11', 'read-only', ''],
        ['12', 'editable', SPACE_OPERATION.MODIFY]
      ] as const) {
        const space = new SpaceEnv({ id, alias, permissions, root: { id, alias, name: alias, permissions, externalPath } })
        space.setup(user, SPACE_REPOSITORY.SHARES, FILE_NAME, [], ['shares', alias, FILE_NAME])
        destinations.set(space.url, space)
      }
    })

    it('lists a read-only history with an exclusive cursor and supports GET and HEAD downloads', async () => {
      const first = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${readOnly}?limit=1` })
      expect(first.statusCode, first.body).toBe(HttpStatus.OK)
      expect(first.json()).toEqual({
        versions: [
          {
            revisionId: LATEST.revisionId,
            capturedAt: LATEST.capturedAt,
            writtenAt: WRITTEN_AT,
            author: AUTHOR,
            size: Buffer.byteLength(LATEST.content)
          }
        ],
        canRestore: false,
        canRestoreCopy: false,
        canDelete: false
      })

      const second = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${readOnly}?limit=1&before=${LATEST.revisionId}` })
      expect(second.statusCode, second.body).toBe(HttpStatus.OK)
      expect(second.json<FileVersionsPage>().versions.map(({ revisionId }) => revisionId)).toEqual([OLDEST.revisionId])

      const url = `${API_FILES_VERSIONS_DOWNLOAD}/${OLDEST.revisionId}/${readOnly}`
      const head = await app.inject({ method: 'HEAD', url })
      expect(head.statusCode).toBe(HttpStatus.OK)
      expect(head.headers['content-length']).toBe(String(Buffer.byteLength(OLDEST.content)))
      expect(head.body).toBe('')

      const download = await app.inject({ method: 'GET', url })
      expect(download.statusCode, download.body).toBe(HttpStatus.OK)
      expect(download.headers['content-disposition']).toContain(`filename="${FILE_NAME}"`)
      expect(download.body).toBe(OLDEST.content)
    })

    it('denies restoring a copy in an accessible read-only directory', async () => {
      const source = destinations.get(readOnly)!
      const copyName = 'read-only-copy.txt'
      for (const name of [null, copyName]) {
        const segments = name === null ? ['shares', source.alias] : ['shares', source.alias, name]
        const space = new SpaceEnv(source)
        space.setup(user, SPACE_REPOSITORY.SHARES, name, [], segments)
        destinations.set(space.url, space)
      }

      const history = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${readOnly}` })
      expect(history.statusCode, history.body).toBe(HttpStatus.OK)
      expect(history.json<FileVersionsPage>()).toMatchObject({ canRestoreCopy: false })
      const denied = await app.inject({ method: 'POST', url: `${copyOldest}/${readOnly}`, payload: { name: copyName } })
      expect(denied.statusCode, denied.body).toBe(HttpStatus.FORBIDDEN)
      await expect(fs.stat(path.join(path.dirname(filePath), copyName))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('restores a copy with add-only access and keeps the source and an existing destination intact', async () => {
      const externalPath = path.dirname(filePath)
      const alias = 'add-only'
      const copyName = 'older report.txt'
      const copyPath = path.join(externalPath, copyName)
      const permissions = SPACE_OPERATION.ADD
      for (const name of [null, FILE_NAME, copyName]) {
        const segments = name === null ? ['shares', alias] : ['shares', alias, name]
        const space = new SpaceEnv({ id: '21', alias, permissions, root: { id: '21', alias, name: alias, permissions, externalPath } })
        space.setup(user, SPACE_REPOSITORY.SHARES, name, [], segments)
        destinations.set(space.url, space)
      }
      const source = `shares/${alias}/${FILE_NAME}`
      const url = `${copyOldest}/${source}`
      const before = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${source}` })
      expect(before.statusCode, before.body).toBe(HttpStatus.OK)
      expect(before.json<FileVersionsPage>()).toMatchObject({ canRestore: false, canRestoreCopy: true })
      expect((await app.inject({ method: 'POST', url: `${restoreOldest}/${source}` })).statusCode).toBe(HttpStatus.FORBIDDEN)
      expect((await app.inject({ method: 'POST', url, payload: { name: '../outside.txt' } })).statusCode).toBe(HttpStatus.BAD_REQUEST)

      const destination = destinations.get(`shares/${alias}/${copyName}`)!
      destination.storageUsage = 0
      destination.storageQuota = Buffer.byteLength(OLDEST.content) - 1
      const payload = { name: copyName }
      const overQuota = await app.inject({ method: 'POST', url, payload })
      expect(overQuota.statusCode, overQuota.body).toBe(HttpStatus.INSUFFICIENT_STORAGE)
      await expect(fs.stat(copyPath)).rejects.toMatchObject({ code: 'ENOENT' })
      destination.storageQuota = null

      const link = fs.link
      const concurrentCreation = vi.spyOn(fs, 'link').mockImplementationOnce(async (from, to) => {
        await fs.writeFile(to, 'created during restore', { flag: 'wx' })
        return link(from, to)
      })
      try {
        const conflict = await app.inject({ method: 'POST', url, payload })
        expect(conflict.statusCode, conflict.body).toBe(HttpStatus.CONFLICT)
        expect(conflict.json()).toMatchObject({ code: FILE_VERSION_COPY_DESTINATION_EXISTS })
        await expect(fs.readFile(copyPath, 'utf8')).resolves.toBe('created during restore')
      } finally {
        concurrentCreation.mockRestore()
      }
      await fs.unlink(copyPath)

      const copied = await app.inject({ method: 'POST', url, payload })
      expect(copied.statusCode, copied.body).toBe(HttpStatus.CREATED)
      expect(copied.json()).toEqual({ path: `shares/${alias}/${copyName}` })
      await expect(fs.readFile(copyPath, 'utf8')).resolves.toBe(OLDEST.content)
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(CURRENT_CONTENT)
      const copyFolder = path.join(path.dirname(historyPath), copyName)
      expect(JSON.parse(await fs.readFile(path.join(copyFolder, 'node.json'), 'utf8'))).toMatchObject({ author: { login: user.login } })
      await expect(fs.readdir(copyFolder)).resolves.toEqual(['node.json'])
      const sourceHistory = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${source}` })
      expect(sourceHistory.json<FileVersionsPage>().versions.map(({ revisionId }) => revisionId)).toEqual([LATEST.revisionId, OLDEST.revisionId])

      await fs.writeFile(copyPath, 'already exists')
      const collision = await app.inject({ method: 'POST', url, payload })
      expect(collision.statusCode, collision.body).toBe(HttpStatus.CONFLICT)
      expect(collision.json()).toMatchObject({ code: FILE_VERSION_COPY_DESTINATION_EXISTS })
      await expect(fs.readFile(copyPath, 'utf8')).resolves.toBe('already exists')
    })

    it('denies restoring a sibling through an external share of a single file', async () => {
      const alias = 'single-file'
      const permissions = SPACE_OPERATION.ADD
      const share = new SpaceEnv({
        id: '22',
        alias,
        permissions,
        root: {
          id: '22',
          alias,
          name: alias,
          permissions,
          externalPath: path.dirname(filePath),
          externalParentShareId: '11',
          file: { id: '22', path: FILE_NAME, inTrash: false }
        }
      })
      share.setup(user, SPACE_REPOSITORY.SHARES, null, [], ['shares', alias])
      destinations.set(share.url, share)
      const history = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${share.url}` })
      expect(history.statusCode, history.body).toBe(HttpStatus.OK)
      expect(history.json<FileVersionsPage>()).toMatchObject({ canRestoreCopy: false })
      const denied = await app.inject({ method: 'POST', url: `${copyOldest}/${share.url}`, payload: { name: 'outside.txt' } })
      expect(denied.statusCode, denied.body).toBe(HttpStatus.FORBIDDEN)
      await expect(fs.stat(path.join(path.dirname(filePath), 'outside.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('captures public link edits while denying access to revisions', async () => {
      const linkUser = new UserModel({ id: '2', role: USER_ROLE.LINK, permissions: USER_PERMISSION.SHARES })
      requestUser = linkUser
      try {
        expect((await upload(destinations.get(editable)!, 'PUT', 'edited through a public link')).state).toBe('complete')
        await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('edited through a public link')

        const download = `${API_FILES_VERSIONS_DOWNLOAD}/${OLDEST.revisionId}/${editable}`
        for (const [method, url] of [
          ['GET', `${API_FILES_VERSIONS}/${editable}`],
          ['GET', download],
          ['HEAD', download],
          ['POST', `${restoreOldest}/${editable}`],
          ['DELETE', `${deleteOldest}/${editable}`],
          ['DELETE', `${API_FILES_VERSIONS_DELETE_ALL}/${OLDEST.revisionId}/${editable}`]
        ] as const) {
          expect((await app.inject({ method, url })).statusCode).toBe(HttpStatus.FORBIDDEN)
        }
        const copy = await app.inject({ method: 'POST', url: `${copyOldest}/${editable}`, payload: { name: 'revision-copy.txt' } })
        expect(copy.statusCode, copy.body).toBe(HttpStatus.FORBIDDEN)
        await expect(app.get(FilesVersionStore).revisionContent(linkUser, destinations.get(editable)!, OLDEST.revisionId)).rejects.toMatchObject({
          status: HttpStatus.FORBIDDEN
        })
      } finally {
        requestUser = user
      }

      const first = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${editable}?limit=1` })
      expect(first.statusCode, first.body).toBe(HttpStatus.OK)
      const { revisionId } = first.json<FileVersionsPage>().versions[0]
      const archived = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS_DOWNLOAD}/${revisionId}/${editable}` })
      expect(archived.statusCode, archived.body).toBe(HttpStatus.OK)
      expect(archived.body).toBe(CURRENT_CONTENT)
    })

    it('lets only administrators purge the history of an external share, even via read-only access', async () => {
      const url = `${API_FILES_VERSIONS_DELETE_ALL}/${OLDEST.revisionId}/${readOnly}`
      expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(HttpStatus.FORBIDDEN)

      requestUser = new UserModel({ id: '2', role: USER_ROLE.ADMINISTRATOR, permissions: USER_PERMISSION.SHARES })
      const before = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${readOnly}` })
      expect(before.json<FileVersionsPage>()).toMatchObject({ canDelete: true, canRestore: false })
      const purged = await app.inject({ method: 'DELETE', url })
      expect(purged.statusCode, purged.body).toBe(HttpStatus.NO_CONTENT)
      const stale = await app.inject({ method: 'DELETE', url })
      expect(stale.statusCode, stale.body).toBe(HttpStatus.CONFLICT)
      expect(stale.json()).toMatchObject({ code: FILE_VERSION_HISTORY_CHANGED })

      const history = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${editable}` })
      expect(history.json<FileVersionsPage>().versions).toEqual([])
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(CURRENT_CONTENT)
    })

    it('uses the backing space role through a share on an external space root', async () => {
      const source = { id: '42', alias: 'team' }
      const destination = new SpaceEnv({
        ...destinations.get(editable),
        root: {
          id: '13',
          alias: 'team-share',
          name: 'Team share',
          permissions: SPACE_OPERATION.MODIFY,
          file: { id: '21', path: FILE_NAME, inTrash: false, space: source, root: { id: '3', externalPath: path.dirname(filePath) } }
        }
      })
      destination.setup(user, SPACE_REPOSITORY.SHARES, null, [], ['shares', 'team-share'])
      destinations.set(destination.url, destination)
      spacePermissions.mockResolvedValue({ ...source, role: SPACE_ROLE.IS_MEMBER })
      const deleteUrl = `${deleteOldest}/${destination.url}`
      expect((await app.inject({ method: 'DELETE', url: deleteUrl })).statusCode).toBe(HttpStatus.FORBIDDEN)

      spacePermissions.mockResolvedValue({ ...source, role: SPACE_ROLE.IS_MANAGER })
      const removed = await app.inject({ method: 'DELETE', url: deleteUrl })
      expect(removed.statusCode, removed.body).toBe(HttpStatus.NO_CONTENT)
      expect(spacePermissions).toHaveBeenLastCalledWith(user.id, source.alias, null)
      const throughExternalShare = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${readOnly}` })
      expect(throughExternalShare.json<FileVersionsPage>().versions.map(({ revisionId }) => revisionId)).toEqual([LATEST.revisionId])
    })

    it('treats a new file under a stale history as having no revisions', async () => {
      const childName = 'node.json'
      const childUrl = `${readOnly}/${childName}`
      await fs.unlink(filePath)
      await fs.mkdir(filePath)
      await fs.writeFile(path.join(filePath, childName), '{}')

      const child = new SpaceEnv(destinations.get(readOnly)!)
      child.setup(user, SPACE_REPOSITORY.SHARES, FILE_NAME, [childName], childUrl.split('/'))
      destinations.set(child.url, child)

      const history = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${childUrl}` })
      expect(history.statusCode, history.body).toBe(HttpStatus.OK)
      expect(history.json<FileVersionsPage>().versions).toEqual([])

      const download = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS_DOWNLOAD}/${OLDEST.revisionId}/${childUrl}` })
      expect(download.statusCode, download.body).toBe(HttpStatus.NOT_FOUND)
    })

    it('does not expose or restore a revision through another file in the same repository', async () => {
      const fileName = 'another-document.txt'
      const segments = ['shares', 'editable', fileName]
      const another = new SpaceEnv(destinations.get(editable)!)
      another.setup(user, SPACE_REPOSITORY.SHARES, fileName, [], segments)
      destinations.set(another.url, another)
      await fs.writeFile(another.realPath, 'another file')

      const download = `${API_FILES_VERSIONS_DOWNLOAD}/${OLDEST.revisionId}/${another.url}`
      for (const method of ['GET', 'HEAD'] as const) {
        expect((await app.inject({ method, url: download })).statusCode).toBe(HttpStatus.NOT_FOUND)
      }
      const restored = await app.inject({ method: 'POST', url: `${restoreOldest}/${another.url}` })
      expect(restored.statusCode).toBe(HttpStatus.NOT_FOUND)
      expect(locks.removeLock).toHaveBeenCalledOnce()
      await expect(fs.readFile(another.realPath, 'utf8')).resolves.toBe('another file')
    })

    it('requires modify permission and archives the replaced content after a successful restore', async () => {
      const forbidden = await app.inject({ method: 'POST', url: `${restoreOldest}/${readOnly}` })
      expect(forbidden.statusCode).toBe(HttpStatus.FORBIDDEN)
      expect(locks.create).not.toHaveBeenCalled()
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(CURRENT_CONTENT)

      const restored = await app.inject({ method: 'POST', url: `${restoreOldest}/${editable}` })
      expect(restored.statusCode, restored.body).toBe(HttpStatus.NO_CONTENT)
      expect(locks.removeLock).toHaveBeenCalledOnce()
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(OLDEST.content)
      const node = JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8')) as FileVersionNode
      expect(node.author).toEqual({ fullName: user.fullName, email: user.email, login: user.login })

      const history = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${readOnly}` })
      expect(history.statusCode, history.body).toBe(HttpStatus.OK)
      const { versions } = history.json<FileVersionsPage>()
      expect(versions).toHaveLength(3)
      expect(versions.slice(1).map(({ revisionId }) => revisionId)).toEqual([LATEST.revisionId, OLDEST.revisionId])
      expect(versions[0]).toMatchObject({ author: AUTHOR, size: Buffer.byteLength(CURRENT_CONTENT) })
      const previous = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS_DOWNLOAD}/${versions[0].revisionId}/${readOnly}` })
      expect(previous.statusCode, previous.body).toBe(HttpStatus.OK)
      expect(previous.body).toBe(CURRENT_CONTENT)
    })

    it('marks a restored history for retention and serves only its latest revision after pruning', async () => {
      const { retention } = configuration.applications.files.versions
      configuration.applications.files.versions.retention = { mode: 'limits', maxVersionsPerFile: 1, maxVersionAgeDays: 0 }
      try {
        const events = new FilesEventManager(app.get(Cache), createMock<FilesRecents>(), app.get(FilesVersions))
        try {
          const restored = await app.inject({ method: 'POST', url: `${restoreOldest}/${editable}` })
          expect(restored.statusCode, restored.body).toBe(HttpStatus.NO_CONTENT)
        } finally {
          await events.onModuleDestroy()
        }

        const markerWrite = cache.set.mock.calls.find(([key]) => key.startsWith(FILE_VERSION_CACHE_PREFIX))
        expect(markerWrite?.[1]).toMatchObject({
          target: { type: 'external', externalPath: path.dirname(filePath), relativePath: FILE_NAME }
        })
        if (!markerWrite) throw new Error('Missing retention marker')
        const [key, marker] = markerWrite as [string, FileVersionMarker, number]
        cache.keys.mockResolvedValueOnce([key])
        cache.get.mockResolvedValueOnce(marker)
        cache.compareAndSwap.mockResolvedValueOnce(true)

        const spacesQueries = createMock<SpacesQueries>({ spacesQuotaPaths: async () => [] })
        const sharesQueries = createMock<SharesQueries>({
          sharesQuotaExternalPaths: async () => [
            { id: '12', alias: 'editable', externalPath: path.dirname(filePath), storageUsage: 0, storageQuota: 0 }
          ]
        })
        const scheduler = new FilesScheduler(
          {} as ConstructorParameters<typeof FilesScheduler>[0],
          app.get(Cache),
          createMock(),
          createMock(),
          createMock(),
          spacesQueries,
          sharesQueries,
          createMock(),
          new FilesVersionMaintenance(app.get(Cache), app.get(FilesVersionStore), createMock(), spacesQueries, sharesQueries)
        )
        await scheduler.pruneMarkedHistories()
        expect(cache.compareAndSwap).toHaveBeenCalledWith({ key, expectedVersion: marker.version })

        const history = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${readOnly}` })
        expect(history.statusCode, history.body).toBe(HttpStatus.OK)
        const { versions } = history.json<FileVersionsPage>()
        expect(versions).toHaveLength(1)
        expect(versions[0].revisionId).not.toBe(OLDEST.revisionId)
        expect(versions[0].revisionId).not.toBe(LATEST.revisionId)
        const kept = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS_DOWNLOAD}/${versions[0].revisionId}/${readOnly}` })
        expect(kept.statusCode, kept.body).toBe(HttpStatus.OK)
        expect(kept.body).toBe(CURRENT_CONTENT)

        const purged = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS_DOWNLOAD}/${LATEST.revisionId}/${readOnly}` })
        expect(purged.statusCode).toBe(HttpStatus.NOT_FOUND)
        await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(OLDEST.content)
      } finally {
        configuration.applications.files.versions.retention = retention
      }
    })

    it('leaves the live file and existing lock intact when the destination is locked', async () => {
      locks.create.mockResolvedValueOnce([false, { key: 'existing-lock' }])

      const restored = await app.inject({ method: 'POST', url: `${restoreOldest}/${editable}` })
      expect(restored.statusCode, restored.body).toBe(HttpStatus.LOCKED)
      expect(locks.removeLock).not.toHaveBeenCalled()
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(CURRENT_CONTENT)
    })

    it('preserves the live file and releases the lock when the revision exceeds the remaining quota', async () => {
      const space = destinations.get(editable)!
      space.storageUsage = Buffer.byteLength(CURRENT_CONTENT)
      space.storageQuota = space.storageUsage + 1

      const restored = await app.inject({ method: 'POST', url: `${restoreOldest}/${editable}` })
      expect(restored.statusCode, restored.body).toBe(HttpStatus.INSUFFICIENT_STORAGE)
      expect(locks.removeLock).toHaveBeenCalledOnce()
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(CURRENT_CONTENT)
    })

    it('preserves the live file and releases the lock when the atomic rename crosses filesystems', async () => {
      const rename = fs.rename
      const renameSpy = vi.spyOn(fs, 'rename').mockImplementation((from, to) => {
        if (to === filePath) return Promise.reject(Object.assign(new Error('Cross-device rename'), { code: 'EXDEV' }))
        return rename(from, to)
      })
      try {
        const restored = await app.inject({ method: 'POST', url: `${restoreOldest}/${editable}` })
        expect(restored.statusCode, restored.body).toBe(HttpStatus.CONFLICT)
        expect(locks.removeLock).toHaveBeenCalledOnce()
        await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(CURRENT_CONTENT)
      } finally {
        renameSpy.mockRestore()
      }
    })

    it('preserves an external write made while the restored content is staged', async () => {
      const store = app.get(FilesVersionStore)
      const prepareWrite = store.prepareWrite.bind(store)
      const concurrentContent = 'contents written outside the server'
      const staged = vi.spyOn(store, 'prepareWrite').mockImplementationOnce(async (...args) => {
        const write = await prepareWrite(...args)
        await fs.writeFile(filePath, concurrentContent)
        return write
      })
      try {
        const restored = await app.inject({ method: 'POST', url: `${restoreOldest}/${editable}` })
        expect(restored.statusCode, restored.body).toBe(HttpStatus.CONFLICT)
      } finally {
        staged.mockRestore()
      }
      expect(locks.removeLock).toHaveBeenCalledOnce()
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(concurrentContent)
      const history = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${readOnly}` })
      expect(history.statusCode, history.body).toBe(HttpStatus.OK)
      const { versions } = history.json<FileVersionsPage>()
      expect(versions.slice(1).map(({ revisionId }) => revisionId)).toEqual([LATEST.revisionId, OLDEST.revisionId])
      const captured = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS_DOWNLOAD}/${versions[0].revisionId}/${readOnly}` })
      expect(captured.statusCode, captured.body).toBe(HttpStatus.OK)
      expect(captured.body).toBe(CURRENT_CONTENT)
    })

    it('can restore an existing revision while local capture is disabled', async () => {
      destinations.get(editable)!.versionsEnabled = false
      const restored = await app.inject({ method: 'POST', url: `${API_FILES_VERSIONS_RESTORE}/${LATEST.revisionId}/${editable}` })
      expect(restored.statusCode, restored.body).toBe(HttpStatus.NO_CONTENT)
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(LATEST.content)

      const history = await app.inject({ method: 'GET', url: `${API_FILES_VERSIONS}/${editable}` })
      expect(history.statusCode, history.body).toBe(HttpStatus.OK)
      const { versions, canRestore } = history.json<FileVersionsPage>()
      expect(canRestore).toBe(true)
      expect(versions.map(({ revisionId }) => revisionId)).toEqual([LATEST.revisionId, OLDEST.revisionId])
    })
  })
})

describe('File versioning over WebDAV (e2e)', () => {
  it('attributes the first archived PUT overwrite to the capturing user after a WebDAV timestamp change', async () => {
    const { versions } = configuration.applications.files
    const { enabled, minFreeSpace } = versions
    const login = 'sync-in'
    const fileName = `versioned-${crypto.randomUUID()}.txt`
    const filePath = path.join(UserModel.getFilesPath(login), fileName)
    const storeRoot = path.join(UserModel.getHomePath(login), FILES_VERSIONS_NATIVE_DIRECTORY)
    const history = path.join(storeRoot, 'active', fileName)
    let app: NestFastifyApplication | undefined
    try {
      const { appBootstrap } = await import('../../../app.bootstrap.js')
      versions.enabled = true
      app = await appBootstrap()
      await app.init()
      await app.getHttpAdapter().getInstance().ready()
      versions.minFreeSpace = 0
      await fs.mkdir(path.dirname(filePath), { recursive: true })

      const url = `/webdav/personal/${fileName}`
      const authorization = `Basic ${Buffer.from(`${login}:password`).toString('base64')}`
      const http = app.getHttpAdapter().getInstance()
      const put = (body: string) => http.inject({ method: 'PUT', url, headers: { authorization, 'content-type': 'text/plain' }, body })
      const created = await put('original')
      expect(created.statusCode, created.body).toBe(201)
      const nodePath = path.join(history, 'node.json')
      const initialNode = await fs.readFile(nodePath, 'utf8')
      expect(JSON.parse(initialNode).author.login).toBe(login)

      const mtime = new Date('2020-01-01T12:00:00Z')
      const patched = await http.inject({
        method: 'PROPPATCH',
        url,
        headers: { authorization, 'content-type': XML_CONTENT_TYPE },
        body: `<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop>
          <D:getlastmodified>${mtime.toUTCString()}</D:getlastmodified>
        </D:prop></D:set></D:propertyupdate>`
      })
      expect(patched.statusCode, patched.body).toBe(207)
      expect((await fs.stat(filePath)).mtimeMs).toBe(mtime.getTime())
      await expect(fs.readFile(nodePath, 'utf8')).resolves.toBe(initialNode)
      const revisions = path.join(history, 'revisions')
      await expect(fs.stat(revisions)).rejects.toMatchObject({ code: 'ENOENT' })

      const overwritten = await put('replacement')
      expect(overwritten.statusCode, overwritten.body).toBe(204)
      const revisionIds = await fs.readdir(revisions)
      expect(revisionIds).toHaveLength(1)
      const revisionDir = path.join(revisions, revisionIds[0])
      expect(JSON.parse(await fs.readFile(path.join(revisionDir, 'revision.json'), 'utf8'))).toMatchObject({
        lineageId: JSON.parse(initialNode).lineageId,
        author: { login },
        writtenAt: null
      })
      await expect(fs.readFile(path.join(revisionDir, 'content'), 'utf8')).resolves.toBe('original')
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('replacement')
    } finally {
      try {
        await app?.close()
      } finally {
        versions.enabled = enabled
        versions.minFreeSpace = minFreeSpace
        await fs.rm(history, { force: true, recursive: true })
        await fs.rm(filePath, { force: true })
      }
    }
  })
})
