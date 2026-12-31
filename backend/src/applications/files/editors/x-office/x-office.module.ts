import { Module } from '@nestjs/common'
import { XOfficeManager } from './x-office-manager.service.js'
import { XOfficeController } from './x-office.controller.js'
import { XOfficeGuard } from './x-office.guard.js'
import { XOfficeStrategy } from './x-office.strategy.js'

@Module({
  controllers: [XOfficeController],
  providers: [XOfficeManager, XOfficeGuard, XOfficeStrategy]
})
export class XOfficeModule {}
