import type { UserPreferences } from '@sync-in-server/backend/src/applications/users/interfaces/user-preferences.interface'
import type { FileModel } from '../models/file.model'

export type FileChangeHandler = (file: FileModel) => void
export type ViewerHookResult = { action: 'open'; shortMime: string } | { action: 'offerDownload'; message?: string }
export type ImageEditor = 'photopea'
export type ImageViewer = 'preview' | ImageEditor
export type FileViewerChoice = { kind: 'image'; viewer: ImageViewer } | { kind: 'office'; viewer: NonNullable<UserPreferences['editor']> }

export interface ImageEditorOption {
  editor: ImageEditor
  opensDirectly: boolean
}
