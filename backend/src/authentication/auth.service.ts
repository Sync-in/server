import { sign, unsign } from '@fastify/cookie'
import { HttpException, HttpStatus, Injectable, Logger, UnauthorizedException } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { FastifyReply, FastifyRequest } from 'fastify'
import crypto from 'node:crypto'
import { HTTP_CSRF_IGNORED_METHODS, HTTP_METHOD } from '../applications/applications.constants.js'
import { LINK_ERROR } from '../applications/links/constants/links.js'
import { LinksQueries } from '../applications/links/services/links-queries.service.js'
import { USER_ROLE } from '../applications/users/constants/user.js'
import { UserModel } from '../applications/users/models/user.model.js'
import { convertHumanTimeToSeconds } from '../common/functions.js'
import { currentTimeStamp } from '../common/shared.js'
import { configuration, serverConfig } from '../configuration/config.environment.js'
import {
  CSRF_ERROR,
  CSRF_KEY,
  LINK_CONTEXT_PARAMETER,
  LINK_SESSION_COOKIE_PREFIX,
  TOKEN_2FA_TYPES,
  TOKEN_PATHS,
  TOKEN_TYPES
} from './constants/auth.js'
import { API_OIDC_LOGIN } from './constants/routes.js'
import { LoginResponseDto, LoginVerify2FaDto } from './dto/login-response.dto.js'
import type { TokenResponseDto } from './dto/token-response.dto.js'
import type { AuthLink, AuthLinkIdentity, AuthLinkJwtPayload, AuthLinkResponse } from './interfaces/auth-link.interface.js'
import type { FastifyAuthenticatedRequest } from './interfaces/auth-request.interface.js'
import type { JwtIdentity2FaPayload, JwtIdentityPayload, JwtPayload } from './interfaces/jwt-payload.interface.js'
import { TOKEN_TYPE } from './interfaces/token.interface.js'
import { AUTH_PROVIDER, AUTH_SESSION } from './providers/auth-providers.constants.js'
import type { AuthOIDCSettings } from './providers/oidc/auth-oidc.interfaces.js'

@Injectable()
export class AuthManager {
  private readonly logger = new Logger(AuthManager.name)

  constructor(
    private readonly jwt: JwtService,
    private readonly linksQueries: LinksQueries
  ) {}

  async getTokens(user: UserModel, refresh = false): Promise<TokenResponseDto> {
    this.requireAccount(user)
    const currentTime = currentTimeStamp()
    if (refresh && user.exp! < currentTime) {
      this.logger.error({ tag: this.getTokens.name, msg: `token refresh has incorrect expiration : *${user.login}*` })
      throw new HttpException('Token has expired', HttpStatus.FORBIDDEN)
    }
    const configuredAccessExpiration = convertHumanTimeToSeconds(configuration.auth.token.access.expiration)
    const refreshExpiration = refresh ? user.exp! - currentTime : convertHumanTimeToSeconds(configuration.auth.token.refresh.expiration)
    // on refresh the access token must not outlive the remaining refresh lifetime (the session boundary)
    const accessExpiration = refresh ? Math.min(configuredAccessExpiration, refreshExpiration) : configuredAccessExpiration
    const refreshExp = currentTime + refreshExpiration
    return {
      [TOKEN_TYPE.ACCESS]: await this.jwtSign(user, TOKEN_TYPE.ACCESS, accessExpiration, currentTime, refreshExp),
      [TOKEN_TYPE.REFRESH]: await this.jwtSign(user, TOKEN_TYPE.REFRESH, refreshExpiration, currentTime, refreshExp),
      [`${TOKEN_TYPE.ACCESS}_expiration`]: accessExpiration + currentTime,
      [`${TOKEN_TYPE.REFRESH}_expiration`]: refreshExp
    }
  }

