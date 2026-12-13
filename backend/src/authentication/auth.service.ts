import { unsign, UnsignResult } from '@fastify/cookie'
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { FastifyReply, FastifyRequest } from 'fastify'
import crypto from 'node:crypto'
import { HTTP_CSRF_IGNORED_METHODS } from '../applications/applications.constants.js'
import { UserModel } from '../applications/users/models/user.model.js'
import { convertHumanTimeToSeconds } from '../common/functions.js'
import { currentTimeStamp } from '../common/shared.js'
import { configuration, serverConfig } from '../configuration/config.environment.js'
import { CSRF_ERROR, CSRF_KEY, TOKEN_2FA_TYPES, TOKEN_PATHS, TOKEN_TYPES } from './constants/auth.js'
import { API_OIDC_LOGIN } from './constants/routes.js'
import { LoginResponseDto, LoginVerify2FaDto } from './dto/login-response.dto.js'
import type { TokenResponseDto } from './dto/token-response.dto.js'
import type { JwtIdentity2FaPayload, JwtIdentityPayload, JwtPayload } from './interfaces/jwt-payload.interface.js'
import { TOKEN_TYPE } from './interfaces/token.interface.js'
import { AUTH_PROVIDER, AUTH_SESSION } from './providers/auth-providers.constants.js'
import type { AuthOIDCSettings } from './providers/oidc/auth-oidc.interfaces.js'

@Injectable()
export class AuthManager {
  private readonly logger = new Logger(AuthManager.name)

  constructor(private readonly jwt: JwtService) {}

  async getTokens(user: UserModel, refresh = false): Promise<TokenResponseDto> {
    if (user.isLink) {
      throw new HttpException('Account is not allowed', HttpStatus.FORBIDDEN)
    }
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
  async setCookies(
    user: UserModel,
    res: FastifyReply,
    init2FaVerify?: false,
    authSession?: AUTH_SESSION,
    expiresAt?: Date | null
  ): Promise<LoginResponseDto>
  async setCookies(
    user: UserModel,
    res: FastifyReply,
    init2FaVerify = false,
    authSession: AUTH_SESSION = AUTH_SESSION.LOCAL,
    expiresAt: Date | null = null
  ): Promise<LoginResponseDto | LoginVerify2FaDto> {
    const currentTime = currentTimeStamp()
    // A link session carries an expiration date: no token or cookie may outlive it.
    const remainingSessionLifetime = expiresAt ? currentTimeStamp(expiresAt) - currentTime : Infinity
    if (remainingSessionLifetime <= 0) {
      throw new HttpException('Token has expired', HttpStatus.FORBIDDEN)
    }
    // If `verify2Fa` is true, it sets the cookies and response required for valid 2FA authentication.
    const verify2Fa = init2FaVerify && configuration.auth.mfa.totp.enabled && user.twoFaEnabled
    user.authSession = authSession
    const response = verify2Fa ? new LoginVerify2FaDto(serverConfig) : new LoginResponseDto(user, serverConfig)
    const csrfToken: string = crypto.randomUUID()
    const tokenTypes = verify2Fa ? TOKEN_2FA_TYPES : TOKEN_TYPES
    const refreshExpiration = Math.min(convertHumanTimeToSeconds(configuration.auth.token.refresh.expiration), remainingSessionLifetime)
    const refreshExp = currentTime + refreshExpiration
    for (const type of tokenTypes) {
      const isCSRFToken = type === TOKEN_TYPE.CSRF || type === TOKEN_TYPE.CSRF_2FA
      const tokenExpiration =
        type === TOKEN_TYPE.REFRESH
          ? refreshExpiration
          : Math.min(convertHumanTimeToSeconds(configuration.auth.token[type].expiration), remainingSessionLifetime)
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

  csrfValidation(req: FastifyRequest, jwtPayload: JwtPayload, type: TOKEN_TYPE.ACCESS | TOKEN_TYPE.ACCESS_2FA | TOKEN_TYPE.REFRESH): void {
    // ignore safe methods
    if (HTTP_CSRF_IGNORED_METHODS.has(req.method)) {
      return
    }

    // check csrf only for access and refresh cookies
    if (typeof req.cookies !== 'object' || req.cookies[configuration.auth.token[type].name] === undefined) {
      return
    }

    if (!jwtPayload.csrf) {
      this.logger.warn({ tag: this.csrfValidation.name, msg: `${CSRF_ERROR.MISSING_JWT}` })
      throw new HttpException(CSRF_ERROR.MISSING_JWT, HttpStatus.FORBIDDEN)
    }

    if (!req.headers[CSRF_KEY]) {
      this.logger.warn({ tag: this.csrfValidation.name, msg: `${CSRF_ERROR.MISSING_HEADERS}` })
      throw new HttpException(CSRF_ERROR.MISSING_HEADERS, HttpStatus.FORBIDDEN)
    }

    const csrfHeader: UnsignResult = unsign(req.headers[CSRF_KEY] as string, configuration.auth.token.csrf.secret)
    if (jwtPayload.csrf !== csrfHeader.value) {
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
