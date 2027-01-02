import { toErrorMessage } from '../../../common/errors.js'
import { Inject, Injectable, Logger } from '@nestjs/common'
import { and, count, eq, inArray, isNotNull, isNull, ne, or, SQL, sql } from 'drizzle-orm'
import { alias, MySqlSelectDynamic, type SelectedFields, union, unionAll } from 'drizzle-orm/mysql-core'
import { MySql2PreparedQuery, MySqlQueryResult } from 'drizzle-orm/mysql2'
import { ACTION } from '../../../common/constants.js'
import { type ConvertedDiffUpdate, uniquePermissions } from '../../../common/functions.js'
import { intersectPermissions, popFromObject } from '../../../common/shared.js'
import { CacheDecorator } from '../../../infrastructure/cache/cache.decorator.js'
import { Cache } from '../../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import { getMysqlError } from '../../../infrastructure/database/errors.js'
import type { DBSchema, DBTransaction } from '../../../infrastructure/database/interfaces/database.interface.js'
import {
  concatDistinctObjectsInArray,
  convertToWhere,
  dateTimeUTC,
  dbCheckAffectedRows,
  dbGetInsertedUnsignedId,
  dbParseJson
} from '../../../infrastructure/database/utils.js'
import { fileHasCommentsSubquerySQL } from '../../comments/schemas/comments.schema.js'
import type { FileDBProps } from '../../files/core/interfaces/file-db-props.interface.js'
import type { FileProps } from '../../files/core/interfaces/file-props.interface.js'
import type { FileSpace } from '../../files/core/interfaces/file-space.interface.js'
import { filesFavorites } from '../../files/favorites/schemas/files-favorites.schema.js'
import { childPathMatch, filePathSQL, files, replacePathPrefix } from '../../files/core/schemas/files.schema.js'
import { fileLocationFilters } from '../../files/core/schemas/file-location.sql.js'
import { links } from '../../links/schemas/links.schema.js'
import type { SpaceBrowseDetails } from '../../spaces/interfaces/space-files.interface.js'
import type { SpaceBrowserRootFile } from '../../spaces/interfaces/space-browser-root-file.interface.js'
import { SpaceEnv } from '../../spaces/models/space-env.model.js'
import { spacesRoots } from '../../spaces/schemas/spaces-roots.schema.js'
import { spaceGroupConcatPermissions, spaces } from '../../spaces/schemas/spaces.schema.js'
import { syncClients } from '../../sync/schemas/sync-clients.schema.js'
import { syncPaths } from '../../sync/schemas/sync-paths.schema.js'
import { GROUP_TYPE } from '../../users/constants/group.js'
import { MEMBER_TYPE } from '../../users/constants/member.js'
import { USER_ROLE } from '../../users/constants/user.js'
import type { Owner } from '../../users/interfaces/owner.interface.js'
import type { UserModel } from '../../users/models/user.model.js'
import { groups } from '../../users/schemas/groups.schema.js'
import { usersGroups } from '../../users/schemas/users-groups.schema.js'
import { userFullNameSQL, users } from '../../users/schemas/users.schema.js'
import { SHARE_ALL_OPERATIONS, SHARE_TYPE } from '../constants/shares.js'
import type { ShareMemberDto } from '../dto/create-or-update-share.dto.js'
import type { AdminExternalShare } from '../interfaces/admin-external-share.interface.js'
import type { ShareChildMember, ShareChildQuery, ShareDeletionRow } from '../interfaces/share-child.interface.js'
import type { ShareEnv } from '../interfaces/share-env.interface.js'
import type { ShareFile } from '../interfaces/share-file.interface.js'
import type { ShareLink } from '../interfaces/share-link.interface.js'
import type { ShareProps } from '../interfaces/share-props.interface.js'
import type { ShareWithFileRootPermissions, UpdateMembersResult } from '../interfaces/share-permissions.interface.js'
import { ShareChild } from '../models/share-child.model.js'
import type { ShareMembers } from '../schemas/share-members.interface.js'
import type { Share } from '../schemas/share.interface.js'
import type { ShareOwnerIdentity, ShareSelection } from '../interfaces/share-identity.interface.js'
import { sharesMembers } from '../schemas/shares-members.schema.js'
import { shares } from '../schemas/shares.schema.js'
import { externalShareScopeSQL } from '../utils/external-share-scope.sql.js'

const fileExternalRoot = alias(spacesRoots, 'fileExternalRoot')
const shareMembers = alias(sharesMembers, 'shareMembers')
const shareMemberCounts = {
  users: count(sql`CASE WHEN ${shareMembers.userId} IS NOT NULL AND ${shareMembers.linkId} IS NULL THEN 1 END`),
  groups: count(shareMembers.groupId),
  links: count(shareMembers.linkId)
}

@Injectable()
export class SharesQueries {
  private readonly logger = new Logger(SharesQueries.name)
  private sharesListQuery: MySql2PreparedQuery<any> | null = null
  private shareIdentitiesQuery: MySql2PreparedQuery<any> | null = null
  private shareLinksListQuery: MySql2PreparedQuery<any> | null = null
  private shareWithMembersQuery: MySql2PreparedQuery<any> | null = null
  private sharePermissionsQuery: MySql2PreparedQuery<any> | null = null
  private shareRootFilesQuery: MySql2PreparedQuery<any> | null = null
  private shareRootFilesWithDetailsQuery: MySql2PreparedQuery<any> | null = null

  constructor(
    @Inject(DB_TOKEN_PROVIDER) private readonly db: DBSchema,
    public readonly cache: Cache
  ) {}

  static shareIdentityCacheKeys(cache: Cache, userIds: readonly string[]): string[] {
    return [...new Set(userIds)].flatMap((id) =>
      [0, 1].map((isAdmin) => cache.genSlugKey(SharesQueries.name, SharesQueries.prototype.shareIdentities.name, id, isAdmin))
    )
  }

  shareExistsForOwner(userId: string, shareId: string) {
    return this.db.query.shares.findFirst({ columns: { id: true }, where: and(eq(shares.id, shareId), eq(shares.ownerId, userId)) })
  }

  async childExistsForShareOwner(userId: string, shareId: string, childId: string, isAdmin: boolean = false): Promise<boolean> {
    const childShare: any = alias(shares, 'childShare')
    const withChildren = sql`
      WITH RECURSIVE child (id, parentId) AS
                       (SELECT ${shares.id},
                               ${shares.parentId}
                        FROM ${shares}
                        WHERE ${shares.id} = ${BigInt(shareId)}
                          AND (${shares.ownerId} = ${BigInt(userId)} OR (${shares.ownerId} IS NULL AND ${+isAdmin} = 1))
                        UNION
                        SELECT ${childShare.id},
                               ${childShare.parentId}
                        FROM ${shares} AS childShare
                               INNER JOIN child AS cs ON ${childShare.parentId} = cs.id)
      SELECT 1
      FROM child
      WHERE child.id = ${BigInt(childId)}
      LIMIT 1
    `
    const [matches] = await this.db.execute(withChildren)
    return Array.isArray(matches) && matches.length > 0
  }

  async findHighestParentShare(childShareId: string): Promise<string | null> {
    const parentShare: any = alias(shares, 'parentShare')
    const withParents: any = sql`
      WITH RECURSIVE parent (id, parentId) AS
                       (SELECT ${shares.id},
                               ${shares.parentId}
                        FROM ${shares}
                        WHERE ${shares.id} = ${BigInt(childShareId)}
                        UNION
                        SELECT ${parentShare.id},
                               ${parentShare.parentId}
                        FROM ${shares} AS parentShare
                               INNER JOIN parent AS cs ON ${parentShare.id} = cs.parentId)
      SELECT CAST(parent.id AS CHAR) AS id
      FROM parent
      WHERE parent.parentId is NULL
      LIMIT 1
    `
    const [r]: { id: string }[][] = (await this.db.execute(withParents)) as MySqlQueryResult
    return r.length ? r[0].id : null
  }

  selectShares(props: Partial<Record<keyof Share, any>>): Promise<ShareSelection[]> {
    const where: SQL[] = convertToWhere(shares, props)
    return this.db
      .select({ id: shares.id, ownerId: shares.ownerId, alias: shares.alias, name: shares.name })
      .from(shares)
      .where(and(...where))
  }

  selectShareGroupGrants(groupIds: string[], tx: DBTransaction) {
    return tx
      .select({ shareId: shares.id, ownerId: shares.ownerId, groupId: sharesMembers.groupId, permissions: sharesMembers.permissions })
      .from(sharesMembers)
      .innerJoin(shares, eq(shares.id, sharesMembers.shareId))
      .where(inArray(sharesMembers.groupId, groupIds))
  }

  selectShareUserGrants(shareId: string, userIds: string[], tx: DBTransaction) {
    const direct = tx
      .select({ id: sql<string>`CAST(${sharesMembers.userId} AS CHAR)`, permissions: sharesMembers.permissions })
      .from(sharesMembers)
      .where(and(eq(sharesMembers.shareId, shareId), inArray(sharesMembers.userId, userIds)))
    const fromGroups = tx
      .select({ id: sql<string>`CAST(${usersGroups.userId} AS CHAR)`, permissions: sharesMembers.permissions })
      .from(sharesMembers)
      .innerJoin(usersGroups, eq(usersGroups.groupId, sharesMembers.groupId))
      .where(and(eq(sharesMembers.shareId, shareId), inArray(usersGroups.userId, userIds)))
    return union(direct, fromGroups)
  }

  selectChildShareOwners(parentIds: string[], ownerIds: string[], tx: DBTransaction) {
    return tx
      .selectDistinct({ parentId: shares.parentId, ownerId: shares.ownerId })
      .from(shares)
      .where(and(inArray(shares.parentId, parentIds), inArray(shares.ownerId, ownerIds)))
  }

