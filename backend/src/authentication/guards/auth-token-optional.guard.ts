import { ExecutionContext, Injectable } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { AuthGuard } from '@nestjs/passport'
import { firstValueFrom, isObservable } from 'rxjs'
import { AuthManager } from '../auth.service.js'
import type { FastifyAuthenticatedRequest } from '../interfaces/auth-request.interface.js'

export const AUTH_LINK_LOGOUT = 'authLinkLogout'

@Injectable()
export class AuthTokenOptionalGuard extends AuthGuard(['tokenAccess', 'anonymous']) {
  constructor(
    private readonly authManager: AuthManager,
    private readonly reflector: Reflector
  ) {
    super()
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<FastifyAuthenticatedRequest>()
    // Logout verifies the selected cookie and its CSRF independently of the link's current state.
    const forLogout = this.reflector.get<boolean>(AUTH_LINK_LOGOUT, ctx.getHandler())
    if (await this.authManager.authenticateLinkRequest(req, (req.params as { uuid?: string } | undefined)?.uuid, forLogout)) return true
    // An explicit link failure is propagated above. Passport can fall back to the account or anonymous identity only without an explicit context.
    const fallback = super.canActivate(ctx)
    return isObservable(fallback) ? firstValueFrom(fallback) : fallback
  }
}
