export const BIGINT_ID_DIGITS_PATTERN = /^[1-9]\d{0,19}$/

// Maximum value of a SQL BIGINT UNSIGNED column (2^64 - 1).
const MAX_UNSIGNED_BIGINT = 0xffff_ffff_ffff_ffffn

export function isValidUnsignedBigIntId(value: unknown): value is string {
  return typeof value === 'string' && BIGINT_ID_DIGITS_PATTERN.test(value) && BigInt(value) <= MAX_UNSIGNED_BIGINT
}
