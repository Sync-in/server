import {
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
  StreamableFile
} from '@nestjs/common'
import { type FastifyReply } from 'fastify'
import { ACTION } from '../../../common/constants.js'
import { toErrorMessage } from '../../../common/errors.js'
import { currentTimeStamp, encodeUrl } from '../../../common/shared.js'
import { configuration } from '../../../configuration/config.environment.js'
import { toErrorLog } from '../../../infrastructure/errors.js'
import { isRetryableConnectionError } from '../../../infrastructure/utils.js'
import { HTTP_METHOD, HTTP_VERSION } from '../../applications.constants.js'
import { FILE_OPERATION } from '../../files/core/constants/operations.js'
import { FileEvent } from '../../files/core/events/file-events.js'
import type { FileDBProps } from '../../files/core/interfaces/file-db-props.interface.js'
import type { FileLockDiscovery, FileLockOptions } from '../../files/locks/interfaces/file-lock.interface.js'
import { FileError } from '../../files/core/models/file-error.js'
import { LockConflict } from '../../files/locks/models/file-lock-error.js'
import { FilesLockManager } from '../../files/locks/services/files-lock-manager.service.js'
import { FilesManager } from '../../files/core/services/files-manager.service.js'
import {
  dirName,
  filePathIdentity,
  fileSize,
  genEtag,
  isPathExists,
  isPathIsDir,
  makeDir,
  publishStagedUpload,
  removeFiles,
  temporaryFilePath,
  writeUploadFromStream
} from '../../files/core/utils/files.js'
import { createUploadStreamLimiter, parseContentLength, parseContentRange } from '../../files/core/utils/upload-file.js'
import type { FileVersionWrite } from '../../files/versions/interfaces/file-version.interface.js'
import { FilesVersions } from '../../files/versions/services/files-versions.service.js'
import { SPACE_OPERATION, SPACE_REPOSITORY } from '../../spaces/constants/spaces.js'
import { SpaceEnv } from '../../spaces/models/space-env.model.js'
import { dbFileFromSpace, ensureTemporaryRootFromSpace } from '../../spaces/utils/paths.js'
import { haveSpaceEnvPermissions } from '../../spaces/utils/permissions.js'
import type { LOCK_DEPTH } from '../constants/webdav.js'
import {
  DEPTH,
  HEADER,
  LOCK_DISCOVERY_PROP,
  NS_PREFIX,
  OPTIONS_HEADERS,
  PRECONDITION,
  PROPPATCH_METHOD,
  PROPPATCH_MODIFIED_PROPS,
  PROPPATCH_PROP_UPDATE,
  PROPPATCH_SUPPORTED_PROPS,
  PROPSTAT,
  STANDARD_PROPS,
  WEBDAV_APP_LOCK,
  XML_CONTENT_TYPE
} from '../constants/webdav.js'
import { IfHeaderDecorator } from '../decorators/if-header.decorator.js'
import { type FastifyDAVRequest, type FastifyDAVSpaceRequest } from '../interfaces/webdav.interface.js'
import { extractAllTokens, extractOneToken } from '../utils/if-header.js'
import { DAV_ERROR_RES, LOCK_DISCOVERY, LOCK_PROP, MULTI_STATUS, PROP, PROP_STAT } from '../utils/webdav.js'
import { xmlBuild } from '../utils/xml.js'
import { WebDAVSpaces } from './webdav-spaces.service.js'

@Injectable()
export class WebDAVMethods {
  private readonly logger = new Logger(WebDAVMethods.name)

  constructor(
    private readonly webDAVHandler: WebDAVSpaces,
    private readonly filesManager: FilesManager,
    private readonly filesLockManager: FilesLockManager,
    private readonly filesVersions: FilesVersions
  ) {}

  async headOrGet(req: FastifyDAVSpaceRequest, res: FastifyReply, repository: string): Promise<StreamableFile> {
    if (repository === SPACE_REPOSITORY.FILES && !req.space.inSharesList) {
      if ((await isPathExists(req.space.realPath)) && (await isPathIsDir(req.space.realPath))) {
        // Directory case
        return res
          .header('DAV', OPTIONS_HEADERS.DAV)
          .header('Content-Type', 'httpd/unix-directory')
          .header('Content-Length', '0')
          .status(HttpStatus.OK)
          .send()
      }
      const sendFile = this.filesManager.sendFileFromSpace(req.space)
      try {
        await sendFile.checks()
        return await sendFile.stream(req, res)
      } catch (e) {
        return this.handleError(req, res, e)
      }
    }
    this.logger.warn({ tag: this.headOrGet.name, msg: `Not allowed on this resource : ${repository}` })
    return res.status(HttpStatus.FORBIDDEN).send('Not allowed on this resource')
  }

