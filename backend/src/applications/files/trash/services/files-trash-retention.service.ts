import { toErrorMessage } from '../../../../common/errors.js'
import { Inject, Injectable, Logger } from '@nestjs/common'
import { DB_TOKEN_PROVIDER } from '../../../../infrastructure/database/constants.js'
import { type DBSchema } from '../../../../infrastructure/database/interfaces/database.interface.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import { users } from '../../../users/schemas/users.schema.js'
import { and, eq, inArray, lte, SQL, sql } from 'drizzle-orm'
import { USER_ROLE } from '../../../users/constants/user.js'
import { UserModel } from '../../../users/models/user.model.js'
import { FilesManager } from '../../core/services/files-manager.service.js'
import { FilesQueries } from '../../core/services/files-queries.service.js'
import type { FileDBProps } from '../../core/interfaces/file-db-props.interface.js'
import type { FileStats } from '../../core/interfaces/file-stats.interface.js'
import { fileStats, getFileStats, isPathExists, isPathInside, removeFiles } from '../../core/utils/files.js'
import { spaces } from '../../../spaces/schemas/spaces.schema.js'
import { SpaceModel } from '../../../spaces/models/space.model.js'
import { configuration } from '../../../../configuration/config.environment.js'
import { genIndexingKey, genRunId } from '../../search/utils/indexing.js'
import { createTableFilesTrash, FILES_TRASH_TABLE_PREFIX } from '../schemas/files-trash.schema.js'
import { FileParseTrashRetentionPath, FileTrashRetentionIndexContext } from '../../search/interfaces/file-parse-index.js'
import { escapePath } from '../../../../common/functions.js'
import { MySqlQueryResult } from 'drizzle-orm/mysql2'
import { FileTrash, FileTrashCleanupResult, FileTrashRecordMetadata, FileTrashRecordMetadataMap } from '../schemas/file-trash.interface.js'
import fs from 'fs/promises'
import path from 'node:path'
import type { FilesTrashRetentionConfig } from '../../files.config.js'
import { FilesVersions } from '../../versions/services/files-versions.service.js'

@Injectable()
export class FilesTrashRetention {
  private readonly logger = new Logger(FilesTrashRetention.name)
  private readonly trashRetention: FilesTrashRetentionConfig = configuration.applications.files.trashRetention
  private readonly fileBatchSize = 1000

  constructor(
    @Inject(DB_TOKEN_PROVIDER) private readonly db: DBSchema,
    private readonly filesVersions: FilesVersions,
    private readonly filesManager: FilesManager,
    private readonly filesQueries: FilesQueries
  ) {}

  async indexAndCleanTrash(userIds?: string[], spaceIds?: string[]): Promise<void> {
    for (const p of await this.allPaths(userIds, spaceIds)) {
      const tableName = this.getTableName(genIndexingKey(p.id, p.type))
      if (!(await this.createTable(tableName))) {
        continue
      }
      // this run id marks records still present on the filesystem; old run ids become stale DB rows after the scan.
      const runId = genRunId()
      const context: FileTrashRetentionIndexContext = {
        tableName: tableName,
        regexBasePath: new RegExp(`^/?${escapePath(p.realPath)}/?`)
      }
      let indexedRecords = 0
      let errorRecords = 0
      let scannedRecords = 0

      const processBatch = async (batch: FileTrash[]): Promise<void> => {
        const result = await this.indexTrashBatch(tableName, runId, batch)
        indexedRecords += result.indexedRecords
        errorRecords += result.errorRecords
        scannedRecords += batch.length
      }

      let batch: FileTrash[] = []
      for await (const fileTrash of this.parseFiles(p.realPath, context)) {
        batch.push(fileTrash)
        if (batch.length >= this.fileBatchSize) {
          await processBatch(batch)
          batch = []
        }
      }
      await processBatch(batch)

      // The scan is the source of truth for this disposable retention table:
      // records not seen in this run are removed before applying retention.
      const deletedRecords = await this.deleteUnseenRecords(tableName, runId)
      if (deletedRecords === null) {
        this.logger.error({ tag: this.indexAndCleanTrash.name, msg: `${tableName} - cleanup skipped because unseen records could not be deleted` })
        continue
      }
      const expiredRecords = await this.cleanupExpiredRecords(tableName, p)
      const totalErrorRecords = errorRecords + expiredRecords.errorRecords

      if (scannedRecords === 0 && indexedRecords === 0 && deletedRecords === 0 && expiredRecords.deletedRecords === 0) {
        this.dropTable(tableName).catch((e: Error) =>
          this.logger.error({ tag: this.indexAndCleanTrash.name, msg: `${tableName} - unable to drop table : ${toErrorMessage(e)}` })
        )
        this.logger.verbose({ tag: this.indexAndCleanTrash.name, msg: `${tableName} - no data: index not stored` })
      } else if (indexedRecords === 0 && totalErrorRecords === 0 && deletedRecords === 0 && expiredRecords.deletedRecords === 0) {
        this.logger.verbose({ tag: this.indexAndCleanTrash.name, msg: `${tableName} - no changes` })
      } else {
        this.logger.log({
          tag: this.indexAndCleanTrash.name,
          msg: `${tableName} - indexed: ${indexedRecords - errorRecords}, deleted: ${deletedRecords}, expired: ${expiredRecords.deletedRecords}, errors: ${totalErrorRecords}`
        })
      }
    }
  }

