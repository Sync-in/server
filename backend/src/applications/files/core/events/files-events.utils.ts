import { isValidUnsignedBigIntId } from '../../../../infrastructure/database/identifiers.js'
import { FILE_REPOSITORY } from '../constants/operations.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import type { FileRepositoryIdentity } from '../interfaces/file-repository.interface.js'

export function SpaceToFileRepository(userId: string, space: SpaceEnv): FileRepositoryIdentity | null {
  if (space.inPersonalSpace) {
    // Personal user space
    return { id: userId, type: FILE_REPOSITORY.USER }
  } else if (space.root?.externalPath) {
    // External paths used as shares or as space roots share the same quota as their origin
    if (space.inSharesRepository) {
      return { id: space.root?.externalParentShareId || space.id, type: FILE_REPOSITORY.SHARE }
    }
    return { id: space.id, type: FILE_REPOSITORY.SPACE }
  } else if (space.root?.file?.path && space.root.owner?.login) {
    // Space root is linked to a user file
    return { id: space.root.owner.id, type: FILE_REPOSITORY.USER }
  } else if (space.root?.file?.space?.id) {
    return { id: space.root.file.space.id, type: FILE_REPOSITORY.SPACE }
  } else if (space.id) {
    return { id: space.id, type: FILE_REPOSITORY.SPACE }
  } else {
    return null
  }
}

export function parseFileRepositoryKey(key: string): FileRepositoryIdentity | null {
  const [type, idPart] = key.split('-').slice(-2)
  const isRepository = type === FILE_REPOSITORY.USER || type === FILE_REPOSITORY.SPACE || type === FILE_REPOSITORY.SHARE
  return isRepository && isValidUnsignedBigIntId(idPart) ? { type, id: idPart } : null
}
