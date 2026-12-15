import fs from 'node:fs/promises'
import path from 'node:path'
import { existingParentPath, filePathIdentity, isPathInside, isPathIsDir } from '../../core/utils/files.js'
import { FILE_VERSION_MOVE_DIRECTORY, FILE_VERSION_MOVE_NAME } from '../constants/versions.js'
import type {
  FileVersionHistoryIdentity,
  FileVersionLocation,
  FileVersionMove,
  FileVersionMoveEndpoint,
  FileVersionMoveIntent,
  FileVersionTarget
} from '../interfaces/file-version.interface.js'

export function isSameRepository(source: FileVersionTarget, destination: FileVersionTarget): boolean {
  // External aliases share a canonical store. Native active and trash paths share a repository ID.
  if (source.storeRoot !== destination.storeRoot || source.location.type !== destination.location.type) return false
  if (source.location.type === 'external') return true
  return destination.location.type !== 'external' && source.location.id === destination.location.id
}

export async function createMoveIntent(move: FileVersionMove, destination: FileVersionTarget): Promise<FileVersionMoveIntent | undefined> {
  // Replay relies on inode preservation and repository-relative paths.
  const { source, historyIdentity } = move
  if (!isSameRepository(source, destination) || source.sourcePath === destination.sourcePath) return
  const sourceFile = await fileStats(source.sourcePath)
  if ((!sourceFile?.isFile() && !sourceFile?.isDirectory()) || sourceFile.ino === 0n) return
  const destinationParent = await fs.stat(await existingParentPath(destination.sourcePath), { bigint: true })
  if (sourceFile.dev !== destinationParent.dev) return
  const destinationHistory = await reconcileFileStats(destination.historyPath)
  return {
    source: { relativePath: source.location.relativePath, inTrash: source.location.inTrash },
    destination: { relativePath: destination.location.relativePath, inTrash: destination.location.inTrash },
    fileIdentity: { dev: sourceFile.dev.toString(), ino: sourceFile.ino.toString() },
    historyIdentity: { dev: historyIdentity.dev.toString(), ino: historyIdentity.ino.toString() },
    ...(destinationHistory?.isDirectory() &&
      destinationHistory.ino !== 0n && {
        destinationHistoryIdentity: { dev: destinationHistory.dev.toString(), ino: destinationHistory.ino.toString() }
      })
  }
}

export function matchesMoveIdentity(
  stats: FileVersionHistoryIdentity | undefined,
  identity: FileVersionMoveIntent['fileIdentity'] | undefined
): boolean {
  // Compare filesystem identities with the lossless string values stored in JSON.
  return !!stats && !!identity && stats.ino.toString() === identity.ino && stats.dev.toString() === identity.dev
}

export function pathsOverlap(first: string, second: string): boolean {
  const firstIdentity = filePathIdentity(first)
  const secondIdentity = filePathIdentity(second)
  return isPathInside(firstIdentity, secondIdentity, true) || isPathInside(secondIdentity, firstIdentity, true)
}

function isMoveEndpoint(endpoint: FileVersionMoveEndpoint): boolean {
  return (
    !!endpoint &&
    typeof endpoint.relativePath === 'string' &&
    !endpoint.relativePath.includes('\0') &&
    (endpoint.inTrash === undefined || endpoint.inTrash === true) &&
    Object.keys(endpoint).every((key) => key === 'relativePath' || key === 'inTrash')
  )
}

function isMoveIdentity(identity: FileVersionMoveIntent['fileIdentity']): boolean {
  // Node's bigint stats can represent filesystem identities as signed 64-bit values.
  return (
    !!identity &&
    typeof identity.dev === 'string' &&
    /^(0|-?[1-9]\d*)$/.test(identity.dev) &&
    typeof identity.ino === 'string' &&
    /^-?[1-9]\d*$/.test(identity.ino)
  )
}

export async function* readMoveJournal(
  repository: FileVersionTarget,
  resolveTarget: (location: FileVersionLocation) => FileVersionTarget | undefined,
  onInvalid: (error: unknown, journal: string, malformed: boolean) => Promise<void>
) {
  // Read published intents only and resolve both endpoints within the repository being scanned.
  const directory = path.join(repository.storeRoot, FILE_VERSION_MOVE_DIRECTORY)
  if (!(await checkDirectory(repository.storeAnchor, directory))) return
  const entries = await fs.opendir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!entries) return

  for await (const entry of entries) {
    if (!entry.isFile() || !FILE_VERSION_MOVE_NAME.test(entry.name)) continue
    const journal = path.join(directory, entry.name)
    let intent: FileVersionMoveIntent | undefined
    try {
      intent = await readJson<FileVersionMoveIntent>(journal)
    } catch (error) {
      // I/O failures protect orphaned histories until their journal can be read again.
      await onInvalid(error, journal, error instanceof SyntaxError)
      continue
    }
    if (intent === undefined) continue
    if (
      !intent ||
      !isMoveEndpoint(intent.source) ||
      !isMoveEndpoint(intent.destination) ||
      !isMoveIdentity(intent.fileIdentity) ||
      !isMoveIdentity(intent.historyIdentity) ||
      (intent.destinationHistoryIdentity !== undefined && !isMoveIdentity(intent.destinationHistoryIdentity))
    ) {
      await onInvalid(new Error('Invalid version move journal'), journal, true)
      continue
    }
    // Resolve endpoints in the current repository after relocation. Either tree may trigger recovery, so use each endpoint's trash flag.
    const source = resolveTarget({ ...repository.location, relativePath: intent.source.relativePath, inTrash: intent.source.inTrash })
    const destination = resolveTarget({ ...repository.location, relativePath: intent.destination.relativePath, inTrash: intent.destination.inTrash })
    if (!source || !destination || source.sourcePath === destination.sourcePath) {
      await onInvalid(new Error('Invalid version move endpoint'), journal, true)
      continue
    }
    yield { journal, intent, source, destination }
  }
}

export async function checkDirectory(anchor: string, directory: string, create = false): Promise<string | undefined> {
  if (!isPathInside(anchor, directory, true)) throw new Error('Version directory is outside its storage root')
  try {
    if (!(await isPathIsDir(directory))) throw new Error('Version path contains a non-directory entry')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (!create) return
    if (!(await isPathIsDir(anchor))) throw new Error('Version storage root is not a directory', { cause: error })
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  }
  return directory
}

export async function fileStats(filePath: string) {
  // Reads metadata without following the final symlink and treats a missing entry as absent.
  try {
    return await fs.lstat(filePath, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function reconcileFileStats(filePath: string) {
  // A non-directory ancestor also means the historical source path no longer exists.
  try {
    return await fileStats(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return
    throw error
  }
}

export async function readJson<T>(filePath: string): Promise<T | undefined> {
  // Reads JSON metadata from a regular file without following its final symlink.
  try {
    const file = await fs.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      if (!(await file.stat()).isFile()) throw new Error('Version metadata must be a regular file')
      return JSON.parse(await file.readFile('utf8')) as T
    } finally {
      await file.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