  @IfHeaderDecorator()
  async lock(req: FastifyDAVSpaceRequest, res: FastifyReply) {
    const isLockRefresh = !req.dav.body
    const rExists = await isPathExists(req.space.realPath)

    if (isLockRefresh) {
      // if the body has no content, the request must refresh the lock
      if (!rExists) {
        this.logger.warn({ tag: this.lock.name, msg: 'Lock refresh must specify an existing resource' })
        return res.status(HttpStatus.BAD_REQUEST).send('Lock refresh must specify an existing resource')
      }
      return this.lockRefresh(req, res, req.space.dbFile)
    }
    if (!rExists) {
      if (!haveSpaceEnvPermissions(req.space, SPACE_OPERATION.ADD)) {
        this.logger.warn({
          tag: this.lock.name,
          msg: `is not allowed to create on this space : *${req.space.alias}* (${req.space.id}) : ${req.space.url}`
        })
        return res.status(HttpStatus.FORBIDDEN).send('You are not allowed to do this action')
      }
      if (!(await isPathExists(dirName(req.space.realPath)))) {
        return res.status(HttpStatus.CONFLICT).send('Parent must exists')
      }
    }

    const lockOptions: FileLockOptions = {
      lockRoot: req.dav.url,
      lockToken: this.filesLockManager.genDAVToken(),
      lockScope: req.dav.lock!.lockscope!,
      lockInfo: req.dav.lock?.owner
    }

    const [ok, fileLock] = await this.filesLockManager.create(
      req.user,
      req.space.dbFile,
      WEBDAV_APP_LOCK,
      req.dav.depth as LOCK_DEPTH,
      lockOptions,
      req.dav.lock!.timeout
    )
    if (ok) {
      // Locking unmapped URLs: must create an empty resource (that is not a collection)
      if (!rExists) {
        // checkLocks set to false because the conflicts are already checked in the `filesLockManager.create` method
        await this.filesManager.mkFile(req.user, req.space, false, false, false)
      }
      const lockProp = LOCK_PROP([fileLock])
      return res
        .header(HEADER.LOCK_TOKEN, `<${lockOptions.lockToken}>`)
        .type(XML_CONTENT_TYPE)
        .status(rExists ? HttpStatus.OK : HttpStatus.CREATED)
        .send(xmlBuild(lockProp))
    }
    const lockProp = LOCK_PROP([fileLock])
    return res.type(XML_CONTENT_TYPE).status(HttpStatus.LOCKED).send(xmlBuild(lockProp))
  }

  @IfHeaderDecorator()
  async unlock(req: FastifyDAVSpaceRequest, res: FastifyReply) {
    if (!(await isPathExists(req.space.realPath))) {
      this.logger.warn({ tag: this.unlock.name, msg: `Unable to unlock: ${req.dav.url} - resource does not exist` })
      return res.status(HttpStatus.NOT_FOUND).send(req.dav.url)
    }

    const [removed, lock] = await this.filesLockManager.removeLockByToken(req.space.dbFile, req.dav.lock!.token!, req.user.id)
    if (!lock) {
      this.logger.warn({ tag: this.unlock.name, msg: `Lock token does not exist or not match URL : ${req.dav.lock!.token}` })
      return DAV_ERROR_RES(HttpStatus.CONFLICT, PRECONDITION.LOCK_TOKEN_MISMATCH, res)
    }
    if (req.user.id !== lock.owner.id) {
      return res.status(HttpStatus.FORBIDDEN).send('Token was created by another user')
    }

    if (!removed) {
      return DAV_ERROR_RES(HttpStatus.CONFLICT, PRECONDITION.LOCK_TOKEN_MISMATCH, res)
    }
    return res.status(HttpStatus.NO_CONTENT).send()
  }

