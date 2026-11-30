import { createReadStream } from 'node:fs'
import { codecStream, extract, type ReadEntry } from 'tar'
import { toErrorMessage } from '../../../../common/errors.js'
import type { FileTaskExtractionEntry } from '../../tasks/interfaces/file-task.interface.js'
import { TAR_MAX_DECOMPRESSION_RATIO } from '../constants/compress.js'
import { storageQuotaExceededError } from './errors.js'
import { createProgressTransform, createSizeLimiter } from './files.js'

export function checkTarEntry(entry: Pick<ReadEntry, 'type' | 'path'>): void {
  if (entry.type === 'Link') {
    throw new Error(`Tar entry "${entry.path}" is a hard link`)
  }
  if (entry.type === 'SymbolicLink') {
    // TAR links are rejected instead of being restored into user storage.
    throw new Error(`Tar entry "${entry.path}" is a symbolic link`)
  }
}

export function isTarDirectory(type: ReadEntry['type']): boolean {
  return type === 'Directory' || type === 'GNUDumpDir'
}

export async function extractTar(
  filePath: string,
  outputDir: string,
  maxExtractedSize?: number,
  signal?: AbortSignal,
  onEntry?: (entry: FileTaskExtractionEntry) => void
): Promise<void> {
  signal?.throwIfAborted()
  let validationError: Error | undefined
  const checkExtractedSize = maxExtractedSize === undefined ? undefined : createSizeLimiter(maxExtractedSize, storageQuotaExceededError)
  const srcStream = createReadStream(filePath)

  const abortExtraction = (error: Error): never => {
    // Stop the archive input immediately when an entry is rejected.
    validationError = error
    srcStream.destroy(error)
    throw error
  }

  const onAbort = () => srcStream.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Cancelled'))
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await extract({
      cwd: outputDir,
      file: filePath,
      input: srcStream,
      maxDecompressionRatio: TAR_MAX_DECOMPRESSION_RATIO,
      preserveOwner: false,
      preservePaths: false,
      strict: true,
      transform: onEntry
        ? (entry) => {
            let extractedEntrySize = 0
            return codecStream(
              createProgressTransform((bytes) => {
                extractedEntrySize += bytes
                onEntry({ path: entry.path, isDirectory: false, size: extractedEntrySize })
              })
            )
          }
        : undefined,
      filter: (_path, entry) => {
        if (validationError) return false
        try {
          // node-tar invokes the filter before writing an entry, so metadata can enforce the known quota.
          checkExtractedSize?.(entry.size)
          checkTarEntry(entry)
          onEntry?.({ path: entry.path, isDirectory: isTarDirectory(entry.type), size: 0 })
          return true
        } catch (e) {
          return abortExtraction(e instanceof Error ? e : new Error(toErrorMessage(e)))
        }
      }
    })
    signal?.throwIfAborted()
  } catch (e) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Cancelled')
    throw validationError || e
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}
