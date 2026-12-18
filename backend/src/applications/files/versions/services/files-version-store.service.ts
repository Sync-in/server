import { ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { toErrorMessage } from '../../../../common/errors.js'
import { configuration } from '../../../../configuration/config.environment.js'
import { Cache } from '../../../../infrastructure/cache/cache.service.js'
import { isValidUnsignedBigIntId } from '../../../../infrastructure/database/identifiers.js'
import { SpaceModel } from '../../../spaces/models/space.model.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { temporaryRootFromSpace } from '../../../spaces/utils/paths.js'
import { UserModel } from '../../../users/models/user.model.js'
import { isSafePathSegment } from '../../../users/utils/login.js'
import { CACHE_QUOTA_TTL } from '../../core/constants/cache.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import type { FileDBProps } from '../../core/interfaces/file-db-props.interface.js'
import { FileError } from '../../core/models/file-error.js'
import { copyFiles, dirHasChildren, filePathIdentity, fileSize, isPathInside, removeFiles, writeFromStream } from '../../core/utils/files.js'
import { genQuotaCacheKey, quotaCacheKeyFromSpace } from '../../quota/utils/quota.js'
import {
  FILE_VERSION_ABANDONED_GRACE_MS,
  FILE_VERSION_DETACHED_NAME,
  FILE_VERSION_HISTORY_CHANGED,
  FILE_VERSION_INACTIVE_HISTORY_AGE_MS,
  FILE_VERSION_LABEL_MAX_LENGTH,
  FILE_VERSION_MOVE_DIRECTORY,
  FILE_VERSION_MOVE_NAME,
  FILE_VERSION_PENDING_PREFIX,
  FILE_VERSION_REVISION_NAME,
  FILE_VERSION_TEMP_MANIFEST_NAME,
  FILES_VERSIONS_DIRECTORY,
  FILES_VERSIONS_NATIVE_DIRECTORY
} from '../constants/versions.js'
import type { FileVersionContent, FileVersionListItem } from '../interfaces/file-version-access.interface.js'
import type {
  FileVersionContentFingerprint,
  FileVersionDetachGuard,
  FileVersionFingerprint,
  FileVersionHistoryIdentity,
  FileVersionIncomingFile,
  FileVersionLocation,
  FileVersionMove,
  FileVersionMoveIntent,
  FileVersionMoveJournal,
  FileVersionNode,
  FileVersionPruneResult,
  FileVersionPublishedRevision,
  FileVersionRevision,
  FileVersionTarget,
  FileVersionWrite
} from '../interfaces/file-version.interface.js'
import { expiredRevisionIds, mayExpireRevisions } from '../utils/versions-retention.js'
import {
  checkDirectory,
  createMoveIntent,
  fileStats,
  isSameRepository,
  matchesMoveIdentity,
  pathsOverlap,
  readJson,
  readMoveJournal,
  reconcileFileStats
} from '../utils/versions-storage.js'

// Each file history keeps its lineage in node.json and its published versions in revisions.
@Injectable()
export class FilesVersionStore {
  private readonly logger = new Logger(FilesVersionStore.name)
  readonly enabled = configuration.applications.files.versions.enabled

  constructor(private readonly cache: Cache) {}

  resolveTarget(location: FileVersionLocation, allowRepositoryRoot = false): FileVersionTarget | undefined {
    // Rebuild derived paths from the repository resolved when the write was authorized.
    if (!location || typeof location.relativePath !== 'string') return
    switch (location.type) {
      case 'user':
        if (Number.isSafeInteger(location.id) && location.id > 0 && isSafePathSegment(location.login)) {
          return this.buildTarget(location, UserModel.getHomePath(location.login), allowRepositoryRoot)
        }
        return
      case 'space':
        if (isValidUnsignedBigIntId(location.id) && isSafePathSegment(location.alias)) {
          return this.buildTarget(location, SpaceModel.getHomePath(location.alias), allowRepositoryRoot)
        }
        return
      case 'external':
        if (
          !location.inTrash &&
          typeof location.externalPath === 'string' &&
          path.isAbsolute(location.externalPath) &&
          !location.externalPath.includes('\0')
        ) {
          return this.buildTarget(location, path.resolve(location.externalPath), allowRepositoryRoot)
        }
        return
    }
  }

  resolveTrashTarget(dbFile: FileDBProps, realPath: string): FileVersionTarget | undefined {
    // Trash items can be addressed directly by their physical path, including during automatic expiry.
    if (!dbFile.inTrash || dbFile.spaceExternalRootId || dbFile.shareExternalId) return
    const { usersPath, spacesPath } = configuration.applications.files
    if (dbFile.ownerId) {
      const login = path.relative(usersPath, realPath).split(path.sep)[0]
      if (!isSafePathSegment(login)) return
      return this.resolveTarget({
        type: 'user',
        id: dbFile.ownerId,
        login,
        relativePath: path.relative(UserModel.getTrashPath(login), realPath),
        inTrash: true
      })
    }
    if (dbFile.spaceId) {
      const alias = path.relative(spacesPath, realPath).split(path.sep)[0]
      if (!isSafePathSegment(alias)) return
      return this.resolveTarget({
        type: 'space',
        id: dbFile.spaceId,
        alias,
        relativePath: path.relative(SpaceModel.getTrashPath(alias), realPath),
        inTrash: true
      })
    }
  }

  async listRevisions(user: UserModel, space: SpaceEnv, limit: number, before?: string): Promise<FileVersionListItem[]> {
    // Apply the cursor before checking the manifests and content metadata needed for the page.
    const history = await this.activeRevisionHistory(user, space)
    if (!history) return []
    let names: string[]
    try {
      names = await this.revisionNames(history.revisions, before)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }

    const items: FileVersionListItem[] = []
    for (const name of names) {
      if (items.length >= limit) break
      const directory = path.join(history.revisions, name)
      try {
        const revision = await this.readRevision(directory, name, history.lineageId)
        if (!revision || !(await this.readRevisionContent(directory, revision))) continue
        const { revisionId, capturedAt, writtenAt, author } = revision
        items.push({
          revisionId,
          capturedAt,
          writtenAt: typeof writtenAt === 'string' && Number.isFinite(Date.parse(writtenAt)) ? writtenAt : null,
          author: author ? { fullName: author.fullName, email: author.email, login: author.login } : null,
          size: revision.fingerprint.size,
          ...(revision.name && { name: revision.name })
        })
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException
        if (code !== 'EACCES' && code !== 'EPERM') throw error
        // Keep the remaining revisions visible when one archive is inaccessible.
        this.logger.warn({ tag: this.listRevisions.name, msg: `${directory}: ${toErrorMessage(error)}` })
      }
    }
    return items
  }

  async revisionContent(user: UserModel, space: SpaceEnv, revisionId: string): Promise<FileVersionContent> {
    const history = await this.requireActiveHistoryForRevision(user, space, revisionId)
    return (await this.requireRevision(history.revisions, revisionId, history.lineageId)).content
  }

  async setRevisionName(user: UserModel, space: SpaceEnv, revisionId: string, name: string | null): Promise<FileVersionLocation> {
    const history = await this.requireActiveHistoryForRevision(user, space, revisionId)
    try {
      // Retention uses the name to protect a revision, so naming and pruning share the history lock.
      const location = await this.withHistoryLock(history.lineageId, async () => {
        const { directory, revision } = await this.requireRevision(history.revisions, revisionId, history.lineageId)
        if (revision.name !== (name ?? undefined)) {
          if (name === null) delete revision.name
          else revision.name = name
          await this.writeManifest(directory, 'revision', revision)
        }
        return history.target.location
      })
      if (!location) throw new ConflictException('The revision history is busy')
      return location
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new NotFoundException('Revision not found', { cause: error })
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new HttpException('Insufficient storage', HttpStatus.INSUFFICIENT_STORAGE, { cause: error })
      throw error
    }
  }

  async deleteRevision(user: UserModel, space: SpaceEnv, revisionId: string): Promise<void> {
    const history = await this.requireActiveHistoryForRevision(user, space, revisionId)
    const { target, revisions, lineageId } = history
    let detachedRevision: string | undefined
    try {
      detachedRevision = await this.withHistoryLock(lineageId, async () => {
        const original = await fileStats(revisions)
        if (!original?.isDirectory() || (await this.readHistoryNode(target.historyPath))?.lineageId !== lineageId) {
          throw new NotFoundException('Revision not found')
        }
        const { directory } = await this.requireRevision(revisions, revisionId, lineageId)
        const detached = path.join(target.storeRoot, 'detached')
        await checkDirectory(target.storeAnchor, detached, true)
        // A move or a recreated file may have replaced the history without taking the lock.
        const current = await fileStats(revisions)
        if (!current?.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) {
          throw new NotFoundException('Revision not found')
        }
        // Remove only the requested revision so future captures can still use the tracked metadata.
        return this.detachRevisionForPurge(directory, detached)
      })
      if (!detachedRevision) throw new ConflictException('The revision history is busy')
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new NotFoundException('Revision not found', { cause: error })
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new HttpException('Insufficient storage', HttpStatus.INSUFFICIENT_STORAGE, { cause: error })
      throw error
    }

    await this.cleanupDeletedRevisions(target, [detachedRevision])
  }

  async deleteAllRevisions(user: UserModel, space: SpaceEnv, expectedRevisionId: string): Promise<void> {
    const historyChanged = { message: 'The revision history changed during deletion', code: FILE_VERSION_HISTORY_CHANGED }
    if (!FILE_VERSION_REVISION_NAME.test(expectedRevisionId)) throw new ConflictException(historyChanged)
    const history = await this.activeRevisionHistory(user, space)
    if (!history) throw new ConflictException(historyChanged)
    const { target, revisions, lineageId } = history
    const detachedRevisions: string[] = []
    try {
      const completed = await this.withHistoryLock(lineageId, async () => {
        const original = await fileStats(revisions)
        if (!original?.isDirectory() || (await this.readHistoryNode(target.historyPath))?.lineageId !== lineageId) {
          throw new ConflictException(historyChanged)
        }
        // Verify that the file still has a revision the client saw before confirming deletion.
        await this.requireRevision(revisions, expectedRevisionId, lineageId).catch((error: unknown) => {
          if (error instanceof NotFoundException) throw new ConflictException(historyChanged, { cause: error })
          throw error
        })
        // A later overwrite can publish a new revision without taking this lock.
        const names = await this.revisionNames(revisions)
        if (!names.includes(expectedRevisionId)) throw new ConflictException(historyChanged)
        const detached = path.join(target.storeRoot, 'detached')
        await checkDirectory(target.storeAnchor, detached, true)
        for (const name of names) {
          const revision = path.join(revisions, name)
          const candidate = await fileStats(revision)
          const current = await fileStats(revisions)
          if (!current?.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) {
            throw new ConflictException(historyChanged)
          }
          if (candidate?.isDirectory()) detachedRevisions.push(await this.detachRevisionForPurge(revision, detached))
        }
        return true
      })
      if (!completed) throw new ConflictException('The revision history is busy')
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new ConflictException(historyChanged, { cause: error })
      }
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new HttpException('Insufficient storage', HttpStatus.INSUFFICIENT_STORAGE, { cause: error })
      throw error
    } finally {
      await this.cleanupDeletedRevisions(target, detachedRevisions)
    }
  }

  private async cleanupDeletedRevisions(target: FileVersionTarget, directories: readonly string[]): Promise<void> {
    // The daily pass can finish removing a detached revision if cleanup fails.
    let removed = false
    for (const directory of directories) {
      removed = (await this.cleanup(directory)) || removed
    }
    if (!removed || !target.quotaEventKey) return
    try {
      if (!(await this.cache.set(target.quotaEventKey, true, CACHE_QUOTA_TTL))) {
        this.logger.warn({ tag: this.cleanupDeletedRevisions.name, msg: `Could not mark ${target.quotaEventKey} for quota refresh` })
      }
    } catch (error) {
      this.logger.warn({ tag: this.cleanupDeletedRevisions.name, msg: toErrorMessage(error) })
    }
  }

  private async requireRevision(revisions: string, revisionId: string, lineageId: string) {
    // The requested directory must still belong to this lineage and contain a regular file of the recorded size.
    const directory = path.join(revisions, revisionId)
    if (!(await fileStats(directory))?.isDirectory()) throw new NotFoundException('Revision not found')
    const revision = await this.readRevision(directory, revisionId, lineageId)
    if (!revision) throw new NotFoundException('Revision not found')
    const content = await this.readRevisionContent(directory, revision)
    if (!content) throw new NotFoundException('Revision not found')
    return { directory, revision, content }
  }

  private async requireActiveHistoryForRevision(user: UserModel, space: SpaceEnv, revisionId: string) {
    if (!FILE_VERSION_REVISION_NAME.test(revisionId)) throw new NotFoundException('Revision not found')
    const history = await this.activeRevisionHistory(user, space)
    if (!history) throw new NotFoundException('Revision not found')
    return history
  }

  private async activeRevisionHistory(user: UserModel, space: SpaceEnv) {
    // Validate the active source before checking its private history directory.
    if (user.isLink) throw new ForbiddenException('File versions are unavailable through public links')
    if (!this.enabled || !space.dbFile || space.dbFile.inTrash) throw new NotFoundException('File not found')
    let target: FileVersionTarget | undefined
    try {
      target = await this.target(user, space, space.realPath)
      if (
        !target ||
        !(await reconcileFileStats(target.sourcePath))?.isFile() ||
        !(await checkDirectory(target.storeAnchor, path.dirname(target.sourcePath)))
      ) {
        throw new NotFoundException('File not found')
      }
    } catch (error) {
      if (error instanceof FileError) throw new HttpException(error.message, error.httpCode, { cause: error })
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new NotFoundException('File not found')
      throw error
    }

    try {
      // An old manifest can occupy the history path after an external tool replaces a file with a directory.
      if (!(await reconcileFileStats(target.historyPath))?.isDirectory()) return
      const revisions = await checkDirectory(target.storeAnchor, path.join(target.historyPath, 'revisions'))
      if (!revisions) return
      const node = await this.readHistoryNode(target.historyPath)
      if (node) return { target, revisions, lineageId: node.lineageId }
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
  }

  async prepareWrite(
    user: UserModel,
    space: SpaceEnv,
    filePath: string,
    stagedPath?: string,
    incoming?: FileVersionIncomingFile
  ): Promise<FileVersionWrite | undefined> {
    // Archive the current file before the writer can replace or truncate it.
    if (space.dbFile.inTrash) {
      this.logger.verbose({ tag: this.prepareWrite.name, msg: `Skipping version tracking for trash destination: ${filePath}` })
      return
    }
    const target = await this.target(user, space, filePath)
    if (!target) {
      this.logger.verbose({ tag: this.prepareWrite.name, msg: `No version store for destination: ${filePath}` })
      return
    }
    await this.recoverMovesBeforeMutation(target)

    // Even when capture is suspended, a creation can supersede an existing history.
    const captureEnabled = this.enabled && space.versionsEnabled
    if (!captureEnabled && !(await checkDirectory(target.storeAnchor, target.historyPath))) {
      this.logger.verbose({
        tag: this.prepareWrite.name,
        msg: 'Skipping version tracking: capture is disabled for this context'
      })
      return
    }
    const staged = stagedPath ? await this.fingerprint(stagedPath) : undefined
    if (stagedPath && (!staged || staged.ino === '0')) {
      this.logger.verbose({ tag: this.prepareWrite.name, msg: `Skipping version tracking without a staged file identity for ${filePath}` })
      return
    }

    const previous = await this.sourceFingerprint(target)
    const write: FileVersionWrite = { target, previous, staged }
    if (captureEnabled && previous && !space.willExceedQuota(Math.max(previous.size, staged?.size ?? previous.size))) {
      try {
        write.publishedRevision = await this.publishPreviousRevision(target, previous, incoming)
      } catch (error) {
        this.logger.warn({ tag: this.prepareWrite.name, msg: toErrorMessage(error) })
      }
    }
    return write
  }

  async recordWrite(write: FileVersionWrite, user: UserModel | null): Promise<boolean> {
    // Record the observed file state. A failed write has no known author.
    const { target, previous, staged, publishedRevision } = write
    if (!user && !publishedRevision) return false
    const fingerprint = await this.sourceFingerprint(target)
    // A failed write that left the source intact can roll back its own archive.
    if (!user && publishedRevision && this.sameFingerprint(previous, fingerprint)) {
      return !(await this.discardUnchangedRevision(write, publishedRevision))
    }
    // Attribute the write only if the destination still holds the staged file.
    if (!fingerprint || (staged && !this.sameFingerprint(staged, fingerprint))) {
      throw new Error('Published file no longer matches the staged write')
    }
    // An in-place write keeps the file identity while changing its contents.
    if (!staged && previous && (previous.dev !== fingerprint.dev || previous.ino !== fingerprint.ino)) {
      throw new Error('Published file no longer matches the in-place write')
    }

    await this.checkHistoryParents(target)

    const historyPath = await checkDirectory(target.storeAnchor, target.historyPath)
    const node = historyPath && previous ? await this.readHistoryNodeForWrite(historyPath) : undefined
    if (publishedRevision && node?.lineageId !== publishedRevision.revision.lineageId) {
      throw new Error('History changed after archiving the previous content')
    }
    if (historyPath && !node) {
      // A creation or an invalid manifest starts a separate history.
      await this.detachHistory(target)
    }
    await checkDirectory(target.storeAnchor, target.historyPath, true)

    const metadata: FileVersionNode = {
      formatVersion: 1,
      lineageId: node?.lineageId ?? randomUUID(),
      fingerprint: { size: fingerprint.size, mtime: fingerprint.mtime },
      writtenAt: user ? new Date().toISOString() : null,
      author: user ? { fullName: user.fullName, email: user.email, login: user.login } : null
    }
    // Record the live file even when there was no previous revision to archive.
    await this.writeManifest(target.historyPath, 'node', metadata)
    if (!publishedRevision) return false
    await this.tryAttributeFirstRevision(target, publishedRevision, metadata.author)
    return true
  }

  private async checkHistoryParents(target: FileVersionTarget): Promise<void> {
    // A former file can still occupy a mirror path that now needs to hold child histories.
    await checkDirectory(target.storeAnchor, path.dirname(target.historyPath))
    for (let ancestor = path.dirname(target.historyPath); ancestor !== target.storeRoot; ancestor = path.dirname(ancestor)) {
      if ((await fileStats(path.join(ancestor, 'node.json')))?.isFile()) {
        throw new Error('An existing file history occupies a parent of the written path')
      }
    }
  }

  private async discardUnchangedRevision(write: FileVersionWrite, archive: FileVersionPublishedRevision): Promise<boolean> {
    const { target, previous } = write
    const { lineageId, revisionId } = archive.revision
    const detached = path.join(target.storeRoot, 'detached')
    const discarded = await this.withHistoryLock(lineageId, async () => {
      if (!(await checkDirectory(target.storeAnchor, archive.directory))) return true
      if ((await this.readHistoryNode(target.historyPath))?.lineageId !== lineageId) return
      const revision = await this.readRevision(archive.directory, revisionId, lineageId)
      // Keep any archive the user named while the write was in progress.
      if (!revision || revision.name) return
      await checkDirectory(target.storeAnchor, detached, true)
      if (!this.sameFingerprint(previous, await this.sourceFingerprint(target))) return
      return this.detachRevisionForPurge(archive.directory, detached)
    })
    if (typeof discarded === 'string') await this.cleanup(discarded)
    return !!discarded
  }

  async prepareMove(source: FileVersionTarget): Promise<FileVersionMove | undefined> {
    // Snapshot the branch identity without scanning its descendants before the file move.
    const historyIdentity = await this.historyIdentity(source)
    if (!historyIdentity) return
    if (!(await checkDirectory(source.storeAnchor, path.dirname(source.sourcePath)))) return
    return { source, historyIdentity }
  }

  async prepareRepositoryTransfer(source: FileVersionTarget, destination: FileVersionTarget): Promise<FileVersionMove | undefined> {
    const destinationHistoryIdentity = await this.historyIdentity(destination)
    if (destinationHistoryIdentity && !(await reconcileFileStats(destination.sourcePath))) {
      await this.detachHistory(destination, { identity: destinationHistoryIdentity, sourceMustBe: 'absent' })
    }

    const move = await this.prepareMove(source)
    if (!move) return
    const sourceFile = await this.movePathFingerprint(source.sourcePath)
    if (!sourceFile) return

    // Hold the original branch in pending before moving the file, so path reuse after an interruption cannot claim it.
    const staging = await this.createPendingDirectory(source)
    try {
      if (
        (await this.hasMoveSource(source, move.historyIdentity)) &&
        this.sameFingerprint(sourceFile, await this.movePathFingerprint(source.sourcePath))
      ) {
        const historyPath = path.join(staging, 'history')
        await fs.rename(source.historyPath, historyPath)
        return {
          ...move,
          source: { ...source, historyPath },
          repositoryTransfer: { originalHistoryPath: source.historyPath, sourceFile, destinationHistoryIdentity }
        }
      }
    } catch (error) {
      await this.cleanup(staging)
      throw error
    }
    await this.cleanup(staging)
  }

  async finishRepositoryTransfer(move: FileVersionMove, restoreSource = false): Promise<void> {
    const { source, repositoryTransfer } = move
    if (!repositoryTransfer) return
    if (restoreSource) {
      if (!this.sameFingerprint(repositoryTransfer.sourceFile, await this.movePathFingerprint(source.sourcePath))) return
      await checkDirectory(source.storeAnchor, path.dirname(repositoryTransfer.originalHistoryPath), true)
      if (await fileStats(repositoryTransfer.originalHistoryPath)) return
      await fs.rename(source.historyPath, repositoryTransfer.originalHistoryPath)
    }
    // Abandoned staging directories are removed by the daily pass if immediate cleanup cannot finish.
    await this.cleanup(path.dirname(source.historyPath))
  }

  async observeRepositoryCopy({ source, repositoryTransfer }: FileVersionMove, copiedPath: string): Promise<void> {
    if (!repositoryTransfer) return
    // A copy may fall back from staging to the destination and report a different inode.
    repositoryTransfer.copiedFile = undefined
    try {
      const copiedFile = await this.movePathFingerprint(copiedPath)
      if (this.sameFingerprint(repositoryTransfer.sourceFile, await this.movePathFingerprint(source.sourcePath))) {
        repositoryTransfer.copiedFile = copiedFile
      }
    } catch (error) {
      this.logger.warn({ tag: this.observeRepositoryCopy.name, msg: toErrorMessage(error) })
    }
  }

  async journalMove(move: FileVersionMove, destination: FileVersionTarget): Promise<FileVersionMoveJournal | undefined> {
    // Save the expected file and history identities before either path can change.
    const intent = await createMoveIntent(move, destination)
    if (!intent) return
    const directory = path.join(move.source.storeRoot, FILE_VERSION_MOVE_DIRECTORY)
    await checkDirectory(move.source.storeAnchor, directory, true)
    return { path: await this.writeManifest(directory, randomUUID(), intent), intent, source: move.source, destination }
  }

  async finishMoveJournal(journal: FileVersionMoveJournal, operationFailed = false): Promise<void> {
    // Drop the journal once the branch arrives or a failed move leaves the original at its source.
    if (matchesMoveIdentity(await this.historyIdentity(journal.destination), journal.intent.historyIdentity)) {
      await this.cleanup(journal.path)
    } else if (
      operationFailed &&
      matchesMoveIdentity(await fileStats(journal.source.sourcePath), journal.intent.fileIdentity) &&
      !(await fileStats(journal.path + '.history'))
    ) {
      await this.cleanup(journal.path)
    }
  }

  private readMoveJournal(repository: FileVersionTarget, protectOrphans = false, now?: number) {
    return readMoveJournal(
      repository,
      (location) => this.resolveTarget(location),
      async (error, journal, malformed) => {
        if (protectOrphans) throw error
        this.logger.warn({ tag: this.readMoveJournal.name, msg: `${journal}: ${toErrorMessage(error)}` })
        if (!malformed || now === undefined) return
        // Removing an expired invalid intent lets the sidecar follow normal abandoned-branch cleanup.
        try {
          const stats = await fileStats(journal)
          if (stats?.isFile() && Math.max(Number(stats.ctimeMs), Number(stats.mtimeMs)) <= now - FILE_VERSION_ABANDONED_GRACE_MS) {
            await this.cleanup(journal)
          }
        } catch (cleanupError) {
          this.logger.warn({ tag: this.readMoveJournal.name, msg: `${journal}: ${toErrorMessage(cleanupError)}` })
        }
      }
    )
  }

  async recoverMovesBeforeMutation(target: FileVersionTarget, destination?: FileVersionTarget): Promise<void> {
    try {
      const affectedPaths = destination ? [target.historyPath, destination.historyPath] : [target.historyPath]
      await this.recoverMoves(target, affectedPaths)
    } catch (error) {
      this.logger.warn({ tag: this.recoverMovesBeforeMutation.name, msg: toErrorMessage(error) })
    }
  }

  private async recoverMoves(repository: FileVersionTarget, affectedPaths?: string[], now?: number): Promise<void> {
    // Confirm publication before moving any history. Expire abandoned moves only during daily maintenance.
    for await (const { journal, intent, source, destination } of this.readMoveJournal(repository, false, now)) {
      if (
        affectedPaths &&
        !affectedPaths.some((historyPath) => pathsOverlap(historyPath, source.historyPath) || pathsOverlap(historyPath, destination.historyPath))
      ) {
        continue
      }
      try {
        const destinationFile = await reconcileFileStats(destination.sourcePath)
        if (!matchesMoveIdentity(destinationFile, intent.fileIdentity)) {
          if (now !== undefined) await this.pruneAbandonedMove(journal, intent, source, destination, now)
          continue
        }
        if (!(await checkDirectory(destination.storeAnchor, path.dirname(destination.sourcePath)))) continue
        const destinationHistory = await this.historyIdentity(destination)
        if (matchesMoveIdentity(destinationHistory, intent.historyIdentity)) {
          await this.cleanup(journal)
          continue
        }
        // If both paths resolve to the original inode, only a case-only rename can be confirmed by the directory entry spelling.
        if (matchesMoveIdentity(await reconcileFileStats(source.sourcePath), intent.fileIdentity)) {
          if (filePathIdentity(source.sourcePath) !== filePathIdentity(destination.sourcePath)) continue
          const names = await fs.readdir(path.dirname(destination.sourcePath))
          if (!names.includes(path.basename(destination.sourcePath)) || names.includes(path.basename(source.sourcePath))) continue
        }
        if (destinationHistory && !matchesMoveIdentity(destinationHistory, intent.destinationHistoryIdentity)) {
          if (now !== undefined && (await this.pruneAbandonedMove(journal, intent, source, destination, now, destinationHistory))) continue
          this.logger.warn({ tag: this.recoverMoves.name, msg: `Destination history changed for version move journal ${journal}` })
          continue
        }
        const held = { ...source, historyPath: journal + '.history' }
        const heldIdentity = await this.historyIdentity(held)
        const currentSource = matchesMoveIdentity(heldIdentity, intent.historyIdentity) ? held : source
        const historyIdentity = currentSource === held ? heldIdentity : await this.historyIdentity(source)
        if (!historyIdentity || !matchesMoveIdentity(historyIdentity, intent.historyIdentity)) {
          if (now !== undefined) await this.pruneAbandonedMove(journal, intent, source, destination, now, 'published-without-history')
          continue
        }
        if (await this.relocateHistory({ source: currentSource, historyIdentity }, destination, intent, true)) {
          await this.cleanup(journal)
        }
      } catch (error) {
        this.logger.warn({ tag: this.recoverMoves.name, msg: toErrorMessage(error) })
      }
    }
  }

  private async pruneAbandonedMove(
    journal: string,
    intent: FileVersionMoveIntent,
    source: FileVersionTarget,
    destination: FileVersionTarget,
    now: number,
    destinationState?: FileVersionHistoryIdentity | 'published-without-history'
  ): Promise<boolean> {
    const held = journal + '.history'
    const heldStats = await fileStats(held)
    if (heldStats && (!heldStats.isDirectory() || !matchesMoveIdentity(heldStats, intent.historyIdentity))) return false
    const journalStats = await fileStats(journal)
    const expiration = now - FILE_VERSION_ABANDONED_GRACE_MS
    // A held branch can retain timestamps that predate its journal.
    if (!journalStats?.isFile() || Math.max(Number(journalStats.ctimeMs), Number(journalStats.mtimeMs)) > expiration) return false
    if (heldStats && Math.max(Number(heldStats.ctimeMs), Number(heldStats.mtimeMs)) > expiration) return false

    // A confirmed move can leave only its journal when the expected branch is gone.
    if (destinationState === 'published-without-history') {
      if (
        heldStats ||
        !(await this.checkMoveEndpoint(source, intent.fileIdentity, false)) ||
        !(await this.checkMoveEndpoint(destination, intent.fileIdentity, true)) ||
        matchesMoveIdentity(await this.historyIdentity(source), intent.historyIdentity) ||
        (await fileStats(held))
      ) {
        return false
      }
      return this.cleanup(journal)
    }

    // If the file never left the source and no history is held, only the journal is obsolete.
    if (
      !destinationState &&
      !heldStats &&
      (await this.checkMoveEndpoint(destination, intent.fileIdentity, false)) &&
      (await this.checkMoveEndpoint(source, intent.fileIdentity, true)) &&
      !(await fileStats(held))
    ) {
      return this.cleanup(journal)
    }

    if (!(await this.canDetachAbandonedMove(source, destination, intent, destinationState))) return false

    // The source path may have been reused. Detach only the history recorded by the journal.
    const history = heldStats ? { ...source, historyPath: held } : source
    if (matchesMoveIdentity(await this.historyIdentity(history), intent.historyIdentity)) {
      const detached = path.join(source.storeRoot, 'detached')
      await checkDirectory(source.storeAnchor, detached, true)
      // Recheck the endpoints and branch after preparing the detachment path.
      if (
        !(await this.canDetachAbandonedMove(source, destination, intent, destinationState)) ||
        !matchesMoveIdentity(await this.historyIdentity(history), intent.historyIdentity)
      ) {
        return false
      }
      await fs.rename(history.historyPath, path.join(detached, `${now}-${randomUUID()}`))
    } else if (await fileStats(held)) {
      // Path reuse may have moved the history next to the journal during this pass.
      return false
    }
    return this.cleanup(journal)
  }

  private async canDetachAbandonedMove(
    source: FileVersionTarget,
    destination: FileVersionTarget,
    intent: FileVersionMoveIntent,
    destinationConflict?: FileVersionHistoryIdentity
  ): Promise<boolean> {
    // Leave the destination's replacement history in place if it still prevents replay.
    if (!(await this.checkMoveEndpoint(source, intent.fileIdentity, false))) return false
    if (!(await this.checkMoveEndpoint(destination, intent.fileIdentity, !!destinationConflict))) return false
    if (!destinationConflict) return true
    const current = await this.historyIdentity(destination)
    return current?.dev === destinationConflict.dev && current.ino === destinationConflict.ino
  }

  private async checkMoveEndpoint(
    target: FileVersionTarget,
    identity: FileVersionMoveIntent['fileIdentity'],
    containsOriginal: boolean
  ): Promise<boolean> {
    const repository = this.resolveTarget({ ...target.location, relativePath: '' }, true)
    if (!repository || !(await checkDirectory(target.storeAnchor, repository.sourcePath))) return false

    // Missing folders below an accessible repository are only conclusive on the original device.
    const endpointParent = path.dirname(target.sourcePath)
    for (let parent = endpointParent; isPathInside(repository.sourcePath, parent, true); parent = path.dirname(parent)) {
      const parentStats = await reconcileFileStats(parent)
      if (!parentStats) continue
      const actualParent = parentStats.isSymbolicLink() ? await fs.stat(parent, { bigint: true }) : parentStats
      if (actualParent.dev.toString() !== identity.dev) return false
      // Reusing a former folder as a regular file also makes its descendants absent.
      if (actualParent.isFile()) return !containsOriginal
      if (!actualParent.isDirectory()) return false
      if (parent !== endpointParent) return !containsOriginal
      const current = await reconcileFileStats(target.sourcePath)
      if (current && current.dev.toString() !== identity.dev) return false
      return matchesMoveIdentity(current, identity) === containsOriginal
    }
    return false
  }

  private async *pendingMoveBranches(target: FileVersionTarget, protectOrphans = false) {
    for await (const { journal, intent, source } of this.readMoveJournal(target, protectOrphans)) {
      // Retention also checks ancestor moves, but detaching a child must never hold its entire parent.
      const affectsBranch = protectOrphans
        ? pathsOverlap(target.historyPath, source.historyPath)
        : isPathInside(filePathIdentity(target.historyPath), filePathIdentity(source.historyPath), true)
      if (affectsBranch && matchesMoveIdentity(await this.historyIdentity(source), intent.historyIdentity)) {
        yield { journal, source }
      }
    }
  }

  async moveHistory(move: FileVersionMove, destination: FileVersionTarget, intent?: FileVersionMoveIntent): Promise<FileVersionLocation[]> {
    // Move the branch and return the histories to queue for retention.
    if (!move.repositoryTransfer && !isSameRepository(move.source, destination)) return []
    if (!(await this.relocateHistory(move, destination, intent))) return []
    if (move.repositoryTransfer) await this.finishRepositoryTransfer(move)
    const movedLocations: FileVersionLocation[] = []
    await this.collectMovedHistories(destination, '', movedLocations)
    return movedLocations
  }

  private async relocateHistory(
    move: FileVersionMove,
    destination: FileVersionTarget,
    intent?: FileVersionMoveIntent,
    replay = false
  ): Promise<boolean> {
    const { source, historyIdentity, repositoryTransfer } = move
    if (source.historyPath === destination.historyPath) return this.hasMoveSource(source, historyIdentity)
    // Renames preserve the source identity. Copies report the identity of the staged or new entry.
    const publishedFile = repositoryTransfer?.copiedFile ?? repositoryTransfer?.sourceFile
    await checkDirectory(destination.storeAnchor, path.dirname(destination.historyPath))
    for (let ancestor = path.dirname(destination.historyPath); ancestor !== destination.storeRoot; ancestor = path.dirname(ancestor)) {
      if ((await fileStats(path.join(ancestor, 'node.json')))?.isFile()) {
        // A transfer between stores leaves stale ancestors for the daily pass to check against the live tree.
        if (replay || repositoryTransfer || !(await this.hasMoveSource(source, historyIdentity))) return false
        if (!(await this.matchesPublishedMove(destination.sourcePath, intent?.fileIdentity, publishedFile))) return false
        await this.detachHistory({ ...destination, historyPath: ancestor })
      }
    }
    const existing = await this.historyIdentity(destination)
    await checkDirectory(destination.storeAnchor, path.dirname(destination.historyPath), true)
    if (!(await this.hasMoveSource(source, historyIdentity))) return false
    if (!(await this.matchesPublishedMove(destination.sourcePath, intent?.fileIdentity, publishedFile))) return false

    // The destination may be the source under another spelling on a case-insensitive volume.
    if (existing && (existing.dev !== historyIdentity.dev || existing.ino !== historyIdentity.ino)) {
      // Another request may already have replayed the journal or started a new history at the destination.
      if (intent && !matchesMoveIdentity(existing, intent.destinationHistoryIdentity)) return false
      if (
        repositoryTransfer &&
        (existing.dev !== repositoryTransfer.destinationHistoryIdentity?.dev || existing.ino !== repositoryTransfer.destinationHistoryIdentity?.ino)
      ) {
        return false
      }
      await this.detachHistory(destination, { identity: existing })
      // The live path may have been replaced while detaching the previous history.
      if (!(await this.matchesPublishedMove(destination.sourcePath, intent?.fileIdentity, publishedFile))) return false
    }
    try {
      await fs.rename(source.historyPath, destination.historyPath)
    } catch (error) {
      if (!publishedFile || (error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      return this.copyMovedHistory(move, destination, publishedFile)
    }
    return true
  }

  private async matchesPublishedMove(
    filePath: string,
    fileIdentity: FileVersionMoveIntent['fileIdentity'] | undefined,
    publishedFile: FileVersionFingerprint | undefined
  ): Promise<boolean> {
    if (fileIdentity) return matchesMoveIdentity(await reconcileFileStats(filePath), fileIdentity)
    return !publishedFile || this.sameFingerprint(publishedFile, await this.movePathFingerprint(filePath))
  }

  private async copyMovedHistory(
    { source, historyIdentity }: FileVersionMove,
    destination: FileVersionTarget,
    publishedFile: FileVersionFingerprint
  ): Promise<boolean> {
    // Stage on the destination volume so an interrupted copy never becomes a visible history.
    const staging = await this.createPendingDirectory(destination)
    try {
      const branch = path.join(staging, 'history')
      await copyFiles(source.historyPath, branch)
      await checkDirectory(destination.storeAnchor, path.dirname(destination.historyPath), true)
      if (!(await this.hasMoveSource(source, historyIdentity)) || (await this.historyIdentity(destination))) return false
      if (!this.sameFingerprint(publishedFile, await this.movePathFingerprint(destination.sourcePath))) return false
      await fs.rename(branch, destination.historyPath)
      return true
    } finally {
      await this.cleanup(staging)
    }
  }

  private async movePathFingerprint(filePath: string): Promise<FileVersionFingerprint | undefined> {
    const stats = await fileStats(filePath)
    if (stats && stats.ino !== 0n && (stats.isFile() || stats.isDirectory())) return this.fingerprintFromStats(stats)
  }

  private async hasMoveSource(source: FileVersionTarget, identity: FileVersionHistoryIdentity): Promise<boolean> {
    const current = await this.historyIdentity(source)
    return current?.dev === identity.dev && current.ino === identity.ino
  }

  async historyIdentity(target: FileVersionTarget): Promise<FileVersionHistoryIdentity | undefined> {
    // Identify the history directory itself so a reused path can be detected.
    if (!(await checkDirectory(target.storeAnchor, target.historyPath))) return
    const stats = await fileStats(target.historyPath)
    if (stats?.isDirectory() && stats.ino !== 0n) return { dev: stats.dev, ino: stats.ino }
  }

  async detachHistory(target: FileVersionTarget, guard?: FileVersionDetachGuard): Promise<void> {
    // Detach an obsolete branch and preserve any history held by a pending move.
    if (!(await checkDirectory(target.storeAnchor, target.historyPath))) return
    if (guard) {
      // A recreated directory can reuse the same history container for its new children.
      if (guard.sourceMustBe) {
        const source = await reconcileFileStats(target.sourcePath)
        if (source && (guard.sourceMustBe === 'absent' || source.isFile())) return
      }
      const current = await fileStats(target.historyPath)
      if (!current?.isDirectory() || current.dev !== guard.identity.dev || current.ino !== guard.identity.ino) return
    }
    // Recheck here because a move may have journaled after the repository's recovery pass.
    for await (const { journal, source } of this.pendingMoveBranches(target, guard?.protectPendingMoves)) {
      if (guard?.protectPendingMoves) return
      // Path reuse may detach an unresolved branch, but replay still needs its contents.
      const held = journal + '.history'
      if (!(await fileStats(held))) await fs.rename(source.historyPath, held)
    }
    const detached = path.join(target.storeRoot, 'detached')
    await checkDirectory(target.storeAnchor, detached, true)
    const current = await reconcileFileStats(target.historyPath)
    if (current?.isDirectory() && (!guard || (current.dev === guard.identity.dev && current.ino === guard.identity.ino))) {
      await fs.rename(target.historyPath, path.join(detached, `${Date.now()}-${randomUUID()}`))
    }
  }

  private async collectMovedHistories(destination: FileVersionTarget, relativePath: string, locations: FileVersionLocation[]): Promise<void> {
    // Find retention targets after the branch has moved, isolating unreadable histories from their siblings.
    const historyPath = path.join(destination.historyPath, relativePath)
    const sourcePath = path.join(destination.sourcePath, relativePath)
    try {
      const source = await reconcileFileStats(sourcePath)
      if (source?.isFile()) {
        // Daily inactivity cleanup handles histories that contain only tracking metadata.
        if ((await fileStats(path.join(historyPath, 'revisions')))?.isDirectory() && (await this.readHistoryNodeForWrite(historyPath))) {
          locations.push({ ...destination.location, relativePath: path.join(destination.location.relativePath, relativePath) })
        }
      } else if (!source || (await fileStats(path.join(historyPath, 'node.json')))?.isFile()) {
        const target = { ...destination, historyPath, sourcePath }
        const identity = await this.historyIdentity(target)
        if (identity) await this.detachHistory(target, { identity, sourceMustBe: source ? 'not-file' : 'absent' })
      } else if (source.isDirectory()) {
        for await (const entry of await fs.opendir(historyPath)) {
          if (entry.isDirectory()) await this.collectMovedHistories(destination, path.join(relativePath, entry.name), locations)
        }
      }
    } catch (error) {
      this.logger.warn({ tag: this.collectMovedHistories.name, msg: toErrorMessage(error) })
    }
  }

  private async writeManifest(directory: string, name: string, metadata: FileVersionNode | FileVersionMoveIntent): Promise<string> {
    // Replace the manifest only after its new contents have been written.
    const temporaryManifest = path.join(directory, `.${name}-${randomUUID()}.json`)
    try {
      await fs.writeFile(temporaryManifest, JSON.stringify(metadata), { flag: 'wx', mode: 0o600 })
      const destination = path.join(directory, `${name}.json`)
      await fs.rename(temporaryManifest, destination)
      return destination
    } catch (error) {
      await this.cleanup(temporaryManifest)
      throw error
    }
  }

  private async withHistoryLock<T>(lineageId: string, operation: () => Promise<T>): Promise<T | undefined> {
    // The lineage follows the history across renames and is shared by all bindings of an external repository.
    const key = `files-version-history-lock-${lineageId}`
    const version = randomUUID()
    if (!(await this.cache.compareAndSwap({ key, expectedVersion: null, value: { version }, ttl: 300 }))) return
    try {
      return await operation()
    } finally {
      await this.cache.compareAndSwap({ key, expectedVersion: version }).catch((error: unknown) => {
        this.logger.warn({ tag: this.withHistoryLock.name, msg: toErrorMessage(error) })
      })
    }
  }

  async prune(target: FileVersionTarget, now = Date.now()): Promise<FileVersionPruneResult> {
    // A folder at a reused path can have a child named revisions in the mirrored tree.
    if (this.hasRevisionRetention() && (await checkDirectory(target.storeAnchor, target.historyPath))) {
      const node = await this.readHistoryNode(target.historyPath)
      if (node) return this.pruneRevisions(target, node, now)
    }
    return { removed: false, needsRetry: false }
  }

  async recoverRepositoryMoves(location: FileVersionLocation): Promise<void> {
    // Replay journals at startup without running the repository's retention pass.
    const repository = this.resolveTarget(location, true)
    if (repository) await this.recoverMoves(repository)
  }

  async pruneRepository(location: FileVersionLocation, visited: Set<string>, now: number): Promise<string | undefined> {
    // Process existing version stores once, including histories that lost their cache marker.
    const target = this.resolveTarget(location, true)
    if (!target) return
    if (!(await checkDirectory(target.storeAnchor, target.storeRoot))) return
    // Different bindings can resolve to the same physical store.
    const realStoreRoot = await fs.realpath(target.storeRoot)
    if (visited.has(realStoreRoot)) return
    visited.add(realStoreRoot)
    let canDetachOrphans = true
    try {
      await this.recoverMoves(target, undefined, now)
    } catch (error) {
      canDetachOrphans = false
      this.logger.warn({ tag: this.pruneRepository.name, msg: `Skipping orphan detachment in ${realStoreRoot}: ${toErrorMessage(error)}` })
    }

    let removed = false
    const { storeAnchor, storeRoot } = target
    for (const tree of ['active', 'trash', 'pending', 'detached', FILE_VERSION_MOVE_DIRECTORY] as const) {
      if (tree === 'trash' && location.type === 'external') continue
      try {
        const directory = path.join(storeRoot, tree)
        if (!(await checkDirectory(storeAnchor, directory))) continue
        let changed: boolean
        if (tree === 'active' || tree === 'trash') {
          const history = tree === 'active' ? target : this.resolveTarget({ ...location, inTrash: true }, true)
          if (!history || !(await checkDirectory(storeAnchor, history.sourcePath))) continue
          changed = await this.pruneHistories(history, history.sourcePath, now, canDetachOrphans)
        } else if (tree === FILE_VERSION_MOVE_DIRECTORY) {
          changed = await this.pruneTemporaryEntries(directory, now, true)
        } else {
          changed = await this.pruneAbandoned(directory, tree, now)
        }
        removed = changed || removed
      } catch (error) {
        this.logger.warn({ tag: this.pruneRepository.name, msg: toErrorMessage(error) })
      }
    }
    if (removed) return target.quotaEventKey
  }

  private async pruneHistories(target: FileVersionTarget, sourceRoot: string, now: number, canDetachOrphans: boolean): Promise<boolean> {
    // Stream the mirror and confirm each branch still represents the corresponding source.
    const { storeAnchor, historyPath, sourcePath } = target
    let removed = false
    let canRemoveEmptyFolder = false
    let needsEmptyHistoryGrace = false
    try {
      if (sourcePath !== sourceRoot) {
        const source = await reconcileFileStats(sourcePath)
        // A regular node.json marks an obsolete file history here even if its JSON is malformed.
        // A child actually named node.json has a directory in the mirror.
        if (!source || (!source.isFile() && (await fileStats(path.join(historyPath, 'node.json')))?.isFile())) {
          if (!canDetachOrphans) return false
          const identity = await this.historyIdentity(target)
          if (identity && (await checkDirectory(storeAnchor, sourceRoot))) {
            await this.detachHistory(target, { identity, sourceMustBe: source ? 'not-file' : 'absent', protectPendingMoves: true })
          }
          return false
        }
        if (source.isFile()) {
          removed = await this.pruneTemporaryEntries(historyPath, now)
          const node = await this.readHistoryNode(historyPath)
          if (node) {
            if (!this.enabled) return removed
            removed = (await this.pruneRevisions(target, node, now, true)).removed || removed
            return (canDetachOrphans && (await this.pruneInactiveHistory(target, now))) || removed
          }
        }
        canRemoveEmptyFolder = canDetachOrphans && (source.isDirectory() || source.isFile())
        needsEmptyHistoryGrace = source.isFile()
      }
      for await (const entry of await fs.opendir(historyPath)) {
        if (!entry.isDirectory()) continue
        const child = { ...target, historyPath: path.join(historyPath, entry.name), sourcePath: path.join(sourcePath, entry.name) }
        removed = (await this.pruneHistories(child, sourceRoot, now, canDetachOrphans)) || removed
      }
      if (canRemoveEmptyFolder) {
        if (needsEmptyHistoryGrace) {
          // A stopped write can leave an empty mirror for a live file before node.json is installed.
          const stats = await fileStats(historyPath)
          if (!stats?.isDirectory() || Math.max(Number(stats.ctimeMs), Number(stats.mtimeMs)) > now - FILE_VERSION_ABANDONED_GRACE_MS) {
            return removed
          }
          for await (const _ of this.pendingMoveBranches(target, true)) return removed
        }
        // A non-recursive removal leaves entries published during the scan in place.
        await fs.rmdir(historyPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error
        })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn({ tag: this.pruneHistories.name, msg: toErrorMessage(error) })
      }
    }
    return removed
  }

  private async pruneInactiveHistory(target: FileVersionTarget, now: number): Promise<boolean> {
    const { historyPath, storeAnchor, storeRoot } = target
    const identity = await fileStats(historyPath)
    if (!identity?.isDirectory()) return false
    const node = await fileStats(path.join(historyPath, 'node.json'))
    if (!node?.isFile() || Number(node.mtimeMs) > now - FILE_VERSION_INACTIVE_HISTORY_AGE_MS) return false

    // Preserve unknown entries and in-flight manifests.
    const entries = await fs.readdir(historyPath)
    if (entries.some((entry) => entry !== 'node.json' && entry !== 'revisions')) return false
    const revisions = path.join(historyPath, 'revisions')
    const revisionsStats = await fileStats(revisions)
    if (revisionsStats && (!revisionsStats.isDirectory() || (await dirHasChildren(revisions, false)))) return false

    for await (const _ of this.pendingMoveBranches(target, true)) return false
    const detached = path.join(storeRoot, 'detached')
    await checkDirectory(storeAnchor, detached, true)
    // A move may have installed a different history at this path since the eligibility checks.
    const current = await fileStats(historyPath)
    if (!current?.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) return false
    const inactiveHistory = await this.detachRevisionForPurge(historyPath, detached)
    return this.cleanup(inactiveHistory)
  }

  private async pruneTemporaryEntries(directory: string, now: number, checkMoveSidecars = false): Promise<boolean> {
    let removed = false
    for await (const entry of await fs.opendir(directory)) {
      const journalName =
        checkMoveSidecars && entry.isDirectory() && entry.name.endsWith('.history') ? entry.name.slice(0, -'.history'.length) : undefined
      if (journalName ? !FILE_VERSION_MOVE_NAME.test(journalName) : !entry.isFile() || !FILE_VERSION_TEMP_MANIFEST_NAME.test(entry.name)) continue
      const entryPath = path.join(directory, entry.name)
      try {
        const stats = await fileStats(entryPath)
        if (!stats || Math.max(Number(stats.ctimeMs), Number(stats.mtimeMs)) > now - FILE_VERSION_ABANDONED_GRACE_MS) continue
        // Path reuse can hold a branch after reading a journal that maintenance has since removed.
        const canRemove = journalName ? stats.isDirectory() && !(await fileStats(path.join(directory, journalName))) : stats.isFile()
        if (canRemove) removed = (await this.cleanup(entryPath)) || removed
      } catch (error) {
        this.logger.warn({ tag: this.pruneTemporaryEntries.name, msg: toErrorMessage(error) })
      }
    }
    return removed
  }

  private async pruneAbandoned(directory: string, tree: 'pending' | 'detached', now: number): Promise<boolean> {
    // Dated branches keep their grace period on volumes that preserve timestamps on rename.
    const expiration = now - FILE_VERSION_ABANDONED_GRACE_MS
    let removed = false
    try {
      for await (const entry of await fs.opendir(directory)) {
        if (!entry.isDirectory()) continue
        const detachedAt = tree === 'detached' ? FILE_VERSION_DETACHED_NAME.exec(entry.name)?.[1] : undefined
        if (tree === 'detached' ? !detachedAt : !entry.name.startsWith(FILE_VERSION_PENDING_PREFIX)) continue
        if (detachedAt && detachedAt !== 'purge' && Number(detachedAt) > expiration) continue
        const entryPath = path.join(directory, entry.name)
        try {
          const stats = await fileStats(entryPath)
          if (!stats?.isDirectory()) continue
          if (detachedAt || Math.max(Number(stats.ctimeMs), Number(stats.mtimeMs)) <= expiration) {
            removed = (await this.cleanup(entryPath)) || removed
          }
        } catch (error) {
          this.logger.warn({ tag: this.pruneAbandoned.name, msg: toErrorMessage(error) })
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn({ tag: this.pruneAbandoned.name, msg: toErrorMessage(error) })
      }
    }
    return removed
  }

  private async pruneRevisions(target: FileVersionTarget, node: FileVersionNode, now: number, cleanInvalid = false): Promise<FileVersionPruneResult> {
    const result = await this.withHistoryLock(node.lineageId, () => this.detachRevisionsForPrune(target, node, now, cleanInvalid))
    if (!result) return { removed: false, needsRetry: true }

    // Detached revisions are already outside the history. Their cleanup can run after releasing the lock.
    let removed = result.removed
    for (const directory of result.detachedRevisions) {
      if (await this.cleanup(directory)) removed = true
    }
    return { removed, needsRetry: result.needsRetry }
  }

  private async detachRevisionsForPrune(target: FileVersionTarget, node: FileVersionNode, now: number, cleanInvalid: boolean) {
    const detachedRevisions: string[] = []
    const result = { removed: false, needsRetry: false, detachedRevisions }
    const { storeAnchor, storeRoot, historyPath } = target
    const revisions = path.join(historyPath, 'revisions')
    if (!(await checkDirectory(storeAnchor, revisions))) return result
    const directory = await fileStats(revisions)
    if (!directory?.isDirectory() || (await this.readHistoryNode(historyPath))?.lineageId !== node.lineageId) return result
    const names = await this.revisionNames(revisions)
    const retention = configuration.applications.files.versions.retention
    const needsRetention =
      names.length > 1 &&
      (retention.mode === 'auto' ||
        retention.maxVersionAgeDays > 0 ||
        (retention.maxVersionsPerFile > 0 && names.length > retention.maxVersionsPerFile))
    // The marker-driven pass can often decide from revision IDs alone. Daily maintenance also validates and cleans invalid entries.
    if (!cleanInvalid && (!needsRetention || !mayExpireRevisions(names, retention, now))) return result
    const valid: FileVersionRevision[] = []
    const invalid: string[] = []
    for (const name of names) {
      const revisionPath = path.join(revisions, name)
      try {
        const stats = cleanInvalid ? await fileStats(revisionPath) : undefined
        if (stats?.isDirectory()) {
          result.removed = (await this.pruneTemporaryEntries(revisionPath, now)) || result.removed
        }
        const revision = await this.readRevision(revisionPath, name, node.lineageId)
        if (revision && (await this.readRevisionContent(revisionPath, revision))) {
          valid.push(revision)
        } else if (stats?.isDirectory() && Math.max(Number(stats.ctimeMs), Number(stats.mtimeMs)) <= now - FILE_VERSION_ABANDONED_GRACE_MS) {
          invalid.push(name)
        }
      } catch (error) {
        this.logger.warn({ tag: this.pruneRevisions.name, msg: toErrorMessage(error) })
        result.needsRetry = true
      }
    }
    const expiredIds = needsRetention ? expiredRevisionIds(valid, retention, now) : []
    if (!expiredIds.length && !invalid.length) return result
    const detached = path.join(storeRoot, 'detached')
    await checkDirectory(storeAnchor, detached, true)
    for (const expired of expiredIds.concat(invalid)) {
      try {
        const current = await fileStats(revisions)
        // Stop if a concurrent write replaced the history branch.
        if (!current?.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino) break
        const revisionPath = path.join(revisions, expired)
        if (!(await fileStats(revisionPath))?.isDirectory()) continue
        detachedRevisions.push(await this.detachRevisionForPurge(revisionPath, detached))
      } catch (error) {
        this.logger.warn({ tag: this.pruneRevisions.name, msg: toErrorMessage(error) })
        result.needsRetry = true
      }
    }
    return result
  }

  private async detachRevisionForPurge(revisionPath: string, detached: string): Promise<string> {
    // Move the entire revision so partial cleanup can be retried without the manifest.
    const destination = path.join(detached, `purge-${randomUUID()}`)
    await fs.rename(revisionPath, destination)
    return destination
  }

  private hasRevisionRetention(): boolean {
    // A limits policy of zeroes still allows daily cleanup of abandoned and invalid data.
    const { mode, maxVersionsPerFile, maxVersionAgeDays } = configuration.applications.files.versions.retention
    return mode === 'auto' || maxVersionsPerFile > 0 || maxVersionAgeDays > 0
  }

  private async publishPreviousRevision(
    target: FileVersionTarget,
    previous: FileVersionFingerprint,
    incoming?: FileVersionIncomingFile
  ): Promise<FileVersionPublishedRevision | undefined> {
    // Stage the content that is about to be replaced, preserving its author when tracked.
    let incomingSize = 0
    if (incoming) incomingSize = 'size' in incoming ? incoming.size : await fileSize(incoming.path).catch(() => 0)
    const { minFreeSpace } = configuration.applications.files.versions
    if (minFreeSpace > 0 || incomingSize > 0) {
      const available = await this.availableVersionSpace(target)
      // The archived content keeps the blocks that truncating the live file would otherwise free.
      if (available < incomingSize || (minFreeSpace > 0 && available - previous.size < minFreeSpace)) {
        this.logger.verbose({ tag: this.publishPreviousRevision.name, msg: `Skipping capture: insufficient free space for ${target.sourcePath}` })
        return
      }
    }
    await this.checkHistoryParents(target)
    const historyPath = await checkDirectory(target.storeAnchor, target.historyPath)
    const node = historyPath ? await this.readHistoryNodeForWrite(target.historyPath) : undefined
    const staleHistory = historyPath && !node ? await this.historyIdentity(target) : undefined
    // Keep the history at this path, and reuse the author only when the content metadata matches.
    const attributedNode = this.sameContentMetadata(node?.fingerprint, previous) ? node : undefined
    const metadata: FileVersionNode = {
      formatVersion: 1,
      lineageId: node?.lineageId ?? randomUUID(),
      fingerprint: { size: previous.size, mtime: previous.mtime },
      author: attributedNode?.author ?? null,
      writtenAt: attributedNode?.writtenAt ?? null
    }
    const pending = await this.createPendingDirectory(target)
    const capturedAt = new Date().toISOString()
    const revisionId = `${capturedAt.replaceAll(/[-:.]/g, '')}-${randomUUID()}`
    const revision: FileVersionRevision = { ...metadata, revisionId, capturedAt }
    const revisions = path.join(target.historyPath, 'revisions')
    const directory = path.join(revisions, revisionId)
    let published = false
    try {
      const stagedRevision = node ? pending : path.join(pending, 'revisions', revisionId)
      if (!node) await fs.mkdir(stagedRevision, { recursive: true, mode: 0o700 })
      await this.stageRevision(target, stagedRevision, revision, previous)
      if (incomingSize > 0) {
        const { bavail, bsize } = await fs.statfs(target.storeRoot)
        if (bavail * bsize < incomingSize) {
          this.logger.verbose({
            tag: this.publishPreviousRevision.name,
            msg: `Skipping capture: insufficient free space after staging for ${target.sourcePath}`
          })
          return
        }
      }
      let firstUnattributed = !node
      if (!node) {
        // Publish the new lineage and its first revision together to leave no incomplete active branch.
        await this.writeManifest(pending, 'node', metadata)
        if (staleHistory) {
          if (!this.sameFingerprint(await this.sourceFingerprint(target), previous)) return
          if (await this.readHistoryNodeForWrite(target.historyPath)) return
          await this.detachHistory(target, { identity: staleHistory })
        }
        await checkDirectory(target.storeAnchor, path.dirname(target.historyPath), true)
      } else {
        if ((await this.readHistoryNodeForWrite(target.historyPath))?.lineageId !== metadata.lineageId) return
        // Maintenance may have detached the branch after the lineage check.
        if (!(await checkDirectory(target.storeAnchor, revisions))) {
          await fs.mkdir(revisions, { mode: 0o700 }).catch(async (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST' || !(await checkDirectory(target.storeAnchor, revisions))) throw error
          })
        }
        if (!metadata.author) {
          try {
            firstUnattributed = !(await this.hasPublishedRevision(revisions))
          } catch (error) {
            this.logger.warn({ tag: this.publishPreviousRevision.name, msg: toErrorMessage(error) })
          }
        }
      }
      if (!this.sameFingerprint(await this.sourceFingerprint(target), previous)) return
      if (node && (await this.readHistoryNodeForWrite(target.historyPath))?.lineageId !== metadata.lineageId) return
      await fs.rename(pending, node ? directory : target.historyPath)
      published = true
      this.logger.verbose({ tag: this.publishPreviousRevision.name, msg: `Archived content before overwriting ${target.sourcePath}` })
      return { directory, revision, firstUnattributed }
    } finally {
      if (!published) await this.cleanup(pending)
    }
  }

  private async availableVersionSpace(target: FileVersionTarget): Promise<number> {
    const { bavail, bsize } = await fs.statfs(target.storeRoot).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      // The first capture can happen before the version store exists.
      await checkDirectory(target.storeAnchor, target.storeRoot, true)
      return fs.statfs(target.storeRoot)
    })
    return bavail * bsize
  }

  private async revisionNames(revisions: string, before?: string): Promise<string[]> {
    // Only directories with generated names count as published revisions.
    return (await fs.readdir(revisions, { withFileTypes: true }))
      .filter((entry) => (!before || entry.name < before) && entry.isDirectory() && FILE_VERSION_REVISION_NAME.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse()
  }

  private async tryAttributeFirstRevision(
    target: FileVersionTarget,
    archive: FileVersionPublishedRevision,
    author: FileVersionNode['author']
  ): Promise<void> {
    // Attribute the first unknown revision only after the new file has been published successfully.
    if (!author || !archive.firstUnattributed) return
    const { revisionId, lineageId } = archive.revision
    try {
      await this.withHistoryLock(lineageId, async () => {
        if ((await this.readHistoryNode(target.historyPath))?.lineageId !== lineageId) return
        const revision = await this.readRevision(archive.directory, revisionId, lineageId)
        // Re-read the public manifest to preserve any name assigned during the write.
        if (revision && !revision.author) await this.writeManifest(archive.directory, 'revision', { ...revision, author })
      })
    } catch (error) {
      this.logger.warn({
        tag: this.recordWrite.name,
        msg: `Unable to attribute the first revision for ${target.sourcePath}: ${toErrorMessage(error)}`
      })
    }
  }

  private async hasPublishedRevision(revisions: string): Promise<boolean> {
    // Stop at the first directory with a published revision name, without loading its manifest.
    for await (const entry of await fs.opendir(revisions)) {
      if (entry.isDirectory() && FILE_VERSION_REVISION_NAME.test(entry.name)) return true
    }
    return false
  }

  private async readRevision(directory: string, revisionId: string, lineageId: string): Promise<FileVersionRevision | undefined> {
    // Published revisions must also match their directory name.
    const manifest = path.join(directory, 'revision.json')
    let revision: FileVersionRevision | undefined
    try {
      revision = await readJson<FileVersionRevision>(manifest)
    } catch (error) {
      // Check the entry type on failure to distinguish invalid manifests from access and I/O errors.
      if (error instanceof SyntaxError || (await fileStats(manifest))?.isFile() === false) return
      throw error
    }
    const size = revision?.fingerprint?.size
    if (
      revision?.formatVersion === 1 &&
      revision.revisionId === revisionId &&
      FILE_VERSION_REVISION_NAME.test(revisionId) &&
      revision.lineageId === lineageId &&
      typeof revision.capturedAt === 'string' &&
      revision.revisionId.startsWith(`${revision.capturedAt.replaceAll(/[-:.]/g, '')}-`) &&
      Number.isFinite(Date.parse(revision.capturedAt)) &&
      typeof size === 'number' &&
      Number.isSafeInteger(size) &&
      size >= 0
    ) {
      if (
        revision.name !== undefined &&
        (typeof revision.name !== 'string' || !revision.name.trim() || revision.name.length > FILE_VERSION_LABEL_MAX_LENGTH)
      ) {
        delete revision.name
      }
      return revision
    }
  }

  private async readRevisionContent(directory: string, revision: FileVersionRevision): Promise<FileVersionContent | undefined> {
    // Serve only regular archived files whose size matches the manifest.
    const content = path.join(directory, 'content')
    const stats = await fileStats(content)
    if (stats?.isFile() && Number(stats.size) === revision.fingerprint.size) {
      return { path: content, size: revision.fingerprint.size, capturedAt: revision.capturedAt }
    }
  }

  private async stageRevision(
    target: FileVersionTarget,
    directory: string,
    revision: FileVersionRevision,
    expectedSource: FileVersionFingerprint
  ): Promise<void> {
    // Keep incomplete captures outside the published history.
    const content = path.join(directory, 'content')
    const source = await fs.open(target.sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stats = await source.stat({ bigint: true })
      if (!stats.isFile()) throw new Error('Version source is no longer a regular file')
      // An atomic replacement of the source path can occur between observing it and opening it.
      if (!this.sameFingerprint(this.fingerprintFromStats(stats), expectedSource)) {
        throw new Error('Version source changed before capture')
      }
      // Revisions archive file contents only. New content files use the process umask.
      await writeFromStream(content, source.createReadStream({ autoClose: false }), { exclusive: true })
    } finally {
      await source.close()
    }
    await fs.writeFile(path.join(directory, 'revision.json'), JSON.stringify(revision), { flag: 'wx', mode: 0o600 })
  }

  private async createPendingDirectory(target: FileVersionTarget): Promise<string> {
    const pending = path.join(target.storeRoot, 'pending')
    await checkDirectory(target.storeAnchor, pending, true)
    return fs.mkdtemp(path.join(pending, FILE_VERSION_PENDING_PREFIX))
  }

  async target(user: UserModel, space: SpaceEnv, filePath: string): Promise<FileVersionTarget | undefined> {
    // Resolves the backing repository, version paths and quota keys for a destination.
    if (space.dbFile.inTrash) return this.resolveTrashTarget(space.dbFile, filePath)
    const { ownerId, spaceId } = space.dbFile
    const storeAnchor = path.resolve(path.dirname(temporaryRootFromSpace(user, space)))
    if (space.root?.externalPath || space.root?.file?.root?.externalPath) {
      // Canonicalize storage for shared history while keeping the quota key of the authorized binding.
      const externalPath = await fs.realpath(storeAnchor)
      const sourceRoot = isPathInside(storeAnchor, filePath, true) ? storeAnchor : externalPath
      return this.buildTarget(
        { type: 'external', externalPath, relativePath: path.relative(sourceRoot, filePath) },
        externalPath,
        false,
        quotaCacheKeyFromSpace(user.id, space, true) ?? undefined
      )
    }
    if (ownerId) {
      const login = space.inPersonalSpace ? user.login : space.root?.owner?.login
      if (!login || storeAnchor !== UserModel.getHomePath(login)) return
      return this.buildTarget({ type: 'user', id: ownerId, login, relativePath: path.relative(UserModel.getFilesPath(login), filePath) }, storeAnchor)
    }
    if (spaceId) {
      const alias = space.inSharesRepository ? space.root?.file?.space?.alias : space.alias
      if (!alias) return
      return this.buildTarget(
        { type: 'space', id: spaceId, alias, relativePath: path.relative(SpaceModel.getFilesPath(alias), filePath) },
        storeAnchor
      )
    }
  }

  private buildTarget(
    location: FileVersionLocation,
    storeAnchor: string,
    allowRepositoryRoot = false,
    externalQuotaKey?: string
  ): FileVersionTarget | undefined {
    // Derive the source and history paths from a repository-relative file path.
    const { relativePath } = location
    if (path.isAbsolute(relativePath)) return
    if (relativePath.split(path.sep).some((entry) => entry === '..' || filePathIdentity(entry) === filePathIdentity(FILES_VERSIONS_DIRECTORY))) return
    const sourceRoot =
      location.type === 'user'
        ? UserModel.getRepositoryPath(location.login, location.inTrash)
        : location.type === 'space'
          ? SpaceModel.getRepositoryPath(location.alias, location.inTrash)
          : storeAnchor
    const sourcePath = path.resolve(sourceRoot, relativePath)
    if (!isPathInside(sourceRoot, sourcePath, allowRepositoryRoot)) return
    const storeRoot = path.join(storeAnchor, location.type === 'external' ? FILES_VERSIONS_DIRECTORY : FILES_VERSIONS_NATIVE_DIRECTORY)

    return {
      location,
      sourcePath,
      storeAnchor,
      storeRoot,
      historyPath: path.join(storeRoot, location.type !== 'external' && location.inTrash ? 'trash' : 'active', relativePath),
      quotaEventKey:
        location.type === 'external'
          ? externalQuotaKey
          : genQuotaCacheKey(location.id, location.type === 'user' ? FILE_REPOSITORY.USER : FILE_REPOSITORY.SPACE, true)
    }
  }

  private async sourceFingerprint(target: FileVersionTarget): Promise<FileVersionFingerprint | undefined> {
    // Checks the live file's parent directories before reading its fingerprint.
    if (!(await checkDirectory(target.storeAnchor, path.dirname(target.sourcePath)))) return
    return this.fingerprint(target.sourcePath)
  }

  private async fingerprint(filePath: string): Promise<FileVersionFingerprint | undefined> {
    // Builds a fingerprint from regular-file metadata at the available precision.
    const stats = await fileStats(filePath)
    if (!stats?.isFile()) return
    return this.fingerprintFromStats(stats)
  }

  private fingerprintFromStats(stats: BigIntStats): FileVersionFingerprint {
    return {
      dev: stats.dev.toString(),
      ino: stats.ino.toString(),
      size: Number(stats.size),
      mtime: stats.mtimeNs.toString()
    }
  }

  private sameFingerprint(first: FileVersionFingerprint | undefined, second: FileVersionFingerprint | undefined): boolean {
    // Match the file identity and observable content metadata.
    if (!first || !second) return false
    return first.dev === second.dev && first.ino === second.ino && this.sameContentMetadata(first, second)
  }

  private sameContentMetadata(first: FileVersionContentFingerprint | undefined, second: FileVersionContentFingerprint): boolean {
    // Size and mtime are portable hints for attribution within the history at this path.
    return !!first && first.size === second.size && first.mtime === second.mtime
  }

  private async readHistoryNode(historyPath: string): Promise<FileVersionNode | undefined> {
    // A mirrored folder can have a child named node.json, represented by a directory.
    const nodePath = path.join(historyPath, 'node.json')
    if (!(await fileStats(nodePath))?.isFile()) return
    const node = await readJson<FileVersionNode>(nodePath)
    if (node?.formatVersion === 1 && typeof node.lineageId === 'string' && node.lineageId) return node
  }

  private async readHistoryNodeForWrite(historyPath: string): Promise<FileVersionNode | undefined> {
    try {
      return await this.readHistoryNode(historyPath)
    } catch (error) {
      // An overwrite can start a new branch for malformed JSON. I/O errors leave the existing branch in place.
      if (!(error instanceof SyntaxError)) throw error
      this.logger.warn({ tag: this.readHistoryNodeForWrite.name, msg: `Invalid node.json in ${historyPath}: ${toErrorMessage(error)}` })
    }
  }

  private async cleanup(directory: string): Promise<boolean> {
    // Removes a storage entry and logs failures so cleanup stays best effort.
    try {
      await removeFiles(directory)
      return true
    } catch (error) {
      this.logger.warn({ tag: this.cleanup.name, msg: toErrorMessage(error) })
      return false
    }
  }
}
