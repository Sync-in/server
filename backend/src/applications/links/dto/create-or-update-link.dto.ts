import { z } from 'zod'
import { currentDate, isProvisionalId } from '../../../common/shared.js'
import { isValidUnsignedBigIntId } from '../../../infrastructure/database/identifiers.js'
import { USER_PASSWORD_MIN_LENGTH } from '../../users/constants/user.js'

// Draft links use negative IDs until the server creates them.
export const linkMemberIdSchema = z.string().refine((value) => isValidUnsignedBigIntId(isProvisionalId(value) ? value.slice(1) : value), {
  message: 'Invalid link ID'
})

export const createOrUpdateLinkSchema = z.object({
  uuid: z.string().nullish(),
  name: z.string().nullish(),
  email: z.string().nullish(),
  language: z.string().nullish(),
  limitAccess: z.coerce.number().optional(),
  expiresAt: z
    .preprocess((value) => (typeof value === 'string' ? (value ? currentDate(value) : null) : value ? value : null), z.date().nullable())
    .optional(),
  requireAuth: z.boolean().optional(),
  isActive: z.boolean().optional(),
  permissions: z.string().nullish(),
  password: z.string().min(USER_PASSWORD_MIN_LENGTH).nullish(),
  // used for update link from links component
  shareName: z.string().nullish(),
  // used for update link from links component
  shareDescription: z.string().nullish()
})

export type CreateOrUpdateLinkDto = z.infer<typeof createOrUpdateLinkSchema>
