import { HttpStatus } from '@nestjs/common'
import fs from 'fs/promises'
import path from 'node:path'
import { toErrorMessage } from '../../../common/errors.js'
import { FileDBProps } from '../../files/core/interfaces/file-db-props.interface.js'
import { FileProps } from '../../files/core/interfaces/file-props.interface.js'
import { FileError } from '../../files/core/models/file-error.js'
import { TEMPORARY_PATH } from '../../files/core/constants/files.js'
import { isInternalStorageEntry, isInternalStoragePath, isInternalTemporaryEntry, isPathInside } from '../../files/core/utils/files.js'
import { UserModel } from '../../users/models/user.model.js'
import type { TrashTarget, TrashTargetResolution } from '../interfaces/space-trash.interface.js'
import { SpaceEnv } from '../models/space-env.model.js'
import { SpaceModel } from '../models/space.model.js'

export async function IsRealPathIsDirAndExists(rPath: string) {
  try {
    const stats = await fs.stat(rPath)
    if (!stats.isDirectory()) {
      throw new FileError(HttpStatus.BAD_REQUEST, 'Location is not a directory')
    }
  } catch (e) {
    if (e instanceof FileError) {
      throw new FileError(e.httpCode, e.message)
    }
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FileError(HttpStatus.NOT_FOUND, 'Location not found')
    }
    throw new FileError(HttpStatus.BAD_REQUEST, toErrorMessage(e))
  }
}

export function isNativeSpaceFilesRoot(space: SpaceEnv, directory: string): boolean {
  // Only the native files root shares its top-level names with declared roots.
  return space.inFilesRepository && !space.inPersonalSpace && directory === SpaceModel.getFilesPath(space.alias)
}

export function realPathFromSpace(user: UserModel, space: SpaceEnv, withBasePath: true): string[]
export function realPathFromSpace(user: UserModel, space: SpaceEnv, withBasePath?: false): string
export function realPathFromSpace(user: UserModel, space: SpaceEnv, withBasePath: boolean = false): string | string[] {
  let bPath: string
  let fPath: string[]
  if (space.inPersonalSpace) {
    // personal user space (ignore root alias)
    bPath = UserModel.getRepositoryPath(user.login, space.inTrashRepository)
    fPath = space.paths
  } else if (space.root?.externalPath) {
    // external path from space or share
    bPath = space.root.externalPath
    if (space.inSharesRepository && space.root.file?.path) {
      // child share with an external path and file.id
      fPath = [...space.root.file.path.split('/'), ...space.paths]
    } else {
      fPath = space.paths
    }
  } else if (space.root?.file?.path && space.root.owner?.login) {
    // space root linked to a file in a personal space
    bPath = path.join(UserModel.getRepositoryPath(space.root.owner.login, space.root.file.inTrash), space.root.file.path)
    fPath = space.paths
  } else if (space.root?.file?.space?.id) {
    // share case
    if (space.root.file.root?.id) {
      // share linked to a file in a root space with an external path or directly to the root space
      bPath = path.join(space.root.file.root.externalPath, space.root.file.path || '')
    } else {
      // share linked to a file in a space
      bPath = path.join(SpaceModel.getRepositoryPath(space.root.file.space.alias, space.root.file.inTrash), space.root.file.path || '')
    }
    fPath = space.paths
  } else if (space.alias && space.root) {
    // space files (no root)
    bPath = SpaceModel.getRepositoryPath(space.alias, space.inTrashRepository)
    fPath = [space.root.alias, ...space.paths]
  } else {
    throw new FileError(HttpStatus.NOT_FOUND, 'Space root not found')
  }
  const rPath = path.resolve(bPath, ...fPath)
  if (!isPathInside(bPath, rPath, true)) {
    throw new FileError(HttpStatus.FORBIDDEN, 'Location is not allowed')
  }
  const externalBasePathContainsInternalEntry =
    Boolean(space.root?.externalPath || space.root?.file?.root?.id) && path.resolve(bPath).split(path.sep).some(isInternalStorageEntry)
  const rootFilePathContainsInternalEntry = space.root?.file?.path?.split(/[/\\]/).some(isInternalStorageEntry)
  if (externalBasePathContainsInternalEntry || rootFilePathContainsInternalEntry || isInternalStoragePath(bPath, rPath)) {
    throw new FileError(HttpStatus.FORBIDDEN, 'Internal temporary locations are not accessible')
  }
  return withBasePath ? [bPath, rPath] : rPath
}

