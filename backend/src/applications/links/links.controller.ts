import { Body, Controller, Get, Header, HttpCode, HttpStatus, Param, Post, Req, Res, StreamableFile, UseGuards } from '@nestjs/common'
import { Throttle } from '@nestjs/throttler'
import type { FastifyReply } from 'fastify'
import { AuthManager } from '../../authentication/auth.service.js'
import { AuthLinkLogout, AuthTokenOptional } from '../../authentication/decorators/auth-token-optional.decorator.js'
import { AuthRateLimitGuard } from '../../authentication/guards/auth-rate-limit.guard.js'
import type { AuthLinkResponse } from '../../authentication/interfaces/auth-link.interface.js'
import type { FastifyAuthenticatedRequest } from '../../authentication/interfaces/auth-request.interface.js'
import { AvailabilitySkip } from '../../infrastructure/availability/availability.decorator.js'
import { type UserPasswordDto, userPasswordSchema } from '../users/dto/user-properties.dto.js'
import { LINK_PUBLIC_GET_RATE_LIMIT_OPTIONS } from './constants/links.js'
import { PUBLIC_LINKS_ROUTE } from './constants/routes.js'
import { publicLinkUuidParameterSchema } from './schemas/links-validation.schema.js'
import { LinksManager } from './services/links-manager.service.js'

@Controller(PUBLIC_LINKS_ROUTE.BASE)
@AuthTokenOptional()
export class LinksController {
  constructor(
    private readonly linksManager: LinksManager,
    private readonly authManager: AuthManager
  ) {}

  @Get(`${PUBLIC_LINKS_ROUTE.VALIDATION}/:uuid`)
  @Throttle({ default: LINK_PUBLIC_GET_RATE_LIMIT_OPTIONS })
  @UseGuards(AuthRateLimitGuard)
  linkValidation(@Param('uuid', { schema: publicLinkUuidParameterSchema }) uuid: string, @Req() req: FastifyAuthenticatedRequest) {
    return this.linksManager.linkValidation(uuid, req)
  }

  @Get(`${PUBLIC_LINKS_ROUTE.ACCESS}/:uuid`)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: LINK_PUBLIC_GET_RATE_LIMIT_OPTIONS })
  @UseGuards(AuthRateLimitGuard)
  linkAccess(
    @Param('uuid', { schema: publicLinkUuidParameterSchema }) uuid: string,
    @Req() req: FastifyAuthenticatedRequest,
    @Res({ passthrough: true }) res: FastifyReply
  ): Promise<AuthLinkResponse> {
    return this.linksManager.linkAccess(uuid, req, res)
  }

  @Get(`${PUBLIC_LINKS_ROUTE.DOWNLOAD}/:uuid`)
  @Throttle({ default: LINK_PUBLIC_GET_RATE_LIMIT_OPTIONS })
  @UseGuards(AuthRateLimitGuard)
  linkDownload(
    @Param('uuid', { schema: publicLinkUuidParameterSchema }) uuid: string,
    @Req() req: FastifyAuthenticatedRequest,
    @Res({ passthrough: true }) res: FastifyReply
  ): Promise<StreamableFile> {
    return this.linksManager.linkDownload(uuid, req, res)
  }

  @Post(`${PUBLIC_LINKS_ROUTE.AUTH}/:uuid`)
  @Header('Cache-Control', 'no-store')
  @UseGuards(AuthRateLimitGuard)
  linkAuthentication(
    @Param('uuid', { schema: publicLinkUuidParameterSchema }) uuid: string,
    @Body({ schema: userPasswordSchema }) linkPasswordDto: UserPasswordDto,
    @Req() req: FastifyAuthenticatedRequest,
    @Res({ passthrough: true }) res: FastifyReply
  ): Promise<AuthLinkResponse> {
    return this.linksManager.linkAuthentication(uuid, linkPasswordDto, req, res)
  }

  @Post(`${PUBLIC_LINKS_ROUTE.LOGOUT}/:uuid`)
  @HttpCode(HttpStatus.NO_CONTENT)
  @AuthLinkLogout()
  // Cookie validation and removal work without the database or cache.
  @AvailabilitySkip()
  linkLogout(@Req() req: FastifyAuthenticatedRequest, @Res({ passthrough: true }) res: FastifyReply): void {
    this.authManager.clearLinkCookie(req.linkSession, res)
  }
}
