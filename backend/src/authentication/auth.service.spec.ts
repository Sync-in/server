import { createMock } from '@golevelup/ts-vitest'
import { HttpStatus } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { Test, TestingModule } from '@nestjs/testing'
import type { FastifyReply } from 'fastify'
import { LINK_ERROR } from '../applications/links/constants/links.js'
import { LinksQueries } from '../applications/links/services/links-queries.service.js'
import { USER_ROLE } from '../applications/users/constants/user.js'
import { UserModel } from '../applications/users/models/user.model.js'
import { convertHumanTimeToSeconds } from '../common/functions.js'
import { currentTimeStamp } from '../common/shared.js'
import { configuration } from '../configuration/config.environment.js'
import { AuthManager } from './auth.service.js'
import { LINK_SESSION_COOKIE_PREFIX } from './constants/auth.js'
import { TOKEN_TYPE } from './interfaces/token.interface.js'
import { AUTH_SESSION } from './providers/auth-providers.constants.js'

describe(AuthManager.name, () => {
  const jwtService = { signAsync: vi.fn() }
  let authManager: AuthManager

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [AuthManager, { provide: JwtService, useValue: jwtService }, { provide: LinksQueries, useValue: {} }]
    }).compile()

    module.useLogger(['fatal'])
    authManager = module.get<AuthManager>(AuthManager)
  })

  beforeEach(() => {
    jwtService.signAsync.mockReset()
    jwtService.signAsync.mockResolvedValue('token')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('should be defined', () => {
    expect(authManager).toBeDefined()
  })

  it.each([false, true])('should reject API token issuance for a link user (refresh: %s)', async (refresh) => {
    const user = new UserModel({
      id: '1',
      login: 'link',
      language: 'en',
      role: USER_ROLE.LINK,
      exp: currentTimeStamp() + 3600,
      preferences: { showHiddenFiles: false }
    } as any)

    await expect(authManager.getTokens(user, refresh)).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      response: 'Account is not allowed'
    })
    expect(jwtService.signAsync).not.toHaveBeenCalled()
  })

  it.each(['setCookies', 'refreshCookies'] as const)('should reject account cookie issuance for a link user (%s)', async (method) => {
    const user = new UserModel({ id: '1', login: 'link', language: 'en', role: USER_ROLE.LINK, exp: currentTimeStamp() + 3600 })
    const res = createMock<FastifyReply>()

    await expect(authManager[method](user, res)).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      response: 'Account is not allowed'
    })
    expect(jwtService.signAsync).not.toHaveBeenCalled()
    expect(res.setCookie).not.toHaveBeenCalled()
  })

  it('should preserve the authentication method in cookies and response user', async () => {
    const user = new UserModel({
      id: '1',
      login: 'alice',
      email: 'alice@example.com',
      firstName: 'Alice',
      lastName: 'Doe',
      language: 'en',
      role: USER_ROLE.USER,
      preferences: { showHiddenFiles: false }
    })
    const res = { setCookie: vi.fn() }

    const response = await authManager.setCookies(user, res as any, false, AUTH_SESSION.OIDC)

    expect(response.user.authSession).toBe(AUTH_SESSION.OIDC)
    expect(jwtService.signAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        tokenType: TOKEN_TYPE.ACCESS,
        refreshExp: response.token.refresh_expiration,
        identity: expect.objectContaining({
          authSession: AUTH_SESSION.OIDC,
          preferences: { showHiddenFiles: false }
        })
      }),
      expect.any(Object)
    )
  })

  it('should preserve the authentication method when refreshing cookies', async () => {
    const user = new UserModel({
      id: '1',
      login: 'alice',
      email: 'alice@example.com',
      firstName: 'Alice',
      lastName: 'Doe',
      language: 'en',
      role: USER_ROLE.USER,
      authSession: AUTH_SESSION.OIDC,
      exp: currentTimeStamp() + 3600
    } as any)
    const res = { setCookie: vi.fn() }

    const response = await authManager.refreshCookies(user, res as any)

    expect(response.user.authSession).toBe(AUTH_SESSION.OIDC)
    expect(jwtService.signAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        tokenType: TOKEN_TYPE.ACCESS,
        refreshExp: user.exp,
        identity: expect.objectContaining({ authSession: AUTH_SESSION.OIDC })
      }),
      expect.any(Object)
    )
  })

  describe('access and CSRF bounded by the remaining session on refresh', () => {
    const refreshingUser = (exp: number) => new UserModel({ id: '1', login: 'alice', language: 'en', role: USER_ROLE.USER, exp })

    it('caps the access and CSRF cookies to the remaining refresh lifetime when refreshing near expiration', async () => {
      vi.useFakeTimers()
      const remaining = 30
      const res = { setCookie: vi.fn() }

      await authManager.refreshCookies(refreshingUser(currentTimeStamp() + remaining) as any, res as any)

      expect(convertHumanTimeToSeconds(configuration.auth.token[TOKEN_TYPE.ACCESS].expiration)).toBeGreaterThan(remaining)
      expect(res.setCookie).toHaveBeenCalledWith(
        configuration.auth.token[TOKEN_TYPE.ACCESS].name,
        expect.any(String),
        expect.objectContaining({ maxAge: remaining })
      )
      expect(res.setCookie).toHaveBeenCalledWith(
        configuration.auth.token[TOKEN_TYPE.CSRF].name,
        expect.any(String),
        expect.objectContaining({ maxAge: remaining })
      )
    })

    it('keeps the configured access lifetime when refreshing far from expiration', async () => {
      vi.useFakeTimers()
      const remaining = 3600
      const res = { setCookie: vi.fn() }

      await authManager.refreshCookies(refreshingUser(currentTimeStamp() + remaining) as any, res as any)

      const accessExpiration = convertHumanTimeToSeconds(configuration.auth.token[TOKEN_TYPE.ACCESS].expiration)
      expect(accessExpiration).toBeLessThan(remaining)
      expect(res.setCookie).toHaveBeenCalledWith(
        configuration.auth.token[TOKEN_TYPE.ACCESS].name,
        expect.any(String),
        expect.objectContaining({ maxAge: accessExpiration })
      )
      // the CSRF cookie stays alive for the whole session (the remaining refresh lifetime)
      expect(res.setCookie).toHaveBeenCalledWith(
        configuration.auth.token[TOKEN_TYPE.CSRF].name,
        expect.any(String),
        expect.objectContaining({ maxAge: remaining })
      )
    })

    it('caps the access token to the remaining refresh lifetime on token refresh', async () => {
      vi.useFakeTimers()
      const remaining = 30
      const refreshExp = currentTimeStamp() + remaining

      const tokens = await authManager.getTokens(refreshingUser(refreshExp), true)

      expect(convertHumanTimeToSeconds(configuration.auth.token.access.expiration)).toBeGreaterThan(remaining)
      expect(tokens[`${TOKEN_TYPE.ACCESS}_expiration`]).toBe(refreshExp)
      expect(jwtService.signAsync).toHaveBeenCalledWith(expect.objectContaining({ tokenType: TOKEN_TYPE.ACCESS, refreshExp }), expect.any(Object))
    })

    it('keeps the configured access lifetime on a non-refresh token request', async () => {
      vi.useFakeTimers()
      const now = currentTimeStamp()

      const tokens = await authManager.getTokens(refreshingUser(now + 3600) as any)

      expect(tokens[`${TOKEN_TYPE.ACCESS}_expiration`]).toBe(now + convertHumanTimeToSeconds(configuration.auth.token.access.expiration))
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({ tokenType: TOKEN_TYPE.ACCESS, refreshExp: tokens.refresh_expiration }),
        expect.any(Object)
      )
    })
  })

  describe('link sessions', () => {
    const jwt = new JwtService()
    const linkAuthManager = new AuthManager(jwt, createMock<LinksQueries>())
    const user = new UserModel({ id: '5', login: 'guest', language: 'en', role: USER_ROLE.LINK })
    const uuid = '112233aabbccddeeff00112233445566'
    const sessionLifetime = convertHumanTimeToSeconds(configuration.auth.token.refresh.expiration)

    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it.each([
      { reason: 'link expiry', linkLifetime: 60, expectedLifetime: 60 },
      { reason: 'configured lifetime for a later expiry', linkLifetime: sessionLifetime + 60, expectedLifetime: sessionLifetime },
      { reason: 'configured lifetime for no expiry', linkLifetime: null, expectedLifetime: sessionLifetime }
    ])('bounds the cookie and JWT to the $reason', async ({ linkLifetime, expectedLifetime }) => {
      const now = currentTimeStamp()
      const res = createMock<FastifyReply>()
      const response = await linkAuthManager.createLinkSession(user, uuid, linkLifetime === null ? null : new Date((now + linkLifetime) * 1000), res)

      expect(response.linkContext).toBe(uuid)
      expect(response.expiresAt).toBe(now + expectedLifetime)
      expect(res.setCookie).toHaveBeenCalledTimes(1)
      const [cookieName, token, options] = res.setCookie.mock.calls[0]
      expect(cookieName).toBe(`${LINK_SESSION_COOKIE_PREFIX}${uuid}`)
      expect(options).toMatchObject({ maxAge: expectedLifetime, httpOnly: true })
      expect(linkAuthManager.verifyLinkCookie(response.linkContext, { [cookieName]: token }).expiresAt).toBe(response.expiresAt)

      vi.setSystemTime(new Date(response.expiresAt * 1000))
      expect(() => linkAuthManager.verifyLinkCookie(response.linkContext, { [cookieName]: token })).toThrow(LINK_ERROR.EXPIRED)
    })

    it('rejects an expired link before issuing a JWT or cookie', async () => {
      const expiresAt = new Date(currentTimeStamp() * 1000)
      const sign = vi.spyOn(jwt, 'signAsync')
      const res = createMock<FastifyReply>()

      await expect(linkAuthManager.createLinkSession(user, uuid, expiresAt, res)).rejects.toMatchObject({
        status: HttpStatus.UNAUTHORIZED,
        response: expect.objectContaining({ message: LINK_ERROR.EXPIRED })
      })
      expect(sign).not.toHaveBeenCalled()
      expect(res.setCookie).not.toHaveBeenCalled()
    })
  })
})
