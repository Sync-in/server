/* THIS FILE IS SHARED WITH THE FRONTEND PACKAGE */

import { SPACE_PERMS_SEP } from '../applications/spaces/constants/spaces.js'

export const SERVER_NAME = 'Sync-in' as const
export const RELEASES_URL = 'https://releases.sync-in.org' as const
export const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'] as const
const TEXT_BYTE_SIZE_PATTERN = /^\s*(\d+)\s*([KMGTPEZY]?B)\s*$/i
export const FILE_NAME_MAX_BYTES = 255

export const APP_URL = {
  WEBSITE: 'https://sync-in.com',
  RELEASES: 'https://github.com/Sync-in/server/releases',
  SERVER_VERSION_MANIFEST: `${RELEASES_URL}/sync-in-server/latest.json`
} as const

// eslint-disable-next-line no-control-regex
export const regExpInvalidFileName = /^(?:\.{1,2}|CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$|[<>:"/\\|?*\x00-\x1f\x80-\x9f]/
export const regExpPreventPathTraversal = /^(\.\.(\/|\\|$))+/
export const regExpNumberSuffix = /-\d+$/
export const regExpLetterOrNumber = /[\p{L}\p{N}]/u
export const forbiddenChars = '\\ / : * ? " < > |'

export class InvalidSlugError extends Error {
  constructor() {
    super('Name must contain at least one letter or number')
    this.name = InvalidSlugError.name
  }
}

export function isValidFileName(fileName: string) {
  if (regExpInvalidFileName.test(fileName)) {
    throw new Error('Forbidden characters')
  }
}

export function isProvisionalId(id: string | null | undefined): boolean {
  // File inode references and draft links use negative decimal IDs.
  return id?.startsWith('-') === true
}

export function getFileNameNumbering(stem: string, incrementExistingSuffix: boolean) {
  const suffix = incrementExistingSuffix ? regExpNumberSuffix.exec(stem)?.[0] : undefined
  // Leave space for the suffix to grow by a digit.
  if (suffix && suffix.length < FILE_NAME_MAX_BYTES && !suffix.startsWith('-0')) {
    return { stem: stem.slice(0, -suffix.length), count: BigInt(suffix.slice(1)) }
  }
  return { stem, count: 0n }
}

export function currentTimeStamp(date?: Date | null, ms = false): number {
  return Math.floor((date ? date : new Date()).getTime() / (ms ? 1 : 1000))
}

export function currentDate(value?: string): Date {
  return new Date((value ? value : new Date().toISOString()).split('T')[0])
}

// Applies one locale-independent folding pass; some Unicode mappings need
// another pass before their caseless form stabilizes.
function unicodeCaseFoldPass(value: string): string {
  let folded = ''
  for (const character of value) {
    // Default Unicode case folding keeps dotless i distinct from ASCII i.
    folded += character === '\u0131' ? character : character.toUpperCase().toLowerCase()
  }
  return folded
}

// Produces a stable NFC identity for caseless equality while preserving accents
// and compatibility distinctions such as circled numbers.
export function unicodeCaselessIdentity(value: string): string {
  let ascii = true
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) {
      ascii = false
      break
    }
  }
  if (ascii) return value.toLowerCase()

  // NFD makes canonically equivalent inputs identical before folding; NFC keeps the resulting key compact.
  let identity = value.normalize('NFD')
  for (let pass = 0; pass < 3; pass++) {
    // Some mappings need another pass, for example capital sharp S: ẞ -> ß -> ss.
    const folded = unicodeCaseFoldPass(identity)
    if (folded === identity) break
    identity = folded
  }
  return identity.normalize('NFC')
}

export function createSlug(input: string, replaceCount = false): string {
  // Collapse runs of characters other than Unicode letters or numbers into one hyphen, then trim edge hyphens.
  // When replaceCount is true, also remove an existing trailing numeric suffix (e.g. -2).
  let slug = createLightSlug(input)
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '')

  if (replaceCount) {
    slug = slug.replace(regExpNumberSuffix, '')
  }
  if (!slug) {
    throw new InvalidSlugError()
  }
  return slug
}

export function createCacheKeySlug(args: unknown[]) {
  // Keep accents distinct while sharing keys across case and canonical Unicode forms.
  // Escape reserved characters before joining arguments; only a whole `*` argument is a wildcard.
  return args
    .map((arg) => {
      if (arg == null) return '~null'
      if (arg === '*') return '*'
      return unicodeCaselessIdentity(String(arg)).replace(/[%:~*"'\x60]/g, (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase())
    })
    .join(':')
}

export function createLightSlug(input: string) {
  return input
    .toLowerCase()
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
}

export function genPassword(length = 12): string {
  const chars = '0123456789abcdefghijklmnopqrstuvwxyz!@#$%^&*()ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  const maxUnbiasedValue = Math.floor(0x100000000 / chars.length) * chars.length
  let password = ''
  while (password.length < length) {
    const randomValue = globalThis.crypto.getRandomValues(new Uint32Array(1))[0]
    if (randomValue >= maxUnbiasedValue) continue
    password += chars[randomValue % chars.length]
  }
  return password
}

export function popFromObject(key: string, object: any): any {
  const item = object[key]
  delete object[key]
  return item
}

export function encodeUrl(url: string): string {
  return url
    .split('/')
    .map((e) => encodeURIComponent(e))
    .join('/')
}

export function decodeUrl(url: string): string {
  return url
    .split('/')
    .map((e) => decodeURIComponent(e))
    .join('/')
}

export function objectPropertyFromString(obj: any, property: string): any {
  const a = property.split('.')
  let o = obj
  for (let i = 0, n = a.length; i < n; i++) {
    const k = a[i]
    if (k in o) {
      o = o[k]
    } else {
      return null
    }
  }
  return o
}

export function capitalizeString(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

export function stripMatchingQuotes(value: string): string {
  return value.replace(/^(["'])(.*)\1$/s, '$2')
}

export function intersectPermissions(aPermissions: string, bPermissions: string, permissionsSeparator: string = SPACE_PERMS_SEP): string {
  const aPerms = aPermissions.split(permissionsSeparator)
  const bPerms = bPermissions.split(permissionsSeparator)
  return aPerms
    .filter((p: string) => p !== '' && p !== 'null' && bPerms.indexOf(p) > -1)
    .sort()
    .join(permissionsSeparator)
}

export function convertTextToBytes(bytes: number, unit: string, precision = 0): number {
  const exponent = BYTE_UNITS.indexOf(unit.toUpperCase() as (typeof BYTE_UNITS)[number])
  if (exponent === -1) return Number.NaN
  return Number.parseInt((bytes * Math.pow(1024, exponent)).toFixed(precision), 10)
}

export function parseTextToBytes(value: string): number | undefined {
  const match = TEXT_BYTE_SIZE_PATTERN.exec(value)
  if (!match) return undefined

  const bytes = convertTextToBytes(Number(match[1]), match[2])
  return Number.isFinite(bytes) ? bytes : undefined
}
