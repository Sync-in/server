import { z } from 'zod'
import { fileIdSchema, fileReferenceIdSchema } from '../../core/schemas/files-validation.schema.js'

export const fileFavoriteSchema = z.object({
  fileId: fileReferenceIdSchema
})

export type FileFavoriteDto = z.infer<typeof fileFavoriteSchema>

export const deleteFileFavoriteSchema = z.object({
  fileId: fileIdSchema
})

export type DeleteFileFavoriteDto = z.infer<typeof deleteFileFavoriteSchema>
