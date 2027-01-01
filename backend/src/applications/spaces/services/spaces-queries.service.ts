import { toErrorMessage } from '../../../common/errors.js'
import { Inject, Injectable, Logger } from '@nestjs/common'
import { and, countDistinct, eq, inArray, isNotNull, isNull, max, ne, or, SQL, sql } from 'drizzle-orm'
import { alias, type SelectedFields, union } from 'drizzle-orm/mysql-core'
import { MySql2PreparedQuery, MySqlQueryResult } from 'drizzle-orm/mysql2'
import { ACTION } from '../../../common/constants.js'
import { popFromObject } from '../../../common/shared.js'
import { CacheDecorator } from '../../../infrastructure/cache/cache.decorator.js'
import { Cache } from '../../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import { getMysqlError } from '../../../infrastructure/database/errors.js'
import type { DBSchema, DBTransaction } from '../../../infrastructure/database/interfaces/database.interface.js'
import {
  concatDistinctObjectsInArray,
  convertToSelect,
  convertToWhere,
  dateTimeUTC,
  dbCheckAffectedRows,
  dbGetInsertedUnsignedId,
  dbParseJson
} from '../../../infrastructure/database/utils.js'
import { fileHasCommentsSubquerySQL } from '../../comments/schemas/comments.schema.js'
import { FileDBProps } from '../../files/core/interfaces/file-db-props.interface.js'
import { FileProps } from '../../files/core/interfaces/file-props.interface.js'
import { filesFavorites } from '../../files/favorites/schemas/files-favorites.schema.js'
import type { File } from '../../files/core/schemas/file.interface.js'
import { filePathSQL, files } from '../../files/core/schemas/files.schema.js'
import { FilesQueries } from '../../files/core/services/files-queries.service.js'
import { links } from '../../links/schemas/links.schema.js'
import type { UpdateMembersResult } from '../../shares/interfaces/share-permissions.interface.js'
import { shares } from '../../shares/schemas/shares.schema.js'
import { syncClients } from '../../sync/schemas/sync-clients.schema.js'
import { syncPaths } from '../../sync/schemas/sync-paths.schema.js'
import { GROUP_TYPE } from '../../users/constants/group.js'
import { MEMBER_TYPE } from '../../users/constants/member.js'
import { USER_ROLE } from '../../users/constants/user.js'
import { Member } from '../../users/interfaces/member.interface.js'
import { UserModel } from '../../users/models/user.model.js'
import { groups } from '../../users/schemas/groups.schema.js'
import { usersGroups } from '../../users/schemas/users-groups.schema.js'
import { userFullNameSQL, users } from '../../users/schemas/users.schema.js'
import { SPACE_ALIAS, SPACE_PERSONAL, SPACE_ROLE } from '../constants/spaces.js'
import type { SpaceMemberDto } from '../dto/create-or-update-space.dto.js'
import type { SpaceBrowserRootFile } from '../interfaces/space-browser-root-file.interface.js'
import type { SpaceMemberUpdate } from '../interfaces/space-diff.interface.js'
import type { GetOrCreateSpaceFileOptions, SpaceBrowseDetails } from '../interfaces/space-files.interface.js'
import { SpaceEnv } from '../models/space-env.model.js'
import { SpaceProps } from '../models/space-props.model.js'
import type { SpaceRootProps } from '../models/space-root-props.model.js'
import type { SpaceMembers } from '../schemas/space-members.interface.js'
import type { SpaceRoot } from '../schemas/space-root.interface.js'
import type { Space } from '../schemas/space.interface.js'
import { spacesMembers } from '../schemas/spaces-members.schema.js'
import { spacesRoots } from '../schemas/spaces-roots.schema.js'
import { spaceGroupConcatPermissions, spaces } from '../schemas/spaces.schema.js'

@Injectable()
export class SpacesQueries {
  private readonly logger = new Logger(SpacesQueries.name)
  private spacePermissionsQuery: MySql2PreparedQuery<any> | null = null
  private spaceAndRootPermissionsQuery: MySql2PreparedQuery<any> | null = null
  private spacesWithDetailsQuery: MySql2PreparedQuery<any> | null = null
  private spacesQuery: MySql2PreparedQuery<any> | null = null
  private spaceIdentitiesQuery: MySql2PreparedQuery<any> | null = null
  private spaceQuery: MySql2PreparedQuery<any> | null = null
  private spacesWithPermissionsQuery: MySql2PreparedQuery<any> | null = null
  private spaceFromIdWithPermissionsQuery: MySql2PreparedQuery<any> | null = null
  private spaceRootFilesQuery: MySql2PreparedQuery<any> | null = null
  private spaceRootFilesWithDetailsQuery: MySql2PreparedQuery<any> | null = null

  constructor(
    @Inject(DB_TOKEN_PROVIDER) private readonly db: DBSchema,
    public readonly cache: Cache,
    private readonly filesQueries: FilesQueries
  ) {}

  spaceExistsForAlias(alias: string, excludedSpaceId?: string) {
    return this.db.query.spaces.findFirst({
      columns: { id: true },
      where: excludedSpaceId === undefined ? eq(spaces.alias, alias) : and(eq(spaces.alias, alias), ne(spaces.id, excludedSpaceId))
    })
  }

  spaceRootExistsForAlias(spaceId: string, rootAlias: string, excludedRootId?: string) {
    return this.db.query.spacesRoots.findFirst({
      columns: { id: true },
      where:
        excludedRootId === undefined
          ? and(eq(spacesRoots.spaceId, spaceId), eq(spacesRoots.alias, rootAlias))
          : and(eq(spacesRoots.spaceId, spaceId), eq(spacesRoots.alias, rootAlias), ne(spacesRoots.id, excludedRootId))
    })
  }

  selectSpaces<K extends keyof Space>(fields: readonly K[], where: SQL[]): Promise<Pick<Space, K>[]> {
    const select = convertToSelect(spaces, fields)
    return this.db
      .select(select)
      .from(spaces)
      .where(and(...where)) as Promise<Pick<Space, K>[]>
  }

