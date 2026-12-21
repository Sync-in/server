import type { FILE_REPOSITORY } from '../../core/constants/operations.js'
import type { FileRepositoryIdentity } from '../../core/interfaces/file-repository.interface.js'

export interface FileParseContext {
  realPath: string
  pathPrefix: string
  isDir: boolean
}

export type FileParseContentPath = FileRepositoryIdentity & {
  paths: FileParseContext[]
}

export interface FileContentIndexContext {
  indexName: string
  pathPrefix: string
  regexBasePath?: RegExp
}

export type FileParseTrashRetentionPath = Exclude<FileRepositoryIdentity, { type: FILE_REPOSITORY.SHARE }> & {
  realPath: string
  retentionDays: number
}

export interface FileTrashRetentionIndexContext {
  tableName: string
  regexBasePath: RegExp
}
