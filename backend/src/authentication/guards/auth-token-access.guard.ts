import { ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { AuthGuard, IAuthGuard } from '@nestjs/passport'
import { COLLABORA_CONTEXT } from '../../applications/files/editors/collabora-online/collabora-online.constants.js'
import { ONLY_OFFICE_CONTEXT } from '../../applications/files/editors/only-office/only-office.constants.js'
import { LINK_ERROR } from '../../applications/links/constants/links.js'
import { WEB_DAV_CONTEXT } from '../../applications/webdav/decorators/webdav-context.decorator.js'
import type { AuthenticatedSocketIO } from '../../infrastructure/websocket/interfaces/auth-socket-io.interface.js'
import { AuthManager } from '../auth.service.js'
import { LINK_CONTEXT_PARAMETER } from '../constants/auth.js'
import { AUTH_TOKEN_OPTIONAL } from '../decorators/auth-token-optional.decorator.js'
import { AUTH_TOKEN_SKIP } from '../decorators/auth-token-skip.decorator.js'
import type { FastifyAuthenticatedRequest } from '../interfaces/auth-request.interface.js'

@Injectable()
export class AuthTokenAccessGuard extends AuthGuard('tokenAccess') implements IAuthGuard {
  private readonly logger = new Logger(AuthTokenAccessGuard.name)

  constructor(
    private readonly reflector: Reflector,
    private readonly authManager: AuthManager
  ) {
    super()
  }

  canActivate(ctx: ExecutionContext) {
    if (ctx.getType() === 'ws') {
      // Nest applies APP_GUARD to every incoming WebSocket message, so this global guard must handle WS contexts explicitly.
      const socket = ctx.switchToWs().getClient<Partial<AuthenticatedSocketIO>>()
      // WebSocketAdapter validates the WS token before gateway handlers run and assigns this trusted state.
      const isAuthenticated = Boolean(socket.user) && typeof socket.tokenExpiresAt === 'number' && socket.tokenExpiresAt > Date.now()
      if (!isAuthenticated) {
        socket.disconnect?.(true)
      }
      return isAuthenticated && socket.linkSession ? this.validateLinkSocket(socket) : isAuthenticated
    }

    const targets = [ctx.getHandler(), ctx.getClass()]
    const req = ctx.switchToHttp().getRequest<FastifyAuthenticatedRequest>()
    if (
      this.reflector.getAllAndOverride<boolean>(AUTH_TOKEN_SKIP, targets) ||
      this.reflector.getAllAndOverride<boolean>(WEB_DAV_CONTEXT, targets) ||
      this.reflector.getAllAndOverride<boolean>(ONLY_OFFICE_CONTEXT, targets) ||
      this.reflector.getAllAndOverride<boolean>(COLLABORA_CONTEXT, targets)
    ) {
      // Among the routes that bypass this guard, only the optional guard handles an explicit link context.
      if (req.query?.[LINK_CONTEXT_PARAMETER] !== undefined && !this.reflector.getAllAndOverride<boolean>(AUTH_TOKEN_OPTIONAL, targets)) {
        throw new UnauthorizedException(LINK_ERROR.UNAUTHORIZED)
      }
      return true
    }
    // An explicit link context takes precedence over an account cookie, including when link validation fails.
    return this.authManager.authenticateLinkRequest(req) ?? super.canActivate(ctx)
  }

  handleRequest<TUser = any>(err: any, user: any, info: Error, ctx: ExecutionContext, status?: any): TUser {
    const req = this.getRequest(ctx)
    req.raw.user = user?.login || 'unauthorized'
    if (info) {
      this.logger.warn(`<${req.raw.user}> <${req.ip}> ${info}`)
    }
    if (user?.isLink) {
      // Link users authenticate through a dedicated link session.
      throw new UnauthorizedException()
    }
    return super.handleRequest(err, user, info, ctx, status)
  }

  private async validateLinkSocket(socket: Partial<AuthenticatedSocketIO>): Promise<boolean> {
    // A link may be revoked after the handshake and before the socket's expiry timer fires.
    try {
      socket.user = await this.authManager.resolveLinkUser(socket.linkSession!)
      return true
    } catch (error) {
      // A transient database error should reject the message without closing the socket.
      if (error instanceof UnauthorizedException) socket.disconnect?.(true)
      return false
    }
  }
}
