import { toErrorMessage } from '../../../../common/errors.js'
import { Injectable, Logger } from '@nestjs/common'
import fs from 'fs/promises'
import path from 'node:path'
import {
  CACHE_INDEXING_EVENT_LAST_RUN_KEY,
  CACHE_INDEXING_EVENT_PREFIX,
  CACHE_INDEXING_FULL_RUN_REQUEST_KEY,
  CACHE_INDEXING_FULL_RUN_REQUEST_TTL,
  CACHE_INDEXING_LAST_RUN_KEY,
  CACHE_INDEXING_RUNNING_KEY,
  CACHE_INDEXING_RUNNING_TTL,
  INDEXABLE_EXTENSIONS
} from '../constants/indexing.js'
import type {
  FileContentIdentity,
  FileContentMetadata,
  FileContentRecordMetadata,
  IndexedFileContent
} from '../interfaces/file-content-index.interface.js'
import { FileContentIndexContext, FileParseContext } from '../interfaces/file-parse-index.js'
import { FilesContentStore } from '../models/files-content-store.js'
import { docTextify } from '../utils/doc-textify/doc-textify.js'
import { OCRManager } from '../utils/doc-textify/utils/ocr.js'
import type { FileStats } from '../../core/interfaces/file-stats.interface.js'
import { getExtensionWithoutDot, getFileStats, getMimeType, isInternalStorageEntry } from '../../core/utils/files.js'
import { parseFileRepositoryKey } from '../../core/events/files-events.utils.js'
import { FilesContentParser } from './files-content-parser.service.js'
import { genIndexingKey, genRunId } from '../utils/indexing.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import { Cache } from '../../../../infrastructure/cache/cache.service.js'
import { IndexingState, IndexingStatus } from '../interfaces/indexing.interface.js'
import { escapePath } from '../../../../common/functions.js'
import { configuration } from '../../../../configuration/config.environment.js'

@Injectable()
export class FilesContentIndexer {
  public isEnabled = configuration.applications.files.contentIndexing.enabled
  private readonly logger = new Logger(FilesContentIndexer.name)
  private readonly maxDocumentSize = 150 * 1_000_000
  private readonly metadataBatchSize = 1000
  private ocrManager: OCRManager | null = null

  constructor(
    private readonly cache: Cache,
    private readonly filesContentStore: FilesContentStore,
    private readonly filesParser: FilesContentParser
  ) {}

  isRunning(): Promise<boolean> {
    return this.cache.has(CACHE_INDEXING_RUNNING_KEY)
  }

  async resetIndexingRuntimeState(): Promise<void> {
    await this.setRunning(false)
    await this.cache.del(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)
  }

  async startIndexing(): Promise<boolean> {
    if (!this.isEnabled || (await this.isRunning())) return false
    return this.requestFullIndexing()
  }

  async requestFullIndexing(): Promise<boolean> {
    if (!this.isEnabled) return false
    // defer full indexing to the indexing queue instead of starting it from the caller
    await this.cache.set(CACHE_INDEXING_FULL_RUN_REQUEST_KEY, Date.now(), CACHE_INDEXING_FULL_RUN_REQUEST_TTL)
    return true
  }

  async stopIndexing(): Promise<boolean> {
    if (!this.isEnabled) return false
    if (await this.isRunning()) {
      // cancel any pending full run before asking the current run to stop
      await this.cache.del(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)
      await this.cache.set(CACHE_INDEXING_RUNNING_KEY, IndexingState.STOPPING, CACHE_INDEXING_RUNNING_TTL)
      return true
    }
    if (await this.cache.has(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)) {
      // no run started yet, only remove the deferred scheduler request
      await this.cache.del(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)
      return true
    }
    return false
  }

  async status(): Promise<IndexingStatus> {
    const runningState: IndexingState = this.isEnabled ? await this.cache.get(CACHE_INDEXING_RUNNING_KEY) : IndexingState.DISABLED
    const status: IndexingStatus = {
      indexesCount: 0,
      // PENDING is derived from the deferred full-run key, not from the running state
      state: runningState ?? ((await this.cache.has(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)) ? IndexingState.PENDING : IndexingState.IDLE),
      lastFullRunAt: (await this.cache.get(CACHE_INDEXING_LAST_RUN_KEY)) ?? null,
      lastPartialRunAt: (await this.cache.get(CACHE_INDEXING_EVENT_LAST_RUN_KEY)) ?? null
    }
    try {
      status.indexesCount = await this.filesContentStore.indexesCount()
    } catch (e) {
      this.logger.error({ tag: this.status.name, msg: toErrorMessage(e) })
    }
    return status
  }

