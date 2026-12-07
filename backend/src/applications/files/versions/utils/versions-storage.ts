import fs from 'node:fs/promises'
import path from 'node:path'
import { existingParentPath, filePathIdentity, isPathInside, isPathIsDir } from '../../core/utils/files.js'
import { FILE_VERSION_MOVE_DIRECTORY, FILE_VERSION_MOVE_NAME } from '../constants/versions.js'
import type {
  FileVersionHistoryIdentity,
  FileVersionLocation,
  FileVersionMove,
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
  // Replay relies on inode preservation, so journal only moves within the same volume.
  const { source, historyIdentity } = move
  if (source.sourcePath === destination.sourcePath) return
  const sourceFile = await fileStats(source.sourcePath)
  if ((!sourceFile?.isFile() && !sourceFile?.isDirectory()) || sourceFile.ino === 0n) return
  const destinationParent = await fs.stat(await existingParentPath(destination.sourcePath), { bigint: true })
  if (sourceFile.dev !== destinationParent.dev) return
  const destinationHistory = await reconcileFileStats(destination.historyPath)
  return {
    source: source.location,
    destination: destination.location,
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

function resolveJournalTarget(
  repository: FileVersionTarget,
  location: FileVersionLocation,
  resolveTarget: (location: FileVersionLocation) => FileVersionTarget | undefined
): FileVersionTarget | undefined {
  // A native repository and its journals move together when its alias or login changes.
  if (location && location.type !== 'external' && location.type === repository.location.type && location.id === repository.location.id) {
    return resolveTarget({ ...repository.location, relativePath: location.relativePath, inTrash: location.inTrash })
  }
  return resolveTarget(location)
}

export async function* readMoveJournal(
  repository: FileVersionTarget,
  resolveTarget: (location: FileVersionLocation) => FileVersionTarget | undefined,
  onInvalid: (error: unknown, journal: string) => void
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
    try {
      const intent = await readJson<FileVersionMoveIntent>(journal)
      if (intent === undefined) continue
      const source = intent && resolveJournalTarget(repository, intent.source, resolveTarget)
      const destination = intent && resolveJournalTarget(repository, intent.destination, resolveTarget)
      if (
        !source ||
        !destination ||
        source.storeRoot !== repository.storeRoot ||
        !isSameRepository(source, destination) ||
        typeof intent.fileIdentity?.dev !== 'string' ||
        typeof intent.fileIdentity?.ino !== 'string' ||
        typeof intent.historyIdentity?.dev !== 'string' ||
        typeof intent.historyIdentity?.ino !== 'string'
      ) {
        throw new Error(`Invalid version move journal: ${journal}`)
      }
      yield { journal, intent, source, destination }
    } catch (error) {
      // An unreadable intent cannot identify its branch. Keep orphans, but continue other maintenance.
      onInvalid(error, journal)
    }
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
