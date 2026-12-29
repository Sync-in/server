import { HttpStatus } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { eq, inArray } from 'drizzle-orm'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { appBootstrap } from '../../app.bootstrap.js'
import {
  AUTH_RATE_LIMIT_OPTIONS,
  CSRF_ERROR,
  CSRF_KEY,
  LINK_CONTEXT_PARAMETER,
  LINK_SESSION_COOKIE_PREFIX
} from '../../authentication/constants/auth.js'
import { API_AUTH_LOGIN } from '../../authentication/constants/routes.js'
import type { AuthLinkResponse } from '../../authentication/interfaces/auth-link.interface.js'
import { generateShortUUID } from '../../common/functions.js'
import { configuration } from '../../configuration/config.environment.js'
import { DB_TOKEN_PROVIDER } from '../../infrastructure/database/constants.js'
import type { DBSchema } from '../../infrastructure/database/interfaces/database.interface.js'
import { dbGetInsertedUnsignedId } from '../../infrastructure/database/utils.js'
import { API_FILES_OPERATION, API_FILES_OPERATION_MAKE } from '../files/core/constants/routes.js'
import { SHARE_TYPE } from '../shares/constants/shares.js'
import { shares } from '../shares/schemas/shares.schema.js'
import { SharesManager } from '../shares/services/shares-manager.service.js'
import { SPACE_OPERATION, SPACE_REPOSITORY } from '../spaces/constants/spaces.js'
import { API_USERS_ME } from '../users/constants/routes.js'
import { GUEST_PERMISSION, USER_PERMISSION, USER_ROLE } from '../users/constants/user.js'
import type { UserModel } from '../users/models/user.model.js'
import { users } from '../users/schemas/users.schema.js'
import { AdminUsersManager } from '../users/services/admin-users-manager.service.js'
import { LINK_ERROR, LINK_TYPE } from './constants/links.js'
import { API_PUBLIC_LINK_ACCESS, API_PUBLIC_LINK_AUTH, API_PUBLIC_LINK_LOGOUT, API_PUBLIC_LINK_VALIDATION } from './constants/routes.js'
import { links } from './schemas/links.schema.js'
import { LinksQueries } from './services/links-queries.service.js'

