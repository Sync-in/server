import { Test, TestingModule } from '@nestjs/testing'
import { FilesQuotaManager } from './files-quota-manager.service.js'
import { SPACE_REPOSITORY, SPACE_SHARES } from '../../../spaces/constants/spaces.js'
import { SpacesQueries } from '../../../spaces/services/spaces-queries.service.js'
import { USER_PERMISSION, USER_ROLE } from '../../../users/constants/user.js'
import { UserModel } from '../../../users/models/user.model.js'
import { UsersQueries } from '../../../users/services/users-queries.service.js'
import { SharesQueries } from '../../../shares/services/shares-queries.service.js'
import { CACHE_QUOTA_TTL } from '../../core/constants/cache.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import { genQuotaCacheKey } from '../utils/quota.js'
import { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { SpaceModel } from '../../../spaces/models/space.model.js'
import * as filesUtils from '../../core/utils/files.js'
import { Mock, MockInstance } from 'vitest'

describe(FilesQuotaManager.name, () => {
  let service: FilesQuotaManager
  let spacesQueries: {
    cache: {
      get: Mock
      set: Mock
      del: Mock
      keys: Mock
    }
    spacesQuotaPaths: Mock
    updateSpace: Mock
  }
  let usersQueries: {
    selectUsers: Mock
    updateUserOrGuest: Mock
  }
  let sharesQueries: {
    cache: {
      set: Mock
    }
    sharesQuotaExternalPaths: Mock
    updateShare: Mock
  }
  let isPathExistsSpy: MockInstance<typeof filesUtils.isPathExists>
  let dirSizeSpy: MockInstance<typeof filesUtils.dirSize>

  beforeEach(async () => {
    spacesQueries = {
      cache: {
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockResolvedValue(true),
        del: vi.fn().mockResolvedValue(true),
        keys: vi.fn().mockResolvedValue([])
      },
      spacesQuotaPaths: vi.fn().mockResolvedValue([]),
      updateSpace: vi.fn().mockResolvedValue(true)
    }
    usersQueries = {
      selectUsers: vi.fn().mockResolvedValue([]),
      updateUserOrGuest: vi.fn().mockResolvedValue(true)
    }
    sharesQueries = {
      cache: {
        set: vi.fn().mockResolvedValue(true)
      },
      sharesQuotaExternalPaths: vi.fn().mockResolvedValue([]),
      updateShare: vi.fn().mockResolvedValue(true)
    }
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FilesQuotaManager,
        { provide: SpacesQueries, useValue: spacesQueries },
        { provide: UsersQueries, useValue: usersQueries },
        { provide: SharesQueries, useValue: sharesQueries }
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<FilesQuotaManager>(FilesQuotaManager)
    isPathExistsSpy = vi.spyOn(filesUtils, 'isPathExists').mockResolvedValue(true)
    dirSizeSpy = vi.spyOn(filesUtils, 'dirSize').mockResolvedValue([0, {}])
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('should be defined', () => {
    expect(service).toBeDefined()
  })

  it('should skip quota update when the space is a shares list', async () => {
    const user = new UserModel({ id: '3', login: 'john', role: USER_ROLE.USER, permissions: USER_PERMISSION.SHARES })
    const space = new SpaceEnv(SPACE_SHARES, null, false)
    space.setup(user, SPACE_REPOSITORY.SHARES, null, [], [SPACE_REPOSITORY.SHARES])

    await service.setQuotaExceeded(user, space)

    expect(spacesQueries.cache.get).not.toHaveBeenCalled()
  })

  it('should set quota from cache when available', async () => {
    const user = { id: '3' } as any
    const space = { id: '10', alias: 'project', inSharesList: false, inPersonalSpace: false, inSharesRepository: false } as any
    const cachedQuota = { storageUsage: 12, storageQuota: 10 }
    spacesQueries.cache.get.mockResolvedValueOnce(cachedQuota)

    await service.setQuotaExceeded(user, space)

    expect(spacesQueries.cache.get).toHaveBeenCalledWith(genQuotaCacheKey('10', FILE_REPOSITORY.SPACE))
    expect(space.storageUsage).toBe(12)
    expect(space.storageQuota).toBe(10)
    expect(space.quotaIsExceeded).toBe(true)
  })

  it.each([0, null])('should treat a cached quota of %s as unlimited', async (storageQuota) => {
    const user = { id: '3' } as any
    const space = { id: '10', alias: 'project', inSharesList: false, inPersonalSpace: false, inSharesRepository: false } as any
    spacesQueries.cache.get.mockResolvedValueOnce({ storageUsage: 12, storageQuota })

    await service.setQuotaExceeded(user, space)

    expect(space.storageQuota).toBe(storageQuota)
    expect(space.quotaIsExceeded).toBe(false)
  })

  it('should compute personal quota when cache is missing', async () => {
    const user = { id: '7' } as any
    const space = { id: '', alias: 'personal', inSharesList: false, inPersonalSpace: true, inSharesRepository: false } as any
    const personalQuota = { storageUsage: 20, storageQuota: 100 }
    const spy = vi.spyOn(service, 'updatePersonalSpacesQuota').mockResolvedValueOnce(personalQuota)

    await service.setQuotaExceeded(user, space)

    expect(spy).toHaveBeenCalledWith('7')
    expect(space.storageUsage).toBe(20)
    expect(space.storageQuota).toBe(100)
    expect(space.quotaIsExceeded).toBe(false)
  })

  it('should dispatch storage usage updates by repository type and clean cache keys', async () => {
    spacesQueries.cache.keys.mockResolvedValueOnce([
      'event-update-quota-user-1',
      'event-update-quota-user-9007199254740993',
      'event-update-quota-space-9007199254740993',
      'event-update-quota-share-3',
      'event-update-quota-unknown-4'
    ])
    const userSpy = vi.spyOn(service, 'updatePersonalSpacesQuota').mockResolvedValueOnce(undefined as never)
    const spaceSpy = vi.spyOn(service, 'updateSpacesQuota').mockResolvedValueOnce(undefined as never)
    const shareSpy = vi.spyOn(service, 'updateSharesExternalPathQuota').mockResolvedValueOnce(undefined as never)

    await service.updateStorageUsageEntries()

    expect(userSpy).toHaveBeenNthCalledWith(1, '1')
    expect(userSpy).toHaveBeenNthCalledWith(2, '9007199254740993')
    expect(userSpy).toHaveBeenCalledTimes(2)
    expect(spaceSpy).toHaveBeenCalledWith('9007199254740993')
    expect(shareSpy).toHaveBeenCalledWith('3')
    expect(spacesQueries.cache.del).toHaveBeenCalledTimes(5)
    expect(spacesQueries.cache.del).toHaveBeenCalledWith('event-update-quota-user-1')
    expect(spacesQueries.cache.del).toHaveBeenCalledWith('event-update-quota-user-9007199254740993')
    expect(spacesQueries.cache.del).toHaveBeenCalledWith('event-update-quota-space-9007199254740993')
    expect(spacesQueries.cache.del).toHaveBeenCalledWith('event-update-quota-share-3')
    expect(spacesQueries.cache.del).toHaveBeenCalledWith('event-update-quota-unknown-4')
  })

  it('should update cached storage quota when current usage is already cached', async () => {
    spacesQueries.cache.get.mockResolvedValueOnce({ storageUsage: 55, storageQuota: 80 })

    await service.updateStorageQuota('9', FILE_REPOSITORY.SPACE, 100)

    expect(spacesQueries.cache.set).toHaveBeenCalledWith(
      genQuotaCacheKey('9', FILE_REPOSITORY.SPACE),
      { storageUsage: 55, storageQuota: 100 },
      CACHE_QUOTA_TTL
    )
  })

  it('should enqueue a quota update event when cached usage is missing', async () => {
    spacesQueries.cache.get.mockResolvedValueOnce(null)

    await service.updateStorageQuota('9', FILE_REPOSITORY.SPACE, 100)

    expect(spacesQueries.cache.set).toHaveBeenCalledWith(genQuotaCacheKey('9', FILE_REPOSITORY.SPACE, true), true, CACHE_QUOTA_TTL)
  })

  it('should compute personal quota from filesystem and return it for a specific user', async () => {
    usersQueries.selectUsers.mockResolvedValueOnce([{ id: '5', login: 'john', storageUsage: 2, storageQuota: 50 }])
    dirSizeSpy.mockResolvedValueOnce([42, {}])

    const quota = await service.updatePersonalSpacesQuota('5')

    expect(isPathExistsSpy).toHaveBeenCalled()
    expect(quota).toEqual({ storageUsage: 42, storageQuota: 50 })
    expect(spacesQueries.cache.set).toHaveBeenCalledWith(genQuotaCacheKey('5', FILE_REPOSITORY.USER), quota, CACHE_QUOTA_TTL)
    expect(usersQueries.updateUserOrGuest).toHaveBeenCalledWith('5', { storageUsage: 42 })
  })

  it('should compute space quota from home path and external paths', async () => {
    spacesQueries.spacesQuotaPaths.mockResolvedValueOnce([
      { id: '8', alias: 'engineering', storageUsage: 1, storageQuota: 500, externalPaths: ['/mnt/ext-space', null] }
    ])
    dirSizeSpy.mockResolvedValueOnce([30, {}]).mockResolvedValueOnce([5, {}])

    const quota = await service.updateSpacesQuota('8')

    expect(isPathExistsSpy).toHaveBeenCalledWith(SpaceModel.getHomePath('engineering'))
    expect(quota).toEqual({ storageUsage: 35, storageQuota: 500 })
    expect(spacesQueries.cache.set).toHaveBeenCalledWith(genQuotaCacheKey('8', FILE_REPOSITORY.SPACE), quota, CACHE_QUOTA_TTL)
    expect(spacesQueries.updateSpace).toHaveBeenCalledWith('8', { storageUsage: 35 })
  })

  it('should compute share external path quota and persist usage change', async () => {
    sharesQueries.sharesQuotaExternalPaths.mockResolvedValueOnce([
      { id: '12', alias: 'share-1', externalPath: '/mnt/share', storageUsage: 2, storageQuota: 10 }
    ])
    dirSizeSpy.mockResolvedValueOnce([7, {}])

    const quota = await service.updateSharesExternalPathQuota('12')

    expect(isPathExistsSpy).toHaveBeenCalledWith('/mnt/share')
    expect(quota).toEqual({ storageUsage: 7, storageQuota: 10 })
    expect(sharesQueries.cache.set).toHaveBeenCalledWith(genQuotaCacheKey('12', FILE_REPOSITORY.SHARE), quota, CACHE_QUOTA_TTL)
    expect(sharesQueries.updateShare).toHaveBeenCalledWith('12', { storageUsage: 7 })
  })
})
