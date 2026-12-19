import { Test, TestingModule } from '@nestjs/testing'
import fs from 'fs/promises'
import path from 'node:path'
import { Cache } from '../../../../infrastructure/cache/cache.service.js'
import {
  CACHE_INDEXING_EVENT_PREFIX,
  CACHE_INDEXING_FULL_RUN_REQUEST_KEY,
  CACHE_INDEXING_FULL_RUN_REQUEST_TTL,
  CACHE_INDEXING_LAST_RUN_KEY,
  CACHE_INDEXING_RUNNING_KEY,
  CACHE_INDEXING_RUNNING_TTL
} from '../constants/indexing.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import { FileContentIndexContext, FileParseContentPath, FileParseContext } from '../interfaces/file-parse-index.js'
import { IndexingState } from '../interfaces/indexing.interface.js'
import { FilesContentStore } from '../models/files-content-store.js'
import * as docTextifyModule from '../utils/doc-textify/doc-textify.js'
import { OCRManager } from '../utils/doc-textify/utils/ocr.js'
import { FilesContentParser } from './files-content-parser.service.js'
import { FilesContentIndexer } from './files-content-indexer.service.js'
import type { Mock } from 'vitest'

interface CacheMock {
  has: Mock
  keys: Mock
  get: Mock
  set: Mock
  del: Mock
}

interface FilesContentStoreMock {
  indexesCount: Mock
  getIndexName: Mock
  createIndex: Mock
  getRecordMetadataByIds: Mock
  reconcileRecord: Mock
  markRecordsSeen: Mock
  insertRecord: Mock
  deleteUnseenRecords: Mock
  dropIndex: Mock
  cleanIndexes: Mock
  dropAllIndexes: Mock
}

interface FilesContentParserMock {
  allPaths: Mock
}

interface FileMetadataMock {
  id: string
  dev: string
  path: string
  name: string
  mime: string
  size: number
  mtime: number
  realPath: string
  extension: string
}