  async setCookies(user: UserModel, res: FastifyReply, init2FaVerify: true, authSession?: AUTH_SESSION): Promise<LoginVerify2FaDto>
  async setCookies(user: UserModel, res: FastifyReply, init2FaVerify?: false, authSession?: AUTH_SESSION): Promise<LoginResponseDto>
  async setCookies(
    user: UserModel,
    res: FastifyReply,
    init2FaVerify = false,
    authSession: AUTH_SESSION = AUTH_SESSION.LOCAL
  ): Promise<LoginResponseDto | LoginVerify2FaDto> {
    this.requireAccount(user)
    const currentTime = currentTimeStamp()
    // If `verify2Fa` is true, it sets the cookies and response required for valid 2FA authentication.
    const verify2Fa = init2FaVerify && configuration.auth.mfa.totp.enabled && user.twoFaEnabled
    user.authSession = authSession
    const response = verify2Fa ? new LoginVerify2FaDto(serverConfig) : new LoginResponseDto(user, serverConfig)
    const csrfToken: string = crypto.randomUUID()
    const tokenTypes = verify2Fa ? TOKEN_2FA_TYPES : TOKEN_TYPES
    const refreshExpiration = convertHumanTimeToSeconds(configuration.auth.token.refresh.expiration)
    const refreshExp = currentTime + refreshExpiration
    for (const type of tokenTypes) {
      const isCSRFToken = type === TOKEN_TYPE.CSRF || type === TOKEN_TYPE.CSRF_2FA
      const tokenExpiration = type === TOKEN_TYPE.REFRESH ? refreshExpiration : convertHumanTimeToSeconds(configuration.auth.token[type].expiration)
      let cookieValue: string
      if (isCSRFToken) {
        cookieValue = csrfToken
      } else if (type === TOKEN_TYPE.ACCESS_2FA) {
        cookieValue = await this.jwtSign2Fa(user, type, tokenExpiration, csrfToken)
      } else {
        cookieValue = await this.jwtSign(user, type, tokenExpiration, currentTime, refreshExp, csrfToken)
      }
      res.setCookie(configuration.auth.token[type].name, cookieValue, {
        signed: isCSRFToken,
        path: TOKEN_PATHS[type],
        maxAge: tokenExpiration,
        httpOnly: !isCSRFToken
      })
      if (type === TOKEN_TYPE.ACCESS || type === TOKEN_TYPE.REFRESH || type === TOKEN_TYPE.ACCESS_2FA) {
        response.token[`${type}_expiration`] = tokenExpiration + currentTime
      }
    }
    return response
  }

  async refreshCookies(user: UserModel, res: FastifyReply): Promise<LoginResponseDto> {
    this.requireAccount(user)
    const response = new LoginResponseDto(user, serverConfig)
    const currentTime = currentTimeStamp()
    // Keep the original deadline from the verified refresh token.
    const refreshExp = user.exp
    if (!refreshExp || refreshExp <= currentTime) {
      this.logger.error({ tag: this.refreshCookies.name, msg: `token ${TOKEN_TYPE.REFRESH} has incorrect expiration : *${user.login}*` })
      throw new HttpException('Token has expired', HttpStatus.FORBIDDEN)
    }
    const refreshTokenExpiration = refreshExp - currentTime
    // cap the access token to the remaining refresh lifetime so the whole session is bounded by the refresh token
    const accessTokenExpiration = Math.min(convertHumanTimeToSeconds(configuration.auth.token[TOKEN_TYPE.ACCESS].expiration), refreshTokenExpiration)
    const csrfTokenExpiration = Math.max(accessTokenExpiration, refreshTokenExpiration)
    const csrfToken: string = crypto.randomUUID()
    for (const type of TOKEN_TYPES) {
      const tokenExpiration =
        type === TOKEN_TYPE.ACCESS ? accessTokenExpiration : type === TOKEN_TYPE.CSRF ? csrfTokenExpiration : refreshTokenExpiration
      const cookieValue: string =
        type === TOKEN_TYPE.CSRF ? csrfToken : await this.jwtSign(user, type, tokenExpiration, currentTime, refreshExp, csrfToken)
      res.setCookie(configuration.auth.token[type].name, cookieValue, {
        signed: type === TOKEN_TYPE.CSRF,
        path: TOKEN_PATHS[type],
        maxAge: tokenExpiration,
        httpOnly: type !== TOKEN_TYPE.CSRF
      })
      if (type === TOKEN_TYPE.ACCESS || type === TOKEN_TYPE.REFRESH) {
        response.token[`${type}_expiration`] = tokenExpiration + currentTime
      }
    }
    return response
  }

