import { sql } from 'drizzle-orm'
import { boolean, datetime, index, mysqlTable } from 'drizzle-orm/mysql-core'
import { bigIntColumn, jsonColumn } from '../../../infrastructure/database/columns.js'
import { users } from '../../users/schemas/users.schema.js'
import type { NotificationContent } from '../interfaces/notification-properties.interface.js'

export const notifications = mysqlTable(
  'notifications',
  {
    id: bigIntColumn('id', { mode: 'string', unsigned: true }).autoincrement().primaryKey(),
    fromUserId: bigIntColumn('fromUserId', { mode: 'string', unsigned: true }).references(() => users.id, { onDelete: 'cascade' }),
    toUserId: bigIntColumn('toUserId', { mode: 'string', unsigned: true })
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    content: jsonColumn<NotificationContent>()('content').notNull(),
    wasRead: boolean('wasRead').default(false).notNull(),
    createdAt: datetime('createdAt', { mode: 'date' })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull()
  },
  (table) => [index('from_user_idx').on(table.fromUserId), index('to_user_idx').on(table.toUserId), index('created_at_idx').on(table.createdAt)]
)
