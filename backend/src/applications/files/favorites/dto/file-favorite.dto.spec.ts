import { deleteFileFavoriteSchema, fileFavoriteSchema } from './file-favorite.dto.js'

describe('file favorite schemas', () => {
  it('accepts a large temporary inode when adding a favorite', () => {
    expect(fileFavoriteSchema.parse({ fileId: '-18014398509481985' })).toEqual({ fileId: '-18014398509481985' })
  })

  it.each(['0', '-0', '01', '-1.5', '18446744073709551616', 42])('rejects an invalid file reference: %s', (fileId) => {
    expect(fileFavoriteSchema.safeParse({ fileId }).success).toBe(false)
  })

  it.each(['1', '9007199254740993', '18446744073709551615'])('accepts the positive SQL identifier %s for favorite deletion', (fileId) => {
    expect(deleteFileFavoriteSchema.parse({ fileId })).toEqual({ fileId })
  })

  it.each(['0', '-18014398509481985', '1.5', 'NaN', 'Infinity', 42])('rejects an invalid identifier %s for favorite deletion', (fileId) => {
    expect(deleteFileFavoriteSchema.safeParse({ fileId }).success).toBe(false)
  })
})
