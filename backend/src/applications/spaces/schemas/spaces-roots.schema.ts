import { sql } from 'drizzle-orm'
import { datetime, index, mysqlTable, unique, varchar } from 'drizzle-orm/mysql-core'
import { bigIntColumn, collatedVarchar } from '../../../infrastructure/database/columns.js'
import { DB_PATH_COLLATION } from '../../../infrastructure/database/constants.js'
import { files } from '../../files/core/schemas/files.schema.js'
import { spaces } from './spaces.schema.js'

/*
  alias: used to navigate over web & webdav, must be unique for each space
  name: set by user and showed on web only
  ownerId: the root owner (and the file owner)
  fileId: from the owner files
  externalPath: is defined if we need to access a path outside of spaces, only administrators can add this kind of root
  fileId or externalPath must be defined
*/

export const spacesRoots = mysqlTable(
  'spaces_roots',
  {
    id: bigIntColumn('id', { mode: 'string', unsigned: true }).autoincrement().primaryKey(),
    spaceId: bigIntColumn('spaceId', { mode: 'string', unsigned: true })
      .references(() => spaces.id, { onDelete: 'cascade' })
      .notNull(),
    fileId: bigIntColumn('fileId', { mode: 'string', unsigned: true }).references(() => files.id, { onDelete: 'cascade' }),
    alias: collatedVarchar('alias', { length: 255, collation: DB_PATH_COLLATION }).notNull(),
    name: collatedVarchar('name', { length: 255, collation: DB_PATH_COLLATION }).notNull(),
    externalPath: collatedVarchar('externalPath', { length: 4096, collation: DB_PATH_COLLATION }),
    permissions: varchar('permissions', { length: 32 }).default(''),
    createdAt: datetime('createdAt', { mode: 'date' })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    modifiedAt: datetime('modifiedAt', { mode: 'date' }).default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`)
  },
  (table) => [
    unique('space_root_alias_uniq').on(table.id, table.alias),
    index('alias_idx').on(table.alias),
    index('space_idx').on(table.spaceId),
    index('file_idx').on(table.fileId)
  ]
)