  spacesQuotaPaths(spaceId?: string): Promise<(Pick<Space, 'id' | 'alias' | 'storageUsage' | 'storageQuota'> & { externalPaths: string[] })[]> {
    return this.db
      .select({
        id: spaces.id,
        alias: spaces.alias,
        storageUsage: spaces.storageUsage,
        storageQuota: spaces.storageQuota,
        externalPaths: sql<string[]>`JSON_ARRAYAGG(${spacesRoots.externalPath})`.mapWith(dbParseJson).as('externalPaths')
      })
      .from(spaces)
      .leftJoin(spacesRoots, and(eq(spacesRoots.spaceId, spaces.id), isNotNull(spacesRoots.externalPath)))
      .where(spaceId ? eq(spaces.id, spaceId) : undefined)
      .groupBy(spaces.id)
  }

  async userIsAdminOrSpaceManager(user: UserModel, spaceId: string, shareId?: string): Promise<boolean> {
    const q = this.db
      .select({
        managerId: spacesMembers.userId,
        ...(shareId ? { shareId: shares.id } : {})
      })
      .from(spaces)
      .leftJoin(
        spacesMembers,
        and(eq(spacesMembers.spaceId, spaces.id), eq(spacesMembers.userId, user.id), eq(spacesMembers.role, SPACE_ROLE.IS_MANAGER))
      )
    if (shareId) {
      q.innerJoin(shares, and(eq(shares.id, shareId), eq(shares.spaceId, spaces.id)))
    }
    const [r] = await q.where(and(eq(spaces.id, spaceId), or(isNotNull(spacesMembers.userId), eq(sql`${+user.isAdmin}`, 1)))).limit(1)
    return !!r
  }

  async getSpaceAsAdminOrManager(user: UserModel, spaceId: string): Promise<SpaceProps | null> {
    /* User must be an admin or the manager of the space */
    if (!this.spaceQuery) {
      const otherMembers: any = alias(spacesMembers, 'otherMembers')
      const rootOwner: any = alias(users, 'rootOwner')
      // fileOwner: avoid providing file path information for roots not owned by the current user
      const fileOwner: any = alias(files, 'fileOwner')
      const linkUsers: any = alias(users, 'linkUsers')
      this.spaceQuery = this.db
        .select({
          id: spaces.id,
          name: spaces.name,
          alias: spaces.alias,
          description: spaces.description,
          enabled: spaces.enabled,
          storageUsage: spaces.storageUsage,
          storageQuota: spaces.storageQuota,
          storageIndexing: spaces.storageIndexing,
          versionsEnabled: spaces.versionsEnabled,
          createdAt: spaces.createdAt,
          modifiedAt: spaces.modifiedAt,
          disabledAt: spaces.disabledAt,
          roots: concatDistinctObjectsInArray(spacesRoots.id, {
            id: sql`CAST(${spacesRoots.id} AS CHAR)`,
            name: spacesRoots.name,
            alias: spacesRoots.alias,
            externalPath: spacesRoots.externalPath,
            permissions: spacesRoots.permissions,
            createdAt: dateTimeUTC(spacesRoots.createdAt),
            owner: { id: sql`CAST(${rootOwner.id} AS CHAR)`, login: rootOwner.login, fullName: userFullNameSQL(rootOwner), email: rootOwner.email },
            // fileOwner: (hide if not owner), files: allow fields
            file: { id: sql`CAST(${fileOwner.id} AS CHAR)`, path: filePathSQL(fileOwner), mime: files.mime }
          }),
          users: concatDistinctObjectsInArray(users.id, {
            id: sql`CAST(${users.id} AS CHAR)`,
            login: users.login,
            name: userFullNameSQL(users),
            type: sql`IF (${users.role} = ${USER_ROLE.GUEST}, ${MEMBER_TYPE.GUEST}, ${MEMBER_TYPE.USER})`,
            spaceRole: otherMembers.role,
            description: users.email,
            permissions: otherMembers.permissions,
            createdAt: dateTimeUTC(otherMembers.createdAt)
          }),
          groups: concatDistinctObjectsInArray(groups.id, {
            id: sql`CAST(${groups.id} AS CHAR)`,
            name: groups.name,
            type: sql`IF (${groups.type} = ${GROUP_TYPE.PERSONAL}, ${MEMBER_TYPE.PGROUP}, ${MEMBER_TYPE.GROUP})`,
            spaceRole: sql`${SPACE_ROLE.IS_MEMBER}`,
            description: groups.description,
            permissions: otherMembers.permissions,
            createdAt: dateTimeUTC(otherMembers.createdAt)
          }),
          links: concatDistinctObjectsInArray(linkUsers.id, {
            id: sql`CAST(${linkUsers.id} AS CHAR)`,
            linkId: sql`CAST(${links.id} AS CHAR)`,
            name: links.name,
            type: sql`${MEMBER_TYPE.USER}`,
            spaceRole: sql`${SPACE_ROLE.IS_MEMBER}`,
            description: links.email,
            permissions: otherMembers.permissions,
            createdAt: dateTimeUTC(otherMembers.createdAt)
          })
        } satisfies SelectedFields)
        .from(spaces)
        .leftJoin(
          spacesMembers,
          and(
            eq(spacesMembers.spaceId, spaces.id),
            eq(spacesMembers.userId, sql.placeholder('userId')),
            eq(spacesMembers.role, SPACE_ROLE.IS_MANAGER)
          )
        )
        .leftJoin(otherMembers, eq(otherMembers.spaceId, spaces.id))
        .leftJoin(users, and(isNull(otherMembers.linkId), eq(otherMembers.userId, users.id)))
        .leftJoin(linkUsers, and(isNotNull(otherMembers.linkId), eq(linkUsers.id, otherMembers.userId)))
        .leftJoin(links, and(eq(links.userId, linkUsers.id), eq(links.id, otherMembers.linkId)))
        .leftJoin(groups, eq(otherMembers.groupId, groups.id))
        .leftJoin(spacesRoots, eq(spacesRoots.spaceId, spaces.id))
        .leftJoin(files, eq(spacesRoots.fileId, files.id))
        .leftJoin(rootOwner, eq(rootOwner.id, files.ownerId))
        .leftJoin(fileOwner, and(eq(fileOwner.id, files.id), eq(fileOwner.ownerId, sql.placeholder('userId'))))
        .where(and(eq(spaces.id, sql.placeholder('spaceId')), or(isNotNull(spacesMembers.userId), eq(sql.placeholder('isAdmin'), 1))))
        .groupBy(spaces.id)
        .limit(1)
        .prepare()
    }
    const [space] = await this.spaceQuery.execute({ userId: BigInt(user.id), spaceId: BigInt(spaceId), isAdmin: +user.isAdmin })
    if (!space) {
      return null
    }
    // merge members
    space.members = [...popFromObject('users', space), ...popFromObject('groups', space), ...popFromObject('links', space)]
    return new SpaceProps(space, user.id)
  }

