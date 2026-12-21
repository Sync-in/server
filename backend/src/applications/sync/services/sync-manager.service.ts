import {
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
  StreamableFile
} from '@nestjs/common'
import { FastifyReply } from 'fastify'
import { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { toErrorMessage } from '../../../common/errors.js'
import { regExpPathPattern } from '../../../common/functions.js'
import { currentTimeStamp } from '../../../common/shared.js'
import { toErrorLog } from '../../../infrastructure/errors.js'
import { isRetryableConnectionError } from '../../../infrastructure/utils.js'
import { FILE_ERROR } from '../../files/core/constants/errors.js'
import { FILE_OPERATION } from '../../files/core/constants/operations.js'
import type { FileStats } from '../../files/core/interfaces/file-stats.interface.js'
import { FileError } from '../../files/core/models/file-error.js'
import type { SaveStreamTmpFileValidationContext } from '../../files/core/interfaces/save-stream.interface.js'
import { LockConflict } from '../../files/locks/models/file-lock-error.js'
import { FilesManager } from '../../files/core/services/files-manager.service.js'
import {
  checksumFile,
  getFileStats,
  isInternalStorageEntry,
  isPathExists,
  isPathIsDir,
  makeDir,
  removeFiles,
  touchFile
} from '../../files/core/utils/files.js'
import { parseContentRange, uploadTmpFilePath } from '../../files/core/utils/upload-file.js'
import { SendFile } from '../../files/core/utils/send-file.js'
import { ParseDiffContext } from '../../spaces/interfaces/space-diff.interface.js'
import { FastifySpaceRequest } from '../../spaces/interfaces/space-request.interface.js'
import { SpaceEnv } from '../../spaces/models/space-env.model.js'
import { SpacesManager } from '../../spaces/services/spaces-manager.service.js'
import { ensureTemporaryRootFromSpace } from '../../spaces/utils/paths.js'
import { UserModel } from '../../users/models/user.model.js'
import { F_SPECIAL_STAT, F_STAT, SYNC_CHECKSUM_ALG, SYNC_DIFF_DONE } from '../constants/sync.js'
import type { SyncCopyMoveDto, SyncDiffDto, SyncMakeDto, SyncPropsDto } from '../dtos/sync-operations.dto.js'
import type { SyncUploadDto } from '../dtos/sync-upload.dto.js'
import { SyncFileSpecialStats, SyncFileStats } from '../interfaces/sync-diff.interface.js'
import { SYNC_PATH_TO_SPACE_SEGMENTS } from '../utils/routes.js'
import { SyncQueries } from './sync-queries.service.js'

@Injectable()
export class SyncManager {
  private readonly logger = new Logger(SyncManager.name)

  constructor(
    private readonly spacesManager: SpacesManager,
    private readonly filesManager: FilesManager,
    private readonly syncQueries: SyncQueries
  ) {}

  async download(req: FastifySpaceRequest, res: FastifyReply): Promise<StreamableFile> {
    const sendFile: SendFile = this.filesManager.sendFileFromSpace(req.space)
    try {
      await sendFile.checks()
      return await sendFile.stream(req, res)
    } catch (e) {
      this.handleError(req.space, req.method, e)
    }
  }

  async upload(req: FastifySpaceRequest, syncUploadDto: SyncUploadDto): Promise<{ ino: string }> {
    let tmpPath: string | undefined
    try {
      tmpPath = uploadTmpFilePath(await ensureTemporaryRootFromSpace(req.user, req.space), req.user.id, req.space.realPath)
      const contentRange = req.headers['content-range']
      if (contentRange !== undefined) {
        if (typeof contentRange !== 'string') {
          throw new FileError(HttpStatus.BAD_REQUEST, 'Content-range : header is malformed')
        }
        parseContentRange(contentRange)
        await makeDir(path.dirname(tmpPath), true)
        await fs.writeFile(tmpPath, '', { flag: 'wx' })
      }
      await this.filesManager.saveStream(req.user, req.space, req, {
        tmpPath,
        expectedUploadSize: syncUploadDto.size,
        ...(syncUploadDto.checksum && { checksumAlg: SYNC_CHECKSUM_ALG }),
        validateTmpFile: async ({ tmpPath, checksum }: SaveStreamTmpFileValidationContext) => {
          const tmpStats = await fs.stat(tmpPath)
          if (tmpStats.size !== syncUploadDto.size) {
            throw new FileError(HttpStatus.BAD_REQUEST, `sizes are not identical : ${tmpStats.size} != ${syncUploadDto.size}`)
          }
          if (syncUploadDto.checksum && checksum !== syncUploadDto.checksum) {
            throw new FileError(HttpStatus.BAD_REQUEST, 'checksums are not identical')
          }
          // Apply mtime before moving the file and publishing its event.
          await touchFile(tmpPath, syncUploadDto.mtime)
        }
      })
      return { ino: (await getFileStats(req.space.realPath)).ino }
    } catch (e) {
      if (tmpPath) {
        await removeFiles(tmpPath).catch((error: unknown) =>
          this.logger.warn({ tag: this.upload.name, msg: `unable to remove staged upload: ${toErrorMessage(error)}` })
        )
      }
      this.handleError(req.space, req.method, e)
    }
  }

  async delete(req: FastifySpaceRequest): Promise<void> {
    try {
      return await this.filesManager.delete(req.user, req.space)
    } catch (e) {
      this.handleError(req.space, FILE_OPERATION.DELETE, e)
    }
  }

  async props(req: FastifySpaceRequest, syncPropsDto: SyncPropsDto): Promise<void> {
    try {
      await this.filesManager.touch(req.user, req.space, syncPropsDto.mtime, false)
    } catch (e) {
      this.handleError(req.space, FILE_OPERATION.TOUCH, e)
    }
  }

  async make(req: FastifySpaceRequest, syncMakeDto: SyncMakeDto): Promise<{ ino: string }> {
    try {
      if (syncMakeDto.type === 'directory') {
        await this.filesManager.mkDir(req.user, req.space, true)
        await touchFile(req.space.realPath, syncMakeDto.mtime)
      } else {
        await this.filesManager.mkFile(req.user, req.space, true, true, false, syncMakeDto.mtime)
      }
      return { ino: (await getFileStats(req.space.realPath)).ino }
    } catch (e) {
      this.handleError(req.space, `${FILE_OPERATION.MAKE} ${syncMakeDto.type}`, e)
    }
  }

  async copyMove(req: FastifySpaceRequest, syncCopyMoveDto: SyncCopyMoveDto, isMove: true): Promise<void>
  async copyMove(req: FastifySpaceRequest, syncCopyMoveDto: SyncCopyMoveDto, isMove: false): Promise<{ ino: string; mtime: number }>
  async copyMove(req: FastifySpaceRequest, syncCopyMoveDto: SyncCopyMoveDto, isMove: boolean): Promise<void | { ino: string; mtime: number }> {
    let dstSpace: SpaceEnv
    try {
      dstSpace = await this.spacesManager.resolveAccessibleSpace(req.user, SYNC_PATH_TO_SPACE_SEGMENTS(syncCopyMoveDto.destination))
    } catch (e) {
      if (e instanceof HttpException && e.getStatus() === HttpStatus.NOT_FOUND && e.message === 'Space not found') {
        throw new HttpException('Destination space not found', HttpStatus.NOT_FOUND)
      }
      throw e
    }
    try {
      await this.filesManager.copyMove(
        req.user,
        req.space,
        dstSpace,
        isMove,
        true,
        true,
        undefined,
        undefined,
        isMove ? undefined : (syncCopyMoveDto.mtime ?? undefined)
      )
      if (!isMove) {
        // return inode & mtime
        const stats = await getFileStats(dstSpace.realPath)
        return { ino: stats.ino, mtime: currentTimeStamp(stats.mtime) }
      }
    } catch (e) {
      this.handleError(req.space, isMove ? FILE_OPERATION.MOVE : FILE_OPERATION.COPY, e, dstSpace.url)
    }
  }

  async diff(user: UserModel, pathId: number, syncDiff: SyncDiffDto, res: FastifyReply): Promise<void> {
    if (!user.clientId) {
      throw new HttpException('Client id is missing', HttpStatus.BAD_REQUEST)
    }
    const syncPathSettings = await this.syncQueries.getPathSettings(user.clientId, pathId)
    if (!syncPathSettings) {
      throw new HttpException('Path not found', HttpStatus.NOT_FOUND)
    }
    let space: SpaceEnv
    try {
      space = await this.spacesManager.resolveAccessibleSpace(user, SYNC_PATH_TO_SPACE_SEGMENTS(syncPathSettings.remotePath))
    } catch (e) {
      if (e instanceof HttpException && (e.getStatus() === HttpStatus.FORBIDDEN || e.getStatus() === HttpStatus.NOT_FOUND)) throw e
      throw new HttpException(toErrorMessage(e), HttpStatus.BAD_REQUEST)
    }
    if (space.quotaIsExceeded) {
      throw new HttpException(FILE_ERROR.STORAGE_QUOTA_EXCEEDED, HttpStatus.INSUFFICIENT_STORAGE)
    }
    if (!(await isPathExists(space.realPath))) {
      throw new HttpException(`Remote path not found : ${syncPathSettings.remotePath}`, HttpStatus.NOT_FOUND)
    }
    if (!(await isPathIsDir(space.realPath))) {
      throw new HttpException('Remote path must be a directory', HttpStatus.BAD_REQUEST)
    }
    // start
    res.raw.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Transfer-Encoding': 'chunked'
    })
    try {
      for await (const f of this.parseSyncPath(space, syncDiff)) {
        res.raw.write(`${JSON.stringify(f)}\n`)
      }
      res.raw.write(SYNC_DIFF_DONE)
    } catch (e) {
      const errorMessage = toErrorMessage(e)
      this.logger.error({ tag: this.diff.name, msg: errorMessage })
      res.raw.write(`${errorMessage}\n`)
      res.status(HttpStatus.INTERNAL_SERVER_ERROR)
    }
    res.raw.end()
  }

  private async *parseSyncPath(space: SpaceEnv, syncDiff: SyncDiffDto): AsyncGenerator<Record<string, SyncFileStats | SyncFileSpecialStats>> {
    const context: ParseDiffContext = {
      regexBasePath: regExpPathPattern(space.realPath),
      syncDiff: syncDiff
    }
    yield* this.parseFiles(space.realPath, context)
  }

  private async *parseFiles(dir: string, ctx: ParseDiffContext): AsyncGenerator<Record<string, SyncFileStats | SyncFileSpecialStats>> {
    try {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const realPath = path.join(entry.parentPath, entry.name)
        if (isInternalStorageEntry(entry.name)) {
          this.logger.verbose({ tag: this.parseFiles.name, msg: `ignore internal storage entry: ${realPath}` })
          continue
        }
        if (!entry.isDirectory() && !entry.isFile()) {
          this.logger.log({ tag: this.parseFiles.name, msg: `ignore special file: ${realPath}` })
          continue
        }
        if (entry.isDirectory()) {
          const dirStats = await this.analyzeFile(entry, ctx)
          if (dirStats !== null) {
            yield dirStats
          }
          yield* this.parseFiles(realPath, ctx)
        } else {
          const fileStats = await this.analyzeFile(entry, ctx)
          if (fileStats !== null) {
            yield fileStats
          }
        }
      }
    } catch (e) {
      this.logger.error({ tag: this.parseFiles.name, msg: `unable to parse directory : ${dir} : ${toErrorMessage(e)}` })
      throw new Error('Unable to parse path', { cause: e })
    }
  }

  private async analyzeFile(entry: Dirent, ctx: ParseDiffContext): Promise<Record<string, SyncFileStats | SyncFileSpecialStats> | null> {
    if (ctx.syncDiff.defaultFilters.has(entry.name)) {
      return null
    }

    const realPath = path.join(entry.parentPath, entry.name)
    const filePath = realPath.replace(ctx.regexBasePath, '')

    let stats: FileStats
    try {
      stats = await getFileStats(realPath)
    } catch (e) {
      this.logger.warn({ tag: this.analyzeFile.name, msg: `unable to get file stats : ${realPath} : ${toErrorMessage(e)}` })
      return { [filePath]: [F_SPECIAL_STAT.ERROR, toErrorMessage(e)] }
    }

    if (ctx.syncDiff.pathFilters && ctx.syncDiff.pathFilters.test(filePath)) {
      this.logger.verbose({ tag: this.analyzeFile.name, msg: `ignore filtered file : ${realPath}` })
      return { [filePath]: [F_SPECIAL_STAT.FILTERED, stats.isDirectory()] }
    }

    const fileStats: SyncFileStats = [stats.isDirectory(), stats.isDirectory() ? 0 : stats.size, currentTimeStamp(stats.mtime), stats.ino, null]
    if (ctx.syncDiff.secureDiff && !fileStats[F_STAT.IS_DIR]) {
      try {
        await this.checkSumFile(ctx, filePath, realPath, fileStats)
      } catch (e) {
        this.logger.error({ tag: this.analyzeFile.name, msg: `file error : ${realPath} - ${toErrorMessage(e)}` })
        return { [filePath]: [F_SPECIAL_STAT.ERROR, toErrorMessage(e)] }
      }
    }
    return { [filePath]: fileStats }
  }

  private async checkSumFile(ctx: ParseDiffContext, filePath: string, realPath: string, fileStats: SyncFileStats): Promise<void> {
    const snapFileStats = ctx.syncDiff.firstSync ? undefined : ctx.syncDiff.snapshot?.get(filePath)
    // A strict match against the server's canonical uint64 string also validates the cached inode.
    if (Array.isArray(snapFileStats)) {
      const checksum = snapFileStats[F_STAT.CHECKSUM]
      if (
        typeof checksum === 'string' &&
        checksum.length > 0 &&
        snapFileStats[F_STAT.MTIME] === fileStats[F_STAT.MTIME] &&
        snapFileStats[F_STAT.SIZE] === fileStats[F_STAT.SIZE] &&
        snapFileStats[F_STAT.INO] === fileStats[F_STAT.INO]
      ) {
        fileStats[F_STAT.CHECKSUM] = checksum
        return
      }
    }
    fileStats[F_STAT.CHECKSUM] = await checksumFile(realPath, SYNC_CHECKSUM_ALG)
  }

  private handleError(space: SpaceEnv, action: string, error: unknown, destinationUrl?: string): never {
    const errorMessage = toErrorMessage(error)
    if (!(error instanceof FileError && error.httpCode === HttpStatus.NOT_FOUND)) {
      this.logger.error({
        tag: this.handleError.name,
        spaceUrl: space.url,
        ...(destinationUrl ? { destinationUrl } : {}),
        ...toErrorLog(error, `Unable to ${action}`)
      })
    }
    // Remove the last part to avoid exposing the path
    const errorMsg = errorMessage.split(',')[0]
    if (error instanceof LockConflict) {
      throw new HttpException('The file is locked', HttpStatus.LOCKED)
    } else if (error instanceof FileError) {
      throw new HttpException(errorMsg, error.httpCode)
    }
    if (error instanceof HttpException) throw error
    if (isRetryableConnectionError(error)) {
      throw new ServiceUnavailableException('Service unavailable')
    }
    throw new InternalServerErrorException('Internal server error')
  }
}
