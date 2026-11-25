export type CopyMoveDestinationMode = 'add' | 'update' | 'replace'

export interface CopyMoveFileResponse {
  path: string
  name: string
  mime: string
}
