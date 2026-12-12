import type { FileVersionListItem } from '@sync-in-server/backend/src/applications/files/versions/interfaces/file-version-access.interface'
import type { FileModel } from '../../files/models/file.model'

export interface VersionRestore {
  file: FileModel
  path: string
  version: FileVersionListItem
}

export interface RestoredVersionFile {
  file: FileModel
  permissions?: string
}
