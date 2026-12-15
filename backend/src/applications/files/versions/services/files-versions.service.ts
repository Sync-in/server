import { ForbiddenException, HttpException, Injectable, Logger, type StreamableFile } from '@nestjs/common'
import type { FastifyReply } from 'fastify'
import mime from 'mime-types'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ACTION } from '../../../../common/constants.js'
import { toErrorMessage } from '../../../../common/errors.js'
import { Cache } from '../../../../infrastructure/cache/cache.service.js'
import { SPACE_ROLE } from '../../../spaces/constants/spaces.js'
import type { FastifySpaceRequest } from '../../../spaces/interfaces/space-request.interface.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { SpacesManager } from '../../../spaces/services/spaces-manager.service.js'
import { SpacesQueries } from '../../../spaces/services/spaces-queries.service.js'
import { canModifySpaceEnv } from '../../../spaces/utils/permissions.js'
import type { UserModel } from '../../../users/models/user.model.js'
import { CACHE_QUOTA_TTL } from '../../core/constants/cache.js'
import { FileEvent } from '../../core/events/file-events.js'
import type { FileMoveCopyObserver } from '../../core/interfaces/copy-move-file.interface.js'
import type { FileEventType } from '../../core/interfaces/file-event.interface.js'
import { FileError, SourceCleanupError } from '../../core/models/file-error.js'
import { copyFileContent, existingParentPath, fileName, genHash, makeDir } from '../../core/utils/files.js'
import { SendFile } from '../../core/utils/send-file.js'
import { FILE_VERSION_CACHE_PREFIX, FILE_VERSION_CACHE_TTL } from '../constants/versions.js'
import type { FileVersionsPage } from '../interfaces/file-version-access.interface.js'
import type {
  FileVersionCreationOptions,
  FileVersionDetachGuard,
  FileVersionDetachTarget,
  FileVersionHistoryIdentity,
  FileVersionIncomingFile,
  FileVersionLocation,
  FileVersionMarker,
  FileVersionMove,
  FileVersionMoveJournal,
  FileVersionMutationTarget,
  FileVersionTarget,
  FileVersionWrite
} from '../interfaces/file-version.interface.js'
import { resolveRevisionCopyParent } from '../utils/version-copy.js'
import { isSameRepository } from '../utils/versions-storage.js'
import { FilesVersionStore } from './files-version-store.service.js'

@Injectable()
export class FilesVersions {
  private readonly logger = new Logger(FilesVersions.name)

  constructor(
    private readonly cache: Cache,
    private readonly store: FilesVersionStore,
    private readonly spacesQueries: SpacesQueries,
    private readonly spacesManager: SpacesManager
  ) {
    // The cache groups retention work across workers. The store keeps the history on disk.
  }

  async listRevisions(user: UserModel, space: SpaceEnv, limit: number, before?: string): Promise<FileVersionsPage> {
    const [versions, copyParent, canDelete] = await Promise.all([
      this.store.listRevisions(user, space, limit, before),
      resolveRevisionCopyParent(this.spacesManager, user, space),
      this.canDeleteRevision(user, space)
    ])
    return { versions, canRestore: canModifySpaceEnv(space), canRestoreCopy: !!copyParent, canDelete }
  }

  async download(req: FastifySpaceRequest, res: FastifyReply, revisionId: string): Promise<StreamableFile> {
    // Serve the selected revision under the current file name for both GET and HEAD.
    try {
      const { path } = await this.store.revisionContent(req.user, req.space, revisionId)
      const name = fileName(req.space.realPath)
      const download = new SendFile(path, name)
      await download.checks()
      const stream = await download.stream(req, res)
      // SendFile sees an extensionless path. Viewers need the MIME type of the download name.
      const contentType = mime.contentType(name)
      if (contentType) res.header('content-type', contentType)
      return stream
    } catch (error) {
      if (error instanceof FileError) throw new HttpException(error.message, error.httpCode, { cause: error })
      throw error
    }
  }

  async setRevisionName(user: UserModel, space: SpaceEnv, revisionId: string, name: string | null): Promise<void> {
    // Metadata edits can release versions for pruning even when the quota is exceeded.
    if (!canModifySpaceEnv(space)) throw new ForbiddenException('You are not allowed to do this action')
    const location = await this.store.setRevisionName(user, space, revisionId, name)
    if (name === null) await this.markHistories([location])
  }

