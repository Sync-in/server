export interface AuthLinkContext {
  uuid: string
  csrf: string
}

export interface AuthLinkHttpContext {
  session: AuthLinkContext | null
  isPublic: boolean
}
