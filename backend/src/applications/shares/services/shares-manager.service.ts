import { HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common'
import path from 'node:path'
import { ACTION } from '../../../common/constants.js'
import { toErrorMessage } from '../../../common/errors.js'
import {
  anonymizePassword,
  convertDiffUpdate,
  diffCollection,
  differencePermissions,
  generateShortUUID,
  hashPassword
} from '../../../common/functions.js'
import type { Entries } from '../../../common/interfaces.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import type { DBSchema, DBTransaction } from '../../../infrastructure/database/interfaces/database.interface.js'
import { createSlug, intersectPermissions, InvalidSlugError, isProvisionalId } from '../../../common/shared.js'
import type { FileDBProps } from '../../files/core/interfaces/file-db-props.interface.js'
import type { FileProps } from '../../files/core/interfaces/file-props.interface.js'
import { FileError } from '../../files/core/models/file-error.js'
import { checkExternalPath, getProps, isPathExists, isPathInside, removeFiles } from '../../files/core/utils/files.js'
import { LINK_TYPE } from '../../links/constants/links.js'
import type { CreateOrUpdateLinkDto } from '../../links/dto/create-or-update-link.dto.js'
import type { LinkGuest } from '../../links/interfaces/link-guest.interface.js'
import type { Link } from '../../links/schemas/link.interface.js'
import { LinksQueries } from '../../links/services/links-queries.service.js'
import { NOTIFICATION_APP, NOTIFICATION_APP_EVENT } from '../../notifications/constants/notifications.js'
import type { NotificationContent, NotificationOptions } from '../../notifications/interfaces/notification-properties.interface.js'
import type { UserMailNotification } from '../../notifications/interfaces/user-mail-notification.interface.js'
import { NotificationsManager } from '../../notifications/services/notifications-manager.service.js'
import { SPACE_OPERATION, SPACE_PERMS_SEP, SPACE_REPOSITORY, SPACE_ROLE } from '../../spaces/constants/spaces.js'
import type { SpaceMemberDto } from '../../spaces/dto/create-or-update-space.dto.js'
import type { SpaceMemberPermissionChanges, SpaceRootPermissionUpdate } from '../../spaces/interfaces/space-diff.interface.js'
import { SpaceEnv } from '../../spaces/models/space-env.model.js'
import type { SpaceProps } from '../../spaces/models/space-props.model.js'
import { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import { createUniqueAlias } from '../../spaces/utils/alias.js'
import { realPathFromSpace } from '../../spaces/utils/paths.js'
import { havePermission, haveSpacePermission, removePermissions } from '../../spaces/utils/permissions.js'
import { MEMBER_TYPE } from '../../users/constants/member.js'
import { GUEST_PERMISSION, USER_NOTIFICATION, USER_ROLE } from '../../users/constants/user.js'
import type { CreateUserDto } from '../../users/dto/create-or-update-user.dto.js'
import { UserModel } from '../../users/models/user.model.js'
import type { UserGroup } from '../../users/schemas/user-group.interface.js'
import type { User } from '../../users/schemas/user.interface.js'
import { UsersQueries } from '../../users/services/users-queries.service.js'
import { SHARE_ALL_OPERATIONS, SHARE_TYPE } from '../constants/shares.js'
import { type ShareMemberDto, shareMemberSchema, type ValidatedCreateOrUpdateShareDto } from '../dto/create-or-update-share.dto.js'
import type { AdminExternalShare } from '../interfaces/admin-external-share.interface.js'
import type { ShareChildMember, ShareDeletionNotifications, ShareDeletionRow } from '../interfaces/share-child.interface.js'
import type { ShareEnv } from '../interfaces/share-env.interface.js'
import type { ShareFile } from '../interfaces/share-file.interface.js'
import type { ShareLink } from '../interfaces/share-link.interface.js'
import type {
  MemberPermissionContext,
  ShareMemberGrant,
  SharePermissionTransaction,
  ShareWithFileRootPermissions,
  UpdateMembersResult
} from '../interfaces/share-permissions.interface.js'
import type { ShareIdentity } from '../interfaces/share-identity.interface.js'
import type { ShareProps } from '../interfaces/share-props.interface.js'
import type { ShareChild } from '../models/share-child.model.js'
import type { ShareMembers } from '../schemas/share-members.interface.js'
import type { Share } from '../schemas/share.interface.js'
import { savedMembersForPropagation } from '../utils/share-members.js'
import { SharesQueries } from './shares-queries.service.js'
import { FilesQuotaManager } from '../../files/quota/services/files-quota-manager.service.js'
import { FILE_REPOSITORY } from '../../files/core/constants/operations.js'

@Injectable()
export class SharesManager {
  private readonly logger = new Logger(SharesManager.name)

  constructor(
    private readonly notificationsManager: NotificationsManager,
    private readonly filesQuotaManager: FilesQuotaManager,
    private readonly sharesQueries: SharesQueries,
    private readonly spacesQueries: SpacesQueries,
    private readonly usersQueries: UsersQueries,
    private readonly linksQueries: LinksQueries,
    @Inject(DB_TOKEN_PROVIDER) private readonly db: DBSchema
  ) {}

  async inPermissionTransaction<T>(work: (transaction: SharePermissionTransaction) => Promise<T>): Promise<T> {
    const afterCommit: SharePermissionTransaction['afterCommit'] = []
    const shareCache: SharePermissionTransaction['shareCache'] = { aliases: new Set(), identities: false }
    const result = await this.db.transaction((tx) => work({ tx, shareCache, afterCommit }))
    // Invalidate all affected branches together before running post-commit effects.
    await Promise.all([
      shareCache.aliases.size > 0 && this.sharesQueries.clearCachePermissionEntries(shareCache.aliases),
      shareCache.identities && this.sharesQueries.clearCacheIdentities()
    ])
    await Promise.all(afterCommit.map((effect) => effect()))
    return result
  }

  permissions(user: UserModel, spaceAlias: string) {
    return this.sharesQueries.permissions(user.id, spaceAlias, +user.isAdmin)
  }

  listShares(user: UserModel): Promise<ShareFile[]> {
    return this.sharesQueries.listShares(user)
  }

  listExternalSharesAsAdmin(): Promise<AdminExternalShare[]> {
    return this.sharesQueries.listExternalSharesAsAdmin()
  }

  listSpaceShares(spaceId: string): Promise<ShareChild[]> {
    return this.sharesQueries.listSpaceShares(spaceId)
  }

  clearSpaceSharePermissions(spaceId: string): Promise<void> {
    return this.sharesQueries.clearSpaceSharePermissions(spaceId)
  }

  listChildShares(user: UserModel, shareId: string): Promise<ShareChild[]> {
    return this.sharesQueries.listChildShares(user.id, shareId, +user.isAdmin)
  }

  async setAllowedPermissions(user: UserModel, share: ShareWithFileRootPermissions<ShareProps | ShareLink>, asAdmin = false) {
    // When editing on the owner's behalf, cap member and link grants using the owner's access.
    if (share.file?.ownerId === user.id || (share.externalPath && user.isAdmin)) {
      // current user is the file owner (personal space case)
      share.file.permissions = SHARE_ALL_OPERATIONS
    } else if (share.file?.space?.alias) {
      share.file.ownerId = null
      // retrieve space permissions (cached query)
      const userId = asAdmin ? share.ownerId : user.id
      const spacePermissions = await this.spacesQueries.permissions(userId!, share.file.space.alias, share.file.space.root?.alias)
      if (!spacePermissions) {
        this.logger.warn({ tag: this.setAllowedPermissions.name, msg: `missing space permissions : ${JSON.stringify(share)}` })
        throw new HttpException('Space not found', HttpStatus.NOT_FOUND)
      }
      // compute permissions
      const spaceEnv = new SpaceEnv(spacePermissions)
      spaceEnv.setPermissions(true)
      share.file.permissions = spaceEnv.envPermissions
    } else if (share.parent?.alias) {
      // retrieve parent share permissions (cached query)
      // use current the user permissions on the share or the share owner permissions if we request the share as admin
      const userId = asAdmin ? share.ownerId : user.id
      const sharePermissions = await this.sharesQueries.permissions(userId!, share.parent.alias, +user.isAdmin)
      if (!sharePermissions) {
        this.logger.warn({ tag: this.setAllowedPermissions.name, msg: `missing share permissions : ${JSON.stringify(share)}` })
        throw new HttpException('Share not found', HttpStatus.NOT_FOUND)
      }
      share.file.permissions = sharePermissions.permissions
    } else {
      this.logger.error({ tag: this.setAllowedPermissions.name, msg: `case not handled ${JSON.stringify(share)}` })
      throw new HttpException('Missing information', HttpStatus.BAD_REQUEST)
    }
    // A moved file can be subject to a different root's restrictions while keeping its original delegation.
    if (share.fileRootPermissions != null) {
      share.file.permissions = intersectPermissions(share.file.permissions ?? '', share.fileRootPermissions)
    }
    delete share.fileRootPermissions
  }

  async getShareWithMembers(user: UserModel, shareId: string, asAdmin = false): Promise<ShareProps> {
    // asAdmin: true if the user is the owner of the parent share or if the share is requested from the administration
    const share = await this.sharesQueries.getShareWithMembers(user, shareId, asAdmin)
    if (!share) {
      throw new HttpException('Unauthorized', HttpStatus.FORBIDDEN)
    }
    await this.setAllowedPermissions(user, share, asAdmin)
    return share
  }

  async createShare(user: UserModel, createOrUpdateShareDto: ValidatedCreateOrUpdateShareDto): Promise<ShareProps> {
    const share: Partial<Share> = {
      name: createOrUpdateShareDto.name,
      alias: await this.uniqueShareAlias(createOrUpdateShareDto.name),
      description: createOrUpdateShareDto.description,
      externalPath: createOrUpdateShareDto.externalPath,
      enabled: createOrUpdateShareDto.enabled ?? undefined,
      storageQuota: createOrUpdateShareDto.storageQuota,
      storageIndexing: createOrUpdateShareDto.storageIndexing ?? undefined,
      disabledAt: createOrUpdateShareDto.enabled ? null : new Date(),
      type: createOrUpdateShareDto.type || SHARE_TYPE.COMMON
    }
    if (share.externalPath) {
      /* EXTERNAL PATH CASE */
      if (!user.isAdmin) {
        throw new HttpException('Unauthorized', HttpStatus.FORBIDDEN)
      }
      try {
        await checkExternalPath(share.externalPath)
      } catch (e) {
        throw new HttpException(toErrorMessage(e), e instanceof FileError ? e.httpCode : HttpStatus.INTERNAL_SERVER_ERROR)
      }
      share.ownerId = null
      share.versionsEnabled = createOrUpdateShareDto.versionsEnabled
    } else {
      /* SPACES CASE */
      share.externalPath = null
      share.ownerId = user.id
      const selectedFileId = createOrUpdateShareDto.file!.id
      if (createOrUpdateShareDto.file!.ownerId) {
        /* PERSONAL SPACE CASE */
        // check file
        if (createOrUpdateShareDto.file!.ownerId === user.id && selectedFileId != null && !isProvisionalId(selectedFileId)) {
          // When a user shares a root space they own, it is recommended to create the share from their personal space.
          // `file.path` come from a root space with a custom name (invalid in the personal space context); if so, retrieve the original path.
          const f = await this.spacesQueries.getUserFile(user.id, selectedFileId)
          if (f) createOrUpdateShareDto.file!.path = f.path
        }
        const realPath = path.join(user.filesPath, createOrUpdateShareDto.file!.path)
        if (!(await isPathExists(realPath))) {
          this.logger.warn({ tag: this.createShare.name, msg: `location does not exist : ${realPath}` })
          throw new HttpException('The location does not exist', HttpStatus.NOT_FOUND)
        }
        const fileProps: FileProps = { ...(await getProps(realPath, createOrUpdateShareDto.file!.path)), id: selectedFileId ?? undefined }
        share.fileId = await this.spacesQueries.getOrCreateUserFile(user.id, fileProps)
      } else if (createOrUpdateShareDto.file!.space?.alias) {
        /* SPACE CASE */
        const rootAlias = createOrUpdateShareDto.file!.space.root?.alias || null
        const spacePermissions = await this.spacesQueries.permissions(user.id, createOrUpdateShareDto.file!.space.alias, rootAlias)
        if (!spacePermissions) {
          throw new HttpException('Space not found', HttpStatus.NOT_FOUND)
        }
        // compute space permissions
        const space: SpaceEnv = new SpaceEnv(spacePermissions)
        space.setPermissions(true)
        if (!havePermission(space.envPermissions, SPACE_OPERATION.SHARE_OUTSIDE)) {
          this.logger.warn({
            tag: this.createShare.name,
            msg: `is not allowed to share outside of : *${space.alias}* (${space.id})`
          })
          throw new HttpException('You are not allowed to do this action', HttpStatus.FORBIDDEN)
        }
        if (!space.enabled) {
          throw new HttpException('Space is disabled', HttpStatus.FORBIDDEN)
        }
        // intersect space permissions for members
        for (const m of createOrUpdateShareDto.members) {
          m.permissions = intersectPermissions(space.envPermissions, m.permissions ?? '')
        }
        // intersect space permissions for links
        for (const l of createOrUpdateShareDto.links) {
          l.permissions = intersectPermissions(space.envPermissions, l.permissions ?? '')
        }
        // check file
        try {
          space.setPaths(user, rootAlias, createOrUpdateShareDto.file!.path.split('/').slice(space.getSpaceRootId() ? 1 : 0))
        } catch (e) {
          if (e instanceof FileError) {
            throw new HttpException(e.message, e.httpCode)
          }
          throw new HttpException(toErrorMessage(e), HttpStatus.BAD_REQUEST)
        }
        if (!(await isPathExists(space.realPath))) {
          this.logger.warn({ tag: this.createShare.name, msg: `space location does not exist : *${space.alias}* (${space.id}) : ${space.realPath}` })
          throw new HttpException('The location does not exist', HttpStatus.NOT_FOUND)
        }
        share.spaceId = space.id
        share.spaceRootId = space.getSpaceRootId()
        // define share.fileId
        // if the file is the same as the space root, ignores share.fileId and only uses spaceId and spaceRootId
        const isExternalSpaceRoot =
          isProvisionalId(selectedFileId) &&
          createOrUpdateShareDto.file?.path === createOrUpdateShareDto.file?.space?.root?.alias &&
          createOrUpdateShareDto.file?.space?.root?.alias === spacePermissions.root?.alias &&
          createOrUpdateShareDto.file?.space?.root?.name === spacePermissions.root?.name
        const isSpaceRoot = selectedFileId != null && selectedFileId === spacePermissions.root?.file?.id
        if (!isSpaceRoot && !isExternalSpaceRoot) {
          const fileProps = await getProps(space.realPath, space.dbFile.path)
          // get or create file id
          share.fileId = await this.spacesQueries.getOrCreateSpaceFile(selectedFileId!, fileProps, space.dbFile, {
            rejectIdMismatch: true
          })
        }
      } else {
        // unexpected case
        throw new HttpException('Missing information', HttpStatus.BAD_REQUEST)
      }
    }
    // create share
    share.id = await this.sharesQueries.createShare(share)
    // check and update members
    await this.createOrUpdateLinksAsMembers(user, share as ShareIdentity, LINK_TYPE.SHARE, createOrUpdateShareDto.links)
    await this.updateMembers(user, share as ShareIdentity, [], createOrUpdateShareDto.members)
    return this.getShareWithMembers(user, share.id)
  }

  async updateShare(user: UserModel, shareId: string, createOrUpdateShareDto: ValidatedCreateOrUpdateShareDto, asAdmin = false): Promise<ShareProps> {
    // asAdmin: true if the user is the owner of the parent share or if the share is requested from the administration
    const share: ShareProps = await this.getShareWithMembers(user, shareId, asAdmin)
    // check and update share info
    const shareDiffProps: Partial<ShareProps> = { modifiedAt: new Date() }
    const props = ['name', 'description', 'enabled', 'storageQuota', 'storageIndexing', 'versionsEnabled'] as const
    for (const prop of props) {
      if (createOrUpdateShareDto[prop] !== share[prop]) {
        if (prop === 'name') {
          shareDiffProps.alias = await this.uniqueShareAlias(createOrUpdateShareDto[prop]!, shareId)
        } else if (prop === 'enabled') {
          shareDiffProps.disabledAt = createOrUpdateShareDto[prop] ? null : new Date()
        } else if (prop === 'versionsEnabled') {
          if (createOrUpdateShareDto[prop] === undefined || !share.externalPath || share.parent?.id) continue
        }
        ;(shareDiffProps as Record<string, unknown>)[prop] = createOrUpdateShareDto[prop]
      }
    }
    // update in db
    if (!(await this.sharesQueries.updateShare(shareId, shareDiffProps))) {
      throw new HttpException('Unable to update share', HttpStatus.INTERNAL_SERVER_ERROR)
    }
    if (shareDiffProps.versionsEnabled !== undefined || shareDiffProps.enabled !== undefined || shareDiffProps.alias !== undefined) {
      const aliases = [share.alias]
      if (shareDiffProps.alias !== undefined) aliases.push(shareDiffProps.alias)
      if (shareDiffProps.versionsEnabled !== undefined) {
        aliases.push(...(await this.sharesQueries.childShareAliasesForInvalidation(shareId)))
      }
      if (shareDiffProps.alias !== undefined) {
        await this.sharesQueries.clearCachePermissions(aliases)
      } else {
        await this.sharesQueries.clearCachePermissionEntries(aliases)
      }
    }
    // update quota in cache
    if ('storageQuota' in shareDiffProps) {
      await this.filesQuotaManager.updateStorageQuota(shareId, FILE_REPOSITORY.SHARE, shareDiffProps.storageQuota as number | null)
    }
    // intersect share permissions for members
    for (const m of createOrUpdateShareDto.members) {
      m.permissions = intersectPermissions(share.file.permissions!, m.permissions ?? '')
    }
    // intersect share permissions for links before creating new ones
    for (const l of createOrUpdateShareDto.links) {
      l.permissions = intersectPermissions(share.file.permissions!, l.permissions ?? '')
    }
    // check & update members
    const linkMembers: ShareMemberDto[] = await this.createOrUpdateLinksAsMembers(user, share, LINK_TYPE.SHARE, createOrUpdateShareDto.links)
    await this.updateMembers(user, { ...share, alias: shareDiffProps.alias ?? share.alias }, share.members, [
      ...createOrUpdateShareDto.members,
      ...linkMembers
    ])
    return this.getShareWithMembers(user, share.id, asAdmin)
  }

  async deleteShare(user: UserModel, shareId: string, asAdmin = false): Promise<void> {
    // asAdmin : true if the user is the owner of the parent share or if the share is requested from an admin
    if (!asAdmin && !user.isAdmin && !(await this.sharesQueries.shareExistsForOwner(user.id, shareId))) {
      throw new HttpException('Unauthorized', HttpStatus.FORBIDDEN)
    }
    try {
      await this.inPermissionTransaction(async (transaction) => {
        const branch = await this.sharesQueries.sharesCascadingFromShares([shareId], transaction.tx)
        await this.deleteShareBranches(branch, transaction, {
          actorId: user.id,
          notifyMembers: branch.some((share) => share.id === shareId && share.ownerId !== null)
        })
      })
    } catch (e) {
      this.logger.error({ tag: this.deleteShare.name, msg: `unable to delete share (${shareId}) (asAdmin = ${asAdmin}) : ${toErrorMessage(e)}` })
      throw new HttpException('Unable to delete share', HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  async getChildShare(user: UserModel, shareId: string, childId: string, isLink?: false): Promise<ShareProps>
  async getChildShare(user: UserModel, shareId: string, childId: string, isLink?: true): Promise<ShareLink>
  async getChildShare(user: UserModel, shareId: string, childId: string, isLink?: boolean): Promise<ShareProps | ShareLink> {
    await this.checkChildSharePermissions(user, shareId, childId)
    if (isLink) {
      return this.getShareLink(user, childId, true)
    }
    return this.getShareWithMembers(user, childId, true)
  }

  async updateChildShare(
    user: UserModel,
    shareId: string,
    childId: string,
    createOrUpdateShareDto: ValidatedCreateOrUpdateShareDto
  ): Promise<ShareProps> {
    await this.checkChildSharePermissions(user, shareId, childId)
    return this.updateShare(user, childId, createOrUpdateShareDto, true)
  }

  async deleteChildShare(user: UserModel, shareId: string, childId: string): Promise<void> {
    await this.checkChildSharePermissions(user, shareId, childId)
    return this.deleteShare(user, childId, true)
  }

  async createChildShare(user: UserModel, createOrUpdateShareDto: ValidatedCreateOrUpdateShareDto): Promise<ShareProps> {
    // check parent share
    const pSharePermissions = await this.sharesQueries.permissions(user.id, createOrUpdateShareDto.parent!.alias, +user.isAdmin)
    if (!pSharePermissions) {
      this.logger.warn({
        tag: this.createChildShare.name,
        msg: `parent share does not exist or not authorized : ${createOrUpdateShareDto.parent!.alias}`
      })
      throw new HttpException('Parent share not found', HttpStatus.NOT_FOUND)
    }
    if (!haveSpacePermission(pSharePermissions, SPACE_OPERATION.SHARE_OUTSIDE)) {
      this.logger.warn({
        tag: this.createChildShare.name,
        msg: `is not allowed to share outside of : *${pSharePermissions.alias}* (${pSharePermissions.id})`
      })
      throw new HttpException('You are not allowed to do this action', HttpStatus.FORBIDDEN)
    }
    if (!pSharePermissions.enabled) {
      this.logger.warn({ tag: this.createChildShare.name, msg: `parent share is disabled : ${createOrUpdateShareDto.parent!.alias}` })
      throw new HttpException('Parent share is disabled', HttpStatus.FORBIDDEN)
    }

    let pShare: Partial<ShareEnv>
    let filePath: string
    if (pSharePermissions.root!.externalPath) {
      const highestParentId = await this.sharesQueries.findHighestParentShare(pSharePermissions.id!)
      if (!highestParentId) {
        this.logger.warn({
          tag: this.createChildShare.name,
          msg: `unable to find the highest parent of : *${pSharePermissions.alias}* (${pSharePermissions.id})`
        })
        throw new HttpException('Parent share not found', HttpStatus.NOT_FOUND)
      }
      pShare = await this.sharesQueries.shareEnv(highestParentId)
      filePath = path.join(pSharePermissions.root?.file?.path || '', createOrUpdateShareDto.file!.path)
    } else {
      pShare = await this.sharesQueries.shareEnv(pSharePermissions.id!)
      filePath = createOrUpdateShareDto.file!.path
    }

    // create a fake space env -> share env
    const pShareEnv = new SpaceEnv(pShare, null, false)
    try {
      pShareEnv.setPaths(user, null, filePath.split('/'))
      if (pSharePermissions.root!.externalPath) {
        // The immediate parent sets the access boundary within the highest ancestor's storage.
        const parentRoot = realPathFromSpace(user, new SpaceEnv({ ...pSharePermissions, inSharesRepository: true, paths: [] }, null, false))
        if (!isPathInside(parentRoot, pShareEnv.realPath, true)) {
          throw new FileError(HttpStatus.FORBIDDEN, 'Location is not allowed')
        }
      }
    } catch (e) {
      if (e instanceof FileError) {
        throw new HttpException(e.message, e.httpCode)
      }
      throw new HttpException(toErrorMessage(e), HttpStatus.BAD_REQUEST)
    }
    // check file
    if (!(await isPathExists(pShareEnv.realPath))) {
      this.logger.warn({
        tag: this.createChildShare.name,
        msg: `parent share location does not exist : ${pShareEnv.alias} (${pShareEnv.id}) : ${pShareEnv.realPath}`
      })
      throw new HttpException('The location does not exist', HttpStatus.NOT_FOUND)
    }

    /* Manage the case where the child share is created from the parent share itself */
    const selectedFileId = createOrUpdateShareDto.file!.id
    // special case, the parent share is directly linked to the space root file
    const isLinkedToShareSpaceRoot =
      pShare.fileId === null && selectedFileId != null && selectedFileId === pSharePermissions.root?.id && createOrUpdateShareDto.file!.path === '.'
    // Only the virtual storage root can be reshared without retaining a file record.
    const isLinkedToShareExternalPath =
      isProvisionalId(selectedFileId) && !!pShareEnv.root!.externalPath && !pSharePermissions.root!.id && filePath === '.'
    let fileId: Share['fileId'] = null
    if (!isLinkedToShareSpaceRoot && !isLinkedToShareExternalPath) {
      // fileId is mandatory for a file in a child share
      const fileProps = await getProps(pShareEnv.realPath, pShareEnv.dbFile.path)
      fileId = await this.spacesQueries.getOrCreateSpaceFile(selectedFileId!, fileProps, pShareEnv.dbFile, {
        rejectIdMismatch: true
      })
    }

    const share: Partial<Share> = {
      name: createOrUpdateShareDto.name,
      alias: await this.uniqueShareAlias(createOrUpdateShareDto.name),
      ownerId: user.id,
      spaceId: pShare.spaceId,
      spaceRootId: pShare.spaceRootId,
      parentId: pSharePermissions.id,
      fileId: fileId,
      description: createOrUpdateShareDto.description,
      externalPath: pShareEnv.root!.externalPath,
      enabled: createOrUpdateShareDto.enabled ?? undefined,
      disabledAt: createOrUpdateShareDto.enabled ? null : new Date(),
      type: createOrUpdateShareDto.type || SHARE_TYPE.COMMON
    }
    // create child share
    share.id = await this.sharesQueries.createShare(share)
    // intersect parent share permissions for members
    for (const m of createOrUpdateShareDto.members) {
      m.permissions = intersectPermissions(pSharePermissions.permissions!, m.permissions ?? '')
    }
    // intersect parent share permissions for links
    for (const l of createOrUpdateShareDto.links) {
      l.permissions = intersectPermissions(pSharePermissions.permissions!, l.permissions ?? '')
    }
    // check & update members
    await this.createOrUpdateLinksAsMembers(user, share as ShareIdentity, LINK_TYPE.SHARE, createOrUpdateShareDto.links)
    await this.updateMembers(user, share as ShareIdentity, [], createOrUpdateShareDto.members)
    return this.getShareWithMembers(user, share.id)
  }

  async captureShareGroupRevocation(
    memberships: Pick<UserGroup, 'userId' | 'groupId'>[],
    transaction: SharePermissionTransaction
  ): Promise<() => Promise<void>> {
    const usersByGroup = new Map<string, Set<string>>()
    for (const { groupId, userId } of memberships) {
      if (!usersByGroup.has(groupId)) usersByGroup.set(groupId, new Set())
      usersByGroup.get(groupId)!.add(userId)
    }
    const shareChanges = new Map<
      string,
      { ownerId: string | null; removedGrants: { groupId: string; permissions: ShareMemberGrant['permissions'] }[] }
    >()
    const affectedGroupIds = new Set<string>()
    if (usersByGroup.size) {
      // Capture the grants before deleting the group, whose foreign key also removes them.
      for (const { shareId, ownerId, groupId, permissions } of await this.sharesQueries.selectShareGroupGrants(
        [...usersByGroup.keys()],
        transaction.tx
      )) {
        if (groupId === null) continue
        if (!shareChanges.has(shareId)) shareChanges.set(shareId, { ownerId, removedGrants: [] })
        shareChanges.get(shareId)!.removedGrants.push({ groupId, permissions })
        affectedGroupIds.add(groupId)
      }
    }
    const affectedUserIds = [...new Set(memberships.filter(({ groupId }) => affectedGroupIds.has(groupId)).map(({ userId }) => userId))]
    return async () => {
      if (!affectedUserIds.length) return

      const childOwnersByParent = new Map<string, Set<string>>()
      for (const { parentId, ownerId } of await this.sharesQueries.selectChildShareOwners(
        [...shareChanges.keys()],
        affectedUserIds,
        transaction.tx
      )) {
        if (parentId === null || ownerId === null) continue
        if (!childOwnersByParent.has(parentId)) childOwnersByParent.set(parentId, new Set())
        childOwnersByParent.get(parentId)!.add(ownerId)
      }
      // Only a former member who owns a child of this parent needs a delegation update.
      for (const [id, childOwners] of childOwnersByParent) {
        const { ownerId, removedGrants } = shareChanges.get(id)!
        const lostGrants: ShareMemberGrant[] = []
        for (const { groupId, permissions } of removedGrants) {
          const formerMembers = usersByGroup.get(groupId)!
          for (const id of childOwners) {
            if (formerMembers.has(id)) lostGrants.push({ id, type: MEMBER_TYPE.USER, permissions })
          }
        }
        if (!lostGrants.length) continue
        const grants = await this.sharesQueries.selectShareUserGrants(id, [...new Set(lostGrants.map(({ id }) => id))], transaction.tx)
        const remainingGrants = grants.map((grant) => ({ ...grant, type: MEMBER_TYPE.USER }))
        await this.updateMembersChildSharesPermissions({ id, ownerId }, remainingGrants, lostGrants, [], transaction)
      }
      transaction.afterCommit.push(() => this.sharesQueries.clearCachePermissions('*', affectedUserIds))
    }
  }

  async revokeAdminShareAccess(userId: string, transaction: SharePermissionTransaction): Promise<void> {
    const implicitGrant = { id: userId, type: MEMBER_TYPE.USER, permissions: SHARE_ALL_OPERATIONS }
    // The role and group changes have been written, so only explicit grants remain on these roots.
    for (const { id } of await this.sharesQueries.selectExternalRootSharesWithChildrenOwnedBy(userId, transaction.tx)) {
      const grants = await this.sharesQueries.selectShareUserGrants(id, [userId], transaction.tx)
      await this.updateMembersChildSharesPermissions(
        { id, ownerId: null },
        grants.map((grant) => ({ ...grant, type: MEMBER_TYPE.USER })),
        [implicitGrant],
        [],
        transaction
      )
    }
    transaction.afterCommit.push(() => this.sharesQueries.clearCachePermissions('*', [userId]))
  }

  async diffSpaceMemberPermissions(
    currentMembers: SpaceMemberDto[],
    toRemove: SpaceMemberDto[],
    toUpdate: { object: SpaceMemberDto; rmPermissions: SPACE_OPERATION[] }[],
    transaction: SharePermissionTransaction,
    loadedGroupMemberships: ReadonlyMap<string, string[]>
  ): Promise<SpaceMemberPermissionChanges> {
    // Remaining space managers retain all permissions regardless of the changed grants.
    const ignoredUserIds = new Set(currentMembers.filter((member) => member.spaceRole === SPACE_ROLE.IS_MANAGER).map((member) => member.id))
    const [removedUserIds, reducedPermissions] = await this.diffSharesPermissions(transaction.tx, currentMembers, toRemove, toUpdate, {
      ignoredUserIds,
      loadedGroupMemberships
    })
    return { usersWithoutAccess: new Set(removedUserIds), reducedPermissions }
  }

  async updateSharesFromSpace(
    spaceId: string,
    { usersWithoutAccess, reducedPermissions }: SpaceMemberPermissionChanges,
    transaction: SharePermissionTransaction
  ): Promise<void> {
    if (!usersWithoutAccess.size && !reducedPermissions.length) return
    const reductionsByOwner = new Map<string, { shareIds: string[]; rmPermissions: SPACE_OPERATION[] }>()
    const reductions = reducedPermissions.map(({ ids, rmPermissions }) => {
      const reduction = { shareIds: [] as string[], rmPermissions }
      for (const id of ids) reductionsByOwner.set(id, reduction)
      return reduction
    })
    const affectedOwners = new Set([...usersWithoutAccess, ...reductionsByOwner.keys()])
    const shareIdsToRemove: string[] = []
    for (const { id, ownerId } of await this.sharesQueries.selectParentSharesFromSpaceId(spaceId, [...affectedOwners], transaction.tx)) {
      if (ownerId === null) continue
      const reduction = reductionsByOwner.get(ownerId)
      if (reduction) reduction.shareIds.push(id)
      else if (usersWithoutAccess.has(ownerId)) shareIdsToRemove.push(id)
    }
    // Load the forest to delete once, then walk each set of branches losing the same permissions together.
    if (shareIdsToRemove.length) {
      await this.deleteShareBranches(await this.sharesQueries.sharesCascadingFromShares(shareIdsToRemove, transaction.tx), transaction)
    }
    await this.removeSharePermissions(
      reductions.filter(({ shareIds }) => shareIds.length > 0),
      ({ shareIds }, matchPermRegexp) => this.sharesQueries.membersFromSharesPermissions(shareIds, matchPermRegexp, transaction.tx),
      transaction
    )
  }

  updateSharesFromSpaceRoots(spaceId: string, toUpdate: SpaceRootPermissionUpdate[], transaction: SharePermissionTransaction): Promise<void> {
    return this.removeSharePermissions(
      toUpdate,
      ({ id }, matchPermRegexp) => this.sharesQueries.membersFromSpaceRootSharesPermissions(spaceId, id, matchPermRegexp, transaction.tx),
      transaction
    )
  }

  async removeSharesFromSpaceRoot(spaceId: string, rootId: string, transaction: SharePermissionTransaction): Promise<void> {
    const shares = await this.sharesQueries.sharesCascadingFromSpaceRoot(spaceId, rootId, transaction.tx)
    await this.deleteShareBranches(shares, transaction)
  }

  async removeSharesFromFile(
    dbFile: FileDBProps,
    isDir: boolean | undefined,
    transaction: SharePermissionTransaction,
    fileIds?: string[]
  ): Promise<string[]> {
    const { shares, spaceAliases } = await this.sharesQueries.fileDeletionDependencies(dbFile, isDir, transaction.tx, fileIds)
    await this.deleteShareBranches(shares, transaction, { notifyOwners: false })
    return spaceAliases
  }

  private async deleteShareBranches(
    shares: ShareDeletionRow[],
    transaction: SharePermissionTransaction,
    { actorId, notifyMembers = true, notifyOwners = true, parentAccessLoss }: ShareDeletionNotifications = {}
  ): Promise<void> {
    if (!shares.length) return
    const sharesById = new Map(shares.map((share) => [share.id, share]))
    const parentsById = new Map<string, string[]>()
    const childCounts = new Map([...sharesById.keys()].map((id) => [id, 0]))
    // A share can also depend on an external root through its backing file or anchor.
    for (const { id, parentId, shareExternalId, anchorShareExternalId } of sharesById.values()) {
      const parents = [...new Set([parentId, shareExternalId, anchorShareExternalId])].filter(
        (parent): parent is string => parent !== null && sharesById.has(parent)
      )
      parentsById.set(id, parents)
      for (const parent of parents) childCounts.set(parent, childCounts.get(parent)! + 1)
    }

    // Delete descendants first to keep each database cascade below its depth limit.
    const deletionOrder = [...childCounts.entries()].filter(([, count]) => !count).map(([id]) => id)
    for (const shareId of deletionOrder) {
      for (const parent of parentsById.get(shareId)!) {
        const remainingChildren = childCounts.get(parent)! - 1
        childCounts.set(parent, remainingChildren)
        if (!remainingChildren) deletionOrder.push(parent)
      }
    }
    if (deletionOrder.length !== sharesById.size) {
      throw new HttpException('Unable to delete share branches', HttpStatus.INTERNAL_SERVER_ERROR)
    }

    // Collect recipients and aliases (including shares without members) before the rows disappear.
    const affectedShares = new Map<string, { name: string; ownerId: string | null; parentId: string | null; memberIds: Set<string> }>()
    const shareAliasesByGroup = new Map<string, Set<string>>()
    const guestLinks = new Map<string, string>()
    for (const { alias, name, ownerId, parentId, userId, groupId, linkId } of shares) {
      if (!affectedShares.has(alias)) {
        affectedShares.set(alias, { name, ownerId, parentId, memberIds: new Set() })
      }
      if (notifyMembers && groupId) {
        if (!shareAliasesByGroup.has(groupId)) shareAliasesByGroup.set(groupId, new Set())
        shareAliasesByGroup.get(groupId)!.add(alias)
      }
      if (userId === null) continue
      if (linkId != null) guestLinks.set(userId, linkId)
      else if (notifyMembers) affectedShares.get(alias)!.memberIds.add(userId)
    }
    if (shareAliasesByGroup.size) {
      for (const { groupId, userId } of await this.usersQueries.groupMemberships([...shareAliasesByGroup.keys()], undefined, transaction.tx)) {
        for (const alias of shareAliasesByGroup.get(groupId)!) affectedShares.get(alias)!.memberIds.add(userId)
      }
    }
    for (const shareId of deletionOrder) {
      if (!(await this.sharesQueries.deleteShare(shareId, transaction.tx))) {
        throw new HttpException('Unable to delete share branches', HttpStatus.INTERNAL_SERVER_ERROR)
      }
    }
    if (guestLinks.size) {
      // Membership cascades leave link accounts behind. Revoke them across the entire branch before commit.
      await this.deleteGuestLinks(
        Array.from(guestLinks, ([id, linkId]) => ({ id, linkId })),
        LINK_TYPE.SHARE,
        transaction
      )
    }
    for (const alias of affectedShares.keys()) transaction.shareCache.aliases.add(alias)
    transaction.shareCache.identities = true
    transaction.afterCommit.push(async () => {
      for (const { name, ownerId, parentId, memberIds } of affectedShares.values()) {
        if (actorId) memberIds.delete(actorId)
        if (notifyOwners && ownerId && ownerId !== actorId && !guestLinks.has(ownerId)) {
          // Deeper reshares get the generic deletion message because only the initial revocation was checked for access loss.
          if (parentAccessLoss && parentAccessLoss.parentId === parentId && parentAccessLoss.ownerIds.has(ownerId)) {
            memberIds.delete(ownerId)
            this.notifyShareMembers(name, ACTION.DELETE_PERMANENTLY, [ownerId])
          } else {
            memberIds.add(ownerId)
          }
        }
        this.notifyShareMembers(
          name,
          ACTION.DELETE,
          [...memberIds].filter((id) => !guestLinks.has(id))
        )
      }
    })
  }

  async removeSharesFromSpace(spaceId: string, transaction: SharePermissionTransaction): Promise<void> {
    const shares = await this.sharesQueries.sharesCascadingFromSpace(spaceId, transaction.tx)
    await this.deleteShareBranches(shares, transaction)
  }

  async generateLinkUUID(userId: string): Promise<{ uuid: string }> {
    let uuid: string = generateShortUUID()
    while (!(await this.linksQueries.isUniqueUUID(userId, uuid))) {
      uuid = generateShortUUID()
    }
    return { uuid: uuid }
  }

  listShareLinks(user: UserModel): Promise<ShareLink[]> {
    return this.sharesQueries.listShareLinks(user)
  }

  async getShareLink(user: UserModel, shareId: string, asAdmin: boolean = false): Promise<ShareLink> {
    const shareLink = await this.sharesQueries.listShareLinks(user, shareId, asAdmin)
    if (!shareLink) {
      throw new HttpException('Unauthorized', HttpStatus.FORBIDDEN)
    }
    await this.setAllowedPermissions(user, shareLink, asAdmin)
    if (shareLink.file?.permissions) {
      // share link does not have these permissions
      shareLink.file.permissions = removePermissions(shareLink.file.permissions, [SPACE_OPERATION.SHARE_INSIDE, SPACE_OPERATION.SHARE_OUTSIDE])
    }
    return shareLink
  }

  async getLinkFromSpaceOrShare(user: UserModel, linkId: string, spaceOrShareId: string, type: LINK_TYPE): Promise<LinkGuest> {
    let linkGuest: LinkGuest
    if (type === LINK_TYPE.SPACE) {
      linkGuest = await this.linksQueries.linkFromSpace(user, linkId, spaceOrShareId)
    } else {
      linkGuest = await this.linksQueries.linkFromShare(user, linkId, spaceOrShareId)
    }
    if (!linkGuest) {
      this.logger.warn({ tag: this.getLinkFromSpaceOrShare.name, msg: `unable to find link (${linkId}) on ${type} (${spaceOrShareId})` })
      throw new HttpException('Link not found', HttpStatus.NOT_FOUND)
    }
    return linkGuest
  }

  async createOrUpdateLinksAsMembers<T extends SpaceMemberDto | ShareMemberDto>(
    user: UserModel,
    spaceOrShare: Pick<SpaceProps | ShareProps, 'id' | 'name'>,
    type: LINK_TYPE,
    links: T[]
  ): Promise<T[]> {
    /* only used during the share creation from the share manager */
    const linkMembers: T[] = []
    for (const link of links) {
      if (isProvisionalId(link.id)) {
        // new link (permissions are needed to create guest link)
        await this.createLinkFromSpaceOrShare(user, link.linkSettings!.uuid!, spaceOrShare.id, type, {
          ...link.linkSettings!,
          permissions: link.permissions
        })
        // notify the guest link (if email is specified)
        this.notifyGuestLink(user, link, spaceOrShare.name, type === LINK_TYPE.SHARE ? ACTION.ADD : ACTION.UPDATE).catch((e: Error) =>
          this.logger.error({ tag: this.createOrUpdateLinksAsMembers.name, msg: toErrorMessage(e) })
        )
      } else {
        if (link.linkSettings) {
          // modified link
          await this.updateLinkFromSpaceOrShare(user, link.linkId!, spaceOrShare.id, type, link.linkSettings)
        }
        // unmodified link
        linkMembers.push(link)
      }
    }
    return linkMembers
  }

  async updateLinkFromSpaceOrShare(
    user: UserModel,
    linkId: string,
    spaceOrShareId: string,
    type: LINK_TYPE,
    createOrUpdateLinkDto: CreateOrUpdateLinkDto,
    fromAPI: true
  ): Promise<LinkGuest>
  async updateLinkFromSpaceOrShare(
    user: UserModel,
    linkId: string,
    spaceOrShareId: string,
    type: LINK_TYPE,
    createOrUpdateLinkDto: CreateOrUpdateLinkDto,
    fromAPI?: false
  ): Promise<null | undefined>
  async updateLinkFromSpaceOrShare(
    user: UserModel,
    linkId: string,
    spaceOrShareId: string,
    type: LINK_TYPE,
    createOrUpdateLinkDto: CreateOrUpdateLinkDto,
    fromAPI: boolean = false
  ): Promise<LinkGuest | null | undefined> {
    const link: LinkGuest = await this.getLinkFromSpaceOrShare(user, linkId, spaceOrShareId, type)
    if (!link) {
      this.logger.error({
        tag: this.updateLinkFromSpaceOrShare.name,
        msg: `(${linkId}) from ${type} (${spaceOrShareId}) and user (${user.id}) was not found`
      })
      throw new HttpException('Unable to find link', HttpStatus.NOT_FOUND)
    }
    const fieldsWhiteList: (keyof CreateOrUpdateLinkDto)[] = [
      'name',
      'email',
      'requireAuth',
      'limitAccess',
      'expiresAt',
      'language',
      'isActive',
      'password',
      'permissions'
    ]
    if (type === LINK_TYPE.SHARE) {
      fieldsWhiteList.push('shareName', 'shareDescription')
    }
    const [updateUser, updateLink, updateShare, updateMember]: [
      Partial<Pick<User, 'language' | 'isActive' | 'password' | 'passwordAttempts'>>,
      Partial<Pick<Link, 'name' | 'email' | 'requireAuth' | 'limitAccess' | 'expiresAt'>>,
      Partial<Pick<Share, 'alias' | 'name' | 'description'>>,
      Partial<Pick<ShareMembers, 'permissions'>>
    ] = [{}, {}, {}, {}]
    const currentLink: Partial<CreateOrUpdateLinkDto> = link
    for (const [k, v] of Object.entries(createOrUpdateLinkDto) as Entries<CreateOrUpdateLinkDto>) {
      if (fieldsWhiteList.indexOf(k) > -1 && currentLink[k] !== v) {
        switch (k) {
          case 'password':
            if (v) {
              updateUser.password = await hashPassword(v as string)
            }
            break
          case 'permissions':
            if (fromAPI && type === LINK_TYPE.SHARE) {
              // The link lookup already authorizes administrators to manage links on behalf of their owners.
              const shareLink = await this.getShareLink(user, spaceOrShareId, user.isAdmin)
              updateMember.permissions = intersectPermissions(shareLink.file.permissions!, v as string)
            }
            break
          case 'language':
            updateUser.language = v as User['language']
            break
          case 'isActive':
            updateUser.isActive = v as boolean
            if (v) {
              updateUser.passwordAttempts = 0
            }
            break
          case 'shareName':
            updateShare.name = v as string
            updateShare.alias = await this.uniqueShareAlias(v as string, spaceOrShareId)
            break
          case 'shareDescription':
            updateShare.description = v as string | null
            break
          case 'expiresAt':
            if (JSON.stringify(currentLink[k]) !== JSON.stringify(v)) {
              Reflect.set(updateLink, k, v)
            }
            break
          default:
            Reflect.set(updateLink, k, v)
        }
      }
    }
    if (!Object.keys(updateUser).length && !Object.keys(updateLink).length && !Object.keys(updateShare).length && !Object.keys(updateMember).length) {
      this.logger.warn({ tag: this.updateLinkFromSpaceOrShare.name, msg: `no diff to update` })
      return fromAPI ? link : null
    }
    try {
      // Capture the previous alias before the write so cached grants and denials are cleared under both aliases.
      const previousShare = updateShare.alias === undefined ? undefined : (await this.sharesQueries.selectShares({ id: spaceOrShareId })).at(0)
      await this.linksQueries.updateLinkFromSpaceOrShare(link, spaceOrShareId, updateUser, updateLink, updateShare, updateMember)
      if (updateShare.alias !== undefined) {
        await this.sharesQueries.clearCachePermissions(previousShare ? [previousShare.alias, updateShare.alias] : updateShare.alias)
      }
      if (updateMember.permissions !== undefined) {
        await this.sharesQueries.clearCachePermissions('*', [link.userId])
      }
      this.logger.debug({
        tag: this.updateLinkFromSpaceOrShare.name,
        msg: `link (${linkId}) updated : ${JSON.stringify({
          ...{ user: anonymizePassword(updateUser) },
          ...{ link: updateLink },
          ...{ share: updateShare },
          ...{ member: updateMember }
        })}`
      })
    } catch (e) {
      this.logger.error({ tag: this.updateLinkFromSpaceOrShare.name, msg: toErrorMessage(e) })
      throw new HttpException('Unable to update link', HttpStatus.INTERNAL_SERVER_ERROR)
    }
    if (fromAPI) {
      // for security reasons
      delete updateUser.password
      delete updateUser.passwordAttempts
      Object.assign(link, updateUser, updateLink, updateMember)
      return link
    }
  }

  async createGuestLink(
    permission: GUEST_PERMISSION.SPACES | GUEST_PERMISSION.SHARES,
    password?: string | null,
    language?: string | null,
    isActive: boolean = true
  ): Promise<Partial<User>> {
    const random = generateShortUUID(64)
    const guestLink = {
      login: random,
      email: `${random}@sync-in`,
      firstName: 'Guest',
      lastName: 'Link',
      language: language || null,
      permissions: permission,
      password: await hashPassword(password || generateShortUUID(24)),
      role: USER_ROLE.LINK,
      isActive: isActive
    }
    try {
      ;(guestLink as Partial<User>).id = await this.usersQueries.createUserOrGuest(guestLink as CreateUserDto, USER_ROLE.LINK)
      return guestLink
    } catch (e) {
      this.logger.error({ tag: this.createGuestLink.name, msg: `unable to create guest link : ${toErrorMessage(e)}` })
      throw new HttpException('Unable to create guest link', HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  /* MANAGE SHARE LINKS */

  async deleteAllLinkMembers(spaceOrShareId: string, type: LINK_TYPE): Promise<void> {
    await this.deleteLinkMembers(await this.linksQueries.allLinksFromSpaceOrShare(spaceOrShareId, type), type)
  }

  async deleteLinkMembers(members: Pick<ShareMemberDto, 'id' | 'linkId'>[], type: LINK_TYPE): Promise<void> {
    await this.deleteGuestLinks(members, type)
  }

  private async uniqueShareAlias(name: string, excludedShareId?: string): Promise<string> {
    try {
      return await createUniqueAlias(createSlug(name), (alias: string) => this.sharesQueries.shareExistsForAlias(alias, excludedShareId), {
        replaceCount: true
      })
    } catch (e) {
      if (e instanceof InvalidSlugError) {
        throw new HttpException(e.message, HttpStatus.BAD_REQUEST)
      }
      throw e
    }
  }

  private async updateMembers(user: UserModel, share: ShareIdentity, oldMembers: ShareProps['members'], currentMembers: ShareMemberDto[]) {
    if (oldMembers.length === 0 && currentMembers.length === 0) {
      return
    }
    const normalizedOldMembers: ShareMemberDto[] = shareMemberSchema.array().parse(oldMembers)
    // diff
    const [add, update, remove] = diffCollection(normalizedOldMembers, currentMembers, ['permissions'], ['id', 'type'])

    // Link creation inserts its own membership. Every addition here is subject to the member allowlists.
    let toAdd: ShareMemberDto[] = []
    if (add.length) {
      const [userIdsWhitelist, groupIdsWhitelist] = await Promise.all([
        this.usersQueries.usersWhitelist(user.id),
        this.usersQueries.groupsWhitelist(user.id)
      ])
      toAdd = add.filter((m) => {
        if (
          ((m.type === MEMBER_TYPE.USER || m.type === MEMBER_TYPE.GUEST) && userIdsWhitelist.indexOf(m.id) === -1) ||
          ((m.type === MEMBER_TYPE.GROUP || m.type === MEMBER_TYPE.PGROUP) && groupIdsWhitelist.indexOf(m.id) === -1)
        ) {
          this.logger.warn({
            tag: this.updateMembers.name,
            msg: `cannot add ${m.type} (${m.id}) to share *${share.alias}* (${share.id}) : not in the members whitelist`
          })
          return false
        }
        return true
      })
    }

    const toRemove = remove.filter((m) => !m.linkId)
    const saveMembers = async (transaction?: SharePermissionTransaction) => {
      const { status, applied } = await this.sharesQueries.updateMembers(share.id, toAdd, convertDiffUpdate(update), toRemove, transaction?.tx)
      const savedMembers = applied.length ? savedMembersForPropagation(normalizedOldMembers, applied) : normalizedOldMembers
      if (transaction) {
        const [, updatedMembers, removedMembers] = diffCollection(normalizedOldMembers, savedMembers, ['permissions'], ['id', 'type'])
        const reducedMembers = updatedMembers.flatMap(({ object, permissions }) => {
          const rmPermissions = differencePermissions(permissions?.old ?? '', permissions?.new ?? '') as SPACE_OPERATION[]
          return rmPermissions.length ? [{ object, rmPermissions }] : []
        })
        if (removedMembers.length || reducedMembers.length) {
          await this.updateMembersChildSharesPermissions(share, savedMembers, removedMembers, reducedMembers, transaction, user.id)
        }
      }
      if (applied.length) {
        // An addition can replace a cached denial, so clear the parent cache on every membership change.
        if (transaction) {
          transaction.shareCache.aliases.add(share.alias)
          if (applied.some(({ action }) => action !== ACTION.UPDATE)) transaction.shareCache.identities = true
        } else {
          await this.sharesQueries.clearCachePermissions(share.alias)
        }
      }
      return { status, savedMembers }
    }
    const { status, savedMembers } = update.length || toRemove.length ? await this.inPermissionTransaction(saveMembers) : await saveMembers()
    if (
      (Object.entries(status) as Entries<typeof status>).some(
        ([action, members]) => action !== ACTION.UPDATE && (members.userIds.length || members.groupIds.length)
      )
    ) {
      await this.notifyShareAccessChanges(user, share, normalizedOldMembers, savedMembers, status).catch((e: Error) =>
        this.logger.error({ tag: this.updateMembers.name, msg: toErrorMessage(e) })
      )
    }

    await this.deleteLinkMembers(
      remove.filter((m) => !!m.linkId),
      LINK_TYPE.SHARE
    )
  }

  private async updateMembersChildSharesPermissions(
    parentShare: Pick<ShareIdentity, 'id' | 'ownerId'>,
    currentMembers: ShareMemberGrant[],
    toRemove: ShareMemberGrant[],
    toUpdate: { object: ShareMemberGrant; rmPermissions: SPACE_OPERATION[] }[],
    transaction: SharePermissionTransaction,
    actorId?: string
  ) {
    // Select affected branches before applying deletions or permission changes recursively.
    const [removeUsersChildShares, updateUsersChildShares] = await this.diffSharesPermissions(transaction.tx, currentMembers, toRemove, toUpdate, {
      hasImplicitAdminAccess: parentShare.ownerId === null
    })
    if (removeUsersChildShares.length) {
      const shares = await this.sharesQueries.sharesCascadingFromChildren(parentShare.id, removeUsersChildShares, transaction.tx)
      await this.deleteShareBranches(shares, transaction, {
        actorId,
        parentAccessLoss: { parentId: parentShare.id, ownerIds: new Set(removeUsersChildShares) }
      })
    }
    await this.removeSharePermissions(
      updateUsersChildShares,
      ({ ids }, matchPermRegexp) => this.sharesQueries.membersFromChildSharesPermissions(parentShare.id, ids, matchPermRegexp, transaction.tx),
      transaction
    )
  }

  private async diffSharesPermissions(
    tx: DBTransaction,
    currentMembers: ShareMemberGrant[] | SpaceMemberDto[],
    toRemove: ShareMemberGrant[] | SpaceMemberDto[],
    toUpdate: { object: ShareMemberGrant | SpaceMemberDto; rmPermissions: SPACE_OPERATION[] }[],
    { ignoredUserIds, hasImplicitAdminAccess, loadedGroupMemberships }: MemberPermissionContext = {}
  ): Promise<[string[], { ids: string[]; rmPermissions: SPACE_OPERATION[] }[]]> {
    const changes = [
      ...toRemove.map((object) => ({
        object,
        rmPermissions: differencePermissions(
          'spaceRole' in object && object.spaceRole === SPACE_ROLE.IS_MANAGER ? SHARE_ALL_OPERATIONS : (object.permissions ?? ''),
          SPACE_OPERATION.SHARE_INSIDE
        ) as SPACE_OPERATION[]
      })),
      ...toUpdate
    ]
    if (!changes.length) return [[], []]

    // Resolve group grants from actual memberships, independent of group visibility.
    const isGroup = (member: ShareMemberGrant): boolean => member.type === MEMBER_TYPE.GROUP || member.type === MEMBER_TYPE.PGROUP
    const usersByGroup = new Map(loadedGroupMemberships)
    const loadGroupMemberships = async (members: ShareMemberGrant[], userIds?: string[]) => {
      const groupIds: string[] = []
      for (const member of members) {
        if (!isGroup(member) || usersByGroup.has(member.id)) continue
        groupIds.push(member.id)
        usersByGroup.set(member.id, [])
      }
      if (!groupIds.length) return
      for (const { groupId, userId } of await this.usersQueries.groupMemberships(groupIds, userIds, tx)) {
        usersByGroup.get(groupId)!.push(userId)
      }
    }
    // Expand changed groups first, then look up memberships in other groups for affected users only.
    await loadGroupMemberships(changes.map(({ object }) => object))
    const userIdsForMember = (member: ShareMemberGrant): string[] => (isGroup(member) ? (usersByGroup.get(member.id) ?? []) : [member.id])

    const removedByUser = new Map<string, Set<SPACE_OPERATION>>()
    for (const { object, rmPermissions } of changes) {
      for (const userId of userIdsForMember(object)) {
        if (ignoredUserIds?.has(userId)) continue
        if (!removedByUser.has(userId)) removedByUser.set(userId, new Set())
        const removedPermissions = removedByUser.get(userId)!
        for (const permission of rmPermissions) removedPermissions.add(permission)
      }
    }
    // Administrators have full access to ownerless external roots regardless of membership.
    if (hasImplicitAdminAccess && removedByUser.size) {
      for (const userId of await this.usersQueries.adminUserIds([...removedByUser.keys()], tx)) {
        removedByUser.delete(userId)
      }
    }
    if (!removedByUser.size) return [[], []]

    await loadGroupMemberships(currentMembers, [...removedByUser.keys()])

    // Remaining memberships grant read access even with no operation permissions.
    // Keep each permission still granted by any remaining membership.
    const usersWithAccess = new Set<string>()
    for (const member of currentMembers) {
      const permissions = (member.permissions ?? '').split(SPACE_PERMS_SEP) as SPACE_OPERATION[]
      for (const userId of userIdsForMember(member)) {
        const removedPermissions = removedByUser.get(userId)
        if (!removedPermissions) continue
        usersWithAccess.add(userId)
        for (const permission of permissions) removedPermissions.delete(permission)
      }
    }

    const removeUsersChildShares: string[] = []
    const updateUsersChildShares = new Map<string, { ids: string[]; rmPermissions: SPACE_OPERATION[] }>()
    for (const [userId, removedPermissions] of removedByUser) {
      if (!usersWithAccess.has(userId)) {
        removeUsersChildShares.push(userId)
      } else if (removedPermissions.size) {
        const rmPermissions = [...removedPermissions].sort()
        const key = rmPermissions.join(SPACE_PERMS_SEP)
        const update = updateUsersChildShares.get(key)
        if (update) {
          update.ids.push(userId)
        } else {
          updateUsersChildShares.set(key, { ids: [userId], rmPermissions })
        }
      }
    }
    return [removeUsersChildShares, [...updateUsersChildShares.values()]]
  }

  private async removeSharePermissions<T extends Pick<SpaceRootPermissionUpdate, 'rmPermissions'>>(
    changes: T[],
    selectMembers: (change: T, matchPermRegexp: string) => Promise<ShareChildMember[]>,
    transaction: SharePermissionTransaction
  ): Promise<void> {
    const logUpdates: string[] = []
    for (const change of changes) {
      const members = await selectMembers(change, change.rmPermissions.join('|'))
      const removedPermissions = JSON.stringify(change.rmPermissions)
      for (const m of members) {
        const currentPermissions = m.userPermissions.split(SPACE_PERMS_SEP)
        if (!change.rmPermissions.some((permission) => currentPermissions.includes(permission))) continue
        const permissions = removePermissions(m.userPermissions, change.rmPermissions)
        if (!(await this.sharesQueries.updateMember({ permissions }, { id: m.id }, transaction.tx))) {
          throw new HttpException('Unable to revoke share permissions', HttpStatus.INTERNAL_SERVER_ERROR)
        }
        transaction.shareCache.aliases.add(m.shareAlias)
        logUpdates.push(`member (${m.id}) permissions ${removedPermissions} on share : ${m.shareAlias} (${m.shareId}) was removed`)
      }
    }
    if (!logUpdates.length) return
    transaction.afterCommit.push(async () => {
      for (const msg of logUpdates) this.logger.log({ tag: this.removeSharePermissions.name, msg })
    })
  }

  private async checkChildSharePermissions(user: UserModel, shareId: string, childId: string): Promise<void> {
    if (!(await this.sharesQueries.childExistsForShareOwner(user.id, shareId, childId, user.isAdmin))) {
      this.logger.warn({
        tag: this.checkChildSharePermissions.name,
        msg: `is not allowed to manage child share (${childId}) from share (${shareId})`
      })
      throw new HttpException('Unauthorized', HttpStatus.FORBIDDEN)
    }
  }

  private async notifyShareAccessChanges(
    user: UserModel,
    share: ShareIdentity,
    previousMembers: ShareMemberDto[],
    savedMembers: ShareMemberDto[],
    status: UpdateMembersResult<ShareMemberDto>['status']
  ): Promise<void> {
    const isGroup = (member: ShareMemberDto) => member.type === MEMBER_TYPE.GROUP || member.type === MEMBER_TYPE.PGROUP
    const changedGroupIds = new Set([...status[ACTION.ADD].groupIds, ...status[ACTION.DELETE].groupIds])
    const changedMemberships = changedGroupIds.size ? await this.usersQueries.groupMemberships([...changedGroupIds]) : []
    const candidates = new Set([...status[ACTION.ADD].userIds, ...status[ACTION.DELETE].userIds, ...changedMemberships.map(({ userId }) => userId)])
    candidates.delete(user.id)
    if (!candidates.size) return

    const stableGroupIds = [...new Set([...previousMembers, ...savedMembers].filter(isGroup).map(({ id }) => id))].filter(
      (id) => !changedGroupIds.has(id)
    )
    // For unchanged groups, only candidate memberships can affect the before-and-after access check.
    const stableMemberships = stableGroupIds.length ? await this.usersQueries.groupMemberships(stableGroupIds, [...candidates]) : []
    const usersByGroup = new Map<string, string[]>()
    for (const { groupId, userId } of [...changedMemberships, ...stableMemberships]) {
      if (!usersByGroup.has(groupId)) usersByGroup.set(groupId, [])
      usersByGroup.get(groupId)!.push(userId)
    }
    // Direct and group grants can overlap, so a change to one grant may leave access unchanged.
    const usersWithAccess = (members: ShareMemberDto[]) =>
      new Set(members.flatMap((member) => (isGroup(member) ? (usersByGroup.get(member.id) ?? []) : member.linkId ? [] : [member.id])))
    const previousUserIds = usersWithAccess(previousMembers)
    const currentUserIds = usersWithAccess(savedMembers)
    const changedUserIds = ({ userIds, groupIds }: UpdateMembersResult<ShareMemberDto>['status'][ACTION.ADD]) =>
      new Set([...userIds, ...groupIds.flatMap((groupId) => usersByGroup.get(groupId) ?? [])])
    const added = [...changedUserIds(status[ACTION.ADD])].filter((id) => candidates.has(id) && currentUserIds.has(id) && !previousUserIds.has(id))
    const removed = [...changedUserIds(status[ACTION.DELETE])].filter(
      (id) => candidates.has(id) && previousUserIds.has(id) && !currentUserIds.has(id)
    )
    const implicitAdmins =
      share.ownerId === null && (added.length || removed.length) ? new Set(await this.usersQueries.adminUserIds([...added, ...removed])) : undefined
    this.notifyShareMembers(
      share.name,
      ACTION.ADD,
      added.filter((id) => !implicitAdmins?.has(id)),
      user
    )
    this.notifyShareMembers(
      share.name,
      ACTION.DELETE,
      removed.filter((id) => !implicitAdmins?.has(id)),
      user
    )
  }

  private async createLinkFromSpaceOrShare(
    user: UserModel,
    uuid: string,
    spaceOrShareId: string,
    type: LINK_TYPE,
    createOrUpdateLinkDto: CreateOrUpdateLinkDto
  ): Promise<void> {
    /* only used during the share creation from this manager */
    if (!(await this.linksQueries.isReservedUUID(user.id, uuid))) {
      this.logger.error({ tag: this.createLinkFromSpaceOrShare.name, msg: `user attempted to use UUID (${uuid}) was not reserved` })
      throw new HttpException('UUID was not reserved', HttpStatus.BAD_REQUEST)
    }
    const permission = type === LINK_TYPE.SPACE ? GUEST_PERMISSION.SPACES : GUEST_PERMISSION.SHARES
    const guestLink = await this.createGuestLink(
      permission,
      createOrUpdateLinkDto.password,
      createOrUpdateLinkDto.language,
      createOrUpdateLinkDto.isActive !== undefined ? createOrUpdateLinkDto.isActive : true
    )
    this.logger.debug({ tag: this.createLinkFromSpaceOrShare.name, msg: `guest link (${guestLink.id}) created` })
    try {
      const linkId = await this.linksQueries.createLinkToSpaceOrShare(guestLink.id!, spaceOrShareId, type, {
        ...createOrUpdateLinkDto,
        uuid: uuid,
        userId: guestLink.id!
      })
      this.logger.debug({
        tag: this.createLinkFromSpaceOrShare.name,
        msg: `link (${linkId}) for guest link (${guestLink.id}) created : ${JSON.stringify(anonymizePassword(createOrUpdateLinkDto))}`
      })
    } catch (e) {
      this.logger.error({ tag: this.createLinkFromSpaceOrShare.name, msg: `unable to create link with uuid (${uuid}) : ${toErrorMessage(e)}` })
      throw new HttpException('Unable to update link', HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  private async deleteGuestLinks(
    guestLinks: Pick<ShareMemberDto, 'id' | 'linkId'>[],
    type: LINK_TYPE,
    transaction?: SharePermissionTransaction
  ): Promise<void> {
    let deletionError: unknown
    const deletedGuests: typeof guestLinks = []
    for (const guestLink of guestLinks) {
      try {
        if (!transaction) {
          // A standalone link deletion keeps its database record if cleanup needs to be retried.
          await removeFiles(UserModel.getLinkHomePath(guestLink.id))
        }
        await this.usersQueries.deleteGuestLink(guestLink.id, transaction?.tx)
        deletedGuests.push(guestLink)
      } catch (e) {
        this.logger.error({
          tag: this.deleteGuestLinks.name,
          msg: `guest (${guestLink.id}) (link: ${guestLink.linkId}) was not removed : ${toErrorMessage(e)}`
        })
        if (transaction) throw e
        deletionError ??= e
      }
    }
    if (deletedGuests.length) {
      // Clear all aliases for the guests already deleted, including entries left by earlier renames.
      const invalidate = async () => {
        const deletedUserIds = deletedGuests.map(({ id }) => id)
        for (const { id, linkId } of deletedGuests) {
          this.logger.log({ tag: this.deleteGuestLinks.name, msg: `guest (${id}) (link: ${linkId}) was removed` })
        }
        if (type === LINK_TYPE.SPACE) {
          await this.spacesQueries.clearSpaceMemberCaches('*', deletedUserIds)
        } else {
          await this.sharesQueries.clearCachePermissions('*', deletedUserIds)
        }
      }
      if (transaction) {
        transaction.afterCommit.push(async () => {
          try {
            await invalidate()
          } finally {
            // The account is already revoked. The scheduled cleanup retries any remaining directories.
            for (const { id, linkId } of deletedGuests) {
              try {
                await removeFiles(UserModel.getLinkHomePath(id))
              } catch (e) {
                this.logger.error({
                  tag: this.deleteGuestLinks.name,
                  msg: `directory for deleted guest (${id}) (link: ${linkId}) was not removed : ${toErrorMessage(e)}`
                })
              }
            }
          }
        })
      } else {
        await invalidate().catch((error: unknown) => (deletionError ??= error))
      }
    }
    if (deletionError) throw deletionError
  }

  private notifyShareMembers(
    shareName: string,
    action: ACTION.ADD | ACTION.DELETE | ACTION.DELETE_PERMANENTLY,
    memberIds: string[],
    user?: UserModel
  ): void {
    if (!memberIds.length) return
    const notification: NotificationContent = {
      app: NOTIFICATION_APP.SHARES,
      event:
        user && action !== ACTION.DELETE_PERMANENTLY ? NOTIFICATION_APP_EVENT.SHARES[action] : NOTIFICATION_APP_EVENT.SHARES_WITHOUT_OWNER[action],
      element: shareName,
      url: SPACE_REPOSITORY.SHARES
    }
    this.notificationsManager
      .create(memberIds, notification, { author: user, action })
      .catch((e: Error) => this.logger.error({ tag: this.notifyShareMembers.name, msg: toErrorMessage(e) }))
  }

  private async notifyGuestLink(
    user: UserModel,
    link: SpaceMemberDto | ShareMemberDto,
    spaceOrShareName: string,
    action: ACTION.ADD | ACTION.UPDATE
  ) {
    if (!link.linkSettings!.email) {
      return
    }
    this.notificationsManager
      .sendEmailNotification(
        [
          {
            id: '-1',
            email: link.linkSettings!.email,
            language: link.linkSettings!.language as string,
            notification: USER_NOTIFICATION.APPLICATION_EMAIL
          } satisfies UserMailNotification
        ],
        {
          app: NOTIFICATION_APP.LINKS,
          event: NOTIFICATION_APP_EVENT.LINKS[action],
          element: spaceOrShareName,
          url: null
        } satisfies NotificationContent,
        {
          author: user,
          linkUUID: link.linkSettings!.uuid as string,
          linkPassword: link.linkSettings!.password as string,
          action: action
        } satisfies NotificationOptions
      )
      .catch((e: Error) => this.logger.error({ tag: this.notifyGuestLink.name, msg: toErrorMessage(e) }))
  }
}