  async dropIndexes(): Promise<void> {
    const state: IndexingState = await this.cache.get(CACHE_INDEXING_RUNNING_KEY)
    if (!state || state === IndexingState.IDLE) {
      await this.filesContentStore.dropAllIndexes()
    }
  }

  async processIndexingQueue() {
    await this.setRunning(true)
    try {
      if (await this.cache.has(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)) {
        // scheduler consumes full-run requests before processing partial update events
        await this.cache.del(CACHE_INDEXING_FULL_RUN_REQUEST_KEY)
        try {
          await this.parseAndIndexAllFiles()
        } catch (e) {
          this.logger.error({ tag: this.processIndexingQueue.name, msg: toErrorMessage(e) })
        }
        return
      }

      const cacheKeys: string[] = []
      const [userIds, spaceIds, shareIds]: [string[], string[], string[]] = [[], [], []]
      for (const k of await this.cache.keys(`${CACHE_INDEXING_EVENT_PREFIX}-*`)) {
        cacheKeys.push(k)
        const repository = parseFileRepositoryKey(k)
        switch (repository?.type) {
          case FILE_REPOSITORY.USER:
            userIds.push(repository.id)
            break
          case FILE_REPOSITORY.SPACE:
            spaceIds.push(repository.id)
            break
          case FILE_REPOSITORY.SHARE:
            shareIds.push(repository.id)
            break
          default:
            this.logger.warn({ tag: this.processIndexingQueue.name, msg: `Invalid indexing key: ${k}` })
        }
      }

      if (userIds.length || spaceIds.length || shareIds.length) {
        if ((await this.cache.get(CACHE_INDEXING_RUNNING_KEY)) !== IndexingState.STOPPING) {
          try {
            await this.parseAndIndexAllFiles(userIds, spaceIds, shareIds)
            await this.cache.set(CACHE_INDEXING_EVENT_LAST_RUN_KEY, Date.now(), 0)
          } catch (e) {
            this.logger.error({ tag: this.processIndexingQueue.name, msg: toErrorMessage(e) })
          }
        }
      }

      // Clean up event keys even if incremental indexing fails.
      // Ignore cache deletion errors, the full reindex restores consistency.
      for (const k of cacheKeys) {
        this.cache
          .del(k)
          .catch((e) => this.logger.warn({ tag: this.processIndexingQueue.name, msg: `Unable to clean key: ${k} - ${toErrorMessage(e)}` }))
      }
    } finally {
      await this.setRunning(false)
    }
  }

  private async parseAndIndexAllFiles(userIds?: string[], spaceIds?: string[], shareIds?: string[]): Promise<void> {
    await this.setRunning(true)
    this.ocrManager = OCRManager.getInstance(this.logger)
    try {
      try {
        await this.ocrManager.start()
      } catch (e) {
        this.logger.warn({ tag: this.parseAndIndexAllFiles.name, msg: `unable to initialize OCR worker: ${toErrorMessage(e)}` })
      }
      const indexSuffixes: string[] = []
      let stopped = false
      for (const { id, type, paths } of await this.filesParser.allPaths(userIds, spaceIds, shareIds)) {
        if ((await this.cache.get(CACHE_INDEXING_RUNNING_KEY)) === IndexingState.STOPPING) {
          stopped = true
          break
        }
        const indexSuffix = genIndexingKey(id, type)
        try {
          await this.indexFiles(indexSuffix, paths)
        } catch (e) {
          this.logger.error({ tag: this.parseAndIndexAllFiles.name, msg: toErrorMessage(e) })
        }
        indexSuffixes.push(indexSuffix)
        // renew the TTL after each indexed space to prevent expiration during long runs
        this.renewRunningTTL().catch((e) =>
          this.logger.warn({ tag: this.parseAndIndexAllFiles.name, msg: `unable to refresh running TTL: ${toErrorMessage(e)}` })
        )
      }
      // clean up old tables only when all indexes have been indexed
      if (!stopped && !userIds?.length && !spaceIds?.length && !shareIds?.length) {
        await this.filesContentStore.cleanIndexes(indexSuffixes)
        await this.cache.set(CACHE_INDEXING_LAST_RUN_KEY, Date.now(), 0)
      }
    } finally {
      await this.ocrManager?.stop()
      this.ocrManager = null
      await this.setRunning(false)
    }
  }

