import type { FILE_REPOSITORY } from '../constants/operations.js'

export type FileRepositoryIdentity =
  { type: FILE_REPOSITORY.USER; id: string } | { type: FILE_REPOSITORY.SPACE; id: string } | { type: FILE_REPOSITORY.SHARE; id: string }
