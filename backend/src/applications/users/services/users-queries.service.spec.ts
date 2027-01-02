import { Logger } from '@nestjs/common'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { CACHE_AUTH_WEBDAV_PREFIX } from '../../../authentication/constants/cache.js'
import { createCacheKeySlug } from '../../../common/shared.js'
import type { Cache } from '../../../infrastructure/cache/cache.service.js'
import { DB_SEARCH_COLLATION } from '../../../infrastructure/database/constants.js'
import type { DBSchema } from '../../../infrastructure/database/interfaces/database.interface.js'
import { USER_GROUP_ROLE, USER_ROLE } from '../constants/user.js'
import { searchMembersSchema } from '../dto/search-members.dto.js'
import { UsersQueries } from './users-queries.service.js'

Logger.overrideLogger(['fatal'])

describe(`${UsersQueries.name}.addGroupMembers`, () => {
  it('checks roles before inserting the memberships and invalidates only the added members', async () => {
    const values = vi.fn().mockResolvedValue(undefined)
    const where = vi.fn().mockResolvedValue([{ id: '3' }])
    const db = {
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where }) }),
      insert: vi.fn().mockReturnValue({ values })
    } as unknown as DBSchema
    const usersQueries = new UsersQueries(db, {} as Cache)
    const clearWhiteListCaches = vi.spyOn(usersQueries, 'clearWhiteListCaches').mockResolvedValue(undefined)
    const clearPermissions = vi.spyOn(usersQueries, 'clearSpaceAndSharePermissions').mockResolvedValue(undefined)

    await expect(usersQueries.addGroupMembers('4', ['3', '2'], USER_ROLE.USER)).resolves.toBe(true)

    expect(new MySqlDialect().sqlToQuery(where.mock.calls[0][0]).params).toEqual([3n, 2n, USER_ROLE.USER])
    expect(values).toHaveBeenCalledExactlyOnceWith([{ userId: '3', groupId: '4', role: USER_GROUP_ROLE.MEMBER }])
    expect(clearWhiteListCaches).toHaveBeenCalledExactlyOnceWith(['3'])
    expect(clearPermissions).toHaveBeenCalledExactlyOnceWith(['3'])
    expect(clearWhiteListCaches.mock.invocationCallOrder[0]).toBeGreaterThan(values.mock.invocationCallOrder[0]!)
    expect(clearPermissions.mock.invocationCallOrder[0]).toBeGreaterThan(values.mock.invocationCallOrder[0]!)
  })
})

describe(`${UsersQueries.name}.searchUsersOrGroups`, () => {
  it('uses the accent-insensitive collation only for member search predicates', async () => {
    const limit = vi.fn().mockResolvedValue([])
    const where = vi.fn().mockReturnValue({ limit })
    const db = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({ where })
      })
    } as unknown as DBSchema

    await new UsersQueries(db, {} as Cache).searchUsersOrGroups(searchMembersSchema.parse({ search: 'jose' }))

    const dialect = new MySqlDialect()
    const usersPredicate = dialect.sqlToQuery(where.mock.calls[0][0])
    const groupsPredicate = dialect.sqlToQuery(where.mock.calls[1][0])
    expect(usersPredicate.sql.match(new RegExp(`COLLATE ${DB_SEARCH_COLLATION}`, 'g'))).toHaveLength(1)
    expect(groupsPredicate.sql.match(new RegExp(`COLLATE ${DB_SEARCH_COLLATION}`, 'g'))).toHaveLength(2)
    expect(usersPredicate.params).toContain('%jose%')
    expect(groupsPredicate.params).toEqual(expect.arrayContaining(['%jose%']))
  })
})

describe(`${UsersQueries.name}.from`, () => {
  it.each([
    { userId: null, loginOrEmail: ' alice', params: { loginOrEmail: 'alice' } },
    { userId: '9007199254740993', loginOrEmail: undefined, params: { userId: 9007199254740993n } }
  ])('binds exact search parameters for $params', async ({ userId, loginOrEmail, params }) => {
    const execute = vi.fn().mockResolvedValue([])
    const query = {
      from: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      groupBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      prepare: vi.fn().mockReturnValue({ execute })
    }
    const db = { select: vi.fn().mockReturnValue(query) } as unknown as DBSchema
    const usersQueries = new UsersQueries(db, {} as Cache)

    await usersQueries.from(userId, loginOrEmail)

    expect(execute).toHaveBeenCalledWith(params)
  })
})

