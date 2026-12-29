import { toErrorMessage } from '../../../common/errors.js'
import { HttpException, HttpStatus, Injectable, Logger, StreamableFile } from '@nestjs/common'
import type { FastifyReply } from 'fastify'
import { AuthManager } from '../../../authentication/auth.service.js'
import type { AuthLinkResponse } from '../../../authentication/interfaces/auth-link.interface.js'
import type { FastifyAuthenticatedRequest } from '../../../authentication/interfaces/auth-request.interface.js'
import { serverConfig } from '../../../configuration/config.environment.js'
import { FilesManager } from '../../files/core/services/files-manager.service.js'
import { SendFile } from '../../files/core/utils/send-file.js'
import { SPACE_REPOSITORY } from '../../spaces/constants/spaces.js'
import { SpaceEnv } from '../../spaces/models/space-env.model.js'
import { SpacesManager } from '../../spaces/services/spaces-manager.service.js'
import type { UserPasswordDto } from '../../users/dto/user-properties.dto.js'
import { UserModel } from '../../users/models/user.model.js'
import { UsersManager } from '../../users/services/users-manager.service.js'
import { getAvatarBase64 } from '../../users/utils/avatar.js'
import { LINK_ERROR } from '../constants/links.js'
import type { LinkEnv } from '../interfaces/link-env.interface.js'
import { LinkAsUser } from '../interfaces/link-guest.interface.js'
import type { LinkValidationResponse, SpaceLink } from '../interfaces/link-space.interface.js'
import { LinksQueries } from './links-queries.service.js'

@Injectable()
export class LinksManager {
  private logger = new Logger(LinksManager.name)

  constructor(
    private readonly authManager: AuthManager,
    private readonly usersManager: UsersManager,
    private readonly filesManager: FilesManager,
    private readonly spacesManager: SpacesManager,
    private readonly linksQueries: LinksQueries
  ) {}

  async linkValidation(uuid: string, req: FastifyAuthenticatedRequest): Promise<LinkValidationResponse> {
    // When a link session was selected, the guard already checked the link UUID, status and attachment.
    const accessError = req.linkSession ? null : (await this.linkEnv(uuid)).error
    const spaceLink = accessError === null ? await this.linksQueries.spaceLink(uuid) : undefined
    // The target may be deleted between validating access and fetching the public metadata.
    if (!spaceLink || (!spaceLink.space && !spaceLink.share)) {
      const error = accessError ?? LINK_ERROR.NOT_FOUND
      this.logger.warn({ tag: this.linkValidation.name, msg: `${uuid} : ${error}` })
      return { ok: false, error, link: null }
    }
    if (spaceLink.owner?.login) {
      spaceLink.owner.avatar = await getAvatarBase64(spaceLink.owner.login)
      // For security reasons
      delete spaceLink.owner.login
    }
    if (spaceLink.share) {
      // Only used when the link is a file or a directory
      spaceLink.fileEditors = serverConfig.files.editors
    }
    return { ok: true, error: null, link: spaceLink }
  }

  async linkAccess(uuid: string, req: FastifyAuthenticatedRequest, res: FastifyReply): Promise<AuthLinkResponse> {
    if (req.linkSession) {
      // Resuming an existing session preserves its deadline and leaves the access counter unchanged.
      return this.authManager.resumeLinkSession(req.user, req.linkSession)
    }
    const link = await this.requireLink(uuid, this.linkAccess.name)
    this.ensureAttachedLink(link)
    const user = new UserModel(link.user)
    await this.consumeLinkAccess(link)
    this.logger.log({ tag: this.linkAccess.name, msg: `*${user.login}* (${user.id}) is logged` })
    this.usersManager.updateAccesses(user, req.ip, true).catch((e: Error) => this.logger.error({ tag: this.linkAccess.name, msg: toErrorMessage(e) }))
    return this.authManager.createLinkSession(user, link.uuid, link.expiresAt, res)
  }

