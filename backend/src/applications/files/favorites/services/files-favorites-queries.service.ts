import { Inject, Injectable } from '@nestjs/common'
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { alias, unionAll } from 'drizzle-orm/mysql-core'
import { DB_TOKEN_PROVIDER } from '../../../../infrastructure/database/constants.js'
import type { DBSchema } from '../../../../infrastructure/database/interfaces/database.interface.js'
import { concatDistinctObjectsInArray } from '../../../../infrastructure/database/utils.js'
import { fileHasCommentsSubquerySQL } from '../../../comments/schemas/comments.schema.js'
import { shares } from '../../../shares/schemas/shares.schema.js'
import { externalShareScopeSQL } from '../../../shares/utils/external-share-scope.sql.js'
import { SPACE_ALIAS, SPACE_REPOSITORY } from '../../../spaces/constants/spaces.js'
import { spacesRoots } from '../../../spaces/schemas/spaces-roots.schema.js'
import { spaces } from '../../../spaces/schemas/spaces.schema.js'
import { syncClients } from '../../../sync/schemas/sync-clients.schema.js'
import { syncPaths } from '../../../sync/schemas/sync-paths.schema.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import type { FileFavorite, FileFavoriteLocation, FileFavoriteRepository } from '../schemas/file-favorite.interface.js'
import { filesFavorites } from '../schemas/files-favorites.schema.js'
import { childPathMatch, filePathSQL, files, replacePathPrefix } from '../../core/schemas/files.schema.js'

@Injectable()
export class FilesFavoritesQueries {
  constructor(@Inject(DB_TOKEN_PROVIDER) private readonly db: Pick<DBSchema, 'select' | 'insert' | 'delete'>) {}

  getFavoritesFromUser(userId: string, withPersonal: boolean, withSyncs: boolean): Promise<FileFavorite[]> {
    const isPersonal = sql`${+withPersonal} = 1 AND ${files.ownerId} <=> ${BigInt(userId)}`
    const q = this.db
      .select({
        fileId: filesFavorites.fileId,
        createdAt: filesFavorites.createdAt,
        isDisabled: sql<boolean>`NOT (${isPersonal})`.mapWith(Boolean),
        id: files.id,
        path: sql<string>`
          IF (${isPersonal},
            CONCAT_WS('/',
              IF (${files.inTrash} = 0, ${SPACE_REPOSITORY.FILES}, ${SPACE_REPOSITORY.TRASH}),
              ${SPACE_ALIAS.PERSONAL},
              IF (${files.path} = '.', NULL, ${files.path})
            ),
            ${files.path}
          )
        `.as('path'),
        name: files.name,
        isDir: files.isDir,
        inTrash: files.inTrash,
        mime: files.mime,
        size: files.size,
        mtime: files.mtime,
        ctime: files.ctime,
        spaces: concatDistinctObjectsInArray(spaces.id, { id: sql`CAST(${spaces.id} AS CHAR)`, alias: spaces.alias, name: spaces.name }),
        shares: concatDistinctObjectsInArray(shares.id, {
          id: sql`CAST(${shares.id} AS CHAR)`,
          alias: shares.alias,
          name: shares.name,
          type: shares.type
        }),
        ...(withSyncs && {
          syncs: concatDistinctObjectsInArray(syncPaths.id, {
            id: sql`CAST(${syncPaths.id} AS CHAR)`,
            clientId: syncClients.id,
            clientName: sql`JSON_VALUE(${syncClients.info}, '$.node')`
          })
        }),
        hasComments: sql`${fileHasCommentsSubquerySQL(files.id)}`.mapWith(Boolean),
        repository: sql<FileFavoriteRepository>`IF (${isPersonal}, ${SPACE_ALIAS.PERSONAL}, NULL)`.as('repository'),
        displayRootName: sql<string>`NULL`.as('displayRootName'),
        targetPath: sql<string | null>`
          IF (${isPersonal},
            CONCAT_WS('/',
              IF (${files.inTrash} = 0, ${SPACE_REPOSITORY.FILES}, ${SPACE_REPOSITORY.TRASH}),
              ${SPACE_ALIAS.PERSONAL},
              ${filePathSQL(files)}
            ),
            NULL
          )
        `.as('targetPath')
      } satisfies { [K in keyof FileFavorite]: any })
      .from(filesFavorites)
      .innerJoin(files, eq(files.id, filesFavorites.fileId))
      .leftJoin(spacesRoots, and(isPersonal, eq(spacesRoots.fileId, files.id)))
      .leftJoin(spaces, eq(spaces.id, spacesRoots.spaceId))
      .leftJoin(shares, and(eq(shares.ownerId, userId), eq(shares.fileId, files.id), isNull(shares.parentId)))
    if (withSyncs) {
      q.leftJoin(syncClients, eq(syncClients.ownerId, userId))
      q.leftJoin(syncPaths, and(eq(syncPaths.clientId, syncClients.id), eq(syncPaths.fileId, files.id)))
    }
    return q
      .where(eq(filesFavorites.userId, userId))
      .groupBy(files.id, filesFavorites.createdAt)
      .orderBy(desc(filesFavorites.createdAt), desc(filesFavorites.fileId)) as Promise<FileFavorite[]>
  }

