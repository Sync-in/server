import { sql } from 'drizzle-orm'
import { bigIntColumn } from '../../../infrastructure/database/columns.js'
import { datetime, index, mysqlTable, primaryKey, tinyint } from 'drizzle-orm/mysql-core'
import { groups } from './groups.schema.js'
import { users } from './users.schema.js'

/*
  role:
    0: is member
    1: is manager (this allows the user to edit personal groups but not create or delete them)
*/

export const usersGroups = mysqlTable(
  'users_groups',
  {
    userId: bigIntColumn('userId', { mode: 'string', unsigned: true })
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    groupId: bigIntColumn('groupId', { mode: 'string', unsigned: true })
      .references(() => groups.id, { onDelete: 'cascade' })
      .notNull(),
    role: tinyint('role', { unsigned: true }).default(0).notNull(),
    createdAt: datetime('createdAt', { mode: 'date' })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull()
  },
  (table) => [primaryKey({ columns: [table.userId, table.groupId] }), index('user_idx').on(table.userId), index('group_idx').on(table.groupId)]
)
