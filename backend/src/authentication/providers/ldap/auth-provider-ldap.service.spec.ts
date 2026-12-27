import { HttpStatus } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { Client, InsufficientAccessError, InvalidCredentialsError, SizeLimitExceededError } from 'ldapts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { CONNECT_ERROR_CODE } from '../../../app.constants.js'
import { USER_PERMISSION, USER_ROLE } from '../../../applications/users/constants/user.js'
import { UserModel } from '../../../applications/users/models/user.model.js'
import { AdminUsersManager } from '../../../applications/users/services/admin-users-manager.service.js'
import { UsersManager } from '../../../applications/users/services/users-manager.service.js'
import * as commonFunctions from '../../../common/functions.js'
import { configuration } from '../../../configuration/config.environment.js'
import { DEFAULT_STORAGE_QUOTA_FIELD } from '../auth-providers.constants.js'
import type { AuthProviderLDAPConfig } from './auth-ldap.config.js'
import { LDAP_COMMON_ATTR, LDAP_LOGIN_ATTR } from './auth-ldap.constants.js'
import { AuthProviderLDAP } from './auth-provider-ldap.service.js'
import { Mocked } from 'vitest'

vi.mock('ldapts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ldapts')>()

  const Client = vi.fn(function () {
    return {
      bind: vi.fn(),
      search: vi.fn(),
      unbind: vi.fn()
    }
  })

  return { ...actual, Client }
})

const buildUser = (overrides: Partial<UserModel> = {}) =>
  ({
    id: '',
    login: 'john',
    email: 'old@example.org',
    password: 'hashed',
    role: USER_ROLE.USER,
    isGuest: false,
    isActive: true,
    isAdmin: false,
    makePaths: vi.fn().mockResolvedValue(undefined),
    setFullName: vi.fn(),
    ...overrides
  }) as any

const ldapClient = {
  bind: vi.fn(),
  search: vi.fn(),
  unbind: vi.fn()
}
vi.mocked(Client).mockImplementation(function () {
  return ldapClient
})

