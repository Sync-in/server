import { MySqlDialect } from 'drizzle-orm/mysql-core'
import type { Cache } from '../../../infrastructure/cache/cache.service.js'
import { LinksQueries } from './links-queries.service.js'

describe(LinksQueries.name, () => {
  let service: LinksQueries
  let updateWhere: ReturnType<typeof vi.fn>
  let updateLimit: ReturnType<typeof vi.fn>
  let cacheGet: ReturnType<typeof vi.fn>

  beforeEach(() => {
    updateLimit = vi.fn().mockResolvedValue([{ affectedRows: 1 }])
    updateWhere = vi.fn().mockReturnValue({ limit: updateLimit })
    const set = vi.fn().mockReturnValue({ where: updateWhere })
    const update = vi.fn().mockReturnValue({ set })
    cacheGet = vi.fn()
    service = new LinksQueries(
      { update } as any,
      {
        get: cacheGet,
        genSlugKey: vi.fn((...args: unknown[]) => args.join(':').toLowerCase())
      } as unknown as Cache
    )
  })

  it('atomically consumes an access only while the link is valid and the current counter is below the limit', async () => {
    await expect(service.consumeLinkAccess('uuid-123')).resolves.toBe(true)
    expect(updateLimit).toHaveBeenCalledWith(1)

    const condition = new MySqlDialect().sqlToQuery(updateWhere.mock.calls[0][0])
    expect(condition.sql).toContain('`links`.`uuid` = ?')
    expect(condition.sql).toContain('`links`.`limitAccess` = ?')
    expect(condition.sql).toContain('`links`.`nbAccess` < `links`.`limitAccess`')
    expect(condition.sql).toContain('`links`.`expiresAt` is null')
    expect(condition.sql).toContain('`links`.`expiresAt` > CURRENT_TIMESTAMP')
    expect(condition.params).toEqual(['uuid-123', 0])

    updateLimit.mockResolvedValueOnce([{ affectedRows: 0 }])
    await expect(service.consumeLinkAccess('uuid-123')).resolves.toBe(false)
  })

  it('accepts only the exact opaque UUID value reserved in the case-folded cache key', async () => {
    cacheGet.mockResolvedValue('AbCd')

    await expect(service.isReservedUUID('1', 'AbCd')).resolves.toBe(true)
    await expect(service.isReservedUUID('1', 'abcd')).resolves.toBe(false)
  })
})
