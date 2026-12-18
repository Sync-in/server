import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import type { Owner } from '../../../users/interfaces/owner.interface.js'
import type { UserModel } from '../../../users/models/user.model.js'
import type { FileDBProps } from '../../core/interfaces/file-db-props.interface.js'

export type FileVersionLocation = { relativePath: string; inTrash?: true } & (
  { type: 'user'; id: string; login: string } | { type: 'space'; id: string; alias: string } | { type: 'external'; externalPath: string }
)

export interface FileVersionTarget {
  location: FileVersionLocation
  sourcePath: string
  storeAnchor: string
  storeRoot: string
  historyPath: string
  quotaEventKey?: string
}

export interface FileVersionContentFingerprint {
  size: number
  mtime: string
}

export interface FileVersionFingerprint extends FileVersionContentFingerprint {
  dev: string
  ino: string
}

export interface FileVersionNode {
  formatVersion: 1
  lineageId: string
  fingerprint: FileVersionContentFingerprint
  writtenAt: string | null
  author: Pick<Owner, 'fullName' | 'email' | 'login'> | null
}

export interface FileVersionRevision extends FileVersionNode {
  revisionId: string
  capturedAt: string
  name?: string
}

export type FileVersionIncomingFile = { path: string } | { size: number }

export interface FileVersionPublishedRevision {
  directory: string
  revision: FileVersionRevision
  firstUnattributed: boolean
}

export interface FileVersionWrite {
  target: FileVersionTarget
  previous: FileVersionFingerprint | undefined
  staged: FileVersionFingerprint | undefined
  publishedRevision?: FileVersionPublishedRevision
}

export interface FileVersionMutationTarget {
  path: string
  scope: SpaceEnv | FileDBProps
}

export type FileVersionDetachTarget = { user: UserModel; space: SpaceEnv } | { dbFile: FileDBProps; realPath: string }

export interface FileVersionCreationOptions {
  destinationPath?: string
  signal?: AbortSignal
}

export interface FileVersionHistoryIdentity {
  dev: bigint
  ino: bigint
}

export interface FileVersionDetachGuard {
  identity: FileVersionHistoryIdentity
  sourceMustBe?: 'absent' | 'not-file'
  protectPendingMoves?: boolean
}

export interface FileVersionMove {
  source: FileVersionTarget
  historyIdentity: FileVersionHistoryIdentity
  repositoryTransfer?: {
    originalHistoryPath: string
    sourceFile: FileVersionFingerprint
    copiedFile?: FileVersionFingerprint
    destinationHistoryIdentity?: FileVersionHistoryIdentity
  }
}

export type FileVersionMoveEndpoint = Pick<FileVersionLocation, 'relativePath' | 'inTrash'>

export interface FileVersionMoveIntent {
  source: FileVersionMoveEndpoint
  destination: FileVersionMoveEndpoint
  fileIdentity: Pick<FileVersionFingerprint, 'dev' | 'ino'>
  historyIdentity: Pick<FileVersionFingerprint, 'dev' | 'ino'>
  destinationHistoryIdentity?: Pick<FileVersionFingerprint, 'dev' | 'ino'>
}

export interface FileVersionMoveJournal {
  path: string
  intent: FileVersionMoveIntent
  source: FileVersionTarget
  destination: FileVersionTarget
}

export interface FileVersionMarker {
  version: string
  target: FileVersionLocation
}

export interface FileVersionPruneResult {
  removed: boolean
  needsRetry: boolean
}
