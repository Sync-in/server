import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common'
import { FastifyReply } from 'fastify'
import { AuthManager } from '../../../authentication/auth.service.js'
import { LoginResponseDto } from '../../../authentication/dto/login-response.dto.js'
import { toErrorMessage } from '../../../common/errors.js'
import { anonymizePassword, hashPassword } from '../../../common/functions.js'
import type { DBTransaction } from '../../../infrastructure/database/interfaces/database.interface.js'
import { isPathExists, moveFiles, removeFiles } from '../../files/core/utils/files.js'
import { USER_ERROR } from '../constants/errors.js'
import { GROUP_TYPE } from '../constants/group.js'
import { USER_NOTIFICATION, USER_ROLE } from '../constants/user.js'
import type { CreateOrUpdateGroupDto } from '../dto/create-or-update-group.dto.js'
import type { CreateUserDto, UpdateUserDto, UpdateUserFromGroupDto } from '../dto/create-or-update-user.dto.js'
import type { DeleteUserDto } from '../dto/delete-user.dto.js'
import type { ValidatedAdminSearchMembersDto } from '../dto/search-members.dto.js'
import type { AdminGroup } from '../interfaces/admin-group.interface.js'
import type { AdminUser } from '../interfaces/admin-user.interface.js'
import type { GroupBrowse } from '../interfaces/group-browse.interface.js'
import type { GuestUser } from '../interfaces/guest-user.interface.js'
import type { Member } from '../interfaces/member.interface.js'
import { UserModel } from '../models/user.model.js'
import type { User } from '../schemas/user.interface.js'
import { isValidUserLogin } from '../utils/login.js'
import { AdminUsersQueries } from './admin-users-queries.service.js'
import { GroupsManager } from './groups-manager.service.js'
import { FilesQuotaManager } from '../../files/quota/services/files-quota-manager.service.js'
import { FILE_REPOSITORY } from '../../files/core/constants/operations.js'

@Injectable()
export class AdminUsersManager {
  private readonly logger = new Logger(AdminUsersManager.name)

  constructor(
    private readonly authManager: AuthManager,
    private readonly filesQuotaManager: FilesQuotaManager,
    private readonly adminQueries: AdminUsersQueries,
    private readonly groupsManager: GroupsManager
  ) {}

  listUsers(): Promise<AdminUser[]> {
    return this.adminQueries.listUsers()
  }

  async getUser(userId: string): Promise<AdminUser> {
    const user = await this.adminQueries.listUsers(userId)
    this.checkUser(user, true)
    return user
  }

  async getGuest(guestId: string): Promise<GuestUser> {
    const user = await this.adminQueries.usersQueries.listGuests(guestId, undefined, true)
    this.checkUser(user, true)
    return user
  }

