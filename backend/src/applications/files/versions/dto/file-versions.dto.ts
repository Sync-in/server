import { z } from 'zod'
import { regExpInvalidFileName } from '../../../../common/shared.js'
import { positiveIntegerFromStringSchema } from '../../../../configuration/config.schema.js'
import { FILE_VERSION_LABEL_MAX_LENGTH, FILE_VERSION_REVISION_NAME } from '../constants/versions.js'

export const fileVersionRevisionIdSchema = z.string().regex(FILE_VERSION_REVISION_NAME)
export const fileVersionsLimitSchema = positiveIntegerFromStringSchema.pipe(z.number().max(100)).optional()
export const fileVersionNameUpdateSchema = z.object({
  name: z.string().trim().min(1).max(FILE_VERSION_LABEL_MAX_LENGTH).nullable()
})

export const fileVersionRestoreCopySchema = z.object({
  name: z
    .string()
    .trim()
    .refine((name) => !!name && !regExpInvalidFileName.test(name), { message: 'Invalid name' })
})
