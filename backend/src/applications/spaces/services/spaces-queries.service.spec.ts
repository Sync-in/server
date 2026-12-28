import { createCacheKeySlug } from '../../../common/shared.js'
import type { Cache } from '../../../infrastructure/cache/cache.service.js'
import type { DBSchema } from '../../../infrastructure/database/interfaces/database.interface.js'
import type { FilesQueries } from '../../files/core/services/files-queries.service.js'
import { SpacesQueries } from './spaces-queries.service.js'

describe('SpacesQueries member cache invalidation', () => {
  const cache = {
    keys: vi.fn<Cache['keys']>(),
    mdel: vi.fn<Cache['mdel']>().mockResolvedValue(true),
    genSlugKey: (...args: unknown[]) => createCacheKeySlug(args)
  }
  const queries = new SpacesQueries({} as DBSchema, cache as unknown as Cache, {} as FilesQueries)

  beforeEach(() => {
    cache.keys.mockReset()
    cache.mdel.mockClear()
  })

  it('scans once for space permissions and once for the affected member lists', async () => {
    cache.keys.mockImplementation(async (pattern) =>
      pattern.startsWith('spacesqueries:permissions:')
        ? ['spacesqueries:permissions:1:team:root', 'spacesqueries:permissions:4:team:~null']
        : ['spacesqueries:spaces:1:true', 'spacesqueries:spaces:2:true:5', 'spacesqueries:spaces:4:true']
    )

    await queries.clearSpaceMemberCaches('team', ['1', '2'], true)

    expect(cache.keys).toHaveBeenCalledTimes(2)
    expect(cache.keys).toHaveBeenCalledWith('spacesqueries:permissions:*:team:*')
    expect(cache.keys).toHaveBeenCalledWith('spacesqueries:spaces:*:*')
    expect(new Set(cache.mdel.mock.calls.flatMap(([keys]) => keys))).toEqual(
      new Set([
        'spacesqueries:permissions:1:team:root',
        'spacesqueries:permissions:4:team:~null',
        'spacesqueries:spaces:1:true',
        'spacesqueries:spaces:2:true:5',
        'spacesqueries:spaces:1',
        'spacesqueries:spaces:2',
        'spacesqueries:spaceidentities:1',
        'spacesqueries:spaceidentities:2'
      ])
    )
  })

  it('invalidates all aliases for a removed guest while preserving permissions of other users', async () => {
    cache.keys.mockImplementation(async (pattern) =>
      pattern.startsWith('spacesqueries:permissions:')
        ? ['spacesqueries:permissions:1:team:~null', 'spacesqueries:permissions:1:old-team:root', 'spacesqueries:permissions:4:team:~null']
        : ['spacesqueries:spaces:1:true', 'spacesqueries:spaces:4:true']
    )

    await queries.clearSpaceMemberCaches('*', ['1'])

    expect(cache.keys).toHaveBeenCalledTimes(2)
    expect(cache.keys).toHaveBeenCalledWith('spacesqueries:permissions:1:*:*')
    expect(cache.keys).toHaveBeenCalledWith('spacesqueries:spaces:1:*')
    expect(new Set(cache.mdel.mock.calls.flatMap(([keys]) => keys))).toEqual(
      new Set([
        'spacesqueries:permissions:1:team:~null',
        'spacesqueries:permissions:1:old-team:root',
        'spacesqueries:spaces:1:true',
        'spacesqueries:spaces:1',
        'spacesqueries:spaceidentities:1'
      ])
    )
  })
})
