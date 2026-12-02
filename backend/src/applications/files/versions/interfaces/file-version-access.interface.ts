import type { FileVersionRevision } from './file-version.interface.js'

export interface FileVersionListItem extends Pick<FileVersionRevision, 'revisionId' | 'capturedAt' | 'writtenAt' | 'author'> {
  size: number
}

export interface FileVersionContent {
  path: string
  size: number
}
