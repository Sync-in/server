import { type ColumnBaseConfig, entityKind } from 'drizzle-orm'
import {
  type AnyMySqlTable,
  bigint,
  customType,
  type MySqlBigInt53BuilderInitial,
  MySqlColumnBuilderWithAutoIncrement,
  MySqlColumnWithAutoIncrement
} from 'drizzle-orm/mysql-core'
import { DB_CHARSET } from './constants.js'
import type { MySqlBigIntStringConfig } from './interfaces/database.interface.js'

class MySqlBigIntString extends MySqlColumnWithAutoIncrement<ColumnBaseConfig<'string', 'MySqlBigIntString'>, { unsigned: boolean }> {
  static override readonly [entityKind] = 'MySqlBigIntString'

  getSQLType(): string {
    return this.config.unsigned ? 'bigint unsigned' : 'bigint'
  }

  override mapFromDriverValue(value: number | string): string {
    return String(value)
  }

  override mapToDriverValue(value: string): bigint {
    // mysql2 formats bigint parameters as exact numeric literals in text queries.
    return BigInt(value)
  }
}

class MySqlBigIntStringBuilder<TName extends string> extends MySqlColumnBuilderWithAutoIncrement<
  MySqlBigIntStringConfig<TName>,
  { unsigned: boolean }
> {
  static override readonly [entityKind] = 'MySqlBigIntStringBuilder'

  constructor(name: TName, unsigned: boolean) {
    super(name, 'string', 'MySqlBigIntString')
    this.config.unsigned = unsigned
  }

  build(table: AnyMySqlTable): MySqlBigIntString {
    return new MySqlBigIntString(table, this.config)
  }
}

export function bigIntColumn<TName extends string>(name: TName, config: { mode: 'string'; unsigned?: boolean }): MySqlBigIntStringBuilder<TName>
export function bigIntColumn<TName extends string>(name: TName, config: { mode: 'number'; unsigned?: boolean }): MySqlBigInt53BuilderInitial<TName>
export function bigIntColumn(name: string, { mode, unsigned = false }: { mode: 'string' | 'number'; unsigned?: boolean }) {
  return mode === 'string' ? new MySqlBigIntStringBuilder(name, unsigned) : bigint(name, { mode, unsigned })
}

export const collatedVarchar = customType<{
  data: string
  driverData: string
  config: { length: number; collation: string }
  configRequired: true
}>({
  dataType({ length, collation }) {
    return `varchar(${length}) CHARACTER SET ${DB_CHARSET} COLLATE ${collation}`
  }
})

export const jsonColumn = <T>() =>
  customType<{ data: T; driverData: string | null }>({
    dataType() {
      // MariaDB will store in LONGTEXT with JSON constraint, but "json" remains correct on the DDL side
      return 'json'
    },
    toDriver(value) {
      return value == null ? null : JSON.stringify(value)
    }
  })
