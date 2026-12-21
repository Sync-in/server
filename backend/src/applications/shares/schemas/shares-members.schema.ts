import { sql } from 'drizzle-orm'
import { datetime, index, mysqlTable, unique, varchar } from 'drizzle-orm/mysql-core'
import { bigIntColumn } from '../../../infrastructure/database/columns.js'
import { links } from '../../links/schemas/links.schema.js'
import { groups } from '../../users/schemas/groups.schema.js'
import { users } from '../../users/schemas/users.schema.js'
import { shares } from './shares.schema.js'

/*
  linkId: userId is required
*/

export const sharesMembers = mysqlTable(
  'shares_members',
  {
    id: bigIntColumn('id', { unsigned: true }).autoincrement().primaryKey(),
    shareId: bigIntColumn('shareId', { unsigned: true })
      .references(() => shares.id, { onDelete: 'cascade' })
      .notNull(),
    userId: bigIntColumn('userId', { unsigned: true }).references(() => users.id, { onDelete: 'cascade' }),
    groupId: bigIntColumn('groupId', { unsigned: true }).references(() => groups.id, { onDelete: 'cascade' }),
    linkId: bigIntColumn('linkId', { unsigned: true }).references(() => links.id, { onDelete: 'cascade' }),
    permissions: varchar('permissions', { length: 32 }).default(''),
    createdAt: datetime('createdAt', { mode: 'date' })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    modifiedAt: datetime('modifiedAt', { mode: 'date' }).default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`)
  },
  (table) => [
    unique('share_user_uniq').on(table.shareId, table.userId),
    unique('share_group_uniq').on(table.shareId, table.groupId),
    unique('share_link_uniq').on(table.shareId, table.linkId),
    index('share_idx').on(table.shareId),
    index('user_idx').on(table.userId),
    index('group_idx').on(table.groupId),
    index('link_idx').on(table.linkId)
  ]
)
