import type { FileVersionRevision } from './file-version.interface.js'

export interface FileVersionListItem extends Pick<FileVersionRevision, 'revisionId' | 'capturedAt' | 'writtenAt' | 'author' | 'name'> {
  size: number
}

export interface FileVersionsPage {
  versions: FileVersionListItem[]
  canRestore: boolean
  canRestoreCopy: boolean
  canDelete: boolean
}

export interface FileVersionContent extends Pick<FileVersionRevision, 'capturedAt'> {
  path: string
  size: number
}

export interface FileVersionNameUpdate {
  name: string | null
}
