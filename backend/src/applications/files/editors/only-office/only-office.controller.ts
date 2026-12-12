import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Request,
  Res,
  StreamableFile,
  UseGuards,
  UseInterceptors
} from '@nestjs/common'
import { type FastifyReply } from 'fastify'
import { z } from 'zod'
import { ContextInterceptor } from '../../../../infrastructure/context/interceptors/context.interceptor.js'
import { SPACE_OPERATION } from '../../../spaces/constants/spaces.js'
import { OverrideSpacePermission } from '../../../spaces/decorators/space-override-permission.decorator.js'
import { GetSpace } from '../../../spaces/decorators/space.decorator.js'
import { SpaceGuard } from '../../../spaces/guards/space.guard.js'
import { type FastifySpaceRequest } from '../../../spaces/interfaces/space-request.interface.js'
import { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { GetUser } from '../../../users/decorators/user.decorator.js'
import { fileVersionRevisionIdSchema } from '../../versions/dto/file-versions.dto.js'
import { OnlyOfficeEnvironment } from './only-office-environment.decorator.js'
import { OnlyOfficeManager } from './only-office-manager.service.js'
import type { OnlyOfficeReqDto } from './only-office.dtos.js'
import type { FastifyOnlyOfficeRequest, OnlyOfficeUser } from './only-office.interfaces.js'
import { API_ONLY_OFFICE, ONLY_OFFICE_ROUTE } from './only-office.routes.js'

@Controller(API_ONLY_OFFICE)
export class OnlyOfficeController {
  constructor(private readonly filesOnlyOfficeManager: OnlyOfficeManager) {}

  @Get(`${ONLY_OFFICE_ROUTE.SETTINGS}/*`)
  @UseGuards(SpaceGuard)
  @UseInterceptors(ContextInterceptor)
  onlyOfficeSettings(
    @Request() req: FastifySpaceRequest,
    @Query('revisionId', { schema: fileVersionRevisionIdSchema.optional() }) revisionId?: string,
    @Query('readOnly', { schema: z.literal('1').optional() }) readOnly?: '1'
  ): Promise<OnlyOfficeReqDto> {
    return this.filesOnlyOfficeManager.getSettings(req.user, req.space, req, revisionId, readOnly === '1')
  }

  @Get(`${ONLY_OFFICE_ROUTE.DOCUMENT}/*`)
  @OnlyOfficeEnvironment()
  onlyOfficeDocument(@Request() req: FastifyOnlyOfficeRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<StreamableFile> {
    return this.filesOnlyOfficeManager.getDocument(req, res)
  }

  @Post(`${ONLY_OFFICE_ROUTE.CALLBACK}/*`)
  @OnlyOfficeEnvironment()
  @OverrideSpacePermission(SPACE_OPERATION.MODIFY)
  @HttpCode(HttpStatus.OK)
  onlyOfficeCallBack(@GetUser() user: OnlyOfficeUser, @GetSpace() space: SpaceEnv, @Body('token') token: string) {
    return this.filesOnlyOfficeManager.callBack(user, space, token)
  }
}
