import { isValidUnsignedBigIntId } from '../../../infrastructure/database/identifiers.js'
import { USER_LOGIN_VALIDATION } from '../constants/user.js'

export function isSafePathSegment(value: unknown): value is string {
  return typeof value === 'string' && !!value && value !== '.' && value !== '..' && !value.includes('/') && !value.includes('\\')
}

export function isValidUserLogin(login: unknown): login is string {
  return isSafePathSegment(login) && USER_LOGIN_VALIDATION.test(login)
}

export function validateUserId(userId: string): void {
  if (!isValidUnsignedBigIntId(userId)) {
    throw new Error('User id must be an unsigned 64-bit identifier')
  }
}
