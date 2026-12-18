import type { FileContent } from '@sync-in-server/backend/src/applications/files/search/schemas/file-content.interface'
import { FileLocationModel } from './file-location.model'

export class FileContentModel extends FileLocationModel<FileContent['id']> implements FileContent {
  size: number
  matches: string[]

  constructor(props: FileContent) {
    super(props)
  }
}
