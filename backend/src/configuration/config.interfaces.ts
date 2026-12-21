import type { DocumentTypes } from '../applications/files/core/constants/samples.js'
import type { FileEditorProviders } from '../applications/files/editors/file-editor-providers.interface.js'

export interface ServerConfig {
  twoFaEnabled: boolean
  mailServerEnabled: boolean
  files: {
    contentIndexingEnabled: boolean
    versionsEnabled: boolean
    transfers: {
      maxUploadSize: number | null
      maxChunkSize: number | null
    }
    editors: FileEditorProviders
    sampleDocuments: DocumentTypes
  }
}
