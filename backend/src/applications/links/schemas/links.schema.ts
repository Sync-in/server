import { sql } from 'drizzle-orm'
import { bigint, boolean, date, datetime, index, int, mysqlTable, uniqueIndex } from 'drizzle-orm/mysql-core'
import { bigIntColumn, collatedVarchar } from '../../../infrastructure/database/columns.js'
import { DB_BINARY_COLLATION, DB_TEXT_COLLATION } from '../../../infrastructure/database/constants.js'
import { users } from '../../users/schemas/users.schema.js'

/*
   userId: must be a user with the role *3* (link)
*/

export const links = mysqlTable(
  'links',
  {
    id: bigIntColumn('id', { mode: 'string', unsigned: true }).autoincrement().primaryKey(),
    uuid: collatedVarchar('uuid', { length: 32, collation: DB_BINARY_COLLATION }).notNull(),
    userId: bigint('userId', { mode: 'number', unsigned: true })
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    name: collatedVarchar('name', { length: 255, collation: DB_TEXT_COLLATION }).notNull(),
    email: collatedVarchar('email', { length: 255, collation: DB_TEXT_COLLATION }),
    requireAuth: boolean('requireAuth').default(false).notNull(),
    nbAccess: int('nbAccess', { unsigned: true }).default(0).notNull(),
    limitAccess: int('limitAccess', { unsigned: true }).default(0).notNull(),
    expiresAt: date('expiresAt', { mode: 'date' }),
    createdAt: datetime('createdAt', { mode: 'date' })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull()
  },
  (table) => [index('user_idx').on(table.userId), uniqueIndex('uuid_idx').on(table.uuid)]
)
