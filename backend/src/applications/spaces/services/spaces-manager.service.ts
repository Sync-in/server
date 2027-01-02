import { BadRequestException, HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common'
import { eq, isNotNull } from 'drizzle-orm'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ACTION } from '../../../common/constants.js'
import { toErrorMessage } from '../../../common/errors.js'
import { convertDiffUpdate, diffCollection, differencePermissions } from '../../../common/functions.js'
import { createSlug, InvalidSlugError, regExpLetterOrNumber, regExpNumberSuffix } from '../../../common/shared.js'
import { DEFAULT_DIRECTORY_BUFFER_SIZE } from '../../files/core/constants/files.js'
import { FileError } from '../../files/core/models/file-error.js'
import {
  dirListFileNames,
  getProps,
  isInternalStorageEntry,
  isPathExists,
  isPathInside,
  moveFiles,
  removeFiles
} from '../../files/core/utils/files.js'
import { LINK_TYPE } from '../../links/constants/links.js'
import { NOTIFICATION_APP, NOTIFICATION_APP_EVENT } from '../../notifications/constants/notifications.js'
import { NotificationContent } from '../../notifications/interfaces/notification-properties.interface.js'
import { NotificationsManager } from '../../notifications/services/notifications-manager.service.js'
import type { ValidatedCreateOrUpdateShareDto } from '../../shares/dto/create-or-update-share.dto.js'
import type { ShareLink } from '../../shares/interfaces/share-link.interface.js'
import type { SharePermissionTransaction } from '../../shares/interfaces/share-permissions.interface.js'
import type { ShareProps } from '../../shares/interfaces/share-props.interface.js'
import type { ShareChild } from '../../shares/models/share-child.model.js'
import { SharesManager } from '../../shares/services/shares-manager.service.js'
import { savedMembersForPropagation } from '../../shares/utils/share-members.js'
import { MEMBER_TYPE } from '../../users/constants/member.js'
import { USER_PERMISSION, USER_ROLE } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import type { UserGroup } from '../../users/schemas/user-group.interface.js'
import { UsersQueries } from '../../users/services/users-queries.service.js'
import {
  SPACE_ALIAS,
  SPACE_ALL_OPERATIONS,
  SPACE_MAX_DISABLED_DAYS,
  SPACE_OPERATION,
  SPACE_PERSONAL_TITLE,
  SPACE_REPOSITORY,
  SPACE_ROLE,
  SPACE_SHARES
} from '../constants/spaces.js'
import { type SpaceMemberDto, spaceMemberSchema, type ValidatedCreateOrUpdateSpaceDto } from '../dto/create-or-update-space.dto.js'
import type { DeleteSpaceDto } from '../dto/delete-space.dto.js'
import type { ValidatedSearchSpaceDto } from '../dto/search-space.dto.js'
import type { SpaceRootPermissionUpdate } from '../interfaces/space-diff.interface.js'
import type { SpaceIdentity } from '../interfaces/space-identity.interface.js'
import { SpaceTrash } from '../interfaces/space-trash.interface.js'
import { SpaceEnv } from '../models/space-env.model.js'
import { SpaceProps } from '../models/space-props.model.js'
import type { SpaceRootProps } from '../models/space-root-props.model.js'
import { SpaceModel } from '../models/space.model.js'
import type { Space } from '../schemas/space.interface.js'
import { spaces } from '../schemas/spaces.schema.js'
import { createUniqueAlias } from '../utils/alias.js'
import { canAccessToSpace, canAccessToSpaceUrl, haveSpacePermission } from '../utils/permissions.js'
import { SpacesQueries } from './spaces-queries.service.js'
import { FilesQuotaManager } from '../../files/quota/services/files-quota-manager.service.js'
import { genQuotaCacheKey } from '../../files/quota/utils/quota.js'
import { FILE_REPOSITORY } from '../../files/core/constants/operations.js'

@Injectable()
export class SpacesManager {
  private readonly logger = new Logger(SpacesManager.name)

  constructor(
    private readonly spacesQueries: SpacesQueries,
    private readonly usersQueries: UsersQueries,
    private readonly sharesManager: SharesManager,
    private readonly filesQuotaManager: FilesQuotaManager,
    private readonly notificationsManager: NotificationsManager
  ) {}

  listSpaces(userId: string): Promise<SpaceProps[]> {
    return this.spacesQueries.spaces(userId)
  }

  listSpacesAsAdmin(): Promise<SpaceProps[]> {
    return this.spacesQueries.spacesAsAdmin()
  }

  spacesWithDetails(userId: string): Promise<SpaceProps[]> {
    return this.spacesQueries.spacesWithDetails(userId)
  }

  uniqueRootName(name: string, names: string[]) {
    if (names.find((fName: string) => name.toLowerCase() === fName.toLowerCase())) {
      const nameExtension = path.extname(name)
      const nameWithoutExtension = path.basename(name, nameExtension)
      const originalName = nameWithoutExtension.replace(regExpNumberSuffix, '')
      let count = 1
      let newName = `${originalName}-${count}${nameExtension}`
      while (names.find((fName: string) => newName.toLowerCase() === fName.toLowerCase())) {
        count += 1
        newName = `${originalName}-${count}${nameExtension}`
      }
      return newName
    }
    return null
  }

  async resolveAccessibleSpace(user: UserModel, urlSegments: string[]): Promise<SpaceEnv> {
    if (!canAccessToSpaceUrl(user, urlSegments)) {
      this.logger.warn({ tag: this.resolveAccessibleSpace.name, msg: `is not allowed to access to this space repository : ${urlSegments.join('/')}` })
      throw new HttpException('You are not allowed to access to this repository', HttpStatus.FORBIDDEN)
    }
    const space = await this.spaceEnv(user, urlSegments)
    if (!space) {
      this.logger.warn({ tag: this.resolveAccessibleSpace.name, msg: `space not authorized or not found : ${urlSegments.join('/')}` })
      throw new HttpException('Space not found', HttpStatus.NOT_FOUND)
    }
    if (!space.enabled) {
      throw new HttpException('Space is disabled', HttpStatus.FORBIDDEN)
    }
    if (!canAccessToSpace(user, space)) {
      throw new HttpException('You are not allowed to access to this repository', HttpStatus.FORBIDDEN)
    }
    return space
  }

