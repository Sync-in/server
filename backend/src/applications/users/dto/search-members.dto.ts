import { z } from 'zod'
import { unsignedBigIntIdSchema } from '../../../infrastructure/database/identifiers.js'

export const searchMembersSchema = z.object({
  search: z
    .string()
    .trim()
    .toLowerCase()
    .nullable()
    .transform((value) => value ?? ''),
  ignoreUserIds: z.array(unsignedBigIntIdSchema).nullish(),
  ignoreGroupIds: z.array(unsignedBigIntIdSchema).nullish(),
  onlyUsers: z.boolean().nullish().default(false),
  onlyGroups: z.boolean().nullish().default(false),
  excludePersonalGroups: z.boolean().nullish().default(false),
  onlyPersonalGroups: z.boolean().nullish().default(false),
  isGroupManager: z.boolean().nullish().default(false),
  usersRole: z.number().int().nullish(),
  withPermissions: z.boolean().nullish().default(false)
})

export const adminSearchMembersSchema = searchMembersSchema.extend({
  excludePermissionGroups: z.boolean().optional()
})

type SearchMembersSchemaInput = z.input<typeof searchMembersSchema>

export type SearchMembersDto = Omit<SearchMembersSchemaInput, 'search'> & { search: string }
export type ValidatedSearchMembersDto = z.output<typeof searchMembersSchema>
export type AdminSearchMembersDto = SearchMembersDto & Pick<z.input<typeof adminSearchMembersSchema>, 'excludePermissionGroups'>
export type ValidatedAdminSearchMembersDto = z.output<typeof adminSearchMembersSchema>