  async clearCookies(res: FastifyReply) {
    for (const [type, path] of Object.entries(TOKEN_PATHS) as [keyof typeof TOKEN_PATHS, string][]) {
      res.clearCookie(configuration.auth.token[type].name, { path: path })
    }
  }

  async createLinkSession(user: UserModel, uuid: string, linkExpiresAt: Date | null, res: FastifyReply): Promise<AuthLinkResponse> {
    const now = currentTimeStamp()
    const expiresAt = Math.min(
      now + convertHumanTimeToSeconds(configuration.auth.token.refresh.expiration),
      linkExpiresAt ? currentTimeStamp(linkExpiresAt) : Infinity
    )
    if (expiresAt <= now) {
      throw new UnauthorizedException(LINK_ERROR.EXPIRED)
    }
    const payload: AuthLinkJwtPayload = {
      tokenType: TOKEN_TYPE.LINK_SESSION,
      uuid,
      userId: user.id,
      csrf: crypto.randomUUID(),
      exp: expiresAt
    }
    const cookie = await this.jwt.signAsync(payload, { secret: configuration.auth.token.access.secret })
    // The public UUID keeps the cookie stable across openings of the same share.
    res.setCookie(`${LINK_SESSION_COOKIE_PREFIX}${uuid}`, cookie, {
      path: '/',
      maxAge: expiresAt - now,
      httpOnly: true
    })
    return this.resumeLinkSession(user, this.linkSessionFromPayload(payload))
  }

  clearLinkCookie(session: AuthLink | undefined, res: FastifyReply): void {
    if (!session) {
      throw new UnauthorizedException(LINK_ERROR.UNAUTHORIZED)
    }
    res.clearCookie(`${LINK_SESSION_COOKIE_PREFIX}${session.uuid}`, { path: '/', httpOnly: true })
  }

  resumeLinkSession(user: UserModel, session: AuthLink): AuthLinkResponse {
    return {
      user,
      server: serverConfig,
      linkContext: session.uuid,
      csrf: sign(session.csrf, configuration.auth.token.csrf.secret),
      expiresAt: session.expiresAt
    }
  }

  // Only requests without an explicit context can fall back to account or anonymous authentication.
  authenticateLinkRequest(req: FastifyAuthenticatedRequest, expectedUuid?: string, forLogout = false): Promise<boolean> | undefined {
    if (req.query?.[LINK_CONTEXT_PARAMETER] !== undefined || forLogout) {
      return this.authenticateSelectedLinkRequest(req, req.query?.[LINK_CONTEXT_PARAMETER], expectedUuid, forLogout)
    }
    // Public reads, including Fastify's HEAD routes, can resume the link named in the route.
    if (
      expectedUuid &&
      (req.method === HTTP_METHOD.GET || req.method === HTTP_METHOD.HEAD) &&
      req.cookies?.[`${LINK_SESSION_COOKIE_PREFIX}${expectedUuid}`]
    ) {
      return this.authenticateSelectedLinkRequest(req, expectedUuid).catch((error: unknown) => {
        if (error instanceof UnauthorizedException) return false
        throw error
      })
    }
    return undefined
  }

