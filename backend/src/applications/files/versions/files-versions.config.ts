import { z } from 'zod'

export const FilesVersionsConfigSchema = z.looseObject({
  enabled: z.boolean().default(false),
  minFreeSpace: z.number().int().min(0).default(1073741824),
  retention: z
    .looseObject({
      mode: z.enum(['auto', 'limits']).default('auto'),
      maxVersionsPerFile: z.number().int().min(0).default(0),
      maxVersionAgeDays: z.number().int().min(0).default(0)
    })
    .prefault({})
})
