import type { LoginResponseDto } from '../dto/login-response.dto.js'
import type { TOKEN_TYPE } from './token.interface.js'

export interface AuthLinkIdentity {
  uuid: string
  userId: string
  expiresAt: number
}

export interface AuthLink extends AuthLinkIdentity {
  csrf: string
}

export interface AuthLinkJwtPayload extends Omit<AuthLink, 'expiresAt'> {
  tokenType: TOKEN_TYPE.LINK_SESSION
  exp: number
}

export interface AuthLinkResponse extends Pick<LoginResponseDto, 'user' | 'server'> {
  linkContext: string
  csrf: string
  expiresAt: number
}