  async createSpace(space: SpaceProps, tx: DBTransaction): Promise<string> {
    return dbGetInsertedUnsignedId(await tx.insert(spaces).values(space))
  }

  async deleteSpace(spaceId: string, deleteNow = false, tx?: DBTransaction): Promise<boolean> {
    const db = tx ?? this.db
    const result = deleteNow
      ? await db.delete(spaces).where(eq(spaces.id, spaceId))
      : await db.update(spaces).set({ enabled: false, disabledAt: new Date() }).where(eq(spaces.id, spaceId))
    return dbCheckAffectedRows(result, 1)
  }

  async updateSpace(id: string, set: Partial<Record<keyof Space, any>>): Promise<boolean> {
    try {
      dbCheckAffectedRows(await this.db.update(spaces).set(set).where(eq(spaces.id, id)), 1)
      this.logger.verbose({ tag: this.updateSpace.name, msg: `space (${id}) was updated : ${JSON.stringify(set)}` })
      return true
    } catch (e) {
      this.logger.error({ tag: this.updateSpace.name, msg: `space (${id}) was not updated : ${JSON.stringify(set)} : ${toErrorMessage(e)}` })
      return false
    }
  }

  async spaceRootFiles(userId: string, spaceId: string, details: SpaceBrowseDetails): Promise<SpaceBrowserRootFile[]> {
    const withDetails = !!details
    let query = withDetails ? this.spaceRootFilesWithDetailsQuery : this.spaceRootFilesQuery
    if (!query) {
      const select: any = {
        id: files.id,
        path: filePathSQL(files),
        isDir: files.isDir,
        inTrash: files.inTrash,
        size: files.size,
        ctime: files.ctime,
        mtime: files.mtime,
        mime: files.mime,
        root: {
          id: spacesRoots.id,
          alias: spacesRoots.alias,
          name: spacesRoots.name,
          externalPath: spacesRoots.externalPath,
          permissions: spacesRoots.permissions,
          owner: { id: users.id, login: users.login, email: users.email, fullName: userFullNameSQL(users) }
        },
        shares: withDetails
          ? sql`(SELECT ${concatDistinctObjectsInArray(shares.id, {
              id: sql`CAST(${shares.id} AS CHAR)`,
              alias: shares.alias,
              name: shares.name,
              type: shares.type
            })}
                 FROM ${shares}
                 WHERE ${and(
                   eq(shares.ownerId, sql.placeholder('userId')),
                   isNull(shares.fileId),
                   isNull(shares.parentId),
                   eq(shares.spaceRootId, spacesRoots.id)
                 )})`.mapWith(dbParseJson)
          : sql`JSON_ARRAY()`.mapWith(dbParseJson),
        syncs: withDetails
          ? sql`IF (${sql.placeholder('withSyncs')},
                   (SELECT ${concatDistinctObjectsInArray(syncPaths.id, {
                     id: sql`CAST(${syncPaths.id} AS CHAR)`,
                     clientId: syncClients.id,
                     clientName: sql`JSON_VALUE(${syncClients.info}, '$.node')`
                   })}
                    FROM ${syncPaths}
                    INNER JOIN ${syncClients}
                      ON ${and(eq(syncPaths.clientId, syncClients.id), eq(syncClients.ownerId, sql.placeholder('userId')))}
                    WHERE ${and(
                      isNull(syncPaths.fileId),
                      eq(syncPaths.spaceId, sql.placeholder('spaceId')),
                      eq(syncPaths.spaceRootId, spacesRoots.id)
                    )}),
                   JSON_ARRAY())`.mapWith(dbParseJson)
          : sql`JSON_ARRAY()`.mapWith(dbParseJson),
        hasComments: withDetails ? fileHasCommentsSubquerySQL(files.id).mapWith(Boolean) : sql<boolean>`0`.mapWith(Boolean),
        isFavorite: withDetails
          ? sql<boolean>`IF (${sql.placeholder('withFavorites')},
                            EXISTS(SELECT 1
                                   FROM ${filesFavorites}
                                   WHERE ${and(eq(filesFavorites.userId, sql.placeholder('userId')), eq(filesFavorites.fileId, files.id))}),
                            0)`.mapWith(Boolean)
          : sql<boolean>`0`.mapWith(Boolean),
        dbFile: {
          ownerId: sql`${files.ownerId}`.mapWith(files.ownerId).as('dbOwnerId'),
          spaceId: sql`IF (${files.id} IS NULL, ${spacesRoots.spaceId}, ${files.spaceId})`.mapWith(spaces.id).as('dbSpaceId'),
          spaceExternalRootId: sql`IF (${files.id} IS NULL, ${spacesRoots.id}, ${files.spaceExternalRootId})`
            .mapWith(spacesRoots.id)
            .as('dbSpaceExternalRootId'),
          shareExternalId: sql`${files.shareExternalId}`.mapWith(files.shareExternalId).as('dbShareExternalId')
        }
      } satisfies Partial<Record<keyof FileProps | 'dbFile', any>>
      query = this.db
        .select(select)
        .from(spacesRoots)
        .leftJoin(files, eq(files.id, spacesRoots.fileId))
        .leftJoin(users, eq(users.id, files.ownerId))
        .where(eq(spacesRoots.spaceId, sql.placeholder('spaceId')))
        .prepare()
      if (withDetails) {
        this.spaceRootFilesWithDetailsQuery = query
      } else {
        this.spaceRootFilesQuery = query
      }
    }
    const roots = await query.execute({
      userId: BigInt(userId),
      spaceId: BigInt(spaceId),
      withFavorites: +(details?.favorites ?? false),
      withSyncs: +(details?.syncs ?? false)
    })
    return roots.map(({ dbFile, ...file }: any) => ({
      file,
      dbFile:
        dbFile?.ownerId != null || dbFile?.spaceId != null || dbFile?.shareExternalId != null
          ? { ...dbFile, path: file.path || '.', inTrash: Boolean(file.inTrash) }
          : null
    }))
  }

