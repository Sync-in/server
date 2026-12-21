export interface TemporaryDirectorySnapshot {
  fileNames: string[]
  path: string
}

export type TemporaryDirectoriesByUser = Map<string, Map<string, TemporaryDirectorySnapshot>>
