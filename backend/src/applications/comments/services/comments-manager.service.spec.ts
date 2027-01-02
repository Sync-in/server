import { HttpException, HttpStatus } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { Cache } from '../../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import type { FileProps } from '../../files/core/interfaces/file-props.interface.js'
import { FilesQueries } from '../../files/core/services/files-queries.service.js'
import { dirName, fileName, getProps, isPathExists } from '../../files/core/utils/files.js'
import { NotificationsManager } from '../../notifications/services/notifications-manager.service.js'
import { SharesQueries } from '../../shares/services/shares-queries.service.js'
import { SpacesManager } from '../../spaces/services/spaces-manager.service.js'
import { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import { UsersManager } from '../../users/services/users-manager.service.js'
import { CommentsManager } from './comments-manager.service.js'
import { CommentsQueries } from './comments-queries.service.js'
import { Mock } from 'vitest'

// Mocks of the file utilities used by the service
vi.mock('../../files/core/utils/files.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../files/core/utils/files.js')>()
  return {
    ...actual,
    isPathExists: vi.fn(),
    getProps: vi.fn(),
    dirName: vi.fn(),
    fileName: vi.fn()
  }
})

describe(CommentsManager.name, () => {
  let commentsManager: CommentsManager
  let commentQueries: {
    getComments: Mock
    createComment: Mock
    updateComment: Mock
    deleteComment: Mock
    getRecentsFromUser: Mock
    membersToNotify: Mock
  }
  let filesQueries: {
    getSpaceFileId: Mock
    getOrCreateSpaceFile: Mock
  }
  let notificationsManager: { create: Mock }
  let spacesManager: { resolveAccessibleSpace: Mock }
  let spacesQueries: { spaces: Mock; getSpaceRoots: Mock }
  let usersManager: { fromUserId: Mock }
  let sharesQueries: { shareRootFiles: Mock; shareEnv: Mock }

  const user = { id: '42', email: 'john@doe.tld' } as any

  const makeSpace = (overrides: Partial<any> = {}) =>
    ({
      realPath: '/real/path',
      url: '/space/folder/file.txt',
      dbFile: {
        path: 'folder',
        ownerId: '42',
        spaceExternalRootId: null,
        shareExternalId: null
      },
      ...overrides
    }) as any

  beforeAll(async () => {
    commentQueries = {
      getComments: vi.fn(),
      createComment: vi.fn(),
      updateComment: vi.fn(),
      deleteComment: vi.fn(),
      getRecentsFromUser: vi.fn(),
      membersToNotify: vi.fn()
    }
    filesQueries = {
      getSpaceFileId: vi.fn(),
      getOrCreateSpaceFile: vi.fn()
    }
    notificationsManager = {
      create: vi.fn().mockResolvedValue(undefined)
    }
    spacesManager = { resolveAccessibleSpace: vi.fn() }
    spacesQueries = { spaces: vi.fn(), getSpaceRoots: vi.fn() }
    usersManager = { fromUserId: vi.fn() }
    sharesQueries = { shareRootFiles: vi.fn(), shareEnv: vi.fn() }
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: DB_TOKEN_PROVIDER,
          useValue: {}
        },
        { provide: Cache, useValue: {} },
        { provide: NotificationsManager, useValue: notificationsManager },
        { provide: CommentsManager, useClass: CommentsManager },
        { provide: CommentsQueries, useValue: commentQueries },
        { provide: FilesQueries, useValue: filesQueries },
        { provide: SpacesManager, useValue: spacesManager },
        { provide: UsersManager, useValue: usersManager },
        { provide: SpacesQueries, useValue: spacesQueries },
        { provide: SharesQueries, useValue: sharesQueries }
      ]
    }).compile()

    commentsManager = module.get<CommentsManager>(CommentsManager)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(isPathExists).mockResolvedValue(true)
    vi.mocked(getProps).mockResolvedValue({ name: 'file.txt', path: 'folder' } as FileProps)
    vi.mocked(dirName).mockReturnValue('/space/folder')
    vi.mocked(fileName).mockReturnValue('file.txt')
    filesQueries.getOrCreateSpaceFile.mockImplementation(async (fileId: string) => fileId)
    spacesManager.resolveAccessibleSpace.mockReset().mockResolvedValue(makeSpace())
    spacesQueries.spaces.mockReset().mockResolvedValue([])
    spacesQueries.getSpaceRoots.mockReset().mockResolvedValue([])
    usersManager.fromUserId.mockReset().mockImplementation(async (id: string) => ({ id, isActive: true, havePermission: () => true }))
    sharesQueries.shareRootFiles.mockReset().mockResolvedValue([])
    sharesQueries.shareEnv.mockReset().mockResolvedValue(undefined)
  })

  it('should be defined', () => {
    expect(commentsManager).toBeDefined()
  })

  describe('getComments', () => {
    it('returns [] if no fileId', async () => {
      filesQueries.getSpaceFileId.mockResolvedValue(undefined)

      const res = await commentsManager.getComments(user, makeSpace())

      expect(res).toEqual([])
      expect(filesQueries.getSpaceFileId).toHaveBeenCalledTimes(1)
      expect(commentQueries.getComments).not.toHaveBeenCalled()
    })

    it('returns comments if fileId is valid', async () => {
      filesQueries.getSpaceFileId.mockResolvedValue('123')
      const expected = [{ id: '1' }, { id: '2' }]
      commentQueries.getComments.mockResolvedValue(expected)

      const res = await commentsManager.getComments(user, makeSpace())

      expect(filesQueries.getSpaceFileId).toHaveBeenCalled()
      expect(commentQueries.getComments).toHaveBeenCalledWith('42', true, '123')
      expect(res).toBe(expected)
    })

    it('throws NOT_FOUND if path does not exist', async () => {
      vi.mocked(isPathExists).mockResolvedValue(false)

      await expect(commentsManager.getComments(user, makeSpace())).rejects.toThrow(HttpException)
      await expect(commentsManager.getComments(user, makeSpace())).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND })
    })
  })

  describe('createComment', () => {
    it("rejects on external root/share at path '.'", async () => {
      const space = makeSpace({
        dbFile: { path: '.', ownerId: '42', spaceExternalRootId: 'ext', shareExternalId: null }
      })
      await expect(commentsManager.createComment(user, space, { fileId: '0', content: 'Hi' } as any)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST
      })

      const space2 = makeSpace({
        dbFile: { path: '.', ownerId: '42', spaceExternalRootId: null, shareExternalId: 'shr' }
      })
      await expect(commentsManager.createComment(user, space2, { fileId: '0', content: 'Hi' } as any)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST
      })
    })

    it('rejects BAD_REQUEST if provided fileId mismatches', async () => {
      filesQueries.getOrCreateSpaceFile.mockRejectedValueOnce(new HttpException('File id mismatch', HttpStatus.BAD_REQUEST))

      await expect(commentsManager.createComment(user, makeSpace(), { fileId: '101', content: 'x' } as any)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST
      })
    })

    it('uses getOrCreate when fileId > 0 but file is not yet indexed', async () => {
      const space = makeSpace()
      const fileProps = { name: 'file.txt', path: 'folder', id: undefined }
      filesQueries.getOrCreateSpaceFile.mockResolvedValue('77')
      commentQueries.createComment.mockResolvedValue('1')
      commentQueries.getComments.mockResolvedValue([{ id: '1', fileId: '77', content: 'hi' }])
      commentQueries.membersToNotify.mockResolvedValue([])

      const res = await commentsManager.createComment(user, space, { fileId: '42', content: 'hi' } as any)

      expect(filesQueries.getSpaceFileId).not.toHaveBeenCalled()
      expect(filesQueries.getOrCreateSpaceFile).toHaveBeenCalledWith('42', fileProps, space.dbFile, { rejectIdMismatch: true })
      expect(commentQueries.createComment).toHaveBeenCalledWith('42', '77', 'hi')
      expect(res).toMatchObject({ id: '1', fileId: '77', content: 'hi' })
    })

    it('uses getOrCreate when fileId < 0', async () => {
      const space = makeSpace()
      const fileProps = { name: 'file.txt', path: 'folder', id: undefined }
      filesQueries.getOrCreateSpaceFile.mockResolvedValue('555')
      commentQueries.createComment.mockResolvedValue('777')
      commentQueries.getComments.mockResolvedValue([{ id: '777', fileId: '555', content: 'hello' }])
      // Force a rejection in notify() to cover the catch attached to this.notify(...) in createComment
      commentQueries.membersToNotify.mockRejectedValueOnce(new Error('members failed'))
      const loggerSpy = vi.spyOn(commentsManager['logger'], 'error').mockImplementation(() => undefined as any)

      const res = await commentsManager.createComment(user, space, { fileId: '-1', content: 'hello' } as any)
      // Let the microtask run the catch of createComment
      await new Promise((r) => setImmediate(r))

      expect(filesQueries.getOrCreateSpaceFile).toHaveBeenCalledWith('-1', fileProps, space.dbFile, { rejectIdMismatch: true })
      expect(filesQueries.getSpaceFileId).not.toHaveBeenCalled()
      expect(commentQueries.createComment).toHaveBeenCalledWith('42', '555', 'hello')
      expect(notificationsManager.create).not.toHaveBeenCalled()
      expect(res).toEqual({ id: '777', fileId: '555', content: 'hello' })
      // Verify that the catch of createComment logged the error
      expect(loggerSpy).toHaveBeenCalledWith(expect.objectContaining({ tag: 'createComment' }))
      loggerSpy.mockRestore()
    })

    it('rejects NOT_FOUND if the created comment is gone when fetched', async () => {
      commentQueries.createComment.mockResolvedValueOnce('1')
      commentQueries.getComments.mockResolvedValueOnce([])
      commentQueries.membersToNotify.mockResolvedValueOnce([])

      await expect(commentsManager.createComment(user, makeSpace(), { fileId: '10', content: 'comment' })).rejects.toMatchObject({
        status: HttpStatus.NOT_FOUND,
        response: 'Comment not found'
      })

      expect(commentQueries.createComment).toHaveBeenCalledWith('42', '10', 'comment')
      expect(commentQueries.getComments).toHaveBeenCalledWith('42', true, null, '1')
    })

    it('notifies members when present', async () => {
      filesQueries.getOrCreateSpaceFile.mockResolvedValue('10')
      filesQueries.getSpaceFileId.mockResolvedValue('10')
      commentQueries.createComment.mockResolvedValue('1')
      commentQueries.getComments.mockResolvedValue([{ id: '1', fileId: '10', content: 'c' }])
      commentQueries.membersToNotify.mockResolvedValue([{ id: '2', email: 'a@b.c' }])
      // Force rejection of notification creation to trigger the catch in notify()
      notificationsManager.create.mockRejectedValueOnce(new Error('notify failed'))
      const loggerSpy = vi.spyOn(commentsManager['logger'], 'error').mockImplementation(() => undefined as any)

      await commentsManager.createComment(user, makeSpace(), { fileId: '10', content: 'c' } as any)
      // Let the microtask execute the internal catch of notify()
      await new Promise((r) => setImmediate(r))

      expect(notificationsManager.create).toHaveBeenCalledTimes(1)
      notificationsManager.create.mockClear()
      expect(loggerSpy).toHaveBeenCalledWith(expect.objectContaining({ tag: 'notify' }))
      loggerSpy.mockRestore()

      const space = makeSpace()
      await commentsManager.createComment(user, space, { fileId: '10', content: 'c' } as any)
      await new Promise((resolve) => setImmediate(resolve))

      expect(commentQueries.membersToNotify).toHaveBeenCalledWith('42', '10')
      expect(notificationsManager.create).toHaveBeenCalledTimes(1)
      const [members, notification, data] = notificationsManager.create.mock.calls[0]
      expect(members).toEqual([{ id: '2', email: 'a@b.c' }])
      expect(notification).toMatchObject({
        app: expect.anything(),
        event: expect.anything(),
        element: 'file.txt',
        url: '/space/folder'
      })
      expect(fileName).toHaveBeenCalledWith(space.url)
      expect(dirName).toHaveBeenCalledWith(space.url)
      expect(sharesQueries.shareRootFiles).not.toHaveBeenCalled()
      expect(data).toMatchObject({
        author: user,
        content: 'c'
      })
    })

    it('logs an error if notificationsManager.create rejects (covers catch in notify)', async () => {
      filesQueries.getOrCreateSpaceFile.mockResolvedValue('10')
      filesQueries.getSpaceFileId.mockResolvedValue('10')
      commentQueries.createComment.mockResolvedValue('1')
      commentQueries.getComments.mockResolvedValue([{ id: '1', fileId: '10', content: 'c' }])
      commentQueries.membersToNotify.mockResolvedValue([{ id: '2', email: 'a@b.c' }])
      // Force rejection to trigger the catch in notify()
      notificationsManager.create.mockRejectedValueOnce(new Error('notify failed'))
      const loggerSpy = vi.spyOn(commentsManager['logger'], 'error').mockImplementation(() => undefined as any)

      await commentsManager.createComment(user, makeSpace(), { fileId: '10', content: 'c' } as any)
      // Allow the microtask to run the internal catch of notify()
      await new Promise((r) => setImmediate(r))

      expect(notificationsManager.create).toHaveBeenCalledTimes(1)
      expect(loggerSpy).toHaveBeenCalledWith(expect.objectContaining({ tag: 'notify' }))
      loggerSpy.mockRestore()
    })

    it('does not notify if no members', async () => {
      filesQueries.getOrCreateSpaceFile.mockResolvedValue('10')
      commentQueries.createComment.mockResolvedValue('1')
      commentQueries.getComments.mockResolvedValue([{ id: '1' }])
      commentQueries.membersToNotify.mockResolvedValue([])

      await commentsManager.createComment(user, makeSpace(), { fileId: '10', content: 'c' } as any)

      expect(notificationsManager.create).not.toHaveBeenCalled()
    })

    it('only notifies recipients who can resolve the commented file in the notification context', async () => {
      const revoked = { id: '2', email: 'removed@example.com' }
      const otherFile = { id: '3', email: 'other@example.com' }
      const allowed = { id: '4', email: 'allowed@example.com' }
      const space = makeSpace({ url: 'shares/project/folder/file.txt' })
      commentQueries.createComment.mockResolvedValueOnce('1')
      commentQueries.getComments.mockResolvedValueOnce([{ id: '1', fileId: '10' }])
      commentQueries.membersToNotify.mockResolvedValueOnce([revoked, otherFile, allowed])
      spacesManager.resolveAccessibleSpace.mockRejectedValueOnce(new HttpException('Space not found', HttpStatus.NOT_FOUND))
      filesQueries.getSpaceFileId.mockResolvedValueOnce('11').mockResolvedValueOnce('10')

      await commentsManager.createComment(user, space, { fileId: '10', content: 'comment' })
      await new Promise((resolve) => setImmediate(resolve))

      expect(spacesManager.resolveAccessibleSpace).toHaveBeenCalledWith(expect.objectContaining({ id: allowed.id }), [
        'shares',
        'project',
        'folder',
        'file.txt'
      ])
      expect(notificationsManager.create).toHaveBeenCalledExactlyOnceWith([allowed], expect.objectContaining({ element: 'file.txt' }), {
        author: user,
        content: 'comment'
      })
    })

    it('sends the owner the validated personal file link when the share is inaccessible to them', async () => {
      const owner = { id: '2', email: 'owner@example.com' }
      const space = makeSpace({
        url: 'shares/project/folder/file.txt',
        dbFile: { ownerId: owner.id, path: 'private/folder/file.txt', inTrash: false }
      })
      commentQueries.createComment.mockResolvedValueOnce('1')
      commentQueries.getComments.mockResolvedValueOnce([{ id: '1', fileId: '10' }])
      commentQueries.membersToNotify.mockResolvedValueOnce([owner])
      spacesManager.resolveAccessibleSpace.mockRejectedValueOnce(new HttpException('Space not found', HttpStatus.NOT_FOUND))
      filesQueries.getSpaceFileId.mockResolvedValueOnce('10')
      vi.mocked(dirName).mockReturnValueOnce('files/personal/private/folder')

      await commentsManager.createComment(user, space, { fileId: '10', content: 'comment' })
      await new Promise((resolve) => setImmediate(resolve))

      expect(spacesManager.resolveAccessibleSpace).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: owner.id }), [
        'shares',
        'project',
        'folder',
        'file.txt'
      ])
      expect(spacesManager.resolveAccessibleSpace).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: owner.id }), [
        'files',
        'personal',
        'private',
        'folder',
        'file.txt'
      ])
      expect(notificationsManager.create).toHaveBeenCalledExactlyOnceWith(
        [owner],
        expect.objectContaining({ element: 'file.txt', url: 'files/personal/private/folder' }),
        { author: user, content: 'comment' }
      )
      expect(sharesQueries.shareRootFiles).not.toHaveBeenCalled()
    })

    it.each([
      {
        root: 'an external space root',
        scope: { spaceId: '17', spaceExternalRootId: '18' },
        otherScope: { spaceId: '17', spaceExternalRootId: '19' }
      },
      { root: 'an external share root', scope: { shareExternalId: '18' }, otherScope: { shareExternalId: '19' } }
    ])('uses the accessible share of the same file under $root', async ({ scope, otherScope }) => {
      const recipient = { id: '2', email: 'previous-commenter@example.com' }
      const space = makeSpace({
        url: 'shares/author-share/folder/file.txt',
        alias: 'author-share',
        inSharesRepository: true,
        dbFile: { ...scope, path: 'team/folder/file.txt', inTrash: false }
      })
      const shareRoot = (alias: string, dbFile: object) => ({ file: { root: { alias, enabled: true } }, dbFile: { ...dbFile, inTrash: false } })
      sharesQueries.shareRootFiles.mockResolvedValueOnce([
        shareRoot('different-storage', { ...otherScope, path: '.' }),
        shareRoot('not-an-ancestor', { ...scope, path: 'tea' }),
        shareRoot('different-file', { ...scope, path: 'team' }),
        shareRoot('recipient-share', { ...scope, path: '.' })
      ])
      spacesManager.resolveAccessibleSpace.mockRejectedValueOnce(new HttpException('Space not found', HttpStatus.NOT_FOUND))
      filesQueries.getSpaceFileId.mockResolvedValueOnce('11').mockResolvedValueOnce('10')
      commentQueries.createComment.mockResolvedValueOnce('1')
      commentQueries.getComments.mockResolvedValueOnce([{ id: '1', fileId: '10' }])
      commentQueries.membersToNotify.mockResolvedValueOnce([recipient])
      vi.mocked(dirName).mockReturnValueOnce('shares/recipient-share/team/folder')

      await commentsManager.createComment(user, space, { fileId: '10', content: 'comment' })
      await new Promise((resolve) => setImmediate(resolve))

      expect(sharesQueries.shareRootFiles).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: recipient.id }), null)
      expect(spacesManager.resolveAccessibleSpace.mock.calls.map(([, segments]) => segments)).toEqual([
        ['shares', 'author-share', 'folder', 'file.txt'],
        ['shares', 'different-file', 'folder', 'file.txt'],
        ['shares', 'recipient-share', 'team', 'folder', 'file.txt']
      ])
      expect(dirName).toHaveBeenCalledExactlyOnceWith('shares/recipient-share/team/folder/file.txt')
      expect(notificationsManager.create).toHaveBeenCalledExactlyOnceWith(
        [recipient],
        expect.objectContaining({ element: 'file.txt', url: 'shares/recipient-share/team/folder' }),
        { author: user, content: 'comment' }
      )
    })

    it('links to an accessible share rooted at the commented file', async () => {
      const recipient = { id: '2', email: 'previous-commenter@example.com' }
      const space = makeSpace({ url: 'shares/author-share/folder/file.txt' })
      sharesQueries.shareRootFiles.mockResolvedValueOnce([{ file: { id: '10', root: { alias: 'shared-file', enabled: true } } }])
      spacesManager.resolveAccessibleSpace.mockRejectedValueOnce(new HttpException('Space not found', HttpStatus.NOT_FOUND))
      filesQueries.getSpaceFileId.mockResolvedValueOnce('10')
      commentQueries.createComment.mockResolvedValueOnce('1')
      commentQueries.getComments.mockResolvedValueOnce([{ id: '1', fileId: '10' }])
      commentQueries.membersToNotify.mockResolvedValueOnce([recipient])
      vi.mocked(dirName).mockReturnValueOnce('shares')
      vi.mocked(fileName).mockReturnValueOnce('shared-file')

      await commentsManager.createComment(user, space, { fileId: '10', content: 'comment' })
      await new Promise((resolve) => setImmediate(resolve))

      expect(spacesManager.resolveAccessibleSpace).toHaveBeenLastCalledWith(expect.objectContaining({ id: recipient.id }), ['shares', 'shared-file'])
      expect(dirName).toHaveBeenCalledExactlyOnceWith('shares/shared-file')
      expect(notificationsManager.create).toHaveBeenCalledExactlyOnceWith(
        [recipient],
        expect.objectContaining({ element: 'shared-file', url: 'shares' }),
        { author: user, content: 'comment' }
      )
    })

    it.each([
      {
        label: 'a file stored in the space',
        storage: { spaceId: '17' },
        segments: ['files', 'team', 'folder', 'file.txt']
      },
      {
        label: 'a file in an external root',
        storage: { spaceId: '17', spaceExternalRootId: '18' },
        root: { id: '18', alias: 'external' },
        segments: ['files', 'team', 'external', 'folder', 'file.txt']
      },
      {
        label: 'a file anchored from personal storage',
        storage: { ownerId: '42' },
        source: { spaceId: '17', spaceRootId: '19' },
        root: { id: '19', alias: 'anchor', owner: { id: '42' }, file: { path: 'folder/file.txt' } },
        segments: ['files', 'team', 'anchor']
      }
    ])('links to the accessible origin space for $label', async ({ storage, source, root, segments }) => {
      const recipient = { id: '2', email: 'previous-commenter@example.com' }
      const space = makeSpace({
        id: '20',
        url: 'shares/author-share/file.txt',
        alias: 'author-share',
        inSharesRepository: true,
        dbFile: { ...storage, path: 'folder/file.txt', inTrash: false }
      })
      commentQueries.createComment.mockResolvedValueOnce('1')
      commentQueries.getComments.mockResolvedValueOnce([{ id: '1', fileId: '10' }])
      commentQueries.membersToNotify.mockResolvedValueOnce([recipient])
      spacesManager.resolveAccessibleSpace.mockRejectedValueOnce(new HttpException('Space not found', HttpStatus.NOT_FOUND))
      filesQueries.getSpaceFileId.mockResolvedValueOnce('10')
      spacesQueries.spaces.mockResolvedValueOnce([{ id: '17', alias: 'team', enabled: true }])
      if (root) spacesQueries.getSpaceRoots.mockResolvedValueOnce([root])
      if (source) sharesQueries.shareEnv.mockResolvedValueOnce(source)

      await commentsManager.createComment(user, space, { fileId: '10', content: 'comment' })
      await new Promise((resolve) => setImmediate(resolve))

      expect(spacesQueries.spaces).toHaveBeenCalledExactlyOnceWith(recipient.id, true, '17')
      expect(spacesManager.resolveAccessibleSpace).toHaveBeenLastCalledWith(expect.objectContaining({ id: recipient.id }), segments)
      expect(dirName).toHaveBeenCalledExactlyOnceWith(segments.join('/'))
      expect(notificationsManager.create).toHaveBeenCalledTimes(1)
    })
  })

  describe('updateComment', () => {
    it('rejects NOT_FOUND if target comment is not found', async () => {
      commentQueries.getComments.mockResolvedValue([])

      await expect(commentsManager.updateComment(user, makeSpace(), { commentId: '99', fileId: '1', content: 'z' } as any)).rejects.toMatchObject({
        status: HttpStatus.NOT_FOUND
      })
    })

    it('rejects BAD_REQUEST if fileId mismatches', async () => {
      commentQueries.getComments.mockResolvedValue([{ id: '50', fileId: '123' }])
      filesQueries.getSpaceFileId.mockResolvedValue('999')

      await expect(commentsManager.updateComment(user, makeSpace(), { commentId: '50', fileId: '123', content: 'z' } as any)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST
      })
    })

    it('rejects BAD_REQUEST if file is not indexed (getSpaceFileId returns undefined)', async () => {
      commentQueries.getComments.mockResolvedValue([{ id: '50', fileId: '5' }])
      filesQueries.getSpaceFileId.mockResolvedValue(undefined)

      await expect(commentsManager.updateComment(user, makeSpace(), { commentId: '50', fileId: '5', content: 'z' } as any)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST
      })
    })

    it('rejects INTERNAL_SERVER_ERROR if update fails', async () => {
      commentQueries.getComments.mockResolvedValueOnce([{ id: '50', fileId: '5' }])
      filesQueries.getSpaceFileId.mockResolvedValue('5')
      commentQueries.updateComment.mockResolvedValue(false)

      await expect(commentsManager.updateComment(user, makeSpace(), { commentId: '50', fileId: '5', content: 'z' } as any)).rejects.toMatchObject({
        status: HttpStatus.INTERNAL_SERVER_ERROR
      })
    })

    it('returns the comment after update', async () => {
      commentQueries.getComments
        .mockResolvedValueOnce([{ id: '50', fileId: '5' }]) // initial fetch
        .mockResolvedValueOnce([{ id: '50', fileId: '5', content: 'updated' }]) // fetch after update -> include content
      filesQueries.getSpaceFileId.mockResolvedValue('5')
      commentQueries.updateComment.mockResolvedValue(true)

      const res = await commentsManager.updateComment(user, makeSpace(), { commentId: '50', fileId: '5', content: 'updated' } as any)

      expect(commentQueries.updateComment).toHaveBeenCalledWith('42', '50', '5', 'updated')
      // allow additional fields via toMatchObject
      expect(res).toMatchObject({ id: '50', fileId: '5', content: 'updated' })
    })

    it('rejects NOT_FOUND if the updated comment is gone when fetched again', async () => {
      commentQueries.getComments.mockResolvedValueOnce([{ id: '50', fileId: '5' }]).mockResolvedValueOnce([])
      filesQueries.getSpaceFileId.mockResolvedValueOnce('5')
      commentQueries.updateComment.mockResolvedValueOnce(true)

      await expect(commentsManager.updateComment(user, makeSpace(), { commentId: '50', fileId: '5', content: 'updated' })).rejects.toMatchObject({
        status: HttpStatus.NOT_FOUND,
        response: 'Comment not found'
      })

      expect(commentQueries.updateComment).toHaveBeenCalledWith('42', '50', '5', 'updated')
      expect(commentQueries.getComments).toHaveBeenNthCalledWith(2, '42', true, null, '50')
    })
  })

  describe('deleteComment', () => {
    it('rejects BAD_REQUEST if fileId mismatches', async () => {
      filesQueries.getSpaceFileId.mockResolvedValue('10')

      await expect(commentsManager.deleteComment(user, makeSpace(), { commentId: '1', fileId: '11' } as any)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST
      })
    })

    it('rejects BAD_REQUEST if file is not indexed (getSpaceFileId returns undefined)', async () => {
      filesQueries.getSpaceFileId.mockResolvedValue(undefined)

      await expect(commentsManager.deleteComment(user, makeSpace(), { commentId: '1', fileId: '10' } as any)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST
      })
    })

    it('rejects FORBIDDEN if deletion is denied', async () => {
      filesQueries.getSpaceFileId.mockResolvedValue('10')
      commentQueries.deleteComment.mockResolvedValue(false)

      await expect(commentsManager.deleteComment(user, makeSpace(), { commentId: '1', fileId: '10' } as any)).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN
      })
    })

    it('resolves when deletion succeeds', async () => {
      filesQueries.getSpaceFileId.mockResolvedValue('10')
      commentQueries.deleteComment.mockResolvedValue(true)

      await expect(commentsManager.deleteComment(user, makeSpace(), { commentId: '1', fileId: '10' } as any)).resolves.toBeUndefined()
    })
  })

  describe('getRecents', () => {
    it('delegates to commentQueries.getRecentsFromUser', async () => {
      const recents = [{ id: '1' }, { id: '2' }]
      commentQueries.getRecentsFromUser.mockResolvedValue(recents)

      const res = await commentsManager.getRecents(user, 5)

      expect(commentQueries.getRecentsFromUser).toHaveBeenCalledWith(user, 5)
      expect(res).toBe(recents)
    })
  })
})