  async deleteRevision(user: UserModel, space: SpaceEnv, revisionId: string): Promise<void> {
    if (!(await this.canDeleteRevision(user, space))) throw new ForbiddenException('You are not allowed to delete file versions')
    await this.store.deleteRevision(user, space, revisionId)
  }

  async deleteAllRevisions(user: UserModel, space: SpaceEnv, expectedRevisionId: string): Promise<void> {
    if (!(await this.canDeleteRevision(user, space))) throw new ForbiddenException('You are not allowed to delete file versions')
    await this.store.deleteAllRevisions(user, space, expectedRevisionId)
  }

  private async canDeleteRevision(user: UserModel, space: SpaceEnv): Promise<boolean> {
    if (user.isLink || space.inTrashRepository || !space.dbFile || space.dbFile.inTrash) return false
    const { ownerId, shareExternalId, spaceId } = space.dbFile
    if (shareExternalId) return user.isAdmin
    if (ownerId) return user.id === ownerId
    if (!spaceId) return false
    if (!space.inSharesRepository) return space.role === SPACE_ROLE.IS_MANAGER

    // A share carries its own permissions. Resolve the caller's role in the backing space.
    const source = space.root?.file?.space
    if (source?.id !== spaceId) return false
    const permissions = await this.spacesQueries.permissions(user.id, source.alias, null)
    return permissions?.id === spaceId && permissions.role === SPACE_ROLE.IS_MANAGER
  }

  async prepareWrite(
    user: UserModel,
    space: SpaceEnv,
    publishedPath: string,
    stagedPath?: string,
    incoming?: FileVersionIncomingFile
  ): Promise<FileVersionWrite | undefined> {
    // Let the upload proceed if preparing a revision or tracking its existing history fails.
    try {
      return await this.store.prepareWrite(user, space, publishedPath, stagedPath, incoming)
    } catch (error) {
      this.logger.warn(toErrorMessage(error))
    }
  }

  async recordWrite(write: FileVersionWrite | undefined, user: UserModel): Promise<FileVersionLocation | undefined> {
    // Record the new live file. A metadata failure still leaves the previous content archived.
    if (!write) return
    try {
      await this.store.recordWrite(write, user)
    } catch (error) {
      this.logger.warn(toErrorMessage(error))
    }
    if (write.publishedRevision) return write.target.location
  }

  async recordFailedWrite(write: FileVersionWrite | undefined): Promise<void> {
    // Keep an archive unless an unchanged live file allows a safe rollback.
    if (!write?.publishedRevision) return
    try {
      if (!(await this.store.recordWrite(write, null))) return
    } catch (error) {
      this.logger.warn({ tag: this.recordFailedWrite.name, msg: toErrorMessage(error) })
    }
    await this.markHistories([write.target.location])

    // Failed writes emit no FileEvent, so mark any retained archive for quota refresh here.
    if (!write.target.quotaEventKey) return
    try {
      if (!(await this.cache.set(write.target.quotaEventKey, true, CACHE_QUOTA_TTL))) {
        this.logger.warn({ tag: this.recordFailedWrite.name, msg: `Could not mark ${write.target.quotaEventKey} for quota refresh` })
      }
    } catch (error) {
      this.logger.warn({ tag: this.recordFailedWrite.name, msg: toErrorMessage(error) })
    }
  }

  async writeInPlace(
    user: UserModel,
    space: SpaceEnv,
    write: () => Promise<void>,
    incoming?: FileVersionIncomingFile
  ): Promise<FileVersionLocation | undefined> {
    // Archive before the in-place write can modify the file.
    const versionWrite = await this.prepareWrite(user, space, space.realPath, undefined, incoming)
    try {
      await write()
    } catch (error) {
      await this.recordFailedWrite(versionWrite)
      throw error
    }
    return this.recordWrite(versionWrite, user)
  }

  async saveEditorFile(user: UserModel, space: SpaceEnv, stagedPath: string, contentLength?: number): Promise<void> {
    // Keep the live inode so the editor can continue to use its document identity.
    const versionTarget = await this.writeInPlace(
      user,
      space,
      () => copyFileContent(stagedPath, space.realPath),
      contentLength ? { size: contentLength } : { path: stagedPath }
    )
    FileEvent.emit('event', {
      user,
      space,
      action: ACTION.UPDATE,
      rPath: space.realPath,
      source: 'editor',
      ...(versionTarget && { versionTarget })
    })
  }

