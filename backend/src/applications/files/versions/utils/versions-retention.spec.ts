import { expiredRevisionIds } from './versions-retention.js'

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
})
