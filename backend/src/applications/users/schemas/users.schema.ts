import { SQL, sql } from 'drizzle-orm'
import { bigint, boolean, datetime, index, mysqlTable, tinyint, uniqueIndex, varchar } from 'drizzle-orm/mysql-core'
import { bigIntColumn, collatedVarchar, jsonColumn } from '../../../infrastructure/database/columns.js'
import { DB_BINARY_COLLATION, DB_TEXT_COLLATION } from '../../../infrastructure/database/constants.js'
import type { UserPreferences } from '../interfaces/user-preferences.interface.js'
import { UserSecrets } from '../interfaces/user-secrets.interface.js'

/*
  role:
    0: administrator
    1: user
    2: guest
    3: link
  notification:
    0: application
    1: application + mail
  onlineStatus:
    0: available
    1: busy
    2: absent
    3: offline
  storageQuota:
    0 or null: unlimited
    positive value: limited to value
*/

export const users = mysqlTable(
  'users',
  {
    id: bigIntColumn('id', { mode: 'string', unsigned: true }).autoincrement().primaryKey(),
    email: collatedVarchar('email', { length: 255, collation: DB_TEXT_COLLATION }).notNull(),
    login: collatedVarchar('login', { length: 255, collation: DB_TEXT_COLLATION }).notNull(),
    externalId: collatedVarchar('externalId', { length: 255, collation: DB_BINARY_COLLATION }),
    firstName: collatedVarchar('firstName', { length: 255, collation: DB_TEXT_COLLATION }),
    lastName: collatedVarchar('lastName', { length: 255, collation: DB_TEXT_COLLATION }),
    password: varchar('password', { length: 255 }).notNull(),
    passwordAttempts: tinyint('passwordAttempts', { unsigned: true }).default(0).notNull(),
    role: tinyint('role', { unsigned: true }).default(1).notNull(),
    isActive: boolean('isActive').default(true).notNull(),
    secrets: jsonColumn<UserSecrets>()('secrets'),
    preferences: jsonColumn<UserPreferences>()('preferences'),
    language: varchar('language', { length: 10 }),
    permissions: varchar('permissions', { length: 255 }).default('').notNull(),
    storageUsage: bigint('storageUsage', { mode: 'number', unsigned: true }).default(0),
    storageQuota: bigint('storageQuota', { mode: 'number', unsigned: true }),
    storageIndexing: boolean('storageIndexing').default(true).notNull(),
    versionsEnabled: boolean('versionsEnabled').default(true).notNull(),
    notification: tinyint('notification', { unsigned: true }).default(1).notNull(),
    onlineStatus: tinyint('onlineStatus', { unsigned: true }).default(0).notNull(),
    currentIp: varchar('currentIp', { length: 45 }),
    lastIp: varchar('lastIp', { length: 45 }),
    currentAccess: datetime('currentAccess', { mode: 'date' }),
    lastAccess: datetime('lastAccess', { mode: 'date' }),
    createdAt: datetime('createdAt', { mode: 'date' })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull()
  },
  (table) => [
    uniqueIndex('email_idx').on(table.email),
    uniqueIndex('login_idx').on(table.login),
    uniqueIndex('external_id_idx').on(table.externalId),
    index('role_idx').on(table.role)
  ]
)

export const userFullNameSQL = (user: any): SQL<string> => sql`TRIM(CONCAT(${user.firstName}, ' ', ${user.lastName}))`
