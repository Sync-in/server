import { and, eq, inArray, or, type SQL } from 'drizzle-orm'
import { convertToWhere } from '../../../../infrastructure/database/utils.js'
import type { FileDBProps } from '../interfaces/file-db-props.interface.js'
import { childFilesMatch, files } from './files.schema.js'
import { dirName, fileName, fileStorageScope } from '../utils/files.js'

export function fileLocationFilters(source: FileDBProps, isDir: boolean | undefined, fileIds?: string[]): SQL {
  const target = and(
    eq(files.path, dirName(source.path)),
    eq(files.name, fileName(source.path)),
    isDir === undefined ? undefined : eq(files.isDir, isDir)
  )
  return and(
    ...convertToWhere(files, fileStorageScope(source)),
    isDir === false ? target : or(target, childFilesMatch(source.path)),
    fileIds === undefined ? undefined : inArray(files.id, fileIds)
  )!
}