  selectExternalRootSharesWithChildrenOwnedBy(userId: string, tx: DBTransaction) {
    const externalParent = alias(shares, 'externalParent')
    return tx
      .selectDistinct({ id: externalParent.id })
      .from(shares)
      .innerJoin(externalParent, eq(externalParent.id, shares.parentId))
      .where(and(eq(shares.ownerId, userId), isNull(externalParent.ownerId), isNull(externalParent.parentId), isNotNull(externalParent.externalPath)))
  }

  selectParentSharesFromSpaceId(spaceId: string, ownerIds?: string[], tx?: DBTransaction): Promise<ShareOwnerIdentity[]> {
    const where: SQL[] = [eq(shares.spaceId, spaceId), isNull(shares.parentId)]
    if (ownerIds && ownerIds.length) {
      where.push(inArray(shares.ownerId, ownerIds))
    }
    return (tx ?? this.db)
      .select({ id: shares.id, ownerId: shares.ownerId })
      .from(shares)
      .where(and(...where))
  }

  sharesCascadingFromSpaceRoot(spaceId: string, rootId: string, tx?: DBTransaction): Promise<ShareDeletionRow[]> {
    return this.sharesCascadingFrom(this.spaceRootShareIds(spaceId, rootId, true), tx)
  }

  sharesCascadingFromSpace(spaceId: string, tx: DBTransaction): Promise<ShareDeletionRow[]> {
    return this.sharesCascadingFrom(
      sql`
        SELECT ${shares.id} FROM ${shares} WHERE ${eq(shares.spaceId, spaceId)}
        UNION
        ${this.spaceRootShareIds(spaceId, undefined, true)}
        UNION
        ${this.shareIdsFromFiles(sql`FROM ${files}`, eq(files.spaceId, spaceId), true)}
      `,
      tx
    )
  }

  private spaceRootShareIds(spaceId: string, rootId: string | undefined, forDeletion: boolean): SQL {
    const root = and(
      eq(spacesRoots.spaceId, spaceId),
      rootId === undefined ? undefined : eq(spacesRoots.id, rootId),
      // Standalone external shares keep serving their own directory after the referenced file moves.
      forDeletion ? undefined : isNull(shares.externalPath)
    )!
    // The space-wide cascade already follows files whose spaceId is the deleted space.
    const rootFiles = rootId === undefined ? and(root, or(isNull(files.spaceId), ne(files.spaceId, spaceId)))! : root
    return sql`
      SELECT ${shares.id}
      FROM ${spacesRoots} INNER JOIN ${shares} ON ${shares.spaceRootId} = ${spacesRoots.id}
      WHERE ${root}
      UNION
      ${this.shareIdsFromFiles(
        sql`FROM ${spacesRoots} INNER JOIN ${files} ON ${files.spaceExternalRootId} = ${spacesRoots.id}`,
        rootFiles,
        forDeletion
      )}
    `
  }

  private shareIdsFromFiles(fromFiles: SQL, filters: SQL, includeFileBackedAnchorShares: boolean): SQL {
    const anchor = alias(spacesRoots, 'fileAnchor')
    // Deletion follows the anchor's FK, while a permission reduction follows the actual target file.
    const anchorFilters = includeFileBackedAnchorShares ? filters : and(filters, isNull(shares.fileId))
    return sql`
      SELECT ${shares.id}
      ${fromFiles}
        INNER JOIN ${shares} ON ${shares.fileId} = ${files.id}
      WHERE ${filters}
      UNION
      SELECT ${shares.id}
      ${fromFiles}
        INNER JOIN ${spacesRoots} AS fileAnchor ON ${anchor.fileId} = ${files.id}
        INNER JOIN ${shares} ON ${shares.spaceRootId} = ${anchor.id}
      WHERE ${anchorFilters}
    `
  }

  async permissionAliasesForFile(source: FileDBProps, isDir: boolean | undefined) {
    const filters = fileLocationFilters(source, isDir)
    const shareIds = this.shareIdsFromFiles(sql`FROM ${files}`, filters, false)
    const [matches]: { alias: string; kind: 'share' | 'space' }[][] = (await this.db.execute(sql`
      WITH affected (id) AS (${shareIds})
      SELECT ${shares.alias}, 'share' AS kind
      FROM affected INNER JOIN ${shares} ON affected.id = ${shares.id}
      UNION ALL
      SELECT DISTINCT ${spaces.alias}, 'space'
      FROM ${files}
        INNER JOIN ${spacesRoots} ON ${spacesRoots.fileId} = ${files.id}
        INNER JOIN ${spaces} ON ${spaces.id} = ${spacesRoots.spaceId}
      WHERE ${filters}
    `)) as MySqlQueryResult
    return {
      shareAliases: matches.filter(({ kind }) => kind === 'share').map(({ alias }) => alias),
      spaceAliases: matches.filter(({ kind }) => kind === 'space').map(({ alias }) => alias)
    }
  }

  async fileDeletionDependencies(source: FileDBProps, isDir: boolean | undefined, tx: DBTransaction, fileIds?: string[]) {
    const filters = fileLocationFilters(source, isDir, fileIds)
    const shares = await this.sharesCascadingFrom(this.shareIdsFromFiles(sql`FROM ${files}`, filters, true), tx)
    const affectedSpaces = await tx
      .selectDistinct({ alias: spaces.alias })
      .from(files)
      .innerJoin(spacesRoots, eq(spacesRoots.fileId, files.id))
      .innerJoin(spaces, eq(spaces.id, spacesRoots.spaceId))
      .where(filters)
    return { shares, spaceAliases: affectedSpaces.map(({ alias }) => alias) }
  }

  sharesCascadingFromShares(shareIds: string[], tx: DBTransaction): Promise<ShareDeletionRow[]> {
    if (!shareIds.length) return Promise.resolve([])
    return this.sharesCascadingFrom(sql`SELECT ${shares.id} FROM ${shares} WHERE ${inArray(shares.id, shareIds)}`, tx)
  }

  sharesCascadingFromChildren(parentId: string, ownerIds: string[], tx: DBTransaction): Promise<ShareDeletionRow[]> {
    return this.sharesCascadingFrom(this.childShareIdsFromOwners(parentId, ownerIds), tx)
  }

  private childShareIdsFromOwners(parentId: string, ownerIds: string[]): SQL {
    return sql`SELECT ${shares.id} FROM ${shares} WHERE ${and(eq(shares.parentId, parentId), inArray(shares.ownerId, ownerIds))}`
  }

  private async sharesCascadingFrom(sourceShares: SQL, tx?: DBTransaction): Promise<ShareDeletionRow[]> {
    // Follow child shares and the files and anchors attached to their external storage.
    const childShare = alias(shares, 'childShare')
    const anchorFile = alias(files, 'anchorFile')
    const withAffectedShares = sql`
      WITH RECURSIVE affected (id) AS (
        ${sourceShares}
        UNION
        SELECT ${childShare.id}
        FROM affected INNER JOIN ${shares} AS childShare ON ${childShare.parentId} = affected.id
        UNION
        SELECT ${childShare.id}
        FROM affected
          INNER JOIN ${files} ON ${files.shareExternalId} = affected.id
          INNER JOIN ${shares} AS childShare ON ${childShare.fileId} = ${files.id}
        UNION
        SELECT ${childShare.id}
        FROM affected
          INNER JOIN ${files} ON ${files.shareExternalId} = affected.id
          INNER JOIN ${spacesRoots} ON ${spacesRoots.fileId} = ${files.id}
          INNER JOIN ${shares} AS childShare ON ${childShare.spaceRootId} = ${spacesRoots.id}
      )
      SELECT CAST(${shares.id} AS CHAR) AS id,
             CAST(${shares.parentId} AS CHAR) AS parentId,
             CAST(${shares.ownerId} AS CHAR) AS ownerId,
             CAST(${files.shareExternalId} AS CHAR) AS shareExternalId,
             CAST(${anchorFile.shareExternalId} AS CHAR) AS anchorShareExternalId,
             ${shares.alias}, ${shares.name},
             CAST(${sharesMembers.userId} AS CHAR) AS userId,
             CAST(${sharesMembers.groupId} AS CHAR) AS groupId,
             CAST(IF(${users.role} = ${USER_ROLE.LINK}, ${sharesMembers.linkId}, NULL) AS CHAR) AS linkId
      FROM affected
        INNER JOIN ${shares} ON ${shares.id} = affected.id
        LEFT JOIN ${files} ON ${files.id} = ${shares.fileId}
        LEFT JOIN ${spacesRoots} ON ${spacesRoots.id} = ${shares.spaceRootId}
        LEFT JOIN ${files} AS anchorFile ON ${anchorFile.id} = ${spacesRoots.fileId}
        LEFT JOIN ${sharesMembers} ON ${sharesMembers.shareId} = affected.id
        LEFT JOIN ${users} ON ${sharesMembers.linkId} IS NOT NULL AND ${users.id} = ${sharesMembers.userId}
    `
    const [rows]: ShareDeletionRow[][] = (await (tx ?? this.db).execute(withAffectedShares)) as MySqlQueryResult
    return rows
  }

  sharesQuotaExternalPaths(shareId?: string): Promise<(Pick<Share, 'id' | 'alias' | 'storageUsage' | 'storageQuota'> & { externalPath: string })[]> {
    return this.db
      .select({
        id: shares.id,
        alias: shares.alias,
        storageUsage: shares.storageUsage,
        storageQuota: shares.storageQuota,
        externalPath: shares.externalPath
      })
      .from(shares)
      .where(and(isNotNull(shares.externalPath), shareId ? eq(shares.id, shareId) : undefined)) as Promise<
      (Pick<Share, 'id' | 'alias' | 'storageUsage' | 'storageQuota'> & { externalPath: string })[]
    >
  }