  verifyLinkCookie(uuid: unknown, cookies: FastifyRequest['cookies']): AuthLink {
    if (typeof uuid !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(uuid)) {
      throw new UnauthorizedException(LINK_ERROR.UNAUTHORIZED)
    }
    // The UUID selects the signed cookie, which carries the credential.
    const cookie = cookies?.[`${LINK_SESSION_COOKIE_PREFIX}${uuid}`]
    if (!cookie) {
      throw new UnauthorizedException(LINK_ERROR.UNAUTHORIZED)
    }
    let payload: AuthLinkJwtPayload
    try {
      payload = this.jwt.verify<AuthLinkJwtPayload>(cookie, { secret: configuration.auth.token.access.secret })
    } catch (error) {
      throw new UnauthorizedException(error instanceof Error && error.name === 'TokenExpiredError' ? LINK_ERROR.EXPIRED : LINK_ERROR.UNAUTHORIZED)
    }
    if (payload?.tokenType !== TOKEN_TYPE.LINK_SESSION || payload.uuid !== uuid || !Number.isSafeInteger(payload.exp) || !payload.csrf) {
      throw new UnauthorizedException(LINK_ERROR.UNAUTHORIZED)
    }
    return this.linkSessionFromPayload(payload)
  }

  async resolveLinkUser(session: AuthLinkIdentity): Promise<UserModel> {
    if (!Number.isSafeInteger(session.expiresAt) || session.expiresAt <= currentTimeStamp()) {
      throw new UnauthorizedException(LINK_ERROR.EXPIRED)
    }
    // Re-read the current link so revocation takes effect on the next authenticated request or socket message.
    const link = await this.linksQueries.linkFromUUID(session.uuid)
    if (!link || link.user?.role !== USER_ROLE.LINK || link.user.id !== session.userId || link.uuid !== session.uuid) {
      throw new UnauthorizedException(LINK_ERROR.UNAUTHORIZED)
    }
    if (!link.user.isActive) {
      throw new UnauthorizedException(LINK_ERROR.DISABLED)
    }
    // The signed deadline remains the upper bound when the link expiry changes.
    const expiresAt = Math.min(session.expiresAt, link.expiresAt ? currentTimeStamp(link.expiresAt) : Infinity)
    if (expiresAt <= currentTimeStamp()) {
      throw new UnauthorizedException(LINK_ERROR.EXPIRED)
    }
    if (!link.isAttached) {
      throw new UnauthorizedException(LINK_ERROR.UNAUTHORIZED)
    }
    return new UserModel({ ...link.user, exp: expiresAt })
  }

  csrfValidation(req: FastifyRequest, jwtPayload: JwtPayload, type: TOKEN_TYPE.ACCESS | TOKEN_TYPE.ACCESS_2FA | TOKEN_TYPE.REFRESH): void {
    // check csrf only for access and refresh cookies
    if (req.cookies?.[configuration.auth.token[type].name] !== undefined) {
      this.csrfValidationForCookie(req, jwtPayload.csrf)
    }
  }

  private csrfValidationForCookie(req: FastifyRequest, csrf: string | undefined): void {
    if (HTTP_CSRF_IGNORED_METHODS.has(req.method)) {
      return
    }

    if (!csrf) {
      this.logger.warn({ tag: this.csrfValidation.name, msg: `${CSRF_ERROR.MISSING_JWT}` })
      throw new HttpException(CSRF_ERROR.MISSING_JWT, HttpStatus.FORBIDDEN)
    }

    if (typeof req.headers[CSRF_KEY] !== 'string') {
      this.logger.warn({ tag: this.csrfValidation.name, msg: `${CSRF_ERROR.MISSING_HEADERS}` })
      throw new HttpException(CSRF_ERROR.MISSING_HEADERS, HttpStatus.FORBIDDEN)
    }

    const csrfHeader = unsign(req.headers[CSRF_KEY], configuration.auth.token.csrf.secret)
    if (!csrfHeader.valid || csrf !== csrfHeader.value) {
      this.logger.warn({ tag: this.csrfValidation.name, msg: `${CSRF_ERROR.MISMATCH}` })
      throw new HttpException(CSRF_ERROR.MISMATCH, HttpStatus.FORBIDDEN)
    }
  }

