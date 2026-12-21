import type { File } from '../schemas/file.interface.js'

// Storage scope fields are also used in file lock keys.
export interface FileDBProps extends Partial<Pick<File, 'ownerId' | 'spaceId' | 'spaceExternalRootId' | 'shareExternalId' | 'inTrash' | 'path'>> {
  inTrash: boolean
  // full path with name
  path: string
}
