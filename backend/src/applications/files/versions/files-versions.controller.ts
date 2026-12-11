import {
  Body,
  Controller,
  Delete,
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
import { USER_ROLE } from '../../users/constants/user.js'
import { UserHaveRole } from '../../users/decorators/roles.decorator.js'
import { GetUser } from '../../users/decorators/user.decorator.js'
import { UserRolesGuard } from '../../users/guards/roles.guard.js'
import type { UserModel } from '../../users/models/user.model.js'
import { API_FILES_VERSIONS, FILES_VERSIONS_ROUTE } from './constants/routes.js'
import {
  fileVersionNameUpdateSchema,
  fileVersionRestoreCopySchema,
  fileVersionRevisionIdSchema,
  fileVersionsLimitSchema
} from './dto/file-versions.dto.js'
import type { FileVersionNameUpdate, FileVersionsPage } from './interfaces/file-version-access.interface.js'
import { FilesVersionRestore } from './services/files-version-restore.service.js'
import { FilesVersions } from './services/files-versions.service.js'

@Controller(API_FILES_VERSIONS)
@UserHaveRole(USER_ROLE.GUEST)
@UseGuards(UserRolesGuard, SpaceGuard)
export class FilesVersionsController {
  constructor(
    private readonly filesVersions: FilesVersions,
    private readonly versionRestore: FilesVersionRestore
  ) {}

  @Get('*')
  list(
    @GetUser() user: UserModel,
    @GetSpace() space: SpaceEnv,
    @Query('limit', { schema: fileVersionsLimitSchema }) limit = 25,
    @Query('before', { schema: fileVersionRevisionIdSchema.optional() }) before?: string
  ): Promise<FileVersionsPage> {
    return this.filesVersions.listRevisions(user, space, limit, before)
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

  @Post(`${FILES_VERSIONS_ROUTE.RESTORE_COPY}/:revisionId/*`)
  @SkipSpacePermissionsCheck()
  restoreCopy(
    @GetUser() user: UserModel,
    @GetSpace() space: SpaceEnv,
    @Param('revisionId', { schema: fileVersionRevisionIdSchema }) revisionId: string,
    @Body({ schema: fileVersionRestoreCopySchema }) copy: { name: string }
  ): Promise<{ path: string }> {
    return this.versionRestore.restoreCopy(user, space, revisionId, copy.name)
  }

  @Delete(`${FILES_VERSIONS_ROUTE.DELETE}/:revisionId/*`)
  @SkipSpacePermissionsCheck()
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteRevision(
    @GetUser() user: UserModel,
    @GetSpace() space: SpaceEnv,
    @Param('revisionId', { schema: fileVersionRevisionIdSchema }) revisionId: string
  ): Promise<void> {
    return this.filesVersions.deleteRevision(user, space, revisionId)
  }

  @Delete(`${FILES_VERSIONS_ROUTE.DELETE_ALL}/:expectedRevisionId/*`)
  @SkipSpacePermissionsCheck()
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteAllRevisions(
    @GetUser() user: UserModel,
    @GetSpace() space: SpaceEnv,
    @Param('expectedRevisionId', { schema: fileVersionRevisionIdSchema }) expectedRevisionId: string
  ): Promise<void> {
    return this.filesVersions.deleteAllRevisions(user, space, expectedRevisionId)
  }
}
