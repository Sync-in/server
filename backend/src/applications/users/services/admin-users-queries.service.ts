import { toErrorMessage } from '../../../common/errors.js'
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { and, countDistinct, eq, inArray, isNull, lte, ne, notExists, SQL, sql } from 'drizzle-orm'
import { alias, unionAll } from 'drizzle-orm/mysql-core'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import type { DBSchema, DBTransaction } from '../../../infrastructure/database/interfaces/database.interface.js'
import { concatDistinctObjectsInArray, dateTimeUTC, dbCheckAffectedRows, dbGetInsertedUnsignedId } from '../../../infrastructure/database/utils.js'
import { UserMailNotification } from '../../notifications/interfaces/user-mail-notification.interface.js'
import { USER_ERROR_CODE } from '../constants/errors.js'
import { GROUP_TYPE, GROUP_VISIBILITY } from '../constants/group.js'
import { MEMBER_TYPE } from '../constants/member.js'
import { USER_GROUP_ROLE, USER_ROLE, USER_SECRET } from '../constants/user.js'
import type { CreateOrUpdateGroupDto } from '../dto/create-or-update-group.dto.js'
import type { AdminGroup } from '../interfaces/admin-group.interface.js'
import type { AdminUser } from '../interfaces/admin-user.interface.js'
import { Member } from '../interfaces/member.interface.js'
import type { Group } from '../schemas/group.interface.js'
import { groups } from '../schemas/groups.schema.js'
import type { UserGroup } from '../schemas/user-group.interface.js'
import { usersGroups } from '../schemas/users-groups.schema.js'
import { usersGuests } from '../schemas/users-guests.schema.js'
import { userFullNameSQL, users } from '../schemas/users.schema.js'
import { UsersQueries } from './users-queries.service.js'

@Injectable()
export class AdminUsersQueries {
  private readonly logger = new Logger(AdminUsersQueries.name)

  constructor(
    @Inject(DB_TOKEN_PROVIDER) private readonly db: DBSchema,
    public readonly usersQueries: UsersQueries
  ) {}

  async listUsers(): Promise<AdminUser[]>
  async listUsers(userId: string): Promise<AdminUser | null>
  async listUsers(userId?: string): Promise<AdminUser | AdminUser[] | null> {
    const where: SQL[] = [lte(users.role, USER_ROLE.USER), ...(userId ? [eq(users.id, userId)] : [])]
    const personalGroup = alias(groups, 'personalGroup')
    const q = this.db
      .select({
        id: users.id,
        login: users.login,
        email: users.email,
        role: users.role,
        fullName: userFullNameSQL(users),
        isActive: users.isActive,
        ...(userId && {
          firstName: users.firstName,
          lastName: users.lastName,
          notification: users.notification,
          permissions: users.permissions,
          twoFaEnabled: sql<boolean>`JSON_UNQUOTE(JSON_EXTRACT(${users.secrets}, ${`$.${USER_SECRET.TWO_FA_SECRET}`})) IS NOT NULL`.mapWith(Boolean),
          groups: concatDistinctObjectsInArray(groups.id, {
            id: sql`CAST(${groups.id} AS CHAR)`,
            name: groups.name,
            description: groups.description,
            type: sql`${MEMBER_TYPE.GROUP}`,
            visibility: groups.visibility,
            permissions: groups.permissions,
            createdAt: dateTimeUTC(usersGroups.createdAt)
          } satisfies { [K in keyof Member]: any }),
          personalGroups: concatDistinctObjectsInArray(personalGroup.id, {
            id: sql`CAST(${personalGroup.id} AS CHAR)`,
            name: personalGroup.name,
            description: personalGroup.description,
            type: sql`${MEMBER_TYPE.PGROUP}`,
            groupRole: usersGroups.role,
            createdAt: dateTimeUTC(usersGroups.createdAt)
          } satisfies { [K in keyof Member]: any })
        }),
        language: users.language,
        passwordAttempts: users.passwordAttempts,
        storageUsage: users.storageUsage,
        storageQuota: users.storageQuota,
        currentIp: users.currentIp,
        lastIp: users.lastIp,
        currentAccess: users.currentAccess,
        lastAccess: users.lastAccess,
        createdAt: users.createdAt
      } satisfies { [K in keyof AdminUser]: any })
      .from(users)
    if (userId) {
      q.leftJoin(usersGroups, eq(usersGroups.userId, users.id))
      q.leftJoin(groups, and(eq(groups.id, usersGroups.groupId), eq(groups.type, GROUP_TYPE.USER)))
      q.leftJoin(personalGroup, and(eq(personalGroup.id, usersGroups.groupId), eq(personalGroup.type, GROUP_TYPE.PERSONAL)))
      q.limit(1)
    }
    q.where(and(...where)).groupBy(users.id)
    const rs: AdminUser[] = await q
    if (userId) {
      return rs.length ? rs[0] : null
    }
    return rs
  }

