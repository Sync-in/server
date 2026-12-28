import type { MySql2Database } from 'drizzle-orm/mysql2'
import type { Pool } from 'mysql2'
import * as schema from '../schema.js'

export type DBSchema = MySql2Database<typeof schema> & { $client: Pool }
export type DBTransaction = Parameters<Parameters<DBSchema['transaction']>[0]>[0]

export interface MySqlBigIntStringConfig<TName extends string> {
  name: TName
  dataType: 'string'
  columnType: 'MySqlBigIntString'
  data: string
  driverParam: string | number | bigint
  enumValues: undefined
}
