import { z } from 'zod'
import { httpBaseUrlSchema, optionalHttpBaseUrlSchema } from '../../../../configuration/config.schema.js'

export const PhotopeaConfigSchema = z.discriminatedUnion('enabled', [
  z.looseObject({
    enabled: z.literal(false).default(false),
    publicUrl: optionalHttpBaseUrlSchema.default(null)
  }),
  z.looseObject({
    enabled: z.literal(true),
    publicUrl: z
      .string()
      .trim()
      .pipe(httpBaseUrlSchema)
      .transform((url) => new URL(url).toString())
  })
])