describe(FilesContentIndexer.name, () => {
  let service: FilesContentIndexer
  let cache: CacheMock
  let filesIndexer: FilesContentStoreMock
  let filesParser: FilesContentParserMock

  const asyncGen = <T>(items: T[]) =>
    (async function* () {
      for (const item of items) {
        yield item
      }
    })()

  const parsePath = (overrides: Partial<FileParseContext> = {}): FileParseContext => ({
    realPath: '/root',
    pathPrefix: 'files/personal',
    isDir: true,
    ...overrides
  })

  const parseContentPath = (id = '1', paths = [parsePath({ realPath: '/u/john' })]): FileParseContentPath => ({
    id,
    type: FILE_REPOSITORY.USER,
    paths
  })

  const contentContext = (overrides: Partial<FileContentIndexContext> = {}): FileContentIndexContext => ({
    indexName: 'user_1',
    pathPrefix: 'files/personal',
    regexBasePath: /^\/?data\/base\/?/,
    ...overrides
  })

  const fileMetadata = (overrides: Partial<FileMetadataMock> = {}): FileMetadataMock => ({
    id: '3',
    dev: '7',
    path: 'files/personal',
    name: 'new.txt',
    mime: 'text-plain',
    size: 30,
    mtime: 1700000000000,
    realPath: '/root/new.txt',
    extension: 'txt',
    ...overrides
  })

  const recordMetadata = (metadata: FileMetadataMock, dev: string | null = metadata.dev) => ({
    id: metadata.id,
    dev,
    path: metadata.path,
    name: metadata.name,
    size: metadata.size,
    mtime: metadata.mtime,
    seenRunId: null
  })

  const ocrManager = (overrides: Partial<{ worker: any; start: Mock; stop: Mock }> = {}) => ({
    worker: null,
    start: vi.fn().mockResolvedValue(null),
    stop: vi.fn().mockResolvedValue(undefined),
    ...overrides
  })

  const indexFiles = (indexSuffix = 'user_1', paths: FileParseContext[] = [parsePath()]) =>
    (service as any).indexFiles(indexSuffix, paths) as Promise<void>

  beforeEach(async () => {
    cache = {
      has: vi.fn().mockResolvedValue(false),
      keys: vi.fn().mockResolvedValue([]),
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(true),
      del: vi.fn().mockResolvedValue(true)
    }
    filesIndexer = {
      indexesCount: vi.fn().mockResolvedValue(0),
      getIndexName: vi.fn((suffix: string) => `files_content_${suffix}`),
      createIndex: vi.fn().mockResolvedValue(true),
      getRecordMetadataByIds: vi.fn().mockResolvedValue(new Map()),
      reconcileRecord: vi.fn().mockResolvedValue(true),
      markRecordsSeen: vi.fn().mockResolvedValue(true),
      insertRecord: vi.fn().mockResolvedValue(true),
      deleteUnseenRecords: vi.fn().mockResolvedValue(0),
      dropIndex: vi.fn().mockResolvedValue(true),
      cleanIndexes: vi.fn().mockResolvedValue(undefined),
      dropAllIndexes: vi.fn().mockResolvedValue(undefined)
    }
    filesParser = {
      allPaths: vi.fn().mockResolvedValue([])
    }
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FilesContentIndexer,
        { provide: Cache, useValue: cache },
        { provide: FilesContentStore, useValue: filesIndexer },
        { provide: FilesContentParser, useValue: filesParser }
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<FilesContentIndexer>(FilesContentIndexer)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('should be defined', () => {
    expect(service).toBeDefined()
  })

  it('should report running state from cache', async () => {
    cache.has.mockResolvedValueOnce(true)
    await expect(service.isRunning()).resolves.toBe(true)
    expect(cache.has).toHaveBeenCalledWith(CACHE_INDEXING_RUNNING_KEY)
  })

  it('should reset indexing runtime state in cache', async () => {
    await service.resetIndexingRuntimeState()
    expect(cache.del).toHaveBeenCalledWith(CACHE_INDEXING_RUNNING_KEY)
    expect(cache.del).toHaveBeenCalledWith(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)
  })

  it('should request full indexing only when no run is active', async () => {
    cache.has.mockResolvedValueOnce(false)
    const parseSpy = vi.spyOn(service as any, 'parseAndIndexAllFiles').mockResolvedValueOnce(undefined)

    await expect(service.startIndexing()).resolves.toBe(true)
    expect(parseSpy).not.toHaveBeenCalled()
    expect(cache.set).toHaveBeenCalledWith(CACHE_INDEXING_FULL_RUN_REQUEST_KEY, expect.any(Number), CACHE_INDEXING_FULL_RUN_REQUEST_TTL)
  })

  it('should not start indexing when a run is already active', async () => {
    cache.has.mockResolvedValueOnce(true)
    const parseSpy = vi.spyOn(service as any, 'parseAndIndexAllFiles').mockResolvedValueOnce(undefined)

    await expect(service.startIndexing()).resolves.toBe(false)
    expect(parseSpy).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalledWith(CACHE_INDEXING_FULL_RUN_REQUEST_KEY, expect.any(Number), CACHE_INDEXING_FULL_RUN_REQUEST_TTL)
  })

  it('should request full indexing without checking active runs', async () => {
    await expect(service.requestFullIndexing()).resolves.toBe(true)
    expect(cache.has).not.toHaveBeenCalled()
    expect(cache.set).toHaveBeenCalledWith(CACHE_INDEXING_FULL_RUN_REQUEST_KEY, expect.any(Number), CACHE_INDEXING_FULL_RUN_REQUEST_TTL)
  })

  it('should stop indexing by setting STOPPING state', async () => {
    cache.has.mockResolvedValueOnce(true)

    await expect(service.stopIndexing()).resolves.toBe(true)
    expect(cache.del).toHaveBeenCalledWith(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)
    expect(cache.set).toHaveBeenCalledWith(CACHE_INDEXING_RUNNING_KEY, IndexingState.STOPPING, CACHE_INDEXING_RUNNING_TTL)
  })

  it('should not stop indexing when no run is active', async () => {
    cache.has.mockResolvedValueOnce(false)

    await expect(service.stopIndexing()).resolves.toBe(false)
    expect(cache.set).not.toHaveBeenCalledWith(CACHE_INDEXING_RUNNING_KEY, IndexingState.STOPPING, CACHE_INDEXING_RUNNING_TTL)
    expect(cache.del).not.toHaveBeenCalledWith(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)
  })

  it('should cancel a pending full indexing request when no run is active', async () => {
    cache.has.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    await expect(service.stopIndexing()).resolves.toBe(true)
    expect(cache.del).toHaveBeenCalledWith(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)
    expect(cache.set).not.toHaveBeenCalledWith(CACHE_INDEXING_RUNNING_KEY, IndexingState.STOPPING, CACHE_INDEXING_RUNNING_TTL)
  })

  it('should return indexing status with index count and full/partial runs', async () => {
    cache.get.mockResolvedValueOnce(IndexingState.RUNNING).mockResolvedValueOnce(1700000000000).mockResolvedValueOnce(1700000500000)
    filesIndexer.indexesCount.mockResolvedValueOnce(7)

    await expect(service.status()).resolves.toEqual({
      indexesCount: 7,
      state: IndexingState.RUNNING,
      lastFullRunAt: 1700000000000,
      lastPartialRunAt: 1700000500000
    })
  })

  it('should return pending indexing status when a full run is pending', async () => {
    cache.get.mockResolvedValueOnce(null).mockResolvedValueOnce(1700000000000).mockResolvedValueOnce(1700000500000)
    cache.has.mockResolvedValueOnce(true)

    await expect(service.status()).resolves.toEqual({
      indexesCount: 0,
      state: IndexingState.PENDING,
      lastFullRunAt: 1700000000000,
      lastPartialRunAt: 1700000500000
    })
  })

  it('should keep default index count when count retrieval fails', async () => {
    cache.get.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    filesIndexer.indexesCount.mockRejectedValueOnce(new Error('db offline'))

    await expect(service.status()).resolves.toEqual({
      indexesCount: 0,
      state: IndexingState.IDLE,
      lastFullRunAt: null,
      lastPartialRunAt: null
    })
  })

  it('should drop all indexes', async () => {
    await service.dropIndexes()
    expect(filesIndexer.dropAllIndexes).toHaveBeenCalledTimes(1)
  })

  it('should aggregate indexing event keys, parse matching entries and clean cache keys', async () => {
    const spaceId = '9007199254740993'
    const shareId = '18446744073709551615'
    cache.keys.mockResolvedValueOnce([
      `${CACHE_INDEXING_EVENT_PREFIX}-user-1`,
      `${CACHE_INDEXING_EVENT_PREFIX}-space-${spaceId}`,
      `${CACHE_INDEXING_EVENT_PREFIX}-share-${shareId}`,
      `${CACHE_INDEXING_EVENT_PREFIX}-unknown-9`
    ])
    const parseSpy = vi.spyOn(service as any, 'parseAndIndexAllFiles').mockResolvedValueOnce(undefined)

    await service.processIndexingQueue()

    expect(parseSpy).toHaveBeenCalledWith(['1'], [spaceId], [shareId])
    expect(cache.del).toHaveBeenCalledWith(`${CACHE_INDEXING_EVENT_PREFIX}-user-1`)
    expect(cache.del).toHaveBeenCalledWith(`${CACHE_INDEXING_EVENT_PREFIX}-space-${spaceId}`)
    expect(cache.del).toHaveBeenCalledWith(`${CACHE_INDEXING_EVENT_PREFIX}-share-${shareId}`)
    expect(cache.del).toHaveBeenCalledWith(`${CACHE_INDEXING_EVENT_PREFIX}-unknown-9`)
  })

  it('should consume pending full indexing request before partial indexing events', async () => {
    cache.has.mockResolvedValueOnce(true)
    cache.keys.mockResolvedValueOnce([`${CACHE_INDEXING_EVENT_PREFIX}-user-1`])
    const parseSpy = vi.spyOn(service as any, 'parseAndIndexAllFiles').mockResolvedValueOnce(undefined)

    await service.processIndexingQueue()

    expect(cache.del).toHaveBeenCalledWith(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)
    expect(parseSpy).toHaveBeenCalledWith()
    expect(cache.keys).not.toHaveBeenCalled()
    expect(cache.del).not.toHaveBeenCalledWith(`${CACHE_INDEXING_EVENT_PREFIX}-user-1`)
  })

  it('should only clean keys when no valid indexing repository identity is found', async () => {
    const invalidKeys = [
      `${CACHE_INDEXING_EVENT_PREFIX}-unknown-10`,
      `${CACHE_INDEXING_EVENT_PREFIX}-user-18446744073709551616`,
      `${CACHE_INDEXING_EVENT_PREFIX}-space-001`,
      `${CACHE_INDEXING_EVENT_PREFIX}-share-18446744073709551616`
    ]
    cache.keys.mockResolvedValueOnce(invalidKeys)
    const parseSpy = vi.spyOn(service as any, 'parseAndIndexAllFiles').mockResolvedValueOnce(undefined)

    await service.processIndexingQueue()

    expect(parseSpy).not.toHaveBeenCalled()
    for (const key of invalidKeys) expect(cache.del).toHaveBeenCalledWith(key)
  })

  it('should start and stop OCR manager, index all parser paths and clean stale indexes on full reindex', async () => {
    const manager = ocrManager()
    vi.spyOn(OCRManager, 'getInstance').mockReturnValue(manager as any)
    filesParser.allPaths.mockResolvedValue([
      parseContentPath(),
      { id: '5', type: FILE_REPOSITORY.SPACE, paths: [parsePath({ realPath: '/s/project', pathPrefix: 'files/project' })] }
    ] as FileParseContentPath[])
    const indexSpy = vi.spyOn(service as any, 'indexFiles').mockResolvedValue(undefined)

    await (service as any).parseAndIndexAllFiles()

    expect(manager.start).toHaveBeenCalledTimes(1)
    expect(indexSpy).toHaveBeenNthCalledWith(1, 'user_1', [{ realPath: '/u/john', pathPrefix: 'files/personal', isDir: true }])
    expect(indexSpy).toHaveBeenNthCalledWith(2, 'space_5', [{ realPath: '/s/project', pathPrefix: 'files/project', isDir: true }])
    expect(filesIndexer.cleanIndexes).toHaveBeenCalledWith(['user_1', 'space_5'])
    expect(cache.set).toHaveBeenCalledWith(CACHE_INDEXING_LAST_RUN_KEY, expect.any(Number), 0)
    expect(manager.stop).toHaveBeenCalledTimes(1)
  })

  it('should stop parsing early when STOPPING state is detected', async () => {
    const manager = ocrManager()
    vi.spyOn(OCRManager, 'getInstance').mockReturnValue(manager as any)
    filesParser.allPaths.mockResolvedValue([parseContentPath()] as FileParseContentPath[])
    cache.get
      .mockResolvedValueOnce(IndexingState.STOPPING) // setRunning(true) guard
      .mockResolvedValueOnce(IndexingState.STOPPING) // loop STOPPING check
    const indexSpy = vi.spyOn(service as any, 'indexFiles').mockResolvedValue(undefined)

    await (service as any).parseAndIndexAllFiles()

    expect(indexSpy).not.toHaveBeenCalled()
    expect(filesIndexer.cleanIndexes).not.toHaveBeenCalled()
    expect(manager.stop).toHaveBeenCalledTimes(1)
  })

  it('should continue parseAndIndexAllFiles when OCR startup fails and skip cleanIndexes for incremental runs', async () => {
    const manager = ocrManager({ start: vi.fn().mockRejectedValue(new Error('ocr init failed')) })
    vi.spyOn(OCRManager, 'getInstance').mockReturnValue(manager as any)
    filesParser.allPaths.mockResolvedValue([parseContentPath('9', [parsePath({ realPath: '/u/jane' })])])
    vi.spyOn(service as any, 'indexFiles').mockResolvedValue(undefined)

    await (service as any).parseAndIndexAllFiles([9], [], [])

    expect(filesIndexer.cleanIndexes).not.toHaveBeenCalled()
    expect(manager.stop).toHaveBeenCalledTimes(1)
  })

  it('should skip indexFiles when index creation fails', async () => {
    filesIndexer.createIndex.mockResolvedValueOnce(false)

    await indexFiles('user_7', [parsePath({ realPath: '/u/john' })])

    expect(filesIndexer.getRecordMetadataByIds).not.toHaveBeenCalled()
    expect(filesIndexer.insertRecord).not.toHaveBeenCalled()
    expect(filesIndexer.deleteUnseenRecords).not.toHaveBeenCalled()
    expect(filesIndexer.dropIndex).not.toHaveBeenCalled()
  })

  it('should drop empty index when there is no db data and no indexed records', async () => {
    vi.spyOn(service as any, 'parseFileMetadata').mockReturnValue(asyncGen([]))

    await indexFiles('user_8', [parsePath({ realPath: '/empty' })])

    expect(filesIndexer.dropIndex).toHaveBeenCalledWith('files_content_user_8')
  })

  it('should insert parsed records, mark unchanged records and delete unseen entries in indexFiles', async () => {
    const unchanged = fileMetadata({ id: '2', name: 'keep.txt', size: 20, realPath: '/root/keep.txt' })
    const otherDevice = recordMetadata({ ...unchanged, name: 'other.txt' }, '8')
    filesIndexer.getRecordMetadataByIds.mockResolvedValueOnce(new Map([[unchanged.id, [otherDevice, recordMetadata(unchanged)]]]))
    filesIndexer.deleteUnseenRecords.mockResolvedValueOnce(1)
    vi.spyOn(service as any, 'parseFileMetadata').mockReturnValue(asyncGen([unchanged, fileMetadata()]))
    vi.spyOn(service as any, 'parseContent').mockResolvedValueOnce('indexed')

    await indexFiles('user_9')

    expect(filesIndexer.insertRecord).toHaveBeenCalledWith(
      'files_content_user_9',
      expect.objectContaining({ id: '3', dev: '7', name: 'new.txt', content: 'indexed' }),
      expect.any(String)
    )
    expect(filesIndexer.markRecordsSeen).toHaveBeenCalledWith(
      'files_content_user_9',
      [expect.objectContaining({ id: '2', dev: '7' })],
      expect.any(String)
    )
    expect(filesIndexer.deleteUnseenRecords).toHaveBeenCalledWith('files_content_user_9', expect.any(String))
  })

  it.each([null, '8'])('should reuse indexed content when matching a record with device %s', async (dev) => {
    const file = fileMetadata()
    const previousRecord = recordMetadata(file, dev)
    filesIndexer.getRecordMetadataByIds.mockResolvedValueOnce(new Map([[file.id, [previousRecord]]]))
    filesIndexer.reconcileRecord.mockResolvedValueOnce(true)
    vi.spyOn(service as any, 'parseFileMetadata').mockReturnValue(asyncGen([file]))
    const parseContent = vi.spyOn(service as any, 'parseContent').mockResolvedValue('indexed')

    await indexFiles()

    expect(filesIndexer.reconcileRecord).toHaveBeenCalledWith('files_content_user_1', recordMetadata(file, dev), file.dev, expect.any(String))
    expect(parseContent).not.toHaveBeenCalled()
    expect(filesIndexer.insertRecord).not.toHaveBeenCalled()
  })

  it.each([
    { reason: 'modification time differs', devices: ['8'], mtimeOffset: 1000 },
    { reason: 'several records match', devices: ['8', '9'], mtimeOffset: 0 }
  ])('should extract content again when $reason after a device change', async ({ devices, mtimeOffset }) => {
    const file = fileMetadata()
    filesIndexer.getRecordMetadataByIds.mockResolvedValueOnce(
      new Map([[file.id, devices.map((dev) => recordMetadata({ ...file, mtime: file.mtime - mtimeOffset }, dev))]])
    )
    vi.spyOn(service as any, 'parseFileMetadata').mockReturnValue(asyncGen([file]))
    const parseContent = vi.spyOn(service as any, 'parseContent').mockResolvedValue('reindexed')

    await indexFiles()

    expect(filesIndexer.reconcileRecord).not.toHaveBeenCalled()
    expect(parseContent).toHaveBeenCalledExactlyOnceWith(file.realPath, file.extension)
    expect(filesIndexer.insertRecord).toHaveBeenCalledWith(
      'files_content_user_1',
      expect.objectContaining({ id: file.id, dev: file.dev, content: 'reindexed' }),
      expect.any(String)
    )
  })

  it('should not delete unseen records when marking seen records fails', async () => {
    const unchanged = fileMetadata({ id: '2', name: 'keep.txt', size: 20, realPath: '/root/keep.txt' })
    filesIndexer.getRecordMetadataByIds.mockResolvedValueOnce(new Map([[unchanged.id, [recordMetadata(unchanged)]]]))
    filesIndexer.markRecordsSeen.mockResolvedValueOnce(false)
    vi.spyOn(service as any, 'parseFileMetadata').mockReturnValue(asyncGen([unchanged]))

    await expect(indexFiles('user_10')).rejects.toThrow('unable to mark records as seen')
    expect(filesIndexer.deleteUnseenRecords).not.toHaveBeenCalled()
  })

  it('should not mark new records as seen when insert fails', async () => {
    filesIndexer.getRecordMetadataByIds.mockResolvedValueOnce(new Map())
    filesIndexer.insertRecord.mockResolvedValueOnce(false)
    filesIndexer.deleteUnseenRecords.mockResolvedValueOnce(1)
    vi.spyOn(service as any, 'parseFileMetadata').mockReturnValue(asyncGen([fileMetadata()]))
    vi.spyOn(service as any, 'parseContent').mockResolvedValueOnce('indexed')

    await indexFiles('user_11')

    expect(filesIndexer.insertRecord).toHaveBeenCalledWith(
      'files_content_user_11',
      expect.objectContaining({ id: '3', dev: '7', name: 'new.txt', content: 'indexed' }),
      expect.any(String)
    )
    expect(filesIndexer.markRecordsSeen).toHaveBeenCalledWith('files_content_user_11', [], expect.any(String))
    expect(filesIndexer.deleteUnseenRecords).toHaveBeenCalledWith('files_content_user_11', expect.any(String))
  })

  it('should keep existing records seen when insert fails', async () => {
    const previousRecord = recordMetadata(fileMetadata({ name: 'old.txt', size: 1 }))
    filesIndexer.getRecordMetadataByIds.mockResolvedValueOnce(new Map([[previousRecord.id, [previousRecord]]]))
    filesIndexer.insertRecord.mockResolvedValueOnce(false)
    filesIndexer.deleteUnseenRecords.mockResolvedValueOnce(1)
    vi.spyOn(service as any, 'parseFileMetadata').mockReturnValue(asyncGen([fileMetadata()]))
    vi.spyOn(service as any, 'parseContent').mockResolvedValueOnce('indexed')

    await indexFiles('user_12')

    expect(filesIndexer.insertRecord).toHaveBeenCalledWith(
      'files_content_user_12',
      expect.objectContaining({ id: '3', dev: '7', name: 'new.txt', content: 'indexed' }),
      expect.any(String)
    )
    expect(filesIndexer.markRecordsSeen).toHaveBeenCalledWith(
      'files_content_user_12',
      [expect.objectContaining({ id: '3', dev: '7' })],
      expect.any(String)
    )
    expect(filesIndexer.deleteUnseenRecords).toHaveBeenCalledWith('files_content_user_12', expect.any(String))
  })

  it('should recursively parse directories and yield file metadata only', async () => {
    const readdirSpy = vi.spyOn(fs, 'readdir')
    readdirSpy.mockResolvedValueOnce([
      { parentPath: '/root', name: 'sub', isDirectory: () => true },
      { parentPath: '/root', name: '.sync-in-tmp', isDirectory: () => true },
      { parentPath: '/root', name: '.sync-in.document.txt', isDirectory: () => false },
      { parentPath: '/root', name: 'a.txt', isDirectory: () => false }
    ] as any)
    readdirSpy.mockResolvedValueOnce([{ parentPath: '/root/sub', name: 'b.txt', isDirectory: () => false }] as any)
    vi.spyOn(service as any, 'getFileMetadata').mockImplementation((async (realPath: string) =>
      fileMetadata({
        id: String(realPath.length),
        name: path.basename(realPath),
        realPath
      })) as never)
    const yielded: any[] = []

    for await (const metadata of (service as any).parseFileMetadata('/root', contentContext({ regexBasePath: /^\/?root\/?/ }))) {
      yielded.push(metadata)
    }

    expect(yielded.map((f) => f.name)).toEqual(['b.txt', '.sync-in.document.txt', 'a.txt'])
    expect(readdirSpy.mock.calls.map(([directory]) => directory)).not.toContain('/root/.sync-in-tmp')
  })

  it('should skip non-indexable files in getFileMetadata', async () => {
    const statSpy = vi.spyOn(fs, 'stat')
    const context = contentContext({ regexBasePath: /^\/?data\/?/ })

    const unsupported = await (service as any).getFileMetadata('/data/image.png', context, false)
    expect(unsupported).toBeNull()
    expect(statSpy).not.toHaveBeenCalled()
  })

  it('should build file metadata in getFileMetadata for indexable files', async () => {
    const context = contentContext()
    vi.spyOn(fs, 'stat').mockResolvedValueOnce({
      ino: 9_007_199_254_740_993n,
      dev: 9_007_199_254_740_995n,
      size: 42n,
      mtimeNs: 1_704_164_645_000_750_000n,
      birthtimeNs: 0n,
      isDirectory: () => false
    } as any)

    const fileMetadata = await (service as any).getFileMetadata('/data/base/sub/doc.txt', context, false)

    expect(fileMetadata).toEqual({
      id: '9007199254740993',
      dev: '9007199254740995',
      path: 'files/personal/sub',
      name: 'doc.txt',
      mime: 'text-plain',
      size: 42,
      mtime: new Date('2024-01-02T03:04:05.001Z').getTime(),
      realPath: '/data/base/sub/doc.txt',
      extension: 'txt'
    })
  })

  it('should build indexed file content from file metadata', async () => {
    const context = contentContext()
    vi.spyOn(fs, 'stat').mockResolvedValueOnce({
      ino: 200n,
      dev: 7n,
      size: 42n,
      mtimeNs: 1_704_164_645_000_000_000n,
      birthtimeNs: 0n,
      isDirectory: () => false
    } as any)
    vi.spyOn(service as any, 'parseContent').mockResolvedValueOnce('indexed content')

    const fileMetadata = await (service as any).getFileMetadata('/data/base/sub/doc.txt', context, false)
    const fileContent = await (service as any).buildFileContent(fileMetadata)

    expect(fileContent).toEqual({
      id: '200',
      dev: '7',
      path: 'files/personal/sub',
      name: 'doc.txt',
      mime: 'text-plain',
      size: 42,
      mtime: new Date('2024-01-02T03:04:05.000Z').getTime(),
      content: 'indexed content'
    })
  })

  it('should parse content and return null when parser returns empty or throws', async () => {
    ;(service as any).ocrManager = { worker: { id: 'worker-1' } }
    const docTextifySpy = vi.spyOn(docTextifyModule, 'docTextify')
    docTextifySpy.mockResolvedValueOnce('')
    docTextifySpy.mockRejectedValueOnce(new Error('parse failed'))

    const empty = await (service as any).parseContent('/tmp/a.txt', 'txt')
    const failed = await (service as any).parseContent('/tmp/a.txt', 'txt')

    expect(empty).toBeNull()
    expect(failed).toBeNull()
    expect(docTextifySpy).toHaveBeenNthCalledWith(
      1,
      '/tmp/a.txt',
      expect.objectContaining({ newlineDelimiter: ' ', minCharsToExtract: 10, ocrWorker: { id: 'worker-1' } }),
      { extension: 'txt', verified: true }
    )
  })
})
