import type { AuthLinkContext } from '../../../auth/interfaces/auth-link.interface'
import type { FileTaskClient, FileTaskGeneration } from './file-task-view.interface'

export interface FileUpload extends File {
  relativePath?: string
}

export interface FileUploadGroup {
  multipartBatches: FileUploadMultipartBatch[]
  sessionFiles: FileUpload[]
  size: number
}

export interface FileUploadMultipartBatch {
  fileCount: number
  form: FormData
  size: number
}

export interface FileUploadDestination {
  path: string
  linkContext: AuthLinkContext | null
  taskSession: FileTaskGeneration | undefined
}

export interface FileUploadTaskRequest {
  completed: Promise<void>
  controller: AbortController
  destination: FileUploadDestination
  done: boolean
  notifyCompletion: boolean
  resolveCompleted: () => void
  run: (task: FileTaskClient, signal: AbortSignal) => Promise<void>
  started: boolean
  task: FileTaskClient
}
