import { Test, TestingModule } from '@nestjs/testing'
import { GUARDS_METADATA } from '@nestjs/common/constants'
import { SpaceGuard } from '../../../spaces/guards/space.guard.js'
import { SpacesManager } from '../../../spaces/services/spaces-manager.service.js'
import { FILE_MODE } from '../../core/constants/operations.js'
import { X_OFFICE_CONTEXT } from './x-office.constants.js'
import { XOfficeManager } from './x-office-manager.service.js'
import { XOfficeController } from './x-office.controller.js'
import { XOfficeGuard } from './x-office.guard.js'

describe(XOfficeController.name, () => {
  let controller: XOfficeController

  const filesXOfficeManagerMock = {
    getSettings: vi.fn(),
    getDocument: vi.fn(),
    callBack: vi.fn()
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    const module: TestingModule = await Test.createTestingModule({
      controllers: [XOfficeController],
      providers: [
        { provide: XOfficeManager, useValue: filesXOfficeManagerMock },
        { provide: SpacesManager, useValue: {} }
      ]
    }).compile()

    controller = module.get<XOfficeController>(XOfficeController)
  })

  it('should be defined', () => {
    expect(controller).toBeDefined()
  })

  it('should use access authentication for settings and editor authentication for document routes', () => {
    expect(Reflect.getMetadata(X_OFFICE_CONTEXT, controller.xOfficeSettings)).toBeUndefined()
    expect(Reflect.getMetadata(GUARDS_METADATA, controller.xOfficeSettings)).toEqual([SpaceGuard])

    for (const handler of [controller.xOfficeDocument, controller.xOfficeCallBack]) {
      expect(Reflect.getMetadata(X_OFFICE_CONTEXT, handler)).toBe(true)
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([XOfficeGuard, SpaceGuard])
    }
  })

  describe('xOfficeSettings', () => {
    it.each([undefined, '1'] as const)('passes the requested revision and readOnly=%s to the settings manager', async (readOnly) => {
      const user: any = { id: 1 }
      const space: any = { id: 'space-1' }
      const req: any = { headers: {}, params: {}, query: {}, user, space }
      const revisionId = '20250101T120000000Z-00000000-0000-4000-8000-000000000001'
      const expected = { config: 'ok', mode: FILE_MODE.VIEW }
      filesXOfficeManagerMock.getSettings.mockResolvedValue(expected)

      const result = await controller.xOfficeSettings(req, revisionId, readOnly)

      expect(filesXOfficeManagerMock.getSettings).toHaveBeenCalledTimes(1)
      expect(filesXOfficeManagerMock.getSettings).toHaveBeenCalledWith(user, space, req, revisionId, readOnly === '1')
      expect(result).toBe(expected)
    })

    it('passes the current document to the manager when no revision is requested', async () => {
      const user: any = { id: 2 }
      const space: any = { id: 'space-2' }
      const req: any = { headers: { 'x-test': '1' }, user, space }
      const expected = { config: 'ok', mode: FILE_MODE.EDIT }
      filesXOfficeManagerMock.getSettings.mockResolvedValue(expected)

      const result = await controller.xOfficeSettings(req)

      expect(filesXOfficeManagerMock.getSettings).toHaveBeenCalledWith(user, space, req, undefined, false)
      expect(result).toBe(expected)
    })
  })

  describe('xOfficeDocument', () => {
    it('should delegate document retrieval to the manager', async () => {
      const req: any = { params: { '*': 'path/to/file' } }
      const res: any = { header: vi.fn(), status: vi.fn().mockReturnThis() }
      const stream: any = { readable: true }
      filesXOfficeManagerMock.getDocument.mockResolvedValue(stream)

      const result = await controller.xOfficeDocument(req, res)

      expect(filesXOfficeManagerMock.getDocument).toHaveBeenCalledTimes(1)
      expect(filesXOfficeManagerMock.getDocument).toHaveBeenCalledWith(req, res)
      expect(result).toBe(stream)
    })
  })

  describe('xOfficeCallBack', () => {
    it('should forward callback data to the manager', async () => {
      const user: any = { id: 3 }
      const space: any = { id: 'space-3' }
      const token = 'jwt-token'
      const expected = { ok: true }
      filesXOfficeManagerMock.callBack.mockResolvedValue(expected)

      const result = await controller.xOfficeCallBack(user, space, token)

      expect(filesXOfficeManagerMock.callBack).toHaveBeenCalledTimes(1)
      expect(filesXOfficeManagerMock.callBack).toHaveBeenCalledWith(user, space, token)
      expect(result).toBe(expected)
    })
  })
})
