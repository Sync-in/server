import { z } from 'zod'
import { unsignedBigIntIdSchema } from '../../../infrastructure/database/identifiers.js'
import { fileReferenceIdSchema } from '../../files/core/schemas/files-validation.schema.js'

export const createOrUpdateCommentSchema = z.object({
  fileId: fileReferenceIdSchema,
  content: z.string().min(1),
  commentId: unsignedBigIntIdSchema.nullish()
})

export type CreateOrUpdateCommentDto = z.infer<typeof createOrUpdateCommentSchema>

export const updateCommentSchema = createOrUpdateCommentSchema.extend({ fileId: unsignedBigIntIdSchema })

export const deleteCommentSchema = z.object({
  fileId: unsignedBigIntIdSchema,
  commentId: unsignedBigIntIdSchema
})

export type DeleteCommentDto = z.infer<typeof deleteCommentSchema>
