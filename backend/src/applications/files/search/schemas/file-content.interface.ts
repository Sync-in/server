export interface FileContent {
  path: string
  name: string
  mime: string
  size: number
  mtime: number
  // used for inserts
  content?: string | null
  // used for search
  matches?: string[]
  // used for search
  score?: number
  // used for search display
  displayRootName?: string
}
