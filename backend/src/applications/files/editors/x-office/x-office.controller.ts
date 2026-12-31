import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, Request, Res, StreamableFile, UseGuards } from '@nestjs/common'
import { type FastifyReply } from 'fastify'
import { z } from 'zod'
import { SPACE_OPERATION } from '../../../spaces/constants/spaces.js'
import { OverrideSpacePermission } from '../../../spaces/decorators/space-override-permission.decorator.js'
import { GetSpace } from '../../../spaces/decorators/space.decorator.js'
import { SpaceGuard } from '../../../spaces/guards/space.guard.js'
import { type FastifySpaceRequest } from '../../../spaces/interfaces/space-request.interface.js'
import { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { GetUser } from '../../../users/decorators/user.decorator.js'
import { fileVersionRevisionIdSchema } from '../../versions/dto/file-versions.dto.js'
import { XOfficeEnvironment } from './x-office-environment.decorator.js'
import { XOfficeManager } from './x-office-manager.service.js'
import type { XOfficeReqDto } from './x-office.dtos.js'
import type { FastifyXOfficeRequest, XOfficeUser } from './x-office.interfaces.js'
import { API_X_OFFICE, X_OFFICE_ROUTE } from './x-office.routes.js'

@Controller(API_X_OFFICE)
export class XOfficeController {
  constructor(private readonly filesXOfficeManager: XOfficeManager) {}

  @Get(`${X_OFFICE_ROUTE.SETTINGS}/*`)
  @UseGuards(SpaceGuard)
  xOfficeSettings(
    @Request() req: FastifySpaceRequest,
    @Query('revisionId', { schema: fileVersionRevisionIdSchema.optional() }) revisionId?: string,
    @Query('readOnly', { schema: z.literal('1').optional() }) readOnly?: '1'
  ): Promise<XOfficeReqDto> {
    return this.filesXOfficeManager.getSettings(req.user, req.space, req, revisionId, readOnly === '1')
  }

  @Get(`${X_OFFICE_ROUTE.DOCUMENT}/*`)
  @XOfficeEnvironment()
  xOfficeDocument(@Request() req: FastifyXOfficeRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<StreamableFile> {
    return this.filesXOfficeManager.getDocument(req, res)
  }

  @Post(`${X_OFFICE_ROUTE.CALLBACK}/*`)
  @XOfficeEnvironment()
  @OverrideSpacePermission(SPACE_OPERATION.MODIFY)
  @HttpCode(HttpStatus.OK)
  xOfficeCallBack(@GetUser() user: XOfficeUser, @GetSpace() space: SpaceEnv, @Body('token') token: string) {
    return this.filesXOfficeManager.callBack(user, space, token)
  }
}
