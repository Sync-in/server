import { createMock } from '@golevelup/ts-vitest'
import { Test } from '@nestjs/testing'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ACTION } from '../../../../common/constants.js'
import { configuration } from '../../../../configuration/config.environment.js'
import { Cache } from '../../../../infrastructure/cache/cache.service.js'
import { SharesQueries } from '../../../shares/services/shares-queries.service.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { SpaceModel } from '../../../spaces/models/space.model.js'
import { SpacesManager } from '../../../spaces/services/spaces-manager.service.js'
import { SpacesQueries } from '../../../spaces/services/spaces-queries.service.js'
import { UserModel } from '../../../users/models/user.model.js'
import { UsersQueries } from '../../../users/services/users-queries.service.js'
import { CACHE_QUOTA_TTL } from '../../core/constants/cache.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import { FileEvent } from '../../core/events/file-events.js'
import type { FileMoveCopyObserver } from '../../core/interfaces/copy-move-file.interface.js'
import { FilesScheduler } from '../../scheduler/files-scheduler.service.js'
import { genQuotaCacheKey } from '../../quota/utils/quota.js'
import {
  FILE_VERSION_ABANDONED_GRACE_MS,
  FILE_VERSION_CACHE_PREFIX,
  FILE_VERSION_CACHE_TTL,
  FILE_VERSION_DETACHED_NAME,
  FILE_VERSION_HISTORY_CHANGED,
  FILE_VERSION_INACTIVE_HISTORY_AGE_MS,
  FILE_VERSION_MOVE_DIRECTORY,
  FILES_VERSIONS_DIRECTORY,
  FILES_VERSIONS_NATIVE_DIRECTORY
} from '../constants/versions.js'
import type { FileVersionIncomingFile, FileVersionNode } from '../interfaces/file-version.interface.js'
import { FilesVersionMaintenance } from './files-version-maintenance.service.js'
import { FilesVersionStore } from './files-version-store.service.js'
import { FilesVersions } from './files-versions.service.js'

