import { z } from 'zod'
import { booleanFromStringSchema, positiveIntegerFromStringSchema, safeIntegerFromStringSchema } from '../../../../configuration/config.schema.js'
import { isValidFileId, isValidFileReferenceId } from '../utils/files.js'

export const fileReferenceIdSchema = z.string().refine(isValidFileReferenceId, { message: 'Invalid file id' })
export const fileIdSchema = z.string().refine(isValidFileId, { message: 'Invalid file id' })
export const filesRecentsLimitQuerySchema = positiveIntegerFromStringSchema.optional()
export const thumbnailSizeQuerySchema = safeIntegerFromStringSchema.optional()
export const forceAsFileOwnerQuerySchema = booleanFromStringSchema.optional()
export const taskIdParameterSchema = z.string()
export const optionalTaskIdParameterSchema = taskIdParameterSchema.optional()