  async spaceEnv(user: UserModel, urlSegments: string[], skipEndpointProtection = false): Promise<SpaceEnv | null> {
    /* SpaceEnv builder */
    const [repository, spaceAlias, initialRootAlias, ...paths] = urlSegments
    let rootAlias: string | null = initialRootAlias ?? null

    if (
      !repository ||
      (!spaceAlias && repository !== SPACE_REPOSITORY.SHARES) ||
      Object.values(SPACE_REPOSITORY).indexOf(repository as SPACE_REPOSITORY) === -1
    ) {
      throw new BadRequestException('Space path is not valid')
    }

    let space: SpaceEnv | undefined
    const isPersonal = spaceAlias === SPACE_ALIAS.PERSONAL
    if (repository === SPACE_REPOSITORY.SHARES && !isPersonal) {
      const sharePermissions = spaceAlias ? await this.sharesManager.permissions(user, spaceAlias) : SPACE_SHARES
      if (sharePermissions) {
        space = new SpaceEnv(sharePermissions, null, false)
      }
    } else {
      /* Space */
      if (isPersonal || (repository === SPACE_REPOSITORY.TRASH && rootAlias)) {
        if (rootAlias) paths.unshift(rootAlias)
        rootAlias = null
      }
      // Physical entries share the space-level permissions cache entry.
      let isPhysicalRoot = false
      if (repository === SPACE_REPOSITORY.FILES && rootAlias) {
        const filesPath = SpaceModel.getFilesPath(spaceAlias)
        const rootPath = path.resolve(filesPath, rootAlias)
        isPhysicalRoot = isPathInside(filesPath, rootPath) && (await isPathExists(rootPath))
      }
      const spacePermissions = await this.spacesQueries.permissions(user.id, spaceAlias, isPhysicalRoot ? null : rootAlias)
      if (spacePermissions) {
        space = new SpaceEnv(spacePermissions, rootAlias || '', !isPersonal)
      }
    }
    if (!space) return null
    try {
      space.setup(user, repository as SPACE_REPOSITORY, rootAlias, paths, urlSegments, skipEndpointProtection)
    } catch (e) {
      this.logger.warn({ tag: this.spaceEnv.name, msg: `*${space.alias}* : ${toErrorMessage(e)}` })
      if (e instanceof HttpException) throw e
      if (e instanceof FileError) throw new HttpException(toErrorMessage(e), e.httpCode)
      throw e
    }
    await this.filesQuotaManager.setQuotaExceeded(user, space)
    return space
  }

  async searchSpaces(userId: string, searchSpaceDto: ValidatedSearchSpaceDto): Promise<SpaceProps[]> {
    const sps: SpaceProps[] = []
    const limit = searchSpaceDto.limit ?? 6
    for (const s of await this.spacesQueries.spaces(userId, true)) {
      if (searchSpaceDto.shareInsidePermission && !haveSpacePermission(s, SPACE_OPERATION.SHARE_INSIDE)) {
        continue
      }
      if (!searchSpaceDto.search || `${s.name} ${s.alias} ${s.description || ''}`.toLowerCase().indexOf(searchSpaceDto.search) > -1) {
        sps.push(s)
      }
      if (sps.length >= limit) {
        break
      }
    }
    return sps
  }

  async listSpacesWithPermissions(user: UserModel): Promise<SpaceEnv[]> {
    return Promise.all(
      (await this.spacesQueries.spaces(user.id, true)).map(async (s) => {
        const space = new SpaceEnv(s)
        await this.filesQuotaManager.setQuotaExceeded(user, space)
        return space
      })
    )
  }

  async listTrashes(user: UserModel): Promise<SpaceTrash[]> {
    const trashes: SpaceTrash[] = []
    const personalTrash: SpaceTrash = {
      id: '',
      name: SPACE_PERSONAL_TITLE,
      alias: SPACE_ALIAS.PERSONAL,
      nb: 0,
      mtime: 0,
      ctime: 0,
      enabled: true
    }
    const spaces: SpaceTrash[] = user.havePermission(USER_PERMISSION.SPACES)
      ? (await this.listSpaces(user.id)).map(({ id, name, alias, enabled }) => ({
          id,
          name,
          alias,
          enabled,
          nb: 0,
          mtime: 0,
          ctime: 0
        }))
      : []
    if (user.havePermission(USER_PERMISSION.PERSONAL_SPACE)) spaces.push(personalTrash)
    for (const space of spaces) {
      const rPath = space.alias === SPACE_ALIAS.PERSONAL ? user.trashPath : SpaceModel.getTrashPath(space.alias)
      try {
        space.nb = 0
        for await (const entry of await fs.opendir(rPath, { bufferSize: DEFAULT_DIRECTORY_BUFFER_SIZE })) {
          if (
            (entry.isDirectory() || entry.isFile()) &&
            !isInternalStorageEntry(entry.name) &&
            (user.preferences.showHiddenFiles || entry.name[0] !== '.')
          ) {
            space.nb++
          }
        }
        if (space.nb) {
          const stats = await fs.stat(rPath)
          space.mtime = stats.mtime.getTime()
          space.ctime = stats.birthtime.getTime()
          trashes.push(space)
        }
      } catch (e) {
        this.logger.error({ tag: this.listTrashes.name, msg: toErrorMessage(e) })
      }
    }
    return trashes
  }

  async getSpace(user: UserModel, spaceId: string): Promise<SpaceProps> {
    const space: SpaceProps = await this.userCanAccessSpace(user, spaceId, true)
    if (space.roots?.length && !user.isAdmin) {
      // remove external path if the current user is not an administrator
      for (const root of space.roots) {
        root.externalPath = null
      }
    }
    return space
  }

  async createSpace(user: UserModel, createOrUpdateSpaceDto: ValidatedCreateOrUpdateSpaceDto): Promise<SpaceProps> {
    /* only users with admin space role can create a space */
    await this.validateManagers(createOrUpdateSpaceDto.managers)
    // create space
    const space: SpaceProps = new SpaceProps({
      name: createOrUpdateSpaceDto.name,
      alias: await this.uniqueSpaceAlias(createOrUpdateSpaceDto.name),
      description: createOrUpdateSpaceDto.description,
      enabled: createOrUpdateSpaceDto.enabled ?? undefined,
      storageQuota: createOrUpdateSpaceDto.storageQuota,
      storageIndexing: createOrUpdateSpaceDto.storageIndexing ?? undefined,
      versionsEnabled: createOrUpdateSpaceDto.versionsEnabled,
      disabledAt: createOrUpdateSpaceDto.enabled ? null : new Date()
    })
    const initialMembers = await this.allowedSpaceMembers(
      user.id,
      space.alias,
      createOrUpdateSpaceDto.members.concat(createOrUpdateSpaceDto.managers)
    )
    const finishMemberChanges = await this.sharesManager
      .inPermissionTransaction(async (transaction) => {
        space.id = await this.spacesQueries.createSpace(space, transaction.tx)
        const { finishMemberChanges } = await this.updateMembers(user, space, initialMembers, transaction)
        await SpaceModel.makePaths(space.alias)
        return finishMemberChanges
      })
      .catch((e: unknown) => {
        this.logger.error({ tag: this.createSpace.name, msg: `unable to create space *${space.alias}* : ${toErrorMessage(e)}` })
        throw new HttpException('Unable to create space', HttpStatus.INTERNAL_SERVER_ERROR)
      })
    if (createOrUpdateSpaceDto.roots?.length) {
      const roots = await this.validateNewRoots(user, space, space.roots, createOrUpdateSpaceDto.roots, [], [])
      const addedRoots = await this.spacesQueries.addSpaceRoots(user.id, space.id, roots)
      // Initial roots are part of the new space and do not produce separate notifications.
      if (addedRoots.length) await this.spacesQueries.clearCachePermissionEntries(space.alias)
    }
    await finishMemberChanges?.()
    // create links after members, user must be a space manager to create links
    await this.sharesManager.createOrUpdateLinksAsMembers(user, space, LINK_TYPE.SPACE, createOrUpdateSpaceDto.links)
    const createdSpace = await this.spacesQueries.getSpaceAsAdminOrManager(user, space.id)
    if (!createdSpace) {
      throw new HttpException('Unable to retrieve the created space', HttpStatus.INTERNAL_SERVER_ERROR)
    }
    return createdSpace
  }

