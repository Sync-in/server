import { z } from 'zod'
import { integerNumberSchema } from '../../../configuration/config.schema.js'
import { fileIdSchema, fileReferenceIdSchema } from '../../files/core/schemas/files-validation.schema.js'

export const createOrUpdateCommentSchema = z.object({
  fileId: fileReferenceIdSchema,
  content: z.string().min(1),
  commentId: integerNumberSchema.nullish()
})

export type CreateOrUpdateCommentDto = z.infer<typeof createOrUpdateCommentSchema>

export const updateCommentSchema = createOrUpdateCommentSchema.extend({ fileId: fileIdSchema })

export const deleteCommentSchema = z.object({
  fileId: fileIdSchema,
  commentId: integerNumberSchema
})

export type DeleteCommentDto = z.infer<typeof deleteCommentSchema>