  async getSpaceRoots(spaceId: string, userId?: string, tx?: DBTransaction): Promise<SpaceRootProps[]> {
    const where: SQL<any>[] = [eq(spacesRoots.spaceId, spaceId)]
    if (userId) {
      where.push(eq(files.ownerId, userId))
    }
    return (await (tx ?? this.db)
      .select({
        id: spacesRoots.id,
        alias: spacesRoots.alias,
        name: spacesRoots.name,
        permissions: spacesRoots.permissions,
        createdAt: spacesRoots.createdAt,
        ...(!userId && { owner: { id: files.ownerId } }),
        file: {
          id: files.id,
          path: filePathSQL(files),
          mime: files.mime
        }
      })
      .from(spacesRoots)
      .leftJoin(files, eq(files.id, spacesRoots.fileId))
      .where(and(...where))) as SpaceRootProps[]
  }

  async getSpaceMemberIds(spaceId: string): Promise<{ groupIds: string[]; userIds: string[] }> {
    const members: { userIds: string[]; groupIds: string[] } = { userIds: [], groupIds: [] }
    for (const m of await this.db
      .select({
        userId: spacesMembers.userId,
        groupId: spacesMembers.groupId
      })
      .from(spacesMembers)
      .where(eq(spacesMembers.spaceId, spaceId))) {
      if (m.userId) {
        members.userIds.push(m.userId)
      } else {
        members.groupIds.push(m.groupId!)
      }
    }
    return members
  }

  spaceGroupGrants(groupIds: string[], tx: DBTransaction) {
    return tx
      .select({ space: { id: spaces.id, alias: spaces.alias, name: spaces.name }, groupId: groups.id, permissions: spacesMembers.permissions })
      .from(spacesMembers)
      .innerJoin(spaces, eq(spaces.id, spacesMembers.spaceId))
      .innerJoin(groups, eq(groups.id, spacesMembers.groupId))
      .where(inArray(spacesMembers.groupId, groupIds))
  }

  async spaceUserGrants(spaceId: string, userIds: string[], tx: DBTransaction): Promise<SpaceMemberDto[]> {
    const direct = tx
      .select({ id: users.id, permissions: spacesMembers.permissions, spaceRole: spacesMembers.role })
      .from(spacesMembers)
      .innerJoin(users, eq(users.id, spacesMembers.userId))
      .where(and(eq(spacesMembers.spaceId, spaceId), inArray(users.id, userIds)))
    const inherited = tx
      .select({ id: usersGroups.userId, permissions: spacesMembers.permissions, spaceRole: spacesMembers.role })
      .from(spacesMembers)
      .innerJoin(usersGroups, eq(usersGroups.groupId, spacesMembers.groupId))
      .where(and(eq(spacesMembers.spaceId, spaceId), inArray(usersGroups.userId, userIds)))
    // Both queries have already resolved each grant to a user.
    return (await union(direct, inherited)).map(({ id, permissions, spaceRole }) => ({
      id,
      type: MEMBER_TYPE.USER,
      permissions,
      spaceRole: spaceRole as SPACE_ROLE,
      linkSettings: null
    }))
  }

  async updateMembers(
    spaceId: string,
    add: SpaceMemberDto[],
    update: SpaceMemberUpdate[],
    remove: SpaceMemberDto[],
    tx?: DBTransaction
  ): Promise<UpdateMembersResult<SpaceMemberDto>> {
    const status: UpdateMembersResult<SpaceMemberDto>['status'] = {
      [ACTION.ADD]: { userIds: [], groupIds: [] },
      [ACTION.UPDATE]: { userIds: [], groupIds: [] },
      [ACTION.DELETE]: { userIds: [], groupIds: [] }
    }
    const applied: UpdateMembersResult<SpaceMemberDto>['applied'] = []
    // add
    for (const m of add) {
      try {
        dbCheckAffectedRows(
          await (tx ?? this.db).insert(spacesMembers).values({
            spaceId: spaceId,
            ...(m.type === MEMBER_TYPE.USER || m.type === MEMBER_TYPE.GUEST ? { userId: m.id } : { groupId: m.id }),
            role: m.spaceRole,
            permissions: m.permissions
          } as SpaceMembers),
          1
        )
        status[ACTION.ADD][`${m.type === MEMBER_TYPE.USER || m.type === MEMBER_TYPE.GUEST ? 'userIds' : 'groupIds'}`].push(m.id)
        applied.push({ action: ACTION.ADD, member: m })
        this.logger.debug({ tag: this.updateMembers.name, msg: `${m.type} (${m.id}) added to the space (${spaceId})` })
      } catch (e) {
        this.logger.error({
          tag: this.updateMembers.name,
          msg: `${m.type} (${m.id}) was not added to the space ${spaceId} ->  : ${toErrorMessage(e)}`
        })
        if (tx && getMysqlError(e)?.code !== 'ER_DUP_ENTRY') throw e
      }
    }
    // update
    for (const props of update) {
      const m: SpaceMemberDto = popFromObject('object', props)
      const spaceRole = popFromObject('spaceRole', props)
      if (Number.isInteger(spaceRole)) {
        props.role = spaceRole
      }
      const where = [
        eq(spacesMembers.spaceId, spaceId),
        eq(m.type === MEMBER_TYPE.USER || m.type === MEMBER_TYPE.GUEST ? spacesMembers.userId : spacesMembers.groupId, m.id)
      ]
      try {
        const result = await (tx ?? this.db)
          .update(spacesMembers)
          .set(props)
          .where(and(...where))
          .limit(1)
        // A MySQL connection can report zero affected rows for an existing row whose values are unchanged.
        const matchesExistingRow =
          tx &&
          dbCheckAffectedRows(result, 0, false) &&
          (
            await tx
              .select({ id: spacesMembers.id })
              .from(spacesMembers)
              .where(and(...where, ...convertToWhere(spacesMembers, props)))
              .limit(1)
          ).length > 0
        if (!matchesExistingRow) dbCheckAffectedRows(result, 1)
        status[ACTION.UPDATE][`${m.type === MEMBER_TYPE.USER || m.type === MEMBER_TYPE.GUEST ? 'userIds' : 'groupIds'}`].push(m.id)
        applied.push({
          action: ACTION.UPDATE,
          member: m,
          changes: {
            ...(props.permissions === undefined ? {} : { permissions: props.permissions }),
            ...(props.role === undefined ? {} : { spaceRole: props.role as SPACE_ROLE })
          }
        })
        this.logger.debug({ tag: this.updateMembers.name, msg: `${m.type} (${m.id}) was updated on space (${spaceId}) : ${JSON.stringify(props)}` })
      } catch (e) {
        this.logger.error({
          tag: this.updateMembers.name,
          msg: `${m.type} (${m.id}) was not updated on space (${spaceId}) : ${JSON.stringify(props)} : ${toErrorMessage(e)}`
        })
        if (tx) throw e
      }
    }
    // remove
    for (const m of remove) {
      const where = and(
        eq(spacesMembers.spaceId, spaceId),
        eq(m.type === MEMBER_TYPE.USER || m.type === MEMBER_TYPE.GUEST ? spacesMembers.userId : spacesMembers.groupId, m.id)
      )
      try {
        const result = await (tx ?? this.db).delete(spacesMembers).where(where)
        const alreadyAbsent =
          tx &&
          dbCheckAffectedRows(result, 0, false) &&
          (await tx.select({ id: spacesMembers.id }).from(spacesMembers).where(where).limit(1).for('update')).length === 0
        if (!alreadyAbsent) {
          dbCheckAffectedRows(result, 1)
          status[ACTION.DELETE][`${m.type === MEMBER_TYPE.USER || m.type === MEMBER_TYPE.GUEST ? 'userIds' : 'groupIds'}`].push(m.id)
          this.logger.debug({ tag: this.updateMembers.name, msg: `${m.type} (${m.id}) removed from space (${spaceId})` })
        }
        // Propagation must remove a confirmed missing member from its initial snapshot.
        applied.push({ action: ACTION.DELETE, member: m })
      } catch (e) {
        this.logger.error({
          tag: this.updateMembers.name,
          msg: `${m.type} (${m.id}) was not removed from space (${spaceId}) : ${toErrorMessage(e)}`
        })
        if (tx) throw e
      }
    }
    return { status, applied }
  }

