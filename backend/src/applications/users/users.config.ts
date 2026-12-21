import { z } from 'zod'

export const UsersConfigSchema = z.looseObject({ showUngroupedUsers: z.boolean().default(true) })

// Explicit public representation of a user. Sensitive and backend-only fields
// such as password, secrets, externalId, impersonatedFromId and exp are
// intentionally absent and are therefore stripped by Zod.
export const serializedUserSchema = z
  .object({
    id: z.string(),
    login: z.string(),
    email: z.string().nullable(),
    firstName: z.string().nullable(),
    lastName: z.string().nullable(),
    role: z.number(),
    language: z.string().nullable(),
    isActive: z.boolean(),
    preferences: z.unknown(),
    notification: z.number(),
    onlineStatus: z.number(),
    permissions: z.string(),
    storageUsage: z.number().nullable(),
    storageQuota: z.number().nullable(),
    storageIndexing: z.boolean(),
    versionsEnabled: z.boolean(),
    passwordAttempts: z.number(),
    currentIp: z.string().nullable(),
    lastIp: z.string().nullable(),
    currentAccess: z.union([z.date(), z.string()]).nullable(),
    lastAccess: z.union([z.date(), z.string()]).nullable(),
    createdAt: z.union([z.date(), z.string()]),
    impersonatedClientId: z.string(),
    clientId: z.string(),
    fullName: z.string(),
    impersonated: z.boolean(),
    authSession: z.unknown(),
    avatarBase64: z.string()
  })
  .partial()
  .extend({
    applications: z.array(z.string()),
    // Computed getters are not enumerable class properties, so they must be
    // explicitly included in the serialized representation.
    isAdmin: z.boolean(),
    isUser: z.boolean(),
    isGuest: z.boolean(),
    isLink: z.boolean(),
    quotaIsExceeded: z.boolean(),
    twoFaEnabled: z.boolean(),
    appPasswords: z.number()
  })

// Derived getters are recomputed when the cached data creates a new UserModel.
// twoFaEnabled is retained because it is needed to restore the corresponding
// public authentication state without caching the underlying secret.
export const cachedUserSchema = serializedUserSchema.omit({
  isAdmin: true,
  isUser: true,
  isGuest: true,
  isLink: true,
  quotaIsExceeded: true,
  appPasswords: true
})
