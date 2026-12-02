import { Test } from '@nestjs/testing'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { configuration } from '../../../../configuration/config.environment.js'
import { Cache } from '../../../../infrastructure/cache/cache.service.js'
import { SharesQueries } from '../../../shares/services/shares-queries.service.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { SpacesQueries } from '../../../spaces/services/spaces-queries.service.js'
import { UserModel } from '../../../users/models/user.model.js'
import { UsersQueries } from '../../../users/services/users-queries.service.js'
import { CACHE_QUOTA_TTL } from '../../core/constants/cache.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import { genQuotaCacheKey } from '../../quota/utils/quota.js'
import {
  FILE_VERSION_ABANDONED_GRACE_MS,
  FILE_VERSION_CACHE_PREFIX,
  FILE_VERSION_CACHE_TTL,
  FILE_VERSION_DETACHED_NAME,
  FILES_EXTERNAL_VERSIONS_HISTORY_DIRECTORY,
  FILES_VERSIONS_DIRECTORY,
  FILES_VERSIONS_NATIVE_DIRECTORY
} from '../constants/versions.js'
import type { FileVersionIncomingFile, FileVersionNode } from '../interfaces/file-version.interface.js'
import { FilesVersionStore } from './files-version-store.service.js'
import { FilesVersionsScheduler } from './files-versions-scheduler.service.js'
import { FilesVersions } from './files-versions.service.js'

