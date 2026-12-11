import { ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ACTION } from '../../../../common/constants.js'
import { toErrorMessage } from '../../../../common/errors.js'
import { SERVER_NAME } from '../../../../common/shared.js'
import { SPACE_OPERATION } from '../../../spaces/constants/spaces.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { SpacesManager } from '../../../spaces/services/spaces-manager.service.js'
import { ensureTemporaryRootFromSpace, isNativeSpaceFilesRoot } from '../../../spaces/utils/paths.js'
import { haveSpaceEnvPermissions } from '../../../spaces/utils/permissions.js'
import type { UserModel } from '../../../users/models/user.model.js'
import { DEPTH } from '../../../webdav/constants/webdav.js'
import { FILE_ERROR } from '../../core/constants/errors.js'
import { FILE_OPERATION } from '../../core/constants/operations.js'
import { FileEvent } from '../../core/events/file-events.js'
import { FileError } from '../../core/models/file-error.js'
import { isInternalStorageEntry, makeDir, removeFiles, temporaryFilePath, writeFromStream } from '../../core/utils/files.js'
import { FilesLockManager } from '../../locks/services/files-lock-manager.service.js'
import { FILE_VERSION_COPY_DESTINATION_EXISTS } from '../constants/versions.js'
import type { FileVersionContent } from '../interfaces/file-version-access.interface.js'
import { resolveRevisionCopyParent } from '../utils/version-copy.js'
import { fileStats } from '../utils/versions-storage.js'
import { FilesVersionStore } from './files-version-store.service.js'
import { FilesVersions } from './files-versions.service.js'

@Injectable()
export class FilesVersionRestore {
  private readonly logger = new Logger(FilesVersionRestore.name)

  constructor(
    private readonly store: FilesVersionStore,
    private readonly versions: FilesVersions,
    private readonly locks: FilesLockManager,
    private readonly spacesManager: SpacesManager
  ) {}

  async restore(user: UserModel, space: SpaceEnv, revisionId: string): Promise<void> {
    if (!this.store.enabled) throw new NotFoundException('Versioning is disabled')
    await this.withRestoreLock(user, space, async () => {
      try {
        const { realPath } = space
        const original = await fs.lstat(realPath, { bigint: true })
        if (!original.isFile()) throw new NotFoundException('File not found')
        const revision = await this.store.revisionContent(user, space, revisionId)
        if (space.willExceedQuota(revision.size)) {
          throw new HttpException(FILE_ERROR.STORAGE_QUOTA_EXCEEDED, HttpStatus.INSUFFICIENT_STORAGE)
        }

        await this.publishRevision(user, space, revision, ACTION.UPDATE, async () => {
          const current = await fs.lstat(realPath, { bigint: true })
          if (
            !current.isFile() ||
            current.dev !== original.dev ||
            current.ino !== original.ino ||
            current.mtimeNs !== original.mtimeNs ||
            current.size !== original.size
          ) {
            throw new ConflictException('The destination changed during the operation')
          }
        })
      } catch (error) {
        this.rethrowRestoreError(error, 'Restoring requires temporary storage on the same filesystem')
      }
    })
  }

  async restoreCopy(user: UserModel, space: SpaceEnv, revisionId: string, name: string): Promise<{ path: string }> {
    if (!this.store.enabled) throw new NotFoundException('Versioning is disabled')
    try {
      if (isInternalStorageEntry(name)) throw new ForbiddenException('Internal storage locations are not accessible')

      const copyParent = await resolveRevisionCopyParent(this.spacesManager, user, space)
      if (!copyParent) throw new ForbiddenException('You are not allowed to create a copy next to this file')
      const { parent, dev, ino } = copyParent
      await this.assertCopyNameAvailable(parent, name)

      const destination = await this.spacesManager.spaceEnv(user, [...parent.url.split('/'), name])
      if (
        !destination?.enabled ||
        destination.inTrashRepository ||
        !haveSpaceEnvPermissions(destination, SPACE_OPERATION.ADD) ||
        destination.realPath !== path.join(parent.realPath, name)
      ) {
        throw new ForbiddenException('You are not allowed to create the destination')
      }

      const revision = await this.store.revisionContent(user, space, revisionId)
      if (destination.quotaIsExceeded || destination.willExceedQuota(revision.size)) {
        throw new HttpException(FILE_ERROR.STORAGE_QUOTA_EXCEEDED, HttpStatus.INSUFFICIENT_STORAGE)
      }

      await this.withRestoreLock(user, destination, () =>
        this.publishRevision(user, destination, revision, ACTION.ADD, async () => {
          await this.assertCopyNameAvailable(parent, name)
          const currentParent = await fs.stat(parent.realPath, { bigint: true })
          if (!currentParent.isDirectory() || currentParent.dev !== dev || currentParent.ino !== ino) {
            throw new ConflictException('The destination changed during the operation')
          }
        })
      )
      return { path: destination.url }
    } catch (error) {
      this.rethrowRestoreError(error, 'Restoring as a copy requires temporary storage on the same filesystem')
    }
  }

