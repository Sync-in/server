export type FilesOverwriteAction = 'cancel' | 'skip' | 'keepBoth' | 'overwrite'

export interface FileTreeEvent {
  id: string
  name: string
  path: string
  mime: string
  permissions?: string
}
