import type { File } from '../schemas/file.interface.js'

export interface FileSpace extends Pick<File, 'ownerId' | 'path' | 'isDir' | 'inTrash' | 'mime'> {
  id: File['id'] | null
  name: string
  // permissions are inherited from the shared file (space and root permissions are intersected)
  permissions?: string
  space: {
    alias: string
    name: string
    root: { alias: string; name: string }
  }
}
