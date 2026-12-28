import 'reflect-metadata'
import { createCacheKeySlug } from '../../../common/shared.js'
import type { Cache } from '../../../infrastructure/cache/cache.service.js'
import { SharesQueries } from './shares-queries.service.js'

interface CacheMock {
  genSlugKey: ReturnType<typeof vi.fn>
  get: ReturnType<typeof vi.fn>
  keys: ReturnType<typeof vi.fn>
  mdel: ReturnType<typeof vi.fn>
  set: ReturnType<typeof vi.fn>
}

describe(SharesQueries.name, () => {
  let cache: CacheMock
  let service: SharesQueries
  let execute: ReturnType<typeof vi.fn>

  beforeEach(() => {
    cache = {
      genSlugKey: vi.fn(() => 'share-permissions'),
      get: vi.fn().mockResolvedValue(undefined),
      keys: vi.fn(),
      mdel: vi.fn().mockResolvedValue(true),
      set: vi.fn().mockResolvedValue(undefined)
    }
    execute = vi.fn()
    service = new SharesQueries({} as any, cache as unknown as Cache)
    Reflect.set(service, 'sharePermissionsQuery', { execute })
  })

  afterEach(() => vi.restoreAllMocks())

  it('uses the external root selected by the permissions query without another lookup', async () => {
    execute.mockResolvedValue([
      {
        id: '30',
        alias: 'grandchild',
        permissions: 'd:r',
        root: {
          externalPath: '/mnt/archive',
          externalParentShareId: '10'
        }
      }
    ])
    const findHighestParentShare = vi.spyOn(service, 'findHighestParentShare')

    const result = await service.permissions('9007199254740993', 'grandchild')

    expect(execute).toHaveBeenCalledWith({ userId: 9007199254740993n, shareAlias: 'grandchild', isAdmin: 0 })
    expect(findHighestParentShare).not.toHaveBeenCalled()
    expect(result!.root!.externalParentShareId).toBe('10')
    expect(result!.permissions).toBe('d:r')
  })

  it('returns no permissions when the query rejects an unresolved external hierarchy', async () => {
    execute.mockResolvedValue([])
    const findHighestParentShare = vi.spyOn(service, 'findHighestParentShare')

    await expect(service.permissions('7', 'grandchild')).resolves.toBeUndefined()
    expect(findHighestParentShare).not.toHaveBeenCalled()
  })

  it('purges several users with one permission scan and direct deletion of their share lists', async () => {
    vi.spyOn(service['logger'], 'verbose').mockImplementation(() => undefined)
    cache.genSlugKey.mockImplementation((...parts: unknown[]) => createCacheKeySlug(parts))
    const identities = [
      'sharesqueries:shareidentities:42:0',
      'sharesqueries:shareidentities:42:1',
      'sharesqueries:shareidentities:43:0',
      'sharesqueries:shareidentities:43:1'
    ]
    const permissions = [
      'sharesqueries:permissions:42:old-share:0',
      'sharesqueries:permissions:42:new-share:0',
      'sharesqueries:permissions:43:other-share:0'
    ]
    cache.keys.mockResolvedValue([...permissions, 'sharesqueries:permissions:99:new-share:0'])

    await service.clearCachePermissions('*', ['42', '43'])

    expect(cache.keys).toHaveBeenCalledExactlyOnceWith('sharesqueries:permissions:*:*:*')
    expect(cache.mdel).toHaveBeenCalledWith(identities)
    expect(cache.mdel).toHaveBeenCalledWith(permissions)
  })

  it('only purges the requested aliases and users in a batch', async () => {
    vi.spyOn(service['logger'], 'verbose').mockImplementation(() => undefined)
    cache.genSlugKey.mockImplementation((...parts: unknown[]) => createCacheKeySlug(parts))
    const permissions = ['sharesqueries:permissions:42:old-share:0', 'sharesqueries:permissions:43:new-share:0']
    cache.keys.mockResolvedValue([...permissions, 'sharesqueries:permissions:42:other-share:0', 'sharesqueries:permissions:99:new-share:0'])

    await service.clearCachePermissionEntries(['old-share', 'new-share'], ['42', '43'])

    expect(cache.keys).toHaveBeenCalledExactlyOnceWith('sharesqueries:permissions:*:*:*')
    expect(cache.mdel).toHaveBeenCalledExactlyOnceWith(permissions)
  })

  it('skips cache scans when the user list is empty', async () => {
    await service.clearCachePermissions('*', [])

    expect(cache.keys).not.toHaveBeenCalled()
    expect(cache.mdel).not.toHaveBeenCalled()
  })
})
