import { SPACE_ALIAS } from '../../../spaces/constants/spaces.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import type { FileProps } from '../../core/interfaces/file-props.interface.js'
import type { filesFavorites } from './files-favorites.schema.js'

export type FileFavoriteRepository = SPACE_ALIAS.PERSONAL | FILE_REPOSITORY.SPACE | FILE_REPOSITORY.SHARE

export interface FileFavorite extends FileProps, Pick<typeof filesFavorites.$inferSelect, 'fileId'> {
  createdAt: Date
  isDisabled: boolean
  // `path` contains the logical parent location when the file remains accessible.
  repository?: FileFavoriteRepository
  displayRootName?: string
  // Canonical browser path used to resolve and open an accessible favorite; null when no location is available.
  targetPath: string | null
}

export type FileFavoriteIdentity = Pick<FileFavorite, 'fileId'>

export interface FileFavoriteLocation extends FileFavoriteIdentity {
  repository: FileFavoriteRepository
  path: string
  name: string
  displayRootName?: string
  targetPath: string
  contextId: string
  rootId: string
}