  async moveWithHistory<T>(
    user: UserModel,
    source: FileVersionMutationTarget,
    destination: FileVersionMutationTarget,
    move: (observeCopy?: FileMoveCopyObserver) => Promise<T>
  ): Promise<T> {
    // Record the affected history branches before the filesystem move.
    let from: FileVersionTarget | undefined
    let to: FileVersionTarget | undefined
    let snapshot: FileVersionMove | undefined
    let journal: FileVersionMoveJournal | undefined
    let fromIdentity: FileVersionHistoryIdentity | undefined
    let toIdentity: FileVersionHistoryIdentity | undefined
    try {
      from = await this.mutationTarget(user, source)
      to = await this.mutationTarget(user, destination)
      const sameRepository = from && to && isSameRepository(from, to)
      if (from) await this.store.recoverMovesBeforeMutation(from, sameRepository ? to : undefined)
      if (to && !sameRepository) await this.store.recoverMovesBeforeMutation(to)
      if (from && to) {
        snapshot = sameRepository ? await this.store.prepareMove(from) : await this.store.prepareRepositoryTransfer(from, to)
      }
      if (!snapshot && from?.historyPath !== to?.historyPath) {
        // A move can replace an old branch, so record what is safe to detach before publication.
        if (from && !sameRepository) fromIdentity = await this.store.historyIdentity(from)
        if (to) toIdentity = await this.store.historyIdentity(to)
      }
    } catch (error) {
      this.logger.warn({ tag: this.moveWithHistory.name, msg: toErrorMessage(error) })
      return move()
    }

    if (snapshot && to && !snapshot.repositoryTransfer) {
      try {
        journal = await this.store.journalMove(snapshot, to)
      } catch (error) {
        // Continue the file operation and attempt the history move without a durable intent.
        this.logger.warn({ tag: this.moveWithHistory.name, msg: toErrorMessage(error) })
      }
    }

    let result: T
    try {
      // A transfer can return a source cleanup error after publishing the destination.
      result = await move(snapshot?.repositoryTransfer && this.store.observeRepositoryCopy.bind(this.store, snapshot))
    } catch (error) {
      if (snapshot?.repositoryTransfer) {
        await this.store.finishRepositoryTransfer(snapshot, true).catch((cleanupError: unknown) => {
          this.logger.warn({ tag: this.moveWithHistory.name, msg: toErrorMessage(cleanupError) })
        })
      }
      if (journal) {
        await this.store.finishMoveJournal(journal, true).catch((journalError: unknown) => {
          this.logger.warn({ tag: this.moveWithHistory.name, msg: toErrorMessage(journalError) })
        })
      }
      throw error
    }
    try {
      if (snapshot && to) {
        const movedLocations = await this.store.moveHistory(snapshot, to, journal?.intent)
        if (journal) await this.store.finishMoveJournal(journal)
        if (this.store.enabled && movedLocations.length) {
          // Queue the new paths without making the file operation wait for every cache write.
          setImmediate(() => {
            void this.markHistories(movedLocations).catch((error) => {
              this.logger.warn({ tag: this.moveWithHistory.name, msg: toErrorMessage(error) })
            })
          })
        }
        if (snapshot.repositoryTransfer) {
          // Both quota usages can change even when a move to trash skips quota invalidation.
          for (const key of new Set([snapshot.source.quotaEventKey, to.quotaEventKey])) {
            if (key) await this.cache.set(key, true, CACHE_QUOTA_TTL)
          }
        }
      } else {
        if (from && fromIdentity) {
          // A published move may leave a residual source when its cleanup fails.
          await this.store.detachHistory(from, {
            identity: fromIdentity,
            sourceMustBe: result instanceof SourceCleanupError ? undefined : 'absent'
          })
        }
        if (to && toIdentity) await this.store.detachHistory(to, { identity: toIdentity })
      }
    } catch (error) {
      this.logger.warn({ tag: this.moveWithHistory.name, msg: toErrorMessage(error) })
    }
    return result
  }

  async removeWithHistory(source: FileVersionDetachTarget, remove: () => Promise<void>): Promise<void> {
    // Detach the observed branch if the removal leaves its source absent.
    return this.detachAfterMutation(
      () =>
        'space' in source
          ? this.store.target(source.user, source.space, source.space.realPath)
          : this.store.resolveTrashTarget(source.dbFile, source.realPath),
      remove,
      'absent'
    )
  }

