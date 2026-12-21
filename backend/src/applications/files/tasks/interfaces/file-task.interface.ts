import type { FileTask } from '../models/file-task.js'
import type { FILE_OPERATION } from '../../core/constants/operations.js'
import type { CopyMoveDestinationMode, FileMoveCopyObserver } from '../../core/interfaces/copy-move-file.interface.js'

export interface FileTasksPollResponse {
  active: FileTask[]
  ended: FileTask[]
  missingIds: string[]
}
export interface FileTaskTransferOptions {
  beforeCommit?: () => Promise<void>
  beforeTransfer?: () => Promise<void>
  executionId: string
  observeCopy?: FileMoveCopyObserver
  onTransferStart?: () => void
  onProgress?: (bytes: number) => void
  operation: FILE_OPERATION
  overwrite?: boolean
  signal: AbortSignal
  stagingDir?: string
  userId: string
}

export interface FileTaskCopyTaskOptions extends FileTaskTransferOptions {
  destinationMode?: CopyMoveDestinationMode
  overwriteFile?: FileTaskCopyTransferOptions['overwriteFile']
  preserveTimestamps?: boolean
  recursive?: boolean
}

export interface FileTaskCopyTransferOptions {
  deleteDestination: () => Promise<void>
  destinationMode: CopyMoveDestinationMode
  isDirectory: boolean
  overwrite: boolean
  overwriteFile?: (write: () => Promise<void>, incomingPath: string) => Promise<void>
  recursive: boolean
  signal: AbortSignal
}

export interface FileTaskExtractionEntry {
  path: string
  isDirectory: boolean
  size: number
}