  private async setRunning(state: boolean): Promise<void> {
    if (state) {
      const current: IndexingState = await this.cache.get(CACHE_INDEXING_RUNNING_KEY)
      if (current !== IndexingState.STOPPING) {
        await this.cache.set(CACHE_INDEXING_RUNNING_KEY, IndexingState.RUNNING, CACHE_INDEXING_RUNNING_TTL)
      }
    } else {
      await this.cache.del(CACHE_INDEXING_RUNNING_KEY)
    }
  }

  private async renewRunningTTL(): Promise<void> {
    // only renew if still running, preserve the stopping state
    const state: IndexingState = await this.cache.get(CACHE_INDEXING_RUNNING_KEY)
    if (state === IndexingState.RUNNING) {
      await this.cache.set(CACHE_INDEXING_RUNNING_KEY, IndexingState.RUNNING, CACHE_INDEXING_RUNNING_TTL)
    }
  }

  private async indexFiles(indexSuffix: string, paths: FileParseContext[]): Promise<void> {
    const indexName = this.filesContentStore.getIndexName(indexSuffix)
    if (!(await this.filesContentStore.createIndex(indexName))) {
      return
    }
    // mark records seen during this pass without loading all metadata in memory
    const runId = genRunId()
    const context: FileContentIndexContext = {
      indexName: indexName,
      pathPrefix: '',
      regexBasePath: undefined
    }
    let indexedRecords = 0
    let indexingErrors = 0
    let scannedRecords = 0

    const processBatch = async (batch: FileContentMetadata[]): Promise<void> => {
      const result = await this.indexFileMetadataBatch(indexName, runId, batch)
      indexedRecords += result.indexedRecords
      indexingErrors += result.indexingErrors
      scannedRecords += batch.length
    }

    for (const p of paths) {
      if (isInternalStorageEntry(path.basename(p.realPath))) continue
      context.regexBasePath = new RegExp(`^/?${escapePath(p.realPath)}/?`)
      context.pathPrefix = p.pathPrefix || ''
      if (!p.isDir) {
        // Handles the space root file or shared file case
        const rootFileMetadata = await this.getFileMetadata(p.realPath, context, true)
        if (rootFileMetadata !== null) {
          await processBatch([rootFileMetadata])
        }
        continue
      }
      let batch: FileContentMetadata[] = []
      for await (const fileMetadata of this.parseFileMetadata(p.realPath, context)) {
        batch.push(fileMetadata)
        if (batch.length >= this.metadataBatchSize) {
          await processBatch(batch)
          batch = []
        }
      }
      await processBatch(batch)
    }

    // remove records not seen during this indexing pass
    const deletedRecords = await this.filesContentStore.deleteUnseenRecords(indexName, runId)

    if (scannedRecords === 0 && indexedRecords === 0 && deletedRecords === 0) {
      // case when no data
      this.filesContentStore
        .dropIndex(indexName)
        .catch((e: Error) => this.logger.error({ tag: this.indexFiles.name, msg: `${indexSuffix} - unable to drop index : ${toErrorMessage(e)}` }))
      this.logger.verbose({ tag: this.indexFiles.name, msg: `${indexSuffix} - no data: index not stored` })
    } else if (indexedRecords === 0 && indexingErrors === 0 && deletedRecords === 0) {
      this.logger.verbose({ tag: this.indexFiles.name, msg: `${indexSuffix} - no changes` })
    } else {
      this.logger.log({
        tag: this.indexFiles.name,
        msg: `${indexSuffix} - indexed: ${indexedRecords - indexingErrors}, deleted: ${deletedRecords}, errors: ${indexingErrors}`
      })
    }
  }

