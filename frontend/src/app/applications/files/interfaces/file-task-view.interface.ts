import type { LucideIcon } from '@lucide/angular'
import type { FileTask } from '@sync-in-server/backend/src/applications/files/tasks/models/file-task'
import type { AuthLinkContext } from '../../../auth/interfaces/auth-link.interface'

export type TaskProgressbarType = 'warning' | 'danger' | null
export type TaskProgressItemType = 'currentSize' | 'totalSize' | 'size' | 'directories' | 'files' | 'endedAt'

export interface TaskProgressItem {
  icon?: LucideIcon
  type: TaskProgressItemType
  value: number
}

export interface FileTaskClient extends FileTask {
  completionHandled?: boolean
  displayName?: string
  generation?: FileTaskGeneration
}

export interface FileTaskGeneration {
  readonly owner: symbol
}

export interface FileTaskState {
  identity: string | AuthLinkContext
  generation: FileTaskGeneration
  active: FileTaskClient[]
  ended: FileTaskClient[]
  historyLoaded: boolean
}

export interface FileTaskView extends FileTaskClient {
  ui: {
    cancelled: boolean
    cancellable: boolean
    displayPriority: number
    error: boolean
    openable: boolean
    operationIcon: LucideIcon
    pending: boolean
    progress: number
    progressItems: TaskProgressItem[]
    progressType: TaskProgressbarType
    queued: boolean
    statusIcon: LucideIcon
  }
}