  async updateSpace(user: UserModel, spaceId: string, createOrUpdateSpaceDto: ValidatedCreateOrUpdateSpaceDto): Promise<SpaceProps | null> {
    /* only managers of the space can update it */
    const space: SpaceProps = await this.userCanAccessSpace(user, spaceId, true)
    if (createOrUpdateSpaceDto.roots == null) {
      throw new HttpException('Space roots are required', HttpStatus.BAD_REQUEST)
    }
    await this.validateManagers(createOrUpdateSpaceDto.managers)
    // check and update space info
    let renamedSpaceAlias: string | undefined
    const spaceDiffProps: Partial<SpaceProps> = { modifiedAt: new Date() }
    const props = ['name', 'description', 'enabled', 'storageQuota', 'storageIndexing', 'versionsEnabled'] as const
    for (const prop of props) {
      if (createOrUpdateSpaceDto[prop] !== space[prop]) {
        if (prop === 'name') {
          renamedSpaceAlias = space.alias
          spaceDiffProps.alias = await this.uniqueSpaceAlias(createOrUpdateSpaceDto[prop]!, space.id)
          if (space.alias !== spaceDiffProps.alias) {
            // must move the space to match the new alias
            const spaceLocationWasRenamed: boolean = await this.renameSpaceLocation(space.alias, spaceDiffProps.alias)
            if (!spaceLocationWasRenamed) {
              throw new HttpException('Unable to rename space', HttpStatus.INTERNAL_SERVER_ERROR)
            }
            space.alias = spaceDiffProps.alias
          }
        } else if (prop === 'enabled') {
          spaceDiffProps.disabledAt = createOrUpdateSpaceDto[prop] ? null : new Date()
        } else if (prop === 'versionsEnabled') {
          if (createOrUpdateSpaceDto[prop] === undefined) continue
        }
        ;(spaceDiffProps as Record<string, unknown>)[prop] = createOrUpdateSpaceDto[prop]
      }
    }
    // update in db
    if (!(await this.spacesQueries.updateSpace(spaceId, spaceDiffProps))) {
      throw new HttpException('Unable to update space', HttpStatus.INTERNAL_SERVER_ERROR)
    }
    const previousStorageAlias = renamedSpaceAlias !== space.alias ? renamedSpaceAlias : undefined
    if (renamedSpaceAlias || 'enabled' in spaceDiffProps) {
      await Promise.all([
        this.spacesQueries.clearCachePermissions(space.alias),
        previousStorageAlias && this.spacesQueries.clearCachePermissionEntries(previousStorageAlias)
      ])
    } else if ('versionsEnabled' in spaceDiffProps) {
      await this.spacesQueries.clearCachePermissionEntries(space.alias)
    }
    if (previousStorageAlias || spaceDiffProps.versionsEnabled !== undefined) {
      await this.sharesManager.clearSpaceSharePermissions(spaceId)
    }
    // update quota in cache
    if ('storageQuota' in spaceDiffProps) {
      await this.filesQuotaManager.updateStorageQuota(spaceId, FILE_REPOSITORY.SPACE, spaceDiffProps.storageQuota as number | null)
    }
    // checks & updates members
    const linkMembers: SpaceMemberDto[] = await this.sharesManager.createOrUpdateLinksAsMembers(
      user,
      space,
      LINK_TYPE.SPACE,
      createOrUpdateSpaceDto.links
    )
    const { usersWithoutAccess, removedRootIds, removedLinks, actingMemberRemoved } = await this.updateMembers(user, space, [
      ...createOrUpdateSpaceDto.members,
      ...createOrUpdateSpaceDto.managers,
      ...linkMembers
    ])
    try {
      await this.sharesManager.deleteLinkMembers(removedLinks, LINK_TYPE.SPACE)
    } finally {
      // Apply root changes even if the linked account's disk cleanup needs to be retried.
      const currentRoots = space.roots.filter((root) => !removedRootIds.has(root.id))
      const requestedRoots = createOrUpdateSpaceDto.roots.filter(
        (root) => !removedRootIds.has(root.id) && (!root.owner || !usersWithoutAccess.has(root.owner.id))
      )
      await this.updateRoots(
        user,
        space,
        currentRoots,
        requestedRoots,
        currentRoots.map((root) => root.alias)
      )
    }
    if (actingMemberRemoved) {
      // current manager was removed
      return null
    } else {
      return this.spacesQueries.getSpaceAsAdminOrManager(user, spaceId)
    }
  }