describe(FilesVersionStore.name, () => {
  const user = { id: 1, login: 'alice', fullName: 'Alice', email: 'alice@example.test' } as UserModel
  const shareExternalId = 1
  const { spacesPath } = configuration.applications.files
  const { enabled, minFreeSpace, retention } = configuration.applications.files.versions
  const cache = { set: vi.fn(), keys: vi.fn(), get: vi.fn(), compareAndSwap: vi.fn() }
  const sharesQueries = { sharesQuotaExternalPaths: vi.fn() }
  const spacesQueries = { spacesQuotaPaths: vi.fn() }
  let root: string
  let filePath: string
  let space: SpaceEnv
  let store: FilesVersionStore
  let versions: FilesVersions
  let scheduler: FilesVersionsScheduler
  let storeRoot: string
  let historyPath: string
  let originalNode: FileVersionNode

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sync-in-versions-')))
    configuration.applications.files.spacesPath = path.join(root, 'spaces')
    configuration.applications.files.versions.enabled = true
    configuration.applications.files.versions.minFreeSpace = 0
    cache.set.mockReset().mockResolvedValue(true)
    cache.keys.mockReset()
    cache.get.mockReset()
    cache.compareAndSwap.mockReset()
    sharesQueries.sharesQuotaExternalPaths.mockReset().mockResolvedValue([])
    spacesQueries.spacesQuotaPaths.mockReset().mockResolvedValue([])
    const module = await Test.createTestingModule({
      providers: [
        FilesVersionStore,
        FilesVersions,
        FilesVersionsScheduler,
        { provide: UsersQueries, useValue: { selectUsers: vi.fn().mockResolvedValue([]) } },
        { provide: SpacesQueries, useValue: spacesQueries },
        { provide: SharesQueries, useValue: sharesQueries },
        { provide: Cache, useValue: cache }
      ]
    }).compile()
    module.useLogger(['fatal'])
    store = module.get(FilesVersionStore)
    versions = module.get(FilesVersions)
    scheduler = module.get(FilesVersionsScheduler)
    filePath = path.join(root, 'file.txt')
    space = {
      id: shareExternalId,
      inSharesRepository: true,
      realPath: filePath,
      dbFile: { shareExternalId },
      root: { externalPath: root },
      willExceedQuota: () => false
    } as unknown as SpaceEnv
    storeRoot = path.join(root, FILES_VERSIONS_DIRECTORY, FILES_EXTERNAL_VERSIONS_HISTORY_DIRECTORY)
    await fs.mkdir(storeRoot, { recursive: true })
    await fs.writeFile(path.join(storeRoot, 'settings.json'), JSON.stringify({ enabled: true }))

    const creation = await store.prepareWrite(user, space, filePath)
    if (!creation) throw new Error('Creation was not tracked')
    await fs.writeFile(filePath, 'old')
    await store.recordWrite(creation, user)
    historyPath = creation.target.historyPath
    originalNode = JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8')) as FileVersionNode
  })

  afterEach(async () => {
    configuration.applications.files.spacesPath = spacesPath
    configuration.applications.files.versions.enabled = enabled
    configuration.applications.files.versions.minFreeSpace = minFreeSpace
    configuration.applications.files.versions.retention = retention
    await fs.rm(root, { force: true, recursive: true })
  })

  async function createRevisions(history: string, node: FileVersionNode, count: number): Promise<string[]> {
    const names: string[] = []
    for (let offset = 0; offset < count; offset++) {
      const capturedAt = new Date(Date.UTC(2020, 0, 1, 0, 0, 0, offset)).toISOString()
      const revisionId = `${capturedAt.replaceAll(/[-:.]/g, '')}-00000000-0000-4000-8000-000000000000`
      const directory = path.join(history, 'revisions', revisionId)
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(path.join(directory, 'content'), Buffer.alloc(node.fingerprint.size))
      await fs.writeFile(path.join(directory, 'revision.json'), JSON.stringify({ ...node, writtenAt: null, author: null, revisionId, capturedAt }))
      names.push(revisionId)
    }
    return names
  }

  it('keeps the existing lineage after a timestamp change without reusing the author', async () => {
    await fs.utimes(filePath, 1, 1)
    const overwrite = await store.prepareWrite(user, space, filePath)
    if (!overwrite?.preparedRevision) throw new Error('Revision was not prepared')
    const { revisionId } = overwrite.preparedRevision.revision
    await fs.writeFile(filePath, 'new')
    await expect(store.recordWrite(overwrite, user)).resolves.toBe(true)

    const revisionDirectory = path.join(historyPath, 'revisions', revisionId)
    const revision = JSON.parse(await fs.readFile(path.join(revisionDirectory, 'revision.json'), 'utf8'))
    expect(revision).toMatchObject({ lineageId: originalNode.lineageId, author: null, writtenAt: null })
    expect(revision.fingerprint.size).toBe(3)
    expect(revision).not.toHaveProperty('size')
    expect(JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8'))).toMatchObject({ lineageId: originalNode.lineageId })
    await expect(fs.readFile(path.join(revisionDirectory, 'content'), 'utf8')).resolves.toBe('old')
  })

  it('detaches a malformed node and publishes the overwrite in a new lineage', async () => {
    const malformedNode = '{'
    await fs.writeFile(path.join(historyPath, 'node.json'), malformedNode)
    const overwrite = await store.prepareWrite(user, space, filePath)
    if (!overwrite?.preparedRevision) throw new Error('Revision was not prepared')
    const { revisionId, lineageId } = overwrite.preparedRevision.revision
    expect(lineageId).not.toBe(originalNode.lineageId)
    expect(overwrite.preparedRevision.revision).toMatchObject({ author: null, writtenAt: null })

    await fs.writeFile(filePath, 'new')
    await expect(store.recordWrite(overwrite, user)).resolves.toBe(true)
    const revision = await store.revisionContent(user, space, revisionId)
    await expect(fs.readFile(revision.path, 'utf8')).resolves.toBe('old')
    expect(JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8'))).toMatchObject({ lineageId })

    const detached = path.join(storeRoot, 'detached')
    const branches = await fs.readdir(detached)
    expect(branches).toHaveLength(1)
    await expect(fs.readFile(path.join(detached, branches[0], 'node.json'), 'utf8')).resolves.toBe(malformedNode)
  })

  it('starts a new lineage when creating a file at a previously tracked path', async () => {
    await fs.unlink(filePath)
    const creation = await store.prepareWrite(user, space, filePath)
    if (!creation) throw new Error('Creation was not tracked')
    await fs.writeFile(filePath, 'replacement')
    await expect(store.recordWrite(creation, user)).resolves.toBe(false)

    const node = JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8')) as FileVersionNode
    expect(node.lineageId).not.toBe(originalNode.lineageId)
    await expect(fs.readdir(path.join(storeRoot, 'detached'))).resolves.toHaveLength(1)
  })

  it.each([
    { available: 3, content: 'next', archived: false },
    { available: 2, content: 'go', archived: true }
  ])('checks in-place write capacity even with the free-space reserve disabled ($available bytes)', async ({ available, content, archived }) => {
    const statfs = vi.spyOn(fs, 'statfs').mockResolvedValue({
      type: 0,
      bsize: 1,
      frsize: 1,
      blocks: 10,
      bfree: available,
      bavail: available,
      files: 10,
      ffree: 10
    })
    try {
      const incoming: FileVersionIncomingFile = archived ? { size: Buffer.byteLength(content) } : { path: path.join(root, 'incoming.txt') }
      if ('path' in incoming) await fs.writeFile(incoming.path, content)
      const location = await versions.writeInPlace(user, space, () => fs.writeFile(filePath, content), incoming)
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(content)
      const revisions = path.join(historyPath, 'revisions')
      if (archived) {
        expect(location).toBeDefined()
        const [revision] = await fs.readdir(revisions)
        await expect(fs.readFile(path.join(revisions, revision, 'content'), 'utf8')).resolves.toBe('old')
      } else {
        expect(location).toBeUndefined()
        await expect(fs.stat(revisions)).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(fs.stat(path.join(storeRoot, 'pending'))).rejects.toMatchObject({ code: 'ENOENT' })
      }
    } finally {
      statfs.mockRestore()
    }
  })

  it.each([
    { modified: false, quotaFails: false },
    { modified: true, quotaFails: false },
    { modified: true, quotaFails: true }
  ])('tracks failed writes based on the observed file (modified: $modified, quota error: $quotaFails)', async ({ modified, quotaFails }) => {
    const error = new Error('Write interrupted')
    if (quotaFails) cache.set.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('Quota cache unavailable'))

    await expect(
      versions.writeInPlace(user, space, async () => {
        if (modified) await fs.writeFile(filePath, 'partial')
        throw error
      })
    ).rejects.toBe(error)

    const node = JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8')) as FileVersionNode
    if (modified) {
      const revisions = path.join(historyPath, 'revisions')
      const revisionIds = await fs.readdir(revisions)
      expect(revisionIds).toHaveLength(1)
      await expect(fs.readFile(path.join(revisions, revisionIds[0], 'content'), 'utf8')).resolves.toBe('old')
      expect(node).toMatchObject({ lineageId: originalNode.lineageId, author: null, writtenAt: null })
      expect(cache.set).toHaveBeenCalledTimes(2)
      expect(cache.set).toHaveBeenCalledWith(genQuotaCacheKey(shareExternalId, FILE_REPOSITORY.SHARE, true), true, CACHE_QUOTA_TTL)
    } else {
      expect(node).toEqual(originalNode)
      await expect(fs.stat(path.join(historyPath, 'revisions'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(cache.set).not.toHaveBeenCalled()
    }
    await expect(fs.readdir(path.join(storeRoot, 'pending'))).resolves.toEqual([])
  })

  it.each(['intact', 'removed', 'partial'])('handles a failed staged overwrite with a %s destination', async (destination) => {
    const stagedPath = path.join(root, 'staged.txt')
    await fs.writeFile(stagedPath, 'new')
    const overwrite = await versions.prepareWrite(user, space, filePath, stagedPath)
    if (!overwrite?.preparedRevision) throw new Error('Revision was not prepared')
    const preparedContent = path.join(overwrite.preparedRevision.directory, 'content')

    if (destination !== 'intact') await fs.unlink(filePath)
    if (destination === 'partial') await fs.writeFile(filePath, 'partial upload')
    await versions.recordFailedWrite(overwrite)

    if (destination === 'intact') {
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('old')
      await expect(fs.stat(preparedContent)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(cache.set).not.toHaveBeenCalled()
    } else {
      await expect(fs.readFile(preparedContent, 'utf8')).resolves.toBe('old')
      expect(cache.set).toHaveBeenCalledExactlyOnceWith(genQuotaCacheKey(shareExternalId, FILE_REPOSITORY.SHARE, true), true, CACHE_QUOTA_TTL)
    }
    await expect(fs.stat(path.join(historyPath, 'revisions'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('retries a partially removed external revision during the daily cleanup', async () => {
    const revisionsPath = path.join(historyPath, 'revisions')
    const detachedPath = path.join(storeRoot, 'detached')
    const revisionNames = await createRevisions(historyPath, originalNode, 3)
    const key = `${FILE_VERSION_CACHE_PREFIX}test`
    const marker = {
      version: 'test-version',
      target: { type: 'external', externalPath: root, relativePath: path.basename(filePath) }
    }
    cache.keys.mockResolvedValueOnce([key])
    cache.get.mockResolvedValueOnce(marker)
    cache.compareAndSwap.mockResolvedValueOnce(true)
    sharesQueries.sharesQuotaExternalPaths.mockResolvedValue([{ id: shareExternalId, externalPath: root }])

    configuration.applications.files.versions.retention = { mode: 'limits', maxVersionsPerFile: 1, maxVersionAgeDays: 0 }
    const remove = vi.spyOn(fs, 'rm').mockImplementationOnce(async (directory) => {
      await fs.unlink(path.join(String(directory), 'revision.json'))
      throw new Error('Revision deletion failed after removing its manifest')
    })
    try {
      await scheduler.pruneMarkedHistories()

      expect(cache.compareAndSwap).toHaveBeenCalledExactlyOnceWith({ key, expectedVersion: marker.version })
      expect(cache.set).not.toHaveBeenCalled()
      expect(await fs.readdir(revisionsPath)).toEqual([revisionNames[2]])
      const pendingRemoval = await fs.readdir(detachedPath)
      expect(pendingRemoval).toEqual([expect.stringMatching(/^purge-/)])

      await scheduler.pruneRepositories()

      expect(await fs.readdir(detachedPath)).toEqual([])
      expect(cache.set).not.toHaveBeenCalled()
    } finally {
      remove.mockRestore()
    }
  })

  it('ignores a stale retention marker for a path now used by a folder', async () => {
    const target = await store.target(user, space, filePath)
    if (!target) throw new Error('Missing retention target')
    await fs.unlink(filePath)
    await fs.unlink(path.join(historyPath, 'node.json'))
    await fs.mkdir(path.join(filePath, 'revisions'), { recursive: true })
    // Both names can exist as user folders in the mirrored history tree.
    await fs.mkdir(path.join(historyPath, 'node.json'))
    const revisionsPath = path.join(historyPath, 'revisions')
    const names = await createRevisions(historyPath, originalNode, 2)

    configuration.applications.files.versions.retention = { mode: 'limits', maxVersionsPerFile: 1, maxVersionAgeDays: 0 }
    await expect(store.prune(target)).resolves.toEqual({ removed: false, needsRetry: false })
    expect((await fs.readdir(revisionsPath)).sort()).toEqual(names)
  })

  it('expires an unmarked external history while keeping its latest valid revision', async () => {
    const revisionsPath = path.join(historyPath, 'revisions')
    const revisionNames = await createRevisions(historyPath, originalNode, 3)
    await fs.unlink(path.join(revisionsPath, revisionNames[2], 'content'))
    sharesQueries.sharesQuotaExternalPaths.mockResolvedValueOnce([{ id: shareExternalId, externalPath: root }])
    configuration.applications.files.versions.retention = { mode: 'limits', maxVersionsPerFile: 0, maxVersionAgeDays: 1 }

    await scheduler.pruneRepositories()

    expect((await fs.readdir(revisionsPath)).sort()).toEqual(revisionNames.slice(1))
    expect(cache.set).not.toHaveBeenCalled()
  })

  it('cleans abandoned captures and detached branches after the grace period', async () => {
    const pending = path.join(storeRoot, 'pending', 'revision-old')
    const detached = path.join(storeRoot, 'detached', `${Date.now()}-12345678-0000-4000-8000-000000000000`)
    const recent = path.join(storeRoot, 'pending', 'revision-recent')
    for (const directory of [pending, detached, recent]) await fs.mkdir(directory, { recursive: true })
    const now = new Date(Date.now() + 2 * FILE_VERSION_ABANDONED_GRACE_MS)
    await fs.utimes(recent, now, now)
    const location = { type: 'external' as const, externalPath: root, relativePath: '' }
    configuration.applications.files.versions.retention = { mode: 'limits', maxVersionsPerFile: 0, maxVersionAgeDays: 0 }

    await expect(store.pruneRepository(location, new Set(), now.getTime())).resolves.toBeUndefined()

    await expect(fs.readdir(path.dirname(pending))).resolves.toEqual(['revision-recent'])
    await expect(fs.readdir(path.dirname(detached))).resolves.toEqual([])
    await expect(fs.stat(path.join(historyPath, 'node.json'))).resolves.toBeDefined()
  })

  it('detaches a malformed file history when its source becomes a directory', async () => {
    await fs.writeFile(path.join(historyPath, 'node.json'), '{')
    await fs.unlink(filePath)
    await fs.mkdir(filePath)
    sharesQueries.sharesQuotaExternalPaths.mockResolvedValue([{ id: shareExternalId, externalPath: root }])

    await scheduler.pruneRepositories()

    await expect(fs.stat(historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
    const detached = path.join(storeRoot, 'detached')
    const branches = await fs.readdir(detached)
    expect(branches).toHaveLength(1)
    await expect(fs.readFile(path.join(detached, branches[0], 'node.json'), 'utf8')).resolves.toBe('{')

    const childPath = path.join(filePath, 'node.json')
    await fs.writeFile(childPath, 'child')
    const overwrite = await store.prepareWrite(user, space, childPath)
    if (!overwrite?.preparedRevision) throw new Error('Revision was not prepared')
    await fs.writeFile(childPath, 'updated')
    await expect(store.recordWrite(overwrite, user)).resolves.toBe(true)

    await scheduler.pruneRepositories()
    await expect(fs.stat(path.join(historyPath, 'node.json', 'node.json'))).resolves.toBeDefined()
  })

  it('dates the detached history of a missing file once its workspace is available', async () => {
    const filesConfig = configuration.applications.files
    const { usersPath } = filesConfig
    filesConfig.usersPath = path.join(root, 'users')
    try {
      const location = { type: 'user' as const, id: user.id, login: user.login, relativePath: '' }
      const nativeStore = path.join(UserModel.getHomePath(user.login), FILES_VERSIONS_NATIVE_DIRECTORY)
      const nativeHistory = path.join(nativeStore, 'active', 'missing.txt')
      await fs.mkdir(nativeHistory, { recursive: true })
      await fs.writeFile(path.join(nativeHistory, 'node.json'), JSON.stringify(originalNode))

      await expect(store.pruneRepository(location, new Set(), Date.now())).resolves.toBeUndefined()
      await expect(fs.stat(nativeHistory)).resolves.toBeDefined()

      await fs.mkdir(UserModel.getFilesPath(user.login))
      await expect(store.pruneRepository(location, new Set(), Date.now())).resolves.toBeUndefined()
      await expect(fs.stat(nativeHistory)).rejects.toMatchObject({ code: 'ENOENT' })
      const detached = path.join(nativeStore, 'detached')
      const [detachedName] = await fs.readdir(detached)
      const detachedAt = Number(FILE_VERSION_DETACHED_NAME.exec(detachedName)?.[1])
      expect(detachedAt).toBeGreaterThan(0)
      await expect(fs.readFile(path.join(detached, detachedName, 'node.json'), 'utf8')).resolves.toBe(JSON.stringify(originalNode))

      const deadline = detachedAt + FILE_VERSION_ABANDONED_GRACE_MS
      await expect(store.pruneRepository(location, new Set(), deadline - 1)).resolves.toBeUndefined()
      await expect(fs.readdir(detached)).resolves.toEqual([detachedName])
      await expect(store.pruneRepository(location, new Set(), deadline)).resolves.toBe(genQuotaCacheKey(user.id, FILE_REPOSITORY.USER, true))
      await expect(fs.readdir(detached)).resolves.toEqual([])
    } finally {
      filesConfig.usersPath = usersPath
    }
  })

  it('scans a canonical external store once when a share and a space both reference it', async () => {
    const aliasPath = path.join(root, 'alias')
    await fs.symlink(root, aliasPath, 'dir')
    spacesQueries.spacesQuotaPaths.mockResolvedValue([{ id: 2, alias: 'team', externalPaths: [aliasPath] }])
    sharesQueries.sharesQuotaExternalPaths.mockResolvedValue([{ id: shareExternalId, externalPath: root }])
    const pruneRepository = vi.spyOn(store, 'pruneRepository')
    try {
      await scheduler.pruneRepositories()
      expect(pruneRepository.mock.calls.map(([location]) => location).filter(({ type }) => type === 'external')).toEqual([
        { type: 'external', externalPath: root, relativePath: '' }
      ])
    } finally {
      pruneRepository.mockRestore()
    }
  })

  it.each(['unbound', 'unavailable'])('preserves a %s external store despite a queued retention marker', async (state) => {
    const revisionsPath = path.join(historyPath, 'revisions')
    const revisionNames = await createRevisions(historyPath, originalNode, 2)
    const key = `${FILE_VERSION_CACHE_PREFIX}test`
    const marker = {
      version: 'test-version',
      target: { type: 'external', externalPath: root, relativePath: path.basename(filePath) }
    }
    const bindings = [{ id: shareExternalId, externalPath: root }]
    cache.keys.mockResolvedValue([key])
    cache.get.mockResolvedValue(marker)
    cache.compareAndSwap.mockResolvedValue(true)
    configuration.applications.files.versions.retention = { mode: 'limits', maxVersionsPerFile: 1, maxVersionAgeDays: 0 }

    const started = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(started)
    const realpath = fs.realpath
    const resolvePath = vi.spyOn(fs, 'realpath').mockImplementation((file, options) => {
      if (state === 'unavailable' && file === root) return Promise.reject(Object.assign(new Error('Store unavailable'), { code: 'EIO' }))
      return realpath(file, options)
    })
    try {
      if (state === 'unavailable') sharesQueries.sharesQuotaExternalPaths.mockResolvedValue(bindings)
      await scheduler.pruneMarkedHistories()
      await scheduler.pruneRepositories()
      now.mockReturnValue(started + 2 * FILE_VERSION_ABANDONED_GRACE_MS)
      await scheduler.pruneRepositories()

      expect(cache.compareAndSwap).not.toHaveBeenCalled()
      expect((await fs.readdir(revisionsPath)).sort()).toEqual(revisionNames)
      await expect(fs.readFile(path.join(storeRoot, 'settings.json'), 'utf8')).resolves.toBe(JSON.stringify({ enabled: true }))
    } finally {
      resolvePath.mockRestore()
      now.mockRestore()
    }

    sharesQueries.sharesQuotaExternalPaths.mockResolvedValue(bindings)
    await scheduler.pruneMarkedHistories()
    expect(cache.compareAndSwap).toHaveBeenCalledExactlyOnceWith({ key, expectedVersion: marker.version })
    await expect(fs.readdir(revisionsPath)).resolves.toEqual([revisionNames[1]])
  })

  it('shares the same file history across a share and a space pointing to the same external directory', async () => {
    const aliasPath = path.join(root, 'alias')
    await fs.symlink(root, aliasPath, 'dir')
    const aliasFile = path.join(aliasPath, path.basename(filePath))
    const externalSpace = {
      ...space,
      id: 2,
      inSharesRepository: false,
      realPath: aliasFile,
      dbFile: { spaceId: 2, spaceExternalRootId: 3 },
      root: { ...space.root, externalPath: aliasPath }
    } as SpaceEnv

    const overwrite = await store.prepareWrite(user, externalSpace, aliasFile)
    if (!overwrite?.preparedRevision) throw new Error('Revision was not prepared')
    expect(overwrite.target.location).toEqual({ type: 'external', externalPath: root, relativePath: path.basename(filePath) })
    expect(overwrite.target.historyPath).toBe(historyPath)
    expect(overwrite.preparedRevision.revision.lineageId).toBe(originalNode.lineageId)

    await fs.writeFile(aliasFile, 'new')
    await expect(store.recordWrite(overwrite, user)).resolves.toBe(true)
    await expect(fs.readFile(path.join(historyPath, 'revisions', overwrite.preparedRevision.revision.revisionId, 'content'), 'utf8')).resolves.toBe(
      'old'
    )
  })

  it.each(['rename', 'copy'])('keeps the previous history and author after a controlled %s', async (operation) => {
    const source = await store.target(user, space, filePath)
    if (!source) throw new Error('Missing source target')
    const overwrite = await store.prepareWrite(user, space, filePath)
    if (!overwrite?.preparedRevision) throw new Error('Revision was not prepared')
    await fs.writeFile(filePath, 'next')
    await fs.utimes(filePath, 1, 1)
    await store.recordWrite(overwrite, user)

    const destinationPath = path.join(root, operation === 'rename' ? 'FILE.txt' : 'moved.txt')
    const destination = await store.target(user, space, destinationPath)
    const move = await store.prepareMove(source)
    if (!destination || !move) throw new Error('Missing move targets')

    if (operation === 'rename') {
      await fs.rename(filePath, destinationPath)
    } else {
      await fs.copyFile(filePath, destinationPath)
      await fs.utimes(destinationPath, 1, 1)
      await fs.unlink(filePath)
    }

    await expect(store.moveHistory(move, destination)).resolves.toEqual([destination.location])
    const revisionsPath = path.join(destination.historyPath, 'revisions')
    await expect(fs.readFile(path.join(revisionsPath, overwrite.preparedRevision.revision.revisionId, 'content'), 'utf8')).resolves.toBe('old')
    const next = await store.prepareWrite(user, space, destinationPath)
    expect(next?.preparedRevision?.revision).toMatchObject({ lineageId: originalNode.lineageId, author: originalNode.author })
  })

  it('accepts a canonical history path with different casing', async () => {
    const target = await store.target(user, space, filePath)
    if (!target) throw new Error('Missing history target')
    const { dev, ino } = await fs.stat(historyPath, { bigint: true })
    const resolvedHistory = await fs.realpath(historyPath)
    const resolvedAnchor = await fs.realpath(target.storeAnchor)
    const realpath = vi
      .spyOn(fs, 'realpath')
      .mockResolvedValueOnce(path.join(path.dirname(resolvedHistory), path.basename(resolvedHistory).toUpperCase()))
      .mockResolvedValueOnce(resolvedAnchor)
    try {
      await expect(store.historyIdentity(target)).resolves.toEqual({ dev, ino })
    } finally {
      realpath.mockRestore()
    }
  })

  it('keeps the branch and queues retention when a write publishes during a move', async () => {
    const source = await store.target(user, space, filePath)
    const destinationPath = path.join(root, 'moved.txt')
    const destination = await store.target(user, space, destinationPath)
    if (!source || !destination) throw new Error('Missing move targets')
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing source history')
    await fs.rename(filePath, destinationPath)

    const rename = fs.rename.bind(fs)
    const renameHistory = vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      await rename(from, to)
      const overwrite = await store.prepareWrite(user, space, destinationPath)
      if (!overwrite?.preparedRevision) throw new Error('Revision was not prepared')
      await fs.writeFile(destinationPath, 'new content')
      await expect(store.recordWrite(overwrite, user)).resolves.toBe(true)
    })
    try {
      await expect(store.moveHistory(move, destination)).resolves.toEqual([destination.location])
    } finally {
      renameHistory.mockRestore()
    }

    const node = JSON.parse(await fs.readFile(path.join(destination.historyPath, 'node.json'), 'utf8')) as FileVersionNode
    expect(node).toMatchObject({ lineageId: originalNode.lineageId, fingerprint: { size: 11 } })
    const revisionsPath = path.join(destination.historyPath, 'revisions')
    const revisionIds = await fs.readdir(revisionsPath)
    expect(revisionIds).toHaveLength(1)
    await expect(fs.readFile(path.join(revisionsPath, revisionIds[0], 'content'), 'utf8')).resolves.toBe('old')
  })

  it('detaches an obsolete branch at a move destination', async () => {
    const destinationPath = path.join(root, 'destination.txt')
    const trackedDestination = await store.prepareWrite(user, space, destinationPath)
    if (!trackedDestination) throw new Error('Destination was not tracked')
    await fs.writeFile(destinationPath, 'replaced')
    await store.recordWrite(trackedDestination, user)
    const replaced = JSON.parse(await fs.readFile(path.join(trackedDestination.target.historyPath, 'node.json'), 'utf8')) as FileVersionNode
    const source = await store.target(user, space, filePath)
    if (!source) throw new Error('Missing source target')
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing source history')
    await fs.rename(filePath, destinationPath)
    await expect(store.moveHistory(move, trackedDestination.target)).resolves.toEqual([trackedDestination.target.location])
    const [detached] = await fs.readdir(path.join(storeRoot, 'detached'))
    expect(JSON.parse(await fs.readFile(path.join(storeRoot, 'detached', detached, 'node.json'), 'utf8'))).toEqual(replaced)
    expect(JSON.parse(await fs.readFile(path.join(trackedDestination.target.historyPath, 'node.json'), 'utf8'))).toEqual(originalNode)
  })

  it('keeps the branch with unknown attribution when a cross-volume copy changes mtime', async () => {
    const destinationPath = path.join(root, 'moved.txt')
    await versions.moveWithHistory(user, { scope: space, path: filePath }, { scope: space, path: destinationPath }, async () => {
      await fs.copyFile(filePath, destinationPath)
      await fs.utimes(destinationPath, 1, 1)
      await fs.unlink(filePath)
    })

    const next = await store.prepareWrite(user, space, destinationPath)
    expect(next?.preparedRevision?.revision).toMatchObject({ lineageId: originalNode.lineageId, author: null, writtenAt: null })
  })

  it.each([false, true])('detaches only the original branches after a move between repositories (recreated: %s)', async (recreated) => {
    const destinationRoot = path.join(root, 'other-repository')
    await fs.mkdir(destinationRoot)
    const destinationPath = path.join(destinationRoot, 'destination.txt')
    const destinationSpace = {
      ...space,
      id: shareExternalId + 1,
      realPath: destinationPath,
      dbFile: { shareExternalId: shareExternalId + 1 },
      root: { ...space.root, externalPath: destinationRoot }
    } as SpaceEnv
    const destination = await store.target(user, destinationSpace, destinationPath)
    if (!destination) throw new Error('Missing move destination')
    await fs.mkdir(destination.historyPath, { recursive: true })
    await fs.writeFile(path.join(destination.historyPath, 'node.json'), JSON.stringify(originalNode))

    await versions.moveWithHistory(user, { scope: space, path: filePath }, { scope: destinationSpace, path: destinationPath }, async () => {
      await fs.rename(filePath, destinationPath)
      if (!recreated) return
      await fs.writeFile(filePath, 'replacement file')
      for (const branch of [historyPath, destination.historyPath]) {
        // Keep the previous directory on disk so its inode cannot be reused by the new branch.
        await fs.rename(branch, `${branch}-old`)
        await fs.mkdir(branch)
        await fs.writeFile(path.join(branch, 'node.json'), 'replacement history')
      }
    })

    for (const branch of [historyPath, destination.historyPath]) {
      if (recreated) {
        await expect(fs.readFile(path.join(branch, 'node.json'), 'utf8')).resolves.toBe('replacement history')
      } else {
        await expect(fs.stat(branch)).rejects.toHaveProperty('code', 'ENOENT')
      }
    }
    await expect(fs.readFile(destinationPath, 'utf8')).resolves.toBe('old')
  })

  it('detaches a stale history at the first directory created by recursive mkdir', async () => {
    await fs.unlink(filePath)
    const directory = { ...space, realPath: path.join(filePath, 'nested') } as SpaceEnv

    await versions.createDirectoryWithHistory(user, directory, () => fs.mkdir(directory.realPath, { recursive: true }))

    await expect(fs.stat(historyPath)).rejects.toHaveProperty('code', 'ENOENT')
    await expect(fs.readdir(path.join(storeRoot, 'detached'))).resolves.toHaveLength(1)
    expect((await fs.stat(directory.realPath)).isDirectory()).toBe(true)
  })

  it('detaches a stale history after a successful creation at the same path', async () => {
    await fs.unlink(filePath)

    await versions.createWithHistory(user, space, () => fs.writeFile(filePath, 'new file', { flag: 'wx' }))

    await expect(fs.stat(historyPath)).rejects.toHaveProperty('code', 'ENOENT')
    const [detached] = await fs.readdir(path.join(storeRoot, 'detached'))
    expect(JSON.parse(await fs.readFile(path.join(storeRoot, 'detached', detached, 'node.json'), 'utf8'))).toEqual(originalNode)
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('new file')
  })

  it('detaches the original history after removing the file', async () => {
    await versions.removeWithHistory({ user, space }, () => fs.unlink(filePath))

    await expect(fs.stat(historyPath)).rejects.toHaveProperty('code', 'ENOENT')
    const [detached] = await fs.readdir(path.join(storeRoot, 'detached'))
    expect(JSON.parse(await fs.readFile(path.join(storeRoot, 'detached', detached, 'node.json'), 'utf8'))).toEqual(originalNode)
  })

  it.each(['replaces the history', 'reuses the file path'])('keeps the history in place when a concurrent operation %s', async (operation) => {
    await versions.removeWithHistory({ user, space }, async () => {
      await fs.unlink(filePath)
      if (operation === 'replaces the history') {
        await fs.rename(historyPath, path.join(root, 'old-history'))
        await fs.mkdir(historyPath)
      } else {
        await fs.writeFile(filePath, 'replacement')
      }
      await fs.writeFile(path.join(historyPath, 'node.json'), 'replacement history')
    })

    await expect(fs.readFile(path.join(historyPath, 'node.json'), 'utf8')).resolves.toBe('replacement history')
  })

  it.each(['rename', 'copy'])('queues retention at the new path without blocking a folder %s', async (operation) => {
    const sourcePath = path.join(root, 'folder')
    const destinationPath = path.join(root, 'moved')
    await fs.mkdir(sourcePath)
    for (const name of ['tracked.txt', 'reused.txt']) {
      const childPath = path.join(sourcePath, name)
      const tracked = await store.prepareWrite(user, space, childPath)
      if (!tracked) throw new Error('Child was not tracked')
      await fs.writeFile(childPath, name)
      await store.recordWrite(tracked, user)
    }

    const [tracked, reused] = await Promise.all([
      store.target(user, space, path.join(sourcePath, 'tracked.txt')),
      store.target(user, space, path.join(sourcePath, 'reused.txt'))
    ])
    if (!tracked || !reused) throw new Error('Missing tracked child')
    const trackedNode = JSON.parse(await fs.readFile(path.join(tracked.historyPath, 'node.json'), 'utf8')) as FileVersionNode
    const reusedNode = JSON.parse(await fs.readFile(path.join(reused.historyPath, 'node.json'), 'utf8')) as FileVersionNode
    const revisionNames = await createRevisions(tracked.historyPath, trackedNode, 2)

    await fs.rename(filePath, path.join(sourcePath, 'reused.txt'))
    const destination = await store.target(user, space, destinationPath)
    if (!destination) throw new Error('Missing folder destination')
    let finishCacheWrite!: (success: boolean) => void
    const cacheWrite = new Promise<boolean>((resolve) => {
      finishCacheWrite = resolve
    })
    cache.set.mockReturnValueOnce(cacheWrite)
    try {
      await versions.moveWithHistory(user, { scope: space, path: sourcePath }, { scope: space, path: destinationPath }, async () => {
        if (operation === 'rename') return fs.rename(sourcePath, destinationPath)
        await fs.cp(sourcePath, destinationPath, { recursive: true, preserveTimestamps: true })
        await fs.rm(sourcePath, { recursive: true })
      })
      await vi.waitFor(() => expect(cache.set).toHaveBeenCalledOnce())
    } finally {
      finishCacheWrite(true)
    }

    const metadata = JSON.parse(await fs.readFile(path.join(destination.historyPath, 'tracked.txt', 'node.json'), 'utf8')) as FileVersionNode
    expect(metadata.fingerprint).toEqual(trackedNode.fingerprint)
    expect(metadata.author).toEqual(originalNode.author)
    const next = await store.prepareWrite(user, space, path.join(destinationPath, 'reused.txt'))
    expect(next?.preparedRevision?.revision).toMatchObject({ lineageId: reusedNode.lineageId, author: null, writtenAt: null })

    const trackedRelativePath = path.join('moved', 'tracked.txt')
    await vi.waitFor(() => expect(cache.set).toHaveBeenCalledTimes(2))
    for (const relativePath of [trackedRelativePath, path.join('moved', 'reused.txt')]) {
      expect(cache.set).toHaveBeenCalledWith(
        expect.stringContaining(FILE_VERSION_CACHE_PREFIX),
        expect.objectContaining({ target: { ...destination.location, relativePath } }),
        FILE_VERSION_CACHE_TTL
      )
    }
    const trackedMarker = cache.set.mock.calls.find(([, marker]) => marker.target.relativePath === trackedRelativePath)
    if (!trackedMarker) throw new Error('Missing retention marker')
    const [key, marker] = trackedMarker
    cache.keys.mockResolvedValueOnce([key])
    cache.get.mockResolvedValueOnce(marker)
    cache.compareAndSwap.mockResolvedValueOnce(true)
    sharesQueries.sharesQuotaExternalPaths.mockResolvedValue([{ id: shareExternalId, externalPath: root }])
    configuration.applications.files.versions.retention = { mode: 'limits', maxVersionsPerFile: 1, maxVersionAgeDays: 0 }
    await scheduler.pruneMarkedHistories()
    await expect(fs.readdir(path.join(destination.historyPath, 'tracked.txt', 'revisions'))).resolves.toEqual([revisionNames[1]])
  })

  it('moves a native history to the effective trash name and back to the active tree', async () => {
    const filesConfig = configuration.applications.files
    const usersPath = filesConfig.usersPath
    filesConfig.usersPath = path.join(root, 'users')
    try {
      const owner = { ...user, tmpPath: UserModel.getTmpPath(user.login) } as UserModel
      const activePath = path.join(UserModel.getFilesPath(user.login), 'native.txt')
      const trashPath = path.join(UserModel.getTrashPath(user.login), 'native-dated.txt')
      const activeScope = {
        inPersonalSpace: true,
        dbFile: { ownerId: user.id, path: 'native.txt', inTrash: false },
        willExceedQuota: () => false
      } as unknown as SpaceEnv
      const trashScope = { ownerId: user.id, path: 'native-dated.txt', inTrash: true }
      const nativeStore = path.join(UserModel.getHomePath(user.login), FILES_VERSIONS_NATIVE_DIRECTORY)
      await fs.mkdir(path.dirname(activePath), { recursive: true })
      await fs.mkdir(path.dirname(trashPath), { recursive: true })
      await fs.mkdir(nativeStore, { recursive: true })
      await fs.writeFile(path.join(nativeStore, 'settings.json'), JSON.stringify({ enabled: true }))
      const initialWrite = await store.prepareWrite(owner, activeScope, activePath)
      if (!initialWrite) throw new Error('Native file was not tracked')
      await fs.writeFile(activePath, 'native content')
      await store.recordWrite(initialWrite, owner)
      const initialNode = await fs.readFile(path.join(initialWrite.target.historyPath, 'node.json'), 'utf8')

      const active = { scope: activeScope, path: activePath }
      const trash = { scope: trashScope, path: trashPath }
      await versions.moveWithHistory(owner, active, trash, () => fs.rename(activePath, trashPath))
      const trashHistory = path.join(nativeStore, 'trash', 'native-dated.txt')
      await expect(fs.readFile(path.join(trashHistory, 'node.json'), 'utf8')).resolves.toBe(initialNode)
      await expect(fs.stat(initialWrite.target.historyPath)).rejects.toMatchObject({ code: 'ENOENT' })

      await versions.moveWithHistory(owner, trash, active, () => fs.rename(trashPath, activePath))
      await expect(fs.readFile(path.join(initialWrite.target.historyPath, 'node.json'), 'utf8')).resolves.toBe(initialNode)
      await expect(fs.stat(trashHistory)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      filesConfig.usersPath = usersPath
    }
  })
})