export function effectiveRootPathFromSpace(space: SpaceEnv): string {
  if (space.inSharesRepository && space.root?.externalPath && space.root.file?.path) {
    // External child shares use the parent's storage base but grant access only to the shared entry.
    return path.resolve(space.realBasePath, ...space.root.file.path.split('/'))
  }
  return space.realBasePath
}

export function trashTargetFromSpace(user: UserModel, space: SpaceEnv): TrashTargetResolution | null {
  const baseDbScope: Omit<FileDBProps, 'path'> = {
    ownerId: null,
    spaceId: null,
    spaceExternalRootId: null,
    shareExternalId: null,
    inTrash: true
  }
  const userTarget = (ownerId: string, login: string, temporaryRoot = UserModel.getTmpPath(login)): TrashTarget => ({
    dbScope: { ...baseDbScope, ownerId },
    mode: 'trash',
    path: UserModel.getTrashPath(login),
    temporaryRoot
  })
  const spaceTarget = (spaceId: string, alias: string): TrashTarget => ({
    dbScope: { ...baseDbScope, spaceId },
    mode: 'trash',
    path: SpaceModel.getTrashPath(alias),
    temporaryRoot: SpaceModel.getTmpPath(alias)
  })

  if (space.inPersonalSpace) {
    // personal user space
    return userTarget(user.id, user.login, user.tmpPath)
  } else if (space.root?.externalPath) {
    // external path from space or share
    // space case: use the space trash
    if (space.root.file?.space?.alias) {
      return spaceTarget(space.root.file.space.id, space.root.file.space.alias)
    } else if (space.inFilesRepository) {
      return spaceTarget(space.id, space.alias)
    }
    // external shares have no managed owner and are deleted permanently
    if (space.inSharesRepository) {
      return { mode: 'permanent', reason: 'external-share' }
    }
    return null
  } else if (space.root?.file?.path && space.root.owner?.login) {
    // space root is linked to a file in a personal space
    return userTarget(space.root.owner.id, space.root.owner.login)
  } else if (space.root?.file?.space?.id) {
    // share linked to a space (with an external path or not)
    return spaceTarget(space.root.file.space.id, space.root.file.space.alias)
  } else if (space.alias) {
    // space files (no root)
    return spaceTarget(space.id, space.alias)
  }
  return null
}

export function trashRelativePathFromSpace(space: SpaceEnv): string {
  if (space.inFilesRepository && space.root?.externalPath) {
    return path.join(space.root.alias, space.dbFile.path)
  }
  return space.dbFile.path
}

export function temporaryRootFromStorage(storageRoot: string): string {
  const rootPath = path.resolve(storageRoot)
  const temporaryRoot = path.resolve(rootPath, TEMPORARY_PATH.STORAGE)
  if (!isPathInside(rootPath, temporaryRoot)) {
    throw new FileError(HttpStatus.FORBIDDEN, 'Temporary location is not allowed')
  }
  return temporaryRoot
}

async function assertExternalTemporaryRoot(storageRoot: string, temporaryRoot: string): Promise<void> {
  const stats = await fs.lstat(temporaryRoot)
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new FileError(HttpStatus.CONFLICT, 'External temporary location must be a regular directory')
  }

  const [resolvedStorageRoot, resolvedTemporaryRoot] = await Promise.all([fs.realpath(storageRoot), fs.realpath(temporaryRoot)])
  if (resolvedTemporaryRoot !== path.resolve(resolvedStorageRoot, TEMPORARY_PATH.STORAGE)) {
    throw new FileError(HttpStatus.FORBIDDEN, 'External temporary location is not allowed')
  }
}

export async function ensureTemporaryRootFromStorage(storageRoot: string): Promise<string> {
  const temporaryRoot = temporaryRootFromStorage(storageRoot)
  await fs.mkdir(temporaryRoot, { recursive: true })
  await assertExternalTemporaryRoot(storageRoot, temporaryRoot)
  return temporaryRoot
}

