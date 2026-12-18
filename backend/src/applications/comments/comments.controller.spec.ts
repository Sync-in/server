import { Test, TestingModule } from '@nestjs/testing'
import { Cache } from '../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../infrastructure/database/constants.js'
import { FilesQueries } from '../files/core/services/files-queries.service.js'
import { LinksQueries } from '../links/services/links-queries.service.js'
import { NotificationsManager } from '../notifications/services/notifications-manager.service.js'
import { SharesManager } from '../shares/services/shares-manager.service.js'
import { SharesQueries } from '../shares/services/shares-queries.service.js'
import { SpacesManager } from '../spaces/services/spaces-manager.service.js'
import { SpacesQueries } from '../spaces/services/spaces-queries.service.js'
import { UsersQueries } from '../users/services/users-queries.service.js'
import { CommentsController } from './comments.controller.js'
import { CommentsManager } from './services/comments-manager.service.js'
import { CommentsQueries } from './services/comments-queries.service.js'
import { FilesQuotaManager } from '../files/quota/services/files-quota-manager.service.js'
import { Mocked } from 'vitest'

describe(CommentsController.name, () => {
  let commentsController: CommentsController
  let commentsManager: Mocked<CommentsManager>

  const user: any = { id: 'user-1' }
  const space: any = { id: 'space-1' }

  const commentsSample = [
    { id: '9007199254740995', fileId: '9007199254740993' },
    { id: '9007199254740997', fileId: '9007199254740993' }
  ] as any
  const commentSample = { id: '9007199254740995', fileId: '9007199254740993', content: 'hello' } as any

  const commentsManagerMock: Mocked<CommentsManager> = {
    getComments: vi.fn(),
    createComment: vi.fn(),
    updateComment: vi.fn(),
    deleteComment: vi.fn(),
    getRecents: vi.fn()
  } as any

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [CommentsController],
      providers: [
        { provide: NotificationsManager, useValue: {} },
        { provide: DB_TOKEN_PROVIDER, useValue: {} },
        { provide: Cache, useValue: {} },
        { provide: CommentsManager, useValue: commentsManagerMock },
        { provide: FilesQuotaManager, useValue: {} },
        CommentsQueries,
        SpacesManager,
        SpacesQueries,
        FilesQueries,
        SharesManager,
        SharesQueries,
        UsersQueries,
        LinksQueries
      ]
    }).compile()

    commentsController = module.get<CommentsController>(CommentsController)
    commentsManager = module.get(CommentsManager)
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should be defined', () => {
    expect(commentsController).toBeDefined()
  })

  it('getFromSpace calls CommentsManager.getComments and returns the list', async () => {
    commentsManager.getComments.mockResolvedValueOnce(commentsSample)

    const res = await commentsController.getFromSpace(user, space)

    expect(commentsManager.getComments).toHaveBeenCalledTimes(1)
    expect(commentsManager.getComments).toHaveBeenCalledWith(user, space)
    expect(res).toEqual([
      { id: '9007199254740995', fileId: '9007199254740993' },
      { id: '9007199254740997', fileId: '9007199254740993' }
    ])
  })

  it('createFromSpace calls CommentsManager.createComment and returns the created comment', async () => {
    const dto = { fileId: '-42', content: 'new comment' }
    commentsManager.createComment.mockResolvedValueOnce(commentSample)

    const res = await commentsController.createFromSpace(user, space, dto)

    expect(commentsManager.createComment).toHaveBeenCalledTimes(1)
    expect(commentsManager.createComment).toHaveBeenCalledWith(user, space, dto)
    expect(res).toEqual({ id: '9007199254740995', fileId: '9007199254740993', content: 'hello' })
  })

  it('updateFromSpace calls CommentsManager.updateComment and returns the updated comment', async () => {
    const dto = { commentId: '9007199254740995', fileId: '9007199254740993', content: 'updated' }
    const updated = { ...commentSample, content: 'updated' }
    commentsManager.updateComment.mockResolvedValueOnce(updated)

    const res = await commentsController.updateFromSpace(user, space, dto)

    expect(commentsManager.updateComment).toHaveBeenCalledTimes(1)
    expect(commentsManager.updateComment).toHaveBeenCalledWith(user, space, dto)
    expect(res).toEqual({ id: '9007199254740995', fileId: '9007199254740993', content: 'updated' })
  })

  it('deleteFromSpace calls CommentsManager.deleteComment', async () => {
    const dto = { commentId: '9007199254740995', fileId: '9007199254740993' }
    commentsManager.deleteComment.mockResolvedValueOnce(undefined)

    await expect(commentsController.deleteFromSpace(user, space, dto)).resolves.toBeUndefined()

    expect(commentsManager.deleteComment).toHaveBeenCalledTimes(1)
    expect(commentsManager.deleteComment).toHaveBeenCalledWith(user, space, dto)
  })

  it('getRecents calls CommentsManager.getRecents with the provided limit', async () => {
    const recents = [{ id: '1' }] as any
    commentsManager.getRecents.mockResolvedValueOnce(recents)

    const res = await commentsController.getRecents(user, 5 as any)

    expect(commentsManager.getRecents).toHaveBeenCalledTimes(1)
    expect(commentsManager.getRecents).toHaveBeenCalledWith(user, 5)
    expect(res).toEqual(recents)
  })

  it('getRecents uses the default limit (25) when not provided', async () => {
    const recents = [{ id: '2' }] as any
    commentsManager.getRecents.mockResolvedValueOnce(recents)

    // Call with undefined to trigger the parameter default value
    const res = await commentsController.getRecents(user, undefined as any)

    expect(commentsManager.getRecents).toHaveBeenCalledTimes(1)
    expect(commentsManager.getRecents).toHaveBeenCalledWith(user, 25)
    expect(res).toEqual(recents)
  })
})
