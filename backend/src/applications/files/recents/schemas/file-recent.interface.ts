export interface FileRecent {
  // Browser file identity: database id when available, otherwise negative inode.
  id: string
  // The recents API returns repository presence flags here.
  ownerId?: number | null
  spaceId?: number | null
  shareId?: number | null
  path: string
  name: string
  mime: string
  mtime: number
  displayRootName?: string
}

export interface StoredFileRecent extends Omit<FileRecent, 'ownerId' | 'spaceId' | 'shareId'> {
  ownerId?: string | null
  spaceId?: string | null
  shareId?: string | null
}

export interface FileRecentLocation {
  ownerId?: string
  spaceId?: string
  shareId?: string | string[]
  path: string
}

export type FileRecentUpdate = Pick<FileRecent, 'id'> & Partial<Pick<FileRecent, 'name' | 'mime' | 'mtime'>>

export interface FileRecentDeletion {
  userId: string
  spaceId: string
  inPersonalSpace: boolean
  inSharesRepository: boolean
  path: string
}