export async function existingTemporaryRootFromStorage(storageRoot: string): Promise<string | undefined> {
  const temporaryRoot = temporaryRootFromStorage(storageRoot)
  try {
    await assertExternalTemporaryRoot(storageRoot, temporaryRoot)
    return temporaryRoot
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export function temporaryRootFromSpace(user: UserModel, space: SpaceEnv): string {
  // Resolve a temporary directory on the same storage as the target. Entry names isolate the actor in shared roots.
  if (space.inPersonalSpace) {
    return user.tmpPath
  }
  if (space.root?.externalPath) {
    return temporaryRootFromStorage(space.root.externalPath)
  }
  if (space.root?.file?.path && space.root.owner?.login) {
    return UserModel.getTmpPath(space.root.owner.login)
  }
  if (space.root?.file?.space?.id) {
    if (space.root.file.root?.id) {
      return temporaryRootFromStorage(space.root.file.root.externalPath)
    }
    return SpaceModel.getTmpPath(space.root.file.space.alias)
  }
  if (space.alias) {
    return SpaceModel.getTmpPath(space.alias)
  }
  throw new FileError(HttpStatus.NOT_FOUND, 'Space root not found')
}

export async function ensureTemporaryRootFromSpace(user: UserModel, space: SpaceEnv): Promise<string> {
  const temporaryRoot = temporaryRootFromSpace(user, space)
  if (!isInternalTemporaryEntry(path.basename(temporaryRoot))) return temporaryRoot
  return ensureTemporaryRootFromStorage(path.dirname(temporaryRoot))
}

export async function existingTemporaryRootFromSpace(user: UserModel, space: SpaceEnv): Promise<string> {
  const temporaryRoot = temporaryRootFromSpace(user, space)
  if (!isInternalTemporaryEntry(path.basename(temporaryRoot))) return temporaryRoot
  return (await existingTemporaryRootFromStorage(path.dirname(temporaryRoot))) ?? temporaryRoot
}

export function realPathFromRootFile(f: FileProps): string | undefined {
  // get realpath
  const root = f.root
  if (!root) return undefined

  if (f.origin) {
    // share case (the order of the tests is important)
    if (f.origin.ownerLogin) {
      return path.join(UserModel.getRepositoryPath(f.origin.ownerLogin, f.inTrash), f.path)
    } else if (root.externalPath) {
      // in case of share child from a share with external path, child share should have an external path and a fileId (file path)
      return path.join(root.externalPath, f.path || '')
    } else if (f.origin.spaceRootExternalPath) {
      return path.join(f.origin.spaceRootExternalPath, f.path)
    } else if (f.origin.spaceAlias) {
      return path.join(SpaceModel.getRepositoryPath(f.origin.spaceAlias, f.inTrash), f.path)
    }
  } else {
    // space case
    if (root.owner.login) {
      return path.join(UserModel.getRepositoryPath(root.owner.login, f.inTrash), f.path)
    } else if (root.externalPath) {
      return root.externalPath
    }
  }
  return undefined
}

export function dbFileFromSpace(userId: string, space: SpaceEnv): FileDBProps {
  const dbFile = { inTrash: space.inTrashRepository } as FileDBProps
  if (space.inPersonalSpace) {
    // personal user space (ignore root alias)
    dbFile.ownerId = userId
    dbFile.path = path.join(...space.paths)
  } else if (space.root?.externalPath) {
    // external path from space or share
    dbFile.spaceId = space.inSharesRepository ? null : space.id
    dbFile.spaceExternalRootId = space.getSpaceRootId()
    if (space.inSharesRepository) {
      // in this case space.id is the share.id
      // if the `externalParentShareId` property is defined, the external child share must use its highest parent share id
      dbFile.shareExternalId = space.root.externalParentShareId ? space.root.externalParentShareId : space.id
    } else {
      dbFile.shareExternalId = null
    }
    if (space.inSharesRepository && space.root.file?.path) {
      // child share with an external path and file.id
      dbFile.path = path.join(space.root.file.path, ...space.paths)
    } else {
      dbFile.path = path.join(...space.paths)
    }
  } else if (space.root?.file?.path && space.root.owner?.login) {
    // space root linked to a file in a personal space
    dbFile.ownerId = space.root.owner.id
    dbFile.inTrash = space.root.file.inTrash
    dbFile.path = path.join(space.root.file.path, ...space.paths)
  } else if (space.root?.file?.space?.id) {
    // share linked to a file in a space file or an external space root
    dbFile.spaceId = space.root.file.space.id
    dbFile.spaceExternalRootId = space.root.file.root?.id || null
    dbFile.shareExternalId = null
    if (space.root.file.id) {
      dbFile.inTrash = space.root.file.inTrash
    }
    dbFile.path = path.join(space.root.file.path || '', ...space.paths)
  } else if (space.id && space.root) {
    // space files (no root)
    dbFile.spaceId = space.id
    dbFile.spaceExternalRootId = null
    dbFile.path = path.join(space.root.alias, ...space.paths)
  } else {
    throw new FileError(HttpStatus.NOT_FOUND, 'Space root not found')
  }
  return dbFile
}