  private async indexTrashBatch(tableName: string, runId: string, batch: FileTrash[]): Promise<{ indexedRecords: number; errorRecords: number }> {
    if (!batch.length) {
      return { indexedRecords: 0, errorRecords: 0 }
    }

    const dbRecords = await this.getRecordMetadataByIds(
      tableName,
      batch.map((f) => f.id)
    )
    const seenRecordIds: FileTrash['id'][] = []
    let indexedRecords = 0
    let errorRecords = 0

    for (const fileTrash of batch) {
      const dbRecord = dbRecords.get(fileTrash.id)
      if (dbRecord && dbRecord.path === fileTrash.path && dbRecord.isDir === fileTrash.isDir) {
        // unchanged records are not upserted, so they are marked as seen in bulk after the batch.
        seenRecordIds.push(fileTrash.id)
        continue
      }

      if ((await this.insertRecord(tableName, fileTrash, runId)) === false) {
        // A failed refresh may leave an old path/isDir in DB; do not mark it seen.
        // `deleteUnseenRecords` will discard the stale row instead of retaining unsafe metadata.
        errorRecords++
      }
      indexedRecords++
    }

    if (!(await this.markRecordsSeen(tableName, seenRecordIds, runId))) {
      throw new Error(`${tableName} - unable to mark records as seen`)
    }

    return { indexedRecords, errorRecords }
  }

  private async allPaths(userIds?: string[], spaceIds?: string[]): Promise<FileParseTrashRetentionPath[]> {
    const hasNoFilters = userIds === undefined && spaceIds === undefined
    const includeUsers = this.trashRetention.users !== false && (hasNoFilters || !!userIds?.length)
    const includeSpaces = this.trashRetention.spaces !== false && (hasNoFilters || !!spaceIds?.length)

    const [userPaths, spacePaths] = await Promise.all([includeUsers ? this.userPaths(userIds) : [], includeSpaces ? this.spacePaths(spaceIds) : []])

    return [...userPaths, ...spacePaths]
  }

  private async userPaths(userIds?: string[]): Promise<FileParseTrashRetentionPath[]> {
    if (this.trashRetention.users === false) return []
    const retentionDays = this.trashRetention.users
    const paths: FileParseTrashRetentionPath[] = []
    for (const user of await this.db
      .select({
        id: users.id,
        login: users.login
      })
      .from(users)
      .where(and(...[lte(users.role, USER_ROLE.USER), ...(userIds ? [inArray(users.id, userIds)] : [])]))) {
      const userTrashPath = UserModel.getTrashPath(user.login)
      if (!(await isPathExists(userTrashPath))) {
        this.logger.warn({ tag: this.userPaths.name, msg: `user trash path does not exist : ${userTrashPath}` })
        continue
      }
      paths.push({ id: user.id, type: FILE_REPOSITORY.USER, realPath: userTrashPath, retentionDays })
    }
    return paths
  }