describe(FilesVersionStore.name, () => {
  const user = { id: '1', login: 'alice', fullName: 'Alice', email: 'alice@example.test' } as UserModel
  const shareExternalId = '1'
  const { spacesPath } = configuration.applications.files
  const { enabled, minFreeSpace, retention } = configuration.applications.files.versions
  const historyChanged = { status: 409, response: { message: 'The revision history changed during deletion', code: FILE_VERSION_HISTORY_CHANGED } }
  const cache = { set: vi.fn(), keys: vi.fn(), get: vi.fn(), compareAndSwap: vi.fn() }
  const sharesQueries = { sharesQuotaExternalPaths: vi.fn() }
  const spacesQueries = { spacesQuotaPaths: vi.fn() }
  let root: string
  let filePath: string
  let space: SpaceEnv
  let store: FilesVersionStore
  let versions: FilesVersions
  let scheduler: FilesScheduler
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
    cache.compareAndSwap.mockReset().mockResolvedValue(true)
    sharesQueries.sharesQuotaExternalPaths.mockReset().mockResolvedValue([])
    spacesQueries.spacesQuotaPaths.mockReset().mockResolvedValue([])
    const module = await Test.createTestingModule({
      providers: [
        FilesVersionStore,
        FilesVersions,
        { provide: UsersQueries, useValue: { selectUsers: vi.fn().mockResolvedValue([]) } },
        { provide: SpacesQueries, useValue: spacesQueries },
        { provide: SpacesManager, useValue: createMock<SpacesManager>() },
        { provide: SharesQueries, useValue: sharesQueries },
        { provide: Cache, useValue: cache }
      ]
    }).compile()
    module.useLogger(['fatal'])
    store = module.get(FilesVersionStore)
    versions = module.get(FilesVersions)
    scheduler = new FilesScheduler(
      {} as ConstructorParameters<typeof FilesScheduler>[0],
      module.get(Cache),
      createMock(),
      createMock(),
      createMock(),
      module.get(SpacesQueries),
      module.get(SharesQueries),
      createMock(),
      new FilesVersionMaintenance(module.get(Cache), store, module.get(UsersQueries), module.get(SpacesQueries), module.get(SharesQueries))
    )
    filePath = path.join(root, 'file.txt')
    space = {
      id: shareExternalId,
      inSharesRepository: true,
      realPath: filePath,
      dbFile: { shareExternalId },
      root: { externalPath: root },
      versionsEnabled: true,
      willExceedQuota: () => false
    } as unknown as SpaceEnv
    storeRoot = path.join(root, FILES_VERSIONS_DIRECTORY)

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

  it('uses the capture author only for the first unattributed revision after a timestamp change', async () => {
    await fs.utimes(filePath, 1, 1)
    const overwrite = await store.prepareWrite(user, space, filePath)
    if (!overwrite?.publishedRevision) throw new Error('Revision was not published')
    const { revisionId } = overwrite.publishedRevision.revision
    expect(overwrite.publishedRevision.revision.author).toBeNull()
    await store.setRevisionName(user, space, revisionId, 'Before overwrite')
    await fs.writeFile(filePath, 'new')
    await expect(store.recordWrite(overwrite, user)).resolves.toBe(true)

    const revisionDirectory = path.join(historyPath, 'revisions', revisionId)
    const revision = JSON.parse(await fs.readFile(path.join(revisionDirectory, 'revision.json'), 'utf8'))
    expect(revision).toMatchObject({ lineageId: originalNode.lineageId, author: { login: user.login }, writtenAt: null, name: 'Before overwrite' })
    expect(revision.fingerprint.size).toBe(3)
    expect(revision).not.toHaveProperty('size')
    expect(JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8'))).toMatchObject({ lineageId: originalNode.lineageId })
    await expect(fs.readFile(path.join(revisionDirectory, 'content'), 'utf8')).resolves.toBe('old')

    await fs.utimes(filePath, 2, 2)
    const next = await store.prepareWrite(user, space, filePath)
    if (!next?.publishedRevision) throw new Error('Second revision was not published')
    await fs.writeFile(filePath, 'newer')
    await expect(store.recordWrite(next, user)).resolves.toBe(true)
    const nextManifest = path.join(historyPath, 'revisions', next.publishedRevision.revision.revisionId, 'revision.json')
    expect(JSON.parse(await fs.readFile(nextManifest, 'utf8'))).toMatchObject({ author: null, writtenAt: null })
  })

  it('detaches a malformed node and publishes the overwrite in a new lineage', async () => {
    const malformedNode = '{'
    await fs.writeFile(path.join(historyPath, 'node.json'), malformedNode)
    const overwrite = await store.prepareWrite(user, space, filePath)
    if (!overwrite?.publishedRevision) throw new Error('Revision was not published')
    const { revisionId, lineageId } = overwrite.publishedRevision.revision
    expect(lineageId).not.toBe(originalNode.lineageId)
    expect(overwrite.publishedRevision.revision).toMatchObject({ author: null, writtenAt: null })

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

  it.each([true, false])('keeps the previous file available after an interrupted overwrite (tracked: %s)', async (tracked) => {
    if (!tracked) {
      await fs.unlink(path.join(historyPath, 'node.json'))
      await fs.rmdir(historyPath)
    }
    const stagedPath = path.join(root, 'staged.txt')
    await fs.writeFile(stagedPath, 'new content')
    const write = await store.prepareWrite(user, space, filePath, stagedPath)
    if (!write?.publishedRevision) throw new Error('Previous content was not archived')
    const { revisionId } = write.publishedRevision.revision
    await fs.rename(stagedPath, filePath)

    // Simulate stopping after the replacement and before recording its metadata.
    const restarted = new FilesVersionStore(cache as unknown as Cache)
    const revision = await restarted.revisionContent(user, space, revisionId)
    await expect(fs.readFile(revision.path, 'utf8')).resolves.toBe('old')
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('new content')
    await expect(fs.readdir(path.join(storeRoot, 'pending'))).resolves.toEqual([])
    const node = JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8')) as FileVersionNode
    expect(node.fingerprint).toEqual(originalNode.fingerprint)
    expect(node.author).toEqual(tracked ? originalNode.author : null)
  })

  it('does not recreate a history detached by maintenance while preparing an overwrite', async () => {
    const now = Date.now()
    const inactiveSince = new Date(now - FILE_VERSION_INACTIVE_HISTORY_AGE_MS - 1000)
    await fs.utimes(path.join(historyPath, 'node.json'), inactiveSince, inactiveSince)
    const revisions = path.join(historyPath, 'revisions')
    const mkdir = fs.mkdir.bind(fs)
    const preparePublication = vi.spyOn(fs, 'mkdir').mockImplementation(async (directory, options) => {
      if (directory === revisions) {
        await store.pruneRepository({ type: 'external', externalPath: root, relativePath: '' }, new Set(), now)
      }
      return mkdir(directory, options)
    })
    try {
      const write = await store.prepareWrite(user, space, filePath)
      expect(write).toBeDefined()
      expect(write?.publishedRevision).toBeUndefined()
      expect(preparePublication).toHaveBeenCalledWith(revisions, expect.anything())
    } finally {
      preparePublication.mockRestore()
    }

    await expect(fs.stat(historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readdir(path.join(storeRoot, 'pending'))).resolves.toEqual([])
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('old')
  })

  it.each([
    { available: 3, availableAfter: 3, content: 'next', archived: false },
    { available: 5, availableAfter: 2, content: 'next', archived: false },
    { available: 2, availableAfter: 2, content: 'go', archived: true }
  ])(
    'checks in-place write capacity with $available bytes before staging and $availableAfter after',
    async ({ available, availableAfter, content, archived }) => {
      const stats = {
        type: 0,
        bsize: 1,
        frsize: 1,
        blocks: 10,
        bfree: available,
        bavail: available,
        files: 10,
        ffree: 10
      }
      const statfs = vi
        .spyOn(fs, 'statfs')
        .mockResolvedValueOnce(stats)
        .mockResolvedValue({ ...stats, bfree: availableAfter, bavail: availableAfter })
      try {
        const incoming: FileVersionIncomingFile = archived ? { size: Buffer.byteLength(content) } : { path: path.join(root, 'incoming.txt') }
        if ('path' in incoming) await fs.writeFile(incoming.path, content)
        const location = await versions.writeInPlace(
          user,
          space,
          async () => {
            if (!archived && available >= Buffer.byteLength(content)) {
              await expect(fs.readdir(path.join(storeRoot, 'pending'))).resolves.toEqual([])
            }
            await fs.writeFile(filePath, content)
          },
          incoming
        )
        await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(content)
        const revisions = path.join(historyPath, 'revisions')
        if (archived) {
          expect(location).toBeDefined()
          const [revision] = await fs.readdir(revisions)
          await expect(fs.readFile(path.join(revisions, revision, 'content'), 'utf8')).resolves.toBe('old')
        } else {
          expect(location).toBeUndefined()
          await expect(fs.stat(revisions)).rejects.toMatchObject({ code: 'ENOENT' })
          if (available < Buffer.byteLength(content)) {
            await expect(fs.stat(path.join(storeRoot, 'pending'))).rejects.toMatchObject({ code: 'ENOENT' })
          }
        }
      } finally {
        statfs.mockRestore()
      }
    }
  )

  it('archives an editor save and emits the update with its version target', async () => {
    const stagedPath = path.join(root, 'editor-save.txt')
    const originalInode = (await fs.stat(filePath)).ino
    await fs.writeFile(stagedPath, 'edited content')
    const emit = vi.spyOn(FileEvent, 'emit').mockReturnValue(true)
    try {
      await versions.saveEditorFile(user, space, stagedPath)

      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('edited content')
      expect((await fs.stat(filePath)).ino).toBe(originalInode)
      const [revision] = await fs.readdir(path.join(historyPath, 'revisions'))
      await expect(fs.readFile(path.join(historyPath, 'revisions', revision, 'content'), 'utf8')).resolves.toBe('old')
      expect(emit).toHaveBeenCalledExactlyOnceWith('event', {
        user,
        space,
        action: ACTION.UPDATE,
        rPath: filePath,
        source: 'editor',
        versionTarget: { type: 'external', externalPath: root, relativePath: 'file.txt' }
      })
    } finally {
      emit.mockRestore()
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
      await expect(fs.readdir(path.join(historyPath, 'revisions'))).resolves.toEqual([])
      expect(cache.set).not.toHaveBeenCalled()
    }
    await expect(fs.readdir(path.join(storeRoot, 'pending'))).resolves.toEqual([])
  })

  it.each(['intact', 'removed', 'partial'])('handles a failed staged overwrite with a %s destination', async (destination) => {
    const stagedPath = path.join(root, 'staged.txt')
    await fs.writeFile(stagedPath, 'new')
    const overwrite = await versions.prepareWrite(user, space, filePath, stagedPath)
    if (!overwrite?.publishedRevision) throw new Error('Revision was not published')
    const archivedContent = path.join(overwrite.publishedRevision.directory, 'content')

    if (destination !== 'intact') await fs.unlink(filePath)
    if (destination === 'partial') await fs.writeFile(filePath, 'partial upload')
    await versions.recordFailedWrite(overwrite)

    if (destination === 'intact') {
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('old')
      await expect(fs.stat(archivedContent)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readdir(path.join(historyPath, 'revisions'))).resolves.toEqual([])
      expect(cache.set).not.toHaveBeenCalled()
    } else {
      await expect(fs.readFile(archivedContent, 'utf8')).resolves.toBe('old')
      expect(cache.set).toHaveBeenCalledTimes(2)
      expect(cache.set).toHaveBeenCalledWith(genQuotaCacheKey(shareExternalId, FILE_REPOSITORY.SHARE, true), true, CACHE_QUOTA_TTL)
    }
    await expect(fs.readdir(path.join(storeRoot, 'pending'))).resolves.toEqual([])
  })

  it('deletes only the selected revision, even when it is named and newest', async () => {
    const [older, selected] = await createRevisions(historyPath, originalNode, 2)
    await store.setRevisionName(user, space, selected, 'Keep for review')

    await expect(store.deleteRevision(user, space, selected)).resolves.toBeUndefined()

    const revisions = await store.listRevisions(user, space, 25)
    expect(revisions.map(({ revisionId }) => revisionId)).toEqual([older])
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('old')
    await expect(fs.readdir(path.join(storeRoot, 'detached'))).resolves.toEqual([])
    expect(cache.set).toHaveBeenCalledExactlyOnceWith(genQuotaCacheKey(shareExternalId, FILE_REPOSITORY.SHARE, true), true, CACHE_QUOTA_TTL)
    await expect(store.deleteRevision(user, space, selected)).rejects.toMatchObject({ status: 404 })
  })

  it('keeps revisions when bulk deletion encounters a busy history lock', async () => {
    const [revisionId] = await createRevisions(historyPath, originalNode, 1)
    cache.compareAndSwap.mockResolvedValueOnce(false)

    await expect(store.deleteAllRevisions(user, space, revisionId)).rejects.toMatchObject({
      status: 409,
      response: { message: 'The revision history is busy' }
    })

    await expect(store.revisionContent(user, space, revisionId)).resolves.toMatchObject({ size: originalNode.fingerprint.size })
    expect(cache.set).not.toHaveBeenCalled()
  })

  it('clears all published archives and preserves the live file and its metadata', async () => {
    const [named, damaged] = await createRevisions(historyPath, originalNode, 3)
    await store.setRevisionName(user, space, named, 'Keep for review')
    await fs.unlink(path.join(historyPath, 'revisions', damaged, 'content'))
    await fs.mkdir(path.join(historyPath, 'revisions', 'unrelated'))

    await expect(store.deleteAllRevisions(user, space, named)).resolves.toBeUndefined()
    await expect(store.deleteAllRevisions(user, space, named)).rejects.toMatchObject(historyChanged)

    await expect(store.listRevisions(user, space, 25)).resolves.toEqual([])
    await expect(fs.readdir(path.join(historyPath, 'revisions'))).resolves.toEqual(['unrelated'])
    await expect(fs.readdir(path.join(storeRoot, 'detached'))).resolves.toEqual([])
    await expect(fs.readFile(path.join(historyPath, 'node.json'), 'utf8')).resolves.toBe(JSON.stringify(originalNode))
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('old')
    expect(cache.set).toHaveBeenCalledExactlyOnceWith(genQuotaCacheKey(shareExternalId, FILE_REPOSITORY.SHARE, true), true, CACHE_QUOTA_TTL)
  })

  it('rejects a stale bulk deletion even if the old revision ID exists under a different lineage', async () => {
    const [, , expectedRevisionId] = await createRevisions(historyPath, originalNode, 3)
    const previousHistory = path.join(root, 'previous-history')
    await fs.rename(historyPath, previousHistory)
    await expect(store.deleteAllRevisions(user, space, expectedRevisionId)).rejects.toMatchObject(historyChanged)
    expect(cache.compareAndSwap).not.toHaveBeenCalled()

    const newNode = { ...originalNode, lineageId: 'replacement-lineage' }
    const replacementRevisions = await createRevisions(historyPath, newNode, 2)
    await fs.writeFile(path.join(historyPath, 'node.json'), JSON.stringify(newNode))
    const revisionsPath = path.join(historyPath, 'revisions')
    // An ID-shaped directory alone does not establish that its manifest belongs to the active history.
    await fs.cp(path.join(previousHistory, 'revisions', expectedRevisionId), path.join(revisionsPath, expectedRevisionId), { recursive: true })
    replacementRevisions.push(expectedRevisionId)

    await expect(store.deleteAllRevisions(user, space, expectedRevisionId)).rejects.toMatchObject(historyChanged)
    expect((await fs.readdir(revisionsPath)).sort()).toEqual(replacementRevisions)
    expect(cache.set).not.toHaveBeenCalled()
  })

  it('keeps a revision published after a bulk deletion selects its archives', async () => {
    const [existingRevision] = await createRevisions(historyPath, originalNode, 2)
    let revisionId: string | undefined
    const rename = fs.rename.bind(fs)
    const firstDetach = vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      // The first detachment happens after the purge has selected its revisions.
      const write = await store.prepareWrite(user, space, filePath)
      if (!write?.publishedRevision) throw new Error('Revision was not published')
      revisionId = write.publishedRevision.revision.revisionId
      await fs.writeFile(filePath, 'new content')
      await expect(store.recordWrite(write, user)).resolves.toBe(true)
      await rename(from, to)
    })
    try {
      await expect(store.deleteAllRevisions(user, space, existingRevision)).resolves.toBeUndefined()
    } finally {
      firstDetach.mockRestore()
    }

    const revisions = await store.listRevisions(user, space, 25)
    expect(revisions.map((revision) => revision.revisionId)).toEqual([revisionId])
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('new content')
  })

  it('keeps remaining archives retriable if a bulk purge reports that the history changed', async () => {
    const [remaining, removed] = await createRevisions(historyPath, originalNode, 2)
    const rename = fs.rename.bind(fs)
    const detachError = Object.assign(new Error('Cannot detach revision'), { code: 'ENOENT' })
    const detach = vi.spyOn(fs, 'rename').mockImplementationOnce(rename).mockRejectedValueOnce(detachError)
    try {
      await expect(store.deleteAllRevisions(user, space, removed)).rejects.toMatchObject(historyChanged)
    } finally {
      detach.mockRestore()
    }

    await expect(fs.readdir(path.join(storeRoot, 'detached'))).resolves.toEqual([])
    await expect(fs.readdir(path.join(historyPath, 'revisions'))).resolves.toEqual([remaining])
    expect(cache.set).toHaveBeenCalledExactlyOnceWith(genQuotaCacheKey(shareExternalId, FILE_REPOSITORY.SHARE, true), true, CACHE_QUOTA_TTL)

    await expect(store.deleteAllRevisions(user, space, remaining)).resolves.toBeUndefined()
    await expect(store.listRevisions(user, space, 25)).resolves.toEqual([])
  })

  it('keeps the tracked author and write time after deleting the last revision and running daily cleanup', async () => {
    const [revisionId] = await createRevisions(historyPath, originalNode, 1)
    const actor = new UserModel({ id: '2', login: 'bob', firstName: 'Bob', email: 'bob@example.test' })
    const nodePath = path.join(historyPath, 'node.json')

    await store.deleteRevision(actor, space, revisionId)
    await expect(store.listRevisions(actor, space, 25)).resolves.toEqual([])
    await expect(fs.readFile(nodePath, 'utf8')).resolves.toBe(JSON.stringify(originalNode))
    await store.pruneRepository(
      { type: 'external', externalPath: root, relativePath: '' },
      new Set(),
      Date.now() + 2 * FILE_VERSION_ABANDONED_GRACE_MS
    )
    await expect(fs.readFile(nodePath, 'utf8')).resolves.toBe(JSON.stringify(originalNode))
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('old')

    const write = await store.prepareWrite(actor, space, filePath)
    if (!write) throw new Error('Overwrite was not tracked')
    await fs.writeFile(filePath, 'new content')
    await expect(store.recordWrite(write, actor)).resolves.toBe(true)

    const node = JSON.parse(await fs.readFile(nodePath, 'utf8')) as FileVersionNode
    expect(node).toMatchObject({ lineageId: originalNode.lineageId, author: { login: actor.login } })
    const [captured] = await store.listRevisions(actor, space, 25)
    expect(captured).toMatchObject({ author: originalNode.author, writtenAt: originalNode.writtenAt })
    const content = await store.revisionContent(actor, space, captured.revisionId)
    await expect(fs.readFile(content.path, 'utf8')).resolves.toBe('old')
  })

  it('archives an overwrite when history cache locking is unavailable', async () => {
    cache.compareAndSwap.mockRejectedValue(new Error('Cache unavailable'))
    const write = await store.prepareWrite(user, space, filePath)
    if (!write?.publishedRevision) throw new Error('Revision was not published')
    await expect(store.revisionContent(user, space, write.publishedRevision.revision.revisionId)).resolves.toMatchObject({ size: 3 })
    await fs.writeFile(filePath, 'new content')

    await expect(store.recordWrite(write, user)).resolves.toBe(true)
    expect(cache.compareAndSwap).not.toHaveBeenCalled()
  })

  it.each([false, true])('expires old tracking metadata and empty mirror parents (empty revisions directory: %s)', async (hasRevisionDir) => {
    const sourcePath = path.join(root, 'notes', 'nested', 'tracked.txt')
    await fs.mkdir(path.dirname(sourcePath), { recursive: true })
    const creation = await store.prepareWrite(user, space, sourcePath)
    if (!creation) throw new Error('Creation was not tracked')
    await fs.writeFile(sourcePath, 'old')
    await store.recordWrite(creation, user)
    if (hasRevisionDir) await fs.mkdir(path.join(creation.target.historyPath, 'revisions'))
    const nodePath = path.join(creation.target.historyPath, 'node.json')
    const nodeMtime = (await fs.stat(nodePath)).mtimeMs
    const repository = { type: 'external' as const, externalPath: root, relativePath: '' }

    await store.pruneRepository(repository, new Set(), nodeMtime + FILE_VERSION_INACTIVE_HISTORY_AGE_MS - 1)
    await expect(fs.stat(nodePath)).resolves.toBeDefined()

    await store.pruneRepository(repository, new Set(), nodeMtime + FILE_VERSION_INACTIVE_HISTORY_AGE_MS)
    await expect(fs.stat(path.join(storeRoot, 'active', 'notes'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(sourcePath, 'utf8')).resolves.toBe('old')
  })

  it('keeps old tracking metadata when its history still contains a revision', async () => {
    const [revisionId] = await createRevisions(historyPath, originalNode, 1)
    const nodePath = path.join(historyPath, 'node.json')
    const now = (await fs.stat(nodePath)).mtimeMs + FILE_VERSION_INACTIVE_HISTORY_AGE_MS

    await store.pruneRepository({ type: 'external', externalPath: root, relativePath: '' }, new Set(), now)

    await expect(fs.readFile(nodePath, 'utf8')).resolves.toBe(JSON.stringify(originalNode))
    await expect(store.revisionContent(user, space, revisionId)).resolves.toBeDefined()
  })

  it('removes an abandoned empty history for a live file after the grace period', async () => {
    await fs.unlink(path.join(historyPath, 'node.json'))
    const repository = { type: 'external' as const, externalPath: root, relativePath: '' }
    const now = Date.now()

    await store.pruneRepository(repository, new Set(), now)
    await expect(fs.readdir(historyPath)).resolves.toEqual([])

    const source = await store.target(user, space, filePath)
    const destination = await store.target(user, space, path.join(root, 'move-destination.txt'))
    if (!source || !destination) throw new Error('Missing move targets')
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing move history')
    const journal = await store.journalMove(move, destination)
    if (!journal) throw new Error('Missing move journal')
    const recentJournal = new Date(now + 2 * FILE_VERSION_ABANDONED_GRACE_MS)
    await fs.utimes(journal.path, recentJournal, recentJournal)

    await store.pruneRepository(repository, new Set(), recentJournal.getTime())
    await expect(fs.stat(journal.path)).resolves.toBeDefined()
    await expect(fs.readdir(historyPath)).resolves.toEqual([])

    await store.pruneRepository(repository, new Set(), recentJournal.getTime() + FILE_VERSION_ABANDONED_GRACE_MS)
    await expect(fs.stat(journal.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('old')
  })

  it('keeps a populated history moved into an inactive path while daily cleanup is preparing to detach it', async () => {
    const now = (await fs.stat(path.join(historyPath, 'node.json'))).mtimeMs + FILE_VERSION_INACTIVE_HISTORY_AGE_MS
    const replacement = path.join(root, 'replacement-history')
    const replacementNode = { ...originalNode, lineageId: 'replacement-lineage' }
    const [revisionId] = await createRevisions(replacement, replacementNode, 1)
    await fs.writeFile(path.join(replacement, 'node.json'), JSON.stringify(replacementNode))
    const detached = path.join(storeRoot, 'detached')
    const mkdir = fs.mkdir.bind(fs)
    const prepareDetach = vi.spyOn(fs, 'mkdir').mockImplementation(async (directory, options) => {
      if (directory === detached) {
        await fs.rename(historyPath, path.join(root, 'original-history'))
        await fs.rename(replacement, historyPath)
      }
      return mkdir(directory, options)
    })
    try {
      await store.pruneRepository({ type: 'external', externalPath: root, relativePath: '' }, new Set(), now)
      expect(prepareDetach).toHaveBeenCalledWith(detached, expect.anything())
    } finally {
      prepareDetach.mockRestore()
    }

    await expect(store.revisionContent(user, space, revisionId)).resolves.toBeDefined()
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

      expect(cache.compareAndSwap).toHaveBeenCalledWith({ key, expectedVersion: marker.version })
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

  it('purges invalid revisions after the grace period while keeping inaccessible and valid revisions', async () => {
    const revisionsPath = path.join(historyPath, 'revisions')
    const [valid, malformed, missing, truncated, nonRegular, inaccessible] = await createRevisions(historyPath, originalNode, 6)
    await fs.writeFile(path.join(revisionsPath, malformed, 'revision.json'), '{')
    await fs.unlink(path.join(revisionsPath, missing, 'content'))
    await fs.truncate(path.join(revisionsPath, truncated, 'content'), 0)
    await fs.unlink(path.join(revisionsPath, nonRegular, 'revision.json'))
    await fs.mkdir(path.join(revisionsPath, nonRegular, 'revision.json'))
    configuration.applications.files.versions.retention = { mode: 'limits', maxVersionsPerFile: 0, maxVersionAgeDays: 0 }

    expect((await store.listRevisions(user, space, 2)).map((revision) => revision.revisionId)).toEqual([inaccessible, valid])

    const repository = { type: 'external' as const, externalPath: root, relativePath: '' }
    const now = Date.now()
    await store.pruneRepository(repository, new Set(), now)
    expect(await fs.readdir(revisionsPath)).toHaveLength(6)

    const open = fs.open
    const inaccessibleManifest = path.join(revisionsPath, inaccessible, 'revision.json')
    const access = vi.spyOn(fs, 'open').mockImplementation((file, flags, mode) => {
      if (file === inaccessibleManifest) return Promise.reject(Object.assign(new Error('Revision access denied'), { code: 'EACCES' }))
      return open(file, flags, mode)
    })
    try {
      await expect(store.listRevisions(user, space, 1)).resolves.toMatchObject([{ revisionId: valid }])
      await store.pruneRepository(repository, new Set(), now + 2 * FILE_VERSION_ABANDONED_GRACE_MS)
    } finally {
      access.mockRestore()
    }

    expect((await fs.readdir(revisionsPath)).sort()).toEqual([valid, inaccessible])
  })

  it('continues retention without detaching orphans when the move journal directory is unreadable', async () => {
    const revisionsPath = path.join(historyPath, 'revisions')
    const revisions = await createRevisions(historyPath, originalNode, 2)
    const orphan = path.join(storeRoot, 'active', 'orphan.txt')
    const pending = path.join(storeRoot, 'pending', 'revision-old')
    await fs.mkdir(orphan)
    await fs.writeFile(path.join(orphan, 'node.json'), JSON.stringify(originalNode))
    await fs.mkdir(pending, { recursive: true })
    await fs.writeFile(path.join(storeRoot, FILE_VERSION_MOVE_DIRECTORY), 'not a directory')
    configuration.applications.files.versions.retention = { mode: 'limits', maxVersionsPerFile: 1, maxVersionAgeDays: 0 }

    const now = Date.now() + 2 * FILE_VERSION_ABANDONED_GRACE_MS
    await store.pruneRepository({ type: 'external', externalPath: root, relativePath: '' }, new Set(), now)

    await expect(fs.readdir(revisionsPath)).resolves.toEqual(revisions.slice(1))
    await expect(fs.stat(pending)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(orphan)).resolves.toBeDefined()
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
    if (!overwrite?.publishedRevision) throw new Error('Revision was not published')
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
    spacesQueries.spacesQuotaPaths.mockResolvedValue([{ id: '2', alias: 'team', externalPaths: [aliasPath] }])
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
    } finally {
      resolvePath.mockRestore()
      now.mockRestore()
    }

    sharesQueries.sharesQuotaExternalPaths.mockResolvedValue(bindings)
    await scheduler.pruneMarkedHistories()
    expect(cache.compareAndSwap).toHaveBeenCalledWith({ key, expectedVersion: marker.version })
    await expect(fs.readdir(revisionsPath)).resolves.toEqual([revisionNames[1]])
  })

  it('shares the same file history across a share and a space pointing to the same external directory', async () => {
    const aliasPath = path.join(root, 'alias')
    await fs.symlink(root, aliasPath, 'dir')
    const aliasFile = path.join(aliasPath, path.basename(filePath))
    const externalSpace = {
      ...space,
      id: '2',
      inSharesRepository: false,
      realPath: aliasFile,
      dbFile: { spaceId: '2', spaceExternalRootId: '3' },
      root: { ...space.root, externalPath: aliasPath }
    } as SpaceEnv

    const overwrite = await store.prepareWrite(user, externalSpace, aliasFile)
    if (!overwrite?.publishedRevision) throw new Error('Revision was not published')
    expect(overwrite.target.location).toEqual({ type: 'external', externalPath: root, relativePath: path.basename(filePath) })
    expect(overwrite.target.historyPath).toBe(historyPath)
    expect(overwrite.publishedRevision.revision.lineageId).toBe(originalNode.lineageId)

    await fs.writeFile(aliasFile, 'new')
    await expect(store.recordWrite(overwrite, user)).resolves.toBe(true)
    await expect(fs.readFile(path.join(historyPath, 'revisions', overwrite.publishedRevision.revision.revisionId, 'content'), 'utf8')).resolves.toBe(
      'old'
    )
  })

  it.each(['rename', 'copy'])('keeps the previous history and author after a controlled %s', async (operation) => {
    const source = await store.target(user, space, filePath)
    if (!source) throw new Error('Missing source target')
    const overwrite = await store.prepareWrite(user, space, filePath)
    if (!overwrite?.publishedRevision) throw new Error('Revision was not published')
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
    await expect(fs.readFile(path.join(revisionsPath, overwrite.publishedRevision.revision.revisionId, 'content'), 'utf8')).resolves.toBe('old')
    const next = await store.prepareWrite(user, space, destinationPath)
    expect(next?.publishedRevision?.revision).toMatchObject({ lineageId: originalNode.lineageId, author: originalNode.author })
  })

  it('archives and lists revisions through a symlink at the version store root', async () => {
    const relocatedRepository = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-in-relocated-versions-'))
    try {
      const relocatedStore = path.join(relocatedRepository, 'store')
      await fs.rename(storeRoot, relocatedStore)
      await fs.symlink(relocatedStore, storeRoot, 'dir')

      const overwrite = await store.prepareWrite(user, space, filePath)
      if (!overwrite?.publishedRevision) throw new Error('Revision was not published')
      const { revisionId } = overwrite.publishedRevision.revision
      await fs.writeFile(filePath, 'new')
      await expect(store.recordWrite(overwrite, user)).resolves.toBe(true)
      await expect(store.listRevisions(user, space, 25)).resolves.toMatchObject([{ revisionId }])
      await expect(
        fs.readFile(path.join(relocatedStore, 'active', path.basename(filePath), 'revisions', revisionId, 'content'), 'utf8')
      ).resolves.toBe('old')
    } finally {
      await fs.rm(relocatedRepository, { force: true, recursive: true })
    }
  })

  it('replays a repository-relative move after the native repository is renamed', async () => {
    const repository = { type: 'space', id: '9007199254740993', alias: 'original' } as const
    const source = store.resolveTarget({ ...repository, relativePath: 'file.txt' })
    const destination = store.resolveTarget({ ...repository, relativePath: 'file.txt', inTrash: true })
    if (!source || !destination) throw new Error('Missing native move targets')
    expect(source.location).toMatchObject({ id: repository.id })
    expect(source.quotaEventKey).toBe(genQuotaCacheKey(repository.id, FILE_REPOSITORY.SPACE, true))
    await fs.mkdir(path.dirname(source.sourcePath), { recursive: true })
    await fs.mkdir(path.dirname(destination.sourcePath), { recursive: true })
    await fs.writeFile(source.sourcePath, 'old')
    await fs.mkdir(source.historyPath, { recursive: true })
    await fs.writeFile(path.join(source.historyPath, 'node.json'), JSON.stringify(originalNode))
    const [revision] = await createRevisions(source.historyPath, originalNode, 1)
    const lstat = fs.lstat
    const signedInodes = vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      const stats = await lstat(file, options)
      if (typeof stats.ino === 'bigint' && stats.ino > 0n) stats.ino = -stats.ino
      return stats
    })
    try {
      const move = await store.prepareMove(source)
      const journal = move && (await store.journalMove(move, destination))
      if (!journal) throw new Error('Missing native move journal')
      const stored = JSON.parse(await fs.readFile(journal.path, 'utf8'))
      expect(stored.source).toEqual({ relativePath: 'file.txt' })
      expect(stored.destination).toEqual({ relativePath: 'file.txt', inTrash: true })
      expect(stored.fileIdentity.ino).toMatch(/^-/)

      await fs.rename(source.sourcePath, destination.sourcePath)
      await fs.rename(source.storeAnchor, SpaceModel.getHomePath('renamed'))
      const renamed = store.resolveTarget({ ...repository, id: '9007199254740994', alias: 'renamed', relativePath: 'file.txt', inTrash: true })
      if (!renamed) throw new Error('Missing renamed move target')
      await store.recoverMovesBeforeMutation(renamed)

      await expect(fs.readFile(renamed.sourcePath, 'utf8')).resolves.toBe('old')
      await expect(fs.stat(path.join(renamed.historyPath, 'revisions', revision, 'content'))).resolves.toBeDefined()
      await expect(fs.readdir(path.join(renamed.storeRoot, FILE_VERSION_MOVE_DIRECTORY))).resolves.toEqual([])
    } finally {
      signedInodes.mockRestore()
    }
  })

  it.each(['before', 'after', 'ambiguous'])('reconciles an interruption %s the file rename', async (interruption) => {
    const source = await store.target(user, space, filePath)
    const destinationPath = path.join(root, 'moved.txt')
    const destination = await store.target(user, space, destinationPath)
    if (!source || !destination) throw new Error('Missing move targets')
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing source history')
    const [revision] = await createRevisions(historyPath, originalNode, 1)
    const journal = await store.journalMove(move, destination)
    if (!journal) throw new Error('Missing move journal')
    if (interruption === 'after') await fs.rename(filePath, destinationPath)
    if (interruption === 'ambiguous') {
      await fs.rename(filePath, path.join(root, 'unrelated-path.txt'))
      await fs.writeFile(destinationPath, 'unrelated content')
    }

    const repository = { ...source.location, relativePath: '' }
    const restartedStore = new FilesVersionStore(cache as unknown as Cache)
    const now = Date.now()
    await restartedStore.pruneRepository(repository, new Set(), now)
    await restartedStore.pruneRepository(repository, new Set(), now)
    if (interruption === 'after') {
      await expect(fs.stat(journal.path)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.stat(historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.stat(path.join(destination.historyPath, 'revisions', revision, 'content'))).resolves.toBeDefined()
    } else {
      await expect(fs.stat(journal.path)).resolves.toBeDefined()
      await expect(fs.stat(path.join(historyPath, 'revisions', revision, 'content'))).resolves.toBeDefined()
      await expect(fs.stat(destination.historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    if (interruption === 'before') {
      await restartedStore.pruneRepository(repository, new Set(), now + FILE_VERSION_ABANDONED_GRACE_MS)
      await expect(fs.stat(journal.path)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('old')
      await expect(fs.stat(path.join(historyPath, 'revisions', revision, 'content'))).resolves.toBeDefined()
    }
    if (interruption === 'ambiguous') {
      await versions.createWithHistory(user, space, () => fs.writeFile(filePath, 'new file'))
      await expect(fs.stat(path.join(journal.path + '.history', 'revisions', revision, 'content'))).resolves.toBeDefined()
      await fs.rename(path.join(root, 'unrelated-path.txt'), destinationPath)
      await restartedStore.pruneRepository(repository, new Set(), now)
      await expect(fs.stat(path.join(destination.historyPath, 'revisions', revision, 'content'))).resolves.toBeDefined()
      await expect(fs.stat(journal.path)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it.each([false, true])('expires an ambiguous move after path reuse (replacement history: %s)', async (replacementHistory) => {
    const destinationPath = path.join(root, 'moved.txt')
    const source = await store.target(user, space, filePath)
    const destination = await store.target(user, space, destinationPath)
    if (!source || !destination) throw new Error('Missing move targets')
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing source history')
    const [revision] = await createRevisions(historyPath, originalNode, 1)
    const journal = await store.journalMove(move, destination)
    if (!journal) throw new Error('Missing move journal')
    await fs.rename(filePath, path.join(root, 'unrelated.txt'))
    await fs.writeFile(filePath, 'new source')
    await fs.writeFile(destinationPath, 'new destination')
    if (replacementHistory) {
      await fs.rename(historyPath, path.join(root, 'unrelated-history'))
      await fs.mkdir(historyPath)
      await fs.writeFile(path.join(historyPath, 'node.json'), JSON.stringify({ ...originalNode, lineageId: 'replacement-lineage' }))
    }

    const repository = { ...source.location, relativePath: '' }
    const now = Date.now()
    await store.pruneRepository(repository, new Set(), now)
    await expect(fs.stat(journal.path)).resolves.toBeDefined()
    await expect(fs.stat(historyPath)).resolves.toBeDefined()

    const detachedAt = now + FILE_VERSION_ABANDONED_GRACE_MS
    await store.pruneRepository(repository, new Set(), detachedAt)
    await expect(fs.stat(journal.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('new source')
    await expect(fs.readFile(destinationPath, 'utf8')).resolves.toBe('new destination')
    if (replacementHistory) {
      await expect(fs.readFile(path.join(historyPath, 'node.json'), 'utf8')).resolves.toContain('replacement-lineage')
    } else {
      await expect(fs.stat(historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
      const detached = path.join(storeRoot, 'detached')
      const [branch] = await fs.readdir(detached)
      await expect(fs.stat(path.join(detached, branch, 'revisions', revision, 'content'))).resolves.toBeDefined()
    }
  })

  it.each([false, true])('expires a move blocked by a different destination history (held: %s)', async (held) => {
    const destinationPath = path.join(root, 'moved.txt')
    const source = await store.target(user, space, filePath)
    const destination = await store.target(user, space, destinationPath)
    if (!source || !destination) throw new Error('Missing move targets')
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing source history')
    const [revision] = await createRevisions(historyPath, originalNode, 1)
    const journal = await store.journalMove(move, destination)
    if (!journal) throw new Error('Missing move journal')
    await fs.rename(filePath, destinationPath)
    const destinationNode = path.join(destination.historyPath, 'node.json')
    const replacement = JSON.stringify({ ...originalNode, lineageId: 'replacement-lineage' })
    await fs.mkdir(destination.historyPath)
    await fs.writeFile(destinationNode, replacement)
    if (held) await versions.createWithHistory(user, space, () => fs.writeFile(filePath, 'new source'))

    const originalHistory = held ? journal.path + '.history' : historyPath
    const repository = { ...source.location, relativePath: '' }
    const now = Date.now()
    await store.pruneRepository(repository, new Set(), now)
    await expect(fs.stat(journal.path)).resolves.toBeDefined()
    await expect(fs.stat(path.join(originalHistory, 'revisions', revision, 'content'))).resolves.toBeDefined()

    await store.pruneRepository(repository, new Set(), now + FILE_VERSION_ABANDONED_GRACE_MS)
    await expect(fs.stat(journal.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(originalHistory)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(destinationPath, 'utf8')).resolves.toBe('old')
    await expect(fs.readFile(destinationNode, 'utf8')).resolves.toBe(replacement)
    if (held) await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('new source')
    const detached = path.join(storeRoot, 'detached')
    const [branch] = await fs.readdir(detached)
    await expect(fs.stat(path.join(detached, branch, 'revisions', revision, 'content'))).resolves.toBeDefined()
  })

  it.each(['source', 'destination'])('expires a journal without its original history when the file is at the %s', async (location) => {
    const destinationPath = path.join(root, 'moved.txt')
    const source = await store.target(user, space, filePath)
    const destination = await store.target(user, space, destinationPath)
    if (!source || !destination) throw new Error('Missing move targets')
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing source history')
    const journal = await store.journalMove(move, destination)
    if (!journal) throw new Error('Missing move journal')
    if (location === 'destination') {
      await fs.rename(filePath, destinationPath)
      await fs.writeFile(filePath, 'new source')
    }
    await fs.rename(historyPath, path.join(root, 'unrelated-history'))
    const replacement = JSON.stringify({ ...originalNode, lineageId: 'replacement-lineage' })
    const replacementNode = path.join(historyPath, 'node.json')
    await fs.mkdir(historyPath)
    await fs.writeFile(replacementNode, replacement)

    const repository = { ...source.location, relativePath: '' }
    const now = Date.now()
    await store.pruneRepository(repository, new Set(), now)
    await expect(fs.stat(journal.path)).resolves.toBeDefined()

    await store.pruneRepository(repository, new Set(), now + FILE_VERSION_ABANDONED_GRACE_MS)
    await expect(fs.stat(journal.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(replacementNode, 'utf8')).resolves.toBe(replacement)
    const originalPath = location === 'destination' ? destinationPath : filePath
    await expect(fs.readFile(originalPath, 'utf8')).resolves.toBe('old')
    await expect(fs.stat(destination.historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('expires an ambiguous move when a destination ancestor has become a file', async () => {
    const ancestor = path.join(root, 'reused')
    const destinationPath = path.join(ancestor, 'child', 'moved.txt')
    const source = await store.target(user, space, filePath)
    const destination = await store.target(user, space, destinationPath)
    if (!source || !destination) throw new Error('Missing move targets')
    await fs.mkdir(path.dirname(destinationPath), { recursive: true })
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing source history')
    const journal = await store.journalMove(move, destination)
    if (!journal) throw new Error('Missing move journal')
    await fs.rename(filePath, path.join(root, 'unrelated.txt'))
    await fs.rm(ancestor, { recursive: true })
    await fs.writeFile(ancestor, 'new file')

    await store.pruneRepository({ ...source.location, relativePath: '' }, new Set(), Date.now() + FILE_VERSION_ABANDONED_GRACE_MS)
    await expect(fs.stat(journal.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(ancestor, 'utf8')).resolves.toBe('new file')
  })

  it('keeps an expired move journal while an endpoint is mounted on another device', async () => {
    const destinationPath = path.join(root, 'moved.txt')
    const source = await store.target(user, space, filePath)
    const destination = await store.target(user, space, destinationPath)
    if (!source || !destination) throw new Error('Missing move targets')
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing source history')
    const journal = await store.journalMove(move, destination)
    if (!journal) throw new Error('Missing move journal')
    await fs.rename(filePath, path.join(root, 'unrelated.txt'))
    await fs.writeFile(destinationPath, 'new destination')

    const repository = { ...source.location, relativePath: '' }
    const now = Date.now() + FILE_VERSION_ABANDONED_GRACE_MS
    const lstat = fs.lstat
    const mounted = vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      const stats = await lstat(file, options)
      if (file === destinationPath && typeof stats.dev === 'bigint') stats.dev += 1n
      return stats
    })
    try {
      await store.pruneRepository(repository, new Set(), now)
      await expect(fs.stat(journal.path)).resolves.toBeDefined()
      await expect(fs.stat(historyPath)).resolves.toBeDefined()
    } finally {
      mounted.mockRestore()
    }

    await store.pruneRepository(repository, new Set(), now)
    await expect(fs.stat(journal.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('detaches an abandoned held move and purges it after the detachment grace period', async () => {
    const source = await store.target(user, space, filePath)
    const destination = await store.target(user, space, path.join(root, 'missing-folder', 'moved.txt'))
    if (!source || !destination) throw new Error('Missing move targets')
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing source history')
    const journal = await store.journalMove(move, destination)
    if (!journal) throw new Error('Missing move journal')
    await fs.rename(filePath, path.join(root, 'unrelated.txt'))
    await versions.createWithHistory(user, space, () => fs.writeFile(filePath, 'new file'))
    const held = journal.path + '.history'
    const repository = { ...source.location, relativePath: '' }
    const now = Date.now()
    const oldTimestamp = BigInt(now - 2 * FILE_VERSION_ABANDONED_GRACE_MS)
    const lstat = fs.lstat
    const oldHistory = vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      const stats = await lstat(file, options)
      if (file === held && typeof stats.ctimeMs === 'bigint') {
        // Simulate a filesystem preserving the old history's timestamps after rename.
        stats.ctimeMs = oldTimestamp
        stats.mtimeMs = oldTimestamp
      }
      return stats
    })
    try {
      await store.pruneRepository(repository, new Set(), now)
      await expect(fs.stat(journal.path)).resolves.toBeDefined()
      await expect(fs.stat(held)).resolves.toBeDefined()
    } finally {
      oldHistory.mockRestore()
    }

    const detachedAt = now + 2 * FILE_VERSION_ABANDONED_GRACE_MS
    await store.pruneRepository(repository, new Set(), detachedAt)
    await expect(fs.stat(journal.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(held)).rejects.toMatchObject({ code: 'ENOENT' })
    const detached = path.join(storeRoot, 'detached')
    const [branch] = await fs.readdir(detached)
    await expect(fs.stat(path.join(detached, branch, 'node.json'))).resolves.toBeDefined()
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('new file')

    await store.pruneRepository(repository, new Set(), detachedAt + FILE_VERSION_ABANDONED_GRACE_MS)
    await expect(fs.readdir(detached)).resolves.toEqual([])
  })

  it('purges expired invalid journals, temporary manifests and unreferenced branches', async () => {
    const target = await store.target(user, space, filePath)
    if (!target) throw new Error('Missing version target')
    const [revision] = await createRevisions(historyPath, originalNode, 1)
    const revisionPath = path.join(historyPath, 'revisions', revision)
    const moves = path.join(storeRoot, FILE_VERSION_MOVE_DIRECTORY)
    await fs.mkdir(moves)
    const uuid = '11111111-1111-1111-1111-111111111111'
    const manifests = [
      path.join(historyPath, `.node-${uuid}.json`),
      path.join(revisionPath, `.revision-${uuid}.json`),
      path.join(moves, `.${uuid}-${uuid}.json`)
    ]
    for (const manifest of manifests) await fs.writeFile(manifest, '{')
    const abandoned = path.join(moves, `${uuid}.json.history`)
    const malformedJournal = path.join(moves, '22222222-2222-2222-2222-222222222222.json')
    const invalidIntent = path.join(moves, '33333333-3333-3333-3333-333333333333.json')
    const inaccessibleJournal = path.join(moves, '44444444-4444-4444-4444-444444444444.json')
    await fs.mkdir(abandoned)
    await fs.mkdir(malformedJournal + '.history')
    await fs.mkdir(inaccessibleJournal + '.history')
    await fs.writeFile(malformedJournal, '{')
    await fs.writeFile(invalidIntent, '{}')
    await fs.writeFile(inaccessibleJournal, '{}')
    const repository = { ...target.location, relativePath: '' }
    const now = Date.now()
    await store.pruneRepository(repository, new Set(), now)
    for (const manifest of manifests) await expect(fs.stat(manifest)).resolves.toBeDefined()
    await expect(fs.stat(abandoned)).resolves.toBeDefined()
    await expect(fs.stat(malformedJournal)).resolves.toBeDefined()
    await expect(fs.stat(invalidIntent)).resolves.toBeDefined()

    const open = fs.open
    const access = vi.spyOn(fs, 'open').mockImplementation((file, flags, mode) => {
      if (file === inaccessibleJournal) return Promise.reject(Object.assign(new Error('Journal I/O error'), { code: 'EIO' }))
      return open(file, flags, mode)
    })
    try {
      await store.pruneRepository(repository, new Set(), now + 2 * FILE_VERSION_ABANDONED_GRACE_MS)
    } finally {
      access.mockRestore()
    }
    for (const manifest of manifests) await expect(fs.stat(manifest)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(abandoned)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(malformedJournal)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(malformedJournal + '.history')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(invalidIntent)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(inaccessibleJournal)).resolves.toBeDefined()
    await expect(fs.stat(inaccessibleJournal + '.history')).resolves.toBeDefined()
    await expect(fs.stat(path.join(historyPath, 'node.json'))).resolves.toBeDefined()
    await expect(fs.stat(path.join(revisionPath, 'revision.json'))).resolves.toBeDefined()
  })

  it('leaves sibling histories in place when deleting a child of a folder with an unpublished move', async () => {
    const sourcePath = path.join(root, 'folder')
    const source = await store.target(user, space, sourcePath)
    const destination = await store.target(user, space, path.join(root, 'moved'))
    if (!source || !destination) throw new Error('Missing folder move targets')
    await fs.mkdir(sourcePath)
    for (const name of ['removed.txt', 'sibling.txt']) {
      await fs.writeFile(path.join(sourcePath, name), 'old')
      const childHistory = path.join(source.historyPath, name)
      await fs.mkdir(childHistory, { recursive: true })
      await fs.writeFile(path.join(childHistory, 'node.json'), JSON.stringify(originalNode))
    }
    const [revision] = await createRevisions(path.join(source.historyPath, 'sibling.txt'), originalNode, 1)
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing folder history')
    const journal = await store.journalMove(move, destination)
    if (!journal) throw new Error('Missing move journal')

    const removedPath = path.join(sourcePath, 'removed.txt')
    await versions.removeWithHistory({ user, space: { ...space, realPath: removedPath } as SpaceEnv }, () => fs.unlink(removedPath))

    await expect(fs.stat(path.join(source.historyPath, 'removed.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(path.join(source.historyPath, 'sibling.txt', 'revisions', revision, 'content'))).resolves.toBeDefined()
    await expect(fs.stat(journal.path + '.history')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reattaches a pending move before recreating its source, even with another unreadable journal', async () => {
    const source = await store.target(user, space, filePath)
    const destinationPath = path.join(root, 'moved.txt')
    const destination = await store.target(user, space, destinationPath)
    if (!source || !destination) throw new Error('Missing move targets')
    const move = await store.prepareMove(source)
    if (!move) throw new Error('Missing source history')
    const journal = await store.journalMove(move, destination)
    if (!journal) throw new Error('Missing move journal')
    await fs.writeFile(path.join(path.dirname(journal.path), '00000000-0000-0000-0000-000000000000.json'), '{')
    await fs.rename(filePath, destinationPath)

    await versions.createWithHistory(user, space, () => fs.writeFile(filePath, 'new file'))
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('new file')
    await expect(fs.stat(source.historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(path.join(destination.historyPath, 'node.json'), 'utf8')).resolves.toContain(originalNode.lineageId)
    await expect(fs.stat(journal.path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('moves a folder history intact when one child manifest is malformed', async () => {
    const sourcePath = path.join(root, 'folder')
    const destinationPath = path.join(root, 'moved')
    const source = await store.target(user, space, sourcePath)
    const destination = await store.target(user, space, destinationPath)
    if (!source || !destination) throw new Error('Missing move targets')
    await fs.mkdir(sourcePath)
    await fs.rename(filePath, path.join(sourcePath, 'valid.txt'))
    await fs.mkdir(source.historyPath)
    await fs.rename(historyPath, path.join(source.historyPath, 'valid.txt'))
    await fs.writeFile(path.join(sourcePath, 'malformed.txt'), 'content')
    await fs.mkdir(path.join(source.historyPath, 'malformed.txt'))
    await fs.writeFile(path.join(source.historyPath, 'malformed.txt', 'node.json'), '{')
    const [revision] = await createRevisions(path.join(source.historyPath, 'valid.txt'), originalNode, 1)

    await versions.moveWithHistory(user, { scope: space, path: sourcePath }, { scope: space, path: destinationPath }, () =>
      fs.rename(sourcePath, destinationPath)
    )
    await expect(fs.readdir(path.join(storeRoot, FILE_VERSION_MOVE_DIRECTORY))).resolves.toEqual([])
    await expect(fs.stat(path.join(destination.historyPath, 'valid.txt', 'revisions', revision, 'content'))).resolves.toBeDefined()
    await expect(fs.readFile(path.join(destination.historyPath, 'malformed.txt', 'node.json'), 'utf8')).resolves.toBe('{')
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
      if (!overwrite?.publishedRevision) throw new Error('Revision was not published')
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

  it('keeps a new destination history when another request replays the original move', async () => {
    const destinationPath = path.join(root, 'moved.txt')
    const destination = await store.target(user, space, destinationPath)
    if (!destination) throw new Error('Missing move destination')

    const historyIdentity = store.historyIdentity.bind(store)
    let replayed = false
    const inspection = vi.spyOn(store, 'historyIdentity').mockImplementation(async (target) => {
      if (!replayed && target.historyPath === destination.historyPath) {
        replayed = true
        await store.recoverMovesBeforeMutation(destination)
        // A subsequent file gets its own branch while the original request is still in flight.
        await fs.unlink(destinationPath)
        const write = await store.prepareWrite(user, space, destinationPath)
        if (!write) throw new Error('Missing replacement write')
        await fs.writeFile(destinationPath, 'new destination')
        await store.recordWrite(write, user)
      }
      return historyIdentity(target)
    })
    try {
      await versions.moveWithHistory(user, { scope: space, path: filePath }, { scope: space, path: destinationPath }, () =>
        fs.rename(filePath, destinationPath)
      )
    } finally {
      inspection.mockRestore()
    }

    expect(replayed).toBe(true)
    const node = JSON.parse(await fs.readFile(path.join(destination.historyPath, 'node.json'), 'utf8')) as FileVersionNode
    expect(node.lineageId).not.toBe(originalNode.lineageId)
    await expect(fs.readFile(destinationPath, 'utf8')).resolves.toBe('new destination')
  })

  it('does not attach the history of a completed rename to a replacement file', async () => {
    const destinationPath = path.join(root, 'moved.txt')
    const destination = await store.target(user, space, destinationPath)
    if (!destination) throw new Error('Missing move destination')
    await createRevisions(historyPath, originalNode, 1)

    await versions.moveWithHistory(user, { scope: space, path: filePath }, { scope: space, path: destinationPath }, async () => {
      await fs.rename(filePath, destinationPath)
      await fs.rename(destinationPath, path.join(root, 'moved-aside.txt'))
      await fs.writeFile(destinationPath, 'new destination')
    })

    await expect(fs.stat(destination.historyPath)).rejects.toHaveProperty('code', 'ENOENT')
    await expect(fs.stat(historyPath)).resolves.toBeDefined()
    await expect(fs.readdir(path.join(storeRoot, FILE_VERSION_MOVE_DIRECTORY))).resolves.toHaveLength(1)

    await store.pruneRepository({ ...destination.location, relativePath: '' }, new Set(), Date.now() + 2 * FILE_VERSION_ABANDONED_GRACE_MS)
    await expect(fs.stat(historyPath)).rejects.toHaveProperty('code', 'ENOENT')
    await expect(fs.readdir(path.join(storeRoot, FILE_VERSION_MOVE_DIRECTORY))).resolves.toEqual([])
    await expect(fs.readFile(destinationPath, 'utf8')).resolves.toBe('new destination')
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
    await expect(store.moveHistory(move, trackedDestination.target)).resolves.toEqual([])
    const [detached] = await fs.readdir(path.join(storeRoot, 'detached'))
    expect(JSON.parse(await fs.readFile(path.join(storeRoot, 'detached', detached, 'node.json'), 'utf8'))).toEqual(replaced)
    expect(JSON.parse(await fs.readFile(path.join(trackedDestination.target.historyPath, 'node.json'), 'utf8'))).toEqual(originalNode)
  })

  it('keeps the branch with unknown attribution when a cross-volume copy changes mtime', async () => {
    const destinationPath = path.join(root, 'moved.txt')
    // The test uses one volume. A real copy across volumes cannot create an inode-based journal.
    const journal = vi.spyOn(store, 'journalMove').mockResolvedValueOnce(undefined)
    try {
      await versions.moveWithHistory(user, { scope: space, path: filePath }, { scope: space, path: destinationPath }, async () => {
        await fs.copyFile(filePath, destinationPath)
        await fs.utimes(destinationPath, 1, 1)
        await fs.unlink(filePath)
      })
    } finally {
      journal.mockRestore()
    }

    const next = await store.prepareWrite(user, space, destinationPath)
    expect(next?.publishedRevision?.revision).toMatchObject({ lineageId: originalNode.lineageId, author: null, writtenAt: null })
  })

  it.each(['rename', 'EXDEV'])('moves an external history to its space trash and back (%s)', async (moveMethod) => {
    const externalScope = {
      ...space,
      id: '11',
      alias: 'project',
      inFilesRepository: true,
      inSharesRepository: false,
      root: { ...space.root, id: '22', alias: 'archive', externalPath: root },
      dbFile: { ownerId: null, spaceId: '11', spaceExternalRootId: '22', shareExternalId: null, path: path.basename(filePath), inTrash: false }
    } as SpaceEnv
    const trashScope = {
      ownerId: null,
      spaceId: externalScope.id,
      spaceExternalRootId: null,
      shareExternalId: null,
      path: path.join('archive', externalScope.dbFile.path),
      inTrash: true
    }
    const trashPath = path.join(SpaceModel.getTrashPath(externalScope.alias), trashScope.path)
    const trashTarget = store.resolveTrashTarget(trashScope, trashPath)
    if (!trashTarget) throw new Error('Missing trash target')
    await fs.mkdir(path.dirname(trashPath), { recursive: true })
    const [revisionId] = await createRevisions(historyPath, originalNode, 1)

    const externalPending = path.join(storeRoot, 'pending')
    const trashPending = path.join(trashTarget.storeRoot, 'pending')
    const rename = fs.rename
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation((source, destination) => {
      if (
        moveMethod === 'EXDEV' &&
        typeof source === 'string' &&
        path.basename(source) === 'history' &&
        ((destination === trashTarget.historyPath && path.dirname(path.dirname(source)) === externalPending) ||
          (destination === historyPath && path.dirname(path.dirname(source)) === trashPending))
      ) {
        return Promise.reject(Object.assign(new Error('Cross-device rename'), { code: 'EXDEV' }))
      }
      return rename(source, destination)
    })
    const moveFile = async (source: string, destination: string, observeCopy?: FileMoveCopyObserver): Promise<void> => {
      if (moveMethod === 'EXDEV') {
        await fs.copyFile(source, destination)
        await observeCopy?.(destination)
        await fs.unlink(source)
      } else {
        await fs.rename(source, destination)
      }
    }

    const active = { scope: externalScope, path: filePath }
    const trash = { scope: trashScope, path: trashPath }
    try {
      await versions.moveWithHistory(user, active, trash, (observeCopy) => moveFile(filePath, trashPath, observeCopy))
      await expect(fs.readFile(trashPath, 'utf8')).resolves.toBe('old')
      await expect(fs.stat(historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readFile(path.join(trashTarget.historyPath, 'revisions', revisionId, 'content'))).resolves.toEqual(
        Buffer.alloc(originalNode.fingerprint.size)
      )

      await versions.moveWithHistory(user, trash, active, (observeCopy) => moveFile(trashPath, filePath, observeCopy))
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('old')
      await expect(fs.stat(trashTarget.historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(store.listRevisions(user, externalScope, 10)).resolves.toEqual([expect.objectContaining({ revisionId })])
      expect(JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8'))).toEqual(originalNode)
      expect(renameSpy).toHaveBeenCalledWith(expect.stringContaining(externalPending + path.sep), trashTarget.historyPath)
      expect(renameSpy).toHaveBeenCalledWith(expect.stringContaining(trashPending + path.sep), historyPath)
      await expect(fs.readdir(externalPending)).resolves.toEqual([])
      await expect(fs.readdir(trashPending)).resolves.toEqual([])
    } finally {
      renameSpy.mockRestore()
    }
  })

  it('cleans an interrupted external trash transfer without exposing its history at the reused path', async () => {
    const source = await store.target(user, space, filePath)
    const trashRelativePath = path.join('archive', path.basename(filePath))
    const trashPath = path.join(SpaceModel.getTrashPath('project'), trashRelativePath)
    const destination = store.resolveTrashTarget({ spaceId: '11', path: trashRelativePath, inTrash: true }, trashPath)
    if (!source || !destination) throw new Error('Missing external trash transfer target')
    await fs.mkdir(path.dirname(trashPath), { recursive: true })
    const [revisionId] = await createRevisions(historyPath, originalNode, 1)
    const move = await store.prepareRepositoryTransfer(source, destination)
    if (!move?.repositoryTransfer) throw new Error('Missing interrupted external trash transfer')
    const staging = path.dirname(move.source.historyPath)
    await fs.rename(filePath, trashPath)
    const partialCopy = path.join(destination.storeRoot, 'pending', 'revision-partial', 'history')
    await fs.mkdir(partialCopy, { recursive: true })
    await fs.writeFile(path.join(partialCopy, 'node.json'), JSON.stringify(originalNode))
    await expect(fs.stat(historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(path.join(move.source.historyPath, 'revisions', revisionId, 'content'))).resolves.toBeDefined()

    const replacement = await store.prepareWrite(user, space, filePath)
    if (!replacement) throw new Error('Replacement was not tracked')
    await fs.writeFile(filePath, 'replacement')
    await store.recordWrite(replacement, user)
    await expect(store.listRevisions(user, space, 10)).resolves.toEqual([])
    const replacementNode = JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8')) as FileVersionNode
    expect(replacementNode.lineageId).not.toBe(originalNode.lineageId)
    const replacementRevisions = await createRevisions(historyPath, replacementNode, 2)

    // Abandoned transfers still need cleanup when versioning is disabled.
    Object.assign(store, { enabled: false })
    configuration.applications.files.versions.retention = { mode: 'limits', maxVersionsPerFile: 1, maxVersionAgeDays: 0 }
    spacesQueries.spacesQuotaPaths.mockResolvedValue([{ id: '11', alias: 'project', externalPaths: [root] }])
    await scheduler.pruneRepositories()
    await expect(fs.stat(staging)).resolves.toBeDefined()
    await expect(fs.stat(partialCopy)).resolves.toBeDefined()

    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * FILE_VERSION_ABANDONED_GRACE_MS)
    try {
      await scheduler.pruneRepositories()
      await expect(fs.stat(staging)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.stat(path.dirname(partialCopy))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.stat(destination.historyPath)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('replacement')
      await expect(fs.readFile(trashPath, 'utf8')).resolves.toBe('old')
      expect(JSON.parse(await fs.readFile(path.join(historyPath, 'node.json'), 'utf8'))).toEqual(replacementNode)
      expect((await fs.readdir(path.join(historyPath, 'revisions'))).sort()).toEqual(replacementRevisions)
    } finally {
      now.mockRestore()
    }
  })

  it.each(['unchanged', 'new histories', 'replaced file'])('checks both identities after a cross-repository move (%s)', async (changed) => {
    const destinationRoot = path.join(root, 'other-repository')
    await fs.mkdir(destinationRoot)
    const destinationPath = path.join(destinationRoot, 'destination.txt')
    const destinationSpace = {
      ...space,
      id: '2',
      realPath: destinationPath,
      dbFile: { shareExternalId: '2' },
      root: { ...space.root, externalPath: destinationRoot }
    } as SpaceEnv
    const destination = await store.target(user, destinationSpace, destinationPath)
    if (!destination) throw new Error('Missing move destination')
    await fs.mkdir(destination.historyPath, { recursive: true })
    await fs.writeFile(path.join(destination.historyPath, 'node.json'), JSON.stringify(originalNode))
    const [revisionId] = await createRevisions(historyPath, originalNode, 1)

    await versions.moveWithHistory(user, { scope: space, path: filePath }, { scope: destinationSpace, path: destinationPath }, async () => {
      await fs.rename(filePath, destinationPath)
      if (changed === 'replaced file') {
        await fs.rename(destinationPath, path.join(destinationRoot, 'moved-aside.txt'))
        await fs.writeFile(destinationPath, 'new file')
      }
      if (changed !== 'new histories') return
      await fs.writeFile(filePath, 'replacement file')
      for (const branch of [historyPath, destination.historyPath]) {
        // The source is in pending and the obsolete destination was detached before publishing the file.
        await fs.mkdir(branch)
        await fs.writeFile(path.join(branch, 'node.json'), 'replacement history')
      }
    })

    if (changed === 'new histories') {
      for (const branch of [historyPath, destination.historyPath]) {
        await expect(fs.readFile(path.join(branch, 'node.json'), 'utf8')).resolves.toBe('replacement history')
      }
    }
    if (changed === 'replaced file') {
      await expect(fs.stat(destination.historyPath)).rejects.toHaveProperty('code', 'ENOENT')
    }
    if (changed !== 'unchanged') {
      const pending = path.join(storeRoot, 'pending')
      const [staging] = await fs.readdir(pending)
      await expect(fs.readFile(path.join(pending, staging, 'history', 'revisions', revisionId, 'content'))).resolves.toEqual(
        Buffer.alloc(originalNode.fingerprint.size)
      )
    } else {
      await expect(fs.stat(historyPath)).rejects.toHaveProperty('code', 'ENOENT')
      await expect(store.listRevisions(user, destinationSpace, 10)).resolves.toEqual([expect.objectContaining({ revisionId })])
      await expect(fs.readdir(path.join(storeRoot, 'pending'))).resolves.toEqual([])
    }
    await expect(fs.readFile(destinationPath, 'utf8')).resolves.toBe(changed === 'replaced file' ? 'new file' : 'old')
  })

  it('restores a folder across spaces and keeps the replaced folder history in its trash', async () => {
    const folder = 'folder'
    const sourcePath = path.join(SpaceModel.getTrashPath('project'), folder)
    const destinationPath = path.join(SpaceModel.getFilesPath('other-space'), folder)
    const replacedPath = path.join(SpaceModel.getTrashPath('other-space'), folder)
    const sourceScope = { spaceId: '11', path: folder, inTrash: true }
    const destinationScope = { id: '12', alias: 'other-space', dbFile: { spaceId: '12', path: folder, inTrash: false } } as SpaceEnv
    const replacedScope = { spaceId: '12', path: folder, inTrash: true }
    const source = store.resolveTrashTarget(sourceScope, sourcePath)
    const destination = await store.target(user, destinationScope, destinationPath)
    const replaced = store.resolveTrashTarget(replacedScope, replacedPath)
    if (!source || !destination || !replaced) throw new Error('Missing folder move targets')

    await fs.mkdir(sourcePath, { recursive: true })
    await fs.mkdir(source.historyPath, { recursive: true })
    await fs.rename(filePath, path.join(sourcePath, 'source.txt'))
    const sourceFileHistory = path.join(source.historyPath, 'source.txt')
    await fs.rename(historyPath, sourceFileHistory)
    const [revisionId] = await createRevisions(sourceFileHistory, originalNode, 1)

    await fs.mkdir(destinationPath, { recursive: true })
    await fs.mkdir(path.dirname(replacedPath), { recursive: true })
    await fs.writeFile(path.join(destinationPath, 'replaced.txt'), 'replaced')
    const replacedFileHistory = path.join(destination.historyPath, 'replaced.txt')
    await fs.mkdir(replacedFileHistory, { recursive: true })
    await fs.writeFile(path.join(replacedFileHistory, 'node.json'), JSON.stringify(originalNode))
    await createRevisions(replacedFileHistory, originalNode, 1)

    const rename = fs.rename
    const sourcePending = path.join(source.storeRoot, 'pending')
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation((from, to) => {
      if (typeof from === 'string' && from.startsWith(sourcePending + path.sep) && to === destination.historyPath) {
        return Promise.reject(Object.assign(new Error('Cross-device rename'), { code: 'EXDEV' }))
      }
      return rename(from, to)
    })
    const active = { scope: destinationScope, path: destinationPath }
    try {
      await versions.moveWithHistory(user, { scope: sourceScope, path: sourcePath }, active, async (observeCopy) => {
        // A task overwrite sends the occupied destination to its own trash before publishing the incoming folder.
        await versions.moveWithHistory(user, active, { scope: replacedScope, path: replacedPath }, () => fs.rename(destinationPath, replacedPath))
        const stagedPath = path.join(SpaceModel.getTmpPath(destinationScope.alias), folder)
        await fs.mkdir(path.dirname(stagedPath), { recursive: true })
        await fs.cp(sourcePath, stagedPath, { recursive: true })
        await observeCopy?.(stagedPath)
        await fs.rename(stagedPath, destinationPath)
        await fs.rm(sourcePath, { recursive: true })
      })
      expect(renameSpy).toHaveBeenCalledWith(expect.stringContaining(sourcePending + path.sep), destination.historyPath)
      const destinationPending = path.join(destination.storeRoot, 'pending')
      expect(renameSpy).toHaveBeenCalledWith(expect.stringContaining(destinationPending + path.sep), destination.historyPath)
      await expect(fs.readdir(sourcePending)).resolves.toEqual([])
      await expect(fs.readdir(destinationPending)).resolves.toEqual([])
    } finally {
      renameSpy.mockRestore()
    }

    await expect(fs.stat(source.historyPath)).rejects.toHaveProperty('code', 'ENOENT')
    await expect(fs.readdir(destination.historyPath)).resolves.toEqual(['source.txt'])
    await expect(fs.readFile(path.join(destinationPath, 'source.txt'), 'utf8')).resolves.toBe('old')
    await expect(fs.stat(path.join(destination.historyPath, 'source.txt', 'revisions', revisionId, 'content'))).resolves.toBeDefined()
    await expect(fs.readFile(path.join(replacedPath, 'replaced.txt'), 'utf8')).resolves.toBe('replaced')
    await expect(fs.stat(path.join(replaced.historyPath, 'replaced.txt', 'revisions', revisionId, 'content'))).resolves.toBeDefined()
    expect(cache.set).toHaveBeenCalledWith(source.quotaEventKey, true, CACHE_QUOTA_TTL)
    expect(cache.set).toHaveBeenCalledWith(destination.quotaEventKey, true, CACHE_QUOTA_TTL)
  })

  it('detaches a stale history at the first directory created by recursive mkdir', async () => {
    await fs.unlink(filePath)
    const directory = { ...space, realPath: path.join(filePath, 'nested') } as SpaceEnv

    await versions.createDirectoryWithHistory(user, directory)

    await expect(fs.stat(historyPath)).rejects.toHaveProperty('code', 'ENOENT')
    await expect(fs.readdir(path.join(storeRoot, 'detached'))).resolves.toHaveLength(1)
    expect((await fs.stat(directory.realPath)).isDirectory()).toBe(true)
  })

  it.each(['requested', 'chosen'])('detaches a stale history after a successful creation at the %s path', async (destination) => {
    await fs.unlink(filePath)
    if (destination === 'chosen') space.realPath = path.join(root, 'requested.txt')

    await versions.createWithHistory(
      user,
      space,
      () => fs.writeFile(filePath, 'new file', { flag: 'wx' }),
      destination === 'chosen' ? { destinationPath: filePath } : undefined
    )

    await expect(fs.stat(historyPath)).rejects.toHaveProperty('code', 'ENOENT')
    const [detached] = await fs.readdir(path.join(storeRoot, 'detached'))
    expect(JSON.parse(await fs.readFile(path.join(storeRoot, 'detached', detached, 'node.json'), 'utf8'))).toEqual(originalNode)
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('new file')
  })

  it('keeps the previous history when creation is cancelled during recovery', async () => {
    await fs.unlink(filePath)
    const controller = new AbortController()
    const reason = new Error('Cancelled')
    const create = vi.fn(() => fs.writeFile(filePath, 'new file', { flag: 'wx' }))
    const recover = vi.spyOn(store, 'recoverMovesBeforeMutation').mockImplementationOnce(async () => {
      controller.abort(reason)
    })
    try {
      await expect(versions.createWithHistory(user, space, create, { signal: controller.signal })).rejects.toBe(reason)
      expect(create).not.toHaveBeenCalled()
      await expect(fs.stat(path.join(historyPath, 'node.json'))).resolves.toBeDefined()
    } finally {
      recover.mockRestore()
    }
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
    const journal = operation === 'copy' ? vi.spyOn(store, 'journalMove').mockResolvedValueOnce(undefined) : undefined
    try {
      await versions.moveWithHistory(user, { scope: space, path: sourcePath }, { scope: space, path: destinationPath }, async () => {
        if (operation === 'rename') return fs.rename(sourcePath, destinationPath)
        await fs.cp(sourcePath, destinationPath, { recursive: true, preserveTimestamps: true })
        await fs.rm(sourcePath, { recursive: true })
      })
      await vi.waitFor(() => expect(cache.set).toHaveBeenCalledOnce())
    } finally {
      finishCacheWrite(true)
      journal?.mockRestore()
    }

    const metadata = JSON.parse(await fs.readFile(path.join(destination.historyPath, 'tracked.txt', 'node.json'), 'utf8')) as FileVersionNode
    expect(metadata.fingerprint).toEqual(trackedNode.fingerprint)
    expect(metadata.author).toEqual(originalNode.author)
    const next = await store.prepareWrite(user, space, path.join(destinationPath, 'reused.txt'))
    expect(next?.publishedRevision?.revision).toMatchObject({ lineageId: reusedNode.lineageId, author: null, writtenAt: null })

    const trackedRelativePath = path.join('moved', 'tracked.txt')
    expect(cache.set).toHaveBeenCalledOnce()
    expect(cache.set).toHaveBeenCalledWith(
      expect.stringContaining(FILE_VERSION_CACHE_PREFIX),
      expect.objectContaining({ target: { ...destination.location, relativePath: trackedRelativePath } }),
      FILE_VERSION_CACHE_TTL
    )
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

  it.each([false, true])('moves a native history to the effective trash name and back (interrupted: %s)', async (interrupted) => {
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
        versionsEnabled: true,
        willExceedQuota: () => false
      } as unknown as SpaceEnv
      const trashScope = { ownerId: user.id, path: 'native-dated.txt', inTrash: true }
      const nativeStore = path.join(UserModel.getHomePath(user.login), FILES_VERSIONS_NATIVE_DIRECTORY)
      await fs.mkdir(path.dirname(activePath), { recursive: true })
      await fs.mkdir(path.dirname(trashPath), { recursive: true })
      const initialWrite = await store.prepareWrite(owner, activeScope, activePath)
      if (!initialWrite) throw new Error('Native file was not tracked')
      await fs.writeFile(activePath, 'native content')
      await store.recordWrite(initialWrite, owner)
      const initialNode = await fs.readFile(path.join(initialWrite.target.historyPath, 'node.json'), 'utf8')

      const active = { scope: activeScope, path: activePath }
      const trash = { scope: trashScope, path: trashPath }
      if (interrupted) {
        const move = await store.prepareMove(initialWrite.target)
        const destination = store.resolveTrashTarget(trashScope, trashPath)
        if (!move || !destination || !(await store.journalMove(move, destination))) throw new Error('Missing trash move journal')
        await fs.rename(activePath, trashPath)
        await new FilesVersionStore(cache as unknown as Cache).pruneRepository(
          { ...initialWrite.target.location, relativePath: '' },
          new Set(),
          Date.now()
        )
      } else {
        await versions.moveWithHistory(owner, active, trash, () => fs.rename(activePath, trashPath))
      }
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
