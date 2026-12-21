import { spaceRootFileSchema, spaceRootSchema } from './space-roots.dto.js'

describe('spaceRootSchema', () => {
  const root = { id: '', alias: 'docs', name: 'Docs', permissions: '' }

  it.each(['../../foo/bar', 'files/personal/../../../foo/bar'])('normalizes the path %s', (path) => {
    expect(spaceRootFileSchema.parse({ id: '-1', path })).toEqual({ id: '-1', path: 'foo/bar' })
  })

  it.each(['-9007199254740993', '9007199254740993'])('accepts the decimal file id %s without a safe-integer limit', (id) => {
    expect(spaceRootFileSchema.parse({ id, path: 'folder' })).toEqual({ id, path: 'folder' })
  })

  it('accepts a large negative inode as a file reference for a new root', () => {
    const input = {
      ...root,
      id: '-1',
      file: { id: '-9007199254740993', path: 'files/personal/folder//file.txt' }
    }

    expect(spaceRootSchema.parse(input)).toMatchObject({
      id: '-1',
      file: { id: '-9007199254740993', path: 'folder/file.txt' }
    })
  })

  it('accepts persisted root and file ids beyond the safe integer limit', () => {
    const input = { ...root, id: '18446744073709551615', owner: { id: '13', login: 'owner' }, file: { id: '9007199254740993', path: 'folder' } }

    expect(spaceRootSchema.parse(input)).toEqual(input)
  })

  it.each([1, 0, '1.5', '18446744073709551616'])('rejects an invalid file reference %s when file validation applies', (id) => {
    const result = spaceRootSchema.safeParse({ ...root, file: { id, path: 'folder' } })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: ['file', 'id'] })]))
    }
  })

  it.each([1, 0, '0', '01', '-0', '1.5', '18446744073709551616'])('rejects invalid root id %s', (id) => {
    expect(spaceRootSchema.safeParse({ ...root, id }).success).toBe(false)
  })

  it('still rejects a fractional owner id', () => {
    expect(spaceRootSchema.safeParse({ ...root, owner: { id: '1.5', login: 'owner' } }).success).toBe(false)
  })

  it.each([undefined, null, { id: null, path: null }])('preserves conditional validation for hidden files', (file) => {
    expect(spaceRootSchema.safeParse({ ...root, owner: null, file }).success).toBe(true)
  })

  it('preserves skipped file validation for external roots', () => {
    expect(spaceRootSchema.safeParse({ ...root, externalPath: '/external', file: { id: '9007199254740993', path: null } }).success).toBe(true)
  })
})
