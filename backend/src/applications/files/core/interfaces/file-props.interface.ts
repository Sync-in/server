import type { Share } from '../../../shares/schemas/share.interface.js'
import type { SpaceRoot } from '../../../spaces/schemas/space-root.interface.js'
import type { Space } from '../../../spaces/schemas/space.interface.js'
import type { SyncPath } from '../../../sync/schemas/sync-path.interface.js'
import type { Owner } from '../../../users/interfaces/owner.interface.js'
import type { File } from '../schemas/file.interface.js'

export interface FileLockProps {
  owner: Owner
  app: string
  info?: string
  isExclusive: boolean
}

export interface FileProps extends Omit<File, 'id' | 'ownerId' | 'spaceId' | 'spaceExternalRootId' | 'shareExternalId' | 'inTrash'> {
  id?: File['id'] | null
  name: string
  path: string
  isDir: boolean
  size: number
  ctime: number
  mtime: number
  mime: string
  inTrash?: boolean
  // used with shares
  origin?: {
    ownerId: number
    ownerLogin: string
    spaceId: File['spaceId']
    spaceAlias: string
    spaceExternalRootId: File['spaceExternalRootId']
    spaceRootExternalPath: string
    shareExternalId: File['shareExternalId']
  }
  // root can be a share or a space root
  // enabled, and description are only used for shares
  root?: Pick<SpaceRoot, 'id' | 'alias' | 'permissions'> &
    Partial<Pick<SpaceRoot, 'name' | 'externalPath'>> &
    Partial<Pick<Share, 'enabled' | 'description'>> & {
      owner: Owner
    }
  lock?: FileLockProps
  // used by the file browser to enrich files
  spaces?: Pick<Space, 'id' | 'alias' | 'name'>[]
  shares?: Pick<Share, 'id' | 'alias' | 'name' | 'type'>[]
  syncs?: (Pick<SyncPath, 'clientId' | 'id'> & { clientName: string })[]
  hasComments?: boolean
  isFavorite?: boolean
}

export interface FilePropsWithPermissions {
  file: FileProps
  permissions: string
  root?: FileRootContext
}

export interface FileRootContext {
  alias: string
  name: string
}
