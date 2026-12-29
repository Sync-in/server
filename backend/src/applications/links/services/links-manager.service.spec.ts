import { HttpService } from '@nestjs/axios'
import { HttpException, HttpStatus } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { Test, TestingModule } from '@nestjs/testing'
import { AuthManager } from '../../../authentication/auth.service.js'
import type { FastifyAuthenticatedRequest } from '../../../authentication/interfaces/auth-request.interface.js'
import { Cache } from '../../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import { FilesLockManager } from '../../files/locks/services/files-lock-manager.service.js'
import { FilesManager } from '../../files/core/services/files-manager.service.js'
import { FilesQueries } from '../../files/core/services/files-queries.service.js'
import { NotificationsManager } from '../../notifications/services/notifications-manager.service.js'
import { SharesManager } from '../../shares/services/shares-manager.service.js'
import { SharesQueries } from '../../shares/services/shares-queries.service.js'
import { SpaceEnv } from '../../spaces/models/space-env.model.js'
import { SpacesManager } from '../../spaces/services/spaces-manager.service.js'
import { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import { UserModel } from '../../users/models/user.model.js'
import { AdminUsersManager } from '../../users/services/admin-users-manager.service.js'
import { AdminUsersQueries } from '../../users/services/admin-users-queries.service.js'
import { UsersManager } from '../../users/services/users-manager.service.js'
import { UsersQueries } from '../../users/services/users-queries.service.js'
import { getAvatarBase64 } from '../../users/utils/avatar.js'
import { LINK_ERROR } from '../constants/links.js'
import type { SpaceLink } from '../interfaces/link-space.interface.js'
import { LinksManager } from './links-manager.service.js'
import { LinksQueries } from './links-queries.service.js'
import { Mocked } from 'vitest'

vi.mock('../../users/utils/avatar.js', () => ({
  getAvatarBase64: vi.fn()
}))

describe(LinksManager.name, () => {
  let service: LinksManager
  let linksQueriesMock: Mocked<LinksQueries>
  let usersManagerMock: Mocked<UsersManager>
  let filesManagerMock: Mocked<FilesManager>
  let spacesManagerMock: Mocked<SpacesManager>
  let authManagerMock: Mocked<AuthManager>

  const visitorRequest = { user: { id: '42', login: 'visitor' } } as FastifyAuthenticatedRequest
  const baseLink: any = {
    uuid: 'uuid-123',
    user: { id: '7', login: 'john', isActive: true },
    requireAuth: false,
    isAttached: true,
    limitAccess: 0,
    nbAccess: 0,
    expiresAt: null
  }
  const linkSession = { csrf: 'csrf', uuid: baseLink.uuid, userId: baseLink.user.id, expiresAt: 123 }

  beforeAll(async () => {
    linksQueriesMock = {
      linkFromUUID: vi.fn(),
      spaceLink: vi.fn(),
      consumeLinkAccess: vi.fn().mockResolvedValue(true)
    } as any

    usersManagerMock = {
      validatePasswordAttempts: vi.fn(),
      compareUserPassword: vi.fn(),
      updateAccesses: vi.fn()
    } as any

    filesManagerMock = {
      sendFileFromSpace: vi.fn()
    } as any

    spacesManagerMock = {
      resolveAccessibleSpace: vi.fn()
    } as any

    authManagerMock = {
      createLinkSession: vi.fn(),
      resumeLinkSession: vi.fn()
    } as any

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: DB_TOKEN_PROVIDER,
          useValue: {}
        },
        {
          provide: Cache,
          useValue: {}
        },
        {
          provide: NotificationsManager,
          useValue: {}
        },
        { provide: HttpService, useValue: {} },
        { provide: FilesLockManager, useValue: {} },
        { provide: JwtService, useValue: {} },
        { provide: AuthManager, useValue: authManagerMock },
        { provide: UsersManager, useValue: usersManagerMock },
        { provide: UsersQueries, useValue: {} },
        { provide: AdminUsersManager, useValue: {} },
        { provide: AdminUsersQueries, useValue: {} },
        { provide: FilesQueries, useValue: {} },
        { provide: FilesManager, useValue: filesManagerMock },
        { provide: SpacesQueries, useValue: {} },
        { provide: SpacesManager, useValue: spacesManagerMock },
        { provide: SharesQueries, useValue: {} },
        { provide: SharesManager, useValue: {} },
        { provide: LinksQueries, useValue: linksQueriesMock },
        LinksManager
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<LinksManager>(LinksManager)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    linksQueriesMock.consumeLinkAccess.mockResolvedValue(true)
  })

  it('should be defined', () => {
    expect(service).toBeDefined()
  })

  describe('linkValidation', () => {
    it.each([false, true])('returns ok with sanitized owner and avatar with an established session set to %s', async (hasSession) => {
      const link = { ...baseLink }
      if (!hasSession) linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)
      const spaceLink = {
        owner: { login: 'jane' },
        share: { isDir: true, alias: 's-alias', name: 'Docs' },
        space: null
      } as any
      linksQueriesMock.spaceLink.mockResolvedValueOnce(spaceLink)
      vi.mocked(getAvatarBase64).mockResolvedValueOnce('base64-xxx')

      const req = hasSession ? { ...visitorRequest, user: new UserModel(link.user), linkSession } : visitorRequest
      const res = await service.linkValidation(link.uuid, req)

      expect(res.ok).toBe(true)
      expect(res.error).toBeNull()
      expect(res.link).toBe(spaceLink)
      expect((spaceLink.owner as any).login).toBeUndefined()
      expect(linksQueriesMock.linkFromUUID).toHaveBeenCalledTimes(hasSession ? 0 : 1)
      expect(linksQueriesMock.spaceLink).toHaveBeenCalledWith(link.uuid)
      expect(getAvatarBase64).toHaveBeenCalledWith('jane')
    })

    it('returns error and null link when uuid is not found', async () => {
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(undefined)

      const res = await service.linkValidation('missing-uuid', visitorRequest)

      expect(res.ok).toBe(false)
      expect(res.error).toBeDefined()
      expect(res.link).toBeNull()
    })

    it('returns unauthorized for a protected link without a session', async () => {
      const link = { ...baseLink, requireAuth: true }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)

      const res = await service.linkValidation(link.uuid, visitorRequest)

      expect(res.ok).toBe(false)
      expect(String(res.error).toLowerCase()).toContain('unauthorized')
      expect(res.link).toBeNull()
    })

    it('returns exceeded when nbAccess >= limitAccess', async () => {
      const link = { ...baseLink, limitAccess: 5, nbAccess: 5 }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)

      const res = await service.linkValidation(link.uuid, visitorRequest)

      expect(res.ok).toBe(false)
      expect(String(res.error).toLowerCase()).toContain('exceeded')
    })
  })

  describe('linkAccess', () => {
    const req = { ...visitorRequest, ip: '127.0.0.1' }
    const res: any = {}
    const fileLink = {
      space: null,
      share: { isDir: false, name: 'file.txt', alias: 'share-alias', hasParent: false, mtime: 0, mime: 'text/plain', size: 4, permissions: '' }
    } satisfies SpaceLink
    const fileSpace = new SpaceEnv({ realPath: '/files/file.txt' })

    it('streams a file when link targets a single file', async () => {
      const link = { ...baseLink, limitAccess: 10 }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)
      linksQueriesMock.spaceLink.mockResolvedValueOnce(fileLink)
      spacesManagerMock.resolveAccessibleSpace.mockResolvedValueOnce(fileSpace)
      const streamable: any = { some: 'stream' }
      filesManagerMock.sendFileFromSpace.mockReturnValueOnce({
        checks: vi.fn().mockResolvedValueOnce(undefined),
        stream: vi.fn().mockResolvedValueOnce(streamable)
      } as any)

      const result = await service.linkDownload(link.uuid, req, res)

      expect(result).toBe(streamable)
      expect(filesManagerMock.sendFileFromSpace).toHaveBeenCalledWith(fileSpace, fileLink.share.name)
      expect(linksQueriesMock.consumeLinkAccess).toHaveBeenCalledWith(link.uuid)
      expect(spacesManagerMock.resolveAccessibleSpace).toHaveBeenCalledWith(expect.objectContaining({ id: link.user.id }), ['shares', 'share-alias'])
    })

    it.each([
      { status: HttpStatus.NOT_FOUND, response: LINK_ERROR.NOT_FOUND },
      { status: HttpStatus.FORBIDDEN, response: LINK_ERROR.UNAUTHORIZED }
    ])('does not consume an access when the download target returns $status', async ({ status, response }) => {
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(baseLink)
      linksQueriesMock.spaceLink.mockResolvedValueOnce(fileLink)
      spacesManagerMock.resolveAccessibleSpace.mockRejectedValueOnce(new HttpException('Unable to access space', status))

      await expect(service.linkDownload(baseLink.uuid, req, res)).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST, response })

      expect(linksQueriesMock.consumeLinkAccess).not.toHaveBeenCalled()
      expect(filesManagerMock.sendFileFromSpace).not.toHaveBeenCalled()
    })

    it('propagates download target resolution failures without consuming an access', async () => {
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(baseLink)
      linksQueriesMock.spaceLink.mockResolvedValueOnce(fileLink)
      const error = new HttpException('Service unavailable', HttpStatus.SERVICE_UNAVAILABLE)
      spacesManagerMock.resolveAccessibleSpace.mockRejectedValueOnce(error)

      await expect(service.linkDownload(baseLink.uuid, req, res)).rejects.toBe(error)

      expect(linksQueriesMock.consumeLinkAccess).not.toHaveBeenCalled()
      expect(filesManagerMock.sendFileFromSpace).not.toHaveBeenCalled()
    })

    it('does not send a file when the remaining access is consumed by another request', async () => {
      const link = { ...baseLink, limitAccess: 1 }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)
      linksQueriesMock.spaceLink.mockResolvedValueOnce(fileLink)
      spacesManagerMock.resolveAccessibleSpace.mockResolvedValueOnce(fileSpace)
      linksQueriesMock.consumeLinkAccess.mockResolvedValueOnce(false)

      await expect(service.linkDownload(link.uuid, req, res)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        response: LINK_ERROR.EXCEEDED
      })

      expect(spacesManagerMock.resolveAccessibleSpace).toHaveBeenCalled()
      expect(linksQueriesMock.consumeLinkAccess).toHaveBeenCalledWith(link.uuid)
      expect(filesManagerMock.sendFileFromSpace).not.toHaveBeenCalled()
    })

    it('issues a new session and consumes an access for an unprotected link', async () => {
      const expiresAt = new Date(Date.now() + 3_600_000)
      const link = { ...baseLink, requireAuth: false, expiresAt, user: { id: '7', login: 'john', isActive: true } }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)

      const loginDto: any = { linkContext: link.uuid }
      authManagerMock.createLinkSession.mockResolvedValueOnce(loginDto)

      // cover: usersManager.updateAccesses.catch(...) should log an error when updateAccesses rejects
      const logErrorSpy = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined as any)
      usersManagerMock.updateAccesses.mockRejectedValueOnce(new Error('updateAccesses boom'))

      const result = await service.linkAccess(link.uuid, req, res)

      expect(result).toBe(loginDto)
      expect(linksQueriesMock.consumeLinkAccess).toHaveBeenCalledWith(link.uuid)
      expect(usersManagerMock.updateAccesses).toHaveBeenCalledWith(expect.anything(), req.ip, true)
      expect(authManagerMock.createLinkSession).toHaveBeenCalledWith(expect.objectContaining({ id: link.user.id }), link.uuid, expiresAt, res)
      // should log error when updateAccesses fails
      expect(logErrorSpy).toHaveBeenCalled()
    })

    it.each([
      { link: { ...baseLink, user: { ...baseLink.user, isActive: false } }, response: LINK_ERROR.DISABLED },
      { link: { ...baseLink, isAttached: false }, response: LINK_ERROR.NOT_FOUND }
    ])('rejects a link with status $response before issuing a session', async ({ link, response }) => {
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)

      await expect(service.linkAccess(link.uuid, req, res)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        response
      })
      expect(authManagerMock.createLinkSession).not.toHaveBeenCalled()
      expect(linksQueriesMock.consumeLinkAccess).not.toHaveBeenCalled()
    })

    it('keeps an authenticated directory session after the limit is reached without consuming another access', async () => {
      const user = new UserModel({ ...baseLink.user, exp: linkSession.expiresAt })
      const response: any = { user, linkContext: linkSession.uuid }
      authManagerMock.resumeLinkSession.mockReturnValueOnce(response)

      const result = await service.linkAccess(linkSession.uuid, { ...req, user, linkSession }, res)

      expect(result).toBe(response)
      expect(authManagerMock.resumeLinkSession).toHaveBeenCalledWith(user, linkSession)
      expect(linksQueriesMock.linkFromUUID).not.toHaveBeenCalled()
      expect(authManagerMock.createLinkSession).not.toHaveBeenCalled()
      expect(linksQueriesMock.consumeLinkAccess).not.toHaveBeenCalled()
    })

    it('downloads with an existing link session without consuming another access', async () => {
      const user = new UserModel({ ...baseLink.user, exp: linkSession.expiresAt })
      const streamable = { some: 'stream' } as any
      linksQueriesMock.spaceLink.mockResolvedValueOnce(fileLink)
      spacesManagerMock.resolveAccessibleSpace.mockResolvedValueOnce(fileSpace)
      filesManagerMock.sendFileFromSpace.mockReturnValueOnce({
        checks: vi.fn().mockResolvedValueOnce(undefined),
        stream: vi.fn().mockResolvedValueOnce(streamable)
      } as any)

      const result = await service.linkDownload(linkSession.uuid, { ...req, user, linkSession }, res)

      expect(result).toBe(streamable)
      expect(linksQueriesMock.linkFromUUID).not.toHaveBeenCalled()
      expect(linksQueriesMock.consumeLinkAccess).not.toHaveBeenCalled()
      expect(spacesManagerMock.resolveAccessibleSpace).toHaveBeenCalledWith(user, ['shares', fileLink.share.alias])
    })

    it('throws INTERNAL_SERVER_ERROR when file checks fail during streaming', async () => {
      const link = { ...baseLink, limitAccess: 10 }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)
      const spaceLink = {
        space: null,
        share: { isDir: false, name: 'bad.txt', alias: 'share' }
      } as any
      linksQueriesMock.spaceLink.mockReset()
      linksQueriesMock.spaceLink.mockResolvedValueOnce(spaceLink)

      spacesManagerMock.resolveAccessibleSpace.mockResolvedValueOnce(fileSpace)
      filesManagerMock.sendFileFromSpace.mockReturnValueOnce({
        checks: vi.fn().mockRejectedValueOnce(new Error('disk error')),
        stream: vi.fn()
      } as any)

      await expect(service.linkDownload(link.uuid, req, res)).rejects.toMatchObject({
        status: 500
      })
      expect(linksQueriesMock.consumeLinkAccess).toHaveBeenCalledWith(link.uuid)
    })

    it('does not issue a session when no access can be consumed', async () => {
      const link = { ...baseLink, limitAccess: 1 }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)
      linksQueriesMock.consumeLinkAccess.mockResolvedValueOnce(false)

      await expect(service.linkAccess(link.uuid, req, res)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        response: 'exceeded'
      })
      expect(authManagerMock.createLinkSession).not.toHaveBeenCalled()
    })

    it('reports expiration when the link expires during atomic access consumption', async () => {
      const link = { ...baseLink, expiresAt: new Date(Date.now() + 60_000) }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)
      linksQueriesMock.consumeLinkAccess.mockImplementationOnce(async () => {
        link.expiresAt = new Date(Date.now() - 1)
        return false
      })

      await expect(service.linkAccess(link.uuid, req, res)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        response: LINK_ERROR.EXPIRED
      })

      expect(authManagerMock.createLinkSession).not.toHaveBeenCalled()
    })
  })

  describe('linkAuthentication', () => {
    const req = { ...visitorRequest, ip: '10.0.0.1' }
    const res: any = {}

    it('returns cookies when password is correct', async () => {
      const expiresAt = new Date(Date.now() + 3_600_000)
      const link = { ...baseLink, requireAuth: true, expiresAt }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)
      usersManagerMock.compareUserPassword.mockResolvedValueOnce(true)
      // usersManagerMock.updateAccesses.mockResolvedValueOnce(undefined) // removed to ensure rejection is hit
      const loginDto: any = { linkContext: link.uuid }
      authManagerMock.createLinkSession.mockResolvedValueOnce(loginDto)

      // cover: usersManager.updateAccesses.catch(...) should log an error when updateAccesses rejects (success flow)
      const logErrorSpy = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined as any)
      usersManagerMock.updateAccesses.mockRejectedValueOnce(new Error('updateAccesses auth success boom'))

      const result = await service.linkAuthentication(link.uuid, { password: 'secret' }, req, res)

      expect(result).toBe(loginDto)
      expect(usersManagerMock.validatePasswordAttempts).toHaveBeenCalledWith(expect.objectContaining({ id: link.user.id }))
      expect(usersManagerMock.compareUserPassword).toHaveBeenCalledWith(link.user.id, 'secret')
      expect(linksQueriesMock.consumeLinkAccess).toHaveBeenCalledWith(link.uuid)
      expect(usersManagerMock.updateAccesses).toHaveBeenCalledWith(expect.anything(), req.ip, true)
      expect(authManagerMock.createLinkSession).toHaveBeenCalledWith(expect.objectContaining({ id: link.user.id }), link.uuid, expiresAt, res)
      // should log error when updateAccesses fails in successful authentication
      expect(logErrorSpy).toHaveBeenCalled()
    })

    it('does not consume access or issue cookies when the link expires during password verification', async () => {
      const link = { ...baseLink, requireAuth: true, expiresAt: new Date(Date.now() + 60_000) }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)
      usersManagerMock.compareUserPassword.mockImplementationOnce(async () => {
        link.expiresAt = new Date(Date.now() - 1)
        return true
      })
      usersManagerMock.updateAccesses.mockResolvedValueOnce(undefined)

      await expect(service.linkAuthentication(link.uuid, { password: 'secret' }, req, res)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        response: LINK_ERROR.EXPIRED
      })

      expect(linksQueriesMock.consumeLinkAccess).not.toHaveBeenCalled()
      expect(authManagerMock.createLinkSession).not.toHaveBeenCalled()
    })

    it('throws FORBIDDEN when password is incorrect', async () => {
      const link = { ...baseLink, requireAuth: true }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)
      usersManagerMock.compareUserPassword.mockResolvedValueOnce(false)
      usersManagerMock.updateAccesses.mockResolvedValueOnce(undefined)

      await expect(service.linkAuthentication(link.uuid, { password: 'bad' }, req, res)).rejects.toMatchObject({ status: 403 })
    })

    it('rejects a temporarily locked link before comparing its password', async () => {
      const link = { ...baseLink, requireAuth: true }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(link)
      usersManagerMock.validatePasswordAttempts.mockRejectedValueOnce(new HttpException('Account locked', HttpStatus.FORBIDDEN))

      await expect(service.linkAuthentication(link.uuid, { password: 'secret' }, req, res)).rejects.toMatchObject({ status: 403 })
      expect(usersManagerMock.compareUserPassword).not.toHaveBeenCalled()
      expect(usersManagerMock.updateAccesses).not.toHaveBeenCalled()
    })

    it('throws BAD_REQUEST when link is invalid (e.g., expired)', async () => {
      const expired = { ...baseLink, expiresAt: new Date(Date.now() - 60_000) }
      linksQueriesMock.linkFromUUID.mockResolvedValueOnce(expired)

      await expect(service.linkAuthentication(expired.uuid, { password: 'whatever' }, req, res)).rejects.toMatchObject({
        status: 400
      })
    })
  })
})
