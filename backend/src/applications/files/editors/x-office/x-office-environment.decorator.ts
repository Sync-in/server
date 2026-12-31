import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common'
import { SpaceGuard } from '../../../spaces/guards/space.guard.js'
import { X_OFFICE_CONTEXT } from './x-office.constants.js'
import { XOfficeGuard } from './x-office.guard.js'

export const XOfficeContext = () => SetMetadata(X_OFFICE_CONTEXT, true)
export const XOfficeEnvironment = () => {
  return applyDecorators(XOfficeContext(), UseGuards(XOfficeGuard, SpaceGuard))
}