  async listShareLinks(user: UserModel, shareId: string, asAdmin?: boolean): Promise<ShareWithFileRootPermissions<ShareLink> | null>
  async listShareLinks(user: UserModel, shareId?: string, asAdmin?: boolean): Promise<ShareLink[]>
  async listShareLinks(user: UserModel, shareId?: string, asAdmin: boolean = false): Promise<ShareLink[] | ShareLink | null> {
    if (!this.shareLinksListQuery) {
      const [selectFile, shareRootFile, parentShare, parentShareFile, childShareFromRoot, shareMembers, fileExternalRootId] = this.shareFileSelect()
      const linkGuest: any = alias(users, 'linkGuest')
      const select = {
        id: shares.id,
        ownerId: shares.ownerId,
        alias: shares.alias,
        name: shares.name,
        externalPath: sql`IF (${shares.externalPath} IS NOT NULL AND ${shares.ownerId} IS NOT NULL, '.', ${shares.externalPath})`,
        description: shares.description,
        parent: {
          id: parentShare.id,
          ownerId: parentShare.ownerId,
          alias: parentShare.alias,
          name: parentShare.name
        },
        file: selectFile,
        fileRootPermissions: fileExternalRoot.permissions,
        link: {
          id: links.id,
          name: links.name,
          email: links.email,
          uuid: links.uuid,
          requireAuth: links.requireAuth,
          nbAccess: links.nbAccess,
          limitAccess: links.limitAccess,
          permissions: shareMembers.permissions,
          isActive: linkGuest.isActive,
          language: linkGuest.language,
          expiresAt: links.expiresAt,
          createdAt: links.createdAt,
          currentAccess: linkGuest.currentAccess,
          lastAccess: linkGuest.lastAccess,
          currentIp: linkGuest.currentIp,
          lastIp: linkGuest.lastIp
        }
      } satisfies Record<keyof ShareWithFileRootPermissions<ShareLink>, any>
      this.shareLinksListQuery = this.shareFileJoin(select, shareRootFile, parentShare, parentShareFile, childShareFromRoot, shareMembers)
        .leftJoin(fileExternalRoot, and(ne(sql.placeholder('shareId'), 0), eq(fileExternalRoot.id, fileExternalRootId)))
        .innerJoin(links, eq(links.id, shareMembers.linkId))
        .innerJoin(linkGuest, eq(linkGuest.id, links.userId))
        .where(
          and(
            eq(shares.type, SHARE_TYPE.LINK),
            or(eq(sql.placeholder('shareId'), 0), eq(shares.id, sql.placeholder('shareId'))),
            or(
              eq(sql.placeholder('asAdmin'), 1),
              eq(shares.ownerId, sql.placeholder('userId')),
              and(eq(sql.placeholder('isAdmin'), 1), isNull(shares.ownerId))
            )
          )
        )
        .prepare()
    }
    const shareLinks: ShareWithFileRootPermissions<ShareLink>[] = await this.shareLinksListQuery!.execute({
      userId: BigInt(user.id),
      shareId: BigInt(shareId || '0'),
      isAdmin: +user.isAdmin,
      asAdmin: +asAdmin
    })
    if (shareId) {
      return shareLinks.length ? shareLinks[0] : null
    }
    for (const shareLink of shareLinks) delete shareLink.fileRootPermissions
    return shareLinks
  }

  async getShareWithMembers(user: UserModel, shareId: string, asAdmin = false): Promise<ShareWithFileRootPermissions<ShareProps> | null> {
    // asAdmin : true if the user is the owner of the parent share or if the share is requested from the administration
    if (!this.shareWithMembersQuery) {
      const [selectFile, shareRootFile, parentShare, parentShareFile, childShareFromRoot, shareMembers, fileExternalRootId] = this.shareFileSelect()
      const linkUsers: any = alias(users, 'linkUsers')
      const select = {
        id: shares.id,
        ownerId: shares.ownerId,
        alias: shares.alias,
        name: shares.name,
        externalPath: sql`IF (${shares.externalPath} IS NOT NULL AND ${shares.ownerId} IS NOT NULL, '.', ${shares.externalPath})`,
        enabled: shares.enabled,
        description: shares.description,
        storageUsage: shares.storageUsage,
        storageQuota: shares.storageQuota,
        storageIndexing: shares.storageIndexing,
        versionsEnabled: shares.versionsEnabled,
        createdAt: shares.createdAt,
        modifiedAt: shares.modifiedAt,
        disabledAt: shares.disabledAt,
        parent: {
          id: parentShare.id,
          ownerId: parentShare.ownerId,
          alias: parentShare.alias,
          name: parentShare.name
        },
        file: selectFile,
        fileRootPermissions: fileExternalRoot.permissions,
        users: concatDistinctObjectsInArray(users.id, {
          id: sql`CAST(${users.id} AS CHAR)`,
          login: users.login,
          name: userFullNameSQL(users),
          type: sql`IF (${users.role} = ${USER_ROLE.GUEST}, ${MEMBER_TYPE.GUEST}, ${MEMBER_TYPE.USER})`,
          description: users.email,
          permissions: shareMembers.permissions,
          createdAt: dateTimeUTC(shareMembers.createdAt)
        }),
        groups: concatDistinctObjectsInArray(groups.id, {
          id: sql`CAST(${groups.id} AS CHAR)`,
          name: groups.name,
          type: sql`IF (${groups.type} = ${GROUP_TYPE.PERSONAL}, ${MEMBER_TYPE.PGROUP}, ${MEMBER_TYPE.GROUP})`,
          description: groups.description,
          permissions: shareMembers.permissions,
          createdAt: dateTimeUTC(shareMembers.createdAt)
        }),
        links: concatDistinctObjectsInArray(linkUsers.id, {
          id: sql`CAST(${linkUsers.id} AS CHAR)`,
          linkId: sql`CAST(${links.id} AS CHAR)`,
          login: linkUsers.login,
          name: links.name,
          type: sql`${MEMBER_TYPE.USER}`,
          description: links.email,
          permissions: shareMembers.permissions,
          createdAt: dateTimeUTC(shareMembers.createdAt)
        })
      } satisfies Record<Exclude<keyof ShareWithFileRootPermissions<ShareProps>, 'members'> | 'users' | 'groups' | 'links', unknown>
      this.shareWithMembersQuery = this.shareFileJoin(select, shareRootFile, parentShare, parentShareFile, childShareFromRoot, shareMembers)
        .leftJoin(fileExternalRoot, eq(fileExternalRoot.id, fileExternalRootId))
        .leftJoin(users, and(isNull(shareMembers.linkId), eq(users.id, shareMembers.userId)))
        .leftJoin(groups, eq(groups.id, shareMembers.groupId))
        .leftJoin(linkUsers, and(isNotNull(shareMembers.linkId), eq(linkUsers.id, shareMembers.userId)))
        .leftJoin(links, and(eq(links.userId, linkUsers.id), eq(links.id, shareMembers.linkId)))
        .where(
          and(
            eq(shares.id, sql.placeholder('shareId')),
            or(
              eq(sql.placeholder('asAdmin'), 1),
              eq(shares.ownerId, sql.placeholder('userId')),
              and(eq(sql.placeholder('isAdmin'), 1), isNull(shares.ownerId))
            )
          )
        )
        .groupBy(shares.id)
        .limit(1)
        .prepare()
    }
    const [share] = await this.shareWithMembersQuery!.execute({
      userId: BigInt(user.id),
      shareId: BigInt(shareId),
      isAdmin: +user.isAdmin,
      asAdmin: +asAdmin
    })
    if (!share) return null
    // merge members
    share.members = [...popFromObject('users', share), ...popFromObject('links', share), ...popFromObject('groups', share)]
    return share as ShareWithFileRootPermissions<ShareProps>
  }

  async createShare(share: Partial<Share>): Promise<string> {
    return dbGetInsertedUnsignedId(await this.db.insert(shares).values(share as Share))
  }

  async updateShare(id: string, set: Partial<Record<keyof Share, any>>): Promise<boolean> {
    try {
      dbCheckAffectedRows(await this.db.update(shares).set(set).where(eq(shares.id, id)).limit(1), 1)
      this.logger.verbose({ tag: this.updateShare.name, msg: `share (${id}) was updated : ${JSON.stringify(set)}` })
      return true
    } catch (e) {
      this.logger.error({ tag: this.updateShare.name, msg: `share (${id}) was not updated : ${JSON.stringify(set)} : ${toErrorMessage(e)}` })
      return false
    }
  }

  async deleteShare(shareId: string, tx?: DBTransaction): Promise<boolean> {
    return dbCheckAffectedRows(await (tx ?? this.db).delete(shares).where(eq(shares.id, shareId)), 1)
  }

  async updateMember(
    set: Partial<Record<keyof ShareMembers, any>>,
    filters: Partial<Record<keyof ShareMembers, any>>,
    tx?: DBTransaction
  ): Promise<boolean> {
    const where: SQL[] = convertToWhere(sharesMembers, filters)
    try {
      await this.writeMemberUpdate(set, where, tx)
      this.logger.debug({ tag: this.updateMember.name, msg: `${JSON.stringify(filters)} was updated : ${JSON.stringify(set)}` })
      return true
    } catch (e) {
      this.logger.error({
        tag: this.updateMember.name,
        msg: `${JSON.stringify(filters)} was not updated : ${JSON.stringify(set)} : ${toErrorMessage(e)}`
      })
      if (tx) throw e
      return false
    }
  }

