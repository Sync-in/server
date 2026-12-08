import { ConflictException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common'
import fs from 'node:fs/promises'
import { ACTION } from '../../../../common/constants.js'
import { toErrorMessage } from '../../../../common/errors.js'
import { SERVER_NAME } from '../../../../common/shared.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { ensureTemporaryRootFromSpace } from '../../../spaces/utils/paths.js'
import type { UserModel } from '../../../users/models/user.model.js'
import { DEPTH } from '../../../webdav/constants/webdav.js'
import { FILE_ERROR } from '../../core/constants/errors.js'
import { FILE_OPERATION } from '../../core/constants/operations.js'
import { FileEvent } from '../../core/events/file-events.js'
import { FileError } from '../../core/models/file-error.js'
import { makeDir, removeFiles, temporaryFilePath, writeFromStream } from '../../core/utils/files.js'
import { FilesLockManager } from '../../locks/services/files-lock-manager.service.js'
import type { FileVersionContent } from '../interfaces/file-version-access.interface.js'
import { FilesVersionStore } from './files-version-store.service.js'
import { FilesVersions } from './files-versions.service.js'

@Injectable()
export class FilesVersionRestore {
  private readonly logger = new Logger(FilesVersionRestore.name)

  constructor(
    private readonly store: FilesVersionStore,
    private readonly versions: FilesVersions,
    private readonly locks: FilesLockManager
  ) {}

  async restore(user: UserModel, space: SpaceEnv, revisionId: string): Promise<void> {
    // Keep the live file available until the archived content is fully staged.
    if (!this.store.enabled) throw new NotFoundException('Versioning is disabled')
    const [locked, lock] = await this.locks.create(user, space.dbFile, SERVER_NAME, DEPTH.RESOURCE)
    if (!locked) throw new HttpException('The file is locked', HttpStatus.LOCKED)

    let stagedPath: string | undefined
    try {
      const { realPath } = space
      const original = await fs.lstat(realPath, { bigint: true })
      if (!original.isFile()) throw new NotFoundException('File not found')
      const revision = await this.store.revisionContent(user, space, revisionId)
      if (space.willExceedQuota(revision.size)) {
        throw new HttpException(FILE_ERROR.STORAGE_QUOTA_EXCEEDED, HttpStatus.INSUFFICIENT_STORAGE)
      }

      const temporaryRoot = await ensureTemporaryRootFromSpace(user, space)
      await makeDir(temporaryRoot, true)
      stagedPath = temporaryFilePath(temporaryRoot, user.id, realPath, FILE_OPERATION.UPLOAD)
      await this.stageRevision(revision, stagedPath)

      const write = await this.versions.prepareWrite(user, space, realPath, stagedPath)
      try {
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
        // The atomic rename is the point at which the staged content replaces the live file.
        await fs.rename(stagedPath, realPath)
        stagedPath = undefined
      } catch (error) {
        if (write) await this.store.discardWrite(write)
        throw error
      }

      const versionTarget = await this.versions.recordWrite(write, user)
      FileEvent.emit('event', { user, space, action: ACTION.UPDATE, rPath: realPath, ...(versionTarget && { versionTarget }) })
    } catch (error) {
      if (error instanceof FileError) throw new HttpException(error.message, error.httpCode, { cause: error })
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new NotFoundException('File or revision not found', { cause: error })
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new HttpException('Insufficient storage', HttpStatus.INSUFFICIENT_STORAGE, { cause: error })
      if (code === 'EXDEV') throw new ConflictException('Restoring requires temporary storage on the same filesystem', { cause: error })
      throw error
    } finally {
      if (stagedPath) {
        await removeFiles(stagedPath).catch((error: unknown) => this.logger.warn({ tag: this.restore.name, msg: toErrorMessage(error) }))
      }
      await this.locks
        .removeLock(space.dbFile, lock)
        .catch((error: unknown) => this.logger.warn({ tag: this.restore.name, msg: toErrorMessage(error) }))
    }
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
