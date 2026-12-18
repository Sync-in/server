import { SQL, sql, type SQLWrapper } from 'drizzle-orm'
import { AnyMySqlColumn, bigint, boolean, index, mysqlTable, varchar } from 'drizzle-orm/mysql-core'
import { bigIntColumn, collatedVarchar } from '../../../../infrastructure/database/columns.js'
import { DB_PATH_COLLATION } from '../../../../infrastructure/database/constants.js'
import { shares } from '../../../shares/schemas/shares.schema.js'
import { spacesRoots } from '../../../spaces/schemas/spaces-roots.schema.js'
import { spaces } from '../../../spaces/schemas/spaces.schema.js'
import { users } from '../../../users/schemas/users.schema.js'

/*
  ownerId: defined if the file is in a personal space (spaceId & spaceExternalRootId & shareExternalId must be null)
  spaceId: defined if the file is in a space (ownerId & spaceExternalRootId & shareExternalId must be null)
  spaceExternalRootId: defined if the file is in space root with an external path (spaceId required)
  shareExternalId: defined for a share created with an external path (spaceId & spaceRootId must be null)
*/

export const files = mysqlTable(
  'files',
  {
    id: bigIntColumn('id', { mode: 'string', unsigned: true }).autoincrement().primaryKey(),
    ownerId: bigIntColumn('ownerId', { mode: 'string', unsigned: true }).references(() => users.id, { onDelete: 'cascade' }),
    spaceId: bigIntColumn('spaceId', { mode: 'string', unsigned: true }).references(() => spaces.id, { onDelete: 'cascade' }),
    spaceExternalRootId: bigIntColumn('spaceExternalRootId', {
      mode: 'string',
      unsigned: true
    }).references((): AnyMySqlColumn => spacesRoots.id, { onDelete: 'cascade' }),
    shareExternalId: bigIntColumn('shareExternalId', { mode: 'string', unsigned: true }).references(() => shares.id, { onDelete: 'cascade' }),
    path: collatedVarchar('path', { length: 4096, collation: DB_PATH_COLLATION }).notNull(),
    name: collatedVarchar('name', { length: 255, collation: DB_PATH_COLLATION }).notNull(),
    isDir: boolean('isDir').notNull(),
    inTrash: boolean('inTrash').default(false).notNull(),
    mime: varchar('mime', { length: 255 }),
    size: bigint('size', { mode: 'number', unsigned: true }).default(0),
    mtime: bigint('mtime', { mode: 'number', unsigned: true }).default(0),
    ctime: bigint('ctime', { mode: 'number', unsigned: true }).default(0)
  },
  (table) => [
    index('owner_idx').on(table.ownerId),
    index('space_idx').on(table.spaceId),
    index('space_external_root_idx').on(table.spaceExternalRootId),
    index('share_external_idx').on(table.shareExternalId),
    index('name_idx').on(table.name),
    index('path_idx').on(table.path)
  ]
)

// Supports path = '.' and removes one leading './' without invoking the regex engine.
// CHAR_LENGTH keeps the exact-dot case safe with PAD SPACE collations.
export const filePathSQL = (file: any): SQL<string> => sql`
  IF (
    CHAR_LENGTH(${file.path}) = 1 AND ${file.path} = '.',
    ${file.name},
    CONCAT(
      IF (LEFT(${file.path}, 2) = './', SUBSTRING(${file.path}, 3), ${file.path}),
      '/',
      ${file.name}
    )
  )
`

// Appending '/' handles both an exact path and its descendants while keeping trailing spaces significant.
export const childPathMatch = (pathSQL: SQLWrapper, path: string | SQLWrapper): SQL<string> =>
  sql`LEFT(CONCAT(${pathSQL}, '/'), CHAR_LENGTH(${path}) + 1) = CONCAT(${path}, '/')`

// Applies the literal path-boundary match to the path stored on file records.
export const childFilesMatch = (path: string): SQL<string> => childPathMatch(files.path, path)

// Replaces a previously matched source prefix while preserving the remaining child-path suffix.
export const replacePathPrefix = (pathSQL: SQLWrapper, srcPath: string | SQLWrapper, dstPath: string | SQLWrapper): SQL<string> =>
  sql`CONCAT(${dstPath}, SUBSTRING(${pathSQL}, CHAR_LENGTH(${srcPath}) + 1))`

// Applies the literal prefix replacement to the path stored on file records.
export const childFilesReplacePath = (srcPath: string, dstPath: string): SQL<string> => replacePathPrefix(files.path, srcPath, dstPath)
