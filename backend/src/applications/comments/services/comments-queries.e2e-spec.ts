import { Test, TestingModule } from '@nestjs/testing'
import { eq, inArray } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { AvailabilityModule } from '../../../infrastructure/availability/availability.module.js'
import type { Cache } from '../../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import { DatabaseModule } from '../../../infrastructure/database/database.module.js'
import type { DBSchema } from '../../../infrastructure/database/interfaces/database.interface.js'
import { dbGetInsertedUnsignedId } from '../../../infrastructure/database/utils.js'
import { files } from '../../files/core/schemas/files.schema.js'
import { FilesQueries } from '../../files/core/services/files-queries.service.js'
import { sharesMembers } from '../../shares/schemas/shares-members.schema.js'
import { shares } from '../../shares/schemas/shares.schema.js'
import { SharesQueries } from '../../shares/services/shares-queries.service.js'
import { spacesMembers } from '../../spaces/schemas/spaces-members.schema.js'
import { spacesRoots } from '../../spaces/schemas/spaces-roots.schema.js'
import { spaces } from '../../spaces/schemas/spaces.schema.js'
import { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import { USER_PERMISSION, USER_ROLE } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import { users } from '../../users/schemas/users.schema.js'
import { comments } from '../schemas/comments.schema.js'
import { CommentsQueries } from './comments-queries.service.js'

describe('Comments queries (e2e)', () => {
  let module: TestingModule
  let db: DBSchema
  let commentsQueries: CommentsQueries
  let ownerId: string
  let memberId: string
  let guestId: string
  let spaceId: string
  let shareId: string
  let anchoredCommentId: string

  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const rootName = `comments-root-[${suffix}`
  const caseEquivalentRootName = rootName.toUpperCase()
  const siblingRootName = `${rootName}-sibling`
  const nestedName = 'nested.+'
  const spaceAlias = `e2e-comments-space-${suffix}`
  const shareAlias = `e2e-comments-share-${suffix}`
  const noCache = {
    genSlugKey: vi.fn((...args: unknown[]) => args.join(':')),
    get: vi.fn().mockResolvedValue(undefined),
    set: vi.fn().mockResolvedValue(true)
  } as unknown as Cache

  beforeAll(async () => {
    module = await Test.createTestingModule({ imports: [AvailabilityModule, DatabaseModule] }).compile()
    module.useLogger(['fatal'])
    db = await module.resolve<DBSchema>(DB_TOKEN_PROVIDER)
    const filesQueries = new FilesQueries(db)
    const spacesQueries = new SpacesQueries(db, noCache, filesQueries)
    const sharesQueries = new SharesQueries(db, noCache)
    commentsQueries = new CommentsQueries(db, spacesQueries, sharesQueries)

    ownerId = dbGetInsertedUnsignedId(
      await db.insert(users).values({
        login: `e2e-comments-owner-${suffix}`,
        email: `e2e-comments-owner-${suffix}@example.test`,
        password: 'password'
      })
    )
    memberId = dbGetInsertedUnsignedId(
      await db.insert(users).values({
        login: `e2e-comments-member-${suffix}`,
        email: `e2e-comments-member-${suffix}@example.test`,
        password: 'password'
      })
    )
    guestId = dbGetInsertedUnsignedId(
      await db.insert(users).values({
        login: `e2e-comments-guest-${suffix}`,
        email: `e2e-comments-guest-${suffix}@example.test`,
        password: 'password',
        role: USER_ROLE.GUEST
      })
    )

    const rootFileId = dbGetInsertedUnsignedId(await db.insert(files).values({ ownerId, path: '.', name: rootName, isDir: true }))
    const anchoredFileId = dbGetInsertedUnsignedId(
      await db
        .insert(files)
        .values({ ownerId, path: `${caseEquivalentRootName}/${nestedName}`, name: 'anchored.txt', isDir: false, mime: 'text/plain' })
    )
    const siblingFileId = dbGetInsertedUnsignedId(
      await db.insert(files).values({ ownerId, path: `${siblingRootName}/${nestedName}`, name: 'outside.txt', isDir: false, mime: 'text/plain' })
    )
    spaceId = dbGetInsertedUnsignedId(await db.insert(spaces).values({ alias: spaceAlias, name: 'Comments space' }))
    const nativeFileId = dbGetInsertedUnsignedId(
      await db.insert(files).values({ spaceId, path: 'native-folder', name: 'native.txt', isDir: false, mime: 'text/plain' })
    )
    const trashedFileId = dbGetInsertedUnsignedId(
      await db.insert(files).values({ spaceId, path: 'native-folder', name: 'trashed.txt', isDir: false, mime: 'text/plain', inTrash: true })
    )
    await db.insert(spacesRoots).values({ spaceId, fileId: rootFileId, alias: 'anchor', name: 'Anchor' })
    await db.insert(spacesMembers).values([
      { spaceId, userId: memberId, permissions: 'a:d:m:so' },
      { spaceId, userId: guestId, permissions: 'd' }
    ])

    shareId = dbGetInsertedUnsignedId(await db.insert(shares).values({ ownerId, fileId: rootFileId, alias: shareAlias, name: 'Comments share' }))
    await db.insert(sharesMembers).values({ shareId, userId: memberId, permissions: 'd:m' })
    anchoredCommentId = await commentsQueries.createComment(ownerId, anchoredFileId, 'Anchored comment')
    await db.insert(comments).values([
      { userId: ownerId, fileId: nativeFileId, content: 'Native space comment' },
      { userId: ownerId, fileId: siblingFileId, content: 'Sibling comment' },
      { userId: ownerId, fileId: trashedFileId, content: 'Trashed space comment' }
    ])
  })

  afterAll(async () => {
    try {
      if (shareId) await db.delete(shares).where(eq(shares.id, shareId))
      if (spaceId) await db.delete(spaces).where(eq(spaces.id, spaceId))
      const userIds = [ownerId, memberId, guestId].filter((id): id is string => typeof id === 'string')
      if (userIds.length) await db.delete(users).where(inArray(users.id, userIds))
    } finally {
      await module?.close()
    }
  })

  it('resolves comments from an anchored root and native files in the same space', async () => {
    const recentComments = await commentsQueries.getRecentsFromSpaces(memberId, [spaceId], 10, true)

    expect(recentComments).toHaveLength(3)
    expect(recentComments.some(({ content }) => content === 'Sibling comment')).toBe(false)
    expect(recentComments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: anchoredCommentId,
          content: 'Anchored comment',
          file: expect.objectContaining({ path: `files/${spaceAlias}/anchor/${nestedName}`, name: 'anchored.txt' })
        }),
        expect.objectContaining({
          content: 'Native space comment',
          file: expect.objectContaining({ path: `files/${spaceAlias}/native-folder`, name: 'native.txt' })
        }),
        expect.objectContaining({
          content: 'Trashed space comment',
          file: expect.objectContaining({ path: `trash/${spaceAlias}/native-folder`, name: 'trashed.txt' })
        })
      ])
    )
  })

  it('excludes space trash from guest recents before applying the limit', async () => {
    const guest = new UserModel({ id: guestId, role: USER_ROLE.GUEST })
    const member = new UserModel({ id: memberId, role: USER_ROLE.USER, permissions: USER_PERMISSION.SPACES })

    await expect(commentsQueries.getRecentsFromUser(guest, 1)).resolves.toEqual([expect.objectContaining({ content: 'Native space comment' })])
    await expect(commentsQueries.getRecentsFromUser(member, 1)).resolves.toEqual([expect.objectContaining({ content: 'Trashed space comment' })])
  })

  it('resolves comments from a direct share', async () => {
    const recentComments = await commentsQueries.getRecentsFromShares(memberId, [shareId], 10)

    expect(recentComments.some(({ content }) => content === 'Sibling comment')).toBe(false)
    expect(recentComments).toEqual([
      expect.objectContaining({
        id: anchoredCommentId,
        content: 'Anchored comment',
        file: expect.objectContaining({ path: `shares/${shareAlias}/${nestedName}`, name: 'anchored.txt' })
      })
    ])
  })
})
