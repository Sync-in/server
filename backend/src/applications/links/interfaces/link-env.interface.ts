import type { LinkAsUser } from './link-guest.interface.js'

export type LinkEnv = { link: LinkAsUser; error: string | null } | { link: undefined; error: string }