  async addSpaceRoots(userId: string, spaceId: string, roots: SpaceRootProps[]): Promise<SpaceRootProps[]> {
    const addedRoots: SpaceRootProps[] = []
    for (const root of roots) {
      if (await this.addRoot(userId, spaceId, root)) addedRoots.push(root)
    }
    return addedRoots
  }

  @CacheDecorator()
  async spaceIdentities(userId: string): Promise<Pick<Space, 'id' | 'alias' | 'name'>[]> {
    return this.querySpaceIdentities(userId, false)
  }

  async enabledSpaceIdentities(userId: string): Promise<Pick<Space, 'id' | 'alias' | 'name'>[]> {
    return this.querySpaceIdentities(userId, true)
  }

  private querySpaceIdentities(userId: string, enabledOnly: boolean): Promise<Pick<Space, 'id' | 'alias' | 'name'>[]> {
    if (!this.spaceIdentitiesQuery) {
      const unionAlias = this.fromUserAndGroups({ id: spaces.id, alias: spaces.alias, name: spaces.name, enabled: spaces.enabled })
      this.spaceIdentitiesQuery = this.db
        .select({ id: unionAlias.id, alias: unionAlias.alias, name: unionAlias.name })
        .from(unionAlias)
        .where(or(eq(sql.placeholder('enabledOnly'), sql`0`), eq(unionAlias.enabled, true)))
        .groupBy(unionAlias.id, unionAlias.alias, unionAlias.name)
        .prepare()
    }
    // `userId` is used in `fromUserAndGroups` function
    return this.spaceIdentitiesQuery.execute({ userId: BigInt(userId), enabledOnly: +enabledOnly })
  }

  @CacheDecorator()
  async spaces(userId: string, withPermissions = false, fromId?: string): Promise<SpaceProps[]> {
    let pQuery: MySql2PreparedQuery<any> | null
    if (fromId) {
      pQuery = this.spaceFromIdWithPermissionsQuery
    } else if (withPermissions) {
      pQuery = this.spacesWithPermissionsQuery
    } else {
      pQuery = this.spacesQuery
    }
    if (!pQuery) {
      const selectUnion = {
        id: spaces.id,
        alias: spaces.alias,
        name: spaces.name,
        description: spaces.description,
        enabled: spaces.enabled,
        createdAt: spaces.createdAt,
        modifiedAt: spaces.modifiedAt,
        ...(withPermissions && { permissions: spacesMembers.permissions, role: spacesMembers.role })
      } satisfies Partial<Record<keyof SpaceProps, any>>
      const unionAlias = this.fromUserAndGroups(selectUnion)
      const select = {
        id: unionAlias.id,
        alias: unionAlias.alias,
        name: unionAlias.name,
        description: unionAlias.description,
        enabled: unionAlias.enabled,
        createdAt: unionAlias.createdAt,
        modifiedAt: unionAlias.modifiedAt,
        ...(withPermissions && {
          permissions: spaceGroupConcatPermissions(unionAlias.permissions),
          role: max(unionAlias.role)
        })
      } satisfies Partial<Record<keyof SpaceProps, any>>
      if (fromId) {
        pQuery = this.db
          .select(select)
          .from(unionAlias)
          .where(eq(unionAlias.id, sql.placeholder('fromId')))
          .limit(1)
          .prepare()
        this.spaceFromIdWithPermissionsQuery = pQuery
      } else {
        pQuery = this.db.select(select).from(unionAlias).groupBy(unionAlias.id).prepare()
        if (withPermissions) {
          this.spacesWithPermissionsQuery = pQuery
        } else {
          this.spacesQuery = pQuery
        }
      }
    }
    // SpaceProps instance is required, if the user is a space manager, he must have all permissions
    // `userId` is used in `fromUserAndGroups` function
    return (await pQuery.execute({ userId: BigInt(userId), fromId: fromId ? BigInt(fromId) : undefined })).map(
      (s: Partial<SpaceProps>) => new SpaceProps(s)
    )
  }

