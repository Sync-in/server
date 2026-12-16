import { Test, TestingModule } from '@nestjs/testing'
import { GUARDS_METADATA } from '@nestjs/common/constants'
import { ContextInterceptor } from '../../../../infrastructure/context/interceptors/context.interceptor.js'
import { ContextManager } from '../../../../infrastructure/context/services/context-manager.service.js'
import { SpaceGuard } from '../../../spaces/guards/space.guard.js'
import { SpacesManager } from '../../../spaces/services/spaces-manager.service.js'
import { FILE_MODE } from '../../core/constants/operations.js'
import { ONLY_OFFICE_CONTEXT } from './only-office.constants.js'
import { OnlyOfficeManager } from './only-office-manager.service.js'
import { OnlyOfficeController } from './only-office.controller.js'
import { OnlyOfficeGuard } from './only-office.guard.js'

describe(OnlyOfficeController.name, () => {
  let controller: OnlyOfficeController

  const filesOnlyOfficeManagerMock = {
    getSettings: vi.fn(),
    getDocument: vi.fn(),
    callBack: vi.fn()
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    const module: TestingModule = await Test.createTestingModule({
      controllers: [OnlyOfficeController],
      providers: [
        { provide: OnlyOfficeManager, useValue: filesOnlyOfficeManagerMock },
        { provide: SpacesManager, useValue: {} },
        ContextManager,
        ContextInterceptor
      ]
    }).compile()

    controller = module.get<OnlyOfficeController>(OnlyOfficeController)
  })

  it('should be defined', () => {
    expect(controller).toBeDefined()
  })

  it('should use access authentication for settings and editor authentication for document routes', () => {
    expect(Reflect.getMetadata(ONLY_OFFICE_CONTEXT, controller.onlyOfficeSettings)).toBeUndefined()
    expect(Reflect.getMetadata(GUARDS_METADATA, controller.onlyOfficeSettings)).toEqual([SpaceGuard])

    for (const handler of [controller.onlyOfficeDocument, controller.onlyOfficeCallBack]) {
      expect(Reflect.getMetadata(ONLY_OFFICE_CONTEXT, handler)).toBe(true)
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([OnlyOfficeGuard, SpaceGuard])
    }
  })

  describe('onlyOfficeSettings', () => {
    it.each([undefined, '1'] as const)('passes the requested revision and readOnly=%s to the settings manager', async (readOnly) => {
      const user: any = { id: 1 }
      const space: any = { id: 'space-1' }
      const req: any = { headers: {}, params: {}, query: {}, user, space }
      const revisionId = '20250101T120000000Z-00000000-0000-4000-8000-000000000001'
      const expected = { config: 'ok', mode: FILE_MODE.VIEW }
      filesOnlyOfficeManagerMock.getSettings.mockResolvedValue(expected)

      const result = await controller.onlyOfficeSettings(req, revisionId, readOnly)

      expect(filesOnlyOfficeManagerMock.getSettings).toHaveBeenCalledTimes(1)
      expect(filesOnlyOfficeManagerMock.getSettings).toHaveBeenCalledWith(user, space, req, revisionId, readOnly === '1')
      expect(result).toBe(expected)
    })

    it('passes the current document to the manager when no revision is requested', async () => {
      const user: any = { id: 2 }
      const space: any = { id: 'space-2' }
      const req: any = { headers: { 'x-test': '1' }, user, space }
      const expected = { config: 'ok', mode: FILE_MODE.EDIT }
      filesOnlyOfficeManagerMock.getSettings.mockResolvedValue(expected)

      const result = await controller.onlyOfficeSettings(req)

      expect(filesOnlyOfficeManagerMock.getSettings).toHaveBeenCalledWith(user, space, req, undefined, false)
      expect(result).toBe(expected)
    })
  })

  describe('onlyOfficeDocument', () => {
    it('should delegate document retrieval to the manager', async () => {
      const req: any = { params: { '*': 'path/to/file' } }
      const res: any = { header: vi.fn(), status: vi.fn().mockReturnThis() }
      const stream: any = { readable: true }
      filesOnlyOfficeManagerMock.getDocument.mockResolvedValue(stream)

      const result = await controller.onlyOfficeDocument(req, res)

      expect(filesOnlyOfficeManagerMock.getDocument).toHaveBeenCalledTimes(1)
      expect(filesOnlyOfficeManagerMock.getDocument).toHaveBeenCalledWith(req, res)
      expect(result).toBe(stream)
    })
  })

  describe('onlyOfficeCallBack', () => {
    it('should forward callback data to the manager', async () => {
      const user: any = { id: 3 }
      const space: any = { id: 'space-3' }
      const token = 'jwt-token'
      const expected = { ok: true }
      filesOnlyOfficeManagerMock.callBack.mockResolvedValue(expected)

      const result = await controller.onlyOfficeCallBack(user, space, token)

      expect(filesOnlyOfficeManagerMock.callBack).toHaveBeenCalledTimes(1)
      expect(filesOnlyOfficeManagerMock.callBack).toHaveBeenCalledWith(user, space, token)
      expect(result).toBe(expected)
    })
  })
})
