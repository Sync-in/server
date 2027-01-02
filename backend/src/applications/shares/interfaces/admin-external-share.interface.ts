import type { Share } from '../schemas/share.interface.js'
import type { ShareFile } from './share-file.interface.js'

export interface AdminExternalShare extends Pick<
  Share,
  'id' | 'alias' | 'name' | 'description' | 'enabled' | 'createdAt' | 'modifiedAt' | 'storageUsage' | 'storageQuota'
> {
  externalPath: string
  counts: ShareFile['counts']
}