  @IfHeaderDecorator()
  async propfind(req: FastifyDAVRequest, res: FastifyReply, repository: string): Promise<string> {
    const isFileSystemResource = repository === SPACE_REPOSITORY.FILES && !req.space!.inSharesList
    if (isFileSystemResource) {
      if (!(await isPathExists(req.space!.realPath))) {
        return res.status(HttpStatus.NOT_FOUND).send(req.dav.url)
      }
    }

    const responses: any[] = []
    let requestedProps: string[]
    let discoveredLocks: FileLockDiscovery = { root: [], children: {} }

    if (req.dav.propfindMode === PROPSTAT.PROP) {
      // ignores all unknown properties (non-RFC compliant but avoids generating too much content, faster)
      requestedProps = Object.keys(req.dav.body.propfind.prop).filter((prop: string) => STANDARD_PROPS.indexOf(prop) > -1)
    } else {
      requestedProps = STANDARD_PROPS
    }

    // Searches all child locks (only for real files) & ignores /webdav/shares endpoint (special case)
    if (req.dav.propfindMode !== PROPSTAT.PROPNAME && isFileSystemResource) {
      if (req.dav.depth === DEPTH.RESOURCE) {
        // match depth '0'
        discoveredLocks.root = await this.filesLockManager.browseLocks(req.space!.dbFile)
      } else {
        // match depth '1' or 'infinity'
        discoveredLocks = await this.filesLockManager.browseParentChildLocks(req.space!.dbFile)
      }
    }

    let isRootResponse = true
    for await (const f of this.webDAVHandler.propfind(req, repository)) {
      let prop: any
      if (req.dav.propfindMode === PROPSTAT.PROPNAME) {
        prop = { ...Object.fromEntries(requestedProps.map((x) => [`${NS_PREFIX}:${x}`, ''])) }
      } else {
        prop = {}
        for (const p of requestedProps) {
          let fP: any
          if (p === LOCK_DISCOVERY_PROP) {
            let lockDiscovery: any[] | null = null
            if (isFileSystemResource) {
              const resourceLocks = isRootResponse ? discoveredLocks.root : discoveredLocks.children[filePathIdentity(f.name)]
              if (resourceLocks?.length) lockDiscovery = LOCK_DISCOVERY(resourceLocks)
            }
            fP = lockDiscovery
          } else {
            fP = f[p as keyof typeof f]
          }
          if (fP !== undefined) prop[`${NS_PREFIX}:${p}`] = fP
        }
      }
      responses.push(PROP_STAT(f.href, PROP(prop, HTTP_VERSION, HttpStatus.OK)))
      isRootResponse = false
    }
    const propfind = xmlBuild(MULTI_STATUS(responses))
    return res.type(XML_CONTENT_TYPE).status(HttpStatus.MULTI_STATUS).send(propfind)
  }

  @IfHeaderDecorator()
  async put(req: FastifyDAVSpaceRequest, res: FastifyReply): Promise<FastifyReply> {
    const isRangeUpload = req.headers['content-range'] !== undefined
    let tmpPath: string | undefined
    let rExists: boolean
    try {
      // Check the destination parent before preparing temporary storage to preserve the WebDAV 409 response.
      if (!(await isPathExists(dirName(req.space.realPath)))) {
        throw new FileError(HttpStatus.CONFLICT, 'Parent must exists')
      }
      // Stage only complete overwrites to preserve the previous file on failure. New files and
      // ranged uploads write directly because their partial content is the checkpoint used to resume.
      if (!isRangeUpload && (await isPathExists(req.space.realPath))) {
        tmpPath = temporaryFilePath(await ensureTemporaryRootFromSpace(req.user, req.space), req.user.id, req.space.realPath, FILE_OPERATION.UPLOAD)
      }
      rExists = await this.writePut(req, tmpPath)
    } catch (e) {
      if (tmpPath) {
        await removeFiles(tmpPath).catch((cleanupError: Error) =>
          this.logger.error({ tag: this.put.name, msg: `Unable to remove WebDAV staging file ${tmpPath}: ${cleanupError}` })
        )
      }
      return this.handleError(req, res, e)
    }
    return res
      .header('etag', genEtag(null, req.space.realPath))
      .status(rExists ? HttpStatus.NO_CONTENT : HttpStatus.CREATED)
      .send()
  }

