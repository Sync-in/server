import { ForbiddenException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { toErrorMessage } from '../../../../common/errors.js'
import { configuration } from '../../../../configuration/config.environment.js'
import { SpaceModel } from '../../../spaces/models/space.model.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { temporaryRootFromSpace } from '../../../spaces/utils/paths.js'
import { UserModel } from '../../../users/models/user.model.js'
import { isSafePathSegment } from '../../../users/utils/login.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import type { FileDBProps } from '../../core/interfaces/file-db-props.interface.js'
import { FileError } from '../../core/models/file-error.js'
import { filePathIdentity, fileSize, isPathInside, removeFiles, tryReflink } from '../../core/utils/files.js'
import { genQuotaCacheKey, quotaCacheKeyFromSpace } from '../../quota/utils/quota.js'
import {
  FILE_VERSION_ABANDONED_GRACE_MS,
  FILE_VERSION_DETACHED_NAME,
  FILE_VERSION_PENDING_PREFIX,
  FILE_VERSION_REVISION_NAME,
  FILES_EXTERNAL_VERSIONS_HISTORY_DIRECTORY,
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
  FileVersionNode,
  FileVersionPreparedRevision,
  FileVersionPruneResult,
  FileVersionRevision,
  FileVersionTarget,
  FileVersionWrite
} from '../interfaces/file-version.interface.js'
import { expiredRevisionIds } from '../utils/versions-retention.js'

@Injectable()
export class FilesVersionStore {
  private readonly logger = new Logger(FilesVersionStore.name)
  readonly enabled = configuration.applications.files.versions.enabled

  resolveTarget(location: FileVersionLocation, allowRepositoryRoot = false): FileVersionTarget | undefined {
    // Rebuild derived paths from the repository resolved when the write was authorized.
    if (!location || typeof location.relativePath !== 'string') return
    if (location.type !== 'external' && (!Number.isSafeInteger(location.id) || location.id <= 0)) return
    switch (location.type) {
      case 'user':
        if (isSafePathSegment(location.login)) return this.buildTarget(location, UserModel.getHomePath(location.login), allowRepositoryRoot)
        return
      case 'space':
        if (isSafePathSegment(location.alias)) return this.buildTarget(location, SpaceModel.getHomePath(location.alias), allowRepositoryRoot)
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

  isSameRepository(source: FileVersionTarget, destination: FileVersionTarget): boolean {
    // External aliases share a canonical store. Native active and trash paths share a repository ID.
    if (source.storeRoot !== destination.storeRoot || source.location.type !== destination.location.type) return false
    if (source.location.type === 'external') return true
    return destination.location.type !== 'external' && source.location.id === destination.location.id
  }

  async listRevisions(user: UserModel, space: SpaceEnv, limit: number, before?: string): Promise<FileVersionListItem[]> {
    // Apply the cursor to names before reading only the manifests needed for the page.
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
      const revision = await this.readRevision(path.join(history.revisions, name), name, history.lineageId)
      if (!revision) continue
      const { revisionId, capturedAt, writtenAt, author } = revision
      items.push({
        revisionId,
        capturedAt,
        writtenAt: typeof writtenAt === 'string' && Number.isFinite(Date.parse(writtenAt)) ? writtenAt : null,
        author: author ? { fullName: author.fullName, email: author.email, login: author.login } : null,
        size: revision.fingerprint.size
      })
    }
    return items
  }

  async revisionContent(user: UserModel, space: SpaceEnv, revisionId: string): Promise<FileVersionContent> {
    // Resolve only revisions belonging to the current file's history.
    if (!FILE_VERSION_REVISION_NAME.test(revisionId)) throw new NotFoundException('Revision not found')
    const history = await this.activeRevisionHistory(user, space)
    if (!history) throw new NotFoundException('Revision not found')
    const directory = path.join(history.revisions, revisionId)
    if (!(await this.fileStats(directory))?.isDirectory()) throw new NotFoundException('Revision not found')
    const revision = await this.readRevision(directory, revisionId, history.lineageId)
    if (!revision) throw new NotFoundException('Revision not found')
    const content = await this.readRevisionContent(directory, revision.fingerprint.size)
    if (!content) throw new NotFoundException('Revision not found')
    return content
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
        !(await this.reconcileFileStats(target.sourcePath))?.isFile() ||
        !(await this.checkDirectory(target.storeAnchor, path.dirname(target.sourcePath)))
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
      if (!(await this.reconcileFileStats(target.historyPath))?.isDirectory()) return
      const revisions = await this.checkDirectory(target.storeAnchor, path.join(target.historyPath, 'revisions'))
      if (!revisions) return
      const node = await this.readHistoryNode(target.historyPath)
      if (node) return { revisions, lineageId: node.lineageId }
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
    // Collects the destination state and staged file identity before publication.
    if (space.dbFile.inTrash) {
      this.logger.verbose({ tag: this.prepareWrite.name, msg: `Skipping version tracking for trash destination: ${filePath}` })
      return
    }
    const target = await this.target(user, space, filePath)
    if (!target) {
      this.logger.verbose({ tag: this.prepareWrite.name, msg: `No version store for destination: ${filePath}` })
      return
    }

    // Even when capture is suspended, a creation can supersede an existing history.
    const captureEnabled = this.enabled && space.versionsEnabled
    if (!captureEnabled && !(await this.checkDirectory(target.storeAnchor, target.historyPath))) {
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
        write.preparedRevision = await this.preparePreviousRevision(target, previous, incoming)
      } catch (error) {
        this.logger.warn({ tag: this.prepareWrite.name, msg: toErrorMessage(error) })
      }
    }
    return write
  }

  async recordWrite(write: FileVersionWrite, user: UserModel | null): Promise<boolean> {
    // Record the observed file state. A failed write has no known author.
    const { target, previous, staged, preparedRevision } = write
    if (!user && !preparedRevision) return false
    const fingerprint = await this.sourceFingerprint(target)
    if (!user && this.sameFingerprint(previous, fingerprint)) return false
    // Attribute the write only if the destination still holds the staged file.
    if (!fingerprint || (staged && !this.sameFingerprint(staged, fingerprint))) {
      throw new Error('Published file no longer matches the staged write')
    }
    // An in-place write keeps the file identity while changing its contents.
    if (!staged && previous && (previous.dev !== fingerprint.dev || previous.ino !== fingerprint.ino)) {
      throw new Error('Published file no longer matches the in-place write')
    }

    await this.checkDirectory(target.storeAnchor, path.dirname(target.historyPath))
    for (let ancestor = path.dirname(target.historyPath); ancestor !== target.storeRoot; ancestor = path.dirname(ancestor)) {
      if ((await this.fileStats(path.join(ancestor, 'node.json')))?.isFile()) {
        throw new Error('An existing file history occupies a parent of the written path')
      }
    }

    let node: FileVersionNode | undefined
    if (await this.checkDirectory(target.storeAnchor, target.historyPath)) {
      node = previous ? await this.readHistoryNodeForWrite(target.historyPath) : undefined
      if (!node) {
        // A creation or an invalid manifest starts a separate history.
        await this.detachHistory(target)
      }
    }
    await this.checkDirectory(target.storeAnchor, target.historyPath, true)

    const metadata: FileVersionNode = {
      formatVersion: 1,
      lineageId: node?.lineageId ?? preparedRevision?.revision.lineageId ?? randomUUID(),
      fingerprint: { size: fingerprint.size, mtime: fingerprint.mtime },
      writtenAt: user ? new Date().toISOString() : null,
      author: user ? { fullName: user.fullName, email: user.email, login: user.login } : null
    }
    await this.writeNode(target.historyPath, metadata)
    if (!preparedRevision || preparedRevision.revision.lineageId !== metadata.lineageId) return false
    const revisions = path.join(target.historyPath, 'revisions')
    await this.checkDirectory(target.storeAnchor, revisions, true)
    await fs.rename(preparedRevision.directory, path.join(revisions, preparedRevision.revision.revisionId))
    this.logger.verbose({ tag: this.recordWrite.name, msg: `Archived replaced content for ${target.sourcePath}` })
    return true
  }

  async discardWrite(write: FileVersionWrite): Promise<void> {
    // Drop a prepared revision that will not be published.
    if (write.preparedRevision) await this.cleanup(write.preparedRevision.directory)
  }

  async prepareMove(source: FileVersionTarget): Promise<FileVersionMove | undefined> {
    // Collect only paths represented in the history before the disk move.
    const historyIdentity = await this.historyIdentity(source)
    if (!historyIdentity) return
    if (!(await this.checkDirectory(source.storeAnchor, path.dirname(source.sourcePath)))) return
    const relativePaths: string[] = []
    await this.collectMovePaths(source, '', relativePaths)
    return { source, historyIdentity, relativePaths }
  }

  async moveHistory(move: FileVersionMove, destination: FileVersionTarget): Promise<FileVersionLocation[]> {
    // Move the branch and return the histories to queue for retention.
    const { source, historyIdentity, relativePaths } = move
    if (!this.isSameRepository(source, destination)) return []
    if (!(await this.checkDirectory(source.storeAnchor, source.historyPath))) return []
    const currentHistory = await this.fileStats(source.historyPath)
    if (currentHistory?.dev !== historyIdentity.dev || currentHistory.ino !== historyIdentity.ino) return []

    await this.checkDirectory(destination.storeAnchor, path.dirname(destination.historyPath))
    for (let ancestor = path.dirname(destination.historyPath); ancestor !== destination.storeRoot; ancestor = path.dirname(ancestor)) {
      if ((await this.fileStats(path.join(ancestor, 'node.json')))?.isFile()) {
        await this.detachHistory({ ...destination, historyPath: ancestor })
      }
    }
    if (source.historyPath !== destination.historyPath) {
      const existing = await this.fileStats(destination.historyPath)
      // Check the inode before resolving the destination spelling on case-insensitive volumes.
      if (existing && (existing.dev !== historyIdentity.dev || existing.ino !== historyIdentity.ino)) {
        await this.detachHistory(destination)
      }
      await this.checkDirectory(destination.storeAnchor, path.dirname(destination.historyPath), true)
      await fs.rename(source.historyPath, destination.historyPath)
    }
    const movedLocations: FileVersionLocation[] = []
    for (const relativePath of relativePaths) {
      const target = {
        ...destination,
        sourcePath: path.join(destination.sourcePath, relativePath),
        historyPath: path.join(destination.historyPath, relativePath)
      }
      if (!(await this.checkDirectory(target.storeAnchor, target.historyPath))) continue
      const current = await this.readHistoryNode(target.historyPath)
      if (!current || !(await this.sourceFingerprint(target))) {
        await this.detachHistory(target)
        if (!relativePath) return []
        continue
      }
      movedLocations.push({ ...destination.location, relativePath: path.join(destination.location.relativePath, relativePath) })
    }
    return movedLocations
  }

  async historyIdentity(target: FileVersionTarget): Promise<FileVersionHistoryIdentity | undefined> {
    // Identify the history directory itself so a reused path can be detected.
    if (!(await this.checkDirectory(target.storeAnchor, target.historyPath))) return
    const stats = await this.fileStats(target.historyPath)
    if (stats?.isDirectory() && stats.ino !== 0n) return { dev: stats.dev, ino: stats.ino }
  }

  async detachHistory(target: FileVersionTarget, guard?: FileVersionDetachGuard): Promise<void> {
    // Keep an obsolete branch for the deferred cleanup pass.
    if (!(await this.checkDirectory(target.storeAnchor, target.historyPath))) return
    const detached = path.join(target.storeRoot, 'detached')
    await this.checkDirectory(target.storeAnchor, detached, true)
    if (guard) {
      // A recreated directory can reuse the same history container for its new children.
      if (guard.sourceMustBe) {
        const source = await this.reconcileFileStats(target.sourcePath)
        if (source && (guard.sourceMustBe === 'absent' || source.isFile())) return
      }
      const current = await this.fileStats(target.historyPath)
      if (!current?.isDirectory() || current.dev !== guard.identity.dev || current.ino !== guard.identity.ino) return
    }
    await fs.rename(target.historyPath, path.join(detached, `${Date.now()}-${randomUUID()}`))
  }

  private async collectMovePaths(source: FileVersionTarget, relativePath: string, paths: string[]): Promise<void> {
    // A node marks a file history. A directory without one can contain histories for its children.
    const historyPath = path.join(source.historyPath, relativePath)
    const filePath = path.join(source.sourcePath, relativePath)
    const node = await this.readHistoryNode(historyPath)
    if (node) {
      paths.push(relativePath)
      return
    }
    if (!(await this.fileStats(filePath))?.isDirectory()) {
      // The mirrored subtree belongs to a directory that is no longer present.
      paths.push(relativePath)
      return
    }
    for (const entry of await fs.readdir(historyPath, { withFileTypes: true })) {
      if (entry.isDirectory()) await this.collectMovePaths(source, path.join(relativePath, entry.name), paths)
    }
  }

  private async writeNode(historyPath: string, metadata: FileVersionNode): Promise<void> {
    // Publish a complete node in a single rename.
    const temporaryNode = path.join(historyPath, `.node-${randomUUID()}.json`)
    try {
      await fs.writeFile(temporaryNode, JSON.stringify(metadata), { flag: 'wx', mode: 0o600 })
      await fs.rename(temporaryNode, path.join(historyPath, 'node.json'))
    } catch (error) {
      await this.cleanup(temporaryNode)
      throw error
    }
  }

  async prune(target: FileVersionTarget, now = Date.now()): Promise<FileVersionPruneResult> {
    // A folder at a reused path can have a child named revisions in the mirrored tree.
    if (this.hasRevisionRetention() && (await this.checkDirectory(target.storeAnchor, target.historyPath))) {
      const node = await this.readHistoryNode(target.historyPath)
      if (node) return this.pruneRevisions(target, node, now)
    }
    return { removed: false, needsRetry: false }
  }

  async pruneRepository(location: FileVersionLocation, visited: Set<string>, now: number): Promise<string | undefined> {
    // Process existing version stores once, including histories that lost their cache marker.
    const target = this.resolveTarget(location, true)
    if (!target) return
    const realStoreRoot = await this.checkDirectory(target.storeAnchor, target.storeRoot)
    if (!realStoreRoot || visited.has(realStoreRoot)) return
    visited.add(realStoreRoot)

    let removed = false
    const { storeAnchor, storeRoot } = target
    for (const tree of ['active', 'trash', 'pending', 'detached'] as const) {
      if (tree === 'trash' && location.type === 'external') continue
      try {
        const directory = path.join(storeRoot, tree)
        if (!(await this.checkDirectory(storeAnchor, directory))) continue
        let changed: boolean
        if (tree === 'active' || tree === 'trash') {
          const history = tree === 'active' ? target : this.resolveTarget({ ...location, inTrash: true }, true)
          if (!history || !(await this.checkDirectory(storeAnchor, history.sourcePath))) continue
          changed = await this.pruneHistories(history, history.sourcePath, now)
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

  private async pruneHistories(target: FileVersionTarget, sourceRoot: string, now: number): Promise<boolean> {
    // Stream the mirror and confirm each branch still represents the corresponding source.
    const { storeAnchor, historyPath, sourcePath } = target
    let removed = false
    try {
      if (sourcePath !== sourceRoot) {
        const source = await this.reconcileFileStats(sourcePath)
        // A regular node.json marks an obsolete file history here even if its JSON is malformed.
        // A child actually named node.json has a directory in the mirror.
        if (!source || (!source.isFile() && (await this.fileStats(path.join(historyPath, 'node.json')))?.isFile())) {
          const identity = await this.historyIdentity(target)
          if (identity && (await this.checkDirectory(storeAnchor, sourceRoot))) {
            await this.detachHistory(target, { identity, sourceMustBe: source ? 'not-file' : 'absent' })
          }
          return false
        }
        if (source.isFile()) {
          const node = await this.readHistoryNode(historyPath)
          if (node) return this.hasRevisionRetention() && (await this.pruneRevisions(target, node, now)).removed
        }
      }
      for await (const entry of await fs.opendir(historyPath)) {
        if (!entry.isDirectory()) continue
        const child = { ...target, historyPath: path.join(historyPath, entry.name), sourcePath: path.join(sourcePath, entry.name) }
        removed = (await this.pruneHistories(child, sourceRoot, now)) || removed
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn({ tag: this.pruneHistories.name, msg: toErrorMessage(error) })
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
          const stats = await this.fileStats(entryPath)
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

  private async pruneRevisions(target: FileVersionTarget, node: FileVersionNode, now: number): Promise<FileVersionPruneResult> {
    // Report disk changes separately from deletions that still need to be retried.
    const result = { removed: false, needsRetry: false }
    const { storeAnchor, storeRoot, historyPath } = target
    const revisions = path.join(historyPath, 'revisions')
    if (!(await this.checkDirectory(storeAnchor, revisions))) return result
    const directory = await this.fileStats(revisions)
    if (!directory?.isDirectory()) return result
    const names = await this.revisionNames(revisions)
    const retention = configuration.applications.files.versions.retention
    if (names.length < 2 || (retention.mode === 'limits' && !retention.maxVersionAgeDays && names.length <= retention.maxVersionsPerFile)) {
      return result
    }
    const valid: FileVersionRevision[] = []
    for (const name of names) {
      const revisionPath = path.join(revisions, name)
      try {
        const revision = await this.readRevision(revisionPath, name, node.lineageId)
        if (revision && (await this.readRevisionContent(revisionPath, revision.fingerprint.size))) valid.push(revision)
      } catch (error) {
        this.logger.warn({ tag: this.pruneRevisions.name, msg: toErrorMessage(error) })
        result.needsRetry = true
      }
    }
    const expiredIds = expiredRevisionIds(valid, retention, now)
    if (!expiredIds.length) return result
    const detached = path.join(storeRoot, 'detached')
    await this.checkDirectory(storeAnchor, detached, true)
    for (const expired of expiredIds) {
      try {
        const current = await this.fileStats(revisions)
        // Stop if a concurrent write replaced the history branch.
        if (!current?.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino) break
        const revisionPath = path.join(revisions, expired)
        if (!(await this.fileStats(revisionPath))?.isDirectory()) continue
        // Move the entire revision first so a partial removal can be retried without its manifest.
        const toRemove = path.join(detached, `purge-${randomUUID()}`)
        await fs.rename(revisionPath, toRemove)
        if (await this.cleanup(toRemove)) result.removed = true
      } catch (error) {
        this.logger.warn({ tag: this.pruneRevisions.name, msg: toErrorMessage(error) })
        result.needsRetry = true
      }
    }
    return result
  }

  private hasRevisionRetention(): boolean {
    // A limits policy of zeroes still allows the daily cleanup of abandoned data.
    const { mode, maxVersionsPerFile, maxVersionAgeDays } = configuration.applications.files.versions.retention
    return mode === 'auto' || maxVersionsPerFile > 0 || maxVersionAgeDays > 0
  }

  private async preparePreviousRevision(
    target: FileVersionTarget,
    previous: FileVersionFingerprint,
    incoming?: FileVersionIncomingFile
  ): Promise<FileVersionPreparedRevision | undefined> {
    // Stage the content that is about to be replaced, preserving its author when tracked.
    let incomingSize = 0
    if (incoming) incomingSize = 'size' in incoming ? incoming.size : await fileSize(incoming.path).catch(() => 0)
    const { minFreeSpace } = configuration.applications.files.versions
    if (minFreeSpace > 0 || incomingSize > 0) {
      const { bavail, bsize } = await fs.statfs(target.storeRoot).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        // The first overwrite can happen before the version store exists.
        await this.checkDirectory(target.storeAnchor, target.storeRoot, true)
        return fs.statfs(target.storeRoot)
      })
      const available = bavail * bsize
      // The archived content keeps the blocks that truncating the live file would otherwise free.
      if (available < incomingSize || (minFreeSpace > 0 && available - previous.size < minFreeSpace)) {
        this.logger.verbose({ tag: this.preparePreviousRevision.name, msg: `Skipping capture: insufficient free space for ${target.sourcePath}` })
        return
      }
    }
    const node = (await this.checkDirectory(target.storeAnchor, target.historyPath))
      ? await this.readHistoryNodeForWrite(target.historyPath)
      : undefined
    // Keep the history at this path, and reuse the author only when the content metadata matches.
    const attributedNode = this.sameContentMetadata(node?.fingerprint, previous) ? node : undefined
    const prepared = await this.prepareRevision(target, {
      formatVersion: 1,
      lineageId: node?.lineageId ?? randomUUID(),
      fingerprint: { size: previous.size, mtime: previous.mtime },
      author: attributedNode?.author ?? null,
      writtenAt: attributedNode?.writtenAt ?? null
    })
    let unchanged = false
    try {
      unchanged = this.sameFingerprint(await this.sourceFingerprint(target), previous)
      if (unchanged) return prepared
    } finally {
      if (!unchanged) await this.cleanup(prepared.directory)
    }
  }

  private async revisionNames(revisions: string, before?: string): Promise<string[]> {
    // Only directories with generated names count as published revisions.
    return (await fs.readdir(revisions, { withFileTypes: true }))
      .filter((entry) => (!before || entry.name < before) && entry.isDirectory() && FILE_VERSION_REVISION_NAME.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse()
  }

  private async readRevision(directory: string, revisionId: string, lineageId: string): Promise<FileVersionRevision | undefined> {
    // Accept only manifests that match the revision name and its current history.
    let revision: FileVersionRevision | undefined
    try {
      revision = await this.readJson<FileVersionRevision>(path.join(directory, 'revision.json'))
    } catch (error) {
      if (error instanceof SyntaxError) return
      throw error
    }
    const size = revision?.fingerprint?.size
    if (
      revision?.formatVersion === 1 &&
      revision.revisionId === revisionId &&
      revision.lineageId === lineageId &&
      typeof revision.capturedAt === 'string' &&
      revisionId.startsWith(`${revision.capturedAt.replaceAll(/[-:.]/g, '')}-`) &&
      Number.isFinite(Date.parse(revision.capturedAt)) &&
      typeof size === 'number' &&
      Number.isSafeInteger(size) &&
      size >= 0
    ) {
      return revision
    }
  }

  private async readRevisionContent(directory: string, size: number): Promise<FileVersionContent | undefined> {
    const content = path.join(directory, 'content')
    const stats = await this.fileStats(content)
    if (stats?.isFile() && Number(stats.size) === size) return { path: content, size }
  }

  private async prepareRevision(target: FileVersionTarget, metadata: FileVersionNode): Promise<FileVersionPreparedRevision> {
    // Keep incomplete captures outside the published history.
    const pending = path.join(target.storeRoot, 'pending')
    await this.checkDirectory(target.storeAnchor, pending, true)
    const directory = await fs.mkdtemp(path.join(pending, FILE_VERSION_PENDING_PREFIX))
    const capturedAt = new Date().toISOString()
    const revisionId = `${capturedAt.replaceAll(/[-:.]/g, '')}-${randomUUID()}`
    const revision: FileVersionRevision = { ...metadata, revisionId, capturedAt }
    try {
      const content = path.join(directory, 'content')
      if (!(await tryReflink(target.sourcePath, content))) await fs.copyFile(target.sourcePath, content, fs.constants.COPYFILE_EXCL)
      await fs.writeFile(path.join(directory, 'revision.json'), JSON.stringify(revision), { flag: 'wx', mode: 0o600 })
      return { directory, revision }
    } catch (error) {
      await this.cleanup(directory)
      throw error
    }
  }

  async target(user: UserModel, space: SpaceEnv, filePath: string): Promise<FileVersionTarget | undefined> {
    // Resolves the backing repository, version paths and quota keys for a destination.
    if (space.dbFile.inTrash) return this.resolveTrashTarget(space.dbFile, filePath)
    const { ownerId, spaceId } = space.dbFile
    const storeAnchor = path.resolve(path.dirname(temporaryRootFromSpace(user, space)))
    if (space.root?.externalPath || space.root?.file?.root?.externalPath) {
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
    // Resolve only the requested file and keep its private history confined to the backing repository.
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
    const storeRoot =
      location.type === 'external'
        ? path.join(storeAnchor, FILES_VERSIONS_DIRECTORY, FILES_EXTERNAL_VERSIONS_HISTORY_DIRECTORY)
        : path.join(storeAnchor, FILES_VERSIONS_NATIVE_DIRECTORY)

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
    if (!(await this.checkDirectory(target.storeAnchor, path.dirname(target.sourcePath)))) return
    return this.fingerprint(target.sourcePath)
  }

  private async fingerprint(filePath: string): Promise<FileVersionFingerprint | undefined> {
    // Builds a fingerprint from regular-file metadata at the available precision.
    const stats = await this.fileStats(filePath)
    if (!stats?.isFile()) return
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

  private async checkDirectory(anchor: string, directory: string, create = false): Promise<string | undefined> {
    // Returns the canonical directory after validation, optionally creating missing directories.
    if (!isPathInside(anchor, directory, true)) throw new Error('Version directory is outside its storage root')
    const relativePath = path.relative(anchor, directory)
    let current = anchor
    for (const part of relativePath.split(path.sep).filter(Boolean)) {
      current = path.join(current, part)
      let stats = await this.fileStats(current)
      if (!stats && create) {
        await fs.mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
        })
        stats = await this.fileStats(current)
      }
      if (!stats) return
      if (!stats.isDirectory()) throw new Error('Version path contains a non-directory entry')
    }
    const resolvedDirectory = await fs.realpath(directory)
    const resolvedRelativePath = path.relative(await fs.realpath(anchor), resolvedDirectory)
    // A case-insensitive volume can return a different spelling for the same directory.
    if (resolvedRelativePath !== relativePath && filePathIdentity(resolvedRelativePath) !== filePathIdentity(relativePath)) {
      throw new Error('Version directory resolves outside its expected location')
    }
    return resolvedDirectory
  }

  private async fileStats(filePath: string) {
    // Reads metadata without following the final symlink and treats a missing entry as absent.
    try {
      return await fs.lstat(filePath, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private async reconcileFileStats(filePath: string) {
    // A non-directory ancestor also means the historical source path no longer exists.
    try {
      return await this.fileStats(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return
      throw error
    }
  }

  private async readHistoryNode(historyPath: string): Promise<FileVersionNode | undefined> {
    // A mirrored folder can have a child named node.json, represented by a directory.
    const nodePath = path.join(historyPath, 'node.json')
    if (!(await this.fileStats(nodePath))?.isFile()) return
    const node = await this.readJson<FileVersionNode>(nodePath)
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

  private async readJson<T>(filePath: string): Promise<T | undefined> {
    // Reads JSON metadata from a regular file without following its final symlink.
    try {
      const file = await fs.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      try {
        if (!(await file.stat()).isFile()) throw new Error('Version metadata must be a regular file')
        return JSON.parse(await file.readFile('utf8')) as T
      } finally {
        await file.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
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
