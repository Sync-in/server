import type { FileContentIdentity, FileContentRecordMetadata, IndexedFileContent } from '../interfaces/file-content-index.interface.js'
import type { FileContent } from '../schemas/file-content.interface.js'

export abstract class FilesContentStore {
  abstract indexesCount(): Promise<number>

  abstract indexesList(): Promise<string[]>

  abstract getIndexName(indexSuffix: string): string

  abstract existingIndexes(indexSuffixes: string[]): Promise<string[]>

  abstract createIndex(indexName: string): Promise<boolean>

  abstract dropIndex(indexName: string): Promise<boolean>

  abstract insertRecord(indexName: string, fc: IndexedFileContent, runId: string): Promise<boolean>

  abstract searchRecords(indexNames: string[], search: string, limit: number): Promise<FileContent[]>

  abstract getRecordMetadataByIds(indexName: string, ids: string[]): Promise<Map<string, FileContentRecordMetadata[]>>

  abstract reconcileRecord(indexName: string, record: FileContentRecordMetadata, dev: string, runId: string): Promise<boolean>

  abstract markRecordsSeen(indexName: string, records: FileContentIdentity[], runId: string): Promise<boolean>

  abstract deleteUnseenRecords(indexName: string, runId: string): Promise<number>

  abstract cleanIndexes(indexSuffixes: string[]): Promise<void>

  abstract dropAllIndexes(): Promise<void>
}
