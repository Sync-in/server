export const COLLABORA_URI = 'browser/dist/cool.html'
export const COLLABORA_CONTEXT = 'CollaboraOnlineEnvironment' as const
export const COLLABORA_WOPI_SRC_QUERY_PARAM_NAME = 'WOPISrc' as const
export const COLLABORA_TOKEN_QUERY_PARAM_NAME = 'access_token' as const
export const COLLABORA_TOKEN_TTL_QUERY_PARAM_NAME = 'access_token_ttl' as const
// Browser setTimeout() overflows above 2^31 - 1 ms (~24.85 days), causing Collabora's
// access_token_ttl expiry timer to fire immediately. 24 days leaves ~20h headroom for clock skew.
export const COLLABORA_TOKEN_MAX_TTL_SECONDS = 24 * 24 * 60 * 60
export const COLLABORA_EDITOR = 'collabora' as const
export const COLLABORA_APP_LOCK = 'Collabora' as const

export const COLLABORA_HEADERS = {
  Action: 'x-wopi-override',
  LockToken: 'x-wopi-lock',
  Timestamp: 'x-cool-wopi-timestamp'
} as const

export enum COLLABORA_LOCK_ACTION {
  LOCK = 'LOCK',
  UNLOCK = 'UNLOCK',
  GET_LOCK = 'GET_LOCK',
  REFRESH_LOCK = 'REFRESH_LOCK'
}

export const COLLABORA_ONLINE_EXTENSIONS = new Set<string>([
  // ─────────────
  // WORD (Writer)
  // ─────────────
  'doc',
  'docx',
  'docm',
  'dot',
  'dotx',
  'dotm',
  'odt',
  'ott',
  'rtf',
  'fodt',

  // StarOffice / legacy
  'sxw',
  'stw',

  // ─────────────
  // CELL (Calc)
  // ─────────────
  'xls',
  'xlsx',
  'xlsm',
  'xlt',
  'xltx',
  'ods',
  'ots',
  'csv',
  'fods',

  // StarOffice
  'sxc',
  'sdc',

  // ─────────────
  // SLIDE (Impress)
  // ─────────────
  'ppt',
  'pptx',
  'pptm',
  'pps',
  'ppsx',
  'odp',
  'otp',
  'fodp',

  // StarOffice
  'sxi',
  'sdd',

  // ─────────────
  // DRAW / DIAGRAM
  // ─────────────
  'odg'
])
