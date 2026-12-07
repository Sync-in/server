import { toErrorMessage } from '../../../common/errors.js'
import { Inject, Injectable, Logger } from '@nestjs/common'
import { Cron, CronExpression, Timeout } from '@nestjs/schedule'
import { isNotNull, lte, sql } from 'drizzle-orm'
import { unionAll } from 'drizzle-orm/mysql-core'
import fs from 'node:fs/promises'
import path from 'node:path'
import { currentTimeStamp } from '../../../common/shared.js'
import { configuration } from '../../../configuration/config.environment.js'
import { Cache } from '../../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import { type DBSchema } from '../../../infrastructure/database/interfaces/database.interface.js'
import { getTablesWithFileIdColumn } from '../../../infrastructure/database/utils.js'
import { SharesQueries } from '../../shares/services/shares-queries.service.js'
import { SpaceModel } from '../../spaces/models/space.model.js'
import { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import { existingTemporaryRootFromStorage } from '../../spaces/utils/paths.js'
import { USER_ROLE } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import { users } from '../../users/schemas/users.schema.js'
import { UsersQueries } from '../../users/services/users-queries.service.js'
import { CACHE_QUOTA_TTL, CACHE_TASK_CANCEL_PREFIX, CACHE_TASK_PREFIX, CACHE_TASK_TTL, CACHE_TASK_USER_PREFIX } from '../core/constants/cache.js'
import { FilesUploadSessionManager } from '../operations/services/files-upload-session-manager.service.js'
import { isFileUploadSessionDirectoryName } from '../operations/utils/upload-session.js'
import type { TemporaryDirectoriesByUser, TemporaryDirectorySnapshot } from './file-scheduler.interface.js'
import { FileTask, FileTaskStatus } from '../tasks/models/file-task.js'
import { filesRecents } from '../recents/schemas/files-recents.schema.js'
import { files } from '../core/schemas/files.schema.js'
import { isPathExists, removeFiles, serverTemporaryEntryUserId, temporaryFilePrefix } from '../core/utils/files.js'
import { isActiveTaskStatus } from '../tasks/utils/tasks.js'
import { FilesContentIndexer } from '../search/services/files-content-indexer.service.js'
import { FilesTasksManager } from '../tasks/services/files-tasks-manager.service.js'
import { FilesQuotaManager } from '../quota/services/files-quota-manager.service.js'
import { FilesTrashRetention } from '../trash/services/files-trash-retention.service.js'
import { FILE_VERSION_CACHE_PREFIX } from '../versions/constants/versions.js'
import type { FileVersionLocation, FileVersionMarker } from '../versions/interfaces/file-version.interface.js'
import { FilesVersionStore } from '../versions/services/files-version-store.service.js'

@Injectable()
export class FilesScheduler {
  private readonly TMP_FILE_MAX_AGE = 86_400_000 // one day

  private readonly logger = new Logger(FilesScheduler.name)
  private isQuotaUpdateIsRunning = false
  private isQuotaUpdateEntriesIsRunning = false
  private isTrashCleanupRunning = false
  private isTemporaryCleanupRunning = false

  constructor(
    @Inject(DB_TOKEN_PROVIDER) private readonly db: DBSchema,
    private readonly cache: Cache,
    private readonly filesContentIndexer: FilesContentIndexer,
    private readonly filesQuotaManager: FilesQuotaManager,
    private readonly filesTrashRetention: FilesTrashRetention,
    private readonly spacesQueries: SpacesQueries,
    private readonly sharesQueries: SharesQueries,
    private readonly filesUploadSessionManager: FilesUploadSessionManager,
    private readonly filesVersionStore: FilesVersionStore,
    private readonly usersQueries: UsersQueries
  ) {}

  @Timeout(5_000)
  async onStartup(): Promise<void> {
    try {
      await this.resetContentIndexingState()
      await this.cleanupInterruptedTasks()
      await this.cleanupUserTmpFiles()
      await this.clearRecentFiles()
      await this.updateQuotas()
      // Reattach histories before startup trash cleanup can remove their files.
      await this.forEachVersionRepository((location) => this.filesVersionStore.recoverRepositoryMoves(location))
      await this.cleanupTrashFiles()
    } catch (e) {
      this.logger.error({ tag: this.onStartup.name, msg: toErrorMessage(e) })
    }
  }

  @Timeout(300_000)
  async afterStartup(): Promise<void> {
    try {
      await this.indexContentFiles()
    } catch (e) {
      this.logger.error({ tag: this.afterStartup.name, msg: toErrorMessage(e) })
    }
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async updateStorageAndIndexing() {
    if (this.isQuotaUpdateIsRunning || this.isQuotaUpdateEntriesIsRunning) return
    this.isQuotaUpdateEntriesIsRunning = true
    try {
      await this.filesQuotaManager.updateStorageUsageEntries()
    } catch (e) {
      this.logger.error({ tag: this.updateStorageAndIndexing.name, msg: `update quota error: ${toErrorMessage(e)}` })
    } finally {
      this.isQuotaUpdateEntriesIsRunning = false
    }
    if (!this.filesContentIndexer.isEnabled || (await this.filesContentIndexer.isRunning())) return
    try {
      await this.filesContentIndexer.processIndexingQueue()
    } catch (e) {
      this.logger.error({ tag: this.updateStorageAndIndexing.name, msg: `update indexing error: ${toErrorMessage(e)}` })
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async cleanupTrashFiles() {
    if (this.isTrashCleanupRunning) return
    this.isTrashCleanupRunning = true
    try {
      await this.filesTrashRetention.indexAndCleanTrash()
    } catch (e) {
      this.logger.error({ tag: this.cleanupTrashFiles.name, msg: toErrorMessage(e) })
    } finally {
      this.isTrashCleanupRunning = false
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async cleanupUserTmpFiles(): Promise<void> {
    // Startup and the midnight cron share this cleanup.
    if (this.isTemporaryCleanupRunning) return
    this.isTemporaryCleanupRunning = true
    try {
      this.logger.log({ tag: this.cleanupUserTmpFiles.name, msg: `START` })
      const expiration = Date.now() - this.TMP_FILE_MAX_AGE
      const temporaryDirectories: TemporaryDirectoriesByUser = new Map()
      const temporaryRoots = new Set<string>()
      try {
        const appUsers = await this.db
          .select({
            id: users.id,
            login: users.login,
            role: users.role
          })
          .from(users)

        for (const user of appUsers) {
          const homeTmpPath = user.role === USER_ROLE.LINK ? UserModel.getLinkTmpPath(user.id) : UserModel.getTmpPath(user.login)
          temporaryRoots.add(homeTmpPath)
        }

        if (await isPathExists(configuration.applications.files.spacesPath)) {
          for (const entry of await fs.readdir(configuration.applications.files.spacesPath, { withFileTypes: true })) {
            if (entry.isDirectory()) {
              temporaryRoots.add(SpaceModel.getTmpPath(entry.name))
            }
          }
        }

        const externalRoots = new Set<string>()
        for (const space of await this.spacesQueries.spacesQuotaPaths()) {
          for (const externalPath of space.externalPaths || []) {
            if (typeof externalPath === 'string' && externalPath) externalRoots.add(path.resolve(externalPath))
          }
        }
        for (const share of await this.sharesQueries.sharesQuotaExternalPaths()) {
          if (typeof share.externalPath === 'string' && share.externalPath) externalRoots.add(path.resolve(share.externalPath))
        }
        for (const externalRoot of externalRoots) {
          try {
            const temporaryRoot = await existingTemporaryRootFromStorage(externalRoot)
            if (temporaryRoot) temporaryRoots.add(temporaryRoot)
          } catch (error) {
            this.logger.error({
              tag: this.cleanupUserTmpFiles.name,
              msg: `unable to validate external temporary root ${externalRoot} : ${toErrorMessage(error)}`
            })
          }
        }
        for (const temporaryRoot of temporaryRoots) await this.discoverTemporaryRoot(temporaryRoot, temporaryDirectories)
      } catch (e) {
        this.logger.error({ tag: this.cleanupUserTmpFiles.name, msg: toErrorMessage(e) })
      }
      for (const [userId, directories] of temporaryDirectories) {
        await this.cleanupTemporaryDirectories(userId, [...directories.values()], expiration)
      }
      this.logger.log({ tag: this.cleanupUserTmpFiles.name, msg: `END` })
    } finally {
      this.isTemporaryCleanupRunning = false
    }
  }

  @Cron(CronExpression.EVERY_8_HOURS)
  async clearRecentFiles(): Promise<void> {
    const keepNumber = 100
    let nbCleared = 0
    try {
      for (const fk of [filesRecents.ownerId, filesRecents.spaceId, filesRecents.shareId]) {
        const [r] = await this.db.execute(sql`
          DELETE
          FROM ${filesRecents}
          WHERE ${fk} IS NOT NULL
            AND (${fk}, ${filesRecents.id}) NOT IN (SELECT repositoryId, id
                           FROM (SELECT ${fk} AS repositoryId,
                                        id,
                                        ROW_NUMBER() OVER (PARTITION BY ${fk} ORDER BY ${filesRecents.mtime} DESC) AS rn
                                 FROM ${filesRecents}
                                 WHERE ${fk} IS NOT NULL) AS ranked
                           WHERE ranked.rn <= ${keepNumber})
        `)
        nbCleared += r.affectedRows
      }
    } catch (e) {
      this.logger.error({ tag: this.clearRecentFiles.name, msg: toErrorMessage(e) })
    }
    this.logger.log({ tag: this.clearRecentFiles.name, msg: `${nbCleared} records cleared` })
  }

  @Cron(CronExpression.EVERY_4_HOURS)
  async indexContentFiles(): Promise<void> {
    // queue a full content indexing request, it will be consumed by the minute scheduler
    if (await this.filesContentIndexer.requestFullIndexing()) {
      this.logger.verbose({ tag: this.indexContentFiles.name, msg: 'full indexing requested' })
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_4AM, { waitForCompletion: true })
  // Remove files that are no longer referenced by any relation.
  async deleteOrphanFiles() {
    this.logger.log({ tag: this.deleteOrphanFiles.name, msg: `START` })
    const selects: any[] = []
    for (const table of getTablesWithFileIdColumn()) {
      selects.push(this.db.selectDistinct({ id: table.fileId }).from(table).where(isNotNull(table.fileId)))
    }
    if (selects.length === 0) {
      this.logger.warn({ tag: this.deleteOrphanFiles.name, msg: `no tables with fileId column` })
      return
    }
    const unionSub = (selects.length === 1 ? selects[0] : unionAll(...(selects as [any, any, ...any[]]))).as('u')
    // Debug
    // const [preview] = (await this.db.execute(sql`
    //   SELECT f.id
    //   FROM ${files} AS f
    //   LEFT JOIN ${unionSub} ON ${unionSub.id} = f.id
    //   WHERE ${unionSub.id} IS NULL
    // `)) as any[]
    // console.log(preview.length, preview)
    const deleteQuery = sql`
      DELETE f
      FROM ${files} AS f
      LEFT JOIN ${unionSub} ON ${unionSub.id} = f.id
      WHERE ${unionSub.id} IS NULL
    `
    try {
      await this.db.transaction(async (tx) => {
        const [r] = await tx.execute(deleteQuery)
        this.logger.log({ tag: this.deleteOrphanFiles.name, msg: `files: ${r.affectedRows}` })
      })
    } catch (e) {
      this.logger.log({ tag: this.deleteOrphanFiles.name, msg: toErrorMessage(e) })
    }
    this.logger.log({ tag: this.deleteOrphanFiles.name, msg: `END` })
  }

  @Cron(CronExpression.EVERY_HOUR)
  async updateQuotas() {
    if (this.isQuotaUpdateIsRunning) return
    this.isQuotaUpdateIsRunning = true
    this.logger.log({ tag: this.updateQuotas.name, msg: 'Personals - START' })
    try {
      await this.filesQuotaManager.updatePersonalSpacesQuota()
    } catch (e) {
      this.logger.error({ tag: this.updateQuotas.name, msg: `Personals - ${toErrorMessage(e)}` })
    }
    this.logger.log({ tag: this.updateQuotas.name, msg: 'Personals - END' })
    this.logger.log({ tag: this.updateQuotas.name, msg: 'Spaces - START' })
    try {
      await this.filesQuotaManager.updateSpacesQuota()
    } catch (e) {
      this.logger.error({ tag: this.updateQuotas.name, msg: `Spaces - ${toErrorMessage(e)}` })
    }
    this.logger.log({ tag: this.updateQuotas.name, msg: 'Spaces - END' })
    this.logger.log({ tag: this.updateQuotas.name, msg: 'Share External Paths - START' })
    try {
      await this.filesQuotaManager.updateSharesExternalPathQuota()
    } catch (e) {
      this.logger.error({ tag: this.updateQuotas.name, msg: `Share External Paths - ${toErrorMessage(e)}` })
    }
    this.logger.log({ tag: this.updateQuotas.name, msg: 'Share External Paths - END' })
    this.isQuotaUpdateIsRunning = false
  }

  @Cron(CronExpression.EVERY_5_MINUTES, { waitForCompletion: true })
  async pruneMarkedHistories(): Promise<void> {
    // Apply retention to changed histories without scanning their repositories.
    if (!this.filesVersionStore.enabled) return
    const now = Date.now()
    let externalPaths: ReadonlySet<string> | undefined
    try {
      const keys = await this.cache.keys(FILE_VERSION_CACHE_PREFIX + '*')
      if (keys.length) this.logger.verbose({ tag: this.pruneMarkedHistories.name, msg: `Processing ${keys.length} retention marker(s)` })
      for (const key of keys) {
        try {
          const marker: FileVersionMarker | undefined = await this.cache.get(key)
          if (!marker) continue
          const target = this.filesVersionStore.resolveTarget(marker.target)
          if (target) {
            if (target.location.type === 'external') {
              externalPaths ??= (await this.listExternalVersionRepositories()).resolvedPaths
              if (!externalPaths.has(target.location.externalPath)) continue
            }
            const { removed, needsRetry } = await this.filesVersionStore.prune(target, now)
            if (removed && target.quotaEventKey) await this.cache.set(target.quotaEventKey, true, CACHE_QUOTA_TTL)
            // Retry failures that prevented the revision from reaching the daily cleanup directory.
            if (needsRetry) continue
          } else {
            this.logger.verbose({ tag: this.pruneMarkedHistories.name, msg: `Dropping marker for an invalid location: ${key}` })
          }
          // A revision published during retention may have renewed this marker.
          if (!(await this.cache.compareAndSwap({ key, expectedVersion: marker.version }))) {
            this.logger.verbose({ tag: this.pruneMarkedHistories.name, msg: `Marker changed while processing ${target?.sourcePath ?? key}` })
          }
        } catch (error) {
          this.logger.warn(toErrorMessage(error))
        }
      }
    } catch (error) {
      this.logger.warn(toErrorMessage(error))
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { waitForCompletion: true })
  async pruneRepositories(): Promise<void> {
    if (!this.filesVersionStore.enabled) return
    const now = Date.now()
    const visited = new Set<string>()
    await this.forEachVersionRepository(async (location) => {
      const quotaEventKey = await this.filesVersionStore.pruneRepository(location, visited, now)
      if (quotaEventKey) await this.cache.set(quotaEventKey, true, CACHE_QUOTA_TTL)
    })
  }

  private async forEachVersionRepository(operation: (location: FileVersionLocation) => Promise<void>): Promise<void> {
    // Scan native repositories and the external repositories still attached.
    try {
      const [personal, external] = await Promise.all([
        this.usersQueries.selectUsers(['id', 'login'], [lte(users.role, USER_ROLE.USER)]).catch((error: unknown) => {
          this.logger.warn({ tag: this.forEachVersionRepository.name, msg: toErrorMessage(error) })
          return []
        }),
        this.listExternalVersionRepositories()
      ])
      const locations: FileVersionLocation[] = [
        ...personal.map(({ id, login }) => ({ type: 'user' as const, id, login, relativePath: '' })),
        ...external.spaces.map(({ id, alias }) => ({ type: 'space' as const, id, alias, relativePath: '' })),
        ...Array.from(external.resolvedPaths, (externalPath) => ({ type: 'external' as const, externalPath, relativePath: '' }))
      ]
      for (const location of locations) {
        try {
          await operation(location)
        } catch (error) {
          this.logger.warn({ tag: this.forEachVersionRepository.name, msg: toErrorMessage(error) })
        }
      }
    } catch (error) {
      this.logger.warn({ tag: this.forEachVersionRepository.name, msg: toErrorMessage(error) })
    }
  }

  private async listExternalVersionRepositories() {
    // Resolve currently attached paths and skip unavailable volumes.
    const [spaces, shares] = await Promise.allSettled([this.spacesQueries.spacesQuotaPaths(), this.sharesQueries.sharesQuotaExternalPaths()])
    const activePaths = new Set<string>()
    if (spaces.status === 'fulfilled') {
      for (const space of spaces.value) {
        for (const externalPath of space.externalPaths || []) {
          if (typeof externalPath === 'string' && externalPath) activePaths.add(path.resolve(externalPath))
        }
      }
    } else {
      this.logger.warn({ tag: this.listExternalVersionRepositories.name, msg: toErrorMessage(spaces.reason) })
    }
    if (shares.status === 'fulfilled') {
      for (const { externalPath } of shares.value) {
        if (externalPath) activePaths.add(path.resolve(externalPath))
      }
    } else {
      this.logger.warn({ tag: this.listExternalVersionRepositories.name, msg: toErrorMessage(shares.reason) })
    }
    const resolvedPaths = new Set<string>()
    for (const externalPath of activePaths) {
      try {
        resolvedPaths.add(await fs.realpath(externalPath))
      } catch (error) {
        this.logger.verbose({ tag: this.listExternalVersionRepositories.name, msg: toErrorMessage(error) })
      }
    }
    return { spaces: spaces.status === 'fulfilled' ? spaces.value : [], resolvedPaths }
  }

  private registerTemporaryEntry(temporaryDirectories: TemporaryDirectoriesByUser, userId: number, temporaryPath: string, fileName: string): void {
    let userDirectories = temporaryDirectories.get(userId)
    if (!userDirectories) {
      userDirectories = new Map()
      temporaryDirectories.set(userId, userDirectories)
    }
    let snapshot = userDirectories.get(temporaryPath)
    if (!snapshot) {
      snapshot = { fileNames: [], path: temporaryPath }
      userDirectories.set(temporaryPath, snapshot)
    }
    snapshot.fileNames.push(fileName)
  }

  private async discoverTemporaryRoot(temporaryPath: string, temporaryDirectories: TemporaryDirectoriesByUser): Promise<void> {
    try {
      const stats = await fs.lstat(temporaryPath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      })
      if (!stats) return
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        this.logger.warn({ tag: this.cleanupUserTmpFiles.name, msg: `ignore invalid temporary root ${temporaryPath}` })
        return
      }
      for (const fileName of await fs.readdir(temporaryPath)) {
        const userId = serverTemporaryEntryUserId(fileName)
        if (userId !== undefined) this.registerTemporaryEntry(temporaryDirectories, userId, temporaryPath, fileName)
      }
    } catch (e) {
      this.logger.error({ tag: this.cleanupUserTmpFiles.name, msg: `unable to browse ${temporaryPath} : ${toErrorMessage(e)}` })
    }
  }

  private async cleanupTemporaryDirectories(userId: number, snapshots: TemporaryDirectorySnapshot[], expiration: number): Promise<void> {
    if (snapshots.length === 0) return

    // Upload sessions have their own filesystem lock and expiry rules. Clean them without
    // depending on task metadata from the cache.
    for (const snapshot of snapshots) {
      const taskFileNames: string[] = []
      for (const fileName of snapshot.fileNames) {
        if (isFileUploadSessionDirectoryName(fileName)) {
          await this.cleanupUploadSession(path.join(snapshot.path, fileName), expiration)
        } else {
          taskFileNames.push(fileName)
        }
      }
      snapshot.fileNames = taskFileNames
    }
    if (snapshots.every((snapshot) => snapshot.fileNames.length === 0)) return

    let protectedPrefixes: string[]
    try {
      // Tasks are stored before their staging entries are created. Reading the cache after all
      // snapshots guarantees that concurrent entries are either protected or left for the next pass.
      protectedPrefixes = await this.taskPrefixes(userId)
    } catch (e) {
      this.logger.error({ tag: this.cleanupUserTmpFiles.name, msg: `unable to resolve temporary files for user ${userId} : ${toErrorMessage(e)}` })
      return
    }
    for (const snapshot of snapshots) {
      for (const fileName of snapshot.fileNames) {
        if (protectedPrefixes.some((prefix) => fileName.startsWith(prefix))) continue
        await this.removeTmpFile(path.join(snapshot.path, fileName), expiration)
      }
    }
  }

  private async taskPrefixes(userId: number): Promise<string[]> {
    const keys = await this.cache.keys(FilesTasksManager.getCacheKey(userId))
    const tasks: (FileTask | null | undefined)[] = keys.length ? await this.cache.mget(keys) : []
    return tasks.filter((task): task is FileTask => Boolean(task?.id && task?.type)).map((task) => temporaryFilePrefix(userId, task.type, task.id))
  }

  private async removeTmpFile(rPath: string, expiration: number): Promise<void> {
    try {
      const stats = await fs.lstat(rPath)
      if (stats.mtimeMs >= expiration) return
      await removeFiles(rPath)
    } catch (e) {
      this.logger.error({ tag: this.cleanupUserTmpFiles.name, msg: `unable to remove ${rPath} : ${toErrorMessage(e)}` })
    }
  }

  private async cleanupUploadSession(rPath: string, expiration: number): Promise<void> {
    try {
      await this.filesUploadSessionManager.cleanupExpired(rPath, expiration)
    } catch (e) {
      this.logger.error({ tag: this.cleanupUserTmpFiles.name, msg: `unable to remove ${rPath} : ${toErrorMessage(e)}` })
    }
  }

  private async cleanupInterruptedTasks(): Promise<void> {
    try {
      let nb = 0
      let nbCancellationRequests = 0
      let nbUserTaskCounters = 0
      // The in-memory queue and abort watchers are lost on process restart; cached active tasks cannot be resumed safely.
      const keys = await this.cache.keys(`${CACHE_TASK_PREFIX}-*`)
      for (const key of keys) {
        if (key.startsWith(`${CACHE_TASK_CANCEL_PREFIX}-`)) {
          // Cancellation requests only target live abort watchers, so they are stale after startup.
          await this.cache.del(key)
          nbCancellationRequests++
          continue
        }
        if (key.startsWith(`${CACHE_TASK_USER_PREFIX}-`)) {
          // Running counters are runtime state; keeping them would block new tasks from claiming slots.
          await this.cache.del(key)
          nbUserTaskCounters++
          continue
        }
        const task = await this.cache.get(key)
        if (task && isActiveTaskStatus(task.status)) {
          // Do not requeue filesystem operations here: they are not guaranteed to be idempotent.
          task.status = FileTaskStatus.ERROR
          task.result = 'Interrupted'
          task.endedAt = currentTimeStamp(null, true)
          nb++
          await this.cache.set(key, task, CACHE_TASK_TTL)
        }
      }
      this.logger.log({
        tag: this.cleanupInterruptedTasks.name,
        msg: `${nb} tasks cleaned, ${nbCancellationRequests} cancellation requests cleared, ${nbUserTaskCounters} user task counters cleared`
      })
    } catch (e) {
      this.logger.error({ tag: this.cleanupInterruptedTasks.name, msg: toErrorMessage(e) })
    }
  }

  private async resetContentIndexingState(): Promise<void> {
    await this.filesContentIndexer.resetIndexingRuntimeState()
    this.logger.log({ tag: this.resetContentIndexingState.name, msg: `done` })
  }
}
