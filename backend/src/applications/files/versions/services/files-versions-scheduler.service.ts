import { Injectable, Logger } from '@nestjs/common'
import { Cron, CronExpression } from '@nestjs/schedule'
import { lte } from 'drizzle-orm'
import fs from 'node:fs/promises'
import path from 'node:path'
import { toErrorMessage } from '../../../../common/errors.js'
import { Cache } from '../../../../infrastructure/cache/cache.service.js'
import { SharesQueries } from '../../../shares/services/shares-queries.service.js'
import { SpacesQueries } from '../../../spaces/services/spaces-queries.service.js'
import { USER_ROLE } from '../../../users/constants/user.js'
import { users } from '../../../users/schemas/users.schema.js'
import { UsersQueries } from '../../../users/services/users-queries.service.js'
import { CACHE_QUOTA_TTL } from '../../core/constants/cache.js'
import { FILE_VERSION_CACHE_PREFIX } from '../constants/versions.js'
import type { FileVersionLocation, FileVersionMarker } from '../interfaces/file-version.interface.js'
import { FilesVersionStore } from './files-version-store.service.js'

@Injectable()
export class FilesVersionsScheduler {
  private readonly logger = new Logger(FilesVersionsScheduler.name)

  constructor(
    private readonly cache: Cache,
    private readonly store: FilesVersionStore,
    private readonly usersQueries: UsersQueries,
    private readonly spacesQueries: SpacesQueries,
    private readonly sharesQueries: SharesQueries
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES, { waitForCompletion: true })
  async pruneMarkedHistories(): Promise<void> {
    // Apply retention to changed histories without scanning their repositories.
    if (!this.store.enabled) return
    const now = Date.now()
    let externalPaths: ReadonlySet<string> | undefined
    try {
      const keys = await this.cache.keys(FILE_VERSION_CACHE_PREFIX + '*')
      if (keys.length) this.logger.verbose({ tag: this.pruneMarkedHistories.name, msg: `Processing ${keys.length} retention marker(s)` })
      for (const key of keys) {
        try {
          const marker: FileVersionMarker | undefined = await this.cache.get(key)
          if (!marker) continue
          const target = this.store.resolveTarget(marker.target)
          if (target) {
            if (target.location.type === 'external') {
              externalPaths ??= (await this.listExternalRepositories()).resolvedPaths
              if (!externalPaths.has(target.location.externalPath)) continue
            }
            const { removed, needsRetry } = await this.store.prune(target, now)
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
    // Scan native repositories and the external repositories still attached.
    if (!this.store.enabled) return
    const now = Date.now()
    const visited = new Set<string>()
    try {
      const [personal, external] = await Promise.all([
        this.usersQueries.selectUsers(['id', 'login'], [lte(users.role, USER_ROLE.USER)]).catch((error: unknown) => {
          this.logger.warn({ tag: this.pruneRepositories.name, msg: toErrorMessage(error) })
          return []
        }),
        this.listExternalRepositories()
      ])
      const locations: FileVersionLocation[] = [
        ...personal.map(({ id, login }) => ({ type: 'user' as const, id, login, relativePath: '' })),
        ...external.spaces.map(({ id, alias }) => ({ type: 'space' as const, id, alias, relativePath: '' })),
        ...Array.from(external.resolvedPaths, (externalPath) => ({ type: 'external' as const, externalPath, relativePath: '' }))
      ]
      for (const location of locations) {
        try {
          const quotaEventKey = await this.store.pruneRepository(location, visited, now)
          if (quotaEventKey) await this.cache.set(quotaEventKey, true, CACHE_QUOTA_TTL)
        } catch (error) {
          this.logger.warn({ tag: this.pruneRepositories.name, msg: toErrorMessage(error) })
        }
      }
    } catch (error) {
      this.logger.warn({ tag: this.pruneRepositories.name, msg: toErrorMessage(error) })
    }
  }

  private async listExternalRepositories() {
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
      this.logger.warn({ tag: this.listExternalRepositories.name, msg: toErrorMessage(spaces.reason) })
    }
    if (shares.status === 'fulfilled') {
      for (const { externalPath } of shares.value) {
        if (externalPath) activePaths.add(path.resolve(externalPath))
      }
    } else {
      this.logger.warn({ tag: this.listExternalRepositories.name, msg: toErrorMessage(shares.reason) })
    }
    const resolvedPaths = new Set<string>()
    for (const externalPath of activePaths) {
      try {
        resolvedPaths.add(await fs.realpath(externalPath))
      } catch (error) {
        this.logger.verbose({ tag: this.listExternalRepositories.name, msg: toErrorMessage(error) })
      }
    }
    return { spaces: spaces.status === 'fulfilled' ? spaces.value : [], resolvedPaths }
  }
}
