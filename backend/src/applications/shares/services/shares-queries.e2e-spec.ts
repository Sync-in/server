import { createMock } from '@golevelup/ts-vitest'
import { HttpStatus } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { eq, inArray } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { ACTION } from '../../../common/constants.js'
import { AvailabilityModule } from '../../../infrastructure/availability/availability.module.js'
import type { Cache } from '../../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import { DatabaseModule } from '../../../infrastructure/database/database.module.js'
import type { DBSchema } from '../../../infrastructure/database/interfaces/database.interface.js'
import { dbGetInsertedUnsignedId } from '../../../infrastructure/database/utils.js'
import { comments } from '../../comments/schemas/comments.schema.js'
import { files } from '../../files/core/schemas/files.schema.js'
import { FilesManager } from '../../files/core/services/files-manager.service.js'
import { FilesQueries } from '../../files/core/services/files-queries.service.js'
import type { FilesQuotaManager } from '../../files/quota/services/files-quota-manager.service.js'
import { LINK_TYPE } from '../../links/constants/links.js'
import { links } from '../../links/schemas/links.schema.js'
import { LinksQueries } from '../../links/services/links-queries.service.js'
import type { NotificationsManager } from '../../notifications/services/notifications-manager.service.js'
import { SPACE_ROLE } from '../../spaces/constants/spaces.js'
import { createOrUpdateSpaceSchema } from '../../spaces/dto/create-or-update-space.dto.js'
import { SpaceModel } from '../../spaces/models/space.model.js'
import { spacesMembers } from '../../spaces/schemas/spaces-members.schema.js'
import { spacesRoots } from '../../spaces/schemas/spaces-roots.schema.js'
import { spaces } from '../../spaces/schemas/spaces.schema.js'
import { SpacesManager } from '../../spaces/services/spaces-manager.service.js'
import { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import { MEMBER_TYPE } from '../../users/constants/member.js'
import { USER_ROLE } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import { groups } from '../../users/schemas/groups.schema.js'
import { usersGroups } from '../../users/schemas/users-groups.schema.js'
import { users } from '../../users/schemas/users.schema.js'
import { UsersQueries } from '../../users/services/users-queries.service.js'
import { createOrUpdateShareSchema } from '../dto/create-or-update-share.dto.js'
import { sharesMembers } from '../schemas/shares-members.schema.js'
import { shares } from '../schemas/shares.schema.js'
import { SharesManager } from './shares-manager.service.js'
import { SharesQueries } from './shares-queries.service.js'

describe('Shares queries (e2e)', () => {
  let module: TestingModule
  let db: DBSchema
  let sharesQueries: SharesQueries
  let spacesQueries: SpacesQueries
  let actorId: string
  let ownerId: string
  let externalRootId: string
  let childId: string
  let grandchildId: string
  let internalRootId: string
  let pathSpaceId: string
  let externalSpaceRootId: string
  let spaceFileShareId: string
  let movedSpaceFileShareId: string
  let parentFileShareId: string
  let childFileShareId: string
  let movedChildFileShareId: string
  let sameFileChildShareId: string

  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const aliases = {
    root: `e2e-ext-root-${suffix}`,
    child: `e2e-ext-child-${suffix}`,
    grandchild: `e2e-ext-grandchild-${suffix}`,
    unauthorizedChild: `e2e-ext-unauthorized-${suffix}`,
    internalRoot: `e2e-internal-root-${suffix}`,
    malformedChild: `e2e-ext-malformed-${suffix}`,
    externalSpaceRoot: `e2e-space-root-${suffix}`,
    spaceFile: `e2e-space-file-${suffix}`,
    parentFile: `e2e-parent-file-${suffix}`,
    childFile: `e2e-child-file-${suffix}`,
    movedSpaceFile: `e2e-moved-space-file-${suffix}`,
    movedChildFile: `e2e-moved-child-file-${suffix}`,
    sameFileChild: `e2e-same-file-child-${suffix}`
  }
  const externalPath = `/e2e/external/${suffix}`
  const pathSpaceAlias = `e2e-share-path-space-${suffix}`
  const pathRootName = `root-[${suffix}`
  const movedPathRootName = `${pathRootName}-moved`
  const parentDirectoryName = 'notes['
  const movedParentDirectoryName = `${parentDirectoryName}-moved`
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
    spacesQueries = new SpacesQueries(db, noCache, {} as FilesQueries)

    actorId = dbGetInsertedUnsignedId(
      await db.insert(users).values({
        login: `e2e-share-actor-${suffix}`,
        email: `e2e-share-actor-${suffix}@example.test`,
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
    await db.insert(shares).values({
      alias: aliases.unauthorizedChild,
      name: 'External child without membership',
      ownerId,
      parentId: externalRootId,
      externalPath
    })

    internalRootId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({ alias: aliases.internalRoot, name: 'Internal root', ownerId, externalPath: null })
    )
    const malformedChildId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({
        alias: aliases.malformedChild,
        name: 'Malformed external child',
        ownerId,
        parentId: internalRootId,
        externalPath
      })
    )

    await db.insert(sharesMembers).values([
      { shareId: externalRootId, userId: actorId, permissions: 'a:d:m:so' },
      { shareId: childId, userId: actorId, permissions: 'd:m' },
      { shareId: grandchildId, userId: actorId, permissions: 'm' },
      { shareId: malformedChildId, userId: actorId, permissions: 'd:m' }
    ])

    const pathRootFileId = dbGetInsertedUnsignedId(await db.insert(files).values({ ownerId, path: '.', name: pathRootName, isDir: true }))
    const spaceTargetFileId = dbGetInsertedUnsignedId(
      await db.insert(files).values({ ownerId, path: `${pathRootName.toUpperCase()}/${pathRootName}`, name: 'space-target.txt', isDir: false })
    )
    const movedSpaceTargetFileId = dbGetInsertedUnsignedId(
      await db.insert(files).values({ ownerId, path: `${pathRootName}/before-move`, name: 'space-moved.txt', isDir: false })
    )
    pathSpaceId = dbGetInsertedUnsignedId(await db.insert(spaces).values({ alias: pathSpaceAlias, name: 'Share path space' }))
    const pathSpaceRootId = dbGetInsertedUnsignedId(
      await db.insert(spacesRoots).values({ spaceId: pathSpaceId, fileId: pathRootFileId, alias: 'anchor', name: 'Anchor' })
    )
    externalSpaceRootId = dbGetInsertedUnsignedId(
      await db.insert(spacesRoots).values({ spaceId: pathSpaceId, alias: 'external', name: 'External', externalPath: `${externalPath}/space-root` })
    )
    const externalSpaceRootShareId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({
        ownerId,
        spaceId: pathSpaceId,
        spaceRootId: externalSpaceRootId,
        alias: aliases.externalSpaceRoot,
        name: 'External space root share'
      })
    )
    await db.insert(sharesMembers).values({ shareId: externalSpaceRootShareId, userId: actorId, permissions: 'a:d:m' })
    spaceFileShareId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({
        ownerId,
        spaceId: pathSpaceId,
        spaceRootId: pathSpaceRootId,
        fileId: spaceTargetFileId,
        alias: aliases.spaceFile,
        name: 'Space file share'
      })
    )
    movedSpaceFileShareId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({
        ownerId,
        spaceId: pathSpaceId,
        spaceRootId: pathSpaceRootId,
        fileId: movedSpaceTargetFileId,
        alias: aliases.movedSpaceFile,
        name: 'Moved space file share'
      })
    )
    await db.update(files).set({ path: movedPathRootName }).where(eq(files.id, movedSpaceTargetFileId))

    const parentFileId = dbGetInsertedUnsignedId(
      await db.insert(files).values({ ownerId, path: pathRootName, name: parentDirectoryName, isDir: true })
    )
    const childFileId = dbGetInsertedUnsignedId(
      await db.insert(files).values({
        ownerId,
        path: `${pathRootName.toUpperCase()}/${parentDirectoryName.toUpperCase()}/${parentDirectoryName}`,
        name: 'child.txt',
        isDir: false
      })
    )
    const movedChildFileId = dbGetInsertedUnsignedId(
      await db.insert(files).values({ ownerId, path: `${pathRootName}/${parentDirectoryName}/before-move`, name: 'child-moved.txt', isDir: false })
    )
    parentFileShareId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({ ownerId, fileId: parentFileId, alias: aliases.parentFile, name: 'Parent file share' })
    )
    childFileShareId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({
        ownerId,
        parentId: parentFileShareId,
        fileId: childFileId,
        alias: aliases.childFile,
        name: 'Child file share'
      })
    )
    movedChildFileShareId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({
        ownerId,
        parentId: parentFileShareId,
        fileId: movedChildFileId,
        alias: aliases.movedChildFile,
        name: 'Moved child file share'
      })
    )
    await db
      .update(files)
      .set({ path: `${pathRootName}/${movedParentDirectoryName}` })
      .where(eq(files.id, movedChildFileId))
    sameFileChildShareId = dbGetInsertedUnsignedId(
      await db.insert(shares).values({
        ownerId,
        parentId: parentFileShareId,
        fileId: parentFileId,
        alias: aliases.sameFileChild,
        name: 'Same file child share'
      })
    )
  })

  afterAll(async () => {
    try {
      const rootIds = [externalRootId, internalRootId].filter(Boolean)
      if (rootIds.length) {
        await db.delete(shares).where(inArray(shares.id, rootIds))
      }
      if (pathSpaceId) await db.delete(spaces).where(eq(spaces.id, pathSpaceId))
      const userIds = [actorId, ownerId].filter(Boolean)
      if (userIds.length) {
        await db.delete(users).where(inArray(users.id, userIds))
      }
    } finally {
      await module?.close()
    }
  })

  it('keeps descendant permissions while resolving the external root storage scope', async () => {
    const root = await sharesQueries.permissions(actorId, aliases.root)
    const child = await sharesQueries.permissions(actorId, aliases.child)
    const grandchild = await sharesQueries.permissions(actorId, aliases.grandchild)

    expect(root).toMatchObject({
      id: externalRootId,
      permissions: 'a:d:m:so',
      root: { externalPath, externalParentShareId: null }
    })
    expect(child).toMatchObject({
      id: childId,
      permissions: 'd:m',
      root: { externalPath, externalParentShareId: externalRootId }
    })
    expect(grandchild).toMatchObject({
      id: grandchildId,
      permissions: 'm',
      root: { externalPath, externalParentShareId: externalRootId }
    })
    expect(grandchild!.root!.externalParentShareId).not.toBe(childId)

    const childAliases = await sharesQueries.childShareAliasesForInvalidation(externalRootId)
    expect(childAliases.sort()).toEqual([aliases.child, aliases.grandchild, aliases.unauthorizedChild].sort())
  })

  it('uses the same external root scope without replacing each listed share permissions', async () => {
    const roots = await sharesQueries.shareRootFiles({ id: actorId, isAdmin: false } as UserModel, null)
    const child = roots.find(({ file }) => file.root!.alias === aliases.child)
    const grandchild = roots.find(({ file }) => file.root!.alias === aliases.grandchild)

    expect(child).toMatchObject({
      file: { origin: { shareExternalId: externalRootId }, root: { permissions: 'd:m' } },
      dbFile: { shareExternalId: externalRootId, path: '.', inTrash: false }
    })
    expect(grandchild).toMatchObject({
      file: { origin: { shareExternalId: externalRootId }, root: { permissions: 'm' } },
      dbFile: { shareExternalId: externalRootId, path: '.', inTrash: false }
    })
  })

  it('selects each grant once when the same branch is reached from two shares', async () => {
    const members = await db.transaction((tx) => sharesQueries.membersFromSharesPermissions([childId, grandchildId], 'm', tx))

    expect(members).toHaveLength(2)
    expect(members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ shareId: childId, userId: actorId, userPermissions: 'd:m' }),
        expect.objectContaining({ shareId: grandchildId, userId: actorId, userPermissions: 'm' })
      ])
    )
  })

  it('projects the storage namespace of a shared external space root', async () => {
    const roots = await sharesQueries.shareRootFiles({ id: actorId, isAdmin: false } as UserModel, null)
    const externalSpaceRoot = roots.find(({ file }) => file.root!.alias === aliases.externalSpaceRoot)

    expect(externalSpaceRoot).toMatchObject({
      file: {
        path: '',
        origin: { ownerId: null, spaceId: pathSpaceId, spaceExternalRootId: externalSpaceRootId, shareExternalId: null }
      },
      dbFile: {
        ownerId: null,
        spaceId: pathSpaceId,
        spaceExternalRootId: externalSpaceRootId,
        shareExternalId: null,
        path: '.',
        inTrash: false
      }
    })
  })

  it('projects the lock target of an external space root without a file', async () => {
    const roots = await spacesQueries.spaceRootFiles(actorId, pathSpaceId, null)
    const externalSpaceRoot = roots.find(({ file }) => file.root!.id === externalSpaceRootId)

    expect(externalSpaceRoot).toMatchObject({
      file: { id: null, path: null, root: { id: externalSpaceRootId } },
      dbFile: {
        ownerId: null,
        spaceId: pathSpaceId,
        spaceExternalRootId: externalSpaceRootId,
        shareExternalId: null,
        path: '.',
        inTrash: false
      }
    })
  })

  it('does not inherit access from an external parent without a child membership', async () => {
    await expect(sharesQueries.permissions(actorId, aliases.unauthorizedChild)).resolves.toBeUndefined()
  })

  it.each([false, true])('revokes implicit external reshare rights after an administrator demotion (still a member: %s)', async (keepsAccess) => {
    const alias = `e2e-demoted-admin-${suffix}`
    const { adminId, groupId, parentId, childId } = await db.transaction(async (tx) => {
      const adminId = dbGetInsertedUnsignedId(
        await tx.insert(users).values({ login: alias, email: `${alias}@example.test`, password: 'password', role: USER_ROLE.ADMINISTRATOR })
      )
      const groupId = dbGetInsertedUnsignedId(await tx.insert(groups).values({ name: alias }))
      const parentId = dbGetInsertedUnsignedId(await tx.insert(shares).values({ alias, name: 'External root', externalPath, ownerId: null }))
      const childId = dbGetInsertedUnsignedId(
        await tx.insert(shares).values({ alias: `${alias}-child`, name: 'Administrator reshare', ownerId: adminId, parentId, externalPath })
      )
      await tx.insert(sharesMembers).values([
        { shareId: parentId, groupId, permissions: 'd' },
        { shareId: childId, userId: actorId, permissions: 'd:m' }
      ])
      return { adminId, groupId, parentId, childId }
    })
    try {
      const keys = vi.fn().mockResolvedValue([])
      const cache = { ...noCache, keys } as unknown as Cache
      const demotionSharesQueries = new SharesQueries(db, cache)
      const sharesManager = new SharesManager(
        { create: vi.fn().mockResolvedValue(undefined) } as unknown as NotificationsManager,
        {} as FilesQuotaManager,
        demotionSharesQueries,
        spacesQueries,
        new UsersQueries(db, cache),
        {} as LinksQueries,
        db
      )

      await expect(demotionSharesQueries.permissions(adminId, alias, 1)).resolves.toMatchObject({ permissions: 'a:d:m:so' })
      await sharesManager.inPermissionTransaction(async (transaction) => {
        await transaction.tx.update(users).set({ role: USER_ROLE.USER }).where(eq(users.id, adminId))
        if (keepsAccess) await transaction.tx.insert(usersGroups).values({ userId: adminId, groupId })
        await sharesManager.revokeAdminShareAccess(adminId, transaction)
        expect(keys).not.toHaveBeenCalled()
      })

      await expect(demotionSharesQueries.permissions(adminId, alias)).resolves.toEqual(
        keepsAccess ? expect.objectContaining({ permissions: 'd' }) : undefined
      )
      await expect(demotionSharesQueries.permissions(actorId, `${alias}-child`)).resolves.toEqual(
        keepsAccess ? expect.objectContaining({ permissions: 'd' }) : undefined
      )
      expect(await demotionSharesQueries.selectShares({ id: parentId })).toMatchObject([{ id: parentId, ownerId: null }])
      expect(await demotionSharesQueries.shareExistsForOwner(adminId, childId)).toEqual(keepsAccess ? { id: childId } : undefined)
      expect(keys).toHaveBeenCalledWith(cache.genSlugKey(SharesQueries.name, 'permissions', adminId, '*', '*'))
    } finally {
      await db.delete(shares).where(eq(shares.id, parentId))
      await db.delete(groups).where(eq(groups.id, groupId))
      await db.delete(users).where(eq(users.id, adminId))
    }
  })

  it.each([
    { description: 'the member loses all access', deleteGroup: false, keepsAccess: false },
    { description: 'direct and group grants remain', deleteGroup: false, keepsAccess: true },
    { description: 'deleting the group cascades its grants', deleteGroup: true, keepsAccess: true }
  ])('propagates a group revocation to reshares when $description', async ({ deleteGroup, keepsAccess }) => {
    const alias = `e2e-revoked-share-group-${suffix}`
    const { groupId, otherGroupId, parentId, childId } = await db.transaction(async (tx) => {
      const groupId = dbGetInsertedUnsignedId(await tx.insert(groups).values({ name: alias }))
      const otherGroupId = dbGetInsertedUnsignedId(await tx.insert(groups).values({ name: `${alias}-other` }))
      const parentId = dbGetInsertedUnsignedId(await tx.insert(shares).values({ ownerId, alias, name: alias }))
      const childId = dbGetInsertedUnsignedId(
        await tx.insert(shares).values({ ownerId: actorId, parentId, alias: `${alias}-child`, name: 'Group reshare' })
      )
      await tx.insert(usersGroups).values({ userId: actorId, groupId })
      await tx.insert(sharesMembers).values([
        { shareId: parentId, groupId, permissions: 'm:so' },
        { shareId: childId, userId: ownerId, permissions: 'a:m' }
      ])
      if (keepsAccess) {
        await tx.insert(usersGroups).values({ userId: actorId, groupId: otherGroupId })
        await tx.insert(sharesMembers).values([
          { shareId: parentId, groupId: otherGroupId, permissions: 'a' },
          { shareId: parentId, userId: actorId, permissions: 'd' }
        ])
      }
      return { groupId, otherGroupId, parentId, childId }
    })

    try {
      const keys = vi.fn().mockResolvedValue([])
      const cache = { ...noCache, keys } as unknown as Cache
      const groupSharesQueries = new SharesQueries(db, cache)
      const sharesManager = new SharesManager(
        { create: vi.fn().mockResolvedValue(undefined) } as unknown as NotificationsManager,
        {} as FilesQuotaManager,
        groupSharesQueries,
        spacesQueries,
        new UsersQueries(db, cache),
        {} as LinksQueries,
        db
      )

      await sharesManager.inPermissionTransaction(async (transaction) => {
        const revoke = await sharesManager.captureShareGroupRevocation([{ userId: actorId, groupId }], transaction)
        if (deleteGroup) await transaction.tx.delete(groups).where(eq(groups.id, groupId))
        else await transaction.tx.delete(usersGroups).where(eq(usersGroups.groupId, groupId))
        await revoke()
        expect(keys).not.toHaveBeenCalled()
      })

      const parentGroupGrants = await db
        .select({ groupId: sharesMembers.groupId, permissions: sharesMembers.permissions })
        .from(sharesMembers)
        .where(eq(sharesMembers.shareId, parentId))
      expect(parentGroupGrants.some((grant) => grant.groupId === groupId && grant.permissions === 'm:so')).toBe(!deleteGroup)
      expect(await groupSharesQueries.permissions(actorId, alias)).toEqual(keepsAccess ? expect.objectContaining({ permissions: 'a:d' }) : undefined)
      const childGrants = await db.select({ permissions: sharesMembers.permissions }).from(sharesMembers).where(eq(sharesMembers.shareId, childId))
      expect(childGrants).toEqual(keepsAccess ? [{ permissions: 'a' }] : [])
      expect(await groupSharesQueries.shareExistsForOwner(actorId, childId)).toEqual(keepsAccess ? { id: childId } : undefined)
      expect(keys).toHaveBeenCalledWith(cache.genSlugKey(SharesQueries.name, 'permissions', actorId, '*', '*'))
    } finally {
      await db.delete(shares).where(eq(shares.id, parentId))
      await db.delete(groups).where(inArray(groups.id, [groupId, otherGroupId]))
    }
  })

  it('fails closed when an external child has a non-external parent', async () => {
    await expect(sharesQueries.permissions(actorId, aliases.malformedChild)).resolves.toBeUndefined()

    const roots = await sharesQueries.shareRootFiles({ id: actorId, isAdmin: false } as UserModel, null)
    expect(roots.some(({ file }) => file.root!.alias === aliases.malformedChild)).toBe(false)
  })

  it('projects guest link ids as strings in share and space members', async () => {
    const userId = dbGetInsertedUnsignedId(
      await db.insert(users).values({
        login: `e2e-link-${suffix}`,
        email: `e2e-link-${suffix}@example.test`,
        password: 'password',
        role: USER_ROLE.LINK
      })
    )
    try {
      const linkId = dbGetInsertedUnsignedId(await db.insert(links).values({ userId, uuid: `e2e-${suffix}`, name: 'Guest link' }))
      await db.insert(sharesMembers).values({ shareId: childId, userId, linkId, permissions: 'd' })
      await db.insert(spacesMembers).values({ spaceId: pathSpaceId, userId, linkId, permissions: 'd' })
      const [share, space] = await Promise.all([
        sharesQueries.getShareWithMembers({ id: ownerId, isAdmin: false } as UserModel, childId),
        spacesQueries.getSpaceAsAdminOrManager({ id: ownerId, isAdmin: true } as UserModel, pathSpaceId)
      ])

      expect(share?.members).toContainEqual(expect.objectContaining({ id: userId, linkId }))
      expect(space?.members).toContainEqual(expect.objectContaining({ id: userId, linkId }))
    } finally {
      await db.delete(users).where(eq(users.id, userId))
    }
  })

  it('includes shares created from anchored space roots when selecting parent shares', async () => {
    const parentShares = await sharesQueries.selectParentSharesFromSpaceId(pathSpaceId, [ownerId])

    expect(parentShares).toContainEqual({ id: spaceFileShareId, ownerId })
  })

  it('finds shares of a moved anchor file for revocation and space deletion', async () => {
    const alias = `e2e-move-anchor-${suffix}`
    const { destinationId, destinationRootId, anchorId, fileId, childFileId, anchorShareId, childShareId, directShareId } = await db.transaction(
      async (tx) => {
        const destinationId = dbGetInsertedUnsignedId(await tx.insert(spaces).values({ alias, name: 'Move destination' }))
        const destinationRootId = dbGetInsertedUnsignedId(
          await tx.insert(spacesRoots).values({ spaceId: destinationId, alias: 'external', name: 'External', externalPath, permissions: 'm' })
        )
        const fileId = dbGetInsertedUnsignedId(await tx.insert(files).values({ ownerId, path: '.', name: alias, isDir: true }))
        const childFileId = dbGetInsertedUnsignedId(await tx.insert(files).values({ ownerId, path: alias, name: `${alias}.txt`, isDir: false }))
        const anchorId = dbGetInsertedUnsignedId(
          await tx.insert(spacesRoots).values({ spaceId: pathSpaceId, fileId, alias, name: 'Moved anchor', permissions: 'm' })
        )
        const anchorShareId = dbGetInsertedUnsignedId(
          await tx.insert(shares).values({ ownerId, spaceId: pathSpaceId, spaceRootId: anchorId, alias: `${alias}-anchor`, name: 'Anchor share' })
        )
        const childShareId = dbGetInsertedUnsignedId(
          await tx.insert(shares).values({
            ownerId,
            spaceId: pathSpaceId,
            spaceRootId: anchorId,
            fileId: childFileId,
            alias: `${alias}-child`,
            name: 'Child file share'
          })
        )
        const directShareId = dbGetInsertedUnsignedId(
          await tx.insert(shares).values({ ownerId, fileId, alias: `${alias}-personal`, name: 'Personal share' })
        )
        await tx
          .insert(sharesMembers)
          .values([anchorShareId, childShareId, directShareId].map((shareId) => ({ shareId, userId: actorId, permissions: 'm' })))
        return { destinationId, destinationRootId, anchorId, fileId, childFileId, anchorShareId, childShareId, directShareId }
      }
    )
    const allShareIds = [anchorShareId, childShareId, directShareId]

    try {
      const filesQueries = new FilesQueries(db)
      await filesQueries.moveFiles(
        { ownerId, inTrash: false, path: `${alias}/${alias}.txt` },
        { ownerId, inTrash: false, path: `${alias}.txt` },
        false
      )
      await filesQueries.moveFiles(
        { ownerId, inTrash: false, path: alias },
        { spaceId: destinationId, spaceExternalRootId: destinationRootId, inTrash: false, path: alias },
        true
      )

      const cache = { ...noCache, keys: vi.fn().mockResolvedValue([]), del: vi.fn().mockResolvedValue(true) } as unknown as Cache
      const destinationSharesQueries = new SharesQueries(db, cache)
      const destinationSpacesQueries = new SpacesQueries(db, cache, filesQueries)
      const usersQueries = new UsersQueries(db, cache)
      const notificationsManager = { create: vi.fn().mockResolvedValue(undefined) } as unknown as NotificationsManager
      const filesQuotaManager = {} as FilesQuotaManager
      const sharesManager = new SharesManager(
        notificationsManager,
        filesQuotaManager,
        destinationSharesQueries,
        destinationSpacesQueries,
        usersQueries,
        {} as LinksQueries,
        db
      )
      const spacesManager = new SpacesManager(destinationSpacesQueries, usersQueries, sharesManager, filesQuotaManager, notificationsManager)
      const destinationSpace = { id: destinationId, alias, name: 'Move destination' }
      const destinationRoot = (await destinationSpacesQueries.getSpaceRoots(destinationId)).find(({ id }) => id === destinationRootId)!
      await spacesManager['updateRoots'](
        new UserModel({ id: actorId, role: USER_ROLE.ADMINISTRATOR }),
        destinationSpace,
        [destinationRoot],
        [{ ...destinationRoot, permissions: '' }],
        [destinationRoot.alias],
        [destinationRoot.name]
      )
      const permissionsAfterReduction = await db
        .select({ shareId: sharesMembers.shareId, permissions: sharesMembers.permissions })
        .from(sharesMembers)
        .where(inArray(sharesMembers.shareId, allShareIds))
      expect(new Map(permissionsAfterReduction.map(({ shareId, permissions }) => [shareId, permissions]))).toEqual(
        new Map([
          [anchorShareId, ''],
          [directShareId, ''],
          [childShareId, 'm']
        ])
      )

      const deleteShare = vi.spyOn(destinationSharesQueries, 'deleteShare')
      await spacesManager['deleteOrDisableSpace'](destinationSpace, true)
      expect(new Set(deleteShare.mock.calls.map(([id]) => id))).toEqual(new Set(allShareIds))
      expect(await sharesQueries.selectShares({ id: allShareIds })).toEqual([])
      expect(
        await db
          .select({ id: files.id })
          .from(files)
          .where(inArray(files.id, [fileId, childFileId]))
      ).toEqual([{ id: childFileId }])
    } finally {
      await db.delete(shares).where(inArray(shares.id, allShareIds))
      await db.delete(spacesRoots).where(eq(spacesRoots.id, anchorId))
      await db.delete(files).where(inArray(files.id, [fileId, childFileId]))
      await db.delete(spaces).where(eq(spaces.id, destinationId))
    }
  })

  it('removes an anchored root and reduces the retained root permissions even when link cleanup fails', async () => {
    const alias = `e2e-root-revocation-${suffix}`
    const name = 'Root revocation'
    const linkLogin = `e2e-root-link-${suffix}`
    const spaceId = dbGetInsertedUnsignedId(await db.insert(spaces).values({ alias, name }))
    const fileId = dbGetInsertedUnsignedId(await db.insert(files).values({ ownerId, path: '.', name: alias, isDir: true }))
    try {
      const linkUserId = dbGetInsertedUnsignedId(
        await db.insert(users).values({ login: linkLogin, email: `${linkLogin}@example.test`, password: 'password', role: USER_ROLE.LINK })
      )
      const linkId = dbGetInsertedUnsignedId(await db.insert(links).values({ userId: linkUserId, uuid: linkLogin, name: 'Guest link' }))
      await db.insert(spacesMembers).values([
        { spaceId, userId: actorId, role: SPACE_ROLE.IS_MANAGER, permissions: '' },
        { spaceId, userId: ownerId, permissions: 'si' },
        { spaceId, userId: linkUserId, linkId, permissions: 'd' }
      ])
      await db.insert(spacesRoots).values({ spaceId, fileId, alias: 'anchored', name: 'Anchored', permissions: 'd' })
      const retainedRoot = { spaceId, alias: 'retained', name: 'Retained', externalPath, permissions: 'd:m' }
      const retainedRootId = dbGetInsertedUnsignedId(await db.insert(spacesRoots).values(retainedRoot))

      const cache = { ...noCache, keys: vi.fn().mockResolvedValue([]) } as unknown as Cache
      const notificationsManager = { create: vi.fn().mockResolvedValue(undefined) } as unknown as NotificationsManager
      const filesQuotaManager = {} as FilesQuotaManager
      const usersQueries = new UsersQueries(db, cache)
      const rootSpacesQueries = new SpacesQueries(db, cache, {} as FilesQueries)
      const sharesManager = new SharesManager(
        notificationsManager,
        filesQuotaManager,
        sharesQueries,
        rootSpacesQueries,
        usersQueries,
        {} as LinksQueries,
        db
      )
      const spacesManager = new SpacesManager(rootSpacesQueries, usersQueries, sharesManager, filesQuotaManager, notificationsManager)
      const cleanupError = Object.assign(new Error('Cannot remove the guest link directory'), { code: 'EACCES' })
      vi.spyOn(sharesManager, 'deleteLinkMembers').mockImplementationOnce(async (members, type) => {
        expect(members).toEqual([expect.objectContaining({ id: linkUserId, linkId })])
        expect(type).toBe(LINK_TYPE.SPACE)
        expect(await rootSpacesQueries.getSpaceRoots(spaceId)).toEqual([expect.objectContaining({ id: retainedRootId, permissions: 'd:m' })])
        throw cleanupError
      })
      const update = createOrUpdateSpaceSchema.parse({
        name,
        description: null,
        enabled: true,
        storageIndexing: true,
        managers: [{ id: actorId, type: MEMBER_TYPE.USER }],
        roots: [{ ...retainedRoot, id: retainedRootId, permissions: 'd' }]
      })
      await expect(spacesManager.updateSpace(new UserModel({ id: actorId, role: USER_ROLE.ADMINISTRATOR }), spaceId, update)).rejects.toBe(
        cleanupError
      )
      expect((await rootSpacesQueries.getSpaceMemberIds(spaceId)).userIds).not.toContain(ownerId)
      expect(await rootSpacesQueries.getSpaceRoots(spaceId)).toEqual([expect.objectContaining({ id: retainedRootId, permissions: 'd' })])
      expect(await db.select({ id: files.id }).from(files).where(eq(files.id, fileId))).toEqual([{ id: fileId }])
    } finally {
      await db.delete(spaces).where(eq(spaces.id, spaceId))
      await db.delete(users).where(eq(users.login, linkLogin))
      await db.delete(files).where(eq(files.id, fileId))
    }
  })

  it.each([
    { change: 'removes anchored roots and reshares when the only group grant is removed', keepGroup: false, failGroupLookup: false },
    { change: 'keeps anchored roots and reshares when removing a member who still has group access', keepGroup: true, failGroupLookup: false },
    { change: 'rolls back a group revocation when the group membership lookup fails', keepGroup: false, failGroupLookup: true }
  ])('$change', async ({ keepGroup, failGroupLookup }) => {
    const alias = `e2e-root-${keepGroup ? 'keep' : 'remove'}-group${failGroupLookup ? '-rollback' : ''}-${suffix}`
    const name = 'Group access to anchored roots'
    const permissions = 'm:si:so'
    const { spaceId, groupId, fileId, rootId, shareIds } = await db.transaction(async (tx) => {
      const spaceId = dbGetInsertedUnsignedId(await tx.insert(spaces).values({ alias, name }))
      const groupId = dbGetInsertedUnsignedId(await tx.insert(groups).values({ name: alias }))
      await tx.insert(usersGroups).values({ userId: ownerId, groupId })
      await tx
        .insert(spacesMembers)
        .values([
          { spaceId, userId: actorId, role: SPACE_ROLE.IS_MANAGER, permissions: '' },
          { spaceId, groupId, permissions },
          ...(keepGroup ? [{ spaceId, userId: ownerId, permissions }] : [])
        ])
      const fileId = dbGetInsertedUnsignedId(await tx.insert(files).values({ ownerId, path: '.', name: alias, isDir: true }))
      const rootId = dbGetInsertedUnsignedId(
        await tx.insert(spacesRoots).values({ spaceId, fileId, alias: 'anchored', name: 'Anchored', permissions })
      )
      const shareId = dbGetInsertedUnsignedId(
        await tx.insert(shares).values({ ownerId: actorId, spaceId, spaceRootId: rootId, alias: `${alias}-share`, name: 'Anchored share' })
      )
      const reshareId = dbGetInsertedUnsignedId(
        await tx.insert(shares).values({
          ownerId,
          spaceId,
          spaceRootId: rootId,
          parentId: shareId,
          alias: `${alias}-reshare`,
          name: 'Anchored reshare'
        })
      )
      await tx.insert(sharesMembers).values([
        { shareId, userId: ownerId, permissions: 'm:so' },
        { shareId: reshareId, userId: actorId, permissions: 'm' }
      ])
      return { spaceId, groupId, fileId, rootId, shareIds: [shareId, reshareId] }
    })

    try {
      await fs.mkdir(SpaceModel.getFilesPath(alias), { recursive: true })
      const cacheKeys = vi.fn().mockResolvedValue([])
      const cache = { ...noCache, keys: cacheKeys } as unknown as Cache
      const notificationsManager = { create: vi.fn().mockResolvedValue(undefined) } as unknown as NotificationsManager
      const filesQuotaManager = {} as FilesQuotaManager
      const usersQueries = new UsersQueries(db, cache)
      const rootSpacesQueries = new SpacesQueries(db, cache, {} as FilesQueries)
      const rootSharesQueries = new SharesQueries(db, cache)
      const sharesManager = new SharesManager(
        notificationsManager,
        filesQuotaManager,
        rootSharesQueries,
        rootSpacesQueries,
        usersQueries,
        {} as LinksQueries,
        db
      )
      const spacesManager = new SpacesManager(rootSpacesQueries, usersQueries, sharesManager, filesQuotaManager, notificationsManager)
      const roots = await rootSpacesQueries.getSpaceRoots(spaceId)
      expect(roots).toEqual([expect.objectContaining({ id: rootId, owner: expect.objectContaining({ id: ownerId }) })])
      expect(await rootSpacesQueries.permissions(ownerId, alias, null)).toMatchObject({ id: spaceId })

      const update = createOrUpdateSpaceSchema.parse({
        name,
        description: null,
        enabled: true,
        storageIndexing: true,
        managers: [{ id: actorId, type: MEMBER_TYPE.USER }],
        members: keepGroup ? [{ id: groupId, type: MEMBER_TYPE.GROUP, permissions }] : [],
        roots: roots.map(({ owner: _owner, ...root }) => root)
      })
      const updateSpace = () => spacesManager.updateSpace({ id: actorId, isAdmin: false } as UserModel, spaceId, update)
      if (failGroupLookup) {
        const lookupError = new Error('Unable to resolve group members')
        vi.spyOn(usersQueries, 'groupMemberships').mockRejectedValueOnce(lookupError)
        await expect(updateSpace()).rejects.toBe(lookupError)
        expect(cacheKeys).not.toHaveBeenCalled()
      } else {
        await expect(updateSpace()).resolves.toMatchObject({ id: spaceId })
      }

      const keepsAccess = keepGroup || failGroupLookup
      expect(await rootSpacesQueries.getSpaceMemberIds(spaceId)).toEqual({ userIds: [actorId], groupIds: keepsAccess ? [groupId] : [] })
      const accessAfterUpdate = await rootSpacesQueries.permissions(ownerId, alias, null)
      expect(accessAfterUpdate?.id ?? null).toBe(keepsAccess ? spaceId : null)
      const rootsAfterUpdate = await rootSpacesQueries.getSpaceRoots(spaceId)
      expect(rootsAfterUpdate.map(({ id }) => id)).toEqual(keepsAccess ? [rootId] : [])
      const sharesAfterUpdate = await rootSharesQueries.selectShares({ id: shareIds })
      expect(new Set(sharesAfterUpdate.map(({ id }) => id))).toEqual(new Set(keepsAccess ? shareIds : []))
      const sharePermissions = await db
        .select({ permissions: sharesMembers.permissions })
        .from(sharesMembers)
        .where(inArray(sharesMembers.shareId, shareIds))
        .orderBy(sharesMembers.shareId)
      expect(sharePermissions.map(({ permissions }) => permissions)).toEqual(keepsAccess ? ['m:so', 'm'] : [])
      expect(await db.select({ id: files.id }).from(files).where(eq(files.id, fileId))).toEqual([{ id: fileId }])
    } finally {
      try {
        await db.delete(spaces).where(eq(spaces.id, spaceId))
        await db.delete(groups).where(eq(groups.id, groupId))
        await db.delete(files).where(eq(files.id, fileId))
      } finally {
        await fs.rm(SpaceModel.getHomePath(alias), { recursive: true, force: true })
      }
    }
  })

  it('looks up moved shares by file or anchor and honors an already restrictive destination root', async () => {
    const sourcePath = 'restricted-move-source'
    const rootShareAlias = `e2e-moved-anchor-${suffix}`
    const fileShareAlias = `e2e-moved-descendant-${suffix}`
    const { destinationRootId, directoryId, fileId, publicLinks } = await db.transaction(async (tx) => {
      const destinationRootId = dbGetInsertedUnsignedId(
        await tx
          .insert(spacesRoots)
          .values({ spaceId: pathSpaceId, alias: 'restricted-move', name: 'Restricted move', externalPath, permissions: 'd' })
      )
      const directoryId = dbGetInsertedUnsignedId(await tx.insert(files).values({ spaceId: pathSpaceId, path: '.', name: sourcePath, isDir: true }))
      const fileId = dbGetInsertedUnsignedId(
        await tx.insert(files).values({ spaceId: pathSpaceId, path: sourcePath, name: 'shared.txt', isDir: false })
      )
      const anchorId = dbGetInsertedUnsignedId(
        await tx.insert(spacesRoots).values({ spaceId: pathSpaceId, fileId: directoryId, alias: 'moving-anchor', name: 'Moving anchor' })
      )
      const rootShareId = dbGetInsertedUnsignedId(
        await tx.insert(shares).values({ ownerId, spaceId: pathSpaceId, spaceRootId: anchorId, alias: rootShareAlias, name: 'Shared anchor' })
      )
      const fileShareId = dbGetInsertedUnsignedId(
        await tx.insert(shares).values({ ownerId, parentId: rootShareId, fileId, alias: fileShareAlias, name: 'Shared descendant' })
      )
      await tx.insert(sharesMembers).values([
        { shareId: rootShareId, userId: actorId, permissions: 'd:m:so' },
        { shareId: fileShareId, userId: actorId, permissions: 'd:m:so' }
      ])
      const publicLinks: { userId: string; uuid: string }[] = []
      for (const [shareId, uuid] of [
        [rootShareId, `e2e-moved-root-link-${suffix}`],
        [fileShareId, `e2e-moved-file-link-${suffix}`]
      ]) {
        const userId = dbGetInsertedUnsignedId(
          await tx.insert(users).values({ login: uuid, email: `${uuid}@example.test`, password: 'password', role: USER_ROLE.LINK })
        )
        const linkId = dbGetInsertedUnsignedId(await tx.insert(links).values({ userId, uuid, name: 'Moved link' }))
        await tx.insert(sharesMembers).values({ shareId, userId, linkId, permissions: 'd:m' })
        publicLinks.push({ userId, uuid })
      }
      return { destinationRootId, directoryId, fileId, publicLinks }
    })

    try {
      const linksQueries = new LinksQueries(db, noCache)
      const source = { spaceId: pathSpaceId, path: sourcePath, inTrash: false }
      const { shareAliases, spaceAliases } = await sharesQueries.permissionAliasesForFile(source, true)
      expect(shareAliases.sort()).toEqual([rootShareAlias, fileShareAlias].sort())
      expect(spaceAliases).toEqual([pathSpaceAlias])
      for (const alias of shareAliases) await expect(sharesQueries.permissions(actorId, alias)).resolves.toMatchObject({ permissions: 'd:m:so' })
      for (const { uuid } of publicLinks) await expect(linksQueries.spaceLink(uuid)).resolves.toMatchObject({ share: { permissions: 'd:m' } })

      await new FilesQueries(db).moveFiles(source, { ...source, spaceExternalRootId: destinationRootId, path: 'moved-directory' }, true)

      const listedShares = await sharesQueries.shareRootFiles({ id: actorId, isAdmin: false } as UserModel, null)
      for (const alias of shareAliases) {
        await expect(sharesQueries.permissions(actorId, alias)).resolves.toMatchObject({
          permissions: 'd',
          root: { file: { root: { id: destinationRootId } } }
        })
        expect(listedShares.find(({ file }) => file.root!.alias === alias)).toMatchObject({ file: { root: { permissions: 'd' } } })
      }
      for (const { uuid } of publicLinks) await expect(linksQueries.spaceLink(uuid)).resolves.toMatchObject({ share: { permissions: 'd' } })
    } finally {
      const linkUserIds = publicLinks.map(({ userId }) => userId)
      await db.delete(users).where(inArray(users.id, linkUserIds))
      await db.delete(files).where(inArray(files.id, [directoryId, fileId]))
      await db.delete(spacesRoots).where(eq(spacesRoots.id, destinationRootId))
    }
  })

  it('keeps an external reshare independent of the space root its file was moved to', async () => {
    const alias = `e2e-external-reshare-after-move-${suffix}`
    const { destinationRootId, fileId, reshareId } = await db.transaction(async (tx) => {
      const destinationRootId = dbGetInsertedUnsignedId(
        await tx.insert(spacesRoots).values({
          spaceId: pathSpaceId,
          alias: 'external-reshare-destination',
          name: 'External reshare destination',
          externalPath: `${externalPath}-destination`,
          permissions: 'd:m'
        })
      )
      const fileId = dbGetInsertedUnsignedId(
        await tx.insert(files).values({ shareExternalId: externalRootId, path: '.', name: 'before-move.txt', isDir: false })
      )
      const reshareId = dbGetInsertedUnsignedId(
        await tx
          .insert(shares)
          .values({ ownerId: actorId, parentId: externalRootId, fileId, alias, name: 'External reshare before move', externalPath })
      )
      await tx.insert(sharesMembers).values({ shareId: reshareId, userId: ownerId, permissions: 'm' })
      return { destinationRootId, fileId, reshareId }
    })

    try {
      await new FilesQueries(db).moveFiles(
        { shareExternalId: externalRootId, inTrash: false, path: 'before-move.txt' },
        { spaceId: pathSpaceId, spaceExternalRootId: destinationRootId, inTrash: false, path: 'after-move.txt' },
        false
      )

      await db.transaction(async (tx) => {
        await tx.update(spacesRoots).set({ permissions: 'd' }).where(eq(spacesRoots.id, destinationRootId))
        expect(await sharesQueries.membersFromSpaceRootSharesPermissions(pathSpaceId, destinationRootId, 'm', tx)).toEqual([])
        expect(await sharesQueries.sharesCascadingFromSpaceRoot(pathSpaceId, destinationRootId, tx)).toEqual([
          expect.objectContaining({ id: reshareId })
        ])
      })
      await expect(sharesQueries.permissions(ownerId, alias)).resolves.toMatchObject({
        permissions: 'm',
        root: { externalPath, externalParentShareId: externalRootId, file: { path: 'after-move.txt' } }
      })
      await expect(sharesQueries.getShareWithMembers(new UserModel({ id: actorId, role: USER_ROLE.USER }), reshareId)).resolves.toMatchObject({
        fileRootPermissions: null
      })
    } finally {
      await db.delete(files).where(eq(files.id, fileId))
      await db.delete(spacesRoots).where(eq(spacesRoots.id, destinationRootId))
    }
  })

  it('revokes modify permission on a reshare moved to an external space root while keeping its parent grants', async () => {
    const sourceDirectory = 'shared-directory'
    const name = 'shared-before-move.txt'
    const { rootId, fileId, sharedFileId, shareId, reshareId } = await db.transaction(async (tx) => {
      const rootId = dbGetInsertedUnsignedId(
        await tx.insert(spacesRoots).values({
          spaceId: pathSpaceId,
          alias: 'move-target',
          name: 'Move target',
          externalPath: `${externalPath}/move-target`,
          permissions: 'a:d:m:so'
        })
      )
      const fileId = dbGetInsertedUnsignedId(await tx.insert(files).values({ spaceId: pathSpaceId, path: sourceDirectory, name, isDir: false }))
      const sharedFileId = dbGetInsertedUnsignedId(
        await tx.insert(files).values({ spaceId: pathSpaceId, path: '.', name: sourceDirectory, isDir: true })
      )
      const shareId = dbGetInsertedUnsignedId(
        await tx
          .insert(shares)
          .values({ ownerId, spaceId: pathSpaceId, fileId: sharedFileId, alias: `e2e-shared-before-move-${suffix}`, name: 'Shared before move' })
      )
      const reshareId = dbGetInsertedUnsignedId(
        await tx.insert(shares).values({
          ownerId: actorId,
          parentId: shareId,
          spaceId: pathSpaceId,
          fileId,
          alias: `e2e-reshared-before-move-${suffix}`,
          name: 'Reshared before move'
        })
      )
      await tx.insert(sharesMembers).values([
        { shareId, userId: actorId, permissions: 'a:d:m:so' },
        { shareId: reshareId, userId: ownerId, permissions: 'd:m' }
      ])
      return { rootId, fileId, sharedFileId, shareId, reshareId }
    })

    try {
      const filesQueries = new FilesQueries(db)
      await filesQueries.moveFiles(
        { spaceId: pathSpaceId, inTrash: false, path: `${sourceDirectory}/${name}` },
        { spaceId: pathSpaceId, spaceExternalRootId: rootId, inTrash: false, path: name },
        false
      )
      const cache = { ...noCache, keys: vi.fn().mockResolvedValue([]) } as unknown as Cache
      const rootSpacesQueries = new SpacesQueries(db, cache, filesQueries)
      const usersQueries = new UsersQueries(db, cache)
      const notificationsManager = {} as NotificationsManager
      const filesQuotaManager = {} as FilesQuotaManager
      const sharesManager = new SharesManager(
        notificationsManager,
        filesQuotaManager,
        new SharesQueries(db, cache),
        rootSpacesQueries,
        usersQueries,
        {} as LinksQueries,
        db
      )
      const spacesManager = new SpacesManager(rootSpacesQueries, usersQueries, sharesManager, filesQuotaManager, notificationsManager)
      const root = (await rootSpacesQueries.getSpaceRoots(pathSpaceId)).find(({ id }) => id === rootId)!
      const space = { id: pathSpaceId, alias: `e2e-share-path-space-${suffix}`, name: 'Share path space' }
      const actor = new UserModel({ id: actorId, role: USER_ROLE.USER })
      await spacesManager['updateRoots'](
        new UserModel({ id: actorId, role: USER_ROLE.ADMINISTRATOR }),
        space,
        [root],
        [{ ...root, permissions: 'a:d:so' }],
        [root.alias],
        [root.name]
      )

      const members = await db
        .select({ shareId: sharesMembers.shareId, userId: sharesMembers.userId, permissions: sharesMembers.permissions })
        .from(sharesMembers)
        .where(inArray(sharesMembers.shareId, [shareId, reshareId]))
        .orderBy(sharesMembers.shareId)
      expect(members).toEqual([
        { shareId, userId: actorId, permissions: 'a:d:m:so' },
        { shareId: reshareId, userId: ownerId, permissions: 'd' }
      ])

      const update = createOrUpdateShareSchema.parse({
        name: 'Reshared before move',
        description: 'Permissions edited after move',
        enabled: true,
        storageIndexing: true,
        members: [{ id: ownerId, type: MEMBER_TYPE.USER, permissions: 'd:m' }]
      })
      await expect(sharesManager.updateShare(actor, reshareId, update)).resolves.toMatchObject({
        members: [expect.objectContaining({ id: ownerId, permissions: 'd' })]
      })
    } finally {
      await db.delete(files).where(inArray(files.id, [fileId, sharedFileId]))
      await db.delete(spacesRoots).where(eq(spacesRoots.id, rootId))
    }
  })

  it('rolls back a failed root deletion and removes deep share branches before deleting the root', async () => {
    const rootId = dbGetInsertedUnsignedId(
      await db.insert(spacesRoots).values({ spaceId: pathSpaceId, alias: 'cascade', name: 'Cascade', externalPath: `${externalPath}/cascade` })
    )
    const affectedIds: string[] = []
    try {
      // This exceeds InnoDB's foreign key cascade depth limit.
      for (let depth = 0; depth < 18; depth++) {
        affectedIds.push(
          dbGetInsertedUnsignedId(
            await db.insert(shares).values({
              ownerId,
              ...(depth === 0 ? { spaceId: pathSpaceId, spaceRootId: rootId } : { parentId: affectedIds.at(-1) }),
              alias: `e2e-cascade-${depth}-${suffix}`,
              name: `Share at depth ${depth}`
            })
          )
        )
      }
      const lastShareId = affectedIds.at(-1)!
      const fileId = dbGetInsertedUnsignedId(
        await db.insert(files).values({ spaceId: pathSpaceId, spaceExternalRootId: rootId, path: '.', name: 'cascade.txt', isDir: false })
      )
      const fileShareId = dbGetInsertedUnsignedId(
        await db.insert(shares).values({ ownerId, fileId, alias: `e2e-cascade-file-${suffix}`, name: 'File share' })
      )
      affectedIds.push(fileShareId)
      const dependentFileId = dbGetInsertedUnsignedId(
        await db.insert(files).values({ shareExternalId: lastShareId, path: '.', name: 'dependent.txt', isDir: false })
      )
      const dependentShareId = dbGetInsertedUnsignedId(
        await db.insert(shares).values({ ownerId, fileId: dependentFileId, alias: `e2e-cascade-dependent-${suffix}`, name: 'Dependent share' })
      )
      affectedIds.push(dependentShareId)
      const dependentAnchorId = dbGetInsertedUnsignedId(
        await db.insert(spacesRoots).values({ spaceId: pathSpaceId, fileId: dependentFileId, alias: 'cascade-anchor', name: 'Cascade anchor' })
      )
      const anchoredShareId = dbGetInsertedUnsignedId(
        await db.insert(shares).values({
          ownerId,
          spaceId: pathSpaceId,
          spaceRootId: dependentAnchorId,
          alias: `e2e-cascade-anchor-${suffix}`,
          name: 'Dependent anchor share'
        })
      )
      affectedIds.push(anchoredShareId)
      await db.insert(sharesMembers).values({ shareId: lastShareId, userId: actorId, permissions: 'm' })

      const cacheKeys = vi.fn().mockResolvedValue([])
      const cache = { ...noCache, keys: cacheKeys } as unknown as Cache
      const notifications = vi.fn().mockResolvedValue(undefined)
      const notificationsManager = { create: notifications } as unknown as NotificationsManager
      const filesQuotaManager = {} as FilesQuotaManager
      const rootSpacesQueries = new SpacesQueries(db, cache, {} as FilesQueries)
      const rootSharesQueries = new SharesQueries(db, cache)
      const usersQueries = new UsersQueries(db, cache)
      const sharesManager = new SharesManager(
        notificationsManager,
        filesQuotaManager,
        rootSharesQueries,
        rootSpacesQueries,
        usersQueries,
        {} as LinksQueries,
        db
      )
      const spacesManager = new SpacesManager(rootSpacesQueries, usersQueries, sharesManager, filesQuotaManager, notificationsManager)
      vi.spyOn(rootSpacesQueries, 'removeRoot').mockResolvedValueOnce(false)
      const root = (await rootSpacesQueries.getSpaceRoots(pathSpaceId)).find(({ id }) => id === rootId)!
      const space = { id: pathSpaceId, alias: `e2e-share-path-space-${suffix}`, name: 'Share path space' }
      const updateRoots = () => spacesManager['updateRoots']({ id: actorId } as UserModel, space, [root], [], [root.alias], [root.name])

      await expect(updateRoots()).rejects.toMatchObject({ status: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Unable to delete space root' })
      expect(cacheKeys).not.toHaveBeenCalled()
      expect(notifications).not.toHaveBeenCalled()
      expect(await sharesQueries.selectShares({ id: affectedIds })).toHaveLength(affectedIds.length)

      await updateRoots()
      expect(await db.select({ id: spacesRoots.id }).from(spacesRoots).where(eq(spacesRoots.id, rootId))).toEqual([])
      expect(await sharesQueries.selectShares({ id: affectedIds })).toEqual([])
    } finally {
      for (const id of [...affectedIds].reverse()) await db.delete(shares).where(eq(shares.id, id))
      await db.delete(spacesRoots).where(eq(spacesRoots.id, rootId))
    }
  })

  it.each([
    { outcome: 'permanently deletes a deeply reshared file from an external share', inTrash: false },
    { outcome: 'preserves a restorable trash file and its metadata when disk removal fails', inTrash: true }
  ])('$outcome', async ({ inTrash }) => {
    const aliasPrefix = `e2e-delete-share-${inTrash ? 'trash' : 'external'}-${suffix}`
    const fileScope = { ...(inTrash ? { ownerId } : { shareExternalId: externalRootId }), inTrash }
    const comment = 'Keep this comment if deletion fails'
    const { fileId, branchIds, guestLink } = await db.transaction(async (tx) => {
      const fileId = dbGetInsertedUnsignedId(await tx.insert(files).values({ ...fileScope, path: '.', name: aliasPrefix, isDir: true }))
      await tx.insert(comments).values({ userId: ownerId, fileId, content: comment })
      const branchIds: string[] = []
      const branchDepth = inTrash ? 2 : 18
      for (let depth = 0; depth < branchDepth; depth++) {
        branchIds.push(
          dbGetInsertedUnsignedId(
            await tx.insert(shares).values({
              ownerId: depth % 2 === 0 ? ownerId : actorId,
              fileId,
              parentId: branchIds.at(-1) ?? (inTrash ? undefined : externalRootId),
              externalPath: inTrash ? undefined : externalPath,
              alias: `${aliasPrefix}-${depth}`,
              name: `Share at depth ${depth}`
            })
          )
        )
      }
      const login = `${aliasPrefix}-link`
      const userId = dbGetInsertedUnsignedId(
        await tx.insert(users).values({ login, email: `${login}@example.test`, password: 'password', role: USER_ROLE.LINK })
      )
      const linkId = dbGetInsertedUnsignedId(await tx.insert(links).values({ userId, uuid: randomUUID().replaceAll('-', ''), name: 'Branch link' }))
      await tx.insert(sharesMembers).values([
        { shareId: branchIds[0], userId: actorId, permissions: 'm:so' },
        { shareId: branchIds.at(-1)!, userId, linkId, permissions: 'm' }
      ])
      return { fileId, branchIds, guestLink: { userId, linkId } }
    })

    const removeHome = vi.spyOn(fs, 'rm').mockResolvedValue(undefined)
    try {
      const keys = vi.fn().mockResolvedValue([])
      const cache = { ...noCache, keys } as unknown as Cache
      const notifications = vi.fn().mockResolvedValue(undefined)
      const branchSharesQueries = new SharesQueries(db, cache)
      const sharesManager = new SharesManager(
        { create: notifications } as unknown as NotificationsManager,
        {} as FilesQuotaManager,
        branchSharesQueries,
        new SpacesQueries(db, cache, {} as FilesQueries),
        new UsersQueries(db, cache),
        new LinksQueries(db, cache),
        db
      )
      const filesManager = new FilesManager(
        createMock(),
        new FilesQueries(db),
        createMock(),
        createMock(),
        createMock(),
        createMock(),
        createMock(),
        branchSharesQueries,
        spacesQueries,
        sharesManager
      )
      const dbFile = { ...fileScope, path: aliasPrefix }
      const fileRecords = () => db.select({ id: files.id, inTrash: files.inTrash }).from(files).where(eq(files.id, fileId))
      const linkRecords = () => db.select({ linkId: links.id, userId: links.userId }).from(links).where(eq(links.id, guestLink.linkId))
      if (inTrash) {
        const diskError = new Error('Unable to remove the trash entry')
        await expect(filesManager.deletePermanentFileRecords(dbFile, true, vi.fn().mockRejectedValue(diskError))).rejects.toBe(diskError)
        expect(await fileRecords()).toEqual([{ id: fileId, inTrash: true }])
        expect(await db.select({ content: comments.content }).from(comments).where(eq(comments.fileId, fileId))).toEqual([{ content: comment }])
        expect(await branchSharesQueries.selectShares({ id: branchIds })).toHaveLength(branchIds.length)
        expect(
          await db.select({ permissions: sharesMembers.permissions }).from(sharesMembers).where(eq(sharesMembers.shareId, branchIds[0]))
        ).toEqual([{ permissions: 'm:so' }])
        expect(await linkRecords()).toEqual([guestLink])
        expect(keys).not.toHaveBeenCalled()
        expect(notifications).not.toHaveBeenCalled()
        expect(removeHome).not.toHaveBeenCalled()
      }

      const removeFile = vi.fn().mockResolvedValue(undefined)
      await filesManager.deletePermanentFileRecords(dbFile, true, removeFile)
      expect(removeFile).toHaveBeenCalledOnce()
      expect(await fileRecords()).toEqual([])
      expect(await linkRecords()).toEqual([])
      expect(await branchSharesQueries.selectShares({ id: branchIds })).toEqual([])
      expect(notifications).toHaveBeenCalledExactlyOnceWith([actorId], expect.objectContaining({ element: 'Share at depth 0' }), {
        author: undefined,
        action: ACTION.DELETE
      })
      if (!inTrash) {
        expect(await sharesQueries.selectShares({ id: [externalRootId, childId] })).toHaveLength(2)
      }
    } finally {
      removeHome.mockRestore()
      for (const id of [...branchIds].reverse()) await db.delete(shares).where(eq(shares.id, id))
      await db.delete(users).where(eq(users.id, guestLink.userId))
      await db.delete(files).where(eq(files.id, fileId))
    }
  })

  it('includes reshares of files moved out of a folder when the folder is permanently deleted', async () => {
    const source = { ownerId, path: `${pathRootName}/${parentDirectoryName}`, inTrash: false }
    const directAliases = [aliases.parentFile, aliases.childFile, aliases.sameFileChild]

    expect((await sharesQueries.permissionAliasesForFile(source, true)).shareAliases.sort()).toEqual(directAliases.sort())
    const dependencies = await db.transaction((tx) => sharesQueries.fileDeletionDependencies(source, true, tx))
    expect([...new Set(dependencies.shares.map(({ alias }) => alias))].sort()).toEqual([...directAliases, aliases.movedChildFile].sort())
  })

  it('resolves file paths literally from space and parent-share roots', async () => {
    const listedShares = await sharesQueries.listShares({ id: ownerId, isAdmin: false } as UserModel)

    expect(listedShares.find(({ id }) => id === spaceFileShareId)).toMatchObject({
      parent: null,
      file: { id: expect.any(String), path: `${pathRootName}/space-target.txt` }
    })
    expect(listedShares.find(({ id }) => id === childFileShareId)).toMatchObject({
      parent: { id: parentFileShareId },
      file: { path: 'notes[/child.txt' }
    })
    expect(listedShares.find(({ id }) => id === movedSpaceFileShareId)).toMatchObject({
      file: { path: `${movedPathRootName}/space-moved.txt` }
    })
    expect(listedShares.find(({ id }) => id === movedChildFileShareId)).toMatchObject({
      file: { path: `${pathRootName}/${movedParentDirectoryName}/child-moved.txt` }
    })
    expect(listedShares.find(({ id }) => id === sameFileChildShareId)).toMatchObject({
      file: { path: '.' }
    })
  })
})