  authSettings(): AuthOIDCSettings | false {
    if (configuration.auth.provider !== AUTH_PROVIDER.OIDC) {
      return false
    }
    return {
      loginUrl: API_OIDC_LOGIN,
      autoRedirect: configuration.auth.oidc.options.autoRedirect ?? false,
      buttonText: configuration.auth.oidc.options.buttonText
    }
  }

  private async authenticateSelectedLinkRequest(
    req: FastifyAuthenticatedRequest,
    context: unknown,
    expectedUuid?: string,
    forLogout = false
  ): Promise<boolean> {
    const session = this.verifyLinkCookie(context, req.cookies)
    // Bind the selected session to the UUID on the public route.
    if ((expectedUuid !== undefined || forLogout) && session.uuid !== expectedUuid) {
      throw new UnauthorizedException(LINK_ERROR.UNAUTHORIZED)
    }
    this.csrfValidationForCookie(req, session.csrf)
    if (forLogout) {
      // Clearing the verified cookie must work even when the link is disabled or detached.
      req.linkSession = session
      return true
    }
    req.user = await this.resolveLinkUser(session)
    req.linkSession = { ...session, expiresAt: req.user.exp! }
    Object.assign(req.raw, { user: req.user.login })
    return true
  }

  private linkSessionFromPayload(payload: AuthLinkJwtPayload): AuthLink {
    return { uuid: payload.uuid, userId: payload.userId, csrf: payload.csrf, expiresAt: payload.exp }
  }

  private requireAccount(user: UserModel): void {
    if (user.isLink) {
      throw new HttpException('Account is not allowed', HttpStatus.FORBIDDEN)
    }
  }

  private jwtSign(
    user: UserModel,
    type: TOKEN_TYPE.ACCESS | TOKEN_TYPE.REFRESH | TOKEN_TYPE.WS,
    expiration: number,
    issuedAt: number,
    refreshExp: number,
    csrfToken?: string
  ): Promise<string> {
    return this.jwt.signAsync(
      {
        tokenType: type,
        iat: issuedAt,
        ...(type === TOKEN_TYPE.ACCESS && { refreshExp }),
        identity: {
          id: user.id,
          login: user.login,
          email: user.email,
          fullName: user.fullName,
          language: user.language,
          role: user.role,
          applications: user.applications,
          impersonatedFromId: user.impersonatedFromId || undefined,
          impersonatedClientId: user.impersonatedClientId || undefined,
          authSession: user.authSession || AUTH_SESSION.LOCAL,
          clientId: user.clientId || undefined,
          twoFaEnabled: user.twoFaEnabled || undefined,
          preferences: {
            showHiddenFiles: user.preferences.showHiddenFiles
          }
        } satisfies JwtIdentityPayload,
        ...((type === TOKEN_TYPE.ACCESS || type === TOKEN_TYPE.REFRESH) && { csrf: csrfToken })
      },
      {
        secret: configuration.auth.token[type].secret,
        expiresIn: expiration
      }
    )
  }

  private jwtSign2Fa(user: UserModel, type: TOKEN_TYPE.ACCESS_2FA, expiration: number, csrfToken: string): Promise<string> {
    // Restrict the temporary token to the minimum required information
    return this.jwt.signAsync(
      {
        tokenType: type,
        identity: {
          id: user.id,
          login: user.login,
          language: user.language,
          role: user.role,
          twoFaEnabled: true
        } satisfies JwtIdentity2FaPayload,
        csrf: csrfToken
      },
      {
        secret: configuration.auth.token[type].secret,
        expiresIn: expiration
      }
    )
  }
}