  private async writePut(req: FastifyDAVSpaceRequest, tmpPath?: string): Promise<boolean> {
    this.filesManager.checkNotTrashRepository(req.space)
    const fExists = await isPathExists(req.space.realPath)
    if (fExists && (await isPathIsDir(req.space.realPath))) {
      throw new FileError(HttpStatus.METHOD_NOT_ALLOWED, 'The location is a directory')
    }

    // Exclude resumable Content-Range requests from version capture.
    const contentRange = req.headers['content-range']
    const range = contentRange === undefined ? undefined : parseContentRange(contentRange)
    const startRange = range?.start ?? 0
    if (range) {
      // The WebDAV destination holds the partial file for a ranged PUT.
      const currentSize = fExists ? await fileSize(req.space.realPath) : 0
      if (startRange !== currentSize) {
        throw new FileError(HttpStatus.BAD_REQUEST, 'Content-range : start offset does not match the current file size')
      }
    }
    // Check the complete upload against the limits and the current request against its own range.
    const rangeLength = range?.total === undefined ? undefined : range.end - startRange + 1
    const fileLimiter = createUploadStreamLimiter(req.space, configuration.applications.files.transfers.maxUploadSize).createFileLimiter(
      startRange,
      rangeLength
    )
    const contentLength = parseContentLength(req.headers['content-length'])
    if (contentLength !== undefined) {
      fileLimiter.assertKnownSize(contentLength)
      if (rangeLength !== undefined && contentLength !== rangeLength) {
        throw new FileError(HttpStatus.BAD_REQUEST, 'Content-range : content length does not match the range')
      }
    }
    if (range?.total !== undefined) {
      fileLimiter.assertFinalSize(range.total)
    }

    if (tmpPath) {
      // Ensure tmpPath parent dir exists
      await makeDir(dirName(tmpPath), true)
    } else if (!(await isPathExists(dirName(req.space.realPath)))) {
      throw new FileError(HttpStatus.CONFLICT, 'Parent must exists')
    }
    // PUT checks locks on the target resource with the tokens from the If header.
    await this.filesLockManager.checkConflicts(req.space.dbFile, DEPTH.RESOURCE, {
      userId: req.user.id,
      lockTokens: extractAllTokens(req.dav.ifHeaders)
    })

    let versionWrite: FileVersionWrite | undefined
    try {
      // Opening the destination for a direct upload can truncate it before the first byte is written.
      if (!range && !tmpPath) {
        versionWrite = await this.filesVersions.prepareWrite(req.user, req.space, req.space.realPath)
      }
      await writeUploadFromStream(tmpPath ?? req.space.realPath, req.raw, { limiter: fileLimiter })
      fileLimiter.assertComplete()
      if (tmpPath) {
        try {
          const destinationParent = dirName(req.space.realPath)
          if (!(await isPathExists(destinationParent))) {
            await this.filesVersions.createDirectoryWithHistory(req.user, req.space, destinationParent)
          }
          versionWrite = await this.filesVersions.prepareWrite(req.user, req.space, req.space.realPath, tmpPath)
          await publishStagedUpload(tmpPath, req.space.realPath, true)
        } catch (e) {
          this.logger.error({ tag: this.writePut.name, msg: `unable to move ${tmpPath} -> ${req.space.realPath} : ${toErrorMessage(e)}` })
          if (e instanceof FileError) throw e
          throw new FileError(HttpStatus.INTERNAL_SERVER_ERROR, 'Unable to move tmp file to dst file')
        }
      }
    } catch (error) {
      if (versionWrite) await this.filesVersions.recordFailedWrite(versionWrite)
      throw error
    }

    // Keep the published archive if an event listener throws.
    const versionTarget = versionWrite && (await this.filesVersions.recordWrite(versionWrite, req.user))
    FileEvent.emit('event', {
      user: req.user,
      space: req.space,
      action: fExists ? ACTION.UPDATE : ACTION.ADD,
      rPath: req.space.realPath,
      ...(versionTarget && { versionTarget })
    })
    return fExists
  }

  @IfHeaderDecorator()
  async delete(req: FastifyDAVSpaceRequest, res: FastifyReply) {
    try {
      await this.filesManager.delete(req.user, req.space, { lockTokens: extractAllTokens(req.dav.ifHeaders) })
    } catch (e) {
      return this.handleError(req, res, e)
    }
    return res.status(HttpStatus.NO_CONTENT).send()
  }

