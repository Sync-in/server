export interface SyncStatus {
  syncPathId: string
  state: boolean
  reportOnly: boolean
  mainError?: string
  lastErrors?: any[]
  localSize?: number | null
  remoteSize?: number | null
}