  async createUserOrGuest(
    createUserDto: CreateUserDto,
    userRole: USER_ROLE.GUEST,
    asAdmin: boolean,
    guestGroupOperatorId?: string
  ): Promise<GuestUser>
  async createUserOrGuest(createUserDto: CreateUserDto, userRole: USER_ROLE, asAdmin: true): Promise<AdminUser | GuestUser>
  async createUserOrGuest(createUserDto: CreateUserDto, userRole: USER_ROLE, asAdmin?: false): Promise<UserModel>
  async createUserOrGuest(
    createUserDto: CreateUserDto,
    userRole: USER_ROLE = USER_ROLE.USER,
    asAdmin = false,
    guestGroupOperatorId?: string
  ): Promise<UserModel | AdminUser | GuestUser> {
    this.validateUserLogin(createUserDto.login)
    await this.loginOrEmailAlreadyUsed(createUserDto.login, createUserDto.email)
    if (await isPathExists(UserModel.getHomePath(createUserDto.login))) {
      throw new HttpException(USER_ERROR.SPACE_ALREADY_EXISTS, HttpStatus.CONFLICT)
    }
    try {
      createUserDto.password = await hashPassword(createUserDto.password)
      const userId = await this.adminQueries.usersQueries.createUserOrGuest(createUserDto, userRole, guestGroupOperatorId)
      const { groups: _groups, managers: _managers, ...userProperties } = createUserDto
      const user = new UserModel({
        ...userProperties,
        id: userId,
        role: userRole,
        isActive: userProperties.isActive ?? true,
        notification: userProperties.notification ?? USER_NOTIFICATION.APPLICATION_EMAIL,
        permissions: userProperties.permissions ?? ''
      })
      this.logger.log({
        tag: this.createUserOrGuest.name,
        msg: `${USER_ROLE[userRole]} (${userId}) was created : ${JSON.stringify(anonymizePassword(createUserDto))}`
      })
      void this.adminQueries.usersQueries.clearWhiteListCaches('*')
      await user.makePaths()
      if (userRole <= USER_ROLE.USER) {
        return asAdmin ? this.getUser(user.id) : user
      } else {
        return asAdmin ? this.getGuest(user.id) : user
      }
    } catch (e) {
      this.logger.error({ tag: this.createUserOrGuest.name, msg: `unable to create user *${createUserDto.login}* : ${toErrorMessage(e)}` })
      throw new HttpException(USER_ERROR.UNABLE_TO_CREATE, HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  async updateUserOrGuest(userId: string, updateUserDto: UpdateUserDto): Promise<AdminUser>
  async updateUserOrGuest(userId: string, updateUserDto: UpdateUserDto, userRole: USER_ROLE.GUEST, guestGroupOperatorId?: string): Promise<GuestUser>
  async updateUserOrGuest(
    userId: string,
    updateUserDto: UpdateUserDto,
    userRole: USER_ROLE.USER | USER_ROLE.GUEST = USER_ROLE.USER,
    guestGroupOperatorId?: string
  ): Promise<AdminUser | GuestUser> {
    const user: AdminUser & GuestUser = userRole === USER_ROLE.USER ? await this.getUser(userId) : await this.getGuest(userId)
    const updateUser: Partial<User> = {}
    let updateUserGroups: { add: string[]; delete: string[] } = { add: [], delete: [] }
    const currentGroupIds = user.groups?.map(({ id }) => id) ?? []
    const delegatedGroupUpdate =
      guestGroupOperatorId !== undefined && Array.isArray(updateUserDto.groups)
        ? { operatorId: guestGroupOperatorId, requestedIds: updateUserDto.groups }
        : undefined
    const groupChanges = (requestedGroupIds: string[], managedGroupIds?: ReadonlySet<string>) => ({
      add: requestedGroupIds.filter((id) => !currentGroupIds.includes(id) && (managedGroupIds?.has(id) ?? true)),
      delete: currentGroupIds.filter((id) => !requestedGroupIds.includes(id) && (managedGroupIds?.has(id) ?? true))
    })

    for (const [k, v] of Object.entries(updateUserDto) as { [K in keyof UpdateUserDto]-?: [K, UpdateUserDto[K]] }[keyof UpdateUserDto][]) {
      switch (k) {
        case 'login':
          if (user.login === v) {
            break
          }
          this.validateUserLogin(v as string)
          if (await this.adminQueries.usersQueries.checkUserExists(v as string)) {
            throw new HttpException(USER_ERROR.LOGIN_ALREADY_USED, HttpStatus.FORBIDDEN)
          }
          if (userRole === USER_ROLE.USER || userRole === USER_ROLE.GUEST) {
            if (!(await this.renameUserSpace(user.login, v as string))) {
              throw new HttpException(USER_ERROR.UNABLE_TO_RENAME_SPACE, HttpStatus.INTERNAL_SERVER_ERROR)
            }
          }
          updateUser.login = v as string
          break
        case 'email':
          if (user.email === v) {
            break
          }
          if (await this.adminQueries.usersQueries.checkUserExists(null, v as string)) {
            throw new HttpException(USER_ERROR.EMAIL_ALREADY_USED, HttpStatus.FORBIDDEN)
          }
          updateUser.email = v as string
          break
        case 'isActive':
          updateUser.isActive = v as boolean
          if (v) {
            updateUser.passwordAttempts = 0
          }
          break
        case 'password':
          updateUser.password = await hashPassword(updateUserDto.password!)
          break
        case 'groups':
          if (guestGroupOperatorId === undefined) updateUserGroups = groupChanges(v as string[])
          break
        case 'managers':
          break
        default:
          Object.assign(updateUser, { [k]: v })
      }
    }

    const demotesAdministrator = user.role === USER_ROLE.ADMINISTRATOR && updateUser.role === USER_ROLE.USER
    if (demotesAdministrator) delete updateUser.role

    if (Object.keys(updateUser).length) {
      // force the type for security reason
      const forceRole = userRole === USER_ROLE.GUEST ? USER_ROLE.GUEST : undefined
      // updates in db
      if (!(await this.adminQueries.usersQueries.updateUserOrGuest(user.id, updateUser, forceRole))) {
        throw new HttpException('Unable to update user', HttpStatus.INTERNAL_SERVER_ERROR)
      }
      // update quota in cache
      if ('storageQuota' in updateUser) {
        await this.filesQuotaManager.updateStorageQuota(user.id, FILE_REPOSITORY.USER, updateUser.storageQuota as number | null)
      }
    }

    if (demotesAdministrator || delegatedGroupUpdate || updateUserGroups.add.length || updateUserGroups.delete.length) {
      try {
        if (demotesAdministrator || delegatedGroupUpdate || updateUserGroups.delete.length) {
          await this.groupsManager.revokeMemberships(
            delegatedGroupUpdate
              ? async (tx: DBTransaction) => {
                  const managedGroupIds = await this.adminQueries.usersQueries.lockManagedPersonalGroups(tx, delegatedGroupUpdate.operatorId, [
                    ...new Set([...currentGroupIds, ...delegatedGroupUpdate.requestedIds])
                  ])
                  updateUserGroups = groupChanges(delegatedGroupUpdate.requestedIds, managedGroupIds)
                  return updateUserGroups.delete
                }
              : updateUserGroups.delete,
            [user.id],
            async (tx) => {
              if (demotesAdministrator) await this.adminQueries.demoteAdministrator(user.id, tx)
              if (updateUserGroups.add.length || updateUserGroups.delete.length) {
                await this.adminQueries.updateUserGroups(user.id, updateUserGroups, tx)
              }
            },
            demotesAdministrator ? user.id : undefined
          )
          if (updateUserGroups.add.length) {
            await this.adminQueries.usersQueries.clearSpaceAndSharePermissions([user.id])
            if (!updateUserGroups.delete.length) await this.adminQueries.usersQueries.clearWhiteListCaches([user.id])
          }
          if (demotesAdministrator || updateUserGroups.add.length || updateUserGroups.delete.length) {
            await this.adminQueries.usersQueries.clearWebDAVAuthCache(user.id)
          }
        } else {
          await this.adminQueries.updateUserGroups(user.id, updateUserGroups)
        }
      } catch {
        if (demotesAdministrator) throw new HttpException('Unable to update user', HttpStatus.INTERNAL_SERVER_ERROR)
        throw new HttpException('Unable to update user groups', HttpStatus.INTERNAL_SERVER_ERROR)
      }
    }

    if (userRole === USER_ROLE.GUEST && updateUserDto.managers) {
      try {
        await this.adminQueries.updateGuestManagers(user.id, updateUserDto.managers)
      } catch (e) {
        if (e instanceof HttpException) throw e
        throw new HttpException('Unable to update guest managers', HttpStatus.INTERNAL_SERVER_ERROR)
      }
    }

    return userRole === USER_ROLE.USER ? this.getUser(userId) : this.getGuest(userId)
  }

  async deleteUserOrGuest(userId: string, userLogin: string, deleteUserDto: DeleteUserDto): Promise<void> {
    try {
      let archivedUserSpace: string | null = null
      let deleted: boolean
      try {
        deleted = deleteUserDto.deleteSpace
          ? await this.adminQueries.deleteUser(userId, userLogin)
          : await this.adminQueries.deleteUser(userId, userLogin, async () => {
              archivedUserSpace = await this.archiveUserSpace(userId, userLogin)
            })
      } catch (e) {
        if (archivedUserSpace) {
          await this.restoreUserSpace(userLogin, archivedUserSpace)
        }
        throw e
      }
      if (!deleted && archivedUserSpace) {
        await this.restoreUserSpace(userLogin, archivedUserSpace)
      }
      await this.adminQueries.usersQueries.clearWebDAVAuthCache(userId)
      if (deleted) {
        this.logger.log({ tag: this.deleteUserOrGuest.name, msg: `*${userLogin}* (${userId}) was deleted` })
      } else {
        this.logger.error({ tag: this.deleteUserOrGuest.name, msg: `*${userLogin}* (${userId}) was not deleted : not found` })
      }
      if (deleted && deleteUserDto.deleteSpace) {
        await this.deleteUserSpace(userLogin)
      }
    } catch (e) {
      if (e instanceof HttpException && e.getStatus() === HttpStatus.CONFLICT) throw e
      this.logger.error({ tag: this.deleteUserOrGuest.name, msg: `unable to delete *${userLogin}* (${userId}) : ${toErrorMessage(e)}` })
      throw new HttpException(USER_ERROR.UNABLE_TO_DELETE, HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  async deleteUserFromAdmin(userId: string, deleteUserDto: DeleteUserDto): Promise<void> {
    const userToDelete: UserModel = this.checkUser(await this.adminQueries.usersQueries.from(userId))
    if (!userToDelete.isUser) {
      throw new HttpException('User mismatch', HttpStatus.BAD_REQUEST)
    }
    await this.deleteUserOrGuest(userToDelete.id, userToDelete.login, deleteUserDto)
  }

  async deleteGuestFromAdmin(guestId: string): Promise<void> {
    const guestToDelete: UserModel = this.checkUser(await this.adminQueries.usersQueries.from(guestId))
    if (!guestToDelete.isGuest) {
      throw new HttpException('User mismatch', HttpStatus.BAD_REQUEST)
    }
    await this.deleteUserOrGuest(guestToDelete.id, guestToDelete.login, { deleteSpace: true })
  }

  listGuests(): Promise<GuestUser[]> {
    return this.adminQueries.usersQueries.listGuests(null, null, true)
  }

  createGuest(user: UserModel, createGuestDto: CreateUserDto): Promise<GuestUser> {
    createGuestDto.managers ??= []
    if (!createGuestDto.managers.length) {
      createGuestDto.managers.push(user.id)
    }
    return this.createUserOrGuest(createGuestDto, USER_ROLE.GUEST, true)
  }

  updateGuest(guestId: string, updateGuestDto: UpdateUserDto): Promise<GuestUser> {
    if (!Object.keys(updateGuestDto).length) {
      throw new HttpException('No changes to update', HttpStatus.BAD_REQUEST)
    }
    if (updateGuestDto.managers && !updateGuestDto.managers.length) {
      throw new HttpException('Guest must have at least one manager', HttpStatus.BAD_REQUEST)
    }
    return this.updateUserOrGuest(guestId, updateGuestDto, USER_ROLE.GUEST)
  }

  async browseGroups(name?: string, type: GROUP_TYPE = GROUP_TYPE.USER): Promise<GroupBrowse> {
    if (name) {
      const group = await this.adminQueries.groupFromName(name)
      if (group?.type !== type) {
        throw new HttpException('Group not found', HttpStatus.NOT_FOUND)
      }
      return { parentGroup: group, members: await this.adminQueries.browseGroupMembers(group.id, type) }
    }
    return { parentGroup: undefined, members: await this.adminQueries.browseRootGroupMembers(type) }
  }

  async getGroup(groupId: string): Promise<AdminGroup> {
    const group = await this.adminQueries.groupFromId(groupId)
    if (!group) {
      throw new HttpException('Group not found', HttpStatus.NOT_FOUND)
    }
    return group
  }

  async createGroup(createGroupDto: CreateOrUpdateGroupDto): Promise<AdminGroup> {
    if (!createGroupDto.name) {
      this.logger.error({ tag: this.createGroup.name, msg: `missing group name : ${JSON.stringify(createGroupDto)}` })
      throw new HttpException('Group name is missing', HttpStatus.BAD_REQUEST)
    }
    await this.checkGroupNameExists(createGroupDto.name)
    try {
      const groupId = await this.adminQueries.createGroup(createGroupDto)
      this.logger.log({ tag: this.createGroup.name, msg: `group (${groupId}) was created : ${JSON.stringify(createGroupDto)}` })
      return this.getGroup(groupId)
    } catch (e) {
      if (e instanceof HttpException) throw e
      this.logger.error({ tag: this.createGroup.name, msg: `group was not created : ${JSON.stringify(createGroupDto)} : ${toErrorMessage(e)}` })
      throw new HttpException('Unable to create group', HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  async updateGroup(groupId: string, updateGroupDto: CreateOrUpdateGroupDto): Promise<AdminGroup> {
    if (updateGroupDto.name) {
      await this.checkGroupNameExists(updateGroupDto.name)
    }
    const affectedUserIds =
      updateGroupDto.permissions !== undefined || updateGroupDto.parentId !== undefined
        ? await this.adminQueries.usersQueries.allUserIdsFromGroupsAndSubGroups([groupId])
        : []
    if (!(await this.adminQueries.updateGroup(groupId, updateGroupDto))) {
      throw new HttpException('Unable to update group', HttpStatus.INTERNAL_SERVER_ERROR)
    }
    if (affectedUserIds.length) {
      await this.adminQueries.usersQueries.clearWebDAVAuthCache(affectedUserIds)
    }
    // Changing visibility can affect discovery for users outside the group.
    if (updateGroupDto.visibility !== undefined) {
      await this.adminQueries.usersQueries.clearWhiteListCaches('*')
    }
    return this.getGroup(groupId)
  }

  async deleteGroup(groupId: string): Promise<void> {
    const affectedUserIds = await this.adminQueries.usersQueries.allUserIdsFromGroupsAndSubGroups([groupId])
    if (await this.groupsManager.revokeMemberships([groupId], undefined, (tx) => this.adminQueries.deleteGroup(groupId, tx))) {
      if (affectedUserIds.length) {
        await this.adminQueries.usersQueries.clearWebDAVAuthCache(affectedUserIds)
      }
      this.logger.log({ tag: this.deleteGroup.name, msg: `group (${groupId}) was deleted` })
    } else {
      this.logger.warn({ tag: this.deleteGroup.name, msg: `group (${groupId}) does not exist` })
      throw new HttpException('Unable to delete group', HttpStatus.BAD_REQUEST)
    }
  }

  async addUsersToGroup(groupId: string, userIds: string[]): Promise<void> {
    const group = await this.adminQueries.groupFromId(groupId)
    if (!group) {
      throw new HttpException('Group not found', HttpStatus.NOT_FOUND)
    }
    try {
      await this.adminQueries.addUsersToGroup(groupId, userIds, group.type === GROUP_TYPE.USER ? USER_ROLE.USER : undefined)
    } catch (e) {
      throw new HttpException(toErrorMessage(e), HttpStatus.BAD_REQUEST)
    }
  }

  async updateUserFromGroup(groupId: string, userId: string, updateUserFromGroupDto: UpdateUserFromGroupDto): Promise<void> {
    try {
      await this.adminQueries.updateUserFromGroup(groupId, userId, updateUserFromGroupDto.role)
    } catch (e) {
      throw new HttpException(toErrorMessage(e), HttpStatus.BAD_REQUEST)
    }
  }

  async removeUserFromGroup(groupId: string, userId: string): Promise<void> {
    try {
      await this.groupsManager.revokeMemberships([groupId], [userId], (tx) => this.adminQueries.removeUserFromGroup(groupId, userId, tx))
      await this.adminQueries.usersQueries.clearWebDAVAuthCache(userId)
    } catch (e) {
      throw new HttpException(toErrorMessage(e), HttpStatus.BAD_REQUEST)
    }
  }

  searchMembers(searchMembersDto: ValidatedAdminSearchMembersDto): Promise<Member[]> {
    return this.adminQueries.usersQueries.searchUsersOrGroups(searchMembersDto, undefined, searchMembersDto.excludePermissionGroups)
  }

  async impersonateUser(admin: UserModel, userId: string, res: FastifyReply): Promise<LoginResponseDto> {
    if (admin.id === userId) {
      throw new HttpException('You are already logged in', HttpStatus.BAD_REQUEST)
    }
    const user: UserModel = this.checkUser(await this.adminQueries.usersQueries.from(userId))
    user.impersonatedFromId = admin.id
    user.impersonatedClientId = admin.clientId
    return this.authManager.setCookies(user, res)
  }

  async logoutImpersonateUser(user: UserModel, res: FastifyReply): Promise<LoginResponseDto> {
    if (!user.impersonatedFromId) {
      throw new HttpException('You are not allowed to do this action', HttpStatus.FORBIDDEN)
    }
    const admin: UserModel = this.checkUser(await this.adminQueries.usersQueries.from(user.impersonatedFromId))
    if (!admin.isActive || !admin.isAdmin) {
      throw new HttpException('You are not allowed to do this action', HttpStatus.FORBIDDEN)
    }
    admin.clientId = user.impersonatedClientId
    return this.authManager.setCookies(admin, res)
  }

  async deleteUserSpace(userLogin: string): Promise<void> {
    const userSpace: string = UserModel.getHomePath(userLogin)
    try {
      if (await isPathExists(userSpace)) {
        await removeFiles(userSpace)
        this.logger.log({ tag: this.deleteUserSpace.name, msg: `user space *${userLogin}* was deleted` })
      } else {
        this.logger.warn({ tag: this.deleteUserSpace.name, msg: `user space *${userLogin}* does not exist : ${userSpace}` })
      }
    } catch (e) {
      this.logger.warn({ tag: this.deleteUserSpace.name, msg: `user space *${userLogin}* (${userSpace}) was not deleted : ${toErrorMessage(e)}` })
      throw new HttpException(USER_ERROR.UNABLE_TO_DELETE_SPACE, HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  checkUser(user: User | AdminUser | GuestUser | null | undefined, checkOnly: true): asserts user is User | AdminUser | GuestUser
  checkUser(user: User | AdminUser | GuestUser | null | undefined, checkOnly?: false): UserModel
  checkUser(user: User | AdminUser | GuestUser | null | undefined, checkOnly = false): UserModel | void {
    if (!user) {
      throw new HttpException('User not found', HttpStatus.NOT_FOUND)
    }
    if (!checkOnly) {
      return new UserModel(user, true)
    }
  }

  private async renameUserSpace(oldLogin: string, newLogin: string): Promise<boolean> {
    const currentUserSpace: string = UserModel.getHomePath(oldLogin)
    if (!(await isPathExists(currentUserSpace))) {
      this.logger.warn({ tag: this.renameUserSpace.name, msg: `user space *${oldLogin}* does not exist : ${currentUserSpace}` })
      return false
    }
    const newUserSpace: string = UserModel.getHomePath(newLogin)
    if (await isPathExists(newUserSpace)) {
      this.logger.warn({ tag: this.renameUserSpace.name, msg: `user space *${newLogin}* already exists : ${newUserSpace}` })
      return false
    }
    try {
      await moveFiles(currentUserSpace, newUserSpace)
      return true
    } catch (e) {
      // try to restore
      await moveFiles(newUserSpace, currentUserSpace, true)
      this.logger.error({
        tag: this.renameUserSpace.name,
        msg: `unable to rename user space from *${currentUserSpace}* to *${newUserSpace}* : ${toErrorMessage(e)}`
      })
      return false
    }
  }

  private async archiveUserSpace(userId: string, userLogin: string): Promise<string | null> {
    const userSpace = UserModel.getHomePath(userLogin)
    if (!(await isPathExists(userSpace))) {
      this.logger.warn({ tag: this.archiveUserSpace.name, msg: `user space *${userLogin}* does not exist : ${userSpace}` })
      return null
    }
    const archivedUserSpace = UserModel.getDeletedHomePath(userLogin, userId)
    await moveFiles(userSpace, archivedUserSpace)
    this.logger.log({
      tag: this.archiveUserSpace.name,
      msg: `user space *${userLogin}* was archived from *${userSpace}* to *${archivedUserSpace}*`
    })
    return archivedUserSpace
  }

  private async restoreUserSpace(userLogin: string, archivedUserSpace: string): Promise<void> {
    const userSpace = UserModel.getHomePath(userLogin)
    if (await isPathExists(userSpace)) {
      throw new Error(`Unable to restore user space because destination already exists : ${userSpace}`)
    }
    await moveFiles(archivedUserSpace, userSpace)
  }

  private async checkGroupNameExists(groupName: string): Promise<void> {
    if (await this.adminQueries.usersQueries.checkGroupNameExists(groupName)) {
      throw new HttpException('Name already used', HttpStatus.BAD_REQUEST)
    }
  }

  private validateUserLogin(login: string): void {
    if (!isValidUserLogin(login)) {
      throw new HttpException(USER_ERROR.INVALID_LOGIN, HttpStatus.BAD_REQUEST)
    }
  }

  private async loginOrEmailAlreadyUsed(login: string, email: string) {
    const exists = await this.adminQueries.usersQueries.checkUserExists(login, email)
    if (exists) {
      throw new HttpException(exists.login === login ? USER_ERROR.LOGIN_ALREADY_USED : USER_ERROR.EMAIL_ALREADY_USED, HttpStatus.BAD_REQUEST)
    }
  }
}