  private async writeMemberUpdate(set: Partial<Record<keyof ShareMembers, any>>, where: SQL[], tx?: DBTransaction): Promise<void> {
    const result = await (tx ?? this.db)
      .update(sharesMembers)
      .set(set)
      .where(and(...where))
      .limit(1)
    // A MySQL connection can report zero affected rows for an existing row whose values are unchanged.
    const matchesExistingRow =
      tx &&
      dbCheckAffectedRows(result, 0, false) &&
      (
        await tx
          .select({ id: sharesMembers.id })
          .from(sharesMembers)
          .where(and(...where, ...convertToWhere(sharesMembers, set)))
          .limit(1)
      ).length > 0
    if (!matchesExistingRow) dbCheckAffectedRows(result, 1)
  }

  async updateMembers(
    shareId: string,
    add: ShareMemberDto[],
    update: ConvertedDiffUpdate<ShareMemberDto, 'permissions'>[],
    remove: ShareMemberDto[],
    tx?: DBTransaction
  ): Promise<UpdateMembersResult<ShareMemberDto>> {
    const status: UpdateMembersResult<ShareMemberDto>['status'] = {
      [ACTION.ADD]: { userIds: [], groupIds: [] },
      [ACTION.UPDATE]: { userIds: [], groupIds: [] },
      [ACTION.DELETE]: { userIds: [], groupIds: [] }
    }
    const applied: UpdateMembersResult<ShareMemberDto>['applied'] = []
    // add
    for (const m of add) {
      const isUser = m.type === MEMBER_TYPE.USER || m.type === MEMBER_TYPE.GUEST
      try {
        dbCheckAffectedRows(
          await (tx ?? this.db).insert(sharesMembers).values({
            shareId,
            [isUser ? 'userId' : 'groupId']: m.id,
            permissions: m.permissions
          }),
          1
        )
        status[ACTION.ADD][isUser ? 'userIds' : 'groupIds'].push(m.id)
        applied.push({ action: ACTION.ADD, member: m })
        this.logger.debug({ tag: this.updateMembers.name, msg: `${m.type} (${m.id}) added to the share (${shareId})` })
      } catch (e) {
        this.logger.error({
          tag: this.updateMembers.name,
          msg: `${m.type} (${m.id}) was not added to the share (${shareId}) ->  : ${toErrorMessage(e)}`
        })
        if (tx && getMysqlError(e)?.code !== 'ER_DUP_ENTRY') throw e
      }
    }
    // update
    for (const props of update) {
      const m: ShareMemberDto = popFromObject('object', props)
      const isUser = m.type === MEMBER_TYPE.USER || m.type === MEMBER_TYPE.GUEST
      try {
        await this.writeMemberUpdate(props, [eq(sharesMembers.shareId, shareId), eq(isUser ? sharesMembers.userId : sharesMembers.groupId, m.id)], tx)
        status[ACTION.UPDATE][isUser ? 'userIds' : 'groupIds'].push(m.id)
        applied.push({ action: ACTION.UPDATE, member: m, changes: props.permissions === undefined ? {} : { permissions: props.permissions } })
        this.logger.debug({ tag: this.updateMembers.name, msg: `${m.type} (${m.id}) was updated on share (${shareId}) : ${JSON.stringify(props)}` })
      } catch (e) {
        this.logger.error({
          tag: this.updateMembers.name,
          msg: `${m.type} (${m.id}) was not updated on share (${shareId}) : ${JSON.stringify(props)} : ${toErrorMessage(e)}`
        })
        if (tx) throw e
      }
    }
    // remove
    for (const m of remove) {
      const isUser = m.type === MEMBER_TYPE.USER || m.type === MEMBER_TYPE.GUEST
      const where = and(eq(sharesMembers.shareId, shareId), eq(isUser ? sharesMembers.userId : sharesMembers.groupId, m.id))
      try {
        const result = await (tx ?? this.db).delete(sharesMembers).where(where)
        const alreadyAbsent =
          tx &&
          dbCheckAffectedRows(result, 0, false) &&
          (await tx.select({ id: sharesMembers.id }).from(sharesMembers).where(where).limit(1).for('update')).length === 0
        if (!alreadyAbsent) {
          dbCheckAffectedRows(result, 1)
          status[ACTION.DELETE][isUser ? 'userIds' : 'groupIds'].push(m.id)
          this.logger.debug({ tag: this.updateMembers.name, msg: `${m.type} (${m.id}) removed from share (${shareId})` })
        }
        // Propagation must remove a confirmed missing member from its initial snapshot.
        applied.push({ action: ACTION.DELETE, member: m })
      } catch (e) {
        this.logger.error({
          tag: this.updateMembers.name,
          msg: `${m.type} (${m.id}) was not removed from share (${shareId}) : ${toErrorMessage(e)}`
        })
        if (tx) throw e
      }
    }
    return { status, applied }
  }

  async shareEnv(shareId: string): Promise<Partial<ShareEnv>> {
    const shareSpaceRoot: any = alias(spacesRoots, 'shareSpaceRoot')
    const select: any = {
      id: shares.id,
      alias: shares.alias,
      enabled: shares.enabled,
      fileId: shares.fileId,
      spaceId: shares.spaceId,
      spaceRootId: shares.spaceRootId,
      inSharesRepository: sql`${1}`.mapWith(Boolean),
      root: {
        id: files.id,
        owner: { id: users.id, login: users.login },
        file: {
          path: sql`IF (${files.id} IS NOT NULL, ${filePathSQL(files)}, NULL)`,
          inTrash: files.inTrash,
          space: { id: spaces.id, alias: spaces.alias },
          root: {
            id: sql`IF (${spacesRoots.id} IS NULL, ${shareSpaceRoot.id}, ${spacesRoots.id})`.mapWith(spacesRoots.id),
            externalPath: sql`IF (${spacesRoots.externalPath} IS NULL,
                                  ${shareSpaceRoot.externalPath}, ${spacesRoots.externalPath})`
          }
        },
        externalPath: shares.externalPath
      }
    } satisfies { [K in keyof ShareEnv]: any }
    const [shareEnv] = await this.db
      .select(select)
      .from(shares)
      .leftJoin(shareSpaceRoot, and(isNull(shares.externalPath), isNull(shares.fileId), eq(shareSpaceRoot.id, shares.spaceRootId)))
      .leftJoin(
        files,
        and(
          isNull(shares.externalPath),
          or(and(isNotNull(shares.fileId), eq(files.id, shares.fileId)), and(isNotNull(shareSpaceRoot.fileId), eq(files.id, shareSpaceRoot.fileId)))
        )
      )
      .leftJoin(
        spaces,
        and(
          isNull(shares.externalPath),
          or(
            and(isNotNull(files.spaceId), eq(spaces.id, files.spaceId)),
            and(isNotNull(shareSpaceRoot.spaceId), eq(spaces.id, shareSpaceRoot.spaceId))
          )
        )
      )
      .leftJoin(spacesRoots, and(isNull(shares.externalPath), isNotNull(files.spaceExternalRootId), eq(spacesRoots.id, files.spaceExternalRootId)))
      .leftJoin(users, eq(users.id, files.ownerId))
      .where(eq(shares.id, shareId))
      .execute()
    return shareEnv
  }

  @CacheDecorator()
  async shareIdentities(userId: string, isAdmin: number): Promise<Pick<Share, 'id' | 'alias' | 'name'>[]> {
    return this.queryShareIdentities(userId, isAdmin, false)
  }

  async enabledShareIdentities(userId: string, isAdmin: number): Promise<Pick<Share, 'id' | 'alias' | 'name'>[]> {
    return this.queryShareIdentities(userId, isAdmin, true)
  }

  private queryShareIdentities(userId: string, isAdmin: number, enabledOnly: boolean): Promise<Pick<Share, 'id' | 'alias' | 'name'>[]> {
    if (!this.shareIdentitiesQuery) {
      const select = { id: shares.id, alias: shares.alias, name: shares.name, enabled: shares.enabled }
      const unionAlias = union(this.fromUserQuery(select), this.fromGroupsQuery(select), this.fromAdminSharesQuery(select)).as('unionAlias')
      this.shareIdentitiesQuery = this.db
        .select({ id: unionAlias.id, alias: unionAlias.alias, name: unionAlias.name })
        .from(unionAlias)
        .where(or(eq(sql.placeholder('enabledOnly'), sql`0`), eq(unionAlias.enabled, true)))
        .groupBy(unionAlias.id, unionAlias.alias, unionAlias.name)
        .prepare()
    }
    return this.shareIdentitiesQuery.execute({ userId: BigInt(userId), isAdmin: +isAdmin, enabledOnly: +enabledOnly })
  }

  async listShares(user: UserModel): Promise<ShareFile[]> {
    if (!this.sharesListQuery) {
      const [selectFile, shareRootFile, parentShare, parentShareFile, childShareFromRoot, shareMembers] = this.shareFileSelect()
      const select = {
        id: shares.id,
        name: shares.name,
        alias: shares.alias,
        externalPath: sql`IF (${shares.externalPath} IS NOT NULL, 1, 0)`.mapWith(Boolean),
        description: shares.description,
        enabled: shares.enabled,
        createdAt: shares.createdAt,
        modifiedAt: shares.modifiedAt,
        parent: {
          id: parentShare.id,
          alias: parentShare.alias,
          name: parentShare.name
        },
        file: selectFile,
        hasComments: fileHasCommentsSubquerySQL(
          sql`IF (${shares.fileId} IS NULL AND ${shareRootFile.id} IS NOT NULL, ${shareRootFile.id}, ${files.id})`
        ),
        counts: shareMemberCounts
      } satisfies Record<keyof Omit<ShareFile, 'syncs'>, any>
      this.sharesListQuery = this.shareFileJoin(select, shareRootFile, parentShare, parentShareFile, childShareFromRoot, shareMembers)
        .where(
          and(
            eq(shares.type, sql.placeholder('shareType')),
            or(eq(shares.ownerId, sql.placeholder('userId')), and(eq(sql.placeholder('isAdmin'), 1), isNull(shares.ownerId)))
          )
        )
        .groupBy(shares.id)
        .prepare()
    }
    const r: ShareFile[] = await this.sharesListQuery!.execute({ userId: BigInt(user.id), shareType: SHARE_TYPE.COMMON, isAdmin: +user.isAdmin })
    for (const share of r) {
      share.counts.shares = await this.childSharesCount(share.id)
    }
    return r
  }