  @IfHeaderDecorator()
  async proppatch(req: FastifyDAVSpaceRequest, res: FastifyReply) {
    /* only support 'time modifications' */
    if (!(await isPathExists(req.space.realPath))) {
      return res.status(HttpStatus.NOT_FOUND).send(req.dav.url)
    }

    // check locks
    try {
      await this.filesLockManager.checkConflicts(req.space.dbFile, req.dav.depth as LOCK_DEPTH, {
        userId: req.user.id,
        lockTokens: extractAllTokens(req.dav.ifHeaders)
      })
    } catch (e) {
      return this.handleError(req, res, e)
    }

    // evaluate props and return multistatus if errors
    req.dav.proppatch = { props: {}, errors: [] }
    for (const action of Object.keys(req.dav.body[PROPPATCH_PROP_UPDATE])) {
      if (Object.values(PROPPATCH_METHOD).indexOf(action) === -1) {
        const msg = `Unknown tag : expected ${PROPPATCH_METHOD.SET} or ${PROPPATCH_METHOD.REMOVE}`
        this.logger.debug({ tag: this.proppatch.name, msg: msg })
        return res.status(HttpStatus.BAD_REQUEST).send(msg)
      }

      if (Array.isArray(req.dav.body[PROPPATCH_PROP_UPDATE][action])) {
        if (Object.keys(req.dav.body[PROPPATCH_PROP_UPDATE][action][0])[0] === PROPSTAT.PROP) {
          req.dav.body[PROPPATCH_PROP_UPDATE][action] = {
            [PROPSTAT.PROP]: req.dav.body[PROPPATCH_PROP_UPDATE][action].map((e: any) => e[PROPSTAT.PROP])
          }
        }
      }

      if (Object.keys(req.dav.body[PROPPATCH_PROP_UPDATE][action])[0] !== PROPSTAT.PROP) {
        const msg = `Unknown tag : expected ${PROPSTAT.PROP}`
        this.logger.debug({ tag: this.proppatch.name, msg: msg })
        return res.status(HttpStatus.BAD_REQUEST).send(msg)
      }

      if (!Array.isArray(req.dav.body[PROPPATCH_PROP_UPDATE][action][PROPSTAT.PROP])) {
        req.dav.body[PROPPATCH_PROP_UPDATE][action][PROPSTAT.PROP] = [req.dav.body[PROPPATCH_PROP_UPDATE][action][PROPSTAT.PROP]]
      }

      for (const prop of req.dav.body[PROPPATCH_PROP_UPDATE][action][PROPSTAT.PROP] as Record<string, string>[]) {
        for (let [name, value] of Object.entries(prop) as [string, string | null][]) {
          if (action === PROPPATCH_METHOD.REMOVE) {
            value = null
            this.logger.debug({ tag: this.proppatch.name, msg: `Proppatch remove method not handled : ${name} -> ${value}` })
          }
          if (PROPPATCH_SUPPORTED_PROPS.indexOf(name) === -1) {
            req.dav.proppatch.errors.push(
              PROP(
                { [`${NS_PREFIX}:${name}`]: null },
                HTTP_VERSION,
                HttpStatus.FORBIDDEN,
                STANDARD_PROPS.indexOf(name) > -1 ? PRECONDITION.PROTECTED_PROPERTY : undefined
              )
            )
            continue
          }
          req.dav.proppatch.props[name] = value
        }
      }
    }

    if (req.dav.proppatch.errors.length) {
      // convert all passed props to failed dependency
      for (const name of Object.keys(req.dav.proppatch.props)) {
        req.dav.proppatch.errors.push(PROP({ [`${NS_PREFIX}:${name}`]: null }, HTTP_VERSION, HttpStatus.FAILED_DEPENDENCY))
      }
      const proppatch = xmlBuild(MULTI_STATUS(PROP_STAT(encodeUrl(req.dav.url), req.dav.proppatch.errors)))
      return res.status(HttpStatus.MULTI_STATUS).type(XML_CONTENT_TYPE).send(proppatch)
    }

    // apply modifications
    let atLeastOneError = false
    const states: Record<string, boolean> = {}
    for (const [name, value] of Object.entries(req.dav.proppatch.props)) {
      if (PROPPATCH_MODIFIED_PROPS.indexOf(name) > -1) {
        try {
          await this.filesManager.touch(req.user, req.space, currentTimeStamp(new Date(value as string)), false)
        } catch (e) {
          this.logger.error({ tag: this.proppatch.name, msg: `unable to modify mtime on ${req.dav.url} : ${toErrorMessage(e)}` })
          states[name] = false
          atLeastOneError = true
        }
      }
      // hook: we let the known Win32* properties pass to return a consistent result
      states[name] = true
    }

    const props = []
    for (const [name, state] of Object.entries(states)) {
      props.push(
        PROP(
          { [`${NS_PREFIX}:${name}`]: null },
          HTTP_VERSION,
          state ? (atLeastOneError ? HttpStatus.FAILED_DEPENDENCY : HttpStatus.OK) : HttpStatus.BAD_REQUEST
        )
      )
    }
    const proppatch = xmlBuild(MULTI_STATUS(PROP_STAT(encodeUrl(req.dav.url), props)))
    return res.type(XML_CONTENT_TYPE).status(HttpStatus.MULTI_STATUS).send(proppatch)
  }