  async linkDownload(uuid: string, req: FastifyAuthenticatedRequest, res: FastifyReply): Promise<StreamableFile> {
    const link = req.linkSession ? undefined : await this.requireLink(uuid, this.linkDownload.name)
    const spaceLink = await this.linksQueries.spaceLink(uuid)
    if (!spaceLink || spaceLink.space || !spaceLink.share || spaceLink.share.isDir) {
      this.logger.error({ tag: this.linkDownload.name, msg: `the provided link does not reference a downloadable file` })
      throw new HttpException('This link does not allow file download', HttpStatus.BAD_REQUEST)
    }
    const user = link ? new UserModel(link.user) : req.user
    const spaceEnv = await this.spaceEnvFromLink(user, spaceLink.share)
    // A direct download without a link session consumes an access.
    if (link) {
      await this.consumeLinkAccess(link)
    }
    this.logger.log({ tag: this.linkDownload.name, msg: `*${user.login}* (${user.id}) downloading ${spaceLink.share.name}` })
    const sendFile: SendFile = this.filesManager.sendFileFromSpace(spaceEnv, spaceLink.share.name)
    try {
      await sendFile.checks()
      return await sendFile.stream(req, res)
    } catch (e) {
      this.logger.error({ tag: this.linkDownload.name, msg: `unable to send file : ${toErrorMessage(e)}` })
      throw new HttpException('Unable to download file', HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  async linkAuthentication(
    uuid: string,
    linkPasswordDto: UserPasswordDto,
    req: FastifyAuthenticatedRequest,
    res: FastifyReply
  ): Promise<AuthLinkResponse> {
    if (req.linkSession) {
      return this.authManager.resumeLinkSession(req.user, req.linkSession)
    }
    const link = await this.requireLink(uuid, this.linkAuthentication.name, true)
    this.ensureAttachedLink(link)
    const user = new UserModel(link.user)
    await this.usersManager.validatePasswordAttempts(user)
    const authSuccess: boolean = await this.usersManager.compareUserPassword(link.user.id, linkPasswordDto.password)
    this.usersManager
      .updateAccesses(user, req.ip, authSuccess)
      .catch((e: Error) => this.logger.error({ tag: this.linkAuthentication.name, msg: toErrorMessage(e) }))
    if (!authSuccess) {
      this.logger.warn({ tag: this.linkAuthentication.name, msg: `*${user.login}* (${user.id}) : auth failed` })
      throw new HttpException(LINK_ERROR.UNAUTHORIZED, HttpStatus.FORBIDDEN)
    }
    await this.consumeLinkAccess(link)
    this.logger.log({ tag: this.linkAuthentication.name, msg: `*${user.login}* (${user.id}) is logged` })
    return this.authManager.createLinkSession(user, link.uuid, link.expiresAt, res)
  }

  private async spaceEnvFromLink(user: UserModel, share: NonNullable<SpaceLink['share']>): Promise<SpaceEnv> {
    try {
      return await this.spacesManager.resolveAccessibleSpace(user, [SPACE_REPOSITORY.SHARES, share.alias])
    } catch (error) {
      if (error instanceof HttpException) {
        switch (error.getStatus()) {
          case HttpStatus.NOT_FOUND:
            throw new HttpException(LINK_ERROR.NOT_FOUND, HttpStatus.BAD_REQUEST)
          case HttpStatus.FORBIDDEN:
            throw new HttpException(LINK_ERROR.UNAUTHORIZED, HttpStatus.BAD_REQUEST)
        }
      }
      throw error
    }
  }

  private async linkEnv(uuid: string, ignoreAuth = false): Promise<LinkEnv> {
    const link = await this.linksQueries.linkFromUUID(uuid)
    if (!link) {
      return { link, error: LINK_ERROR.NOT_FOUND }
    }
    return { link, error: this.linkAccessError(link, ignoreAuth) }
  }

  private async requireLink(uuid: string, tag: string, ignoreAuth = false) {
    const { link, error } = await this.linkEnv(uuid, ignoreAuth)
    if (error === null && this.hasLinkUser(link)) return link
    const reason = error ?? LINK_ERROR.NOT_FOUND
    this.logger.warn({ tag, msg: `${link?.user ? `*${link.user.login}* (${link.user.id})` : uuid} : ${reason}` })
    throw new HttpException(reason, HttpStatus.BAD_REQUEST)
  }

  private hasLinkUser(link: LinkAsUser | undefined): link is LinkAsUser & { user: NonNullable<LinkAsUser['user']> } {
    return !!link?.user
  }

  private linkAccessError(link: LinkAsUser, ignoreAuth: boolean): string | null {
    if (!link.user?.isActive) {
      return LINK_ERROR.DISABLED
    }
    if (link.limitAccess !== 0 && link.nbAccess >= link.limitAccess) {
      return LINK_ERROR.EXCEEDED
    }
    if (this.isLinkExpired(link)) {
      return LINK_ERROR.EXPIRED
    }
    if (!ignoreAuth && link.requireAuth) {
      return LINK_ERROR.UNAUTHORIZED
    }
    return null
  }

  private async consumeLinkAccess(link: LinkAsUser): Promise<void> {
    if (this.isLinkExpired(link)) {
      throw new HttpException(LINK_ERROR.EXPIRED, HttpStatus.BAD_REQUEST)
    }
    // The conditional update enforces the limit when several requests try to consume the last access.
    if (!(await this.linksQueries.consumeLinkAccess(link.uuid))) {
      if (this.isLinkExpired(link)) {
        throw new HttpException(LINK_ERROR.EXPIRED, HttpStatus.BAD_REQUEST)
      }
      throw new HttpException(LINK_ERROR.EXCEEDED, HttpStatus.BAD_REQUEST)
    }
  }

  private ensureAttachedLink(link: LinkAsUser): void {
    if (!link.isAttached) {
      throw new HttpException(LINK_ERROR.NOT_FOUND, HttpStatus.BAD_REQUEST)
    }
  }

  private isLinkExpired(link: LinkAsUser): boolean {
    return !!link.expiresAt && new Date() >= link.expiresAt
  }
}