  async listAdminsToNotify(): Promise<UserMailNotification[]> {
    return this.db
      .select({ id: users.id, email: users.email, language: users.language, notification: users.notification })
      .from(users)
      .where(eq(users.role, USER_ROLE.ADMINISTRATOR))
  }

  async groupFromId(groupId: string): Promise<AdminGroup | undefined> {
    const groupParent = alias(groups, 'groupParent')
    const [group] = await this.db
      .select({
        id: groups.id,
        name: groups.name,
        type: groups.type,
        description: groups.description,
        permissions: groups.permissions,
        visibility: groups.visibility,
        createdAt: groups.createdAt,
        modifiedAt: groups.modifiedAt,
        parent: { id: groupParent.id, name: groupParent.name }
      } satisfies Record<keyof AdminGroup, any>)
      .from(groups)
      .leftJoin(groupParent, and(eq(groupParent.id, groups.parentId), eq(groupParent.type, GROUP_TYPE.USER), eq(groups.type, GROUP_TYPE.USER)))
      .where(eq(groups.id, groupId))
      .limit(1)
    return group
  }

  async deleteUser(userId: string, userLogin: string, beforeDelete?: () => Promise<void>): Promise<boolean> {
    return this.db.transaction(
      async (tx) => {
        const accountFilter = and(eq(users.id, userId), eq(users.login, userLogin))
        const [account] = await tx.select({ role: users.role }).from(users).where(accountFilter).for('update')
        if (!account) return false

        const managedGuests = await tx.select({ id: usersGuests.guestId }).from(usersGuests).where(eq(usersGuests.userId, userId))
        if (managedGuests.length) {
          await tx
            .select({ id: users.id })
            .from(users)
            .where(
              inArray(
                users.id,
                managedGuests.map((guest) => guest.id)
              )
            )
            .orderBy(users.id)
            .for('update')

          // Other deletions and reassignments may have committed while waiting for the guest locks.
          const otherManager = alias(usersGuests, 'otherManager')
          const guestsWithoutAnotherManager = await tx
            .select({ login: users.login })
            .from(usersGuests)
            .innerJoin(users, eq(users.id, usersGuests.guestId))
            .where(
              and(
                eq(usersGuests.userId, userId),
                notExists(
                  tx
                    .select({ id: otherManager.userId })
                    .from(otherManager)
                    .where(and(eq(otherManager.guestId, usersGuests.guestId), ne(otherManager.userId, userId)))
                )
              )
            )
            .orderBy(users.login)
          if (guestsWithoutAnotherManager.length) {
            throw new ConflictException(
              account.role <= USER_ROLE.USER
                ? {
                    code: USER_ERROR_CODE.LAST_GUEST_MANAGER,
                    message: 'Assign another manager to the affected guests before deleting this account.',
                    guestLogins: guestsWithoutAnotherManager.map((guest) => guest.login)
                  }
                : 'Assign another manager to the affected guests before deleting this account'
            )
          }
        }

        // Keep the account and guest locks until the archive and deletion are complete.
        await beforeDelete?.()
        return dbCheckAffectedRows(await tx.delete(users).where(accountFilter), 1, false)
      },
      { isolationLevel: 'read committed' }
    )
  }

  async groupFromName(groupName: string): Promise<Pick<Group, 'id' | 'name' | 'type'> | undefined> {
    const [group] = await this.db
      .select({
        id: groups.id,
        name: groups.name,
        type: groups.type
      } satisfies Partial<Record<keyof Group, any>>)
      .from(groups)
      .where(eq(groups.name, groupName))
      .limit(1)
    return group
  }