  async deleteSpace(user: UserModel, spaceId: string, deleteSpaceDto?: DeleteSpaceDto) {
    /* only managers of the space can disable it */
    const space: SpaceProps = await this.userCanAccessSpace(user, spaceId, true)
    // only admin can delete the space data, managers can only disable the space for 30 days
    const deleteNow: boolean = user.isAdmin && !!deleteSpaceDto?.deleteNow
    try {
      if (deleteNow) {
        await this.sharesManager.deleteAllLinkMembers(spaceId, LINK_TYPE.SPACE)
      }
      await this.deleteOrDisableSpace(space, deleteNow)
      this.logger.log({ tag: this.deleteSpace.name, msg: `*${space.alias}* (${space.id}) was ${deleteNow ? 'deleted' : 'disabled'}` })
    } catch (e) {
      this.logger.error({
        tag: this.deleteSpace.name,
        msg: `*${space.alias}* (${space.id}) was not ${deleteNow ? 'deleted' : 'disabled'} : ${toErrorMessage(e)}`
      })
      throw new HttpException('Unable to delete space', HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  async getUserRoots(user: UserModel, spaceId: string): Promise<SpaceRootProps[]> {
    /* if user has no permissions on the space an empty array will be returned  */
    return this.spacesQueries.getSpaceRoots(spaceId, user.id)
  }

  async updateUserRoots(user: UserModel, spaceId: string, userRoots: SpaceRootProps[], addOnly: boolean = false): Promise<SpaceRootProps[]> {
    const space = await this.userCanAccessSpace(user, spaceId)
    if (space.role !== SPACE_ROLE.IS_MANAGER && !haveSpacePermission(space, SPACE_OPERATION.SHARE_INSIDE)) {
      this.logger.warn({ tag: this.updateUserRoots.name, msg: `is not allowed to share inside on this space : *${space.alias}* (${space.id})` })
      throw new HttpException('You are not allowed to do this action', HttpStatus.FORBIDDEN)
    }
    // current states
    const spaceRoots: SpaceRootProps[] = await this.spacesQueries.getSpaceRoots(spaceId)
    const aliases = spaceRoots.map((r) => r.alias)
    const names = [...(await dirListFileNames(SpaceModel.getFilesPath(space.alias))), ...spaceRoots.map((r) => r.name)]
    // force owner.id on new user roots (owner is optional and required for the next steps)
    userRoots.forEach((r: SpaceRootProps) => (r.owner = { id: user.id }))
    if (addOnly) {
      // short circuit the `updateRoots` function
      // we need to provide all space roots to avoid collisions on aliases and names for new user roots
      const toAdd: SpaceRootProps[] = await this.validateNewRoots(user, space, spaceRoots, userRoots, aliases, names)
      const addedRoots = await this.spacesQueries.addSpaceRoots(user.id, space.id, toAdd)
      await this.onSpaceRootChanges(space, ACTION.ADD, addedRoots, user).catch((e: Error) =>
        this.logger.error({ tag: this.updateUserRoots.name, msg: toErrorMessage(e) })
      )
      return this.getUserRoots(user, spaceId)
    } else {
      const currentUserRoots: SpaceRootProps[] = spaceRoots.filter((r) => r.owner?.id === user.id)
      await this.updateRoots(user, space, currentUserRoots, userRoots, aliases, names)
      return this.getUserRoots(user, spaceId)
    }
  }

  // Check one declared alias without loading all the space roots.
  async hasRootAlias(spaceId: string, alias: string): Promise<boolean> {
    return !!(await this.spacesQueries.spaceRootExistsForAlias(spaceId, alias))
  }

  async uniqueRootAlias(
    spaceId: string,
    alias: string,
    aliasesAndNames: string[],
    replaceCount = false,
    excludedRootId?: string,
    normalize = false
  ): Promise<string | null> {
    // Resolves a stored space-root alias without renaming filesystem entries.
    // Some WebDAV clients display aliases instead of names, so aliases must also avoid visible file names.
    //
    // aliasesAndNames: aliases and visible file names to avoid; omit the current root's own alias/name when editing.
    // replaceCount: strip the numeric suffix before trying the base alias, then -1, -2, etc.
    // normalize: normalize on creation/explicit renaming; otherwise preserve available aliases when browsing.
    const normalizedNames = new Set(aliasesAndNames.map((name) => name.toLowerCase().normalize('NFC')))
    const aliasExists = async (candidate: string): Promise<boolean> =>
      normalizedNames.has(candidate.toLowerCase().normalize('NFC')) ||
      !!(await this.spacesQueries.spaceRootExistsForAlias(spaceId, candidate, excludedRootId))
    // Browsing only resolves collisions; it must not normalize existing aliases.
    if (!normalize && !(await aliasExists(alias))) {
      return null
    }

    const aliasExtension = path.extname(alias)
    let aliasWithoutExtension: string
    let extension = aliasExtension
    try {
      aliasWithoutExtension = this.createAliasSlug(path.basename(alias, aliasExtension))
      if (normalize && aliasExtension) {
        extension = `.${this.createAliasSlug(aliasExtension.slice(1))}`
      }
    } catch (error) {
      if (!normalize || !(error instanceof HttpException) || error.getStatus() !== HttpStatus.BAD_REQUEST) {
        throw error
      }
      // A symbol-only component must not reject an otherwise valid alias.
      aliasWithoutExtension = this.createAliasSlug(alias)
      extension = ''
    }
    const normalizedAlias = `${aliasWithoutExtension}${extension}`
    const uniqueAlias = await createUniqueAlias(
      aliasWithoutExtension,
      // Browsing must not reuse the normalized alias that already caused a collision.
      async (candidate) => (!normalize && candidate === normalizedAlias) || aliasExists(candidate),
      { extension, replaceCount }
    )
    return uniqueAlias === alias ? null : uniqueAlias
  }

  async deleteExpiredSpaces() {
    /* Removes spaces that have been disabled for more than 30 days */
    const props: (keyof Space)[] = ['id', 'name', 'alias', 'disabledAt']
    for (const space of await this.spacesQueries.selectSpaces(props, [eq(spaces.enabled, false), isNotNull(spaces.disabledAt)])) {
      const disabled = new Date(space.disabledAt!)
      disabled.setDate(disabled.getDate() + SPACE_MAX_DISABLED_DAYS)
      if (new Date() > disabled) {
        try {
          await this.sharesManager.deleteAllLinkMembers(space.id!, LINK_TYPE.SPACE)
          await this.deleteOrDisableSpace(space as SpaceIdentity, true)
          this.logger.log({ tag: this.deleteExpiredSpaces.name, msg: `space *${space.alias}* (${space.id}) was deleted` })
        } catch (e) {
          this.logger.error({
            tag: this.deleteExpiredSpaces.name,
            msg: `space *${space.alias}* (${space.id}) was not deleted : ${toErrorMessage(e)}`
          })
        }
      }
    }
  }

  async listSpaceShares(user: UserModel, spaceId: string): Promise<ShareChild[]> {
    await this.userIsAdminOrSpaceManager(user, spaceId)
    return this.sharesManager.listSpaceShares(spaceId)
  }

  async getSpaceShare(user: UserModel, spaceId: string, shareId: string): Promise<ShareProps> {
    await this.userIsAdminOrSpaceManager(user, spaceId, shareId)
    return this.sharesManager.getShareWithMembers(user, shareId, true)
  }

  async updateSpaceShare(
    user: UserModel,
    spaceId: string,
    shareId: string,
    createOrUpdateShareDto: ValidatedCreateOrUpdateShareDto
  ): Promise<ShareProps> {
    await this.userIsAdminOrSpaceManager(user, spaceId, shareId)
    return this.sharesManager.updateShare(user, shareId, createOrUpdateShareDto, true)
  }

  async deleteSpaceShare(user: UserModel, spaceId: string, shareId: string): Promise<void> {
    await this.userIsAdminOrSpaceManager(user, spaceId, shareId)
    return this.sharesManager.deleteShare(user, shareId, true)
  }

  async getSpaceShareLink(user: UserModel, spaceId: string, shareId: string): Promise<ShareLink> {
    await this.userIsAdminOrSpaceManager(user, spaceId, shareId)
    return this.sharesManager.getShareLink(user, shareId, true)
  }

  async captureSpaceGroupRevocation(
    memberships: Pick<UserGroup, 'userId' | 'groupId'>[],
    transaction: SharePermissionTransaction
  ): Promise<() => Promise<void>> {
    const userIdsByGroup = new Map<string, Set<string>>()
    for (const { groupId, userId } of memberships) {
      if (!userIdsByGroup.has(groupId)) userIdsByGroup.set(groupId, new Set())
      userIdsByGroup.get(groupId)!.add(userId)
    }

    // Capture group grants before deleting the group or its memberships. Only these users lose each grant.
    const affectedSpaces = new Map<string, { space: SpaceIdentity; removedGrants: SpaceMemberDto[] }>()
    const grants = userIdsByGroup.size ? await this.spacesQueries.spaceGroupGrants([...userIdsByGroup.keys()], transaction.tx) : []
    for (const { space, groupId, permissions } of grants) {
      if (!affectedSpaces.has(space.id)) affectedSpaces.set(space.id, { space, removedGrants: [] })
      for (const id of userIdsByGroup.get(groupId)!) {
        affectedSpaces.get(space.id)!.removedGrants.push({
          id,
          type: MEMBER_TYPE.USER,
          spaceRole: SPACE_ROLE.IS_MEMBER,
          permissions,
          linkSettings: null
        })
      }
    }

    return async () => {
      if (affectedSpaces.size) {
        const userIds = [...new Set(memberships.map(({ userId }) => userId))]
        transaction.afterCommit.push(() => this.spacesQueries.clearSpaceMemberCaches('*', userIds))
      }
      for (const { space, removedGrants } of affectedSpaces.values()) {
        const remainingGrants = await this.spacesQueries.spaceUserGrants(space.id, [...new Set(removedGrants.map(({ id }) => id))], transaction.tx)
        const changes = await this.sharesManager.diffSpaceMemberPermissions(remainingGrants, removedGrants, [], transaction, new Map())
        if (changes.usersWithoutAccess.size) {
          const roots = await this.spacesQueries.getSpaceRoots(space.id, undefined, transaction.tx)
          const removedRoots = await this.removeMemberRoots(space.id, roots, changes.usersWithoutAccess, transaction)
          if (removedRoots.length) {
            transaction.afterCommit.push(async () => {
              await this.spacesQueries.clearCachePermissionEntries(space.alias)
              await this.onSpaceRootChanges(space, ACTION.DELETE, removedRoots).catch((e: Error) =>
                this.logger.error({ tag: this.captureSpaceGroupRevocation.name, msg: toErrorMessage(e) })
              )
            })
          }
        }
        await this.sharesManager.updateSharesFromSpace(space.id, changes, transaction)
      }
    }
  }

  private async updateMembers(
    user: UserModel,
    space: SpaceProps,
    currentMembers: SpaceMemberDto[],
    creationTransaction?: SharePermissionTransaction
  ) {
    if (space.members.length === 0 && currentMembers.length === 0) {
      return {
        usersWithoutAccess: new Set<string>(),
        removedRootIds: new Set<string>(),
        removedLinks: [],
        actingMemberRemoved: false,
        finishMemberChanges: undefined
      }
    }
    const previousMembers: SpaceMemberDto[] = spaceMemberSchema.array().parse(space.members)
    // diff
    const [add, update, remove] = diffCollection(previousMembers, currentMembers, ['permissions', 'spaceRole'], ['id', 'type'])

    const toAdd = creationTransaction ? add : await this.allowedSpaceMembers(user.id, space.alias, add)
    const toRemove: SpaceMemberDto[] = remove.filter((m) => !m.linkId)
    const shouldPropagate = update.length > 0 || toRemove.length > 0
    const addsGroup = toAdd.some((member) => member.type === MEMBER_TYPE.GROUP || member.type === MEMBER_TYPE.PGROUP)
    const saveMembers = async (transaction?: SharePermissionTransaction) => {
      const { status, applied } = await this.spacesQueries.updateMembers(space.id, toAdd, convertDiffUpdate(update), toRemove, transaction?.tx)
      const usersByGroup = new Map<string, string[]>()
      const userIds = new Set<string>()
      for (const { member } of applied) {
        if (member.type === MEMBER_TYPE.GROUP || member.type === MEMBER_TYPE.PGROUP) {
          usersByGroup.set(member.id, [])
        } else {
          userIds.add(member.id)
        }
      }
      const groupsChanged = usersByGroup.size > 0
      if (groupsChanged) {
        // Use the same group membership snapshot for propagation, cache invalidation and notifications.
        for (const { groupId, userId } of await this.usersQueries.groupMemberships([...usersByGroup.keys()], undefined, transaction?.tx)) {
          usersByGroup.get(groupId)!.push(userId)
          userIds.add(userId)
        }
      }

      let removedRoots: SpaceRootProps[] = []
      let usersWithoutAccess = new Set<string>()
      if (transaction && shouldPropagate) {
        const savedMembers = savedMembersForPropagation(previousMembers, applied)
        const [, updatedMembers, removedMembers] = diffCollection(previousMembers, savedMembers, ['permissions', 'spaceRole'], ['id', 'type'])
        const reducedMembers = updatedMembers.flatMap(({ object, permissions, spaceRole }) => {
          if (object.spaceRole === SPACE_ROLE.IS_MANAGER) return []
          const previousPermissions = spaceRole?.old === SPACE_ROLE.IS_MANAGER ? SPACE_ALL_OPERATIONS : (permissions?.old ?? '')
          const rmPermissions = differencePermissions(previousPermissions, object.permissions ?? '').filter(
            (permission) => permission !== SPACE_OPERATION.SHARE_INSIDE
          ) as SPACE_OPERATION[]
          return rmPermissions.length ? [{ object, rmPermissions }] : []
        })
        const permissionChanges = await this.sharesManager.diffSpaceMemberPermissions(
          savedMembers,
          removedMembers,
          reducedMembers,
          transaction,
          usersByGroup
        )
        usersWithoutAccess = permissionChanges.usersWithoutAccess
        if (usersWithoutAccess.size) {
          removedRoots = await this.removeMemberRoots(space.id, space.roots, usersWithoutAccess, transaction)
        }
        await this.sharesManager.updateSharesFromSpace(space.id, permissionChanges, transaction)
      }

      return { status, usersWithoutAccess, removedRoots, userIds, groupsChanged, usersByGroup }
    }
    const { status, usersWithoutAccess, removedRoots, userIds, groupsChanged, usersByGroup } =
      !creationTransaction && (shouldPropagate || addsGroup)
        ? await this.sharesManager.inPermissionTransaction(saveMembers)
        : await saveMembers(creationTransaction)

    const finishMemberChanges = async () => {
      // Group changes and removed roots clear the space ACL once, while lists stay scoped to affected users.
      await this.spacesQueries.clearSpaceMemberCaches(space.alias, [...userIds], groupsChanged || removedRoots.length > 0)

      if (removedRoots.length) {
        await this.onSpaceRootChanges(space, ACTION.DELETE, removedRoots, user).catch((e: Error) =>
          this.logger.error({ tag: this.updateMembers.name, msg: toErrorMessage(e) })
        )
      }

      const usersForAction = (action: ACTION.ADD | ACTION.DELETE) => {
        // A confirmed missing grant is replayed for propagation but is not a new deletion to notify.
        const { userIds, groupIds } = status[action]
        const recipients = new Set([...userIds, ...groupIds.flatMap((id) => usersByGroup.get(id) ?? [])])
        recipients.delete(user.id)
        return recipients
      }
      const addedUsers = usersForAction(ACTION.ADD)
      if (addedUsers.size) {
        try {
          const firstAccessUsers = await this.firstSpaceAccessUsers(previousMembers, usersByGroup, addedUsers)
          this.notifySpaceMembers(space, ACTION.ADD, firstAccessUsers)
        } catch (e) {
          this.logger.error({ tag: this.updateMembers.name, msg: toErrorMessage(e) })
        }
      }
      const removedUsers = [...usersForAction(ACTION.DELETE)].filter((id) => usersWithoutAccess.has(id))
      this.notifySpaceMembers(space, ACTION.DELETE, removedUsers)
    }
    if (!creationTransaction) await finishMemberChanges()

    return {
      usersWithoutAccess,
      removedRootIds: new Set(removedRoots.map(({ id }) => id)),
      removedLinks: remove.filter((member) => !!member.linkId),
      actingMemberRemoved: status[ACTION.DELETE].userIds.includes(user.id),
      finishMemberChanges
    }
  }

  private async firstSpaceAccessUsers(
    previousMembers: SpaceMemberDto[],
    usersByGroup: ReadonlyMap<string, string[]>,
    candidates: Set<string>
  ): Promise<string[]> {
    const uncheckedGroupIds: string[] = []
    for (const member of previousMembers) {
      if (!candidates.size) return []
      if (member.type !== MEMBER_TYPE.GROUP && member.type !== MEMBER_TYPE.PGROUP) {
        candidates.delete(member.id)
      } else {
        const groupUsers = usersByGroup.get(member.id)
        if (groupUsers) {
          for (const id of groupUsers) candidates.delete(id)
        } else {
          uncheckedGroupIds.push(member.id)
        }
      }
    }
    // Check remaining candidates for prior access through groups outside the snapshot.
    if (candidates.size && uncheckedGroupIds.length) {
      for (const { userId } of await this.usersQueries.groupMemberships(uncheckedGroupIds, [...candidates])) {
        candidates.delete(userId)
      }
    }
    return [...candidates]
  }

  private async allowedSpaceMembers(userId: string, spaceAlias: string, members: SpaceMemberDto[]): Promise<SpaceMemberDto[]> {
    if (!members.length) return members
    const [userIdsWhitelist, groupIdsWhitelist] = await Promise.all([
      this.usersQueries.usersWhitelist(userId),
      this.usersQueries.groupsWhitelist(userId)
    ])
    return members.filter((member) => {
      if (
        ((member.type === MEMBER_TYPE.USER || member.type === MEMBER_TYPE.GUEST) && !userIdsWhitelist.includes(member.id)) ||
        ((member.type === MEMBER_TYPE.GROUP || member.type === MEMBER_TYPE.PGROUP) && !groupIdsWhitelist.includes(member.id))
      ) {
        this.logger.warn({
          tag: this.allowedSpaceMembers.name,
          msg: `cannot add ${member.type} (${member.id}) to space *${spaceAlias}* : not in the members whitelist`
        })
        return false
      }
      return true
    })
  }

  private async validateManagers(managers: SpaceMemberDto[]): Promise<void> {
    const managersHaveUserRole = await this.usersQueries.usersHaveRole(
      managers.map((manager) => manager.id),
      USER_ROLE.USER
    )
    if (managers.some((manager) => manager.type !== MEMBER_TYPE.USER) || !managersHaveUserRole) {
      throw new HttpException('Only users can be space managers', HttpStatus.BAD_REQUEST)
    }
  }

  private async updateRoots(
    user: UserModel,
    space: SpaceIdentity,
    curRoots: SpaceRootProps[],
    newRoots: SpaceRootProps[],
    aliases: string[],
    names?: string[]
  ) {
    // diff
    const [add, toUpdate, toRemove] = diffCollection(curRoots, newRoots, ['name', 'alias', 'permissions'])
    names ??=
      add.length || toUpdate.some(({ alias, name }) => alias || name)
        ? [...(await dirListFileNames(SpaceModel.getFilesPath(space.alias))), ...curRoots.map((root) => root.name)]
        : []

    // update
    for (const props of toUpdate) {
      const root = props.object
      if (props.alias) {
        const aliasesAndNames = aliases.concat(names)
        const currentName = props.name ? props.name.old : root.name
        for (const currentValue of [props.alias.old, currentName]) {
          const currentValueIndex = aliasesAndNames.findIndex((aliasOrName: string) => aliasOrName.toLowerCase() === currentValue.toLowerCase())
          if (currentValueIndex > -1) {
            aliasesAndNames.splice(currentValueIndex, 1)
          }
        }
        props.alias.new = (await this.uniqueRootAlias(space.id, props.alias.new, aliasesAndNames, true, root.id, true)) || props.alias.new
        // update aliases list for next roots
        const currentAliasIndex = aliases.indexOf(props.alias.old)
        if (currentAliasIndex > -1) {
          aliases.splice(currentAliasIndex, 1, props.alias.new)
        } else {
          aliases.push(props.alias.new)
        }
      }
      if (props.name) {
        props.name.new = this.uniqueRootName(props.name.new, names) || props.name.new
        // update names list for next roots
        const currentNameIndex = names.lastIndexOf(props.name.old)
        if (currentNameIndex > -1) {
          names.splice(currentNameIndex, 1, props.name.new)
        } else {
          names.push(props.name.new)
        }
      }
    }

    // format actions
    const toAdd = await this.validateNewRoots(user, space, curRoots, add, aliases, names)

    if (toAdd.length) {
      const addedRoots = await this.spacesQueries.addSpaceRoots(user.id, space.id, toAdd)
      await this.onSpaceRootChanges(space, ACTION.ADD, addedRoots, user).catch((e: Error) =>
        this.logger.error({ tag: this.updateRoots.name, msg: toErrorMessage(e) })
      )
    }

    if (toUpdate.length) {
      await this.sharesManager.inPermissionTransaction(async (transaction) => {
        const savedRoots = new Map<string, SpaceRootProps>()
        for (const { object, ...changes } of convertDiffUpdate(toUpdate)) {
          if (changes.permissions !== undefined) {
            const root = await this.spacesQueries.lockRootOwner(space.id, object.id, transaction.tx)
            if (!root || (root.ownerId == null ? !user.isAdmin : root.ownerId !== user.id)) {
              delete changes.permissions
            }
          }
          if (!Object.keys(changes).length) continue
          if (!(await this.spacesQueries.updateRoot(changes, { id: object.id, spaceId: space.id }, transaction.tx))) {
            throw new HttpException('Unable to update space root', HttpStatus.INTERNAL_SERVER_ERROR)
          }
          const previous = savedRoots.get(object.id) ?? curRoots.find(({ id }) => id === object.id)!
          savedRoots.set(object.id, { ...previous, ...changes })
        }
        if (!savedRoots.size) return

        // Compare the final saved state with the original grants, even for repeated updates to one root.
        const rmRootPermissions: SpaceRootPermissionUpdate[] = []
        let externalRootPermissionsIncreased = false
        for (const previous of curRoots) {
          const saved = savedRoots.get(previous.id)
          if (!saved) continue
          const rmPermissions = differencePermissions(previous.permissions, saved.permissions) as SPACE_OPERATION[]
          if (rmPermissions.length) rmRootPermissions.push({ id: saved.id, rmPermissions })
          if (saved.externalPath) externalRootPermissionsIncreased ||= differencePermissions(saved.permissions, previous.permissions).length > 0
        }
        await this.sharesManager.updateSharesFromSpaceRoots(space.id, rmRootPermissions, transaction)
        transaction.afterCommit.push(() => this.spacesQueries.clearCachePermissionEntries(space.alias))
        if (externalRootPermissionsIncreased) {
          // A higher cap can make stored permissions effective again on shares of files moved into the root.
          transaction.afterCommit.push(() => this.sharesManager.clearSpaceSharePermissions(space.id))
        }
      })
    }

    if (toRemove.length) {
      // Removing an external root can cascade to anchors whose files were moved there.
      toRemove.sort((a, b) => Number(!!a.externalPath) - Number(!!b.externalPath))
      await this.sharesManager.inPermissionTransaction(async (transaction) => {
        for (const root of toRemove) {
          await this.removeSpaceRoot(space.id, root.id, transaction)
        }
        transaction.afterCommit.push(() => this.spacesQueries.clearCachePermissionEntries(space.alias))
      })
      await this.onSpaceRootChanges(space, ACTION.DELETE, toRemove, user).catch((e: Error) =>
        this.logger.error({ tag: this.removeSpaceRoot.name, msg: toErrorMessage(e) })
      )
    }
  }

  private async removeMemberRoots(
    spaceId: string,
    roots: SpaceRootProps[],
    usersWithoutAccess: ReadonlySet<string>,
    transaction: SharePermissionTransaction
  ): Promise<SpaceRootProps[]> {
    const removedRoots = roots.filter((root) => root.owner && usersWithoutAccess.has(root.owner.id))
    // Remove anchored branches first so deep branches are handled by the root deletion.
    for (const root of removedRoots) await this.removeSpaceRoot(spaceId, root.id, transaction)
    return removedRoots
  }

  private async removeSpaceRoot(spaceId: string, rootId: string, transaction: SharePermissionTransaction): Promise<void> {
    await this.sharesManager.removeSharesFromSpaceRoot(spaceId, rootId, transaction)
    if (!(await this.spacesQueries.removeRoot(spaceId, rootId, transaction.tx))) {
      throw new HttpException('Unable to delete space root', HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  private async validateNewRoots(
    user: UserModel,
    space: SpaceIdentity,
    curRoots: SpaceRootProps[],
    newRoots: SpaceRootProps[],
    aliases: string[],
    names: string[]
  ): Promise<SpaceRootProps[]> {
    const toAdd: SpaceRootProps[] = []
    for (const r of newRoots) {
      if (r.externalPath && !user.isAdmin) {
        this.logger.warn({
          tag: this.validateNewRoots.name,
          msg: `ignore new root *${r.alias}* (${r.externalPath}) : adding an external path requires the admin role`
        })
        continue
      }
      const rPath = r.externalPath || path.join(user.filesPath, r.file.path)
      if (!(await isPathExists(rPath))) {
        this.logger.warn({ tag: this.validateNewRoots.name, msg: `ignore new root *${r.alias}* : *${rPath}* does not exist` })
        continue
      }
      // check if a parent exists for an externalPath or if the file (or parent) is already anchored
      let rExists: SpaceRootProps | undefined
      if (r.externalPath) {
        const externalPath = r.externalPath
        rExists = curRoots.find((cr) => cr.externalPath && externalPath.startsWith(cr.externalPath))
      } else {
        rExists = curRoots.find(
          (cr) =>
            (r.file.id != null && cr.file?.id === r.file.id) || (cr.owner?.id === r.owner.id && cr.file?.path && r.file.path.startsWith(cr.file.path))
        )
      }
      if (rExists) {
        this.logger.warn({
          tag: this.validateNewRoots.name,
          msg: `ignore new root *${r.alias}* (${r.externalPath || r.file.path}) (${r.file?.id}) : parent or file already exists in roots`
        })
        continue
      }
      // keep the file id (maybe already in db)
      if (!r.externalPath) {
        r.file = { ...(await getProps(rPath, r.file.path)), id: r.file.id }
      }
      r.alias = (await this.uniqueRootAlias(space.id, r.alias, aliases.concat(names), true, undefined, true)) || r.alias
      // update aliases list for next roots
      aliases.push(r.alias)
      r.name = this.uniqueRootName(r.name, names) || r.name
      // update names list for next roots
      names.push(r.name)
      // reset id
      r.id = ''
      toAdd.push(r)
    }
    return toAdd
  }

  private async deleteOrDisableSpace(space: SpaceIdentity, deleteNow: boolean = false) {
    if (!deleteNow) {
      await this.spacesQueries.deleteSpace(space.id)
      await this.spacesQueries.clearCachePermissions(space.alias)
      return
    }

    const memberIds = await this.spacesQueries.getSpaceMemberIds(space.id)
    await this.sharesManager.inPermissionTransaction(async (transaction) => {
      // Capture and delete affected shares before the space's foreign-key cascades run.
      await this.sharesManager.removeSharesFromSpace(space.id, transaction)
      await this.spacesQueries.deleteSpace(space.id, true, transaction.tx)
      transaction.afterCommit.push(() => this.spacesQueries.clearCachePermissions(space.alias))
    })
    this.notifySpaceDeletion(space, memberIds).catch((e: Error) => this.logger.error({ tag: this.deleteOrDisableSpace.name, msg: toErrorMessage(e) }))
    this.spacesQueries.cache
      .del(genQuotaCacheKey(space.id, FILE_REPOSITORY.SPACE))
      .catch((e: Error) => this.logger.error({ tag: this.deleteOrDisableSpace.name, msg: toErrorMessage(e) }))
    await this.deleteSpaceLocation(space.alias)
  }

  private async deleteSpaceLocation(spaceAlias: string) {
    const spaceLocation = SpaceModel.getHomePath(spaceAlias)
    if (await isPathExists(spaceLocation)) {
      await removeFiles(spaceLocation)
      this.logger.warn({ tag: this.deleteSpaceLocation.name, msg: `space *${spaceAlias}* location was deleted` })
    } else {
      this.logger.warn({ tag: this.deleteSpaceLocation.name, msg: `space *${spaceAlias}* location does not exist : ${spaceLocation}` })
    }
  }

  private async renameSpaceLocation(oldSpaceAlias: string, newSpaceAlias: string): Promise<boolean> {
    const currentSpaceLocation: string = SpaceModel.getHomePath(oldSpaceAlias)
    if (await isPathExists(currentSpaceLocation)) {
      const newSpaceLocation: string = SpaceModel.getHomePath(newSpaceAlias)
      if (await isPathExists(newSpaceLocation)) {
        this.logger.warn({ tag: this.renameSpaceLocation.name, msg: `*${newSpaceAlias}* home path already exists : ${newSpaceLocation}` })
        return false
      } else {
        try {
          await moveFiles(currentSpaceLocation, newSpaceLocation)
          return true
        } catch (e) {
          // try to restore
          await moveFiles(newSpaceLocation, currentSpaceLocation, true)
          this.logger.error({
            tag: this.renameSpaceLocation.name,
            msg: `unable to rename space location from *${currentSpaceLocation}* to *${newSpaceLocation}* : ${toErrorMessage(e)}`
          })
          return false
        }
      }
    } else {
      this.logger.warn({ tag: this.renameSpaceLocation.name, msg: `*${oldSpaceAlias}* space location does not exist : ${currentSpaceLocation}` })
      return false
    }
  }

  private async uniqueSpaceAlias(name: string, excludedSpaceId?: string): Promise<string> {
    const base = this.createAliasSlug(name).replace(regExpNumberSuffix, '')
    const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(base)
    for (let count = 0; ; count += 1) {
      const suffix = count ? `-${count}` : ''
      let bytes = Buffer.byteLength(suffix, 'utf8')
      let prefix = ''
      // Space aliases are directory names: reserve the suffix within a 255-byte UTF-8 component.
      for (const { segment } of graphemes) {
        const segmentBytes = Buffer.byteLength(segment, 'utf8')
        if (bytes + segmentBytes > 255) break
        prefix += segment
        bytes += segmentBytes
      }
      // Truncation can leave no letters or numbers; keep a usable base in that case.
      prefix = prefix.replace(/-+$/g, '')
      const alias = `${regExpLetterOrNumber.test(prefix) ? prefix : 'space'}${suffix}`
      if (alias === SPACE_ALIAS.PERSONAL || (await this.spacesQueries.spaceExistsForAlias(alias, excludedSpaceId))) continue
      // A deleted space may still have files if its directory removal failed.
      if (excludedSpaceId === undefined && (await isPathExists(SpaceModel.getHomePath(alias)))) continue
      return alias
    }
  }

  private createAliasSlug(name: string): string {
    try {
      return createSlug(name)
    } catch (e) {
      if (e instanceof InvalidSlugError) {
        throw new HttpException(e.message, HttpStatus.BAD_REQUEST)
      }
      throw e
    }
  }

  private async userCanAccessSpace(user: UserModel, spaceId: string, asManager: true): Promise<SpaceProps>
  private async userCanAccessSpace(user: UserModel, spaceId: string, asManager?: false): Promise<SpaceIdentity>
  private async userCanAccessSpace(user: UserModel, spaceId: string, asManager: boolean = false): Promise<SpaceIdentity> {
    if (asManager) {
      // Get all space details if user is a manager
      const space = await this.spacesQueries.getSpaceAsAdminOrManager(user, spaceId)
      if (!space) {
        this.logger.warn({ tag: this.userCanAccessSpace.name, msg: `space (${spaceId}) not found or not authorized for user (${user.id})` })
        throw new HttpException('Unauthorized', HttpStatus.FORBIDDEN)
      }
      return space
    } else {
      const [space]: SpaceProps[] = await this.spacesQueries.spaces(user.id, true, spaceId)
      if (!space) {
        this.logger.warn({ tag: this.userCanAccessSpace.name, msg: `space (${spaceId}) not found or not authorized for user (${user.id})` })
        throw new HttpException('Space not found', HttpStatus.NOT_FOUND)
      }
      return space
    }
  }

  private async userIsAdminOrSpaceManager(user: UserModel, spaceId: string, shareId?: string): Promise<void> {
    if (!(await this.spacesQueries.userIsAdminOrSpaceManager(user, spaceId, shareId))) {
      this.logger.warn({ tag: this.userIsAdminOrSpaceManager.name, msg: `space (${spaceId}) not found or not authorized for user (${user.id})` })
      throw new HttpException('Unauthorized', HttpStatus.FORBIDDEN)
    }
  }

  private async notifySpaceDeletion(
    space: SpaceIdentity,
    members: {
      groupIds: string[]
      userIds: string[]
    }
  ) {
    const groupMembers = await this.usersQueries.groupMemberships(members.groupIds)
    this.notifySpaceMembers(space, ACTION.DELETE_PERMANENTLY, [...new Set([...groupMembers.map(({ userId }) => userId), ...members.userIds])])
  }

  private notifySpaceMembers(space: SpaceIdentity, action: ACTION.ADD | ACTION.DELETE | ACTION.DELETE_PERMANENTLY, memberIds: string[]) {
    if (!memberIds.length) return

    const notification: NotificationContent = {
      app: NOTIFICATION_APP.SPACES,
      event: NOTIFICATION_APP_EVENT.SPACES[action],
      element: space.name,
      url: ''
    }
    this.notificationsManager
      .create(memberIds, notification, { action })
      .catch((e: Error) => this.logger.error({ tag: this.notifySpaceMembers.name, msg: toErrorMessage(e) }))
  }

  private async onSpaceRootChanges(
    space: SpaceIdentity,
    action: ACTION.ADD | ACTION.DELETE,
    roots: SpaceRootProps[],
    user?: UserModel
  ): Promise<void> {
    if (!roots.length) return
    if (action === ACTION.ADD) await this.spacesQueries.clearCachePermissionEntries(space.alias)

    const { groupIds, userIds } = await this.spacesQueries.getSpaceMemberIds(space.id)
    const groupMembers = await this.usersQueries.groupMemberships(groupIds)
    const memberIds = new Set([...groupMembers.map(({ userId }) => userId), ...userIds])
    if (user) memberIds.delete(user.id)
    if (!memberIds.size) return

    for (const root of roots) {
      const notification: NotificationContent = {
        app: NOTIFICATION_APP.SPACE_ROOTS,
        event: NOTIFICATION_APP_EVENT.SPACE_ROOTS[action],
        element: root.name,
        url: `${SPACE_REPOSITORY.FILES}/${space.name}`
      }
      this.notificationsManager
        .create([...memberIds], notification, { author: user, action })
        .catch((e: Error) => this.logger.error({ tag: this.onSpaceRootChanges.name, msg: toErrorMessage(e) }))
    }
  }
}
