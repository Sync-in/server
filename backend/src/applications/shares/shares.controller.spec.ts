import { Reflector } from '@nestjs/core'
import { Test, TestingModule } from '@nestjs/testing'
import { Cache } from '../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../infrastructure/database/constants.js'
import { FilesQueries } from '../files/core/services/files-queries.service.js'
import { LinksQueries } from '../links/services/links-queries.service.js'
import { NotificationsManager } from '../notifications/services/notifications-manager.service.js'
import { SpacesQueries } from '../spaces/services/spaces-queries.service.js'
import { USER_ROLE } from '../users/constants/user.js'
import { UserHaveRole } from '../users/decorators/roles.decorator.js'
import { UsersQueries } from '../users/services/users-queries.service.js'
import { SharesManager } from './services/shares-manager.service.js'
import { SharesQueries } from './services/shares-queries.service.js'
import { SharesController } from './shares.controller.js'
import { FilesQuotaManager } from '../files/quota/services/files-quota-manager.service.js'

describe(SharesController.name, () => {
  let controller: SharesController

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SharesController],
      providers: [
        { provide: DB_TOKEN_PROVIDER, useValue: {} },
        {
          provide: Cache,
          useValue: {}
        },
        {
          provide: NotificationsManager,
          useValue: {}
        },
        {
          provide: FilesQuotaManager,
          useValue: { updateStorageQuota: vi.fn().mockResolvedValue(undefined) }
        },
        SpacesQueries,
        FilesQueries,
        UsersQueries,
        SharesManager,
        SharesQueries,
        LinksQueries
      ]
    }).compile()

    controller = module.get<SharesController>(SharesController)
  })

  it('should be defined', () => {
    expect(controller).toBeDefined()
  })

  it('requires the administrator role to list external shares', () => {
    expect(new Reflector().get(UserHaveRole, SharesController.prototype.listExternalSharesAsAdmin)).toBe(USER_ROLE.ADMINISTRATOR)
  })
})