  private async indexFileMetadataBatch(
    indexName: string,
    runId: string,
    batch: FileContentMetadata[]
  ): Promise<{ indexedRecords: number; indexingErrors: number }> {
    if (!batch.length) {
      return { indexedRecords: 0, indexingErrors: 0 }
    }

    const dbRecords = await this.filesContentStore.getRecordMetadataByIds(indexName, [...new Set(batch.map((file) => file.id))])
    const seenRecords: FileContentIdentity[] = []
    let indexedRecords = 0
    let indexingErrors = 0

    for (const fileMetadata of batch) {
      const records = dbRecords.get(fileMetadata.id)
      const dbRecord = records?.find((record) => record.dev === fileMetadata.dev)
      if (dbRecord) {
        // Reserve the row in memory before flushing the seen markers at the end of the batch.
        dbRecord.seenRunId = runId
        if (matchesFileLocationAndSize(dbRecord, fileMetadata)) {
          seenRecords.push({ id: fileMetadata.id, dev: fileMetadata.dev })
          continue
        }
      } else if (records) {
        // A device change can mean the volume was replaced. Check mtime as well and leave rows already seen on their device.
        const [candidate, otherCandidate] = records.filter(
          (record) => record.seenRunId !== runId && record.mtime === fileMetadata.mtime && matchesFileLocationAndSize(record, fileMetadata)
        )
        if (candidate && !otherCandidate && (await this.filesContentStore.reconcileRecord(indexName, candidate, fileMetadata.dev, runId))) {
          records[records.indexOf(candidate)] = { ...candidate, dev: fileMetadata.dev, seenRunId: runId }
          indexedRecords++
          continue
        }
      }

      if (!(await this.filesContentStore.insertRecord(indexName, await this.buildFileContent(fileMetadata), runId))) {
        indexingErrors++
        if (dbRecord) {
          // keep the previous record if refreshing its content failed
          seenRecords.push({ id: fileMetadata.id, dev: fileMetadata.dev })
        }
      }
      indexedRecords++
    }

    if (!(await this.filesContentStore.markRecordsSeen(indexName, seenRecords, runId))) {
      throw new Error(`${indexName} - unable to mark records as seen`)
    }
    return { indexedRecords, indexingErrors }
  }

  private async *parseFileMetadata(dir: string, context: FileContentIndexContext): AsyncGenerator<FileContentMetadata> {
    try {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (isInternalStorageEntry(entry.name)) continue
        const realPath = path.join(entry.parentPath, entry.name)
        if (entry.isDirectory()) {
          yield* this.parseFileMetadata(realPath, context)
          continue
        }
        const fileMetadata = await this.getFileMetadata(realPath, context, false)
        if (fileMetadata !== null) {
          yield fileMetadata
        }
      }
    } catch (e) {
      // skip unreadable directories, their unseen records will be cleaned later
      this.logger.warn({ tag: this.parseFileMetadata.name, msg: `${context.indexName} - unable to parse: ${dir} - ${toErrorMessage(e)}` })
    }
  }

  private async getFileMetadata(realPath: string, context: FileContentIndexContext, isRootFile = false): Promise<FileContentMetadata | null> {
    const extension = getExtensionWithoutDot(realPath)
    if (!INDEXABLE_EXTENSIONS.has(extension)) return null

    const fileName = isRootFile ? path.basename(context.pathPrefix) : path.basename(realPath)

    // ignore temporary documents
    if (fileName.startsWith('~$')) return null

    let stats: FileStats
    try {
      stats = await getFileStats(realPath)
    } catch (e) {
      this.logger.warn({ tag: this.getFileMetadata.name, msg: `unable to stats: ${realPath} - ${toErrorMessage(e)}` })
      // unreadable or missing files are treated as unseen records
      return null
    }
    if (stats.size === 0 || stats.size > this.maxDocumentSize) {
      return null
    }

    const relativeDir = context.regexBasePath ? path.dirname(realPath).replace(context.regexBasePath, '') : path.dirname(realPath)
    const filePath = isRootFile ? path.dirname(context.pathPrefix) || '.' : path.join(context.pathPrefix, relativeDir || '.')

    return {
      id: stats.ino,
      dev: stats.dev,
      path: filePath,
      name: fileName,
      mime: getMimeType(realPath, false),
      size: stats.size,
      mtime: stats.mtime.getTime(),
      realPath,
      extension
    }
  }

  private async buildFileContent(fileMetadata: FileContentMetadata): Promise<IndexedFileContent> {
    return {
      id: fileMetadata.id,
      dev: fileMetadata.dev,
      path: fileMetadata.path,
      name: fileMetadata.name,
      mime: fileMetadata.mime,
      size: fileMetadata.size,
      mtime: fileMetadata.mtime,
      content: await this.parseContent(fileMetadata.realPath, fileMetadata.extension)
    }
  }

  private async parseContent(rPath: string, extension: string): Promise<string | null> {
    try {
      const content = await docTextify(
        rPath,
        {
          newlineDelimiter: ' ',
          minCharsToExtract: 10,
          ocrWorker: this.ocrManager?.worker
        },
        {
          extension: extension,
          verified: true
        }
      )
      return content.length ? content : null
    } catch (e) {
      this.logger.warn({ tag: this.parseContent.name, msg: `unable to index: ${rPath} - ${toErrorMessage(e)}` })
    }
    return null
  }
}

function matchesFileLocationAndSize(record: FileContentRecordMetadata, file: FileContentMetadata): boolean {
  return record.size === file.size && record.path === file.path && record.name === file.name
}
