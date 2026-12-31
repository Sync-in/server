import { Controller, Get, Request, UseGuards } from '@nestjs/common'
import { SpaceGuard } from '../../../spaces/guards/space.guard.js'
import type { FastifySpaceRequest } from '../../../spaces/interfaces/space-request.interface.js'
import { DrawioManager } from './drawio-manager.service.js'
import type { DrawioSettingsDto } from './drawio.dtos.js'
import { DRAWIO_ROUTE } from './drawio.routes.js'

@Controller(DRAWIO_ROUTE.BASE)
@UseGuards(SpaceGuard)
export class DrawioController {
  constructor(private readonly drawioManager: DrawioManager) {}

  @Get(`${DRAWIO_ROUTE.DRAWIO}/${DRAWIO_ROUTE.SETTINGS}/*`)
  settings(@Request() req: FastifySpaceRequest): Promise<DrawioSettingsDto> {
    return this.drawioManager.getSettings(req.space)
  }
}
