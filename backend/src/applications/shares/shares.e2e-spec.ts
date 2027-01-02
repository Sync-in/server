import { Test, TestingModule } from '@nestjs/testing'
import { and, eq, inArray } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { AvailabilityModule } from '../../infrastructure/availability/availability.module.js'
import type { Cache } from '../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../infrastructure/database/constants.js'
import { DatabaseModule } from '../../infrastructure/database/database.module.js'
import type { DBSchema } from '../../infrastructure/database/interfaces/database.interface.js'
import { dbGetInsertedUnsignedId } from '../../infrastructure/database/utils.js'
import { comments } from '../comments/schemas/comments.schema.js'
import { CommentsQueries } from '../comments/services/comments-queries.service.js'
import { filesFavorites } from '../files/favorites/schemas/files-favorites.schema.js'
import { files } from '../files/core/schemas/files.schema.js'
import { FilesFavoritesQueries } from '../files/favorites/services/files-favorites-queries.service.js'
import { FilesQueries } from '../files/core/services/files-queries.service.js'
import type { FilesQuotaManager } from '../files/quota/services/files-quota-manager.service.js'
import { LinksQueries } from '../links/services/links-queries.service.js'
import type { NotificationsManager } from '../notifications/services/notifications-manager.service.js'
import { SpacesQueries } from '../spaces/services/spaces-queries.service.js'
import { MEMBER_TYPE } from '../users/constants/member.js'
import { USER_ROLE } from '../users/constants/user.js'
import { UserModel } from '../users/models/user.model.js'
import { users } from '../users/schemas/users.schema.js'
import { UsersQueries } from '../users/services/users-queries.service.js'
import { SHARE_TYPE } from './constants/shares.js'
import { createOrUpdateShareSchema } from './dto/create-or-update-share.dto.js'
import { SharesManager } from './services/shares-manager.service.js'
import { SharesQueries } from './services/shares-queries.service.js'
import { sharesMembers } from './schemas/shares-members.schema.js'
import { shares } from './schemas/shares.schema.js'