  async listExternalSharesAsAdmin(): Promise<AdminExternalShare[]> {
    const sharesWithCounts = await this.db
      .select({
        id: shares.id,
        alias: shares.alias,
        name: shares.name,
        description: shares.description,
        enabled: shares.enabled,
        createdAt: shares.createdAt,
        modifiedAt: shares.modifiedAt,
        externalPath: sql<string>`${shares.externalPath}`,
        storageUsage: shares.storageUsage,
        storageQuota: shares.storageQuota,
        counts: { ...shareMemberCounts, shares: sql<number>`0` }
      })
      .from(shares)
      .leftJoin(shareMembers, eq(shareMembers.shareId, shares.id))
      .where(and(eq(shares.type, SHARE_TYPE.COMMON), isNotNull(shares.externalPath), isNull(shares.ownerId), isNull(shares.parentId)))
      .groupBy(shares.id)
    for (const share of sharesWithCounts) {
      share.counts.shares = await this.countChildShares(share.id)
    }
    return sharesWithCounts
  }

  async listChildShares(userId: string, shareId: string, isAdmin: number): Promise<ShareChild[]> {
    const childShare: any = alias(shares, 'childShare')
    const withChildren: any = sql`
      WITH RECURSIVE child (id, parentId, ownerId, type, name, alias, fileId) AS
                       (SELECT ${shares.id},
                               ${shares.parentId},
                               ${shares.ownerId},
                               ${shares.type},
                               ${shares.name},
                               ${shares.alias},
                               ${shares.fileId}
                        FROM ${shares}
                        WHERE ${shares.id} = ${BigInt(shareId)}
                          AND (${shares.ownerId} = ${BigInt(userId)} OR (${isAdmin} = 1 AND ${shares.ownerId} IS NULL))
                        UNION
                        SELECT ${childShare.id},
                               ${childShare.parentId},
                               ${childShare.ownerId},
                               ${childShare.type},
                               ${childShare.name},
                               ${childShare.alias},
                               ${childShare.fileId}
                        FROM ${shares} AS childShare
                               INNER JOIN child AS cs ON ${childShare.parentId} = cs.id)
      SELECT CAST(child.id AS CHAR) AS id,
             child.alias,
             child.name,
             child.type,
             CAST(child.parentId AS CHAR) AS parentId,
             ${users.login}            AS ownerLogin,
             ${userFullNameSQL(users)} AS ownerFullName,
             ${users.email}            AS ownerEmail,
             ${files.mime}             AS fileMime
      FROM child
             LEFT JOIN ${users} ON child.ownerId = ${users.id}
             LEFT JOIN ${files} ON child.fileId = ${files.id}
      WHERE child.id != ${BigInt(shareId)}
    `
    const [r]: ShareChildQuery[][] = (await this.db.execute(withChildren)) as MySqlQueryResult
    return r.map((s) => new ShareChild(s))
  }

  async listSpaceShares(spaceId: string): Promise<ShareChild[]> {
    const childShare: any = alias(shares, 'childShare')
    const shareSpaceRoot: any = alias(spacesRoots, 'shareSpaceRoot')
    const childShareSpaceRoot: any = alias(spacesRoots, 'childShareSpaceRoot')
    const withChildren: any = sql`
      WITH RECURSIVE child (id, parentId, ownerId, type, name, alias, fileId) AS
                       (SELECT ${shares.id},
                               ${shares.parentId},
                               ${shares.ownerId},
                               ${shares.type},
                               ${shares.name},
                               ${shares.alias},
                               COALESCE(${shares.fileId}, ${shareSpaceRoot.fileId}) AS fileId
                        FROM ${shares}
                               LEFT JOIN ${spacesRoots} AS shareSpaceRoot ON ${shares.spaceRootId} = ${shareSpaceRoot.id}
                        WHERE ${shares.spaceId} = ${BigInt(spaceId)}
                        UNION
                        SELECT ${childShare.id},
                               ${childShare.parentId},
                               ${childShare.ownerId},
                               ${childShare.type},
                               ${childShare.name},
                               ${childShare.alias},
                               COALESCE(${childShare.fileId}, ${childShareSpaceRoot.fileId}) AS fileId
                        FROM ${shares} AS childShare
                               INNER JOIN child AS cs ON ${childShare.parentId} = cs.id
                               LEFT JOIN ${spacesRoots} AS childShareSpaceRoot ON ${childShare.spaceRootId} = ${childShareSpaceRoot.id})
      SELECT CAST(child.id AS CHAR) AS id,
             child.alias,
             child.name,
             child.type,
             CAST(child.parentId AS CHAR) AS parentId,
             ${users.login}            AS ownerLogin,
             ${userFullNameSQL(users)} AS ownerFullName,
             ${users.email}            AS ownerEmail,
             ${files.mime}             AS fileMime
      FROM child
             LEFT JOIN ${users} ON child.ownerId = ${users.id}
             LEFT JOIN ${files} ON child.fileId = ${files.id}
    `
    const [r]: ShareChildQuery[][] = (await this.db.execute(withChildren)) as MySqlQueryResult
    return r.map((s) => new ShareChild(s))
  }

  membersFromChildSharesPermissions(shareId: string, userIds: string[], matchPermRegexp: string, tx: DBTransaction): Promise<ShareChildMember[]> {
    return this.membersFromShareBranches(this.childShareIdsFromOwners(shareId, userIds), matchPermRegexp, tx)
  }

  membersFromSharesPermissions(shareIds: string[], matchPermRegexp: string, tx: DBTransaction): Promise<ShareChildMember[]> {
    if (!shareIds.length) return Promise.resolve([])
    return this.membersFromShareBranches(sql`SELECT ${shares.id} FROM ${shares} WHERE ${inArray(shares.id, shareIds)}`, matchPermRegexp, tx)
  }

  membersFromSpaceRootSharesPermissions(spaceId: string, rootId: string, matchPermRegexp: string, tx: DBTransaction): Promise<ShareChildMember[]> {
    return this.membersFromShareBranches(this.spaceRootShareIds(spaceId, rootId, false), matchPermRegexp, tx)
  }

  private shareBranchesCTE(sourceShares: SQL): SQL {
    // Walk permission delegation from every seed, including a reshare whose file alone moved.
    const childShare = alias(shares, 'childShare')
    return sql`
      WITH RECURSIVE sources (id) AS (${sourceShares}), children (id) AS (
        SELECT sources.id FROM sources
        UNION
        SELECT ${childShare.id}
        FROM ${shares} AS childShare INNER JOIN children ON ${childShare.parentId} = children.id
      )
    `
  }

  private async membersFromShareBranches(sourceShares: SQL, matchPermRegexp: string, tx: DBTransaction): Promise<ShareChildMember[]> {
    const withChildren = sql`
      ${this.shareBranchesCTE(sourceShares)}
      SELECT CAST(${sharesMembers.id} AS CHAR) AS id,
             CAST(${sharesMembers.userId} AS CHAR) AS userId,
             ${sharesMembers.permissions} as userPermissions,
             CAST(${sharesMembers.shareId} AS CHAR) AS shareId,
             ${shares.alias}              as shareAlias,
             ${shares.name}               as shareName
      FROM children
             INNER JOIN ${shares} ON children.id = ${shares.id}
             INNER JOIN ${sharesMembers} ON children.id = ${sharesMembers.shareId}
    `
    if (matchPermRegexp) {
      withChildren.append(sql`WHERE ${sharesMembers.permissions} REGEXP ${matchPermRegexp}`)
    }
    const [r]: ShareChildMember[][] = (await tx.execute(withChildren)) as MySqlQueryResult
    return r
  }

