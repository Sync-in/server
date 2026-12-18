import { z } from 'zod'
import { unsignedBigIntIdSchema } from '../../../../infrastructure/database/identifiers.js'
import { fileReferenceIdSchema } from '../../core/schemas/files-validation.schema.js'

export const fileFavoriteSchema = z.object({
  fileId: fileReferenceIdSchema
})

export type FileFavoriteDto = z.infer<typeof fileFavoriteSchema>

export const deleteFileFavoriteSchema = z.object({
  fileId: unsignedBigIntIdSchema
})

export type DeleteFileFavoriteDto = z.infer<typeof deleteFileFavoriteSchema>