describe(AuthProviderLDAP.name, () => {
  let authProviderLDAP: AuthProviderLDAP
  let usersManager: Mocked<UsersManager>
  let adminUsersManager: Mocked<AdminUsersManager>

  type LdapConfigOverrides = Omit<Partial<AuthProviderLDAPConfig>, 'attributes' | 'options'> & {
    attributes?: Partial<AuthProviderLDAPConfig['attributes']>
    options?: Partial<AuthProviderLDAPConfig['options']>
  }

  const setLdapConfig = (overrides: LdapConfigOverrides = {}) => {
    const base: AuthProviderLDAPConfig = {
      servers: ['ldap://localhost:389'],
      attributes: { login: LDAP_LOGIN_ATTR.UID, email: LDAP_COMMON_ATTR.MAIL, storageQuota: DEFAULT_STORAGE_QUOTA_FIELD },
      baseDN: 'ou=people,dc=example,dc=org',
      filter: '',
      options: {
        autoCreateUser: true,
        autoCreatePermissions: [],
        enablePasswordAuthFallback: false
      }
    }
    const next: AuthProviderLDAPConfig = {
      ...base,
      ...overrides,
      attributes: { ...base.attributes, ...(overrides.attributes || {}) },
      options: { ...base.options, ...(overrides.options || {}) }
    }
    configuration.auth.ldap = next
    ;(authProviderLDAP as any).ldapConfig = next
    ;(authProviderLDAP as any).isAD = [LDAP_LOGIN_ATTR.SAM, LDAP_LOGIN_ATTR.UPN].includes(next.attributes.login)
    ;(authProviderLDAP as any).hasServiceBind = Boolean(next.serviceBindDN && next.serviceBindPassword)
    ;(authProviderLDAP as any).requestedAttributes = Array.from(
      new Set([...Object.values(LDAP_LOGIN_ATTR), ...Object.values(LDAP_COMMON_ATTR), next.attributes.email, next.attributes.storageQuota])
    )
    ;(authProviderLDAP as any).clientOptionsPromise = (authProviderLDAP as any).buildClientOptions()
  }

  const mockBindResolve = () => {
    ldapClient.bind.mockResolvedValue(undefined)
    ldapClient.unbind.mockResolvedValue(undefined)
  }

  const mockBindRejectInvalid = (message = 'invalid') => {
    ldapClient.bind.mockRejectedValue(new InvalidCredentialsError(message))
    ldapClient.unbind.mockResolvedValue(undefined)
  }

  const mockSearchEntries = (entries: any[]) => {
    ldapClient.search.mockResolvedValue({ searchEntries: entries })
  }

  const expectRejectedLdapAuthentication = async (expectedSearches: number, expectedBinds: number) => {
    usersManager.findUser.mockResolvedValue(null)
    usersManager.validateLocalPasswordForUser.mockResolvedValue(null)

    const result = await authProviderLDAP.validateUser('john', 'pwd')

    expect(result).toBeNull()
    expect(ldapClient.search).toHaveBeenCalledTimes(expectedSearches)
    expect(ldapClient.bind).toHaveBeenCalledTimes(expectedBinds)
    expect(usersManager.updateAccesses).not.toHaveBeenCalled()
    expect(adminUsersManager.createUserOrGuest).not.toHaveBeenCalled()
    expect(adminUsersManager.updateUserOrGuest).not.toHaveBeenCalled()
  }

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthProviderLDAP,
        {
          provide: UsersManager,
          useValue: {
            findUser: vi.fn(),
            logUser: vi.fn(),
            validateLocalPasswordForUser: vi.fn(),
            updateAccesses: vi.fn().mockResolvedValue(undefined),
            validateAppPassword: vi.fn(),
            fromUserId: vi.fn()
          }
        },
        {
          provide: AdminUsersManager,
          useValue: {
            createUserOrGuest: vi.fn(),
            updateUserOrGuest: vi.fn()
          }
        }
      ]
    }).compile()

    module.useLogger(['fatal'])
    authProviderLDAP = module.get<AuthProviderLDAP>(AuthProviderLDAP)
    adminUsersManager = module.get<Mocked<AdminUsersManager>>(AdminUsersManager)
    usersManager = module.get<Mocked<UsersManager>>(UsersManager)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    setLdapConfig()
    usersManager.updateAccesses.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('should authenticate a guest user via database and bypass LDAP', async () => {
    const guestUser: any = { id: '1', login: 'guest1', isGuest: true, isActive: true }
    usersManager.findUser.mockResolvedValue(guestUser)
    const dbAuthResult: any = { ...guestUser, token: 'jwt' }
    usersManager.validateLocalPasswordForUser.mockResolvedValue(dbAuthResult)

    const res = await authProviderLDAP.validateUser('guest1', 'pass', '127.0.0.1')

    expect(res).toEqual(dbAuthResult)
    expect(usersManager.validateLocalPasswordForUser).toHaveBeenCalledWith(guestUser, 'guest1', 'pass', '127.0.0.1', undefined)
    expect(Client).not.toHaveBeenCalled()
  })

  it('should bypass LDAP when scope is provided', async () => {
    const user = buildUser({ id: '12' })
    usersManager.findUser.mockResolvedValue(user)
    usersManager.validateLocalPasswordForUser.mockResolvedValue(user)

    const res = await authProviderLDAP.validateUser('john', 'app-password', '10.0.0.2', 'webdav' as any)

    expect(res).toBe(user)
    expect(usersManager.validateLocalPasswordForUser).toHaveBeenCalledWith(user, 'john', 'app-password', '10.0.0.2', 'webdav')
    expect(Client).not.toHaveBeenCalled()
  })

  it('should not expose a locked account when LDAP credentials are invalid', async () => {
    const lockedUser = buildUser({ isActive: false })
    usersManager.findUser.mockResolvedValue(lockedUser)
    usersManager.validateLocalPasswordForUser.mockResolvedValue(null)
    mockBindRejectInvalid()

    await expect(authProviderLDAP.validateUser('john', 'wrong-password')).resolves.toBeNull()
    expect(ldapClient.bind).toHaveBeenCalled()
    expect(usersManager.validateLocalPasswordForUser).toHaveBeenCalledWith(
      lockedUser,
      'john',
      'wrong-password',
      undefined,
      undefined,
      expect.any(Function)
    )
    expect(usersManager.updateAccesses).not.toHaveBeenCalled()
    expect(adminUsersManager.updateUserOrGuest).not.toHaveBeenCalled()
  })

  it('should throw FORBIDDEN for a locked account after valid LDAP credentials', async () => {
    usersManager.findUser.mockResolvedValue(buildUser({ isActive: false }))
    mockBindResolve()
    mockSearchEntries([{ uid: 'john', mail: 'john@example.org' }])
    const loggerErrorSpy = vi.spyOn(authProviderLDAP['logger'], 'error').mockImplementation(() => undefined as any)

    await expect(authProviderLDAP.validateUser('john', 'pwd')).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      message: 'Account locked'
    })
    expect(ldapClient.bind).toHaveBeenCalled()
    expect(ldapClient.search).toHaveBeenCalled()
    expect(loggerErrorSpy).toHaveBeenCalled()
    expect(usersManager.updateAccesses).not.toHaveBeenCalled()
    expect(adminUsersManager.updateUserOrGuest).not.toHaveBeenCalled()
  })

  it('should reject an empty password before accessing LDAP', async () => {
    const res = await authProviderLDAP.validateUser('john', '')

    expect(res).toBeNull()
    expect(usersManager.findUser).not.toHaveBeenCalled()
    expect(Client).not.toHaveBeenCalled()
    expect(ldapClient.bind).not.toHaveBeenCalled()
    expect(adminUsersManager.createUserOrGuest).not.toHaveBeenCalled()
  })

  it('should return null on invalid LDAP credentials without fallback', async () => {
    const existingUser: any = buildUser({ id: '1' })
    usersManager.findUser.mockResolvedValue(existingUser)
    mockBindRejectInvalid('invalid credentials')

    const res = await authProviderLDAP.validateUser('john', 'badpwd', '10.0.0.1')

    expect(res).toBeNull()
    expect(usersManager.logUser).not.toHaveBeenCalled()
    expect(usersManager.updateAccesses).not.toHaveBeenCalled()
  })

  it('should fallback to local auth when LDAP is unavailable and fallback is enabled', async () => {
    setLdapConfig({ options: { enablePasswordAuthFallback: true } })
    const existingUser: any = buildUser({ id: '2' })
    usersManager.findUser.mockResolvedValue(existingUser)
    usersManager.validateLocalPasswordForUser.mockResolvedValue(existingUser)
    const err = Object.assign(new Error('connect ECONNREFUSED'), { code: Array.from(CONNECT_ERROR_CODE)[0] })
    ldapClient.bind.mockRejectedValue({ errors: [err] })
    ldapClient.unbind.mockResolvedValue(undefined)

    const res = await authProviderLDAP.validateUser('john', 'pwd', '10.0.0.3')

    expect(res).toBe(existingUser)
    expect(usersManager.validateLocalPasswordForUser).toHaveBeenCalledWith(existingUser, 'john', 'pwd', '10.0.0.3', undefined, expect.any(Function))
  })

  it('should burn local password timing when LDAP is unavailable and local user is missing', async () => {
    setLdapConfig({ options: { enablePasswordAuthFallback: true } })
    usersManager.findUser.mockResolvedValue(null)
    usersManager.validateLocalPasswordForUser.mockResolvedValue(null)
    const err = Object.assign(new Error('connect ECONNREFUSED'), { code: Array.from(CONNECT_ERROR_CODE)[0] })
    ldapClient.bind.mockRejectedValue({ errors: [err] })
    ldapClient.unbind.mockResolvedValue(undefined)

    await expect(authProviderLDAP.validateUser('john', 'pwd', '10.0.0.4')).rejects.toThrow(/authentication service error/i)

    expect(usersManager.validateLocalPasswordForUser).toHaveBeenCalledWith(null, 'john', 'pwd', '10.0.0.4', undefined, expect.any(Function))
  })

  it('should throw SERVICE_UNAVAILABLE when LDAP is unavailable and fallback is disabled', async () => {
    setLdapConfig({ options: { enablePasswordAuthFallback: false } })
    const existingUser: any = buildUser({ id: '3' })
    usersManager.findUser.mockResolvedValue(existingUser)
    const err = Object.assign(new Error('connect ECONNREFUSED'), { code: Array.from(CONNECT_ERROR_CODE)[0] })
    ldapClient.bind.mockRejectedValue({ errors: [err] })
    ldapClient.unbind.mockResolvedValue(undefined)

    await expect(authProviderLDAP.validateUser('john', 'pwd')).rejects.toThrow(/authentication service error/i)
  })

  it('should allow admin local fallback when LDAP is unavailable even if fallback is disabled', async () => {
    setLdapConfig({ options: { enablePasswordAuthFallback: false } })
    const existingUser: any = buildUser({ id: '4', isAdmin: true })
    usersManager.findUser.mockResolvedValue(existingUser)
    usersManager.validateLocalPasswordForUser.mockResolvedValue(existingUser)
    const err = Object.assign(new Error('connect ECONNREFUSED'), { code: Array.from(CONNECT_ERROR_CODE)[0] })
    ldapClient.bind.mockRejectedValue({ errors: [err] })
    ldapClient.unbind.mockResolvedValue(undefined)

    const res = await authProviderLDAP.validateUser('john', 'pwd')

    expect(res).toBe(existingUser)
    expect(usersManager.validateLocalPasswordForUser).toHaveBeenCalledWith(existingUser, 'john', 'pwd', undefined, undefined, expect.any(Function))
  })

  it('should return null when LDAP entry lacks required fields', async () => {
    usersManager.findUser.mockResolvedValue(null)
    mockBindResolve()
    mockSearchEntries([{ uid: 'jane', cn: 'Jane Doe', mail: undefined }])
    const loggerErrorSpy = vi.spyOn(authProviderLDAP['logger'], 'error').mockImplementation(() => undefined as any)

    const res = await authProviderLDAP.validateUser('jane', 'pwd')

    expect(res).toBeNull()
    expect(adminUsersManager.createUserOrGuest).not.toHaveBeenCalled()
    expect(loggerErrorSpy).toHaveBeenCalled()
  })

  it.each([
    { attribute: 'login', entry: { uid: 'john ', mail: 'john@example.org' } },
    { attribute: 'email', entry: { uid: 'john', mail: 'john@example.org ' } }
  ])('should reject surrounding whitespace in the LDAP $attribute', async ({ entry }) => {
    usersManager.findUser.mockResolvedValue(null)
    mockBindResolve()
    mockSearchEntries([entry])

    await expect(authProviderLDAP.validateUser('john', 'pwd')).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      message: 'Invalid LDAP identity attributes'
    })
    expect(adminUsersManager.createUserOrGuest).not.toHaveBeenCalled()
    expect(adminUsersManager.updateUserOrGuest).not.toHaveBeenCalled()
  })

  it('should throw UNAUTHORIZED when autoCreateUser is disabled', async () => {
    setLdapConfig({ options: { autoCreateUser: false } })
    usersManager.findUser.mockResolvedValue(null)
    const checkAuthSpy = vi.spyOn<any, any>(authProviderLDAP as any, 'checkAuth').mockResolvedValue({
      uid: 'john',
      mail: 'john@example.org'
    })

    await expect(authProviderLDAP.validateUser('john', 'pwd')).rejects.toThrow(/user not found/i)
    checkAuthSpy.mockRestore()
  })

  it('should create a new admin user with permissions and name parsed from LDAP', async () => {
    setLdapConfig({
      options: {
        adminGroup: 'Admins',
        autoCreatePermissions: [USER_PERMISSION.PERSONAL_SPACE, USER_PERMISSION.WEBDAV]
      }
    })
    usersManager.findUser.mockResolvedValue(null)
    mockBindResolve()
    mockSearchEntries([
      {
        uid: 'john',
        givenName: 'John',
        sn: 'Doe',
        mail: 'john@example.org',
        memberOf: ['CN=Admins,OU=Groups,DC=example,DC=org']
      }
    ])
    const createdUser: any = { id: '2', login: 'john', isGuest: false, isActive: true, makePaths: vi.fn() }
    adminUsersManager.createUserOrGuest.mockResolvedValue(createdUser)
    usersManager.fromUserId.mockResolvedValue(createdUser)

    const res = await authProviderLDAP.validateUser('john', 'pwd', '192.168.1.10')

    expect(adminUsersManager.createUserOrGuest).toHaveBeenCalledWith(
      {
        login: 'john',
        email: 'john@example.org',
        password: 'pwd',
        role: USER_ROLE.ADMINISTRATOR,
        firstName: 'John',
        lastName: 'Doe',
        permissions: 'personal_space,webdav_access'
      },
      USER_ROLE.ADMINISTRATOR
    )
    expect(res).toBe(createdUser)
    expect(usersManager.updateAccesses).toHaveBeenCalledWith(createdUser, '192.168.1.10', true)
  })

  it('should handle LDAP storage quota mapping cases', async () => {
    vi.spyOn(commonFunctions, 'comparePassword').mockResolvedValue(true)
    const scenarios = [
      {
        mode: 'create',
        entry: { uid: 'john', mail: 'john@example.org', quotaBytes: '2048' },
        expectedQuota: 2048
      },
      {
        mode: 'create',
        entry: { uid: 'john', mail: 'john@example.org', quotaBytes: '0' },
        expectedQuota: null
      },
      {
        mode: 'update',
        entry: { uid: 'john', mail: 'john@example.org' },
        expectedUpdate: false
      },
      {
        mode: 'update',
        entry: { uid: 'john', mail: 'john@example.org', quotaBytes: null },
        expectedUpdate: true,
        expectedQuota: null
      },
      {
        mode: 'update',
        entry: { uid: 'john', mail: 'john@example.org', quotaBytes: 'invalid' },
        expectedUpdate: false
      },
      {
        mode: 'update',
        entry: { uid: 'john', mail: 'john@example.org', quotaBytes: '9007199254740992' },
        expectedUpdate: false
      }
    ] as const

    setLdapConfig({ attributes: { storageQuota: 'quotaBytes' } })

    for (const [index, scenario] of scenarios.entries()) {
      vi.clearAllMocks()
      mockBindResolve()
      mockSearchEntries([scenario.entry])

      if (scenario.mode === 'create') {
        const createdUser: any = { id: String(22 + index), login: 'john', isGuest: false, isActive: true, makePaths: vi.fn() }
        usersManager.findUser.mockResolvedValue(null)
        adminUsersManager.createUserOrGuest.mockResolvedValue(createdUser)
        usersManager.fromUserId.mockResolvedValue(createdUser)

        await authProviderLDAP.validateUser('john', 'pwd')

        expect(adminUsersManager.createUserOrGuest).toHaveBeenCalledWith(
          expect.objectContaining({ storageQuota: scenario.expectedQuota }),
          USER_ROLE.USER
        )
        continue
      }

      const existingUser: any = buildUser({ id: String(60 + index), email: 'john@example.org', firstName: '', lastName: '', storageQuota: 4096 })
      usersManager.findUser.mockResolvedValue(existingUser)

      await authProviderLDAP.validateUser('john', 'pwd')

      if (scenario.expectedUpdate) {
        expect(adminUsersManager.updateUserOrGuest).toHaveBeenCalledWith(
          existingUser.id,
          expect.objectContaining({ storageQuota: scenario.expectedQuota })
        )
      } else {
        expect(adminUsersManager.updateUserOrGuest).not.toHaveBeenCalled()
      }
    }
  })

  it('should accept adminGroup as full DN', async () => {
    setLdapConfig({
      options: {
        adminGroup: 'CN=Admins,OU=Groups,DC=example,DC=org'
      }
    })
    usersManager.findUser.mockResolvedValue(null)
    mockBindResolve()
    mockSearchEntries([
      {
        uid: 'john',
        givenName: 'John',
        sn: 'Doe',
        mail: 'john@example.org',
        memberOf: ['CN=Admins,OU=Groups,DC=example,DC=org']
      }
    ])
    const createdUser: any = { id: '9', login: 'john', isGuest: false, isActive: true, makePaths: vi.fn() }
    adminUsersManager.createUserOrGuest.mockResolvedValue(createdUser)
    usersManager.fromUserId.mockResolvedValue(createdUser)

    const res = await authProviderLDAP.validateUser('john', 'pwd')

    expect(adminUsersManager.createUserOrGuest).toHaveBeenCalledWith(
      expect.objectContaining({ role: USER_ROLE.ADMINISTRATOR }),
      USER_ROLE.ADMINISTRATOR
    )
    expect(res).toBe(createdUser)
  })

  it('should use groupOfNames to detect admin membership when memberOf is missing', async () => {
    setLdapConfig({ options: { adminGroup: 'Admins' } })
    usersManager.findUser.mockResolvedValue(null)
    mockBindResolve()
    ldapClient.search
      .mockResolvedValueOnce({
        searchEntries: [
          {
            uid: 'john',
            cn: 'John Doe',
            mail: 'john@example.org',
            dn: 'uid=john,ou=people,dc=example,dc=org'
          }
        ]
      })
      .mockResolvedValueOnce({ searchEntries: [{ cn: 'Admins' }] })
    const createdUser: any = { id: '3', login: 'john', isGuest: false, isActive: true, makePaths: vi.fn() }
    adminUsersManager.createUserOrGuest.mockResolvedValue(createdUser)
    usersManager.fromUserId.mockResolvedValue(createdUser)

    const res = await authProviderLDAP.validateUser('john', 'pwd')

    expect(adminUsersManager.createUserOrGuest).toHaveBeenCalledWith(
      expect.objectContaining({ role: USER_ROLE.ADMINISTRATOR }),
      USER_ROLE.ADMINISTRATOR
    )
    expect(res).toBe(createdUser)
  })

  it('should bind and read the exact DN for generic LDAP direct bind', async () => {
    setLdapConfig({ filter: '(department=IT)' })
    usersManager.findUser.mockResolvedValue(null)
    mockBindResolve()
    ldapClient.search.mockResolvedValueOnce({
      searchEntries: [{ uid: 'john', cn: 'John Doe', mail: 'john@example.org', dn: 'uid=john,ou=people,dc=example,dc=org' }]
    })
    const createdUser: any = { id: '4', login: 'john', isGuest: false, isActive: true, makePaths: vi.fn() }
    adminUsersManager.createUserOrGuest.mockResolvedValue(createdUser)
    usersManager.fromUserId.mockResolvedValue(createdUser)

    await authProviderLDAP.validateUser('DOMAIN\\john', 'pwd')

    const bindUserDN = 'uid=john,ou=people,dc=example,dc=org'
    expect(ldapClient.bind).toHaveBeenCalledWith(bindUserDN, 'pwd')
    expect(ldapClient.search).toHaveBeenCalledWith(bindUserDN, {
      scope: 'base',
      filter: '(&(objectClass=*)(department=IT))',
      attributes: (authProviderLDAP as any).requestedAttributes,
      sizeLimit: 1
    })
  })

  it('should use a verified subtree fallback when the exact LDAP entry cannot be read', async () => {
    setLdapConfig({ filter: '(department=IT)' })
    usersManager.findUser.mockResolvedValue(null)
    mockBindResolve()
    const fallbackUserDN = 'UID=john,OU=people,DC=example,DC=org'
    ldapClient.search.mockRejectedValueOnce(new InsufficientAccessError('base read denied')).mockResolvedValueOnce({
      searchEntries: [{ uid: 'john', cn: 'John Doe', mail: 'john@example.org', dn: fallbackUserDN }]
    })
    const createdUser: any = { id: '4', login: 'john', isGuest: false, isActive: true, makePaths: vi.fn() }
    adminUsersManager.createUserOrGuest.mockResolvedValue(createdUser)
    usersManager.fromUserId.mockResolvedValue(createdUser)

    const res = await authProviderLDAP.validateUser('DOMAIN\\john', 'pwd')

    const bindUserDN = 'uid=john,ou=people,dc=example,dc=org'
    expect(ldapClient.search).toHaveBeenNthCalledWith(1, bindUserDN, {
      scope: 'base',
      filter: '(&(objectClass=*)(department=IT))',
      attributes: (authProviderLDAP as any).requestedAttributes,
      sizeLimit: 1
    })
    expect(ldapClient.search).toHaveBeenNthCalledWith(2, 'ou=people,dc=example,dc=org', {
      scope: 'sub',
      filter: '(&(uid=john)(department=IT))',
      attributes: (authProviderLDAP as any).requestedAttributes
    })
    expect(ldapClient.bind).toHaveBeenNthCalledWith(1, bindUserDN, 'pwd')
    expect(ldapClient.bind).toHaveBeenNthCalledWith(2, fallbackUserDN, 'pwd')
    expect(res).toBe(createdUser)
  })

  it('should not use the subtree fallback when the exact entry does not match the configured filter', async () => {
    setLdapConfig({ filter: '(department=IT)' })
    mockBindResolve()
    ldapClient.search.mockResolvedValueOnce({ searchEntries: [] })

    await expectRejectedLdapAuthentication(1, 1)
  })

  it('should reject an ambiguous direct-bind fallback', async () => {
    mockBindResolve()
    ldapClient.search.mockRejectedValueOnce(new InsufficientAccessError('base read denied')).mockResolvedValueOnce({
      searchEntries: [
        { uid: 'john', mail: 'john@example.org', dn: 'uid=john,ou=people,dc=example,dc=org' },
        { uid: 'john', mail: 'john@other.example.org', dn: 'uid=john,ou=other,dc=example,dc=org' }
      ]
    })

    await expectRejectedLdapAuthentication(2, 1)
  })

  it('should reject a truncated direct-bind fallback before binding a candidate', async () => {
    mockBindResolve()
    ldapClient.search
      .mockRejectedValueOnce(new InsufficientAccessError('base read denied'))
      .mockRejectedValueOnce(new SizeLimitExceededError('server search limit reached'))

    await expectRejectedLdapAuthentication(2, 1)
  })

  it('should not use the subtree fallback for an unexpected exact-entry error', async () => {
    mockBindResolve()
    ldapClient.search.mockRejectedValueOnce(new Error('unexpected search failure'))

    await expectRejectedLdapAuthentication(1, 1)
  })

  it('should reject a fallback entry that does not accept the submitted password', async () => {
    ldapClient.unbind.mockResolvedValue(undefined)
    ldapClient.bind.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new InvalidCredentialsError('invalid credentials'))
    ldapClient.search.mockRejectedValueOnce(new InsufficientAccessError('base read denied')).mockResolvedValueOnce({
      searchEntries: [{ uid: 'john', mail: 'john@example.org', dn: 'uid=john,ou=people,dc=example,dc=org' }]
    })

    await expectRejectedLdapAuthentication(2, 2)
  })

  it('should escape the generic LDAP login when building the bind DN', () => {
    const bindUserDN = (authProviderLDAP as any).buildBindUserDN('john,ops\\team')

    expect(bindUserDN).toBe('uid=john\\,ops\\\\team,ou=people,dc=example,dc=org')
  })

  it('should use service bind for LDAP searches when configured', async () => {
    setLdapConfig({
      serviceBindDN: 'cn=svc,dc=example,dc=org',
      serviceBindPassword: 'secret'
    })
    usersManager.findUser.mockResolvedValue(null)
    mockBindResolve()
    ldapClient.search.mockResolvedValueOnce({
      searchEntries: [{ uid: 'john', cn: 'John Doe', mail: 'john@example.org', dn: 'uid=john,ou=people,dc=example,dc=org' }]
    })
    const createdUser: any = { id: '8', login: 'john', isGuest: false, isActive: true, makePaths: vi.fn() }
    adminUsersManager.createUserOrGuest.mockResolvedValue(createdUser)
    usersManager.fromUserId.mockResolvedValue(createdUser)

    await authProviderLDAP.validateUser('john', 'pwd')

    expect(ldapClient.bind).toHaveBeenCalledWith('cn=svc,dc=example,dc=org', 'secret')
    expect(ldapClient.bind).toHaveBeenCalledWith('uid=john,ou=people,dc=example,dc=org', 'pwd')
    expect(ldapClient.search).toHaveBeenCalledWith('ou=people,dc=example,dc=org', expect.objectContaining({ scope: 'sub' }))
  })

  it('should return null when service bind is set but user DN is not found', async () => {
    setLdapConfig({
      serviceBindDN: 'cn=svc,dc=example,dc=org',
      serviceBindPassword: 'secret'
    })
    usersManager.findUser.mockResolvedValue(null)
    mockBindResolve()
    ldapClient.search.mockResolvedValueOnce({ searchEntries: [] })
    const warnSpy = vi.spyOn(authProviderLDAP['logger'], 'warn').mockImplementation(() => undefined)

    const res = await authProviderLDAP.validateUser('john', 'pwd')

    expect(res).toBeNull()
    expect(warnSpy).toHaveBeenCalledOnce()
    expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({ tag: 'findUserEntry' }))
    expect(ldapClient.bind).toHaveBeenCalledWith('cn=svc,dc=example,dc=org', 'secret')
    expect(ldapClient.bind).not.toHaveBeenCalledWith('uid=john,ou=people,dc=example,dc=org', 'pwd')
  })

  it('should return null when user bind fails after service bind', async () => {
    setLdapConfig({
      serviceBindDN: 'cn=svc,dc=example,dc=org',
      serviceBindPassword: 'secret'
    })
    usersManager.findUser.mockResolvedValue(null)
    ldapClient.unbind.mockResolvedValue(undefined)
    ldapClient.bind.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new InvalidCredentialsError('invalid credentials'))
    ldapClient.search.mockResolvedValueOnce({
      searchEntries: [{ dn: 'uid=john,ou=people,dc=example,dc=org', cn: 'John Doe' }]
    })

    const res = await authProviderLDAP.validateUser('john', 'pwd')

    expect(res).toBeNull()
    expect(ldapClient.bind).toHaveBeenCalledWith('cn=svc,dc=example,dc=org', 'secret')
    expect(ldapClient.bind).toHaveBeenCalledWith('uid=john,ou=people,dc=example,dc=org', 'pwd')
  })

  it('should keep admin role when adminGroup is not configured', async () => {
    setLdapConfig({ options: { adminGroup: undefined } })
    const existingUser: any = buildUser({ id: '5', role: USER_ROLE.ADMINISTRATOR })
    usersManager.findUser.mockResolvedValue(existingUser)
    mockBindResolve()
    mockSearchEntries([{ uid: 'john', cn: 'John Doe', mail: 'john@example.org' }])
    vi.spyOn(commonFunctions, 'comparePassword').mockResolvedValue(true)

    await authProviderLDAP.validateUser('john', 'pwd')

    expect(adminUsersManager.updateUserOrGuest).toHaveBeenCalled()
    const updateArgs = adminUsersManager.updateUserOrGuest.mock.calls[0][1]
    expect(updateArgs).toEqual(expect.objectContaining({ email: 'john@example.org' }))
    expect(updateArgs).toEqual(expect.not.objectContaining({ role: expect.anything() }))
  })

  it('should reject LDAP login when the required administrator demotion fails', async () => {
    setLdapConfig({ options: { adminGroup: 'admins' } })
    usersManager.findUser.mockResolvedValue(buildUser({ id: '5', role: USER_ROLE.ADMINISTRATOR, isAdmin: true }))
    mockBindResolve()
    ldapClient.search
      .mockResolvedValueOnce({ searchEntries: [{ uid: 'john', mail: 'john@example.org' }] })
      .mockResolvedValueOnce({ searchEntries: [] })
    vi.spyOn(commonFunctions, 'comparePassword').mockResolvedValue(true)
    adminUsersManager.updateUserOrGuest.mockRejectedValueOnce(new Error('Database unavailable'))

    await expect(authProviderLDAP.validateUser('john', 'pwd')).rejects.toMatchObject({ status: HttpStatus.INTERNAL_SERVER_ERROR })

    expect(adminUsersManager.updateUserOrGuest).toHaveBeenCalledWith('5', expect.objectContaining({ role: USER_ROLE.USER }))
    expect(usersManager.updateAccesses).not.toHaveBeenCalled()
    expect(usersManager.validateLocalPasswordForUser).not.toHaveBeenCalled()
  })

  it('should update existing user and avoid reassigning password locally', async () => {
    const existingUser: any = buildUser({ id: '6' })
    usersManager.findUser.mockResolvedValue(existingUser)
    mockBindResolve()
    mockSearchEntries([{ uid: 'john', displayName: 'Jane Doe', mail: 'john@example.org' }])
    const compareSpy = vi.spyOn(commonFunctions, 'comparePassword').mockResolvedValue(false)
    const splitSpy = vi.spyOn(commonFunctions, 'splitFullName').mockReturnValue({ firstName: 'Jane', lastName: 'Doe' })

    const res = await authProviderLDAP.validateUser('john', 'new-plain-password', '127.0.0.2')

    expect(adminUsersManager.updateUserOrGuest).toHaveBeenCalledWith(
      '6',
      expect.objectContaining({
        email: 'john@example.org',
        firstName: 'Jane',
        lastName: 'Doe'
      })
    )
    expect(existingUser.password).toBe('hashed')
    expect(existingUser).toMatchObject({ email: 'john@example.org', firstName: 'Jane', lastName: 'Doe' })
    expect(existingUser.setFullName).toHaveBeenCalledWith(true)
    expect(usersManager.updateAccesses).toHaveBeenCalledWith(existingUser, '127.0.0.2', true)
    expect(res).toBe(existingUser)

    compareSpy.mockRestore()
    splitSpy.mockRestore()
  })

  it('should throw FORBIDDEN when LDAP login does not match user login', async () => {
    const existingUser: any = buildUser({ id: '7', login: 'john' })
    usersManager.findUser.mockResolvedValue(existingUser)
    mockBindResolve()
    mockSearchEntries([{ uid: 'jane', cn: 'Jane Doe', mail: 'jane@example.org' }])

    await expect(authProviderLDAP.validateUser('john', 'pwd')).rejects.toThrow(/account matching error/i)
  })

  it('should reject a Unicode look-alike LDAP login selected through a legacy database collation', async () => {
    const existingUser: any = buildUser({ id: '8', login: 'john' })
    usersManager.findUser.mockResolvedValue(existingUser)
    mockBindResolve()
    mockSearchEntries([{ uid: 'j\u00f6hn', cn: 'Look-alike User', mail: 'john@example.org' }])

    await expect(authProviderLDAP.validateUser('j\u00f6hn', 'pwd')).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      message: 'Account matching error'
    })
    expect(adminUsersManager.createUserOrGuest).not.toHaveBeenCalled()
    expect(adminUsersManager.updateUserOrGuest).not.toHaveBeenCalled()
  })

  it('should build LDAP logins and filters for AD and standard LDAP', () => {
    setLdapConfig({ attributes: { login: LDAP_LOGIN_ATTR.UPN }, upnSuffix: 'sync-in.com', filter: '(memberOf=cn=staff)' })
    const adLogin = (authProviderLDAP as any).buildLdapLogin('john')
    expect(adLogin).toBe('john@sync-in.com')
    const adFilter = (authProviderLDAP as any).buildUserFilter('SYNC-IN\\john', '(memberOf=cn=staff)')
    expect(adFilter).toContain('(sAMAccountName=john)')
    expect(adFilter).toContain('(userPrincipalName=john)')
    expect(adFilter).toContain('(mail=john)')
    expect(adFilter).toContain('(memberOf=cn=staff)')

    setLdapConfig({ attributes: { login: LDAP_LOGIN_ATTR.UID }, filter: '(department=IT)' })
    const ldapFilter = (authProviderLDAP as any).buildUserFilter('john', '(department=IT)')
    expect(ldapFilter).toContain('(uid=john)')
    expect(ldapFilter).toContain('(cn=john)')
    expect(ldapFilter).toContain('(mail=john)')
    expect(ldapFilter).toContain('(department=IT)')

    setLdapConfig({ attributes: { login: LDAP_LOGIN_ATTR.SAM }, netbiosName: 'SYNC' })
    const samLogin = (authProviderLDAP as any).buildLdapLogin('john')
    expect(samLogin).toBe('SYNC\\john')
  })

  it('should normalize LDAP entries for memberOf and array attributes', () => {
    const entry = {
      uid: ['john'],
      mail: ['john@example.org', 'john2@example.org'],
      memberOf: ['CN=Admins,OU=Groups,DC=example,DC=org', 'CN=Staff,OU=Groups,DC=example,DC=org']
    }

    const normalized = (authProviderLDAP as any).convertToLdapUserEntry(entry)

    expect(normalized.uid).toBe('john')
    expect(normalized.mail).toBe('john@example.org')
    expect(normalized.memberOf).toEqual(['CN=Admins,OU=Groups,DC=example,DC=org', 'Admins', 'CN=Staff,OU=Groups,DC=example,DC=org', 'Staff'])
  })

  it('should load CA from file and keep inline CA values', async () => {
    const tmpPath = await mkdtemp(path.join(tmpdir(), 'ldap-tls-'))
    const caPath = path.join(tmpPath, 'ca.pem')
    await writeFile(caPath, 'CA_PEM')

    setLdapConfig({ tlsOptions: { ca: [caPath, 'INLINE_CA'] } })

    const initialClientOptions = await (authProviderLDAP as any).clientOptionsPromise
    expect(initialClientOptions.tlsOptions).toEqual({
      ca: ['CA_PEM', 'INLINE_CA']
    })

    const initialCa = initialClientOptions.tlsOptions.ca
    ;(authProviderLDAP as any).ldapConfig.tlsOptions.ca = 'CHANGED_INLINE'
    expect((await (authProviderLDAP as any).clientOptionsPromise).tlsOptions.ca).toBe(initialCa)

    await rm(tmpPath, { recursive: true, force: true })
  })

  it('should warn and fallback when ca path is not readable', async () => {
    const warnSpy = vi.spyOn(authProviderLDAP['logger'], 'warn').mockImplementation(() => undefined)
    const unreadableCaPath = '/definitely/missing/ca.pem'

    const ca = await (authProviderLDAP as any).readTlsCa(unreadableCaPath)

    expect(ca).toBe(unreadableCaPath)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        msg: expect.stringContaining('unable to read ca path, assume inline PEM content')
      })
    )
  })
})