  async browseRootGroupMembers(type: GROUP_TYPE): Promise<Member[]> {
    const hasHierarchy = type === GROUP_TYPE.USER
    const parentGroups = alias(groups, 'parentGroups')
    const childGroups = alias(groups, 'childGroups')
    const rootMembers = this.db
      .select({
        id: groups.id,
        name: groups.name,
        description: groups.description,
        createdAt: groups.createdAt,
        modifiedAt: groups.modifiedAt,
        type: sql<MEMBER_TYPE>`${hasHierarchy ? MEMBER_TYPE.GROUP : MEMBER_TYPE.PGROUP}`,
        visibility: groups.visibility,
        counts: { users: countDistinct(usersGroups.userId), groups: hasHierarchy ? countDistinct(childGroups.id) : sql<number>`0` }
      } satisfies { [K in keyof Member]: any })
      .from(groups)
      .leftJoin(usersGroups, eq(usersGroups.groupId, groups.id))
    if (!hasHierarchy) {
      return rootMembers.where(eq(groups.type, type)).groupBy(groups.id)
    }
    // Groups with a legacy personal parent remain reachable from the administrative root.
    return rootMembers
      .leftJoin(parentGroups, and(eq(parentGroups.id, groups.parentId), eq(parentGroups.type, type)))
      .leftJoin(childGroups, and(eq(childGroups.parentId, groups.id), eq(childGroups.type, type)))
      .where(and(eq(groups.type, type), isNull(parentGroups.id)))
      .groupBy(groups.id)
  }

  async browseGroupMembers(groupId: string, type: GROUP_TYPE): Promise<Member[]> {
    const userMembers = this.db
      .select({
        id: users.id,
        login: sql<string | null>`${users.login}`,
        name: userFullNameSQL(users).as('name'),
        description: sql<string | null>`${users.email}`,
        createdAt: usersGroups.createdAt,
        modifiedAt: sql<Date | null>`NULL`,
        type: sql<MEMBER_TYPE>`${MEMBER_TYPE.USER}`,
        visibility: sql`NULL`.mapWith((visibility: unknown): GROUP_VISIBILITY | null => Number(visibility)),
        groupRole: sql`${usersGroups.role}`.mapWith((role: unknown): USER_GROUP_ROLE | null => Number(role)),
        counts: { users: sql<number>`0`, groups: sql<number>`0` }
      } satisfies { [K in keyof Member]: any })
      .from(groups)
      .innerJoin(usersGroups, eq(usersGroups.groupId, groups.id))
      .innerJoin(users, eq(users.id, usersGroups.userId))
      .where(and(eq(groups.id, groupId), eq(groups.type, type)))
    if (type === GROUP_TYPE.PERSONAL) {
      return userMembers
    }
    const childGroups = alias(groups, 'childGroups')
    const subChildGroups = alias(groups, 'subChildGroups')
    const groupMembers = this.db
      .select({
        id: childGroups.id,
        login: sql<null>`NULL`,
        name: childGroups.name,
        description: childGroups.description,
        createdAt: childGroups.createdAt,
        modifiedAt: childGroups.modifiedAt,
        type: sql<MEMBER_TYPE>`${MEMBER_TYPE.GROUP}`,
        visibility: childGroups.visibility,
        groupRole: sql<null>`NULL`,
        counts: { users: countDistinct(usersGroups.userId), groups: countDistinct(subChildGroups.id) }
      } satisfies { [K in keyof Member]: any })
      .from(groups)
      .innerJoin(childGroups, and(eq(childGroups.parentId, groups.id), eq(childGroups.type, GROUP_TYPE.USER)))
      .leftJoin(usersGroups, eq(usersGroups.groupId, childGroups.id))
      .leftJoin(subChildGroups, and(eq(subChildGroups.parentId, childGroups.id), eq(subChildGroups.type, GROUP_TYPE.USER)))
      .where(and(eq(groups.id, groupId), eq(groups.type, type)))
      .groupBy(childGroups.id)
    return unionAll(userMembers, groupMembers)
  }

  async demoteAdministrator(userId: string, tx: DBTransaction): Promise<void> {
    dbCheckAffectedRows(
      await tx
        .update(users)
        .set({ role: USER_ROLE.USER })
        .where(and(eq(users.id, userId), eq(users.role, USER_ROLE.ADMINISTRATOR)))
        .limit(1),
      1
    )
  }