  async createWithHistory(user: UserModel, space: SpaceEnv, create: () => Promise<void>, options?: FileVersionCreationOptions): Promise<void> {
    options?.signal?.throwIfAborted()
    // A successful creation makes any history already at this path obsolete.
    return this.detachAfterMutation(
      () => this.store.target(user, space, options?.destinationPath ?? space.realPath),
      () => {
        // The task can be cancelled while the previous history is resolved or recovered.
        options?.signal?.throwIfAborted()
        return create()
      }
    )
  }

  async createDirectoryWithHistory(user: UserModel, space: SpaceEnv, directoryPath = space.realPath): Promise<void> {
    // Capture the first missing ancestor. Recursive mkdir reports where it actually started creating directories.
    return this.detachAfterMutation(
      async () => {
        const parent = await existingParentPath(directoryPath)
        const [firstMissing] = path.relative(parent, directoryPath).split(path.sep)
        return this.store.target(user, space, path.join(parent, firstMissing))
      },
      async () => (await makeDir(directoryPath, true)) ?? false
    )
  }

  private async detachAfterMutation(
    resolveTarget: () => FileVersionTarget | undefined | Promise<FileVersionTarget | undefined>,
    operation: () => Promise<void | false | string>,
    sourceMustBe?: FileVersionDetachGuard['sourceMustBe']
  ): Promise<void> {
    // Remember the branch before the filesystem operation so a different branch stays in place.
    let target: FileVersionTarget | undefined
    let identity: FileVersionHistoryIdentity | undefined
    try {
      target = await resolveTarget()
      if (target) {
        await this.store.recoverMovesBeforeMutation(target)
        identity = await this.store.historyIdentity(target)
      }
    } catch (error) {
      this.logger.warn({ tag: this.detachAfterMutation.name, msg: toErrorMessage(error) })
    }

    const result = await operation()
    if (result === false || !target || !identity) return
    try {
      if (typeof result === 'string') {
        const createdPath = target.location.type === 'external' ? await fs.realpath(result) : path.resolve(result)
        if (createdPath !== target.sourcePath) return
      }
      await this.store.detachHistory(target, { identity, sourceMustBe })
    } catch (error) {
      this.logger.warn({ tag: this.detachAfterMutation.name, msg: toErrorMessage(error) })
    }
  }

  private async mutationTarget(user: UserModel, { path, scope }: FileVersionMutationTarget): Promise<FileVersionTarget | undefined> {
    // Trash collisions use the final path and DB scope even when no SpaceEnv exists for that path.
    return 'dbFile' in scope ? this.store.target(user, scope, path) : this.store.resolveTrashTarget(scope, path)
  }

  async markWrites(events: FileEventType[]): Promise<void> {
    // Queue retention for archives reported by successful file operations.
    await this.markHistories(events.map(({ versionTarget }) => versionTarget))
  }

  private async markHistories(locations: (FileVersionLocation | undefined)[]): Promise<void> {
    // Keep one retention marker per history in the shared cache.
    const targets = new Map<string, FileVersionLocation>()
    for (const versionTarget of locations) {
      if (!versionTarget) continue
      const { type, relativePath } = versionTarget
      const locationKey =
        type === 'external'
          ? [type, versionTarget.externalPath, relativePath]
          : [type, versionTarget.id, type === 'user' ? versionTarget.login : versionTarget.alias, relativePath]
      if (versionTarget.inTrash) locationKey.push('trash')
      const key = FILE_VERSION_CACHE_PREFIX + genHash(JSON.stringify(locationKey), 'sha256')
      targets.set(key, versionTarget)
    }
    for (const [key, target] of targets) {
      const marker: FileVersionMarker = { version: randomUUID(), target }
      const repository = target.type === 'external' ? target.externalPath : target.id
      try {
        if (await this.cache.set(key, marker, FILE_VERSION_CACHE_TTL)) {
          this.logger.verbose({ tag: this.markWrites.name, msg: `Marked ${target.type} ${repository}: ${target.relativePath} for retention` })
        } else {
          this.logger.warn({ tag: this.markWrites.name, msg: `Could not mark ${target.type} ${repository}: ${target.relativePath} for retention` })
        }
      } catch (error) {
        this.logger.warn(toErrorMessage(error))
      }
    }
  }
}
