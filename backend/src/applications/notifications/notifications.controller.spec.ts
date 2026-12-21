import { type ExecutionContext, HttpStatus, StandardSchemaValidationPipe } from '@nestjs/common'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test, TestingModule } from '@nestjs/testing'
import { API_NOTIFICATIONS } from './constants/routes.js'
import { NotificationsController } from './notifications.controller.js'
import { NotificationsManager } from './services/notifications-manager.service.js'
import { Mocked } from 'vitest'

describe(NotificationsController.name, () => {
  let app: NestFastifyApplication
  let controller: NotificationsController
  const notificationsManagerMock: Mocked<NotificationsManager> = {
    list: vi.fn(),
    wasRead: vi.fn(),
    delete: vi.fn()
  } as unknown as Mocked<NotificationsManager>

  const user = { id: '1', login: 'john.doe' } as any

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [NotificationsController],
      providers: [{ provide: NotificationsManager, useValue: notificationsManagerMock }]
    }).compile()

    controller = module.get<NotificationsController>(NotificationsController)
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter())
    app.useGlobalGuards({
      canActivate(context: ExecutionContext) {
        context.switchToHttp().getRequest().user = user
        return true
      }
    })
    app.useGlobalPipes(new StandardSchemaValidationPipe())
    await app.init()
    await app.getHttpAdapter().getInstance().ready()
  })

  afterAll(async () => {
    await app.close()
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should be defined', () => {
    expect(controller).toBeDefined()
  })

  it('list() should return notifications and call manager.list with user', async () => {
    const notifications = [{ id: '10' }, { id: '9007199254740993' }] as any
    notificationsManagerMock.list.mockResolvedValueOnce(notifications)

    await expect(controller.list(user)).resolves.toBe(notifications)
    expect(notificationsManagerMock.list).toHaveBeenCalledTimes(1)
    expect(notificationsManagerMock.list).toHaveBeenCalledWith(user)
  })

  it('listUnread() should return unread notifications and call manager.list with unread=true', async () => {
    const notifications = [{ id: '12' }] as any
    notificationsManagerMock.list.mockResolvedValueOnce(notifications)

    await expect(controller.listUnread(user)).resolves.toBe(notifications)
    expect(notificationsManagerMock.list).toHaveBeenCalledTimes(1)
    expect(notificationsManagerMock.list).toHaveBeenCalledWith(user, true)
  })

  it('deleteAll() should call manager.delete with user only', async () => {
    notificationsManagerMock.delete.mockResolvedValueOnce(undefined)

    await expect(controller.deleteAll(user)).resolves.toBeUndefined()
    expect(notificationsManagerMock.delete).toHaveBeenCalledTimes(1)
    expect(notificationsManagerMock.delete).toHaveBeenCalledWith(user)
  })

  it.each([
    ['PATCH', 'wasRead'],
    ['DELETE', 'delete']
  ] as const)('%s preserves a notification id outside the safe integer range', async (method, operation) => {
    const notificationId = '9007199254740993'
    const response = await app.inject({ method, url: `${API_NOTIFICATIONS}/${notificationId}` })

    expect(response.statusCode).toBe(HttpStatus.OK)
    expect(notificationsManagerMock[operation]).toHaveBeenCalledTimes(1)
    expect(notificationsManagerMock[operation]).toHaveBeenCalledWith(user, notificationId)
  })
})