describe(`${UsersQueries.name} access caches`, () => {
  const cacheWithKeys = (storedKeys: string[]) => ({
    genSlugKey: (...args: unknown[]) => createCacheKeySlug(args),
    keys: vi.fn(async (pattern: string) => storedKeys.filter((key) => key.startsWith(pattern.slice(0, -1)))),
    mdel: vi.fn<Cache['mdel']>().mockResolvedValue(true)
  })

  it('scans each whitelist once for a group and deletes only its members’ keys', async () => {
    const memberKeys = ['usersqueries:userswhitelist:42', 'usersqueries:userswhitelist:42:2', 'usersqueries:groupswhitelist:100:true']
    const cache = cacheWithKeys([...memberKeys, 'usersqueries:userswhitelist:420', 'usersqueries:groupswhitelist:101'])
    const usersQueries = new UsersQueries({} as DBSchema, cache as unknown as Cache)

    await usersQueries.clearWhiteListCaches(Array.from({ length: 100 }, (_, index) => String(index + 1)))

    expect(cache.keys).toHaveBeenCalledTimes(2)
    expect(cache.keys).toHaveBeenCalledWith('usersqueries:userswhitelist:*')
    expect(cache.keys).toHaveBeenCalledWith('usersqueries:groupswhitelist:*')
    expect(cache.mdel).toHaveBeenCalledExactlyOnceWith(memberKeys)
  })

  it('clears permissions and resource lists after granting a user group access', async () => {
    const userKeys = [
      'spacesqueries:permissions:42:team:~null',
      'spacesqueries:spaceidentities:42',
      'spacesqueries:spaces:42',
      'spacesqueries:spaces:42:true',
      'sharesqueries:permissions:42:docs:0',
      'sharesqueries:shareidentities:42:0',
      'sharesqueries:shareidentities:42:1'
    ]
    const cache = cacheWithKeys([...userKeys, 'spacesqueries:spaces:43', 'sharesqueries:permissions:43:docs:0'])
    const usersQueries = new UsersQueries({} as DBSchema, cache as unknown as Cache)

    await usersQueries.clearSpaceAndSharePermissions(['42'])

    expect(cache.keys).toHaveBeenCalledTimes(3)
    expect(cache.mdel.mock.calls.flatMap(([keys]) => keys).sort()).toEqual(userKeys.sort())
  })
})

describe(`${UsersQueries.name}.WebDAVAuthCache`, () => {
  it('clears only cached WebDAV authentications belonging to the targeted users', async () => {
    const cache = {
      keys: vi
        .fn()
        .mockResolvedValue([
          `${CACHE_AUTH_WEBDAV_PREFIX}-matching`,
          `${CACHE_AUTH_WEBDAV_PREFIX}-other`,
          `${CACHE_AUTH_WEBDAV_PREFIX}-second-match`,
          `${CACHE_AUTH_WEBDAV_PREFIX}-missing`
        ]),
      get: vi
        .fn()
        .mockResolvedValueOnce({ id: '42' })
        .mockResolvedValueOnce({ id: '43' })
        .mockResolvedValueOnce({ id: '44' })
        .mockResolvedValueOnce(null),
      mdel: vi.fn().mockResolvedValue(true)
    } as unknown as Cache
    const usersQueries = new UsersQueries({} as DBSchema, cache)

    await usersQueries.clearWebDAVAuthCache(['42', '44'])

    expect(cache.keys).toHaveBeenCalledWith(`${CACHE_AUTH_WEBDAV_PREFIX}-*`)
    expect(cache.mdel).toHaveBeenCalledWith([`${CACHE_AUTH_WEBDAV_PREFIX}-matching`, `${CACHE_AUTH_WEBDAV_PREFIX}-second-match`])
  })

  it('invalidates WebDAV authentication after an auth-sensitive user update', async () => {
    const where = vi.fn().mockResolvedValue([{ affectedRows: 1 }])
    const set = vi.fn().mockReturnValue({ where })
    const db = { update: vi.fn().mockReturnValue({ set }) } as unknown as DBSchema
    const usersQueries = new UsersQueries(db, {} as Cache)
    const clearWebDAVAuthCache = vi.spyOn(usersQueries, 'clearWebDAVAuthCache').mockResolvedValue(undefined)

    await expect(usersQueries.updateUserOrGuest('42', { password: 'hash' })).resolves.toBe(true)
    await expect(usersQueries.updateUserOrGuest('42', { language: 'fr' })).resolves.toBe(true)

    expect(clearWebDAVAuthCache).toHaveBeenCalledTimes(1)
    expect(clearWebDAVAuthCache).toHaveBeenCalledWith('42')
  })
})

describe(`${UsersQueries.name}.updateUserPreferences`, () => {
  it('persists a change to the single-click preference', async () => {
    const forUpdate = vi.fn().mockResolvedValue([{ preferences: {} }])
    const selectWhere = vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ for: forUpdate }) })
    const select = vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: selectWhere }) })
    const updateWhere = vi.fn().mockResolvedValue([{ affectedRows: 1 }])
    const set = vi.fn().mockReturnValue({ where: updateWhere })
    const transaction = vi.fn(async (callback: (tx: object) => unknown) => callback({ select, update: vi.fn().mockReturnValue({ set }) }))
    const usersQueries = new UsersQueries({ transaction } as unknown as DBSchema, {} as Cache)

    await expect(usersQueries.updateUserPreferences('42', { singleClickNavigation: true })).resolves.toEqual(
      expect.objectContaining({ singleClickNavigation: true })
    )

    expect(set).toHaveBeenCalledWith({ preferences: expect.objectContaining({ singleClickNavigation: true }) })
  })

  it('does not write the default single-click preference when it is unchanged', async () => {
    const forUpdate = vi.fn().mockResolvedValue([{ preferences: {} }])
    const selectWhere = vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ for: forUpdate }) })
    const select = vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: selectWhere }) })
    const update = vi.fn()
    const transaction = vi.fn(async (callback: (tx: object) => unknown) => callback({ select, update }))
    const usersQueries = new UsersQueries({ transaction } as unknown as DBSchema, {} as Cache)

    await expect(usersQueries.updateUserPreferences('42', { singleClickNavigation: false })).resolves.toEqual(
      expect.objectContaining({ singleClickNavigation: false })
    )

    expect(update).not.toHaveBeenCalled()
  })
})
