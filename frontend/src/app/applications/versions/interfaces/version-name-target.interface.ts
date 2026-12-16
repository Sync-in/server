import type { FileVersionListItem } from '@sync-in-server/backend/src/applications/files/versions/interfaces/file-version-access.interface'

export interface VersionNameTarget {
  encodedPath: string
  version: FileVersionListItem
}