  getFavoriteLocationsFromSpaces(userId: string, spaceIds: string[], withTrash: boolean): Promise<FileFavoriteLocation[]> {
    if (!spaceIds.length) return Promise.resolve([])
    const directSpaceRoot: any = alias(spacesRoots, 'favoriteDirectSpaceRoot')
    const anchoredSpaceRoot: any = alias(spacesRoots, 'favoriteAnchoredSpaceRoot')
    const spaceRootFile: any = alias(files, 'favoriteSpaceRootFile')
    const spaceRootFilePath = filePathSQL(spaceRootFile)
    const fileFromSpaceRoot = or(
      eq(files.id, spaceRootFile.id),
      and(
        eq(spaceRootFile.isDir, true),
        // A file moved to trash leaves the storage scope of its former anchored root.
        eq(files.inTrash, spaceRootFile.inTrash),
        sql`${files.spaceId} <=> ${spaceRootFile.spaceId}`,
        sql`${files.ownerId} <=> ${spaceRootFile.ownerId}`,
        sql`${files.spaceExternalRootId} <=> ${spaceRootFile.spaceExternalRootId}`,
        sql`${files.shareExternalId} <=> ${spaceRootFile.shareExternalId}`,
        childPathMatch(files.path, spaceRootFilePath)
      )
    )
    const directFiles = this.db
      .select({
        fileId: files.id,
        repository: sql<FileFavoriteRepository>`${FILE_REPOSITORY.SPACE}`.as('repository'),
        path: sql<string>`
          CONCAT_WS('/',
            IF (${files.inTrash} = 0, ${SPACE_REPOSITORY.FILES}, ${SPACE_REPOSITORY.TRASH}),
            ${spaces.alias},
            IF (${files.spaceExternalRootId} IS NULL, NULL, ${directSpaceRoot.alias}),
            IF (${files.path} = '.', NULL, ${files.path})
          )
        `.as('path'),
        name: sql<string>`${files.name}`.as('name'),
        displayRootName: sql<string>`${spaces.name}`.as('displayRootName'),
        targetPath: sql<string>`
          CONCAT_WS('/',
            IF (${files.inTrash} = 0, ${SPACE_REPOSITORY.FILES}, ${SPACE_REPOSITORY.TRASH}),
            ${spaces.alias},
            IF (${files.spaceExternalRootId} IS NULL, NULL, ${directSpaceRoot.alias}),
            ${filePathSQL(files)}
          )
        `.as('targetPath'),
        contextId: sql`${spaces.id}`.mapWith(spaces.id).as('contextId'),
        rootId: sql`0`.mapWith(spacesRoots.id).as('rootId')
      } satisfies Record<keyof FileFavoriteLocation, any>)
      .from(filesFavorites)
      .innerJoin(files, eq(files.id, filesFavorites.fileId))
      .innerJoin(spaces, and(eq(spaces.id, files.spaceId), inArray(spaces.id, spaceIds), eq(spaces.enabled, true)))
      .leftJoin(directSpaceRoot, eq(directSpaceRoot.id, files.spaceExternalRootId))
      .where(and(eq(filesFavorites.userId, userId), withTrash ? undefined : eq(files.inTrash, false)))
    const anchoredFiles = this.db
      .select({
        fileId: files.id,
        repository: sql<FileFavoriteRepository>`${FILE_REPOSITORY.SPACE}`.as('repository'),
        path: sql<string>`
          CONCAT_WS('/',
            ${SPACE_REPOSITORY.FILES},
            ${spaces.alias},
            IF (
              ${files.id} = ${spaceRootFile.id},
              NULL,
              ${replacePathPrefix(files.path, spaceRootFilePath, anchoredSpaceRoot.alias)}
            )
          )
        `.as('path'),
        name: sql<string>`IF (${files.id} = ${spaceRootFile.id}, ${anchoredSpaceRoot.name}, ${files.name})`.as('name'),
        displayRootName: sql<string>`${spaces.name}`.as('displayRootName'),
        targetPath: sql<string>`
          CONCAT_WS('/',
            ${SPACE_REPOSITORY.FILES},
            ${spaces.alias},
            ${replacePathPrefix(filePathSQL(files), spaceRootFilePath, anchoredSpaceRoot.alias)}
          )
        `.as('targetPath'),
        contextId: sql`${spaces.id}`.mapWith(spaces.id).as('contextId'),
        rootId: sql`${anchoredSpaceRoot.id}`.mapWith(spacesRoots.id).as('rootId')
      } satisfies Record<keyof FileFavoriteLocation, any>)
      .from(filesFavorites)
      .innerJoin(files, eq(files.id, filesFavorites.fileId))
      .innerJoin(spaceRootFile, fileFromSpaceRoot)
      .innerJoin(anchoredSpaceRoot, eq(anchoredSpaceRoot.fileId, spaceRootFile.id))
      .innerJoin(spaces, and(eq(spaces.id, anchoredSpaceRoot.spaceId), inArray(spaces.id, spaceIds), eq(spaces.enabled, true)))
      .where(eq(filesFavorites.userId, userId))
    return unionAll(directFiles, anchoredFiles)
  }