  async spacesWithDetails(userId: string): Promise<SpaceProps[]> {
    if (!this.spacesWithDetailsQuery) {
      const selectUnion = {
        id: spaces.id,
        alias: spaces.alias,
        name: spaces.name,
        description: spaces.description,
        enabled: spaces.enabled,
        permissions: spacesMembers.permissions,
        role: spacesMembers.role,
        createdAt: spaces.createdAt,
        modifiedAt: spaces.modifiedAt,
        disabledAt: spaces.disabledAt
      } satisfies Partial<Record<keyof SpaceProps, any>>
      const unionAlias = this.fromUserAndGroups(selectUnion)
      const managers: any = alias(users, 'managers')
      const select = {
        id: unionAlias.id,
        alias: unionAlias.alias,
        name: unionAlias.name,
        description: unionAlias.description,
        enabled: unionAlias.enabled,
        permissions: spaceGroupConcatPermissions(unionAlias.permissions),
        role: max(unionAlias.role),
        modifiedAt: unionAlias.modifiedAt,
        createdAt: unionAlias.createdAt,
        disabledAt: unionAlias.disabledAt,
        members: concatDistinctObjectsInArray(managers.id, {
          id: sql`CAST(${managers.id} AS CHAR)`,
          login: managers.login,
          name: userFullNameSQL(managers),
          description: managers.email,
          type: sql`${MEMBER_TYPE.USER}`,
          spaceRole: spacesMembers.role,
          permissions: sql<string>`''`,
          createdAt: dateTimeUTC(spacesMembers.createdAt)
        } satisfies { [K in keyof Member]: any }),
        counts: {
          users: sql<number>`COUNT(DISTINCT(CASE WHEN ${spacesMembers.userId} IS NOT NULL AND ${spacesMembers.linkId} IS NULL THEN ${spacesMembers.userId} END))`,
          groups: countDistinct(spacesMembers.groupId),
          links: sql<number>`COUNT(DISTINCT(CASE WHEN ${spacesMembers.linkId} IS NOT NULL THEN ${spacesMembers.linkId} END))`,
          roots: countDistinct(files.id),
          shares: sql<number>`COUNT(DISTINCT(CASE WHEN ${shares.id} IS NOT NULL THEN ${shares.id} END))`
        }
      } satisfies Partial<Record<keyof SpaceProps, any>>
      this.spacesWithDetailsQuery = this.db
        .select(select)
        .from(unionAlias)
        .leftJoin(spacesMembers, eq(spacesMembers.spaceId, unionAlias.id))
        .leftJoin(managers, and(eq(spacesMembers.userId, managers.id), eq(spacesMembers.role, SPACE_ROLE.IS_MANAGER)))
        .leftJoin(spacesRoots, eq(spacesRoots.spaceId, unionAlias.id))
        .leftJoin(files, and(eq(files.id, spacesRoots.fileId), eq(files.ownerId, sql.placeholder('userId'))))
        .leftJoin(shares, and(eq(unionAlias.role, SPACE_ROLE.IS_MANAGER), eq(shares.spaceId, unionAlias.id)))
        .groupBy(unionAlias.id)
        .prepare()
    }
    const r: MySqlQueryResult = await this.spacesWithDetailsQuery.execute({ userId: BigInt(userId) })
    return r.map((s: Partial<SpaceProps>) => new SpaceProps(s))
  }

  async spacesAsAdmin(): Promise<SpaceProps[]> {
    const managers: any = alias(users, 'managers')
    const select = {
      id: spaces.id,
      alias: spaces.alias,
      name: spaces.name,
      description: spaces.description,
      enabled: spaces.enabled,
      storageQuota: spaces.storageQuota,
      storageUsage: spaces.storageUsage,
      modifiedAt: spaces.modifiedAt,
      createdAt: spaces.createdAt,
      disabledAt: spaces.disabledAt,
      members: concatDistinctObjectsInArray(managers.id, {
        id: sql`CAST(${managers.id} AS CHAR)`,
        login: managers.login,
        name: userFullNameSQL(managers),
        description: managers.email,
        type: sql`${MEMBER_TYPE.USER}`,
        spaceRole: spacesMembers.role,
        permissions: sql<string>`''`,
        createdAt: dateTimeUTC(spacesMembers.createdAt)
      } satisfies { [K in keyof Member]: any }),
      counts: {
        users: sql<number>`COUNT(DISTINCT(CASE WHEN ${spacesMembers.userId} IS NOT NULL AND ${spacesMembers.linkId} IS NULL THEN ${spacesMembers.userId} END))`,
        groups: countDistinct(spacesMembers.groupId),
        links: sql<number>`COUNT(DISTINCT(CASE WHEN ${spacesMembers.linkId} IS NOT NULL THEN ${spacesMembers.linkId} END))`,
        shares: sql<number>`COUNT(DISTINCT(CASE WHEN ${shares.id} IS NOT NULL THEN ${shares.id} END))`
      }
    } satisfies Partial<Record<keyof SpaceProps, any>>
    const r = await this.db
      .select(select)
      .from(spaces)
      .leftJoin(spacesMembers, eq(spacesMembers.spaceId, spaces.id))
      .leftJoin(managers, and(eq(spacesMembers.userId, managers.id), eq(spacesMembers.role, SPACE_ROLE.IS_MANAGER)))
      .leftJoin(shares, eq(shares.spaceId, spaces.id))
      .groupBy(spaces.id)
    return r.map((s) => new SpaceProps(s as Partial<SpaceProps>))
  }

  @CacheDecorator(300)
  async permissions(userId: string, spaceAlias: string, rootAlias: string | null): Promise<Partial<SpaceEnv> | null> {
    if (spaceAlias === SPACE_ALIAS.PERSONAL) {
      // Cache the user's versioning setting with their personal space permissions.
      const [user] = await this.db.select({ versionsEnabled: users.versionsEnabled }).from(users).where(eq(users.id, userId)).limit(1)
      return { ...SPACE_PERSONAL, versionsEnabled: user?.versionsEnabled ?? SPACE_PERSONAL.versionsEnabled }
    }
    return rootAlias ? this.spaceAndRootPermissions(userId, spaceAlias, rootAlias) : this.spacePermissions(userId, spaceAlias)
  }

