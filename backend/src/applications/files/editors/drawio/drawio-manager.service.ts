import { HttpException, HttpStatus, Injectable } from '@nestjs/common'
import path from 'node:path'
import { configuration } from '../../../../configuration/config.environment.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { isPathExists, isPathIsDir } from '../../core/utils/files.js'
import { DRAWIO_INTERNAL_URI, DRAWIO_SUPPORTED_EXTENSIONS } from './drawio.constants.js'
import type { DrawioSettingsDto } from './drawio.dtos.js'

@Injectable()
export class DrawioManager {
  async getSettings(space: SpaceEnv): Promise<DrawioSettingsDto> {
    if (!(await isPathExists(space.realPath))) {
      throw new HttpException('Diagram not found', HttpStatus.NOT_FOUND)
    }
    if (await isPathIsDir(space.realPath)) {
      throw new HttpException('Diagram must be a file', HttpStatus.BAD_REQUEST)
    }
    const extension = path.extname(space.realPath).slice(1).toLowerCase()
    if (!DRAWIO_SUPPORTED_EXTENSIONS.has(extension)) {
      throw new HttpException('Diagram format not supported', HttpStatus.BAD_REQUEST)
    }

    return {
      documentServerUrl:
        configuration.applications.files.editors.drawio.externalServer || new URL(DRAWIO_INTERNAL_URI, configuration.server.publicUrl).toString()
    }
  }
}
