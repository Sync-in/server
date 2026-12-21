import { SpaceEnv } from '../../spaces/models/space-env.model.js'
import type { Share } from '../schemas/share.interface.js'

export interface ShareEnv extends Partial<SpaceEnv> {
  fileId: Share['fileId']
  spaceId: Share['spaceId']
  spaceRootId: Share['spaceRootId']
  inSharesRepository: boolean
}
