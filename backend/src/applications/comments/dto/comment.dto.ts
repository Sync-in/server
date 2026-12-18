import { z } from 'zod'
import { isValidUnsignedBigIntId } from '../../../infrastructure/database/identifiers.js'
import { fileIdSchema, fileReferenceIdSchema } from '../../files/core/schemas/files-validation.schema.js'

const commentIdSchema = z.string().refine(isValidUnsignedBigIntId, { message: 'Invalid comment id' })

export const createOrUpdateCommentSchema = z.object({
  fileId: fileReferenceIdSchema,
  content: z.string().min(1),
  commentId: commentIdSchema.nullish()
})

export type CreateOrUpdateCommentDto = z.infer<typeof createOrUpdateCommentSchema>

export const updateCommentSchema = createOrUpdateCommentSchema.extend({ fileId: fileIdSchema })

export const deleteCommentSchema = z.object({
  fileId: fileIdSchema,
  commentId: commentIdSchema
})

export type DeleteCommentDto = z.infer<typeof deleteCommentSchema>
