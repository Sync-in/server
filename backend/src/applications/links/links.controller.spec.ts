import { StreamableFile } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { AuthManager } from '../../authentication/auth.service.js'
import { AuthRateLimitGuard } from '../../authentication/guards/auth-rate-limit.guard.js'
import { AuthTokenOptionalGuard } from '../../authentication/guards/auth-token-optional.guard.js'
import { LinksController } from './links.controller.js'
import { LinksManager } from './services/links-manager.service.js'
import { Mock } from 'vitest'

describe(LinksController.name, () => {
  let controller: LinksController
  let linksManager: {
    linkValidation: Mock
    linkAccess: Mock
    linkDownload: Mock
    linkAuthentication: Mock
  }

  beforeAll(async () => {
    linksManager = {
      linkValidation: vi.fn(),
      linkAccess: vi.fn(),
      linkDownload: vi.fn(),
      linkAuthentication: vi.fn()
    }

    const testingModuleBuilder = Test.createTestingModule({
      controllers: [LinksController],
      providers: [
        { provide: LinksManager, useValue: linksManager },
        { provide: AuthManager, useValue: { clearLinkCookie: vi.fn() } }
      ]
    })
    testingModuleBuilder.overrideGuard(AuthRateLimitGuard).useValue({ canActivate: () => true })
    testingModuleBuilder.overrideGuard(AuthTokenOptionalGuard).useValue({ canActivate: () => true })
    const module: TestingModule = await testingModuleBuilder.compile()

    controller = module.get<LinksController>(LinksController)
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should be defined', () => {
    expect(controller).toBeDefined()
  })

  describe('linkValidation', () => {
    it('should forward the validated link session and return the validation result', async () => {
      const uuid = 'test-uuid-1'
      const req = {
        user: { id: '123', login: 'john' },
        linkSession: { uuid, userId: '123', csrf: 'csrf', expiresAt: 123 }
      } as any
      const expected = {
        error: null,
        ok: true,
        link: { space: { name: 'My Link', alias: uuid } }
      } as const

      linksManager.linkValidation.mockResolvedValue(expected)

      const result = await controller.linkValidation(uuid, req)

      expect(linksManager.linkValidation).toHaveBeenCalledTimes(1)
      expect(linksManager.linkValidation).toHaveBeenCalledWith(uuid, req)
      expect(result).toBe(expected)
    })
  })

  describe('linkDownload', () => {
    it('should forward to LinksManager.linkDownload and return a StreamableFile', async () => {
      const uuid = 'test-uuid-2'
      const req = { user: { id: '42' } } as any
      const res = {} as any
      const file = new StreamableFile(Buffer.from('data'))

      linksManager.linkDownload.mockResolvedValue(file)

      const result = await controller.linkDownload(uuid, req, res)

      expect(linksManager.linkDownload).toHaveBeenCalledTimes(1)
      expect(linksManager.linkDownload).toHaveBeenCalledWith(uuid, req, res)
      expect(result).toBe(file)
    })
  })

  describe('linkAccess', () => {
    it('should forward to LinksManager.linkAccess and return the link session', async () => {
      const uuid = 'test-uuid-3'
      const req = { user: { id: '43' } } as any
      const res = {} as any
      const loginResponse = { linkContext: uuid, csrf: 'csrf', expiresAt: 123 } as any

      linksManager.linkAccess.mockResolvedValue(loginResponse)

      const result = await controller.linkAccess(uuid, req, res)

      expect(linksManager.linkAccess).toHaveBeenCalledTimes(1)
      expect(linksManager.linkAccess).toHaveBeenCalledWith(uuid, req, res)
      expect(result).toBe(loginResponse)
    })
  })

  describe('linkAuthentication', () => {
    it('should call LinksManager.linkAuthentication with provided params and return its result', async () => {
      const uuid = 'test-uuid-4'
      const body = { password: 'secret' }
      const req = { user: { id: '7' } } as any
      const res = {} as any
      const expectedLogin = { linkContext: uuid, csrf: 'csrf', expiresAt: 123 } as any

      linksManager.linkAuthentication.mockResolvedValue(expectedLogin)

      const result = await controller.linkAuthentication(uuid, body, req, res)

      expect(linksManager.linkAuthentication).toHaveBeenCalledTimes(1)
      expect(linksManager.linkAuthentication).toHaveBeenCalledWith(uuid, body, req, res)
      expect(result).toBe(expectedLogin)
    })
  })
})
