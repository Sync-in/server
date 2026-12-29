import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common'
import { AUTH_LINK_LOGOUT, AuthTokenOptionalGuard } from '../guards/auth-token-optional.guard.js'
import { AuthTokenSkip } from './auth-token-skip.decorator.js'

export const AUTH_TOKEN_OPTIONAL = 'authTokenOptional'

export const AuthLinkLogout = () => SetMetadata(AUTH_LINK_LOGOUT, true)

export const AuthTokenOptional = () => {
  // The local guard handles link sessions on public routes and falls back to the regular access and anonymous strategies.
  return applyDecorators(AuthTokenSkip(), SetMetadata(AUTH_TOKEN_OPTIONAL, true), UseGuards(AuthTokenOptionalGuard))
}