  async addRoot(userId: string, spaceId: string, root: SpaceRootProps): Promise<boolean> {
    const r: Partial<SpaceRoot> = { name: root.name, alias: root.alias, permissions: root.permissions, spaceId: spaceId }
    if (root.externalPath) {
      r.externalPath = root.externalPath
    } else {
      r.fileId = await this.getOrCreateUserFile(userId, root.file)
    }
    try {
      dbCheckAffectedRows(await this.db.insert(spacesRoots).values(r as SpaceRoot), 1)
      this.logger.debug({ tag: this.addRoot.name, msg: `*${root.alias}* (${root.id}) added` })
      return true
    } catch (e) {
      this.logger.error({
        tag: this.addRoot.name,
        msg: `*${root.alias}* (${root.id}) was not added : ${toErrorMessage(e)}`
      })
      return false
    }
  }

  async lockRootOwner(spaceId: string, rootId: string, tx: DBTransaction) {
    // Lock the root and any backing file so a move cannot change ownership during a permission update.
    const [root] = await tx
      .select({ ownerId: files.ownerId })
      .from(spacesRoots)
      .leftJoin(files, eq(files.id, spacesRoots.fileId))
      .where(and(eq(spacesRoots.spaceId, spaceId), eq(spacesRoots.id, rootId)))
      .limit(1)
      .for('update')
    return root
  }

  async updateRoot(set: Partial<Record<keyof SpaceRoot, any>>, filters: Partial<Record<keyof SpaceRoot, any>>, tx?: DBTransaction): Promise<boolean> {
    const where: SQL[] = convertToWhere(spacesRoots, filters)
    try {
      dbCheckAffectedRows(
        await (tx ?? this.db)
          .update(spacesRoots)
          .set(set)
          .where(and(...where))
          .limit(1),
        1
      )
      this.logger.debug({ tag: this.updateRoot.name, msg: `${JSON.stringify(filters)} was updated : ${JSON.stringify(set)}` })
      return true
    } catch (e) {
      this.logger.error({
        tag: this.updateRoot.name,
        msg: `${JSON.stringify(filters)} was not updated : ${JSON.stringify(set)} : ${toErrorMessage(e)}`
      })
      if (tx) throw e
      return false
    }
  }

  getUserFile(userId: string, fileId: string): Promise<Pick<File, 'id' | 'path'> | null> {
    return this.filesQueries.getUserFile(userId, fileId)
  }

  getOrCreateUserFile(userId: string, file: FileProps): Promise<string> {
    return this.filesQueries.getOrCreateUserFile(userId, file)
  }

  getOrCreateSpaceFile(fileId: string, file: FileProps, dbFile: FileDBProps, options: GetOrCreateSpaceFileOptions = {}): Promise<string> {
    return this.filesQueries.getOrCreateSpaceFile(fileId, file, dbFile, options)
  }

  async clearPersonalSpacePermissions(userId: string): Promise<void> {
    try {
      await this.cache.mdel([this.cache.genSlugKey(this.constructor.name, this.permissions.name, userId, SPACE_ALIAS.PERSONAL, null)])
    } catch (e) {
      this.logger.warn({
        tag: this.clearPersonalSpacePermissions.name,
        msg: `Unable to invalidate personal space permissions for user (${userId}) : ${toErrorMessage(e)}`
      })
    }
  }

  clearCachePermissionEntries(spaceAlias: string): Promise<void> {
    return this.clearCachePattern(this.cache.genSlugKey(this.constructor.name, this.permissions.name, '*', spaceAlias, '*'))
  }

  async clearSpaceMemberCaches(spaceAlias: string, userIds: readonly string[], allSpacePermissions = false): Promise<void> {
    const members = new Set(userIds.map((id) => this.cache.genSlugKey(id)))
    if (!members.size && !allSpacePermissions) return

    const memberPattern = members.size === 1 ? userIds[0] : '*'
    // Both permission and list keys store the user ID after the service and method names.
    const matchesMember = (key: string) => members.has(key.split(':', 3)[2])
    const listKeys = [...new Set(userIds)].flatMap((id) => [
      this.cache.genSlugKey(this.constructor.name, this.spaceIdentities.name, id),
      this.cache.genSlugKey(this.constructor.name, this.spaces.name, id)
    ])
    // Scan each key family once. For targeted removal, a wildcard alias spans spaces for the selected users.
    await Promise.all([
      this.clearCachePattern(
        this.cache.genSlugKey(this.constructor.name, this.permissions.name, allSpacePermissions ? '*' : memberPattern, spaceAlias, '*'),
        allSpacePermissions ? undefined : matchesMember
      ),
      members.size && this.clearCachePattern(this.cache.genSlugKey(this.constructor.name, this.spaces.name, memberPattern, '*'), matchesMember),
      this.clearCacheKeys(listKeys)
    ])
  }

  async clearCachePermissions(spaceAlias: string, rootAliases?: string[]): Promise<void> {
    if (rootAliases?.length) {
      for (const rootAlias of rootAliases) {
        await this.clearCachePattern(this.cache.genSlugKey(this.constructor.name, this.permissions.name, '*', spaceAlias, rootAlias))
      }
      return
    }

    await this.clearCachePattern(this.cache.genSlugKey(this.constructor.name, this.spaceIdentities.name, '*'))
    await this.clearCachePattern(this.cache.genSlugKey(this.constructor.name, this.spaces.name, '*'))
    await this.clearCachePermissionEntries(spaceAlias)
  }

  private async clearCachePattern(pattern: string, matches?: (key: string) => boolean): Promise<void> {
    try {
      const keys = await this.cache.keys(pattern)
      await this.clearCacheKeys(matches ? keys.filter(matches) : keys)
    } catch (e) {
      this.logger.error({ tag: this.clearCachePattern.name, msg: toErrorMessage(e) })
    }
  }

  private async clearCacheKeys(keys: string[]): Promise<void> {
    const batchSize = 1000
    for (let offset = 0; offset < keys.length; offset += batchSize) {
      try {
        await this.cache.mdel(keys.slice(offset, offset + batchSize))
      } catch (e) {
        this.logger.error({ tag: this.clearCacheKeys.name, msg: toErrorMessage(e) })
      }
    }
  }

