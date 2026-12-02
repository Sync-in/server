import type { z } from 'zod'
import type { FilesVersionsConfigSchema } from '../files-versions.config.js'
import type { FileVersionRevision } from '../interfaces/file-version.interface.js'

const FIVE_MINUTES_MS = 5 * 60_000
const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
const WEEK_MS = 7 * DAY_MS

export function expiredRevisionIds(
  revisions: Pick<FileVersionRevision, 'revisionId' | 'capturedAt'>[],
  { mode, maxVersionsPerFile, maxVersionAgeDays }: z.output<typeof FilesVersionsConfigSchema>['retention'],
  now: number
): string[] {
  // The input contains valid revisions ordered newest first, so the first is always kept.
  const cutoff = maxVersionAgeDays ? now - maxVersionAgeDays * DAY_MS : -Infinity
  const expired: string[] = []
  let retained = 0
  let retainedSlot: string | undefined
  for (const { revisionId, capturedAt } of revisions) {
    const timestamp = Date.parse(capturedAt)
    const slot = mode === 'auto' ? retentionSlot(timestamp, now) : undefined
    const exceedsLimit = maxVersionsPerFile > 0 && retained >= maxVersionsPerFile
    if (retained > 0 && (timestamp < cutoff || exceedsLimit || (slot !== undefined && slot === retainedSlot))) {
      expired.push(revisionId)
      continue
    }
    retained++
    retainedSlot = slot
  }
  return expired
}

function retentionSlot(capturedAt: number, now: number): string {
  // Fixed UTC slot boundaries keep the selection stable between passes. Weeks start on Monday.
  const age = now - capturedAt
  if (age < HOUR_MS) return `5m:${Math.floor(capturedAt / FIVE_MINUTES_MS)}`
  if (age < DAY_MS) return `h:${Math.floor(capturedAt / HOUR_MS)}`
  if (age < 30 * DAY_MS) return `d:${Math.floor(capturedAt / DAY_MS)}`
  return `w:${Math.floor((capturedAt + 3 * DAY_MS) / WEEK_MS)}`
}
