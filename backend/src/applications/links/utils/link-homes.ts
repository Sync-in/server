import fs from 'node:fs/promises'
import path from 'node:path'
import { isValidUnsignedBigIntId } from '../../../infrastructure/database/identifiers.js'
import { fileStats, removeFiles } from '../../files/core/utils/files.js'

export async function listLinkHomeIds(linksPath: string): Promise<string[]> {
  if (!(await fileStats(linksPath))?.isDirectory()) return []
  const entries = await fs.readdir(linksPath, { withFileTypes: true })
  return entries.filter((entry) => entry.isDirectory() && isValidUnsignedBigIntId(entry.name)).map(({ name }) => name)
}

export async function removeOrphanLinkHome(linksPath: string, userId: string): Promise<void> {
  const homePath = path.join(linksPath, userId)
  // Recheck both directories after the database read without following symlinks.
  if (!(await fileStats(linksPath))?.isDirectory() || !(await fileStats(homePath))?.isDirectory()) return
  await removeFiles(homePath)
}