  getFavoriteLocationsFromShares(userId: string, shareIds: string[]): Promise<FileFavoriteLocation[]> {
    if (!shareIds.length) return Promise.resolve([])
    const directShareRootFile: any = alias(files, 'favoriteDirectShareRootFile')
    const directShareSpaceRoot: any = alias(spacesRoots, 'favoriteDirectShareSpaceRoot')
    const spaceShareRootFile: any = alias(files, 'favoriteSpaceShareRootFile')
    const spaceShareRoot: any = alias(spacesRoots, 'favoriteSpaceShareRoot')
    const externalShareSpaceRoot: any = alias(spacesRoots, 'favoriteExternalShareSpaceRoot')
    const externalSpaceRoot: any = alias(spacesRoots, 'favoriteExternalSpaceRoot')
    const fileFromRoot = (rootFile: any) => {
      const rootFilePath = filePathSQL(rootFile)
      return or(
        eq(files.id, rootFile.id),
        and(
          eq(rootFile.isDir, true),
          // A file moved to trash leaves the storage scope of its former share root.
          eq(files.inTrash, rootFile.inTrash),
          sql`${files.spaceId} <=> ${rootFile.spaceId}`,
          sql`${files.ownerId} <=> ${rootFile.ownerId}`,
          sql`${files.spaceExternalRootId} <=> ${rootFile.spaceExternalRootId}`,
          sql`${files.shareExternalId} <=> ${rootFile.shareExternalId}`,
          childPathMatch(files.path, rootFilePath)
        )
      )
    }
    const rootLocationSelect = (rootFile: any, spaceRoot: any) => {
      const rootFilePath = filePathSQL(rootFile)
      return {
        fileId: files.id,
        repository: sql<FileFavoriteRepository>`${FILE_REPOSITORY.SHARE}`.as('repository'),
        path: sql<string>`
          CONCAT_WS('/', ${SPACE_REPOSITORY.SHARES},
            IF (
              ${files.id} = ${rootFile.id},
              NULL,
              ${replacePathPrefix(files.path, rootFilePath, shares.alias)}
            )
          )
        `.as('path'),
        name: sql<string>`IF (${files.id} = ${rootFile.id}, ${shares.name}, ${files.name})`.as('name'),
        displayRootName: sql<string>`${shares.name}`.as('displayRootName'),
        targetPath: sql<string>`
          CONCAT_WS('/',
            ${SPACE_REPOSITORY.SHARES},
            ${replacePathPrefix(filePathSQL(files), rootFilePath, shares.alias)}
          )
        `.as('targetPath'),
        contextId: sql`${shares.id}`.mapWith(shares.id).as('contextId'),
        rootId: sql`COALESCE(${spaceRoot.id}, 0)`.mapWith(spacesRoots.id).as('rootId')
      } satisfies Record<keyof FileFavoriteLocation, any>
    }
    const externalLocationSelect = (spaceRoot: any) =>
      ({
        fileId: files.id,
        repository: sql<FileFavoriteRepository>`${FILE_REPOSITORY.SHARE}`.as('repository'),
        path: sql<string>`
          CONCAT_WS('/',
            ${SPACE_REPOSITORY.SHARES},
            ${shares.alias},
            IF (${files.path} = '.', NULL, ${files.path})
          )
        `.as('path'),
        name: sql<string>`${files.name}`.as('name'),
        displayRootName: sql<string>`${shares.name}`.as('displayRootName'),
        targetPath: sql<string>`
          CONCAT_WS('/',
            ${SPACE_REPOSITORY.SHARES},
            ${shares.alias},
            ${filePathSQL(files)}
          )
        `.as('targetPath'),
        contextId: sql`${shares.id}`.mapWith(shares.id).as('contextId'),
        rootId: sql`COALESCE(${spaceRoot.id}, 0)`.mapWith(spacesRoots.id).as('rootId')
      }) satisfies Record<keyof FileFavoriteLocation, any>
    const externalShareTargets = this.db
      .select({ id: shares.id, parentId: shares.parentId, externalPath: shares.externalPath })
      .from(shares)
      .where(and(isNull(shares.fileId), isNotNull(shares.externalPath), inArray(shares.id, shareIds), eq(shares.enabled, true)))
    const externalShareScope = externalShareScopeSQL(externalShareTargets, 'favoriteExternalShareScope', {
      oneTargetPerStorage: true
    })
    const directShareFiles = this.db
      .select(rootLocationSelect(directShareRootFile, directShareSpaceRoot))
      .from(filesFavorites)
      .innerJoin(files, eq(files.id, filesFavorites.fileId))
      .innerJoin(directShareRootFile, fileFromRoot(directShareRootFile))
      .innerJoin(shares, and(eq(shares.fileId, directShareRootFile.id), inArray(shares.id, shareIds), eq(shares.enabled, true)))
      .leftJoin(directShareSpaceRoot, eq(directShareSpaceRoot.id, shares.spaceRootId))
      .where(eq(filesFavorites.userId, userId))
    const spaceRootShareFiles = this.db
      .select(rootLocationSelect(spaceShareRootFile, spaceShareRoot))
      .from(filesFavorites)
      .innerJoin(files, eq(files.id, filesFavorites.fileId))
      .innerJoin(spaceShareRootFile, fileFromRoot(spaceShareRootFile))
      .innerJoin(spaceShareRoot, eq(spaceShareRoot.fileId, spaceShareRootFile.id))
      .innerJoin(
        shares,
        and(isNull(shares.fileId), eq(shares.spaceRootId, spaceShareRoot.id), inArray(shares.id, shareIds), eq(shares.enabled, true))
      )
      .where(eq(filesFavorites.userId, userId))
    const externalShareFiles = this.db
      .select(externalLocationSelect(externalShareSpaceRoot))
      .from(filesFavorites)
      .innerJoin(files, eq(files.id, filesFavorites.fileId))
      .innerJoin(externalShareScope.table, eq(externalShareScope.storageShareId, files.shareExternalId))
      .innerJoin(shares, eq(shares.id, externalShareScope.targetShareId))
      .leftJoin(externalShareSpaceRoot, eq(externalShareSpaceRoot.id, shares.spaceRootId))
      .where(and(eq(filesFavorites.userId, userId), isNull(externalShareSpaceRoot.fileId)))
    const externalSpaceRootFiles = this.db
      .select(externalLocationSelect(externalSpaceRoot))
      .from(filesFavorites)
      .innerJoin(files, eq(files.id, filesFavorites.fileId))
      .innerJoin(
        externalSpaceRoot,
        and(
          eq(externalSpaceRoot.id, files.spaceExternalRootId),
          eq(externalSpaceRoot.spaceId, files.spaceId),
          isNull(externalSpaceRoot.fileId),
          isNotNull(externalSpaceRoot.externalPath)
        )
      )
      .innerJoin(
        shares,
        and(isNull(shares.fileId), eq(shares.spaceRootId, externalSpaceRoot.id), inArray(shares.id, shareIds), eq(shares.enabled, true))
      )
      .where(eq(filesFavorites.userId, userId))
    return unionAll(directShareFiles, spaceRootShareFiles, externalShareFiles, externalSpaceRootFiles)
  }

  async addFavorite(userId: string, fileId: string): Promise<void> {
    await this.db.insert(filesFavorites).values({ userId, fileId }).onDuplicateKeyUpdate({ set: { fileId } })
  }

  async removeFavorite(userId: string, fileId: string): Promise<void> {
    await this.db
      .delete(filesFavorites)
      .where(and(eq(filesFavorites.userId, userId), eq(filesFavorites.fileId, fileId)))
      .limit(1)
  }
}