  async updateUserGroups(userId: string, groups: { add: string[]; delete: string[] }, tx?: DBTransaction): Promise<void> {
    const db = tx ?? this.db
    if (groups.add.length) {
      try {
        dbCheckAffectedRows(
          await db.insert(usersGroups).values(
            groups.add.map((gid: string) => ({
              userId: userId,
              groupId: gid
            }))
          ),
          groups.add.length
        )
        this.logger.log({ tag: this.updateUserGroups.name, msg: `user (${userId}) groups ${JSON.stringify(groups.add)} was added` })
        if (!tx) {
          void this.usersQueries.clearWhiteListCaches([userId])
          await this.usersQueries.clearSpaceAndSharePermissions([userId])
          await this.usersQueries.clearWebDAVAuthCache(userId)
        }
      } catch (e) {
        this.logger.error({
          tag: this.updateUserGroups.name,
          msg: `user (${userId}) groups ${JSON.stringify(groups.add)} was not added: ${toErrorMessage(e)}`
        })
        throw new Error('User groups was not added', { cause: e })
      }
    }
    if (groups.delete.length) {
      try {
        dbCheckAffectedRows(
          await db.delete(usersGroups).where(and(eq(usersGroups.userId, userId), inArray(usersGroups.groupId, groups.delete))),
          groups.delete.length
        )
        this.logger.log({ tag: this.updateUserGroups.name, msg: `user (${userId}) groups ${JSON.stringify(groups.delete)} was deleted` })
      } catch (e) {
        this.logger.error({
          tag: this.updateUserGroups.name,
          msg: `user (${userId}) groups ${JSON.stringify(groups.delete)} was not deleted: ${toErrorMessage(e)}`
        })
        throw new Error('User groups was not deleted', { cause: e })
      }
    }
  }

  async createGroup(createGroupDto: CreateOrUpdateGroupDto): Promise<Group['id']> {
    if (createGroupDto.parentId) await this.validateGroupParent(createGroupDto.parentId)
    return dbGetInsertedUnsignedId(await this.db.insert(groups).values({ ...createGroupDto, type: GROUP_TYPE.USER } as Group))
  }

  async updateGroup(groupId: string, set: Partial<Record<keyof Group, any>>): Promise<boolean> {
    if (set.parentId || set.visibility === GROUP_VISIBILITY.PERMISSIONS) {
      const group = await this.groupHierarchyRow(groupId)
      if (group && group.type !== GROUP_TYPE.USER) {
        if (set.visibility === GROUP_VISIBILITY.PERMISSIONS) {
          throw new BadRequestException('A personal group cannot become a permission group')
        }
        if (set.parentId) throw new BadRequestException('A personal group cannot have a parent')
      }
      // Keeping the stored parent lets unrelated edits succeed on legacy administrative groups.
      if (group && set.parentId && set.parentId !== group.parentId) {
        await this.validateGroupParent(set.parentId, groupId)
      }
    }
    try {
      dbCheckAffectedRows(await this.db.update(groups).set(set).where(eq(groups.id, groupId)), 1)
      this.logger.log({ tag: this.updateGroup.name, msg: `group (${groupId}) was updated : ${JSON.stringify(set)}` })
      return true
    } catch (e) {
      this.logger.error({ tag: this.updateGroup.name, msg: `group (${groupId}) was not updated : ${JSON.stringify(set)} : ${toErrorMessage(e)}` })
      return false
    }
  }

  async deleteGroup(groupId: string, tx: DBTransaction): Promise<boolean> {
    const parentGroups = alias(groups, 'parentGroups')
    const [parent] = await tx
      .select({ id: parentGroups.id })
      .from(groups)
      .innerJoin(parentGroups, and(eq(parentGroups.id, groups.parentId), eq(parentGroups.type, GROUP_TYPE.USER)))
      .where(and(eq(groups.id, groupId), eq(groups.type, GROUP_TYPE.USER)))
      .limit(1)
    // When the deleted group has no administrative parent, ON DELETE SET NULL moves its children to the root.
    if (parent) {
      await tx
        .update(groups)
        .set({ parentId: parent.id })
        .where(and(eq(groups.parentId, groupId), eq(groups.type, GROUP_TYPE.USER)))
    }
    return dbCheckAffectedRows(await tx.delete(groups).where(eq(groups.id, groupId)).limit(1), 1, false)
  }

  private async groupHierarchyRow(groupId: string) {
    const [group] = await this.db.select({ parentId: groups.parentId, type: groups.type }).from(groups).where(eq(groups.id, groupId)).limit(1)
    return group
  }

  private async validateGroupParent(parentId: string, groupId?: string): Promise<void> {
    const visited = new Set<string>()
    if (groupId !== undefined) visited.add(groupId)
    let ancestorId: string | null = parentId
    while (ancestorId !== null) {
      if (visited.has(ancestorId)) throw new BadRequestException('The parent would create a cycle in the group hierarchy')
      visited.add(ancestorId)
      const ancestor = await this.groupHierarchyRow(ancestorId)
      if (!ancestor || (ancestorId === parentId && ancestor.type !== GROUP_TYPE.USER)) {
        throw new BadRequestException('The parent must be an administrative group')
      }
      ancestorId = ancestor.parentId
    }
  }

