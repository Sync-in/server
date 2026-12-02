import { z } from 'zod'
import { positiveIntegerFromStringSchema } from '../../../../configuration/config.schema.js'
import { FILE_VERSION_REVISION_NAME } from '../constants/versions.js'

export const fileVersionRevisionIdSchema = z.string().regex(FILE_VERSION_REVISION_NAME)
export const fileVersionsLimitSchema = positiveIntegerFromStringSchema.pipe(z.number().max(100)).optional()