  @IfHeaderDecorator()
  async mkcol(req: FastifyDAVSpaceRequest, res: FastifyReply) {
    try {
      await this.filesManager.mkDir(req.user, req.space, false, {
        depth: req.dav.depth as LOCK_DEPTH,
        lockTokens: extractAllTokens(req.dav.ifHeaders)
      })
    } catch (e) {
      return this.handleError(req, res, e)
    }
    return res.status(HttpStatus.CREATED).send()
  }

  async copyMove(req: FastifyDAVSpaceRequest, res: FastifyReply) {
    let dstSpace: SpaceEnv | null = null
    try {
      dstSpace = await this.webDAVHandler.spaceEnv(req.user, req.dav.copyMove!.destination)
      if (!dstSpace) {
        this.logger.warn({ tag: this.copyMove.name, msg: `Space not found for destination : ${req.dav.copyMove!.destination}` })
        return res.status(HttpStatus.NOT_FOUND).send(req.dav.copyMove!.destination)
      }
      // Untagged If conditions apply to the request URI (RFC 4918 section 10.4.2).
      if (!(await this.evaluateIfHeaders(req, res, dstSpace))) return
      const dstExisted = await isPathExists(dstSpace.realPath)
      await this.filesManager.copyMove(req.user, req.space, dstSpace, req.dav.copyMove!.isMove, req.dav.copyMove!.overwrite, false, {
        depth: req.dav.depth as LOCK_DEPTH,
        lockTokens: extractAllTokens(req.dav.ifHeaders)
      })
      return res.status(dstExisted ? HttpStatus.NO_CONTENT : HttpStatus.CREATED).send()
    } catch (e) {
      return this.handleError(req, res, e, dstSpace?.url ?? req.dav.copyMove!.destination)
    }
  }

  protected async evaluateIfHeaders(req: FastifyDAVSpaceRequest, res: FastifyReply, dstSpace?: SpaceEnv): Promise<boolean> {
    if (!req.dav.ifHeaders) return true
    const errors: string[] = []
    let lastPath: string | null = null
    let lastSpaceEnv: SpaceEnv | null | undefined
    let lastEtagRPath: string | undefined = undefined
    let lastEtag: string | null = null // for now, we only generate one etag type (weak)
    let atLeastOneOk = false

    for (const condition of req.dav.ifHeaders) {
      // DAV:no-lock never matches (RFC 4918 section 10.4.8).
      if (condition.noLock?.mustMatch) {
        errors.push('DAV:no-lock condition never matches')
        continue
      }
      if (condition.noLock && !condition.token && !condition.etag) return true

      if (condition.path) {
        if (condition.path !== lastPath) {
          lastPath = condition.path
          try {
            lastSpaceEnv = dstSpace && lastPath === req.dav.copyMove?.destination ? dstSpace : await this.webDAVHandler.spaceEnv(req.user, lastPath)
          } catch (e) {
            if (!(e instanceof FileError) || e.httpCode !== HttpStatus.FORBIDDEN) throw e
            lastSpaceEnv = null
          }
        }
        // the path will be the same across conditions
        if (!lastSpaceEnv) {
          errors.push('Tagged resource is not accessible')
          continue
        }
      } else {
        lastPath = req.dav.url
        lastSpaceEnv = req.space
      }

      if (condition.token) {
        const match = (await this.filesLockManager.getLockByToken(condition.token.value, dbFileFromSpace(req.user.id, lastSpaceEnv))) !== null
        if (condition.token.mustMatch !== match) {
          errors.push(`lock token condition mismatch (${condition.token.mustMatch} != ${match})`)
          continue
        }
      }

      if (condition.etag) {
        // the etag of a tagged list belongs to the tagged resource, not to the request resource
        if (lastEtagRPath !== lastSpaceEnv.realPath) {
          lastEtagRPath = lastSpaceEnv.realPath
          lastEtag = (await isPathExists(lastEtagRPath)) ? genEtag(null, lastEtagRPath) : null
        }
        const match = lastEtag === condition.etag.value
        if (condition.etag.mustMatch !== match) {
          errors.push(`etag mismatch (${condition.etag.value} != ${lastEtag})`)
          continue
        }
      }

      atLeastOneOk = true
      break
    }

    if (!atLeastOneOk) {
      this.logger.warn({ tag: this.evaluateIfHeaders.name, msg: `If header condition failed : ${errors.join(', ')}` })
      res.status(HttpStatus.PRECONDITION_FAILED).send('If header condition failed')
    }
    return atLeastOneOk
  }