describe('Share link sessions (e2e)', () => {
  const suffix = generateShortUUID(12).toLowerCase()
  const clientAddress = `links-e2e-${suffix}`
  const accountPassword = 'account-e2e-password'
  const linkPassword = 'share-link-e2e-password'
  const fileName = 'fixture.txt'
  const createdFileName = 'created.txt'
  const cookies = new Map<string, string>()
  const shareIds: string[] = []
  const linkMembers: Parameters<SharesManager['deleteLinkMembers']>[0] = []
  let app: NestFastifyApplication
  let db: DBSchema
  let directory: string
  let adminUsersManager: AdminUsersManager
  let sharesManager: SharesManager
  let linksQueries: LinksQueries
  let account: UserModel
  let linkA: Awaited<ReturnType<typeof createLinkFixture>>
  let linkB: Awaited<ReturnType<typeof createLinkFixture>>
  let sessionA: AuthLinkResponse
  let sessionB: AuthLinkResponse

  function rememberCookies(setCookie: string | string[] | undefined) {
    for (const header of typeof setCookie === 'string' ? [setCookie] : (setCookie ?? [])) {
      const [pair] = header.split(';', 1)
      cookies.set(pair.slice(0, pair.indexOf('=')), pair)
    }
  }

  function cookieHeader(omitCookie?: string): string {
    return [...cookies]
      .filter(([name]) => name !== omitCookie)
      .map(([, pair]) => pair)
      .join('; ')
  }

  function withLinkContext(url: string, context: string): string {
    return `${url}?${LINK_CONTEXT_PARAMETER}=${encodeURIComponent(context)}`
  }

  async function createLinkFixture(name: string, permissions: string, limitAccess: number, password?: string) {
    const alias = `${clientAddress}-${name}`
    const externalPath = path.join(directory, name)
    await fs.mkdir(externalPath)
    const content = `Content for ${name}`
    await fs.writeFile(path.join(externalPath, fileName), content)
    const shareId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({ alias, name, externalPath, type: SHARE_TYPE.LINK, storageIndexing: false, versionsEnabled: false })
    )
    shareIds.push(shareId)

    const { id } = await sharesManager.createGuestLink(GUEST_PERMISSION.SHARES, password)
    if (!id) throw new Error('Unable to create the link fixture user')
    const member: (typeof linkMembers)[number] = { id }
    linkMembers.push(member)
    const uuid = generateShortUUID()
    member.linkId = await linksQueries.createLinkToSpaceOrShare(id, shareId, LINK_TYPE.SHARE, {
      uuid,
      userId: id,
      name,
      requireAuth: password !== undefined,
      permissions,
      limitAccess
    })
    return { uuid, userId: id, path: `${SPACE_REPOSITORY.SHARES}/${alias}`, externalPath, content }
  }

  async function expectIdentity(userId: string, context?: string, cookie = cookieHeader()) {
    const response = await app.inject({
      method: 'GET',
      url: context ? withLinkContext(API_USERS_ME, context) : API_USERS_ME,
      headers: { cookie },
      remoteAddress: clientAddress
    })
    expect(response.statusCode, response.body).toBe(HttpStatus.OK)
    expect(response.json()).toMatchObject({ user: { id: userId } })
  }

  beforeAll(async () => {
    app = await appBootstrap()
    await app.init()
    await app.getHttpAdapter().getInstance().ready()
    db = await app.resolve<DBSchema>(DB_TOKEN_PROVIDER)
    adminUsersManager = app.get(AdminUsersManager)
    sharesManager = app.get(SharesManager)
    linksQueries = app.get(LinksQueries)
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sync-in-links-e2e-')))
    account = await adminUsersManager.createUserOrGuest(
      {
        login: clientAddress,
        email: `${clientAddress}@example.test`,
        firstName: 'Test',
        password: accountPassword,
        permissions: USER_PERMISSION.SHARES
      },
      USER_ROLE.USER
    )
    linkA = await createLinkFixture('a', SPACE_OPERATION.ADD, 1, linkPassword)
    linkB = await createLinkFixture('b', '', 0)

    const login = await app.inject({
      method: 'POST',
      url: API_AUTH_LOGIN,
      remoteAddress: clientAddress,
      payload: { login: account.login, password: accountPassword }
    })
    expect(login.statusCode, login.body).toBe(HttpStatus.CREATED)
    rememberCookies(login.headers['set-cookie'])
    const accountCookie = cookies.get(configuration.auth.token.access.name)
    expect(accountCookie).toBeDefined()
    const csrfCookie = cookies.get(CSRF_KEY)
    if (!csrfCookie) throw new Error('Account login did not return a CSRF cookie')

    const protectedLink = await app.inject({
      method: 'GET',
      url: `${API_PUBLIC_LINK_ACCESS}/${linkA.uuid}`,
      headers: { cookie: `${cookieHeader()}; ${LINK_SESSION_COOKIE_PREFIX}${linkA.uuid}=invalid` },
      remoteAddress: clientAddress
    })
    expect(protectedLink.statusCode, protectedLink.body).toBe(HttpStatus.BAD_REQUEST)
    expect(protectedLink.json()).toMatchObject({ message: LINK_ERROR.UNAUTHORIZED })

    const openedA = await app.inject({
      method: 'POST',
      url: `${API_PUBLIC_LINK_AUTH}/${linkA.uuid}`,
      headers: { cookie: cookieHeader(), [CSRF_KEY]: decodeURIComponent(csrfCookie.slice(CSRF_KEY.length + 1)) },
      remoteAddress: clientAddress,
      payload: { password: linkPassword }
    })
    expect(openedA.statusCode, openedA.body).toBe(HttpStatus.CREATED)
    sessionA = openedA.json<AuthLinkResponse>()
    rememberCookies(openedA.headers['set-cookie'])

    const openedB = await app.inject({
      method: 'GET',
      url: `${API_PUBLIC_LINK_ACCESS}/${linkB.uuid}`,
      headers: { cookie: cookieHeader() },
      remoteAddress: clientAddress
    })
    expect(openedB.statusCode, openedB.body).toBe(HttpStatus.OK)
    sessionB = openedB.json<AuthLinkResponse>()
    rememberCookies(openedB.headers['set-cookie'])
    expect(cookies.get(configuration.auth.token.access.name)).toBe(accountCookie)
    expect(sessionA.linkContext).toBe(linkA.uuid)
    expect(sessionB.linkContext).toBe(linkB.uuid)
    expect(cookies.has(`${LINK_SESSION_COOKIE_PREFIX}${linkA.uuid}`)).toBe(true)
    expect(cookies.has(`${LINK_SESSION_COOKIE_PREFIX}${linkB.uuid}`)).toBe(true)
  })

  afterAll(async () => {
    try {
      if (linkMembers.length) await sharesManager.deleteLinkMembers(linkMembers, LINK_TYPE.SHARE)
      if (shareIds.length) await db.delete(shares).where(inArray(shares.id, shareIds))
      if (account) await adminUsersManager.deleteUserOrGuest(account.id, account.login, { deleteSpace: true })
    } finally {
      try {
        await app?.close()
      } finally {
        if (directory) await fs.rm(directory, { recursive: true, force: true })
      }
    }
  })

  it('selects each identity and resumes the protected link using its cookie alone', async () => {
    await expectIdentity(account.id)
    await expectIdentity(linkA.userId, sessionA.linkContext)
    await expectIdentity(linkB.userId, sessionB.linkContext)

    const validation = await app.inject({
      method: 'GET',
      url: `${API_PUBLIC_LINK_VALIDATION}/${linkA.uuid}`,
      headers: { cookie: cookieHeader() },
      remoteAddress: clientAddress
    })
    expect(validation.statusCode, validation.body).toBe(HttpStatus.OK)
    expect(validation.json()).toMatchObject({ ok: true })
    expect(validation.headers['set-cookie']).toBeUndefined()

    const resumed = await app.inject({
      method: 'GET',
      url: `${API_PUBLIC_LINK_ACCESS}/${linkA.uuid}`,
      headers: { cookie: cookieHeader() },
      remoteAddress: clientAddress
    })
    expect(resumed.statusCode, resumed.body).toBe(HttpStatus.OK)
    expect(resumed.json()).toMatchObject({
      user: { id: linkA.userId },
      linkContext: linkA.uuid,
      csrf: sessionA.csrf,
      expiresAt: sessionA.expiresAt
    })
    expect(resumed.headers['set-cookie']).toBeUndefined()
    expect(await linksQueries.linkFromUUID(linkA.uuid)).toMatchObject({ nbAccess: 1 })
  })

  it('rejects a selected context when its cookie is missing or it belongs to a different public link', async () => {
    const missingCookie = await app.inject({
      method: 'GET',
      url: withLinkContext(API_USERS_ME, sessionA.linkContext),
      headers: { cookie: cookieHeader(`${LINK_SESSION_COOKIE_PREFIX}${sessionA.linkContext}`) },
      remoteAddress: clientAddress
    })
    expect(missingCookie.statusCode).toBe(HttpStatus.UNAUTHORIZED)

    const wrongLink = await app.inject({
      method: 'GET',
      url: withLinkContext(`${API_PUBLIC_LINK_ACCESS}/${linkB.uuid}`, sessionA.linkContext),
      headers: { cookie: cookieHeader() },
      remoteAddress: clientAddress
    })
    expect(wrongLink.statusCode).toBe(HttpStatus.UNAUTHORIZED)
  })

  it('clears only the selected link cookie on logout and keeps the account and other link usable', async () => {
    const url = withLinkContext(`${API_PUBLIC_LINK_LOGOUT}/${linkA.uuid}`, sessionA.linkContext)
    const missingCsrf = await app.inject({
      method: 'POST',
      url,
      headers: { cookie: cookieHeader() },
      remoteAddress: clientAddress
    })
    expect(missingCsrf.statusCode, missingCsrf.body).toBe(HttpStatus.FORBIDDEN)
    expect(missingCsrf.json()).toMatchObject({ message: CSRF_ERROR.MISSING_HEADERS })
    expect(missingCsrf.headers['set-cookie']).toBeUndefined()

    const logout = await app.inject({
      method: 'POST',
      url,
      headers: { cookie: cookieHeader(), [CSRF_KEY]: sessionA.csrf },
      remoteAddress: clientAddress
    })
    expect(logout.statusCode, logout.body).toBe(HttpStatus.NO_CONTENT)
    const cookieName = `${LINK_SESSION_COOKIE_PREFIX}${sessionA.linkContext}`
    const setCookies = typeof logout.headers['set-cookie'] === 'string' ? [logout.headers['set-cookie']] : logout.headers['set-cookie']
    expect(setCookies).toHaveLength(1)
    const [pair, ...attributes] = setCookies![0].split('; ')
    expect(pair).toBe(`${cookieName}=`)
    expect(attributes).toEqual(expect.arrayContaining(['Path=/', 'Max-Age=0']))

    const remainingCookies = cookieHeader(cookieName)
    const closedLink = await app.inject({
      method: 'GET',
      url: withLinkContext(API_USERS_ME, sessionA.linkContext),
      headers: { cookie: remainingCookies },
      remoteAddress: clientAddress
    })
    expect(closedLink.statusCode, closedLink.body).toBe(HttpStatus.UNAUTHORIZED)

    const closedPublicLink = await app.inject({
      method: 'GET',
      url: `${API_PUBLIC_LINK_VALIDATION}/${linkA.uuid}`,
      headers: { cookie: remainingCookies },
      remoteAddress: clientAddress
    })
    expect(closedPublicLink.statusCode, closedPublicLink.body).toBe(HttpStatus.OK)
    expect(closedPublicLink.json()).toMatchObject({ ok: false, error: LINK_ERROR.EXCEEDED })
    await expectIdentity(linkB.userId, sessionB.linkContext, remainingCookies)
    await expectIdentity(account.id, undefined, remainingCookies)
  })

  it('can repeatedly return to the public link and open a new session after logout', async () => {
    const remoteAddress = `${clientAddress}-cycles`
    for (let cycle = 0; cycle <= AUTH_RATE_LIMIT_OPTIONS.limit; cycle++) {
      const opened = await app.inject({ method: 'GET', url: `${API_PUBLIC_LINK_ACCESS}/${linkB.uuid}`, remoteAddress })
      expect(opened.statusCode, opened.body).toBe(HttpStatus.OK)
      const session = opened.json<AuthLinkResponse>()
      expect(session.linkContext).toBe(linkB.uuid)
      expect(opened.cookies.map((cookie) => cookie.name)).toEqual([`${LINK_SESSION_COOKIE_PREFIX}${linkB.uuid}`])

      const logout = await app.inject({
        method: 'POST',
        url: withLinkContext(`${API_PUBLIC_LINK_LOGOUT}/${linkB.uuid}`, session.linkContext),
        headers: { [CSRF_KEY]: session.csrf },
        cookies: opened.cookies,
        remoteAddress
      })
      expect(logout.statusCode, logout.body).toBe(HttpStatus.NO_CONTENT)

      const validation = await app.inject({ method: 'GET', url: `${API_PUBLIC_LINK_VALIDATION}/${linkB.uuid}`, remoteAddress })
      expect(validation.statusCode, validation.body).toBe(HttpStatus.OK)
      expect(validation.json()).toMatchObject({ ok: true })
    }
  })

  it('serves native downloads for each link and enforces the matching CSRF token and write permission', async () => {
    for (const [link, session] of [
      [linkA, sessionA],
      [linkB, sessionB]
    ] as const) {
      const downloaded = await app.inject({
        method: 'GET',
        url: withLinkContext(`${API_FILES_OPERATION}/${link.path}/${fileName}`, session.linkContext),
        headers: { cookie: cookieHeader() },
        remoteAddress: clientAddress
      })
      expect(downloaded.statusCode, downloaded.body).toBe(HttpStatus.OK)
      expect(downloaded.body).toBe(link.content)
    }

    const wrongShare = await app.inject({
      method: 'GET',
      url: withLinkContext(`${API_FILES_OPERATION}/${linkB.path}/${fileName}`, sessionA.linkContext),
      headers: { cookie: cookieHeader() },
      remoteAddress: clientAddress
    })
    expect(wrongShare.statusCode, wrongShare.body).toBe(HttpStatus.NOT_FOUND)

    for (const [link, session, csrf, status, message] of [
      [linkA, sessionA, undefined, HttpStatus.FORBIDDEN, CSRF_ERROR.MISSING_HEADERS],
      [linkA, sessionA, sessionB.csrf, HttpStatus.FORBIDDEN, CSRF_ERROR.MISMATCH],
      [linkB, sessionB, sessionB.csrf, HttpStatus.FORBIDDEN, undefined],
      [linkA, sessionA, sessionA.csrf, HttpStatus.CREATED, undefined]
    ] as const) {
      const result = await app.inject({
        method: 'POST',
        url: withLinkContext(`${API_FILES_OPERATION_MAKE}/${link.path}/${createdFileName}`, session.linkContext),
        headers: { cookie: cookieHeader(), ...(csrf && { [CSRF_KEY]: csrf }) },
        remoteAddress: clientAddress,
        payload: { type: 'file' }
      })
      expect(result.statusCode, result.body).toBe(status)
      if (message) expect(result.json()).toMatchObject({ message })
    }
    expect((await fs.stat(path.join(linkA.externalPath, createdFileName))).isFile()).toBe(true)
    await expect(fs.stat(path.join(linkB.externalPath, createdFileName))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([LINK_ERROR.DISABLED, LINK_ERROR.EXPIRED])('rejects link A after it is %s while link B and the account remain usable', async (error) => {
    if (error === LINK_ERROR.DISABLED) {
      await db.update(users).set({ isActive: false }).where(eq(users.id, linkA.userId))
    } else {
      await db
        .update(links)
        .set({ expiresAt: new Date('2000-01-01T00:00:00Z') })
        .where(eq(links.uuid, linkA.uuid))
    }

    try {
      const response = await app.inject({
        method: 'GET',
        url: withLinkContext(API_USERS_ME, sessionA.linkContext),
        headers: { cookie: cookieHeader() },
        remoteAddress: clientAddress
      })
      expect(response.statusCode, response.body).toBe(HttpStatus.UNAUTHORIZED)
      expect(response.json()).toMatchObject({ message: error })
      await expectIdentity(linkB.userId, sessionB.linkContext)
      await expectIdentity(account.id)
    } finally {
      if (error === LINK_ERROR.DISABLED) {
        await db.update(users).set({ isActive: true }).where(eq(users.id, linkA.userId))
      } else {
        await db.update(links).set({ expiresAt: null }).where(eq(links.uuid, linkA.uuid))
      }
    }
  })
})
