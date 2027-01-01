import { ConflictException, HttpStatus } from '@nestjs/common'
import { NestFastifyApplication } from '@nestjs/platform-fastify'
import { appBootstrap } from '../../app.bootstrap.js'
import { AuthManager } from '../../authentication/auth.service.js'
import type { TokenResponseDto } from '../../authentication/dto/token-response.dto.js'
import { dbCheckConnection } from '../../infrastructure/database/utils.js'
import { USER_ERROR_CODE } from './constants/errors.js'
import { GROUP_TYPE, GROUP_VISIBILITY } from './constants/group.js'
import { API_USERS_AVATAR, API_USERS_ME, API_USERS_MY_GROUPS_BROWSE } from './constants/routes.js'
import { USER_GROUP_ROLE, USER_ROLE } from './constants/user.js'
import type { CreateUserDto } from './dto/create-or-update-user.dto.js'
import type { DeleteUserDto } from './dto/delete-user.dto.js'
import type { GuestUser } from './interfaces/guest-user.interface.js'
import { UserModel } from './models/user.model.js'
import { AdminUsersManager } from './services/admin-users-manager.service.js'
import { AdminUsersQueries } from './services/admin-users-queries.service.js'
import { UsersManager } from './services/users-manager.service.js'
import { UsersQueries } from './services/users-queries.service.js'
import { generateUserTest } from './utils/test.js'

