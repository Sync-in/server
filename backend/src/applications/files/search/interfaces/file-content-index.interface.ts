import type { FileContent } from '../schemas/file-content.interface.js'

export interface FileContentIdentity {
  id: string
  dev: string | null
}

export interface IndexedFileContent extends FileContent, FileContentIdentity {
  dev: string
}

export interface FileContentRecordMetadata extends FileContentIdentity, Pick<FileContent, 'name' | 'path' | 'size' | 'mtime'> {
  seenRunId: string | null
}

export interface FileContentMetadata extends Omit<IndexedFileContent, 'content' | 'matches' | 'score'> {
  realPath: string
  extension: string
}

export interface FileContentSearchRecord extends FileContentIdentity, Omit<FileContent, 'mtime'> {
  mtime: number | string
  sourceIndex: string
}
