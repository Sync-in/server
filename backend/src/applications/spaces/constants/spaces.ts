export const SPACE_MAX_DISABLED_DAYS = 30 //days

export const SPACE_PERMS_SEP = ':'

export enum SPACE_OPERATION {
  ADD = 'a',
  MODIFY = 'm',
  DELETE = 'd', // MOVE is not allowed if no DELETE permission
  SHARE_INSIDE = 'si', // Inside a space (add a space root)
  SHARE_OUTSIDE = 'so' // Outside a space (create a share)
}

export enum SPACE_REPOSITORY {
  FILES = 'files',
  TRASH = 'trash',
  SHARES = 'shares'
}

export enum SPACE_ALIAS {
  PERSONAL = 'personal',
  SPACES = 'spaces',
  SHARES = SPACE_REPOSITORY.SHARES,
  TRASH = SPACE_REPOSITORY.TRASH
}

export const SPACE_PERSONAL_TITLE = 'Personal space'

export enum SPACE_ROLE {
  IS_MEMBER,
  IS_MANAGER
}

export const SPACE_ALL_OPERATIONS: string = Object.values(SPACE_OPERATION).sort().join(SPACE_PERMS_SEP)

export const SPACE_HTTP_PERMISSION: Record<string, SPACE_OPERATION | null> = {
  GET: null,
  POST: SPACE_OPERATION.ADD,
  PUT: SPACE_OPERATION.ADD,
  MKCOL: SPACE_OPERATION.ADD,
  PATCH: SPACE_OPERATION.MODIFY,
  PROPPATCH: SPACE_OPERATION.MODIFY,
  DELETE: SPACE_OPERATION.DELETE,
  MOVE: SPACE_OPERATION.DELETE, // `DELETE` permission must be checked on the source, `ADD` permission must be checked on the destination
  COPY: null, // Destination permissions depend on whether the operation adds, updates, or replaces the target.
  LOCK: SPACE_OPERATION.MODIFY,
  UNLOCK: SPACE_OPERATION.MODIFY
} as const

export const SPACE_PERSONAL = {
  id: '',
  alias: SPACE_ALIAS.PERSONAL,
  name: SPACE_ALIAS.PERSONAL,
  versionsEnabled: true,
  permissions: '' // by default, no rights are given on the space unless a resource is targeted
} as const

export const SPACE_SHARES = {
  // this space lists the shares
  id: '',
  alias: SPACE_REPOSITORY.SHARES,
  name: SPACE_REPOSITORY.SHARES,
  versionsEnabled: false,
  permissions: '' // by default, no rights are given on the share unless a resource is targeted
} as const
