import { Injectable, Logger } from '@nestjs/common'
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
export class FilesVersionMaintenance {
  private readonly logger = new Logger(FilesVersionMaintenance.name)
  private isVersionMaintenanceRunning = false

  constructor(
    private readonly cache: Cache,
    private readonly filesVersionStore: FilesVersionStore,
    private readonly usersQueries: UsersQueries,
    private readonly spacesQueries: SpacesQueries,
    private readonly sharesQueries: SharesQueries
  ) {}

  async recoverMoves(): Promise<void> {
    await this.forEachVersionRepository((location) => this.filesVersionStore.recoverRepositoryMoves(location))
  }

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
              // Keep the marker for a later pass if the external binding becomes reachable again.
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

  async pruneRepositories(): Promise<void> {
    // Abandoned transfers and orphaned histories still need cleanup when capture and retention are disabled.
    if (this.isVersionMaintenanceRunning) return
    this.isVersionMaintenanceRunning = true
    try {
      const visited = new Set<string>()
      await this.forEachVersionRepository(async (location) => {
        const quotaEventKey = await this.filesVersionStore.pruneRepository(location, visited, Date.now())
        if (quotaEventKey) await this.cache.set(quotaEventKey, true, CACHE_QUOTA_TTL)
      })
    } finally {
      this.isVersionMaintenanceRunning = false
    }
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
      const repositories: FileVersionLocation[] = [
        ...personal.map((user) => ({ type: 'user' as const, id: user.id, login: user.login, relativePath: '' })),
        ...external.spaces.map((space) => ({ type: 'space' as const, id: space.id, alias: space.alias, relativePath: '' })),
        ...Array.from(external.resolvedPaths, (externalPath) => ({ type: 'external' as const, externalPath, relativePath: '' }))
      ]
      for (const repository of repositories) {
        try {
          await operation(repository)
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
    const nativeSpaces = spaces.status === 'fulfilled' ? spaces.value : []
    for (const space of nativeSpaces) {
      for (const externalPath of space.externalPaths || []) {
        if (typeof externalPath === 'string' && externalPath) activePaths.add(path.resolve(externalPath))
      }
    }
    if (spaces.status === 'rejected') {
      this.logger.warn({ tag: this.listExternalVersionRepositories.name, msg: toErrorMessage(spaces.reason) })
    }
    if (shares.status === 'fulfilled') {
      for (const share of shares.value) {
        if (share.externalPath) activePaths.add(path.resolve(share.externalPath))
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
    return { spaces: nativeSpaces, resolvedPaths }
  }
}
