import { bigint, index, mysqlTable, varchar } from 'drizzle-orm/mysql-core'
import { bigIntColumn, collatedVarchar } from '../../../../infrastructure/database/columns.js'
import { DB_PATH_COLLATION } from '../../../../infrastructure/database/constants.js'
import { shares } from '../../../shares/schemas/shares.schema.js'
import { spaces } from '../../../spaces/schemas/spaces.schema.js'
import { users } from '../../../users/schemas/users.schema.js'

export const filesRecents = mysqlTable(
  'files_recents',
  {
    id: bigIntColumn('id', { mode: 'string', unsigned: false }).notNull(),
    ownerId: bigIntColumn('ownerId', { mode: 'string', unsigned: true }).references(() => users.id, { onDelete: 'cascade' }),
    spaceId: bigIntColumn('spaceId', { mode: 'string', unsigned: true }).references(() => spaces.id, { onDelete: 'cascade' }),
    shareId: bigIntColumn('shareId', { mode: 'string', unsigned: true }).references(() => shares.id, { onDelete: 'cascade' }),
    path: collatedVarchar('path', { length: 4096, collation: DB_PATH_COLLATION }).notNull(),
    name: collatedVarchar('name', { length: 255, collation: DB_PATH_COLLATION }).notNull(),
    mime: varchar('mime', { length: 255 }),
    mtime: bigint('mtime', { mode: 'number', unsigned: true }).notNull()
  },
  (table) => [
    index('owner_idx').on(table.ownerId),
    index('space_idx').on(table.spaceId),
    index('share_idx').on(table.shareId),
    index('mtime_idx').on(table.mtime),
    index('path_idx').on(table.path)
  ]
)