  async addUsersToGroup(groupId: string, userIds: string[], lowerOrEqualUserRole: USER_ROLE = USER_ROLE.GUEST): Promise<void> {
    const userIdsWithRequiredRole = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, userIds), lte(users.role, lowerOrEqualUserRole)))
    userIds = userIdsWithRequiredRole.map((u) => u.id)
    if (userIds.length === 0) {
      throw new Error('No users to add to group')
    }
    try {
      dbCheckAffectedRows(
        await this.db.insert(usersGroups).values(
          userIdsWithRequiredRole.map((u) => ({
            groupId: groupId,
            userId: u.id
          }))
        ),
        userIdsWithRequiredRole.length
      )
      this.logger.log({ tag: this.addUsersToGroup.name, msg: `users (${userIds}) was added to group (${groupId})` })
      void this.usersQueries.clearWhiteListCaches(userIds)
      await this.usersQueries.clearSpaceAndSharePermissions(userIds)
      await this.usersQueries.clearWebDAVAuthCache(userIds)
    } catch (e) {
      this.logger.error({ tag: this.addUsersToGroup.name, msg: `unable to add users (${userIds}) to group (${groupId}) : ${toErrorMessage(e)}` })
      throw new Error('Unable to add users to group', { cause: e })
    }
  }

  async updateUserFromGroup(groupId: string, userId: string, role: USER_GROUP_ROLE): Promise<void> {
    try {
      dbCheckAffectedRows(
        await this.db
          .update(usersGroups)
          .set({ role: role } as UserGroup)
          .where(and(eq(usersGroups.groupId, groupId), eq(usersGroups.userId, userId)))
          .limit(1),
        1
      )
      this.logger.log({ tag: this.updateUserFromGroup.name, msg: `user (${userId}) was updated on group (${groupId}) as ${USER_GROUP_ROLE[role]}` })
    } catch (e) {
      this.logger.error({
        tag: this.updateUserFromGroup.name,
        msg: `user (${userId}) was not updated on group (${groupId}) as ${USER_GROUP_ROLE[role]} : ${toErrorMessage(e)}`
      })
      throw new Error('Unable to update user from group', { cause: e })
    }
  }

  async removeUserFromGroup(groupId: string, userId: string, tx: DBTransaction): Promise<void> {
    try {
      dbCheckAffectedRows(
        await tx
          .delete(usersGroups)
          .where(and(eq(usersGroups.groupId, groupId), eq(usersGroups.userId, userId)))
          .limit(1),
        1
      )
      this.logger.log({ tag: this.removeUserFromGroup.name, msg: `user (${userId}) was removed from group (${groupId})` })
    } catch (e) {
      this.logger.error({ tag: this.removeUserFromGroup.name, msg: `user (${userId}) or group (${groupId}) does not exist : ${toErrorMessage(e)}` })
      throw new Error('Unable to remove user from group', { cause: e })
    }
  }

  async updateGuestManagers(guestId: string, managerIds: string[]): Promise<void> {
    const requestedManagers = [...new Set(managerIds)]
    if (!requestedManagers.length) throw new BadRequestException('Guest must have at least one manager')
    const { toAdd, toRemove } = await this.db.transaction(
      async (tx) => {
        await this.usersQueries.lockGuestManagers(tx, requestedManagers)
        const [guest] = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.id, guestId), eq(users.role, USER_ROLE.GUEST)))
          .for('update')
        if (!guest) throw new NotFoundException('User not found')

        const currentManagers = await tx.select({ id: usersGuests.userId }).from(usersGuests).where(eq(usersGuests.guestId, guestId))
        const toAdd = requestedManagers.filter((id) => !currentManagers.some((manager) => manager.id === id))
        const toRemove = currentManagers.filter((manager) => !requestedManagers.includes(manager.id)).map((manager) => manager.id)
        if (toAdd.length) {
          dbCheckAffectedRows(await tx.insert(usersGuests).values(toAdd.map((userId) => ({ guestId, userId }))), toAdd.length)
        }
        if (toRemove.length) {
          dbCheckAffectedRows(
            await tx.delete(usersGuests).where(and(eq(usersGuests.guestId, guestId), inArray(usersGuests.userId, toRemove))),
            toRemove.length
          )
        }
        return { toAdd, toRemove }
      },
      { isolationLevel: 'read committed' }
    )
    if (toAdd.length) {
      this.logger.log({ tag: this.updateGuestManagers.name, msg: `guest (${guestId}) managers ${JSON.stringify(toAdd)} was added` })
    }
    if (toRemove.length) {
      this.logger.log({ tag: this.updateGuestManagers.name, msg: `guest (${guestId}) managers ${JSON.stringify(toRemove)} was deleted` })
    }
  }
}