  async removeRoot(spaceId: string, id: string, tx?: DBTransaction): Promise<boolean> {
    try {
      dbCheckAffectedRows(await (tx ?? this.db).delete(spacesRoots).where(and(eq(spacesRoots.id, id), eq(spacesRoots.spaceId, spaceId))), 1)
      this.logger.debug({ tag: this.removeRoot.name, msg: `root (${id}) removed` })
      return true
    } catch (e) {
      this.logger.error({ tag: this.removeRoot.name, msg: `root (${id}) was not deleted : ${toErrorMessage(e)}` })
      return false
    }
  }

  private async spacePermissions(userId: string, spaceAlias: string): Promise<Partial<SpaceEnv> | null> {
    if (!this.spacePermissionsQuery) {
      const selectUnion = {
        id: spaces.id,
        alias: spaces.alias,
        name: spaces.name,
        enabled: spaces.enabled,
        versionsEnabled: spaces.versionsEnabled,
        permissions: spacesMembers.permissions,
        role: spacesMembers.role
      } satisfies Partial<Record<keyof SpaceEnv, any>>
      const filters: SQL[] = [eq(spaces.alias, sql.placeholder('spaceAlias'))]
      const unionAlias = this.fromUserAndGroups(selectUnion, filters)
      const select = {
        id: unionAlias.id,
        alias: unionAlias.alias,
        name: unionAlias.name,
        enabled: unionAlias.enabled,
        versionsEnabled: unionAlias.versionsEnabled,
        permissions: spaceGroupConcatPermissions(unionAlias.permissions),
        role: max(unionAlias.role)
      } satisfies Partial<Record<keyof SpaceEnv, any>>
      this.spacePermissionsQuery = this.db.select(select).from(unionAlias).groupBy(unionAlias.id).limit(1).prepare()
    }
    // `userId` is used in `fromUserAndGroups` function
    const r: MySqlQueryResult = await this.spacePermissionsQuery.execute({ userId: BigInt(userId), spaceAlias })
    return r.length ? r.at(0) : null
  }

  private async spaceAndRootPermissions(userId: string, spaceAlias: string, rootAlias: string): Promise<Partial<SpaceEnv> | null> {
    if (!this.spaceAndRootPermissionsQuery) {
      const selectUnion = {
        id: spaces.id,
        alias: spaces.alias,
        name: spaces.name,
        enabled: spaces.enabled,
        versionsEnabled: spaces.versionsEnabled,
        permissions: spacesMembers.permissions,
        role: spacesMembers.role,
        rootId: sql`${spacesRoots.id}`.mapWith(spacesRoots.id).as('rootId'),
        rootAlias: sql`${spacesRoots.alias}`.as('rootAlias'),
        rootName: sql`${spacesRoots.name}`.as('rootName'),
        rootPermissions: sql`${spacesRoots.permissions}`.as('rootPermissions'),
        rootOwnerId: files.ownerId,
        rootOwnerLogin: users.login,
        rootFileId: sql`${files.id}`.mapWith(files.id).as('rootFileId'),
        rootFilePath: filePathSQL(files).as('rootFilePath'),
        rootFileInTrash: files.inTrash,
        rootExternalPath: spacesRoots.externalPath
      } satisfies SelectedFields
      const filters: SQL[] = [eq(spaces.alias, sql.placeholder('spaceAlias'))]
      const fromUser = this.fromUserQuery(selectUnion, filters).$dynamic()
      const fromGroups = this.fromGroupsQuery(selectUnion, filters).$dynamic()
      for (const q of [fromUser, fromGroups]) {
        q.leftJoin(spacesRoots, and(eq(spacesRoots.spaceId, spacesMembers.spaceId), eq(spacesRoots.alias, sql.placeholder('rootAlias'))))
          .leftJoin(files, eq(files.id, spacesRoots.fileId))
          .leftJoin(users, eq(users.id, files.ownerId))
      }
      const unionAlias = union(fromUser, fromGroups).as('union_alias')
      const select: any = {
        id: unionAlias.id,
        alias: unionAlias.alias,
        name: unionAlias.name,
        enabled: unionAlias.enabled,
        versionsEnabled: unionAlias.versionsEnabled,
        permissions: spaceGroupConcatPermissions(unionAlias.permissions),
        role: sql<SPACE_ROLE>`MAX(${unionAlias.role})`,
        root: {
          id: unionAlias.rootId,
          alias: unionAlias.rootAlias,
          name: unionAlias.rootName,
          permissions: unionAlias.rootPermissions,
          owner: { id: unionAlias.rootOwnerId, login: unionAlias.rootOwnerLogin },
          file: { id: unionAlias.rootFileId, path: unionAlias.rootFilePath, inTrash: unionAlias.rootFileInTrash },
          externalPath: unionAlias.rootExternalPath
        }
      } satisfies Partial<Record<keyof SpaceEnv, any>>
      this.spaceAndRootPermissionsQuery = this.db.select(select).from(unionAlias).groupBy(unionAlias.id).limit(1).prepare()
    }
    // `userId` is used in `fromUserQuery` and `fromGroupsQuery` function
    const r: MySqlQueryResult = await this.spaceAndRootPermissionsQuery.execute({ userId: BigInt(userId), spaceAlias, rootAlias })
    return r.length ? r.at(0) : null
  }

  private fromUserAndGroups(select: Record<string, any>, filters: SQL[] = []) {
    return union(this.fromUserQuery(select, filters), this.fromGroupsQuery(select, filters)).as('union_alias')
  }

  private fromUserQuery(select: Record<string, any>, filters: SQL[] = []) {
    const where = [eq(spacesMembers.userId, sql.placeholder('userId')), ...filters]
    return this.db
      .select(select)
      .from(spacesMembers)
      .innerJoin(spaces, eq(spacesMembers.spaceId, spaces.id))
      .where(and(...where))
  }

  private fromGroupsQuery(select: Record<string, any>, filters: SQL[] = []) {
    const where = [eq(spacesMembers.groupId, usersGroups.groupId), ...filters]
    return this.db
      .select(select)
      .from(spacesMembers)
      .innerJoin(usersGroups, eq(usersGroups.userId, sql.placeholder('userId')))
      .innerJoin(spaces, eq(spacesMembers.spaceId, spaces.id))
      .where(and(...where))
  }
}