describe('Users (e2e)', () => {
  let app: NestFastifyApplication
  let authManager: AuthManager
  let adminUsersManager: AdminUsersManager
  let usersQueries: UsersQueries
  let userTest: UserModel
  let oidcUserTest: UserModel
  let tokens: TokenResponseDto

  beforeAll(async () => {
    app = await appBootstrap()
    await app.init()
    await app.getHttpAdapter().getInstance().ready()
    authManager = app.get<AuthManager>(AuthManager)
    adminUsersManager = app.get<AdminUsersManager>(AdminUsersManager)
    usersQueries = app.get<UsersQueries>(UsersQueries)
    userTest = new UserModel(generateUserTest(false), false)
    oidcUserTest = new UserModel({ ...generateUserTest(false), externalId: 'SUBJECT-1' }, false)
  })

  afterAll(async () => {
    for (const user of [userTest, oidcUserTest]) {
      if (user.id) {
        await expect(adminUsersManager.deleteUserOrGuest(user.id, user.login, { deleteSpace: true } satisfies DeleteUserDto)).resolves.not.toThrow()
      }
    }
    await app.close()
  })

  it('should be defined', () => {
    expect(authManager).toBeDefined()
    expect(adminUsersManager).toBeDefined()
    expect(userTest).toBeDefined()
  })

  it('should get the database connection', async () => {
    expect(await dbCheckConnection(app)).toBe(true)
  })

  it(`GET ${API_USERS_ME} => 401`, async () => {
    const res = await app.inject({
      method: 'GET',
      url: API_USERS_ME
    })
    expect(res.statusCode).toEqual(401)
  })

  it(`GET ${API_USERS_ME} => 200`, async () => {
    userTest = await adminUsersManager.createUserOrGuest(userTest as CreateUserDto, USER_ROLE.USER)
    expect(userTest.id).toBeDefined()
    tokens = await authManager.getTokens(userTest)
    const res = await app.inject({
      method: 'GET',
      url: API_USERS_ME,
      headers: { authorization: `Bearer ${tokens.access}` }
    })
    expect(res.statusCode).toEqual(200)
    const content = res.json()
    expect(content.user).toBeDefined()
    expect(content.user.id).toBe(userTest.id)
  })

  it('hides an isolated group from its member when listing groups or browsing by name', async () => {
    const member = await adminUsersManager.createUserOrGuest(generateUserTest(false) as CreateUserDto, USER_ROLE.USER)
    let groupId: string | undefined
    try {
      const group = await adminUsersManager.createGroup({ name: `browse-group-${member.id}`, visibility: GROUP_VISIBILITY.PRIVATE })
      groupId = group.id
      await adminUsersManager.addUsersToGroup(group.id, [member.id])
      const memberTokens = await authManager.getTokens(member)
      const headers = { authorization: `Bearer ${memberTokens.access}` }
      const groupUrl = `${API_USERS_MY_GROUPS_BROWSE}/${group.name}`

      const privateGroups = await app.inject({ method: 'GET', url: API_USERS_MY_GROUPS_BROWSE, headers })
      expect(privateGroups.statusCode).toBe(HttpStatus.OK)
      expect(privateGroups.json().members).toContainEqual(expect.objectContaining({ id: group.id }))

      const privateGroup = await app.inject({ method: 'GET', url: groupUrl, headers })
      expect(privateGroup.statusCode).toBe(HttpStatus.OK)
      expect(privateGroup.json().members).toContainEqual(expect.objectContaining({ id: member.id }))

      await adminUsersManager.updateGroup(group.id, { visibility: GROUP_VISIBILITY.ISOLATED })

      const isolatedGroups = await app.inject({ method: 'GET', url: API_USERS_MY_GROUPS_BROWSE, headers })
      expect(isolatedGroups.statusCode).toBe(HttpStatus.OK)
      expect(isolatedGroups.json().members).not.toContainEqual(expect.objectContaining({ id: group.id }))

      const isolatedGroup = await app.inject({ method: 'GET', url: groupUrl, headers })
      expect(isolatedGroup.statusCode).toBe(HttpStatus.NOT_FOUND)
    } finally {
      if (groupId) await adminUsersManager.deleteGroup(groupId)
      await adminUsersManager.deleteUserOrGuest(member.id, member.login, { deleteSpace: true })
    }
  })

  it('resolves accounts by their exact external identity', async () => {
    oidcUserTest = await adminUsersManager.createUserOrGuest(oidcUserTest as CreateUserDto, USER_ROLE.USER)

    await expect(usersQueries.fromExternalId('SUBJECT-1')).resolves.toMatchObject({ id: oidcUserTest.id })
    await expect(usersQueries.fromExternalId('subject-1')).resolves.toBeNull()
    await expect(usersQueries.fromExternalId(userTest.email)).resolves.toBeNull()
  })

  it('keeps one guest manager when both managers are deleted concurrently', async () => {
    const managers: UserModel[] = []
    let guest: UserModel | undefined
    try {
      managers.push(await adminUsersManager.createUserOrGuest(generateUserTest(false) as CreateUserDto, USER_ROLE.USER))
      managers.push(await adminUsersManager.createUserOrGuest(generateUserTest(false) as CreateUserDto, USER_ROLE.USER))
      guest = await adminUsersManager.createUserOrGuest(
        { ...generateUserTest(false), managers: managers.map((manager) => manager.id) } as CreateUserDto,
        USER_ROLE.GUEST
      )

      const deletions = await Promise.allSettled(
        managers.map((manager) => adminUsersManager.deleteUserOrGuest(manager.id, manager.login, { deleteSpace: true }))
      )
      expect(deletions.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      const conflict = deletions.find((result) => result.status === 'rejected')?.reason
      expect(conflict).toBeInstanceOf(ConflictException)
      expect(conflict.getStatus()).toBe(HttpStatus.CONFLICT)
      expect(conflict.getResponse()).toEqual({
        code: USER_ERROR_CODE.LAST_GUEST_MANAGER,
        message: 'Assign another manager to the affected guests before deleting this account.',
        guestLogins: [guest.login]
      })

      const survivingManagers = (await Promise.all(managers.map((manager) => usersQueries.from(manager.id)))).filter((manager) => manager !== null)
      expect(survivingManagers).toHaveLength(1)
      const storedGuest = await usersQueries.listGuests(guest.id, undefined, true)
      expect(storedGuest?.managers?.map((manager) => manager.id)).toEqual(survivingManagers.map((manager) => manager.id))

      const archiveHome = vi.fn(async () => undefined)
      const [survivingManager] = survivingManagers
      await expect(app.get(AdminUsersQueries).deleteUser(survivingManager.id, survivingManager.login, archiveHome)).rejects.toBeInstanceOf(
        ConflictException
      )
      expect(archiveHome).not.toHaveBeenCalled()
    } finally {
      if (guest) {
        await adminUsersManager.deleteUserOrGuest(guest.id, guest.login, { deleteSpace: true })
      }
      for (const manager of managers) {
        if (await usersQueries.from(manager.id)) {
          await adminUsersManager.deleteUserOrGuest(manager.id, manager.login, { deleteSpace: true })
        }
      }
    }
  })

  it('uses the current personal group role when adding a guest despite a stale group whitelist', async () => {
    const usersManager = app.get(UsersManager)
    const operator = await adminUsersManager.createUserOrGuest(generateUserTest(false) as CreateUserDto, USER_ROLE.USER)
    const guests: GuestUser[] = []
    let groupId: string | undefined
    const liveGroupsWhitelist = usersQueries.groupsWhitelist.bind(usersQueries)
    const groupsWhitelist = vi.spyOn(usersQueries, 'groupsWhitelist')

    try {
      groupId = (await usersManager.createPersonalGroup(operator, { name: `guest-group-${operator.id}` })).id
      const cachedGroups = await usersQueries.groupsWhitelist(operator.id, GROUP_TYPE.PERSONAL, USER_GROUP_ROLE.MANAGER)
      expect(cachedGroups).toContain(groupId)

      const guestCreatedByManager = await usersManager.createGuest(operator, { ...generateUserTest(false), groups: [groupId] } as CreateUserDto)
      guests.push(guestCreatedByManager)
      expect(await usersQueries.groupMemberships([groupId], [guestCreatedByManager.id])).toEqual([{ groupId, userId: guestCreatedByManager.id }])

      const guestToUpdate = await usersManager.createGuest(operator, generateUserTest(false) as CreateUserDto)
      guests.push(guestToUpdate)
      await adminUsersManager.updateUserFromGroup(groupId, operator.id, { role: USER_GROUP_ROLE.MEMBER })
      expect(await usersQueries.getGroup(operator.id, groupId)).toBeUndefined()

      groupsWhitelist.mockImplementation((userId, groupType, groupRole) =>
        userId === operator.id && groupType === GROUP_TYPE.PERSONAL && groupRole === USER_GROUP_ROLE.MANAGER
          ? Promise.resolve(cachedGroups)
          : liveGroupsWhitelist(userId, groupType, groupRole)
      )

      const guestCreatedAfterDemotion = await usersManager.createGuest(operator, { ...generateUserTest(false), groups: [groupId] } as CreateUserDto)
      guests.push(guestCreatedAfterDemotion)
      await usersManager.updateGuest(operator, guestToUpdate.id, { groups: [groupId] })
      await usersManager.updateGuest(operator, guestCreatedByManager.id, { groups: [groupId] })

      expect(await usersQueries.groupMemberships([groupId], [guestCreatedAfterDemotion.id, guestToUpdate.id])).toEqual([])
      expect(await usersQueries.groupMemberships([groupId], [guestCreatedByManager.id])).toEqual([{ groupId, userId: guestCreatedByManager.id }])
    } finally {
      groupsWhitelist.mockRestore()
      if (groupId) await adminUsersManager.deleteGroup(groupId)
      for (const guest of guests) {
        await adminUsersManager.deleteUserOrGuest(guest.id, guest.login, { deleteSpace: true })
      }
      await adminUsersManager.deleteUserOrGuest(operator.id, operator.login, { deleteSpace: true })
    }
  })

  it('updates only the guest memberships in personal groups managed by the operator', async () => {
    const usersManager = app.get(UsersManager)
    const managers: UserModel[] = []
    const groupIds: string[] = []
    let guest: GuestUser | undefined

    try {
      const operator = await adminUsersManager.createUserOrGuest(generateUserTest(false) as CreateUserDto, USER_ROLE.USER)
      managers.push(operator)
      const otherManager = await adminUsersManager.createUserOrGuest(generateUserTest(false) as CreateUserDto, USER_ROLE.USER)
      managers.push(otherManager)

      const managedGroup = await usersManager.createPersonalGroup(operator, { name: `guest-group-${operator.id}` })
      groupIds.push(managedGroup.id)
      const otherGroup = await usersManager.createPersonalGroup(otherManager, { name: `guest-group-${otherManager.id}` })
      groupIds.push(otherGroup.id)

      guest = await adminUsersManager.createUserOrGuest(
        { ...generateUserTest(false), managers: [operator.id], groups: groupIds } as CreateUserDto,
        USER_ROLE.GUEST,
        true
      )
      expect(await usersQueries.groupMemberships(groupIds, [guest.id])).toHaveLength(2)

      await usersManager.updateGuest(operator, guest.id, { groups: [] })
      expect(await usersQueries.groupMemberships(groupIds, [guest.id])).toEqual([{ groupId: otherGroup.id, userId: guest.id }])

      await usersManager.updateGuest(operator, guest.id, { groups: [managedGroup.id] })
      expect(await usersQueries.groupMemberships(groupIds, [guest.id])).toHaveLength(2)
    } finally {
      if (guest) await adminUsersManager.deleteUserOrGuest(guest.id, guest.login, { deleteSpace: true })
      for (const groupId of groupIds) {
        await adminUsersManager.deleteGroup(groupId)
      }
      for (const manager of managers) {
        await adminUsersManager.deleteUserOrGuest(manager.id, manager.login, { deleteSpace: true })
      }
    }
  })

  it(`GET ${API_USERS_AVATAR} => 200`, async () => {
    const res1 = await app.inject({
      method: 'GET',
      url: `${API_USERS_AVATAR}/me`,
      headers: { authorization: `Bearer ${tokens.access}` }
    })
    const res2 = await app.inject({
      method: 'GET',
      url: `${API_USERS_AVATAR}/${userTest.login}`,
      headers: { authorization: `Bearer ${tokens.access}` }
    })
    for (const res of [res1, res2]) {
      expect(res.statusCode).toEqual(200)
      expect(res.rawPayload).toBeInstanceOf(Buffer)
      expect(res.rawPayload.byteLength).toBeGreaterThan(1)
    }
    expect((res1.raw.req as any).user).toBe((res2.raw.req as any).user)
    expect(res1.rawPayload.byteLength).toEqual(res2.rawPayload.byteLength)
  })
})
