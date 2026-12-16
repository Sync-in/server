import { Controller, Get, HttpCode, HttpStatus, Post, Query, Request, Res, StreamableFile, UseGuards, UseInterceptors } from '@nestjs/common'
import { type FastifyReply } from 'fastify'
import { z } from 'zod'
import { ContextInterceptor } from '../../../../infrastructure/context/interceptors/context.interceptor.js'
import { SPACE_OPERATION } from '../../../spaces/constants/spaces.js'
import { OverrideSpacePermission } from '../../../spaces/decorators/space-override-permission.decorator.js'
import { SpaceGuard } from '../../../spaces/guards/space.guard.js'
import { type FastifySpaceRequest } from '../../../spaces/interfaces/space-request.interface.js'
import { FilesOperations } from '../../operations/services/files-operations.service.js'
import { fileVersionRevisionIdSchema } from '../../versions/dto/file-versions.dto.js'
import { FilesVersions } from '../../versions/services/files-versions.service.js'
import { CollaboraOnlineEnvironment } from './collabora-online-environment.decorator.js'
import { CollaboraOnlineManager } from './collabora-online-manager.service.js'
import { CollaboraOnlineReqDto, CollaboraSaveDocumentDto } from './collabora-online.dtos.js'
import type { CollaboraOnlineCheckFileInfo, FastifyCollaboraOnlineSpaceRequest } from './collabora-online.interface.js'
import { COLLABORA_ONLINE_ROUTE } from './collabora-online.routes.js'

@Controller(COLLABORA_ONLINE_ROUTE.BASE)
export class CollaboraOnlineController {
  constructor(
    private readonly filesMethods: FilesOperations,
    private readonly filesCollaboraOnlineService: CollaboraOnlineManager,
    private readonly versions: FilesVersions
  ) {}

  @Get(`${COLLABORA_ONLINE_ROUTE.SETTINGS}/*`)
  @UseGuards(SpaceGuard)
  @UseInterceptors(ContextInterceptor)
  collaboraOnlineSettings(
    @Request() req: FastifySpaceRequest,
    @Query('revisionId', { schema: fileVersionRevisionIdSchema.optional() }) revisionId?: string,
    @Query('readOnly', { schema: z.literal('1').optional() }) readOnly?: '1'
  ): Promise<CollaboraOnlineReqDto> {
    return this.filesCollaboraOnlineService.getSettings(req.user, req.space, revisionId, readOnly === '1')
  }

  @Get(`${COLLABORA_ONLINE_ROUTE.FILES}/:dbFileHash/${COLLABORA_ONLINE_ROUTE.CONTENTS}`)
  @CollaboraOnlineEnvironment()
  collaboraOnlineGetDocumentContent(
    @Request() req: FastifyCollaboraOnlineSpaceRequest,
    @Res({ passthrough: true }) res: FastifyReply
  ): Promise<StreamableFile> {
    if (req.user.revisionId) return this.versions.download(req, res, req.user.revisionId)
    return this.filesMethods.headOrGet(req, res)
  }

  @Get(`${COLLABORA_ONLINE_ROUTE.FILES}/:dbFileHash`)
  @CollaboraOnlineEnvironment()
  collaboraOnlineGetDocumentInfo(@Request() req: FastifyCollaboraOnlineSpaceRequest): Promise<CollaboraOnlineCheckFileInfo> {
    return this.filesCollaboraOnlineService.checkFileInfo(req)
  }

  @Post(`${COLLABORA_ONLINE_ROUTE.FILES}/:dbFileHash/${COLLABORA_ONLINE_ROUTE.CONTENTS}`)
  @CollaboraOnlineEnvironment()
  @OverrideSpacePermission(SPACE_OPERATION.MODIFY)
  @HttpCode(HttpStatus.OK)
  collaboraOnlineSaveDocument(@Request() req: FastifyCollaboraOnlineSpaceRequest): Promise<CollaboraSaveDocumentDto> {
    return this.filesCollaboraOnlineService.saveDocument(req)
  }

  @Post(`${COLLABORA_ONLINE_ROUTE.FILES}/:dbFileHash`)
  @CollaboraOnlineEnvironment()
  @OverrideSpacePermission(SPACE_OPERATION.MODIFY)
  @HttpCode(HttpStatus.OK)
  collaboraOnlineManageLockOnDocument(
    @Request() req: FastifyCollaboraOnlineSpaceRequest,
    @Res({ passthrough: true }) res: FastifyReply
  ): Promise<void> {
    return this.filesCollaboraOnlineService.manageLock(req, res)
  }
}
