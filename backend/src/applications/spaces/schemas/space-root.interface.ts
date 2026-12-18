import type { spacesRoots } from './spaces-roots.schema.js'

type SpaceRootSchema = typeof spacesRoots.$inferSelect

export interface SpaceRoot extends SpaceRootSchema {
  alias: string
  name: string
  ownerId: number
  externalPath: string
  permissions: string
  createdAt: Date
  modifiedAt: Date
}