  private async withRestoreLock(user: UserModel, space: SpaceEnv, restore: () => Promise<void>): Promise<void> {
    const [locked, lock] = await this.locks.create(user, space.dbFile, SERVER_NAME, DEPTH.RESOURCE)
    if (!locked) throw new HttpException('The file is locked', HttpStatus.LOCKED)
    try {
      await restore()
    } finally {
      await this.locks
        .removeLock(space.dbFile, lock)
        .catch((error: unknown) => this.logger.warn({ tag: this.withRestoreLock.name, msg: toErrorMessage(error) }))
    }
  }

  private async publishRevision(
    user: UserModel,
    space: SpaceEnv,
    revision: FileVersionContent,
    action: ACTION.ADD | ACTION.UPDATE,
    checkDestination: () => Promise<void>
  ): Promise<void> {
    const { realPath } = space
    const temporaryRoot = await ensureTemporaryRootFromSpace(user, space)
    await makeDir(temporaryRoot, true)
    let stagedPath: string | undefined = temporaryFilePath(temporaryRoot, user.id, realPath, FILE_OPERATION.UPLOAD)
    try {
      await this.stageRevision(revision, stagedPath)
      const write = await this.versions.prepareWrite(user, space, realPath, stagedPath)
      try {
        if (action === ACTION.ADD && write?.previous) throw this.copyNameConflict()
        await checkDestination()
        if (action === ACTION.ADD) {
          // The hard link publishes the staged file atomically and fails if another writer created the destination.
          await fs.link(stagedPath, realPath)
        } else {
          // Keep the live file available until the staged revision is ready to replace it atomically.
          await fs.rename(stagedPath, realPath)
          stagedPath = undefined
        }
      } catch (error) {
        if (write) await this.store.discardWrite(write)
        if (action === ACTION.ADD && (error as NodeJS.ErrnoException).code === 'EEXIST') throw this.copyNameConflict(error)
        throw error
      }

      const versionTarget = await this.versions.recordWrite(write, user)
      FileEvent.emit('event', { user, space, action, rPath: realPath, ...(versionTarget && { versionTarget }) })
    } finally {
      if (stagedPath) {
        await removeFiles(stagedPath).catch((error: unknown) => this.logger.warn({ tag: this.publishRevision.name, msg: toErrorMessage(error) }))
      }
    }
  }

  private rethrowRestoreError(error: unknown, crossDeviceMessage: string): never {
    if (error instanceof FileError) throw new HttpException(error.message, error.httpCode, { cause: error })
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENAMETOOLONG') throw new HttpException('File name is too long', HttpStatus.BAD_REQUEST, { cause: error })
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new NotFoundException('File or revision not found', { cause: error })
    if (code === 'ENOSPC' || code === 'EDQUOT') throw new HttpException('Insufficient storage', HttpStatus.INSUFFICIENT_STORAGE, { cause: error })
    if (code === 'EXDEV') throw new ConflictException(crossDeviceMessage, { cause: error })
    throw error
  }

  private async assertCopyNameAvailable(parent: SpaceEnv, name: string): Promise<void> {
    if (
      (await fileStats(path.join(parent.realPath, name))) ||
      (isNativeSpaceFilesRoot(parent, parent.realPath) && (await this.spacesManager.hasRootAlias(parent.id, name)))
    ) {
      throw this.copyNameConflict()
    }
  }

  private copyNameConflict(cause?: unknown): ConflictException {
    return new ConflictException({ message: 'This name is already used', code: FILE_VERSION_COPY_DESTINATION_EXISTS }, { cause })
  }

  private async stageRevision(revision: FileVersionContent, stagedPath: string): Promise<void> {
    // An open descriptor keeps the content readable if retention removes its directory during the copy.
    const source = await fs.open(revision.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stats = await source.stat()
      if (!stats.isFile() || stats.size !== revision.size) throw new NotFoundException('Revision not found')
      // Restores intentionally use the process umask. The replacement can have a different mode from the live file.
      await writeFromStream(stagedPath, source.createReadStream({ autoClose: false }), { exclusive: true })
    } finally {
      await source.close()
    }
  }
}
