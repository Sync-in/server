import { expiredRevisionIds, mayExpireRevisions } from './versions-retention.js'

describe(mayExpireRevisions.name, () => {
  it('only skips pruning when the IDs rule out all retention limits', () => {
    const now = Date.parse('2026-12-09T12:05:00Z')
    const revisionIds = ['20261209T120500000Z', '20261209T120459999Z', '20261209T120000000Z'].map(
      (timestamp) => `${timestamp}-00000000-0000-4000-8000-000000000000`
    )
    const auto = { mode: 'auto', maxVersionsPerFile: 0, maxVersionAgeDays: 0 } as const
    const limits = { ...auto, mode: 'limits' } as const

    expect(mayExpireRevisions(revisionIds.slice(0, 2), auto, now)).toBe(false)
    expect(mayExpireRevisions(revisionIds, auto, now)).toBe(true)
    expect(mayExpireRevisions(revisionIds, limits, now)).toBe(false)
    expect(mayExpireRevisions(revisionIds, { ...limits, maxVersionsPerFile: 2 }, now)).toBe(true)
    expect(mayExpireRevisions(revisionIds, { ...limits, maxVersionAgeDays: 1 }, now + 24 * 60 * 60_000)).toBe(true)
    expect(mayExpireRevisions([revisionIds[0], 'invalid'], auto, now)).toBe(true)
  })
})

describe(expiredRevisionIds.name, () => {
  const now = Date.parse('2026-12-09T12:05:00Z')

  it('keeps the newest revision of each UTC slot at the four age levels', () => {
    const dates = [
      '2026-12-09T12:05:00Z',
      '2026-12-09T12:04:00Z',
      '2026-12-09T12:00:00Z',
      '2026-12-09T10:59:00Z',
      '2026-12-09T10:31:00Z',
      '2026-12-08T22:00:00Z',
      '2026-12-06T22:00:00Z',
      '2026-12-06T08:00:00Z',
      '2026-11-08T21:00:00Z',
      '2026-11-02T18:00:00Z',
      '2026-11-01T20:00:00Z'
    ]
    const revisions = dates.map((capturedAt) => ({ revisionId: capturedAt, capturedAt }))

    expect(expiredRevisionIds(revisions, { mode: 'auto', maxVersionsPerFile: 0, maxVersionAgeDays: 0 }, now)).toEqual([
      dates[2],
      dates[4],
      dates[7],
      dates[9]
    ])
  })

  it('applies the count cap after selecting the representatives of the time slots', () => {
    const dates = ['2026-12-09T12:04:00Z', '2026-12-09T12:00:00Z', '2026-12-07T08:00:00Z', '2026-12-06T08:00:00Z']
    const revisions = dates.map((capturedAt) => ({ revisionId: capturedAt, capturedAt }))

    expect(expiredRevisionIds(revisions, { mode: 'auto', maxVersionsPerFile: 2, maxVersionAgeDays: 0 }, now)).toEqual([dates[1], dates[3]])
    expect(expiredRevisionIds(revisions, { mode: 'limits', maxVersionsPerFile: 2, maxVersionAgeDays: 0 }, now)).toEqual(dates.slice(2))
  })

  it('protects the latest valid revision when the entire history is older than the limit', () => {
    const dates = ['2026-11-20T08:00:00Z', '2026-11-19T08:00:00Z']
    const revisions = dates.map((capturedAt) => ({ revisionId: capturedAt, capturedAt }))

    expect(expiredRevisionIds(revisions, { mode: 'limits', maxVersionsPerFile: 0, maxVersionAgeDays: 7 }, now)).toEqual(dates.slice(1))
    expect(expiredRevisionIds(revisions, { mode: 'limits', maxVersionsPerFile: 0, maxVersionAgeDays: 0 }, now)).toEqual([])
  })

  it('excludes named revisions from retention without protecting an extra unnamed revision', () => {
    const revisions = [
      { revisionId: 'named', capturedAt: '2026-11-20T08:03:00Z', name: 'Approved' },
      { revisionId: 'unnamed', capturedAt: '2026-11-20T08:00:00Z' },
      { revisionId: 'older', capturedAt: '2026-11-19T08:00:00Z' }
    ]

    expect(expiredRevisionIds(revisions, { mode: 'auto', maxVersionsPerFile: 1, maxVersionAgeDays: 0 }, now)).toEqual(['older'])
    expect(expiredRevisionIds(revisions, { mode: 'auto', maxVersionsPerFile: 1, maxVersionAgeDays: 7 }, now)).toEqual(['unnamed', 'older'])
  })
})
