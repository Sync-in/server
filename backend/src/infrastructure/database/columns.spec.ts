import { sql } from 'drizzle-orm'
import { getTableConfig, MySqlDialect, mysqlTable } from 'drizzle-orm/mysql-core'
import { filesRecents } from '../../applications/files/recents/schemas/files-recents.schema.js'
import { files } from '../../applications/files/core/schemas/files.schema.js'
import { links } from '../../applications/links/schemas/links.schema.js'
import { shares } from '../../applications/shares/schemas/shares.schema.js'
import { spacesRoots } from '../../applications/spaces/schemas/spaces-roots.schema.js'
import { spaces } from '../../applications/spaces/schemas/spaces.schema.js'
import { groups } from '../../applications/users/schemas/groups.schema.js'
import { users } from '../../applications/users/schemas/users.schema.js'
import { cache } from '../cache/schemas/mysql-cache.schema.js'
import { collatedVarchar } from './columns.js'
import { DB_BINARY_COLLATION, DB_CHARSET, DB_PATH_COLLATION, DB_TEXT_COLLATION } from './constants.js'

describe('collatedVarchar', () => {
  const columns = mysqlTable('collated_columns', {
    path: collatedVarchar('path', { length: 4096, collation: DB_PATH_COLLATION }).notNull(),
    name: collatedVarchar('name', { length: 255, collation: DB_PATH_COLLATION }).notNull(),
    externalPath: collatedVarchar('externalPath', { length: 4096, collation: DB_PATH_COLLATION }),
    binaryPath: collatedVarchar('binaryPath', { length: 8192, collation: DB_BINARY_COLLATION }).notNull()
  })

  it('should include the character set and collation in the SQL type used by migrations', () => {
    expect(columns.path.getSQLType()).toBe(`varchar(4096) CHARACTER SET ${DB_CHARSET} COLLATE ${DB_PATH_COLLATION}`)
    expect(columns.name.getSQLType()).toBe(`varchar(255) CHARACTER SET ${DB_CHARSET} COLLATE ${DB_PATH_COLLATION}`)
    expect(columns.externalPath.getSQLType()).toBe(`varchar(4096) CHARACTER SET ${DB_CHARSET} COLLATE ${DB_PATH_COLLATION}`)
  })

  it('should support an explicit collation', () => {
    expect(columns.binaryPath.getSQLType()).toBe(`varchar(8192) CHARACTER SET ${DB_CHARSET} COLLATE ${DB_BINARY_COLLATION}`)
  })

  it('should preserve explicit column nullability', () => {
    expect(columns.path.notNull).toBe(true)
    expect(columns.name.notNull).toBe(true)
    expect(columns.externalPath.notNull).toBe(false)
  })

  it.each(['cafe', 'caf\u00e9', 'cafe\u0301', 'Photos', 'photos', 'dossier ', '100%_done='])('should preserve %j without normalization', (value) => {
    expect(columns.path.mapToDriverValue(value)).toBe(value)
    expect(columns.path.mapFromDriverValue(value)).toBe(value)
  })
})

describe('metadata schema collations', () => {
  it.each([
    { name: 'files.path', column: files.path, length: 4096 },
    { name: 'files.name', column: files.name, length: 255 },
    { name: 'files_recents.path', column: filesRecents.path, length: 4096 },
    { name: 'files_recents.name', column: filesRecents.name, length: 255 },
    { name: 'spaces.alias', column: spaces.alias, length: 255 },
    { name: 'spaces.name', column: spaces.name, length: 255 },
    { name: 'spaces_roots.alias', column: spacesRoots.alias, length: 255 },
    { name: 'spaces_roots.name', column: spacesRoots.name, length: 255 },
    { name: 'spaces_roots.externalPath', column: spacesRoots.externalPath, length: 4096 },
    { name: 'shares.alias', column: shares.alias, length: 255 },
    { name: 'shares.name', column: shares.name, length: 255 },
    { name: 'shares.externalPath', column: shares.externalPath, length: 4096 }
  ])('declares the path collation on $name', ({ column, length }) => {
    expect(column.getSQLType()).toBe(`varchar(${length}) CHARACTER SET ${DB_CHARSET} COLLATE ${DB_PATH_COLLATION}`)
  })

  it.each([
    { name: 'users.email', column: users.email, length: 255 },
    { name: 'users.login', column: users.login, length: 255 },
    { name: 'users.firstName', column: users.firstName, length: 255 },
    { name: 'users.lastName', column: users.lastName, length: 255 },
    { name: 'groups.name', column: groups.name, length: 255 },
    { name: 'groups.description', column: groups.description, length: 255 },
    { name: 'links.name', column: links.name, length: 255 },
    { name: 'links.email', column: links.email, length: 255 }
  ])('declares the text collation on $name', ({ column, length }) => {
    expect(column.getSQLType()).toBe(`varchar(${length}) CHARACTER SET ${DB_CHARSET} COLLATE ${DB_TEXT_COLLATION}`)
  })

  it.each([
    { name: 'cache.key', column: cache.key, length: 8192 },
    { name: 'users.externalId', column: users.externalId, length: 255 },
    { name: 'links.uuid', column: links.uuid, length: 32 }
  ])('declares the binary collation on $name', ({ column, length }) => {
    expect(column.getSQLType()).toBe(`varchar(${length}) CHARACTER SET ${DB_CHARSET} COLLATE ${DB_BINARY_COLLATION}`)
  })

  it('keeps long cache keys non-null without a primary key and preserves JSON values', () => {
    expect(cache.key.primary).toBe(false)
    expect(cache.key.notNull).toBe(true)
    expect(cache.keyHash.getSQLType()).toBe('binary(32)')
    expect(cache.keyHash.generated).toMatchObject({ type: 'always', mode: 'stored' })
    expect(cache.value.getSQLType()).toBe('json')
  })

  it('enforces cache-key hash uniqueness and uses a non-unique key prefix index', () => {
    const { indexes } = getTableConfig(cache)
    const uniqueKeyHash = indexes.find((entry) => entry.config.name === 'cache_key_hash_unique')
    const prefixKey = indexes.find((entry) => entry.config.name === 'cache_key_prefix_idx')

    expect(uniqueKeyHash?.config.unique).toBe(true)
    expect(uniqueKeyHash?.config.columns).toEqual([cache.keyHash])
    expect(indexes.some((entry) => entry.config.name === 'cache_key_unique')).toBe(false)
    expect(prefixKey?.config.unique).toBe(false)
    expect(prefixKey?.config.columns).toHaveLength(1)
    expect(new MySqlDialect().sqlToQuery(sql`${prefixKey?.config.columns[0]}`, 'indexes')).toMatchObject({
      sql: '`key`(768)',
      params: []
    })
  })
})
