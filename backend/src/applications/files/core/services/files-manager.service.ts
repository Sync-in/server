import { toErrorMessage } from '../../../../common/errors.js'
import { HttpService } from '@nestjs/axios'
import { HttpStatus, Injectable, Logger } from '@nestjs/common'
import type { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { FastifyAuthenticatedRequest } from '../../../../authentication/interfaces/auth-request.interface.js'
import { generateThumbnail } from '../../../../common/image.js'
import { SERVER_NAME } from '../../../../common/shared.js'
import { RUNTIME_ROOT } from '../../../../common/runtime-paths.js'
import { configuration } from '../../../../configuration/config.environment.js'
import { toErrorLog } from '../../../../infrastructure/errors.js'
import { HTTP_METHOD } from '../../../applications.constants.js'
import { NOTIFICATION_APP, NOTIFICATION_APP_EVENT } from '../../../notifications/constants/notifications.js'
import { NotificationContent } from '../../../notifications/interfaces/notification-properties.interface.js'
import { NotificationsManager } from '../../../notifications/services/notifications-manager.service.js'
import { SPACE_OPERATION } from '../../../spaces/constants/spaces.js'
import { FastifySpaceRequest } from '../../../spaces/interfaces/space-request.interface.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { SpacesManager } from '../../../spaces/services/spaces-manager.service.js'
import {
  ensureTemporaryRootFromSpace,
  isNativeSpaceFilesRoot,
  trashRelativePathFromSpace,
  trashTargetFromSpace
} from '../../../spaces/utils/paths.js'
import { canAccessToSpace, haveSpaceEnvPermissions } from '../../../spaces/utils/permissions.js'
import type { UserModel } from '../../../users/models/user.model.js'
import type { LOCK_DEPTH } from '../../../webdav/constants/webdav.js'
import { DEPTH } from '../../../webdav/constants/webdav.js'
import { CACHE_LOCK_FILE_TTL } from '../constants/cache.js'
import { TAR_EXTENSION, TAR_GZ_EXTENSION, ZIP_EXTENSION } from '../constants/compress.js'
import { COMPRESSION_EXTENSION } from '../constants/files.js'
import { FILE_OPERATION } from '../constants/operations.js'
import { SAMPLE_DOCUMENT_EXTENSIONS, SAMPLE_PATH_WITHOUT_EXT } from '../constants/samples.js'
import type { CompressFileDto, DownloadFileDto } from '../../operations/dto/file-operations.dto.js'
import type { DeleteFileOptions } from '../interfaces/delete-file.interface.js'
import type { FileDBProps } from '../interfaces/file-db-props.interface.js'
import type { CopyMoveDestinationMode } from '../interfaces/copy-move-file.interface.js'
import type { FileLock } from '../../locks/interfaces/file-lock.interface.js'
import type { FileLockProps } from '../interfaces/file-props.interface.js'
import type { FileThumbnail } from '../interfaces/file-thumbnail.interface.js'
import { SaveStreamOptions } from '../interfaces/save-stream.interface.js'
import { DestinationChangedError, FileError, SourceCleanupError } from '../models/file-error.js'
import { LockConflict } from '../../locks/models/file-lock-error.js'
import {
  checkFileName,
  copyFileContentToExisting,
  copyFiles,
  createEmptyFile,
  dirName,
  dirSize,
  fileName,
  filePathIdentity,
  fileSize,
  getMimeType,
  isInternalStorageEntry,
  isInternalStoragePath,
  isPathExists,
  isPathInside,
  isPathIsDir,
  makeDir,
  makeTemporaryDirectory,
  moveFiles,
  moveFilesWithCleanup,
  publishStagedUpload,
  removeFiles,
  temporaryFilePath,
  touchFile,
  truncateExistingFile,
  uniqueDatedFilePath,
  uniqueFilePathFromDir,
  writeUploadFromStream,
  writeUploadFromStreamAndChecksum
} from '../utils/files.js'
import { SendFile } from '../utils/send-file.js'
import { extractZip } from '../utils/unzip-file.js'
import { extractTar } from '../utils/untar-file.js'
import { DownloadFile } from '../utils/download-file.js'
import { FilesLockManager } from '../../locks/services/files-lock-manager.service.js'
import { FilesQueries } from './files-queries.service.js'
import { FileEvent, FileTaskEvent } from '../events/file-events.js'
import { ACTION } from '../../../../common/constants.js'
import {
  createUploadStreamLimiter,
  isMultipartCountLimitError,
  isMultipartFileTooLargeError,
  parseContentLength,
  parseContentRange,
  uploadTmpFilePath
} from '../utils/upload-file.js'
import { maxFileSizeExceededError, maxMultipartPartsExceededError } from '../utils/errors.js'
import { FilesTasksTransfer } from '../../tasks/services/files-tasks-transfer.service.js'
import type { FileVersionLocation, FileVersionWrite } from '../../versions/interfaces/file-version.interface.js'
import { FilesVersions } from '../../versions/services/files-versions.service.js'
import { createTar } from '../utils/tar-file.js'
import { createZip } from '../utils/zip-file.js'
import { FILE_ERROR } from '../constants/errors.js'

@Injectable()
export class FilesManager {
  // Request permissions are checked in the space guard. Dynamic filesystem operations also enforce their resolved destination permission here.
  private logger = new Logger(FilesManager.name)

  constructor(
    private readonly http: HttpService,
    private readonly filesQueries: FilesQueries,
    private readonly spacesManager: SpacesManager,
    private readonly notificationsManager: NotificationsManager,
    public readonly filesLockManager: FilesLockManager,
    private readonly filesTasksTransfer: FilesTasksTransfer,
    private readonly filesVersions: FilesVersions
  ) {}

  sendFileFromSpace(space: SpaceEnv, downloadName = ''): SendFile {
    return new SendFile(space.realPath, downloadName)
  }

  async saveStream(
    user: UserModel,
    space: SpaceEnv,
    req: FastifyAuthenticatedRequest,
    options: SaveStreamOptions & { checksumAlg: string }
  ): Promise<string>
  async saveStream(user: UserModel, space: SpaceEnv, req: FastifyAuthenticatedRequest, options?: any): Promise<boolean>
  async saveStream(user: UserModel, space: SpaceEnv, req: FastifyAuthenticatedRequest, options?: SaveStreamOptions): Promise<boolean | string> {
    // If tmpPath is used, we lock the final destination during the transfer
    // space.realPath is replaced by tmpPath (if allowed). If the move operation failed, we remove the tmp file
    this.checkNotTrashRepository(space)
    const writePath = options?.tmpPath || space.realPath
    const fExists = await isPathExists(space.realPath)
    const fTmpExists = options?.tmpPath ? await isPathExists(options.tmpPath) : false
    if (fExists && req.method === HTTP_METHOD.POST) {
      throw new FileError(HttpStatus.METHOD_NOT_ALLOWED, 'Resource already exists')
    }
    if (fExists && (await isPathIsDir(space.realPath))) {
      throw new FileError(HttpStatus.METHOD_NOT_ALLOWED, 'The location is a directory')
    }

    // Exclude resumable Content-Range requests from version capture.
    const contentRange = req.headers['content-range']
    const range = contentRange === undefined ? undefined : parseContentRange(contentRange)
    const startRange = range?.start ?? 0
    if (range) {
      const currentSize = fExists || fTmpExists ? await fileSize(writePath) : 0
      if (startRange !== currentSize) {
        throw new FileError(HttpStatus.BAD_REQUEST, 'Content-range : start offset does not match the current file size')
      }
    }
    // Check the complete upload against the limits and the current request against its own range.
    const maxUploadSize = configuration.applications.files.transfers.maxUploadSize
    const maxSize = Math.min(maxUploadSize, options?.maxSize ?? maxUploadSize)
    const rangeLength = range?.total === undefined ? undefined : range.end - startRange + 1
    const fileLimiter = createUploadStreamLimiter(space, maxSize).createFileLimiter(startRange, rangeLength)
    const contentLength = parseContentLength(req.headers['content-length'])
    if (contentLength !== undefined) {
      fileLimiter.assertKnownSize(contentLength)
      if (rangeLength !== undefined && contentLength !== rangeLength) {
        throw new FileError(HttpStatus.BAD_REQUEST, 'Content-range : content length does not match the range')
      }
    }
    const expectedUploadSize = options?.expectedUploadSize ?? range?.total
    if (range?.total !== undefined && range.total !== expectedUploadSize) {
      throw new FileError(HttpStatus.BAD_REQUEST, 'Content-range : total does not match the expected upload size')
    }
    if (expectedUploadSize !== undefined) {
      fileLimiter.assertFinalSize(expectedUploadSize)
    }

    if (options?.tmpPath) {
      // Ensure tmpPath parent dir exists
      await makeDir(dirName(options.tmpPath), true)
    } else if (!(await isPathExists(dirName(space.realPath)))) {
      throw new FileError(HttpStatus.CONFLICT, 'Parent must exists')
    }
    // File Lock
    let fileLock: FileLock | undefined
    if (options?.dav) {
      // Check locks
      await this.filesLockManager.checkConflicts(space.dbFile, options?.dav?.depth || DEPTH.RESOURCE, {
        userId: user.id,
        lockTokens: options.dav?.lockTokens
      })
    } else {
      // Create lock if there is no webdav context
      const [ok, lock] = await this.filesLockManager.create(user, space.dbFile, SERVER_NAME, DEPTH.RESOURCE)
      if (!ok) {
        throw new LockConflict(lock, 'Conflicting lock')
      }
      fileLock = lock
    }
    const fileEventAction = fExists ? ACTION.UPDATE : ACTION.ADD
    try {
      // todo: check file in db to update
      let versionWrite: FileVersionWrite | undefined
      let checksum: string | undefined
      try {
        // Opening the destination for a direct upload can truncate it before the first byte is written.
        if (!range && !options?.tmpPath) {
          versionWrite = await this.filesVersions.prepareWrite(user, space, space.realPath)
        }
        if (options?.checksumAlg) {
          checksum = await writeUploadFromStreamAndChecksum(writePath, req.raw, options.checksumAlg, { limiter: fileLimiter })
        } else {
          await writeUploadFromStream(writePath, req.raw, { limiter: fileLimiter })
        }
        fileLimiter.assertComplete()
        if (options?.tmpPath) {
          await options.validateTmpFile?.({ tmpPath: options.tmpPath, realPath: space.realPath, checksum })
          try {
            const destinationParent = dirName(space.realPath)
            if (!(await isPathExists(destinationParent))) {
              await this.filesVersions.createDirectoryWithHistory(user, space, destinationParent)
            }
            if (!range) {
              versionWrite = await this.filesVersions.prepareWrite(user, space, space.realPath, options.tmpPath)
            }
            await publishStagedUpload(options.tmpPath, space.realPath, true)
          } catch (e) {
            // cleanup tmp file
            await removeFiles(options.tmpPath).catch((error) =>
              this.logger.warn({ tag: this.saveStream.name, msg: `Failed to remove temporary upload: ${toErrorMessage(error)}` })
            )
            this.logger.error({ tag: this.saveStream.name, msg: `unable to move ${options.tmpPath} -> ${space.realPath} : ${toErrorMessage(e)}` })
            if (e instanceof FileError) throw e
            throw new FileError(HttpStatus.INTERNAL_SERVER_ERROR, 'Unable to move tmp file to dst file')
          }
        }
      } catch (error) {
        if (versionWrite) await this.filesVersions.recordFailedWrite(versionWrite)
        throw error
      }

      // Keep the published archive if an event listener throws.
      const versionTarget = versionWrite && (await this.filesVersions.recordWrite(versionWrite, user))
      FileEvent.emit('event', { user, space, action: fileEventAction, rPath: space.realPath, ...(versionTarget && { versionTarget }) })
      return options?.checksumAlg ? checksum! : fExists
    } finally {
      if (fileLock) {
        try {
          await this.filesLockManager.removeLock(space.dbFile, fileLock)
        } catch (e) {
          this.logger.warn({ tag: this.saveStream.name, msg: `Failed to remove lock ${fileLock.key}: ${toErrorMessage(e)}` })
        }
      }
    }
  }

  async prepareUploadOverwriteDestination(user: UserModel, space: SpaceEnv): Promise<void> {
    if ((await isPathExists(space.realPath)) && (await isPathIsDir(space.realPath))) {
      // Keep the publication lock owned by the upload while the conflicting directory is moved to the trash.
      await this.delete(user, space, undefined, undefined, { preserveExactLocks: true })
    }

    const parentPath = dirName(space.realPath)
    if ((await isPathExists(parentPath)) && !(await isPathIsDir(parentPath))) {
      const parentSpace = await this.spacesManager.spaceEnv(user, dirName(space.url).split('/'))
      if (!parentSpace || path.resolve(parentSpace.realPath) !== path.resolve(parentPath)) {
        throw new FileError(HttpStatus.INTERNAL_SERVER_ERROR, 'Unable to resolve upload destination parent')
      }
      await this.delete(user, parentSpace)
    }
  }

  async saveMultipart(user: UserModel, space: SpaceEnv, req: FastifySpaceRequest) {
    /* Accepted methods:
        POST: Creates new resource
        PUT: Creates or fully replaces a resource at the given URI (even if intermediate paths do not exist)
        PATCH: Updates the content of an existing resource without creating a new one.
               In this text-editing scenario, locking and refreshing occur automatically, but unlocking must be handled explicitly via
               the `unlock` method.
    */
    this.checkNotTrashRepository(space)
    const overwrite = req.method === HTTP_METHOD.PUT
    const patchMethod = req.method === HTTP_METHOD.PATCH
    const postMethod = req.method === HTTP_METHOD.POST
    const realParentPath = dirName(space.realPath)
    const uploadsToSpaceRoot = isNativeSpaceFilesRoot(space, space.realPath)
    const checkedRootNames = new Set<string>()
    const temporaryRoot = await ensureTemporaryRootFromSpace(user, space)
    const uploadLimiter = createUploadStreamLimiter(space, configuration.applications.files.transfers.maxUploadSize)

    // A POST may continue a directory upload whose root was created by an earlier batch.
    // Creation-only semantics are enforced on every resolved multipart destination below.
    if (!overwrite) {
      if (!(await isPathExists(realParentPath))) {
        throw new FileError(HttpStatus.BAD_REQUEST, 'Parent must exists')
      }
      if (!(await isPathIsDir(realParentPath))) {
        throw new FileError(HttpStatus.BAD_REQUEST, 'Parent must be a directory')
      }
    }

    let receivedFilePart = false
    try {
      for await (const part of req.files({ throwFileSizeLimit: false })) {
        receivedFilePart = true
        // If the request uses the PATCH method, the file name corresponds to the space
        const partFileName = patchMethod ? fileName(space.realPath) : part.filename
        // `part.filename` may contain a path like foo/bar.txt
        const dstFile = path.resolve(realParentPath, partFileName)
        // A multipart part must target the resource selected by the URL or one of its descendants for a directory upload.
        if (!isPathInside(space.realPath, dstFile, true)) {
          throw new FileError(HttpStatus.FORBIDDEN, 'Location is not allowed')
        }
        // Apply the same reserved-location protection as realPathFromSpace.
        if (isInternalStoragePath(space.realBasePath, dstFile)) {
          throw new FileError(HttpStatus.FORBIDDEN, 'Internal temporary locations are not accessible')
        }
        // A multipart upload can name a top-level entry that was not resolved from the URL.
        if (uploadsToSpaceRoot) {
          const [rootName] = path.relative(space.realPath, dstFile).split(path.sep)
          if (rootName && !checkedRootNames.has(rootName)) {
            if (await this.spacesManager.hasRootAlias(space.id, rootName)) {
              throw new FileError(HttpStatus.CONFLICT, 'A space root already has this name')
            }
            // Reuse the check for other files under the same top-level directory in this request.
            checkedRootNames.add(rootName)
          }
        }
        const dbFile = { ...space.dbFile, path: path.join(dirName(space.dbFile.path), partFileName) }
        let created = false
        let fileLock: FileLock | undefined
        if (!patchMethod) {
          const exclusiveLock = await this.filesLockManager.create(user, dbFile, SERVER_NAME, DEPTH.RESOURCE)
          if (!exclusiveLock[0]) throw new LockConflict(exclusiveLock[1], 'Conflicting lock')
          created = exclusiveLock[0]
          fileLock = exclusiveLock[1]
        }

        try {
          // Filesystem state read before the exclusive lock may already be stale.
          if (!overwrite) {
            if (!(await isPathExists(realParentPath))) {
              throw new FileError(HttpStatus.BAD_REQUEST, 'Parent must exists')
            }
            if (!(await isPathIsDir(realParentPath))) {
              throw new FileError(HttpStatus.BAD_REQUEST, 'Parent must be a directory')
            }
          }

          const dstExists = await isPathExists(dstFile)
          const dstIsDir = dstExists ? await isPathIsDir(dstFile) : false
          if (postMethod && dstExists) {
            throw new FileError(HttpStatus.METHOD_NOT_ALLOWED, 'Resource already exists')
          }
          if (patchMethod && !dstExists) {
            throw new FileError(HttpStatus.NOT_FOUND, 'Location not found')
          }
          // Every multipart method writes outside the destination first, so readers never observe an incomplete file.
          const tmpFile = uploadTmpFilePath(temporaryRoot, user.id, partFileName)

          const dstDir = dirName(dstFile)
          // For overwrite conflicts, defer destructive deletes until the upload stream is fully validated.
          let dstSpaceToDeleteBeforeMove: SpaceEnv | null | undefined
          let dstParentSpaceToDeleteBeforeMove: SpaceEnv | null | undefined

          if (overwrite) {
            // Prevent errors when an uploaded file would replace a directory with the same name
            // Only applies in `overwrite` cases
            if (dstExists && dstIsDir) {
              // If a directory already exists at the destination path, delete it to allow overwriting with the uploaded file
              const dstUrl = path.join(path.dirname(space.url), partFileName)
              dstSpaceToDeleteBeforeMove = await this.spacesManager.spaceEnv(user, dstUrl.split('/'))
            } else if ((await isPathExists(dstDir)) && !(await isPathIsDir(dstDir))) {
              // If the destination's parent exists but is a file, remove it so we can create the directory
              const dstUrl = path.join(path.dirname(space.url), path.dirname(partFileName))
              dstParentSpaceToDeleteBeforeMove = await this.spacesManager.spaceEnv(user, dstUrl.split('/'))
            }
          }
          await makeDir(dirName(tmpFile), true)

          // PATCH keeps its persistent, owner-refreshable editor lock.
          if (patchMethod) {
            const persistentLock = await this.filesLockManager.createOrRefresh(user, dbFile, SERVER_NAME, DEPTH.RESOURCE, CACHE_LOCK_FILE_TTL)
            created = persistentLock[0]
            fileLock = persistentLock[1]
          }

          let versionWrite: FileVersionWrite | undefined
          try {
            const fileLimiter = uploadLimiter.createFileLimiter()
            await writeUploadFromStream(tmpFile, part.file, { limiter: fileLimiter })
            // With throwFileSizeLimit disabled, multipart marks the file stream as truncated instead of rejecting.
            if (part.file.truncated) {
              throw maxFileSizeExceededError()
            }
            // If the following move fails after these deletes, the previous resources remain recoverable from the trash.
            if (dstSpaceToDeleteBeforeMove) {
              await this.delete(user, dstSpaceToDeleteBeforeMove)
            }
            if (dstParentSpaceToDeleteBeforeMove) {
              await this.delete(user, dstParentSpaceToDeleteBeforeMove)
            }
            if (!(await isPathExists(dstDir))) {
              await this.filesVersions.createDirectoryWithHistory(user, space, dstDir)
            }
            // POST keeps creation-only semantics while PUT/PATCH replace the destination.
            versionWrite = await this.filesVersions.prepareWrite(user, space, dstFile, tmpFile)
            await publishStagedUpload(tmpFile, dstFile, !postMethod)
          } catch (e) {
            if (versionWrite) await this.filesVersions.recordFailedWrite(versionWrite)
            // Clean up the temporary upload after handling any published revision.
            await removeFiles(tmpFile).catch((error) =>
              this.logger.warn({ tag: this.saveMultipart.name, ...toErrorLog(error, `Failed to remove temporary upload ${tmpFile}`) })
            )
            if (postMethod && this.isDestinationExistsError(e, dstFile)) {
              throw new FileError(HttpStatus.METHOD_NOT_ALLOWED, 'Resource already exists')
            }
            if (isMultipartFileTooLargeError(e)) {
              throw maxFileSizeExceededError()
            }
            throw e
          }

          const versionTarget = await this.filesVersions.recordWrite(versionWrite, user)
          FileEvent.emit('event', {
            user,
            space,
            action: patchMethod || (dstExists && !dstIsDir) ? ACTION.UPDATE : ACTION.ADD,
            rPath: dstFile,
            ...(versionTarget && { versionTarget }),
            ...(patchMethod && { source: 'editor' as const })
          })
        } finally {
          if (!patchMethod && created && fileLock) {
            try {
              await this.filesLockManager.removeLock(dbFile, fileLock)
            } catch (error) {
              this.logger.warn({
                tag: this.saveMultipart.name,
                ...toErrorLog(error, `Failed to remove lock ${fileLock.key}`)
              })
            }
          }
        }
        if (patchMethod) {
          // Only one resource can be updated with the PATCH method.
          break
        }
      }
    } catch (e) {
      if (isMultipartFileTooLargeError(e)) {
        throw maxFileSizeExceededError()
      }
      if (isMultipartCountLimitError(e)) {
        throw maxMultipartPartsExceededError()
      }
      throw e
    }

    // Without a file part nothing was written, so the request must not report success.
    if (!receivedFilePart) {
      throw new FileError(HttpStatus.BAD_REQUEST, FILE_ERROR.NO_FILE_PROVIDED)
    }
  }

  async touch(user: UserModel, space: SpaceEnv, mtime: number, checkLocks = true): Promise<void> {
    this.checkNotTrashRepository(space)
    if (!(await isPathExists(space.realPath))) {
      throw new FileError(HttpStatus.NOT_FOUND, 'Location not found')
    }
    if (checkLocks) {
      await this.filesLockManager.checkConflicts(space.dbFile, DEPTH.RESOURCE, { userId: user.id })
    }
    // Apply this metadata change independently of content writes and version capture.
    await touchFile(space.realPath, mtime)
  }

  async mkFile(user: UserModel, space: SpaceEnv, overwrite = false, checkLocks = true, checkDocument = false, mtime?: number): Promise<void> {
    this.checkNotTrashRepository(space)
    checkFileName(space.realPath)
    const fileExists = await isPathExists(space.realPath)
    if (fileExists && !overwrite) {
      throw new FileError(HttpStatus.BAD_REQUEST, 'Resource already exists')
    }
    if (fileExists && (await isPathIsDir(space.realPath))) {
      throw new FileError(HttpStatus.BAD_REQUEST, 'The destination is not a file')
    }
    if (!haveSpaceEnvPermissions(space, fileExists ? SPACE_OPERATION.MODIFY : SPACE_OPERATION.ADD)) {
      throw new FileError(
        HttpStatus.FORBIDDEN,
        fileExists ? 'You are not allowed to overwrite the destination' : 'You are not allowed to create the destination'
      )
    }
    if (checkLocks) {
      await this.filesLockManager.checkConflicts(space.dbFile, DEPTH.RESOURCE, { userId: user.id })
    }
    // use sample documents when possible
    const fileExtension = path.extname(space.realPath).slice(1)
    const srcSample =
      checkDocument && SAMPLE_DOCUMENT_EXTENSIONS.has(fileExtension)
        ? path.join(RUNTIME_ROOT, 'applications/files/core/services', `${SAMPLE_PATH_WITHOUT_EXT}.${fileExtension}`)
        : undefined
    let mtimeFailure: { error: unknown } | undefined
    const write = async (): Promise<void> => {
      if (fileExists) {
        if (srcSample) await copyFileContentToExisting(srcSample, space.realPath)
        else await truncateExistingFile(space.realPath)
      } else if (srcSample) {
        await fs.copyFile(srcSample, space.realPath, fs.constants.COPYFILE_EXCL)
      } else {
        await createEmptyFile(space.realPath)
      }
      if (mtime !== undefined) {
        await touchFile(space.realPath, mtime).catch((error: unknown) => {
          mtimeFailure = { error }
        })
      }
    }
    let versionTarget: FileVersionLocation | undefined
    try {
      if (fileExists) versionTarget = await this.filesVersions.writeInPlace(user, space, write)
      else await this.filesVersions.createWithHistory(user, space, write)
    } catch (error) {
      if (error instanceof DestinationChangedError || (!fileExists && this.isDestinationExistsError(error, space.realPath))) {
        throw new FileError(HttpStatus.CONFLICT, 'The destination changed during the operation')
      }
      throw error
    }
    if (fileExists || srcSample) {
      FileEvent.emit('event', {
        user,
        space,
        action: fileExists ? ACTION.UPDATE : ACTION.ADD,
        rPath: space.realPath,
        ...(versionTarget && { versionTarget })
      })
    }
    // Report the timestamp error after tracking the completed content write.
    if (mtimeFailure) throw mtimeFailure.error
  }

  async mkDir(user: UserModel, space: SpaceEnv, recursive = false, dav?: { depth: LOCK_DEPTH; lockTokens: string[] }): Promise<void> {
    this.checkNotTrashRepository(space)
    checkFileName(space.realPath)
    if (!recursive) {
      if (await isPathExists(space.realPath)) {
        throw new FileError(HttpStatus.METHOD_NOT_ALLOWED, 'Resource already exists')
      } else if (!(await isPathExists(dirName(space.realPath)))) {
        throw new FileError(HttpStatus.CONFLICT, 'Parent must exists')
      }
    }
    await this.filesLockManager.checkConflicts(space.dbFile, dav?.depth || DEPTH.RESOURCE, { userId: user.id, lockTokens: dav?.lockTokens })
    if (recursive) {
      await this.filesVersions.createDirectoryWithHistory(user, space)
    } else {
      await this.filesVersions.createWithHistory(user, space, async () => {
        await makeDir(space.realPath, false)
      })
    }
  }

  async copyMove(
    user: UserModel,
    srcSpace: SpaceEnv,
    dstSpace: SpaceEnv,
    isMove: boolean,
    overwrite = false,
    mkdirDstParentPath = false,
    dav?: { depth: LOCK_DEPTH; lockTokens: string[] },
    signal?: AbortSignal,
    copyMtime?: number
  ): Promise<void> {
    const isTaskContext = Boolean(srcSpace.task?.cacheKey)
    const useTaskTransfer = isTaskContext && (!isMove || Boolean(signal))
    // checks
    if (this.isTrashRepositoryRoot(srcSpace)) {
      throw new FileError(HttpStatus.METHOD_NOT_ALLOWED, 'The trash root cannot be copied or moved')
    }
    this.checkNotTrashRepository(dstSpace)
    if (!canAccessToSpace(user, dstSpace)) {
      this.logger.warn({ tag: this.copyMove.name, msg: `is not allowed to access to this space repository : ${dstSpace.repository}` })
      throw new FileError(HttpStatus.FORBIDDEN, 'You are not allowed to access to this repository')
    }
    if (!dstSpace.enabled) {
      throw new FileError(HttpStatus.FORBIDDEN, 'Space is disabled')
    }
    if (dstSpace.inSharesList) {
      throw new FileError(HttpStatus.NOT_FOUND, 'Destination space not found')
    }
    if (!(await isPathExists(srcSpace.realPath))) {
      throw new FileError(HttpStatus.NOT_FOUND, 'Location not found')
    }
    if (srcSpace.realPath === dstSpace.realPath) {
      throw new FileError(HttpStatus.FORBIDDEN, 'Cannot copy/move source onto itself')
    }
    const isSameResourceMove =
      isMove &&
      filePathIdentity(srcSpace.realPath) === filePathIdentity(dstSpace.realPath) &&
      this.filesLockManager.isSameLockResource(srcSpace.dbFile, dstSpace.dbFile)
    if (`${dstSpace.realPath}/`.startsWith(`${srcSpace.realPath}/`)) {
      throw new FileError(HttpStatus.FORBIDDEN, 'Cannot copy/move source below itself')
    }
    if (dirName(srcSpace.url) === dirName(dstSpace.url) && dirName(srcSpace.realPath) !== dirName(dstSpace.realPath)) {
      /* Handle renaming a space file with the same name as a space root:
        srcSpace.url = '/space/sync-in/code2.ts' (a space file)
        srcSpace.realPath = '/home/sync-in/spaces/sync-in/code2.ts
        dstSpace.url = '/space/sync-in/code.ts' (a space root)
        dstSpace.realPath = '/home/sync-in/users/jo/files/code2.ts !!
       */
      throw new FileError(HttpStatus.BAD_REQUEST, 'An anchored file already has this name')
    }
    const [destinationExists, isDir] = await Promise.all([isPathExists(dstSpace.realPath), isPathIsDir(srcSpace.realPath)])
    let destinationMode: CopyMoveDestinationMode = 'add'
    if (overwrite && destinationExists && !isSameResourceMove) {
      destinationMode = !isMove && !isDir && !(await isPathIsDir(dstSpace.realPath)) ? 'update' : 'replace'
    }
    const hasDestinationPermission =
      destinationMode === 'update'
        ? haveSpaceEnvPermissions(dstSpace, SPACE_OPERATION.MODIFY)
        : haveSpaceEnvPermissions(dstSpace, SPACE_OPERATION.ADD) &&
          (destinationMode !== 'replace' || haveSpaceEnvPermissions(dstSpace, SPACE_OPERATION.DELETE))
    if (!hasDestinationPermission) {
      this.logger.warn({
        tag: this.copyMove.name,
        msg: `is not allowed to copy/move on this space : *${dstSpace.alias}* (${dstSpace.id}) : ${dstSpace.url}`
      })
      throw new FileError(HttpStatus.FORBIDDEN, 'You are not allowed to copy/move on the destination')
    }
    if (!overwrite && destinationExists && !isSameResourceMove) {
      /* Handle case-sensitive (in renaming context):
        srcSpace.url = '/space/sync-in/code.ts'
        dstSpace.url = '/space/sync-in/code.TS'
       The destination exists because it's the same file, bypass this
     */
      throw new FileError(dav ? HttpStatus.PRECONDITION_FAILED : HttpStatus.BAD_REQUEST, 'The destination already exists')
    }
    const destinationParentPath = dirName(dstSpace.realPath)
    const destinationParentExists = await isPathExists(destinationParentPath)
    if (!destinationParentExists && !mkdirDstParentPath) {
      throw new FileError(HttpStatus.CONFLICT, 'Parent must exists')
    }
    if (dstSpace.quotaIsExceeded) {
      this.logger.warn({ tag: this.copyMove.name, msg: `quota is exceeded for *${dstSpace.alias}* (${dstSpace.id})` })
      throw new FileError(HttpStatus.INSUFFICIENT_STORAGE, FILE_ERROR.STORAGE_QUOTA_EXCEEDED)
    }
    const effectiveOverwrite = overwrite && destinationExists

    // Skip validation when moving to the same space; for copy operations, run all checks.
    if (dstSpace.storageQuota && (!isMove || srcSpace.id !== dstSpace.id)) {
      const size = isDir ? (await dirSize(srcSpace.realPath))[0] : await fileSize(srcSpace.realPath)
      if (dstSpace.willExceedQuota(size)) {
        this.logger.warn({ tag: this.copyMove.name, msg: `${FILE_ERROR.STORAGE_QUOTA_EXCEEDED} for *${dstSpace.alias}* (${dstSpace.id})` })
        throw new FileError(HttpStatus.INSUFFICIENT_STORAGE, FILE_ERROR.STORAGE_QUOTA_EXCEEDED)
      }
    }

    // check lock conflicts on source and destination
    const recursive = dav ? dav.depth === DEPTH.INFINITY : isDir
    const depth = dav?.depth ?? (recursive ? DEPTH.INFINITY : DEPTH.RESOURCE)
    if (isMove) {
      // check source
      await this.filesLockManager.checkConflicts(srcSpace.dbFile, depth, { userId: user.id, lockTokens: dav?.lockTokens })
    }
    // check destination
    await this.filesLockManager.checkConflicts(dstSpace.dbFile, depth, { userId: user.id, lockTokens: dav?.lockTokens })

    const sourceLockCleanup =
      isMove && !isSameResourceMove
        ? await this.filesLockManager.prepareCleanup(user, srcSpace.dbFile, {
            includeExact: true,
            includeDescendants: isDir
          })
        : undefined

    if (!destinationParentExists) {
      try {
        await this.filesVersions.createDirectoryWithHistory(user, dstSpace, destinationParentPath)
      } catch (e) {
        this.logger.error({
          tag: this.copyMove.name,
          msg: `Cannot create parent directory for destination ${dstSpace.realPath} : ${toErrorMessage(e)}`
        })
        throw new FileError(HttpStatus.INTERNAL_SERVER_ERROR, 'Cannot create parent directory for destination')
      }
    }

    const deleteDestination = (): Promise<void> => {
      if (isSameResourceMove) return Promise.resolve()
      const options: DeleteFileOptions = { preserveExactLocks: true }
      if (srcSpace.inTrashRepository) options.protectedTrashPath = srcSpace.realPath
      return this.delete(user, dstSpace, dav ? { lockTokens: dav.lockTokens } : undefined, undefined, options)
    }

    // Task transfers defer overwrite handling until their staged content is ready to commit.
    if (!useTaskTransfer && destinationMode === 'replace') {
      await deleteDestination()
    }

    // do
    if (isMove) {
      const sourceCleanupError = await this.filesVersions.moveWithHistory(
        user,
        { scope: srcSpace, path: srcSpace.realPath },
        { scope: dstSpace, path: dstSpace.realPath },
        async (observeCopy) => {
          if (useTaskTransfer && signal) {
            return this.filesTasksTransfer.move(user, srcSpace, dstSpace, effectiveOverwrite, isDir, signal, deleteDestination, observeCopy)
          }
          return moveFilesWithCleanup(srcSpace.realPath, dstSpace.realPath, effectiveOverwrite, observeCopy)
        }
      )
      // emit a file event when the source space is different from the destination space
      if (srcSpace.realBasePath !== dstSpace.realBasePath) {
        FileEvent.emit('event', { user, space: srcSpace, action: ACTION.DELETE_PERMANENTLY, rPath: srcSpace.realPath })
        FileEvent.emit('event', { user, space: dstSpace, action: ACTION.ADD, rPath: dstSpace.realPath })
      }
      if (!sourceCleanupError) {
        await sourceLockCleanup?.remove()
      }
      // A published cross-device destination is authoritative even if the obsolete source could not be removed.
      await this.filesQueries.moveFiles(srcSpace.dbFile, dstSpace.dbFile, isDir)
      if (sourceCleanupError) {
        this.logSourceCleanupError(sourceCleanupError)
        throw useTaskTransfer ? sourceCleanupError : sourceCleanupError.cause
      }
    } else {
      if (isTaskContext && !signal) throw new Error('An abort signal is required for a copy task')
      let versionTarget: FileVersionLocation | undefined
      let mtimeFailure: { error: unknown } | undefined
      const overwriteFile = async (write: () => Promise<void>, incomingPath: string): Promise<void> => {
        versionTarget = await this.filesVersions.writeInPlace(
          user,
          dstSpace,
          async () => {
            await write()
            if (copyMtime !== undefined) {
              await touchFile(dstSpace.realPath, copyMtime).catch((error: unknown) => {
                mtimeFailure = { error }
              })
            }
          },
          { path: incomingPath }
        )
      }
      const copy = async (): Promise<void> => {
        if (isTaskContext && signal) {
          await this.filesTasksTransfer.copy(user, srcSpace, dstSpace, {
            deleteDestination,
            destinationMode,
            isDirectory: isDir,
            overwrite: effectiveOverwrite,
            recursive,
            signal,
            ...(destinationMode === 'update' && { overwriteFile })
          })
        } else if (destinationMode === 'update') {
          await overwriteFile(() => copyFileContentToExisting(srcSpace.realPath, dstSpace.realPath), srcSpace.realPath)
        } else {
          await copyFiles(srcSpace.realPath, dstSpace.realPath, effectiveOverwrite, recursive)
        }
      }
      try {
        if (destinationMode === 'add') await this.filesVersions.createWithHistory(user, dstSpace, copy)
        else await copy()
      } catch (error) {
        if (destinationMode === 'add' && this.isDestinationExistsError(error, dstSpace.realPath)) {
          throw new FileError(dav ? HttpStatus.PRECONDITION_FAILED : HttpStatus.BAD_REQUEST, 'The destination already exists')
        }
        if (error instanceof DestinationChangedError) {
          throw new FileError(HttpStatus.CONFLICT, error.message)
        }
        throw error
      }
      // emit file event
      FileEvent.emit('event', {
        user,
        space: dstSpace,
        action: destinationMode === 'update' ? ACTION.UPDATE : ACTION.ADD,
        rPath: dstSpace.realPath,
        ...(versionTarget && { versionTarget })
      })
      // The copy is complete. Record it before reporting a timestamp error to Sync.
      if (mtimeFailure) throw mtimeFailure.error
      if (destinationMode !== 'update' && copyMtime !== undefined) await touchFile(dstSpace.realPath, copyMtime)
    }
  }

  async delete(user: UserModel, space: SpaceEnv, dav?: { lockTokens: string[] }, signal?: AbortSignal, options?: DeleteFileOptions): Promise<void> {
    if (this.isTrashRepositoryRoot(space)) {
      await this.filesLockManager.checkConflicts(space.dbFile, DEPTH.RESOURCE, {
        userId: user.id,
        lockTokens: dav?.lockTokens
      })
      return this.emptyTrash(user, space, dav)
    }
    const isTaskContext = Boolean(space.task?.cacheKey)
    if (!(await isPathExists(space.realPath))) {
      throw new FileError(HttpStatus.NOT_FOUND, 'Location not found')
    }
    // check lock conflicts
    const isDir = await isPathIsDir(space.realPath)
    await this.filesLockManager.checkConflicts(space.dbFile, DEPTH.RESOURCE, {
      userId: user.id,
      lockTokens: dav?.lockTokens
    })
    const lockCleanup = await this.filesLockManager.prepareCleanup(user, space.dbFile, {
      includeExact: !options?.preserveExactLocks,
      includeDescendants: isDir
    })
    // file system deletion
    let forceDeleteInDB = false
    let sourceCleanupError: SourceCleanupError | undefined
    let trashDbFile: FileDBProps | undefined
    if (space.inTrashRepository) {
      await this.filesVersions.removeWithHistory({ user, space }, () => removeFiles(space.realPath))
      FileEvent.emit('event', { user, space, action: ACTION.DELETE_PERMANENTLY, rPath: space.realPath })
    } else {
      const trashTarget = trashTargetFromSpace(user, space)
      if (!trashTarget) {
        this.logger.error({
          tag: this.delete.name,
          msg: `Unable to resolve trash target for space - *${space.alias}* (${space.id}) : refusing to delete : ${space.realPath}`
        })
        throw new FileError(HttpStatus.INTERNAL_SERVER_ERROR, 'Unable to resolve trash target')
      }
      if (trashTarget.mode === 'trash') {
        const trashRelativePath = trashRelativePathFromSpace(space)
        let destinationDbFile: FileDBProps = { ...trashTarget.dbScope, path: trashRelativePath }
        const trashDir = path.join(trashTarget.path, dirName(trashRelativePath))
        let trashFile = path.join(trashDir, fileName(space.realPath))
        if (!(await isPathExists(trashDir))) {
          await makeDir(trashDir, true)
        }
        // During an overwrite from trash, this path can be the active copy/move source.
        // Keep that source stable and archive the overwritten destination under a dated name instead.
        if (options?.protectedTrashPath && (await this.isSameTrashEntry(options.protectedTrashPath, trashFile))) {
          const datedDestination = await uniqueDatedFilePath(trashFile, isDir)
          trashFile = datedDestination.path
          destinationDbFile = { ...destinationDbFile, path: path.join(dirName(destinationDbFile.path), fileName(trashFile)) }
        }
        trashDbFile = destinationDbFile
        sourceCleanupError = await this.filesVersions.moveWithHistory(
          user,
          { scope: space, path: space.realPath },
          { scope: destinationDbFile, path: trashFile },
          async (observeCopy) => {
            if (isTaskContext) {
              return this.filesTasksTransfer.delete(
                user.id,
                space,
                trashFile,
                trashTarget.temporaryRoot,
                isDir,
                signal,
                () => this.moveExistingTrashFile(user, trashFile, destinationDbFile),
                observeCopy
              )
            }
            await this.moveExistingTrashFile(user, trashFile, destinationDbFile)
            return moveFilesWithCleanup(space.realPath, trashFile, true, observeCopy)
          }
        )
        // emit an event for the file or directory moved to the trash
        // space keeps its original path and rPath is its new trash path
        FileEvent.emit('event', { user, space, action: ACTION.DELETE, rPath: trashFile })
      } else if (trashTarget.mode === 'permanent') {
        forceDeleteInDB = true
        await this.filesVersions.removeWithHistory({ user, space }, () => removeFiles(space.realPath))
        // emit file event
        FileEvent.emit('event', { user, space, action: ACTION.DELETE_PERMANENTLY, rPath: space.realPath })
      } else {
        throw new FileError(HttpStatus.INTERNAL_SERVER_ERROR, 'Unsupported trash target mode')
      }
    }
    // Only remove the lock incarnations captured before the filesystem mutation.
    await lockCleanup.remove()
    // Keep the database aligned with the completed filesystem operation before reporting a residual source.
    if (trashDbFile) {
      await this.filesQueries.moveFiles(space.dbFile, trashDbFile, isDir)
    } else {
      await this.filesQueries.deleteFiles(space.dbFile, isDir, forceDeleteInDB)
    }
    if (sourceCleanupError) {
      this.logSourceCleanupError(sourceCleanupError)
      throw isTaskContext ? sourceCleanupError : sourceCleanupError.cause
    }
  }

  async downloadFromUrl(user: UserModel, space: SpaceEnv, downloadDto: DownloadFileDto, signal?: AbortSignal): Promise<void> {
    const isTaskContext = Boolean(space.task?.cacheKey)
    this.checkNotTrashRepository(space)
    this.logger.log({ tag: this.downloadFromUrl.name, msg: `${downloadDto.url}` })
    const dstPath = await this.uniqueFileDestination(space, space.realPath)
    const temporaryRoot = await ensureTemporaryRootFromSpace(user, space)
    const tmpPath = temporaryFilePath(temporaryRoot, user.id, dstPath, FILE_OPERATION.DOWNLOAD, space.task?.id)
    const dbFile = space.dbFile
    dbFile.path = path.join(dirName(dbFile.path), fileName(dstPath))

    // create lock
    const [ok, fileLock] = await this.filesLockManager.create(user, dbFile, SERVER_NAME, DEPTH.RESOURCE)
    if (!ok) {
      throw new LockConflict(fileLock, 'Conflicting lock')
    }

    try {
      await makeDir(temporaryRoot, true)
      await new DownloadFile(this.http).download(downloadDto, tmpPath, {
        space,
        publishedPath: dstPath,
        maxSize: configuration.applications.files.transfers.maxUploadSize,
        signal,
        onProgress: isTaskContext ? this.filesTasksTransfer.createByteProgressHandler(space) : undefined
      })
      await this.filesVersions.createWithHistory(user, space, () => moveFiles(tmpPath, dstPath), { destinationPath: dstPath, signal })
    } catch (e) {
      await removeFiles(tmpPath).catch((err: Error) =>
        this.logger.error({ tag: this.downloadFromUrl.name, msg: `unable to remove ${tmpPath} : ${toErrorMessage(err)}` })
      )
      throw e
    } finally {
      // release lock
      await this.filesLockManager.removeLock(dbFile, fileLock)
    }
    FileEvent.emit('event', { user, space, action: ACTION.ADD, rPath: dstPath })
  }

  async compress(user: UserModel, space: SpaceEnv, dto: CompressFileDto, signal?: AbortSignal): Promise<void> {
    const isTaskContext = Boolean(space.task?.cacheKey)
    // This method is currently used only by files-methods.service, which handles input sanitization.
    // If it is used in other services in the future, make sure to refactor accordingly to sanitize inputs properly.
    if (!dto.compressInDirectory && !isTaskContext) {
      throw new FileError(HttpStatus.BAD_REQUEST, 'Archive export requires an explicit task')
    }
    if (dto.compressInDirectory) {
      this.checkNotTrashRepository(space)
    }
    const srcPath = dirName(space.realPath)
    const outputExtension = dto.extension === TAR_EXTENSION && dto.compression ? TAR_GZ_EXTENSION : dto.extension
    const archiveExt = dto.name!.endsWith(`.${outputExtension}`) ? '' : `.${outputExtension}`
    const archiveName = `${dto.name!}${archiveExt}`
    const dstPath = dto.compressInDirectory
      ? await this.uniqueFileDestination(space, path.join(srcPath, archiveName))
      : path.join(user.tmpPath, archiveName)
    const temporaryRoot = dto.compressInDirectory ? await ensureTemporaryRootFromSpace(user, space) : user.tmpPath
    const tmpPath = temporaryFilePath(temporaryRoot, user.id, archiveName, FILE_OPERATION.COMPRESS, space.task?.id)
    // create lock
    let fileLock: FileLock | undefined
    if (dto.compressInDirectory) {
      const dbFile = space.dbFile
      dbFile.path = path.join(dirName(dbFile.path), fileName(dstPath))
      const [ok, lock] = await this.filesLockManager.create(user, dbFile, SERVER_NAME, DEPTH.RESOURCE)
      if (!ok) {
        throw new LockConflict(lock, 'Conflicting lock')
      }
      fileLock = lock
    }
    if (isTaskContext) {
      space.task!.props.compressInDirectory = dto.compressInDirectory
      space.task!.props.size = 0
      FileTaskEvent.emit('startWatch', space, dstPath)
    }
    // do
    try {
      await makeDir(temporaryRoot, true)
      const maxArchiveSize = space.storageQuota ? Math.max(0, space.storageQuota - space.storageUsage) : undefined
      const entries = dto.files.map((entry) => ({ ...entry, path: entry.path! }))
      const onProgress = isTaskContext ? this.filesTasksTransfer.createByteProgressHandler(space) : undefined
      if (dto.extension === ZIP_EXTENSION) {
        await createZip(tmpPath, entries, dto.compression, signal, onProgress, maxArchiveSize)
      } else {
        await createTar(tmpPath, entries, dto.compression, signal, onProgress, maxArchiveSize)
      }
      if (dto.compressInDirectory) {
        await this.filesVersions.createWithHistory(user, space, () => moveFiles(tmpPath, dstPath), { destinationPath: dstPath, signal })
      }
    } catch (e) {
      await removeFiles(tmpPath).catch((err: Error) =>
        this.logger.error({ tag: this.compress.name, msg: `unable to remove ${tmpPath} : ${toErrorMessage(err)}` })
      )
      throw e
    } finally {
      if (fileLock) {
        await this.filesLockManager.removeLock(space.dbFile, fileLock)
      }
    }
    if (dto.compressInDirectory) {
      FileEvent.emit('event', { user, space, action: ACTION.ADD, rPath: dstPath })
    }
  }

  async decompress(user: UserModel, space: SpaceEnv, signal?: AbortSignal): Promise<void> {
    const isTaskContext = Boolean(space.task?.cacheKey)
    // checks
    this.checkNotTrashRepository(space)
    if (!(await isPathExists(space.realPath))) {
      throw new FileError(HttpStatus.NOT_FOUND, 'Location not found')
    }
    const extension = path.extname(space.realPath)
    if (!COMPRESSION_EXTENSION.has(extension)) {
      throw new FileError(HttpStatus.BAD_REQUEST, `${extension} is not supported`)
    }
    // make temporary extraction folder
    const dstPath = await this.uniqueFileDestination(space, path.join(dirName(space.realPath), path.basename(space.realPath, extension)), true)
    const tmpPath = await makeTemporaryDirectory(
      await ensureTemporaryRootFromSpace(user, space),
      user.id,
      dstPath,
      FILE_OPERATION.DECOMPRESS,
      space.task?.id
    )
    let fileLock: FileLock | undefined
    try {
      // create lock
      const dbFile = space.dbFile
      dbFile.path = path.join(dirName(dbFile.path), fileName(dstPath))
      const [ok, lock] = await this.filesLockManager.create(user, dbFile, SERVER_NAME, DEPTH.RESOURCE)
      if (!ok) {
        throw new LockConflict(lock, 'Conflicting lock')
      }
      fileLock = lock
      // tasking
      const onEntry = isTaskContext ? this.filesTasksTransfer.createExtractionProgressHandler(space) : undefined
      if (isTaskContext) FileTaskEvent.emit('startWatch', space, dstPath)
      // do
      const maxExtractedSize = space.storageQuota ? Math.max(0, space.storageQuota - space.storageUsage) : undefined
      if (extension === '.zip') {
        await extractZip(space.realPath, tmpPath, maxExtractedSize, signal, onEntry)
      } else {
        await extractTar(space.realPath, tmpPath, maxExtractedSize, signal, onEntry)
      }
      signal?.throwIfAborted()
      if (await isPathExists(dstPath)) {
        throw new FileError(HttpStatus.CONFLICT, 'The destination already exists')
      }
      await this.filesVersions.createWithHistory(user, space, () => moveFiles(tmpPath, dstPath), { destinationPath: dstPath, signal })
    } catch (e) {
      await removeFiles(tmpPath).catch((err: Error) =>
        this.logger.error({ tag: this.decompress.name, msg: `unable to remove ${tmpPath} : ${toErrorMessage(err)}` })
      )
      throw e
    } finally {
      if (fileLock) await this.filesLockManager.removeLock(space.dbFile, fileLock)
    }
    // emit file event
    FileEvent.emit('event', { user, space, action: ACTION.ADD, rPath: dstPath })
  }

  // Generated top-level names must be available both on disk and among the space's root aliases.
  private uniqueFileDestination(space: SpaceEnv, destination: string, isDirectory = false): Promise<string> {
    return uniqueFilePathFromDir(
      destination,
      { isDirectory, incrementExistingSuffix: true },
      isNativeSpaceFilesRoot(space, dirName(destination)) ? (name) => this.spacesManager.hasRootAlias(space.id, name) : undefined
    )
  }

  async generateThumbnail(space: SpaceEnv, size: number): Promise<FileThumbnail> {
    if (!(await isPathExists(space.realPath))) {
      throw new FileError(HttpStatus.NOT_FOUND, 'Location not found')
    }
    const mimeType = getMimeType(space.realPath, false)
    if (!mimeType.startsWith('image-')) {
      throw new FileError(HttpStatus.BAD_REQUEST, 'File is not an image')
    }
    try {
      return await generateThumbnail(space.realPath, size, mimeType)
    } catch (e) {
      if (e instanceof FileError) throw e
      this.logger.warn({ tag: this.generateThumbnail.name, msg: e })
      throw new FileError(HttpStatus.BAD_REQUEST, 'File is not an image')
    }
  }

  async lock(user: UserModel, space: SpaceEnv): Promise<FileLockProps> {
    const rExists = await isPathExists(space.realPath)
    if (!rExists) {
      this.logger.warn({ tag: this.lock.name, msg: 'Lock refresh must specify an existing resource' })
      throw new FileError(HttpStatus.BAD_REQUEST, 'Lock refresh must specify an existing resource')
    }
    const [_created, lock] = await this.filesLockManager.createOrRefresh(user, space.dbFile, SERVER_NAME, DEPTH.RESOURCE, CACHE_LOCK_FILE_TTL)
    return this.filesLockManager.convertLockToFileLockProps(lock)
  }

  async unlock(user: UserModel, space: SpaceEnv, forceAsFileOwner = false): Promise<void> {
    if (!(await isPathExists(space.realPath))) {
      this.logger.warn({ tag: this.unlock.name, msg: `Unable to unlock: ${space.url} - resource does not exist` })
      throw new FileError(HttpStatus.BAD_REQUEST, 'Unlock must specify an existing resource')
    }
    const fileLocks = await this.filesLockManager.getLocksByPath(space.dbFile)
    if (fileLocks.length === 0) {
      this.logger.warn({ tag: this.unlock.name, msg: `Unable to find lock: ${space.url} - resource does not exist` })
      return
    }
    for (const lock of fileLocks) {
      if ((forceAsFileOwner && space.dbFile?.ownerId === user.id) || lock.owner.id === user.id) {
        if (!(await this.filesLockManager.removeLock(space.dbFile, lock))) {
          throw new LockConflict(lock, 'Conflicting lock')
        }
      } else {
        throw new LockConflict(lock, 'Conflicting lock')
      }
    }
  }

  async unlockRequest(user: UserModel, space: SpaceEnv): Promise<void> {
    const fileLocks = await this.filesLockManager.getLocksByPath(space.dbFile)
    if (fileLocks.length === 0) {
      this.logger.warn({ tag: this.unlockRequest.name, msg: `Unable to find lock: ${space.url} - resource does not exist` })
      throw new FileError(HttpStatus.NOT_FOUND, 'Lock not found')
    }
    for (const lock of fileLocks) {
      if (lock.owner.id && lock.owner.id !== user.id) {
        const notification: NotificationContent = {
          app: NOTIFICATION_APP.UNLOCK_REQUEST,
          event: NOTIFICATION_APP_EVENT.UNLOCK_REQUEST,
          element: fileName(space.url),
          url: dirName(space.url)
        }
        this.notificationsManager
          .create([lock.owner.id], notification, {
            author: user
          })
          .catch((e: Error) => this.logger.error({ tag: this.unlockRequest.name, msg: toErrorMessage(e) }))
      }
    }
  }

  async getSize(space: SpaceEnv): Promise<number> {
    if (!(await isPathExists(space.realPath))) {
      throw new FileError(HttpStatus.NOT_FOUND, 'Location not found')
    }
    if (await isPathIsDir(space.realPath)) {
      return (await dirSize(space.realPath))[0]
    } else {
      return await fileSize(space.realPath)
    }
  }

  private async isSameTrashEntry(source: string, candidate: string): Promise<boolean> {
    // Resolve alternate spellings using the filesystem's own case rules.
    if (path.resolve(source) === path.resolve(candidate)) return true
    try {
      const [resolvedSource, resolvedCandidate] = await Promise.all([fs.realpath(source), fs.realpath(candidate)])
      return resolvedSource === resolvedCandidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  private async moveExistingTrashFile(user: UserModel, trashFile: string, trashFileDB: FileDBProps): Promise<void> {
    if (!(await isPathExists(trashFile))) return
    const dstTrash = await uniqueDatedFilePath(trashFile)
    const dstTrashFileDB: FileDBProps = { ...trashFileDB, path: path.join(dirName(trashFileDB.path), fileName(dstTrash.path)) }
    await this.filesVersions.moveWithHistory(user, { scope: trashFileDB, path: trashFile }, { scope: dstTrashFileDB, path: dstTrash.path }, () =>
      moveFiles(trashFile, dstTrash.path)
    )
    await this.filesQueries.moveFiles(trashFileDB, dstTrashFileDB, dstTrash.isDir)
  }

  private async emptyTrash(user: UserModel, space: SpaceEnv, dav?: { lockTokens: string[] }): Promise<void> {
    const continueOnError = Boolean(space.task?.cacheKey)

    let entries: Dirent[]
    try {
      entries = await fs.readdir(space.realPath, { withFileTypes: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return
      throw e
    }

    let failureCount = 0
    for (const entry of entries) {
      if (isInternalStorageEntry(entry.name) || (!entry.isDirectory() && !entry.isFile())) {
        continue
      }
      try {
        const childSpace = await this.spacesManager.spaceEnv(user, [...space.url.split('/'), entry.name])
        if (!childSpace) {
          throw new FileError(HttpStatus.INTERNAL_SERVER_ERROR, 'Unable to resolve trash item')
        }
        await this.delete(user, childSpace, dav)
      } catch (e) {
        if (e instanceof FileError && e.httpCode === HttpStatus.NOT_FOUND) continue
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue
        if (!continueOnError) throw e
        failureCount++
        this.logger.warn({ tag: this.emptyTrash.name, msg: `unable to delete trash entry: ${toErrorMessage(e)}` })
      }
    }

    if (failureCount) {
      throw new FileError(HttpStatus.INTERNAL_SERVER_ERROR, `Unable to delete ${failureCount} trash item(s)`)
    }
  }

  private isTrashRepositoryRoot(space: SpaceEnv): boolean {
    return space.inTrashRepository && Array.isArray(space.paths) && space.paths.length === 0
  }

  private isDestinationExistsError(error: unknown, destination: string): boolean {
    return (
      ['EEXIST', 'ERR_FS_CP_EEXIST'].includes((error as NodeJS.ErrnoException)?.code || '') ||
      (error instanceof Error && (error.message === 'dest already exists.' || error.message === `'${destination}' already exists`))
    )
  }

  private logSourceCleanupError(error: SourceCleanupError): void {
    this.logger.error({
      tag: this.logSourceCleanupError.name,
      msg: `${error.message}: ${error.srcPath} -> ${error.dstPath}: ${error.cause}`
    })
  }

  private checkNotTrashRepository(space: SpaceEnv): void {
    if (space.inTrashRepository) {
      throw new FileError(HttpStatus.FORBIDDEN, 'The trash is read-only')
    }
  }
}
