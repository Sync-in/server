import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Head,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  type StreamableFile,
  UseGuards
} from '@nestjs/common'
import type { FastifyReply } from 'fastify'
import { SPACE_OPERATION } from '../../spaces/constants/spaces.js'
import { OverrideSpacePermission } from '../../spaces/decorators/space-override-permission.decorator.js'
import { SkipSpacePermissionsCheck } from '../../spaces/decorators/space-skip-permissions.decorator.js'
import { GetSpace } from '../../spaces/decorators/space.decorator.js'
import { SpaceGuard } from '../../spaces/guards/space.guard.js'
import type { FastifySpaceRequest } from '../../spaces/interfaces/space-request.interface.js'
import type { SpaceEnv } from '../../spaces/models/space-env.model.js'
import { canModifySpaceEnv } from '../../spaces/utils/permissions.js'
import { USER_ROLE } from '../../users/constants/user.js'
import { UserHaveRole } from '../../users/decorators/roles.decorator.js'
import { GetUser } from '../../users/decorators/user.decorator.js'
import { UserRolesGuard } from '../../users/guards/roles.guard.js'
import type { UserModel } from '../../users/models/user.model.js'
import { API_FILES_VERSIONS, FILES_VERSIONS_ROUTE } from './constants/routes.js'
import { fileVersionNameUpdateSchema, fileVersionRevisionIdSchema, fileVersionsLimitSchema } from './dto/file-versions.dto.js'
import type { FileVersionNameUpdate, FileVersionsPage } from './interfaces/file-version-access.interface.js'
import { FilesVersionRestore } from './services/files-version-restore.service.js'
import { FilesVersionStore } from './services/files-version-store.service.js'
import { FilesVersions } from './services/files-versions.service.js'

@Controller(API_FILES_VERSIONS)
@UserHaveRole(USER_ROLE.GUEST)
@UseGuards(UserRolesGuard, SpaceGuard)
export class FilesVersionsController {
  constructor(
    private readonly store: FilesVersionStore,
    private readonly filesVersions: FilesVersions,
    private readonly versionRestore: FilesVersionRestore
  ) {}

  @Get('*')
  async list(
    @GetUser() user: UserModel,
    @GetSpace() space: SpaceEnv,
    @Query('limit', { schema: fileVersionsLimitSchema }) limit = 25,
    @Query('before', { schema: fileVersionRevisionIdSchema.optional() }) before?: string
  ): Promise<FileVersionsPage> {
    return {
      versions: await this.store.listRevisions(user, space, limit, before),
      canRestore: canModifySpaceEnv(space)
    }
  }

  @Head(`${FILES_VERSIONS_ROUTE.DOWNLOAD}/:revisionId/*`)
  head(
    @Req() req: FastifySpaceRequest,
    @Res({ passthrough: true }) res: FastifyReply,
    @Param('revisionId', { schema: fileVersionRevisionIdSchema }) revisionId: string
  ): Promise<StreamableFile> {
    return this.filesVersions.download(req, res, revisionId)
  }

  @Get(`${FILES_VERSIONS_ROUTE.DOWNLOAD}/:revisionId/*`)
  download(
    @Req() req: FastifySpaceRequest,
    @Res({ passthrough: true }) res: FastifyReply,
    @Param('revisionId', { schema: fileVersionRevisionIdSchema }) revisionId: string
  ): Promise<StreamableFile> {
    return this.filesVersions.download(req, res, revisionId)
  }

  @Patch(`${FILES_VERSIONS_ROUTE.NAME}/:revisionId/*`)
  @SkipSpacePermissionsCheck()
  @HttpCode(HttpStatus.NO_CONTENT)
  setRevisionName(
    @GetUser() user: UserModel,
    @GetSpace() space: SpaceEnv,
    @Param('revisionId', { schema: fileVersionRevisionIdSchema }) revisionId: string,
    @Body({ schema: fileVersionNameUpdateSchema }) update: FileVersionNameUpdate
  ): Promise<void> {
    // Metadata edits can release versions for pruning even when the quota is exceeded.
    if (!canModifySpaceEnv(space)) throw new ForbiddenException('You are not allowed to do this action')
    return this.filesVersions.setRevisionName(user, space, revisionId, update.name)
  }

  @Post(`${FILES_VERSIONS_ROUTE.RESTORE}/:revisionId/*`)
  @OverrideSpacePermission(SPACE_OPERATION.MODIFY)
  @HttpCode(HttpStatus.NO_CONTENT)
  restore(
    @GetUser() user: UserModel,
    @GetSpace() space: SpaceEnv,
    @Param('revisionId', { schema: fileVersionRevisionIdSchema }) revisionId: string
  ): Promise<void> {
    return this.versionRestore.restore(user, space, revisionId)
  }
}
