import { z } from 'zod'
import { unsignedBigIntIdSchema } from '../../../infrastructure/database/identifiers.js'
import { sanitizeName } from '../../files/core/utils/files.js'
import { GROUP_VISIBILITY } from '../constants/group.js'

const optionalGroupNameSchema = z.string().trim().overwrite(sanitizeName).min(1).optional()

export const userCreateOrUpdateGroupSchema = z.object({
  name: optionalGroupNameSchema,
  description: z.string().nullish()
})

export type UserCreateOrUpdateGroupDto = z.infer<typeof userCreateOrUpdateGroupSchema>

export const createOrUpdateGroupSchema = userCreateOrUpdateGroupSchema.extend({
  visibility: z.enum(GROUP_VISIBILITY).nullish(),
  permissions: z.string().nullish(),
  parentId: unsignedBigIntIdSchema.nullish()
})

export type CreateOrUpdateGroupDto = z.infer<typeof createOrUpdateGroupSchema>

export const userIdsSchema = z.array(unsignedBigIntIdSchema)