  private async lockRefresh(req: FastifyDAVSpaceRequest, res: FastifyReply, dbFile: FileDBProps) {
    if (req.dav?.ifHeaders?.length !== 1) {
      this.logger.warn({ tag: this.lockRefresh.name, msg: 'Expected a lock token (only one lock may be refreshed at a time)' })
      return res.status(HttpStatus.BAD_REQUEST).send('Expected a lock token (only one lock may be refreshed at a time)')
    }

    let token: string
    try {
      token = extractOneToken(req.dav.ifHeaders)
    } catch (e) {
      this.logger.warn({ tag: this.lockRefresh.name, msg: `unable to extract token : ${JSON.stringify(req.dav.ifHeaders)} (${toErrorMessage(e)})` })
      return res.status(HttpStatus.BAD_REQUEST).send('Unable to extract token')
    }

    const [refreshed, lock] = await this.filesLockManager.refreshLockByToken(dbFile, token, req.dav.lock!.timeout!, req.user.id)
    if (!lock) {
      this.logger.warn({ tag: this.lockRefresh.name, msg: `Lock token does not exist or not match URL : ${token}` })
      return DAV_ERROR_RES(HttpStatus.PRECONDITION_FAILED, PRECONDITION.LOCK_TOKEN_MISMATCH, res)
    }
    if (lock.owner.id !== req.user.id) {
      this.logger.warn({ tag: this.lockRefresh.name, msg: `Lock token does not match owner : ${lock.owner.login} != ${req.user.login}` })
      return res.status(HttpStatus.FORBIDDEN).send('Lock token does not match owner')
    }

    if (!refreshed) {
      return DAV_ERROR_RES(HttpStatus.PRECONDITION_FAILED, PRECONDITION.LOCK_TOKEN_MISMATCH, res)
    }
    const lockProp = LOCK_PROP([lock])
    return res.type(XML_CONTENT_TYPE).status(HttpStatus.OK).send(xmlBuild(lockProp))
  }

  private handleError(req: FastifyDAVRequest, res: FastifyReply, error: unknown, destinationUrl?: string) {
    const errorMessage = toErrorMessage(error)
    if (!(error instanceof FileError && error.httpCode === HttpStatus.NOT_FOUND)) {
      this.logger.error({
        tag: this.handleError.name,
        spaceUrl: req.dav.url,
        ...(destinationUrl ? { destinationUrl } : {}),
        ...toErrorLog(error, `Unable to ${req.method}`)
      })
    }
    // Remove the last part to avoid exposing the path
    const errorMsg = errorMessage.split(',')[0]
    if (error instanceof LockConflict) {
      return DAV_ERROR_RES(HttpStatus.LOCKED, PRECONDITION.LOCK_CONFLICT, res, error.lock.options?.lockRoot || error.lock.dbFilePath)
    } else if (error instanceof FileError) {
      // A quota or size limit may reject a PUT before its body is fully consumed.
      // Mark the HTTP/1 connection as non-reusable instead of draining the remaining payload.
      const reply =
        req.method === HTTP_METHOD.PUT &&
        req.raw.httpVersionMajor === 1 &&
        (error.httpCode === HttpStatus.INSUFFICIENT_STORAGE || error.httpCode === HttpStatus.PAYLOAD_TOO_LARGE)
          ? res.header('Connection', 'close')
          : res
      return reply.status(error.httpCode).send(errorMsg)
    }
    if (error instanceof HttpException) throw error
    if (isRetryableConnectionError(error)) {
      throw new ServiceUnavailableException('Service unavailable')
    }
    throw new InternalServerErrorException('Internal server error')
  }
}
