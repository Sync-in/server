export type CopyMoveDestinationMode = 'add' | 'update' | 'replace'
export type FileMoveCopyObserver = (copiedPath: string) => Promise<void>

export interface CopyMoveFileResponse {
  path: string
  name: string
  mime: string
}