  async shareRootFiles(user: UserModel, details: SpaceBrowseDetails): Promise<SpaceBrowserRootFile[]> {
    const withDetails = !!details
    let query = withDetails ? this.shareRootFilesWithDetailsQuery : this.shareRootFilesQuery
    if (!query) {
      const shareSpaceRoot: any = alias(spacesRoots, 'shareSpaceRoot')
      const originOwner: any = alias(users, 'originOwner')
      const selectUnion = {
        id: files.id,
        path: sql`IF (${files.id} IS NOT NULL, ${filePathSQL(files)}, '')`.as('path'),
        isDir: files.isDir,
        inTrash: files.inTrash,
        size: files.size,
        ctime: files.ctime,
        mtime: files.mtime,
        mime: files.mime,
        originOwnerId: sql`${originOwner.id}`.mapWith(users.id).as('originOwnerId'),
        originOwnerLogin: sql`${originOwner.login}`.as('originOwnerLogin'),
        originSpaceId: sql`IF (${files.id} IS NULL, ${shareSpaceRoot.spaceId}, ${spaces.id})`.mapWith(spaces.id).as('originSpaceId'),
        originSpaceAlias: sql`${spaces.alias}`.as('originSpaceAlias'),
        originSpaceExternalRootId: sql`IF (${files.id} IS NULL,
                                          ${shareSpaceRoot.id}, ${files.spaceExternalRootId})`
          .mapWith(spacesRoots.id)
          .as('originSpaceExternalRootId'),
        originSpaceRootExternalPath: sql`IF (${spacesRoots.externalPath} IS NULL,
                                             ${shareSpaceRoot.externalPath}, ${spacesRoots.externalPath})`.as('originSpaceRootExternalPath'),
        rootId: sql`${shares.id}`.mapWith(shares.id).as('rootId'),
        rootAlias: shares.alias,
        rootName: shares.name,
        rootDescription: shares.description,
        rootEnabled: shares.enabled,
        rootExternalPath: shares.externalPath,
        rootPermissions: sharesMembers.permissions,
        fileRootPermissions: sql<string | null>`${spacesRoots.permissions}`.as('fileRootPermissions'),
        rootOwnerId: sql`${users.id}`.mapWith(users.id).as('rootOwnerId'),
        rootOwnerLogin: sql`${users.login}`.as('rootOwnerLogin'),
        rootOwnerEmail: sql`${users.email}`.as('rootOwnerEmail'),
        rootOwnerFullName: userFullNameSQL(users).as('rootOwnerFullName'),
        sourceFileId: sql`${shares.fileId}`.as('sourceFileId'),
        sourceSpaceId: sql`${shares.spaceId}`.as('sourceSpaceId'),
        sourceSpaceRootId: sql`${shares.spaceRootId}`.as('sourceSpaceRootId')
      } satisfies SelectedFields
      const filters: SQL[] = [or(isNull(shares.ownerId), ne(shares.ownerId, sql.placeholder('userId')))!]
      const externalShareFilters = [...filters, isNotNull(shares.externalPath)]
      const externalShareTargets = union(
        this.fromUserQuery({ id: shares.id, parentId: shares.parentId, externalPath: shares.externalPath }, externalShareFilters),
        this.fromGroupsQuery({ id: shares.id, parentId: shares.parentId, externalPath: shares.externalPath }, externalShareFilters),
        this.fromAdminSharesQuery({ id: shares.id, parentId: shares.parentId, externalPath: shares.externalPath }, externalShareFilters)
      )
      // Make lock enrichment use the same storage namespace regardless of the
      // descendant through which an external file is listed. File records and
      // locks are indexed by the highest external ancestor, not by the immediate
      // parent. `targetShares` applies the same user/group/admin filters as the
      // main UNION, so recursion walks only the ancestors of visible shares.
      // For A -> B -> C, the result maps A, B and C to the storage scope A.
      // A missing or non-external parent stops the traversal, leaving the
      // malformed external share without a scope so it can be filtered below.
      const externalRootScope = externalShareScopeSQL(externalShareTargets, 'shareRootExternalScope')
      const fromUser = this.fromUserQuery(selectUnion, filters).$dynamic()
      const fromGroups = this.fromGroupsQuery(selectUnion, filters).$dynamic()
      const fromAdminShares = this.fromAdminSharesQuery({ ...selectUnion, rootPermissions: sql`${SHARE_ALL_OPERATIONS}` }, filters).$dynamic()
      for (const q of [fromUser, fromGroups, fromAdminShares]) {
        q.leftJoin(shareSpaceRoot, and(isNull(shares.externalPath), isNull(shares.fileId), eq(shareSpaceRoot.id, shares.spaceRootId)))
          .leftJoin(
            files,
            or(
              // if the child share is from a share with an external path, the child share should have an external path and a fileId
              and(isNotNull(shares.fileId), eq(files.id, shares.fileId)),
              and(isNull(shares.externalPath), isNull(shares.fileId), isNotNull(shareSpaceRoot.fileId), eq(files.id, shareSpaceRoot.fileId))
            )
          )
          .leftJoin(spaces, and(isNull(shares.externalPath), isNotNull(files.spaceId), eq(spaces.id, files.spaceId)))
          .leftJoin(spacesRoots, and(isNull(shares.externalPath), eq(spacesRoots.id, files.spaceExternalRootId)))
          .leftJoin(users, eq(users.id, shares.ownerId))
          .leftJoin(originOwner, and(isNull(shares.externalPath), eq(originOwner.id, files.ownerId)))
      }
      const unionAlias = unionAll(fromUser, fromGroups, fromAdminShares).as('union_alias')
      const select: any = {
        id: unionAlias.id,
        path: unionAlias.path,
        isDir: unionAlias.isDir,
        inTrash: unionAlias.inTrash,
        size: unionAlias.size,
        ctime: unionAlias.ctime,
        mtime: unionAlias.mtime,
        mime: unionAlias.mime,
        fileRootPermissions: unionAlias.fileRootPermissions,
        origin: {
          ownerId: unionAlias.originOwnerId,
          ownerLogin: unionAlias.originOwnerLogin,
          spaceId: unionAlias.originSpaceId,
          spaceAlias: unionAlias.originSpaceAlias,
          spaceExternalRootId: unionAlias.originSpaceExternalRootId,
          spaceRootExternalPath: unionAlias.originSpaceRootExternalPath,
          shareExternalId: externalRootScope.storageShareId
        },
        root: {
          id: unionAlias.rootId,
          alias: unionAlias.rootAlias,
          name: unionAlias.rootName,
          description: unionAlias.rootDescription,
          enabled: unionAlias.rootEnabled,
          externalPath: unionAlias.rootExternalPath,
          permissions: spaceGroupConcatPermissions(unionAlias.rootPermissions),
          owner: {
            id: unionAlias.rootOwnerId,
            login: unionAlias.rootOwnerLogin,
            email: unionAlias.rootOwnerEmail,
            fullName: unionAlias.rootOwnerFullName
          } satisfies Owner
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
                   eq(shares.parentId, unionAlias.rootId),
                   or(
                     and(isNull(shares.externalPath), isNotNull(shares.fileId), eq(shares.fileId, unionAlias.sourceFileId)),
                     and(
                       isNull(shares.externalPath),
                       isNull(shares.fileId),
                       eq(shares.spaceId, unionAlias.sourceSpaceId),
                       eq(shares.spaceRootId, unionAlias.sourceSpaceRootId)
                     ),
                     and(isNotNull(shares.externalPath), isNull(shares.fileId), eq(shares.externalPath, unionAlias.rootExternalPath))
                   )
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
                    WHERE ${and(isNull(syncPaths.fileId), eq(syncPaths.shareId, unionAlias.rootId))}),
                   JSON_ARRAY())`.mapWith(dbParseJson)
          : sql`JSON_ARRAY()`.mapWith(dbParseJson),
        hasComments: withDetails ? fileHasCommentsSubquerySQL(unionAlias.id).mapWith(Boolean) : sql<boolean>`0`.mapWith(Boolean),
        isFavorite: withDetails
          ? sql<boolean>`IF (${sql.placeholder('withFavorites')},
                            EXISTS(SELECT 1
                                   FROM ${filesFavorites}
                                   WHERE ${and(eq(filesFavorites.userId, sql.placeholder('userId')), eq(filesFavorites.fileId, unionAlias.id))}),
                            0)`.mapWith(Boolean)
          : sql<boolean>`0`.mapWith(Boolean),
        dbFile: {
          ownerId: sql`${unionAlias.originOwnerId}`.mapWith(files.ownerId).as('dbOwnerId'),
          spaceId: sql`${unionAlias.originSpaceId}`.mapWith(spaces.id).as('dbSpaceId'),
          spaceExternalRootId: sql`${unionAlias.originSpaceExternalRootId}`.mapWith(spacesRoots.id).as('dbSpaceExternalRootId'),
          shareExternalId: sql`${externalRootScope.storageShareId}`.mapWith(shares.id).as('dbShareExternalId')
        }
      } satisfies Partial<Record<keyof ShareWithFileRootPermissions<FileProps> | 'dbFile', any>>
      query = this.db
        .select(select)
        .from(unionAlias)
        .leftJoin(externalRootScope.table, eq(externalRootScope.targetShareId, unionAlias.rootId))
        // Non-external shares do not need this scope. An external share must
        // resolve one: otherwise omit it before building its lock target.
        .where(or(isNull(unionAlias.rootExternalPath), isNotNull(externalRootScope.storageShareId)))
        .groupBy(unionAlias.rootId)
        .prepare()
      if (withDetails) {
        this.shareRootFilesWithDetailsQuery = query
      } else {
        this.shareRootFilesQuery = query
      }
    }
    const roots = await query.execute({
      userId: BigInt(user.id),
      isAdmin: +user.isAdmin,
      withFavorites: +(details?.favorites ?? false),
      withSyncs: +(details?.syncs ?? false)
    })
    return roots.map(({ dbFile, fileRootPermissions, ...file }: any) => {
      file.root.permissions = this.effectiveFilePermissions(file.root.permissions, fileRootPermissions)
      return {
        file,
        dbFile:
          dbFile?.ownerId != null || dbFile?.spaceId != null || dbFile?.shareExternalId != null
            ? { ...dbFile, path: file.path || '.', inTrash: Boolean(file.inTrash) }
            : null
      }
    })
  }

  @CacheDecorator(300)
  async permissions(userId: string, shareAlias: string, isAdmin: number = 0): Promise<Partial<SpaceEnv> | undefined> {
    if (!this.sharePermissionsQuery) {
      const externalRootShare = alias(shares, 'permissionExternalRootShare')
      const shareSpaceRoot: any = alias(spacesRoots, 'shareSpaceRoot')
      // The source space controls capture even when its root points to personal storage.
      const sourceSpace = alias(spaces, 'permissionSourceSpace')
      // Make every file operation through a nested external share address the
      // same file records and locks as an operation through its external root.
      // This storage ancestry is independent from permission inheritance:
      // `shares.parentId` remains the immediate permission parent, while this
      // CTE exposes the highest ancestor used by `files.shareExternalId`.
      // Only external child shares recurse; roots and non-external shares keep
      // a null `externalParentShareId` and retain their existing fallback scope.
      // A missing or non-external parent produces no root row, so the inner join
      // denies access to a malformed external child before any file operation.
      const targetShare = this.db
        .select({ id: shares.id, parentId: shares.parentId, externalPath: shares.externalPath })
        .from(shares)
        .where(eq(shares.alias, sql.placeholder('shareAlias')))
      const externalRootScope = externalShareScopeSQL(targetShare, 'permissionExternalScope', { mapExternalRootToSelf: false })
      const selectUnion = {
        id: shares.id,
        alias: shares.alias,
        name: shares.name,
        enabled: shares.enabled,
        versionsEnabled: sql<boolean>`CASE WHEN ${shares.externalPath} IS NOT NULL
          THEN ${shares.versionsEnabled}
          ELSE COALESCE(${sourceSpace.versionsEnabled}, ${spaces.versionsEnabled}, ${users.versionsEnabled}, TRUE)
          END`.as('contextVersionsEnabled'),
        permissions: sharesMembers.permissions,
        fileRootPermissions: sql<string | null>`${spacesRoots.permissions}`.as('fileRootPermissions'),
        rootId: sql`${files.id}`.mapWith(files.id).as('rootId'),
        rootOwnerId: sql`${users.id}`.mapWith(users.id).as('rootOwnerId'),
        rootOwnerLogin: users.login,
        rootSpaceId: sql`${spaces.id}`.mapWith(spaces.id).as('rootSpaceId'),
        rootSpaceAlias: sql`${spaces.alias}`.as('rootSpaceAlias'),
        rootPath: sql`IF (${files.id} IS NOT NULL, ${filePathSQL(files)}, NULL)`.as('rootPath'),
        rootInTrash: files.inTrash,
        rootExternalPath: shares.externalPath,
        rootSpaceRootId: sql`IF (${spacesRoots.id} IS NULL, ${shareSpaceRoot.id}, ${spacesRoots.id})`.mapWith(spacesRoots.id).as('rootSpaceRootId'),
        rootSpaceRootExternalPath: sql`IF (${spacesRoots.externalPath} IS NULL,
                                           ${shareSpaceRoot.externalPath}, ${spacesRoots.externalPath})`.as('rootSpaceRootExternalPath')
      } satisfies SelectedFields
      const filters: SQL[] = [eq(shares.alias, sql.placeholder('shareAlias'))]
      const fromUser = this.fromUserQuery(selectUnion, filters).$dynamic()
      const fromGroups = this.fromGroupsQuery(selectUnion, filters).$dynamic()
      const fromAdminShares = this.fromAdminSharesQuery({ ...selectUnion, permissions: sql`${SHARE_ALL_OPERATIONS}` }, filters).$dynamic()
      for (const q of [fromUser, fromGroups, fromAdminShares]) {
        q.leftJoin(shareSpaceRoot, and(isNull(shares.externalPath), isNull(shares.fileId), eq(shareSpaceRoot.id, shares.spaceRootId)))
          .leftJoin(
            files,
            or(
              // in case of share child from a share with external path, child share should have an external path and a fileId
              and(isNotNull(shares.fileId), eq(files.id, shares.fileId)),
              and(isNull(shares.externalPath), isNotNull(shareSpaceRoot.fileId), eq(files.id, shareSpaceRoot.fileId))
            )
          )
          .leftJoin(
            spaces,
            and(
              isNull(shares.externalPath),
              or(
                and(isNotNull(files.spaceId), eq(spaces.id, files.spaceId)),
                and(isNotNull(shareSpaceRoot.spaceId), eq(spaces.id, shareSpaceRoot.spaceId))
              )
            )
          )
          .leftJoin(sourceSpace, and(isNull(shares.externalPath), eq(sourceSpace.id, shares.spaceId)))
          .leftJoin(spacesRoots, and(isNull(shares.externalPath), eq(spacesRoots.id, files.spaceExternalRootId)))
          .leftJoin(users, eq(users.id, files.ownerId))
      }
      const unionAlias = union(fromUser, fromGroups, fromAdminShares).as('union_alias')
      const select: any = {
        id: unionAlias.id,
        alias: unionAlias.alias,
        name: unionAlias.name,
        enabled: unionAlias.enabled,
        versionsEnabled: sql`COALESCE(${externalRootShare.versionsEnabled}, ${unionAlias.versionsEnabled})`.mapWith(Boolean),
        permissions: spaceGroupConcatPermissions(unionAlias.permissions),
        fileRootPermissions: unionAlias.fileRootPermissions,
        root: {
          id: unionAlias.rootId,
          owner: { id: unionAlias.rootOwnerId, login: unionAlias.rootOwnerLogin },
          file: {
            path: unionAlias.rootPath,
            inTrash: unionAlias.rootInTrash,
            space: { id: unionAlias.rootSpaceId, alias: unionAlias.rootSpaceAlias },
            root: { id: unionAlias.rootSpaceRootId, externalPath: unionAlias.rootSpaceRootExternalPath }
          },
          externalPath: unionAlias.rootExternalPath,
          externalParentShareId: externalRootScope.storageShareId
        }
      } satisfies Partial<Record<keyof ShareWithFileRootPermissions<SpaceEnv>, any>>
      this.sharePermissionsQuery = this.db
        .select(select)
        .from(unionAlias)
        .innerJoin(externalRootScope.table, eq(externalRootScope.targetShareId, unionAlias.id))
        .leftJoin(externalRootShare, eq(externalRootShare.id, externalRootScope.storageShareId))
        .groupBy(unionAlias.id)
        .limit(1)
        .prepare()
    }
    // `userId` is used in `fromUserQuery` and `fromGroupsQuery` function
    // `isAdmin` is used in `fromAdminSharesQuery` function
    const [result]: ShareWithFileRootPermissions<Partial<SpaceEnv>>[] = await this.sharePermissionsQuery.execute({
      userId: BigInt(userId),
      shareAlias,
      isAdmin
    })
    if (!result) return undefined

    const { fileRootPermissions, ...share } = result
    share.permissions = this.effectiveFilePermissions(share.permissions!, fileRootPermissions)
    return share
  }

  private effectiveFilePermissions(permissions: string, fileRootPermissions?: string | null): string {
    const grantedPermissions = uniquePermissions(permissions)
    // A move can place the file in an external root with stricter permissions than its stored grants.
    return fileRootPermissions == null ? grantedPermissions : intersectPermissions(grantedPermissions, fileRootPermissions)
  }

  @CacheDecorator(900, true)
  async childSharesCount(shareId: string): Promise<number> {
    return this.countChildShares(shareId)
  }

  private async countChildShares(shareId: string): Promise<number> {
    const childShare: any = alias(shares, 'childShare')
    const withChildren: any = sql`
      WITH RECURSIVE children (id, parentId) AS
                       (SELECT ${shares.id}, ${shares.parentId}
                        FROM ${shares}
                        WHERE ${shares.parentId} IS NOT NULL
                          AND ${shares.parentId} = ${BigInt(shareId)}
                        UNION
                        SELECT ${childShare.id}, cs.parentId
                        FROM ${shares} AS childShare
                               INNER JOIN children AS cs ON ${childShare.parentId} = cs.id)
      SELECT COUNT(children.id) as count
      FROM children
      GROUP BY parentId
    `
    const [r]: { count: number }[][] = (await this.db.execute(withChildren)) as MySqlQueryResult
    return r.length ? r[0].count : 0
  }

  async clearCacheIdentities(userIds?: string[]) {
    try {
      const keys =
        !userIds || userIds.includes('*')
          ? await this.cache.keys(this.cache.genSlugKey(this.constructor.name, this.shareIdentities.name, '*', '*'))
          : SharesQueries.shareIdentityCacheKeys(this.cache, userIds)
      if (keys.length) {
        this.logger.verbose({ tag: this.clearCacheIdentities.name, msg: `${JSON.stringify(keys)}` })
        await this.cache.mdel(keys)
      }
    } catch (e) {
      this.logger.error({ tag: this.clearCacheIdentities.name, msg: toErrorMessage(e) })
    }
  }

  async clearPersonalSpaceSharePermissions(userId: string): Promise<void> {
    try {
      const personalShares = await this.db
        .select({ alias: shares.alias })
        .from(shares)
        .innerJoin(files, eq(files.id, shares.fileId))
        .where(and(isNull(shares.externalPath), isNull(shares.spaceId), isNull(files.spaceId), eq(files.ownerId, userId)))
      await this.clearCachePermissionEntries(personalShares.map(({ alias }) => alias))
    } catch (e) {
      this.logger.warn({
        tag: this.clearPersonalSpaceSharePermissions.name,
        msg: `Unable to invalidate personal space share permissions for user (${userId}) : ${toErrorMessage(e)}`
      })
    }
  }

  async clearSpaceSharePermissions(spaceId: string): Promise<void> {
    // The source space controls versioning; the file can reside in a different space after a move.
    try {
      const spaceShares = await this.db
        .select({ alias: shares.alias })
        .from(shares)
        .leftJoin(spacesRoots, and(isNull(shares.fileId), eq(spacesRoots.id, shares.spaceRootId)))
        .leftJoin(files, eq(files.id, sql`COALESCE(${shares.fileId}, ${spacesRoots.fileId})`))
        .where(and(isNull(shares.externalPath), or(eq(shares.spaceId, spaceId), eq(files.spaceId, spaceId), eq(spacesRoots.spaceId, spaceId))))
      await this.clearCachePermissionEntries(spaceShares.map(({ alias }) => alias))
    } catch (e) {
      this.logger.warn({
        tag: this.clearSpaceSharePermissions.name,
        msg: `Unable to invalidate share permissions for space (${spaceId}) : ${toErrorMessage(e)}`
      })
    }
  }

  async childShareAliasesForInvalidation(shareId: string): Promise<string[]> {
    try {
      const sourceShares = sql`SELECT ${shares.id} FROM ${shares} WHERE ${shares.parentId} = ${BigInt(shareId)}`
      const [children]: { alias: string }[][] = (await this.db.execute(sql`
        ${this.shareBranchesCTE(sourceShares)}
        SELECT ${shares.alias}
        FROM children INNER JOIN ${shares} ON children.id = ${shares.id}
      `)) as MySqlQueryResult
      return children.map(({ alias }) => alias)
    } catch (e) {
      this.logger.warn({
        tag: this.childShareAliasesForInvalidation.name,
        msg: `Unable to find child shares for permission invalidation for share (${shareId}) : ${toErrorMessage(e)}`
      })
      return []
    }
  }

  async clearCachePermissions(shareAliases: string | Iterable<string>, userIds?: string[]): Promise<void> {
    await Promise.all([this.clearCacheIdentities(userIds), this.clearCachePermissionEntries(shareAliases, userIds)])
  }

  async clearCachePermissionEntries(shareAliases: string | Iterable<string>, userIds?: string[]): Promise<void> {
    // Permission and versioning changes can leave the list of accessible shares intact.
    const aliases = [...new Set(typeof shareAliases === 'string' ? [shareAliases] : shareAliases)]
    if (!aliases.length) return
    // Permission keys encode the alias between the user id and the admin flag.
    const aliasKeys = aliases.length > 1 ? new Set(aliases.map((alias) => this.cache.genSlugKey(alias))) : undefined
    try {
      const keys = await this.cachePermissionKeys(aliasKeys ? '*' : aliases[0], userIds)
      const matchingKeys = aliasKeys ? keys.filter((key) => aliasKeys.has(key.split(':', 4)[3])) : keys
      if (matchingKeys.length) {
        this.logger.verbose({ tag: this.clearCachePermissionEntries.name, msg: `Invalidating ${matchingKeys.length} permission entries` })
        await this.cache.mdel(matchingKeys)
      }
    } catch (e) {
      this.logger.error({ tag: this.clearCachePermissionEntries.name, msg: toErrorMessage(e) })
    }
  }

  private async cachePermissionKeys(shareAlias: string, userIds?: string[]): Promise<string[]> {
    if (userIds?.length === 0) return []

    const userKeys = new Set(userIds?.map((id) => this.cache.genSlugKey(id)))
    const userPattern = userIds && userKeys.size === 1 ? userIds[0] : '*'
    const keys = await this.cache.keys(this.cache.genSlugKey(this.constructor.name, this.permissions.name, userPattern, shareAlias, '*'))
    return userKeys.size > 1 && !userKeys.has('*') ? keys.filter((key) => userKeys.has(key.split(':', 3)[2])) : keys
  }

  shareExistsForAlias(alias: string, excludedShareId?: string) {
    return this.db.query.shares.findFirst({
      columns: { id: true },
      where: excludedShareId === undefined ? eq(shares.alias, alias) : and(eq(shares.alias, alias), ne(shares.id, excludedShareId))
    })
  }

  private fromUserQuery(select: Record<string, any>, filters: SQL[] = []) {
    const where: SQL[] = [eq(sharesMembers.userId, sql.placeholder('userId')), ...filters]
    return this.db
      .select(select)
      .from(sharesMembers)
      .innerJoin(shares, eq(sharesMembers.shareId, shares.id))
      .where(and(...where))
  }

  private fromGroupsQuery(select: Record<string, any>, filters: SQL[] = []) {
    const where: SQL[] = [eq(sharesMembers.groupId, usersGroups.groupId), ...filters]
    return this.db
      .select(select)
      .from(sharesMembers)
      .innerJoin(usersGroups, eq(usersGroups.userId, sql.placeholder('userId')))
      .innerJoin(shares, eq(sharesMembers.shareId, shares.id))
      .where(and(...where))
  }

  private fromAdminSharesQuery(select: Record<string, any>, filters: SQL[] = []) {
    const where: SQL[] = [eq(sql.placeholder('isAdmin'), sql`1`), isNull(shares.ownerId), ...filters]
    return this.db
      .select(select)
      .from(shares)
      .where(and(...where))
  }

  private shareFileSelect() {
    const shareRootFile = alias(files, 'shareRootFile')
    const parentShare = alias(shares, 'parentShare')
    const parentShareFile = alias(files, 'parentShareFile')
    const childShareFromRoot = alias(spacesRoots, 'childShareFromRoot')
    const selectedFilePath = filePathSQL(files)
    const shareRootFilePath = filePathSQL(shareRootFile)
    const parentShareFilePath = filePathSQL(parentShareFile)
    const relativeFilePathFromRoot = (rootFilePath: SQL<string>): SQL<string> =>
      sql`IF (
        ${and(childPathMatch(selectedFilePath, rootFilePath), sql`CHAR_LENGTH(${selectedFilePath}) > CHAR_LENGTH(${rootFilePath})`)},
        ${replacePathPrefix(selectedFilePath, sql`CONCAT(${rootFilePath}, '/')`, '')},
        ${selectedFilePath}
      )`
    const selectFile = {
      id: sql`IF (${shares.fileId} IS NULL AND ${shareRootFile.id} IS NOT NULL,
                  ${shareRootFile.id}, ${files.id})`
        .mapWith(files.id)
        .as('fileId'),
      ownerId: sql`IF (${shares.spaceId} IS NOT NULL,
                       NULL, ${files.ownerId})`
        .mapWith(files.ownerId)
        .as('fileOwnerId'),
      name: sql`IF (${shares.fileId} IS NULL AND ${spacesRoots.id} IS NOT NULL,
                    ${spacesRoots.name},
                    IF(${childShareFromRoot.id} IS NOT NULL
                           OR ${shares.fileId} = ${parentShare.fileId}, ${parentShare.name}, ${files.name}))`.as('fileName'),
      path: sql`IF (${shareRootFile.id} IS NOT NULL AND ${shares.fileId} IS NOT NULL,
                    ${relativeFilePathFromRoot(shareRootFilePath)},
                    IF(${parentShareFile.id} IS NOT NULL AND ${shares.fileId} IS NOT NULL,
                       IF(${parentShareFile.id} = ${shares.fileId}, '.',
                          ${relativeFilePathFromRoot(parentShareFilePath)}),
                       IF(${shares.fileId} IS NOT NULL, ${selectedFilePath}, '.')))`.as('filePath'),
      isDir: sql`IF (${shares.fileId} IS NULL AND ${shares.spaceRootId} IS NOT NULL,
                     ${shareRootFile.isDir}, ${files.isDir})`.as('fileIsDir'),
      inTrash: sql`IF (${shares.fileId} IS NULL AND ${shares.spaceRootId} IS NOT NULL,
                       ${shareRootFile.inTrash}, ${files.inTrash})`.as('fileInTrash'),
      mime: sql`IF (${shares.fileId} IS NULL AND ${shares.spaceRootId} IS NOT NULL,
                    ${shareRootFile.mime}, ${files.mime})`.as('fileMime'),
      space: {
        alias: spaces.alias,
        name: spaces.name,
        root: {
          alias: sql`IF (${shares.parentId} IS NULL, ${spacesRoots.alias}, NULL)`,
          name: sql`IF (${shares.parentId} IS NULL, ${spacesRoots.name}, NULL)`
        }
      }
    } satisfies Record<keyof Omit<FileSpace, 'permissions'>, any>
    // Sharing an anchor itself resolves its file through the root instead of shares.fileId.
    const fileExternalRootId = sql`CASE
      WHEN ${shares.externalPath} IS NOT NULL THEN NULL
      WHEN ${shares.fileId} IS NULL THEN ${shareRootFile.spaceExternalRootId}
      ELSE ${files.spaceExternalRootId}
    END`
    return [selectFile, shareRootFile, parentShare, parentShareFile, childShareFromRoot, shareMembers, fileExternalRootId] as const
  }

  private shareFileJoin(
    select: any,
    shareRootFile: any,
    parentShare: any,
    parentShareFile: any,
    childShareFromRoot: any,
    shareMembers: any
  ): MySqlSelectDynamic<any> {
    return this.db
      .select(select)
      .from(shares)
      .leftJoin(files, and(isNotNull(shares.fileId), eq(files.id, shares.fileId)))
      .leftJoin(spaces, and(isNull(shares.externalPath), isNull(shares.parentId), isNotNull(shares.spaceId), eq(spaces.id, shares.spaceId)))
      .leftJoin(
        spacesRoots,
        and(isNull(shares.externalPath), isNull(shares.parentId), isNotNull(shares.spaceRootId), eq(spacesRoots.id, shares.spaceRootId))
      )
      .leftJoin(
        childShareFromRoot,
        and(
          isNull(shares.externalPath),
          isNotNull(shares.parentId),
          isNull(shares.fileId),
          isNotNull(shares.spaceRootId),
          eq(childShareFromRoot.id, shares.spaceRootId)
        )
      )
      .leftJoin(
        shareRootFile,
        and(
          isNull(shares.externalPath),
          isNotNull(shares.spaceRootId),
          or(
            and(isNull(shares.parentId), eq(shareRootFile.id, spacesRoots.fileId)),
            and(isNotNull(shares.parentId), eq(shareRootFile.id, childShareFromRoot.fileId))
          )
        )
      )
      .leftJoin(parentShare, and(isNotNull(shares.parentId), eq(parentShare.id, shares.parentId)))
      .leftJoin(parentShareFile, and(isNotNull(shares.parentId), isNotNull(parentShare.fileId), eq(parentShareFile.id, parentShare.fileId)))
      .leftJoin(shareMembers, eq(shareMembers.shareId, shares.id))
      .$dynamic()
  }
}