describe('Shares (e2e)', () => {
  let module: TestingModule
  let db: DBSchema
  let sharesQueries: SharesQueries
  let childActorId: string
  let ownerId: string
  let admin: UserModel
  let externalRootId: string
  let childId: string
  let grandchildId: string
  let externalFileId: string

  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const aliases = {
    root: `e2e-ext-root-${suffix}`,
    child: `e2e-ext-child-${suffix}`,
    grandchild: `e2e-ext-grandchild-${suffix}`
  }
  const externalPath = `/e2e/external/${suffix}`
  const noCache = {
    genSlugKey: vi.fn((...args: unknown[]) => args.join(':')),
    get: vi.fn().mockResolvedValue(undefined),
    set: vi.fn().mockResolvedValue(true)
  } as unknown as Cache

  beforeAll(async () => {
    module = await Test.createTestingModule({ imports: [AvailabilityModule, DatabaseModule] }).compile()
    module.useLogger(['fatal'])
    db = await module.resolve<DBSchema>(DB_TOKEN_PROVIDER)
    sharesQueries = new SharesQueries(db, noCache)

    childActorId = dbGetInsertedUnsignedId(
      await db.insert(users).values({
        login: `e2e-share-child-actor-${suffix}`,
        email: `e2e-share-child-actor-${suffix}@example.test`,
        password: 'password'
      })
    )
    ownerId = dbGetInsertedUnsignedId(
      await db.insert(users).values({
        login: `e2e-share-owner-${suffix}`,
        email: `e2e-share-owner-${suffix}@example.test`,
        password: 'password'
      })
    )
    const adminId = dbGetInsertedUnsignedId(
      await db.insert(users).values({
        login: `e2e-share-admin-${suffix}`,
        email: `e2e-share-admin-${suffix}@example.test`,
        password: 'password',
        role: USER_ROLE.ADMINISTRATOR
      })
    )
    admin = new UserModel({ id: adminId, role: USER_ROLE.ADMINISTRATOR })

    externalRootId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({ alias: aliases.root, name: 'External root', ownerId: null, externalPath })
    )
    childId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({
        alias: aliases.child,
        name: 'External child',
        ownerId,
        parentId: externalRootId,
        externalPath
      })
    )
    grandchildId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({
        alias: aliases.grandchild,
        name: 'External grandchild',
        ownerId,
        parentId: childId,
        externalPath
      })
    )
    await db.insert(sharesMembers).values([
      { shareId: childId, userId: childActorId, permissions: 'd:m' },
      { shareId: grandchildId, userId: childActorId, permissions: 'm' }
    ])

    externalFileId = dbGetInsertedUnsignedId(
      await db.insert(files).values({ shareExternalId: externalRootId, path: '.', name: 'external-file.txt', isDir: false })
    )
    await db.insert(filesFavorites).values({ userId: childActorId, fileId: externalFileId })
    await db.insert(comments).values({ userId: ownerId, fileId: externalFileId, content: 'External child comment' })
  })

  afterAll(async () => {
    try {
      if (externalRootId) await db.delete(shares).where(eq(shares.id, externalRootId))
      const userIds = [childActorId, ownerId, admin?.id ?? ''].filter(Boolean)
      if (userIds.length) await db.delete(users).where(inArray(users.id, userIds))
    } finally {
      await module?.close()
    }
  })

  it('resolves favorite and recent-comment locations through an external child only', async () => {
    const favoritesQueries = new FilesFavoritesQueries(db)
    const spacesQueries = new SpacesQueries(db, noCache, new FilesQueries(db))
    const commentsQueries = new CommentsQueries(db, spacesQueries, sharesQueries)
    const shareIds = (await sharesQueries.shareIdentities(childActorId, 0)).map(({ id }) => id)

    expect(shareIds).toEqual(expect.arrayContaining([childId, grandchildId]))
    expect(shareIds).not.toContain(externalRootId)

    const favorites = await favoritesQueries.getFavoriteLocationsFromShares(childActorId, shareIds)
    const recentComments = await commentsQueries.getRecentsFromShares(childActorId, shareIds, 10)

    expect(favorites).toEqual([
      expect.objectContaining({ fileId: externalFileId, path: `shares/${aliases.child}`, displayRootName: 'External child' })
    ])
    expect(recentComments).toEqual([
      expect.objectContaining({ file: expect.objectContaining({ path: `shares/${aliases.child}`, displayRootName: 'External child' }) })
    ])
  })

  it('lists common external roots with stored quotas and current reshare counts', async () => {
    const managedAlias = `e2e-admin-share-${suffix}`
    const linkAlias = `e2e-admin-share-link-${suffix}`
    const staleCountKey = noCache.genSlugKey(SharesQueries.name, 'childSharesCount', externalRootId)
    const staleCache = { ...noCache, get: async (key: string) => (key === staleCountKey ? 0 : undefined) } as unknown as Cache
    try {
      await db.insert(shares).values([
        { alias: managedAlias, name: 'External root with quota', externalPath, storageUsage: 1024, storageQuota: 2048 },
        { alias: linkAlias, name: 'External link', externalPath, type: SHARE_TYPE.LINK }
      ])
      const listed = (await new SharesQueries(db, staleCache).listExternalSharesAsAdmin()).filter(({ alias }) => alias.endsWith(suffix))

      expect(listed).toHaveLength(2)
      expect(listed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: externalRootId, counts: { users: 0, groups: 0, links: 0, shares: 2 } }),
          expect.objectContaining({ alias: managedAlias, externalPath, storageUsage: 1024, storageQuota: 2048 })
        ])
      )
    } finally {
      await db.delete(shares).where(inArray(shares.alias, [managedAlias, linkAlias]))
    }
  })

  it('rolls back the parent and descendant permissions when a descendant write fails', async () => {
    await db.insert(sharesMembers).values({ shareId: externalRootId, userId: ownerId, permissions: 'm:so' })
    const sharesManager = new SharesManager(
      {} as NotificationsManager,
      {} as FilesQuotaManager,
      sharesQueries,
      new SpacesQueries(db, noCache, new FilesQueries(db)),
      new UsersQueries(db, noCache),
      new LinksQueries(db, noCache),
      db
    )
    const descendantFailure = new Error('Interrupted descendant permission update')
    const updateMember = sharesQueries.updateMember.bind(sharesQueries)
    const interruptedUpdate = vi.spyOn(sharesQueries, 'updateMember').mockImplementationOnce(async (set, filters, tx) => {
      if (!tx) throw new Error('Missing permission transaction')
      const [parentMember] = await tx
        .select({ permissions: sharesMembers.permissions })
        .from(sharesMembers)
        .where(and(eq(sharesMembers.shareId, externalRootId), eq(sharesMembers.userId, ownerId)))
      expect(parentMember?.permissions).toBe('so')
      expect(await updateMember(set, filters, tx)).toBe(true)
      throw descendantFailure
    })

    try {
      const update = createOrUpdateShareSchema.parse({
        name: 'External root',
        description: null,
        externalPath,
        enabled: true,
        storageIndexing: true,
        members: [{ id: ownerId, type: MEMBER_TYPE.USER, permissions: 'so' }]
      })
      await expect(sharesManager.updateShare(admin, externalRootId, update)).rejects.toThrow(descendantFailure.message)

      const permissionsAfterFailure = await db
        .select({ shareId: sharesMembers.shareId, userId: sharesMembers.userId, permissions: sharesMembers.permissions })
        .from(sharesMembers)
        .where(inArray(sharesMembers.shareId, [externalRootId, childId, grandchildId]))
        .orderBy(sharesMembers.shareId)
      expect(permissionsAfterFailure).toEqual([
        { shareId: externalRootId, userId: ownerId, permissions: 'm:so' },
        { shareId: childId, userId: childActorId, permissions: 'd:m' },
        { shareId: grandchildId, userId: childActorId, permissions: 'm' }
      ])
    } finally {
      interruptedUpdate.mockRestore()
    }
  })
})