  private async spacePaths(spaceIds?: string[]): Promise<FileParseTrashRetentionPath[]> {
    if (this.trashRetention.spaces === false) return []
    const retentionDays = this.trashRetention.spaces
    const paths: FileParseTrashRetentionPath[] = []
    for (const space of await this.db
      .select({
        id: spaces.id,
        alias: spaces.alias
      })
      .from(spaces)
      .where(and(eq(spaces.enabled, true), ...(spaceIds ? [inArray(spaces.id, spaceIds)] : [])))) {
      const spaceTrashPath = SpaceModel.getTrashPath(space.alias)
      if (!(await isPathExists(spaceTrashPath))) {
        this.logger.warn({ tag: this.spacePaths.name, msg: `space trash path does not exist : ${spaceTrashPath}` })
        continue
      }
      paths.push({ id: space.id, type: FILE_REPOSITORY.SPACE, realPath: spaceTrashPath, retentionDays })
    }
    return paths
  }

  private async *parseFiles(dir: string, context: FileTrashRetentionIndexContext): AsyncGenerator<FileTrash> {
    try {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const realPath = path.join(entry.parentPath, entry.name)
        const fileContent = await this.analyzeFile(realPath, context)
        if (fileContent !== null) {
          yield fileContent
        }
        if (entry.isDirectory()) {
          yield* this.parseFiles(realPath, context)
        }
      }
    } catch (e) {
      this.logger.warn({ tag: this.parseFiles.name, msg: `${context.tableName} - unable to parse: ${dir} - ${toErrorMessage(e)}` })
    }
  }

  private async analyzeFile(realPath: string, context: FileTrashRetentionIndexContext): Promise<FileTrash | null> {
    let stats: FileStats
    try {
      stats = await getFileStats(realPath, { followSymlinks: false })
    } catch (e) {
      this.logger.warn({ tag: this.analyzeFile.name, msg: `unable to stats: ${realPath} - ${toErrorMessage(e)}` })
      return null
    }
    const filePath = realPath.replace(context.regexBasePath, '')

    return {
      id: stats.ino,
      path: filePath,
      isDir: stats.isDirectory()
    } satisfies FileTrash
  }

  private getTableName(indexSuffix: string): string {
    return `${FILES_TRASH_TABLE_PREFIX}${indexSuffix}`
  }

  private async createTable(tableName: string): Promise<boolean> {
    try {
      await this.db.execute(createTableFilesTrash(tableName))
      return true
    } catch (e) {
      this.logger.error({ tag: this.createTable.name, msg: `${tableName} : ${toErrorMessage(e)}` })
      return false
    }
  }

  private async dropTable(tableName: string): Promise<boolean> {
    try {
      await this.db.execute(sql`DROP TABLE IF EXISTS ${sql.identifier(tableName)} `)
      return true
    } catch (e) {
      this.logger.error({ tag: this.dropTable.name, msg: `${tableName} : ${toErrorMessage(e)}` })
      return false
    }
  }

  private async getRecordMetadataByIds(tableName: string, ids: FileTrash['id'][]): Promise<FileTrashRecordMetadataMap> {
    if (!ids.length) {
      return new Map()
    }
    const [r]: { id: string; path: string; isDir: boolean }[][] = (await this.db.execute(
      sql`SELECT CAST(id AS CHAR) AS id, path, isDir FROM ${sql.identifier(tableName)} WHERE id IN (${idsSqlList(ids)})`
    )) as MySqlQueryResult
    return new Map(r.map((row) => [row.id, { path: row.path, isDir: Boolean(row.isDir) }] satisfies [FileTrash['id'], FileTrashRecordMetadata]))
  }

  private async markRecordsSeen(tableName: string, ids: FileTrash['id'][], runId: string): Promise<boolean> {
    if (!ids.length) return true
    try {
      await this.db.execute(sql`UPDATE ${sql.identifier(tableName)} SET seen_run_id = ${runId} WHERE id IN (${idsSqlList(ids)})`)
      return true
    } catch (e) {
      this.logger.error({ tag: this.markRecordsSeen.name, msg: `${tableName} : ${toErrorMessage(e)}` })
    }
    return false
  }

  private async insertRecord(tableName: string, ft: FileTrash, runId: string): Promise<boolean> {
    try {
      await this.db.execute(sql`
          INSERT INTO ${sql.identifier(tableName)} (id, path, isDir, seen_run_id)
          VALUES (${ft.id}, ${ft.path}, ${ft.isDir}, ${runId})
          -- If an inode is reused or moved inside trash, restart retention for the new metadata.
          ON DUPLICATE KEY UPDATE path    = VALUES(path),
                                  isDir   = VALUES(isDir),
                                  deletedAt = CURRENT_DATE,
                                  seen_run_id = VALUES(seen_run_id)
      `)
      return true
    } catch (e) {
      this.logger.error({ tag: this.insertRecord.name, msg: `${tableName} : ${toErrorMessage(e)}` })
    }
    return false
  }

  private async deleteUnseenRecords(tableName: string, runId: string): Promise<number | null> {
    try {
      const [r] = await this.db.execute(sql`DELETE FROM ${sql.identifier(tableName)} WHERE seen_run_id IS NULL OR seen_run_id <> ${runId}`)
      return r.affectedRows ?? 0
    } catch (e) {
      this.logger.error({ tag: this.deleteUnseenRecords.name, msg: `${tableName} : ${toErrorMessage(e)}` })
    }
    return null
  }

  private async cleanupExpiredRecords(tableName: string, repository: FileParseTrashRetentionPath): Promise<FileTrashCleanupResult> {
    const fileResult = await this.cleanupExpiredRecordsByType(tableName, repository, false)
    const dirResult = await this.cleanupExpiredRecordsByType(tableName, repository, true)

    return {
      deletedRecords: fileResult.deletedRecords + dirResult.deletedRecords,
      errorRecords: fileResult.errorRecords + dirResult.errorRecords
    }
  }

  private async cleanupExpiredRecordsByType(
    tableName: string,
    repository: FileParseTrashRetentionPath,
    isDir: boolean
  ): Promise<FileTrashCleanupResult> {
    // Process fixed-size pages. Filesystem failures are kept in DB and retried on a later run.
    // They are ignored only for the current run so later eligible records are not blocked.
    const result: FileTrashCleanupResult = { deletedRecords: 0, errorRecords: 0 }
    const ignoredIds: FileTrash['id'][] = []

    while (true) {
      const expiredRecords = await this.getExpiredRecords(tableName, isDir, repository.retentionDays, [...ignoredIds])
      if (!expiredRecords.length) {
        break
      }

      const deletedIds: FileTrash['id'][] = []
      for (const record of expiredRecords) {
        if (await this.deleteTrashRecordFile(repository, record)) {
          deletedIds.push(record.id)
        } else {
          result.errorRecords++
          ignoredIds.push(record.id)
        }
      }

      if (!deletedIds.length) {
        continue
      }

      const deletedRecords = await this.deleteRecordsByIds(tableName, deletedIds)
      if (deletedRecords === null) {
        result.errorRecords += deletedIds.length
        break
      }
      result.deletedRecords += deletedRecords

      if (deletedRecords < deletedIds.length) {
        result.errorRecords += deletedIds.length - deletedRecords
        break
      }
    }

    return result
  }

  private async getExpiredRecords(
    tableName: string,
    isDir: boolean,
    retentionDays: number,
    ignoredIds: FileTrash['id'][] = []
  ): Promise<FileTrash[]> {
    const ignoredRecordsFilter = ignoredIds.length ? sql`AND trash_record.id NOT IN (${idsSqlList(ignoredIds)})` : sql``
    const escapedRecordPath = sql`REPLACE(REPLACE(REPLACE(trash_record.path, '=', '=='), '%', '=%'), '_', '=_')`
    // Directories are eligible only after their indexed children are gone.
    // Once selected, removeFiles can delete any remaining filesystem content recursively.
    const emptyDirectoryFilter = isDir
      ? sql`
          AND NOT EXISTS (SELECT 1
                          FROM ${sql.identifier(tableName)} AS child
                          WHERE child.id <> trash_record.id
                            AND child.path LIKE CONCAT(${escapedRecordPath}, '/%') ESCAPE '=')
      `
      : sql``
    // Keep the predicate and ordering aligned with the (isDir, deletedAt) index.
    const req = sql`
      SELECT CAST(trash_record.id AS CHAR) AS id, trash_record.path, trash_record.isDir, trash_record.deletedAt
      FROM ${sql.identifier(tableName)} AS trash_record
      WHERE trash_record.deletedAt < DATE_SUB(CURRENT_DATE, INTERVAL ${retentionDays} DAY)
        AND trash_record.isDir = ${isDir}
        ${ignoredRecordsFilter}
        ${emptyDirectoryFilter}
      ORDER BY trash_record.deletedAt, trash_record.id
      LIMIT ${this.fileBatchSize}
    `
    const [r]: { id: string; path: string; isDir: boolean; deletedAt: Date }[][] = (await this.db.execute(req)) as MySqlQueryResult
    return r.map((row) => ({ id: row.id, path: row.path, isDir: Boolean(row.isDir), deletedAt: row.deletedAt }) satisfies FileTrash)
  }

  private async deleteRecordsByIds(tableName: string, ids: FileTrash['id'][]): Promise<number | null> {
    if (!ids.length) {
      return 0
    }
    try {
      const [r] = await this.db.execute(sql`DELETE FROM ${sql.identifier(tableName)} WHERE id IN (${idsSqlList(ids)})`)
      if (r.affectedRows !== ids.length) {
        this.logger.warn({ tag: this.deleteRecordsByIds.name, msg: `${tableName} - deleted : ${r.affectedRows}/${ids.length}` })
      }
      return r.affectedRows ?? 0
    } catch (e) {
      this.logger.error({ tag: this.deleteRecordsByIds.name, msg: `${tableName} : ${toErrorMessage(e)}` })
    }
    return null
  }

  private async deleteTrashRecordFile(repository: FileParseTrashRetentionPath, ft: FileTrash): Promise<boolean> {
    try {
      const realPath = this.resolveTrashRecordPath(repository.realPath, ft)
      const dbFile = {
        ...(repository.type === FILE_REPOSITORY.USER ? { ownerId: repository.id } : { spaceId: repository.id }),
        inTrash: true,
        path: ft.path
      }
      const fileIds = await this.fileIdsForTrashRecord(dbFile, ft.isDir, repository.realPath, realPath)
      await this.filesVersions.removeWithHistory({ dbFile, realPath }, () => {
        if (!fileIds.length) return removeFiles(realPath)
        return this.filesManager.deletePermanentFileRecords(dbFile, ft.isDir, () => removeFiles(realPath), fileIds)
      })
      return true
    } catch (e) {
      this.logger.error({ tag: this.deleteTrashRecordFile.name, msg: `${repository.realPath}/${ft.path} : ${toErrorMessage(e)}` })
    }
    return false
  }

  private async fileIdsForTrashRecord(dbFile: FileDBProps, isDir: boolean, trashRoot: string, realPath: string): Promise<string[]> {
    const candidates = await this.filesQueries.selectFileLocations(dbFile, isDir)
    if (!candidates.length) return []

    const targetStats = await fileStats(realPath)
    const depth = path.relative(trashRoot, realPath).split(path.sep).length
    const fileIds: string[] = []
    for (const file of candidates) {
      const candidatePath = path.resolve(trashRoot, file.path, file.name)
      if (!isPathInside(trashRoot, candidatePath)) continue
      // Compare the subtree root so missing descendants can be removed with the expired directory.
      const candidateRoot = isDir
        ? path.resolve(trashRoot, ...path.relative(trashRoot, candidatePath).split(path.sep).slice(0, depth))
        : candidatePath
      if (candidateRoot === realPath) {
        fileIds.push(file.id)
      } else if (targetStats?.ino && (isDir || targetStats.nlink === 1n)) {
        // Alternate spellings may address the same entry. Keep distinct hard links.
        const stats = await fileStats(candidateRoot)
        if (stats?.ino === targetStats.ino && stats.dev === targetStats.dev) fileIds.push(file.id)
      }
    }
    return fileIds
  }

  private resolveTrashRecordPath(realBasePath: string, ft: Pick<FileTrash, 'path'>): string {
    const basePath = path.resolve(realBasePath)
    const realPath = path.resolve(basePath, ft.path)

    // DB paths are resolved against the trash root and must stay inside it before any filesystem deletion.
    if (isPathInside(basePath, realPath)) {
      return realPath
    }

    throw new Error(`${realPath} is outside trash path ${basePath}`)
  }
}

function idsSqlList(ids: FileTrash['id'][]): SQL {
  return sql.join(
    ids.map((id) => sql`${BigInt(id)}`),
    sql`, `
  )
}
