import { createOrUpdateCommentSchema, deleteCommentSchema, updateCommentSchema } from './comment.dto.js'

describe('comment schemas', () => {
  it('accepts a large temporary inode for the first comment', () => {
    expect(createOrUpdateCommentSchema.parse({ fileId: '-18014398509481985', content: 'Comment' })).toEqual({
      fileId: '-18014398509481985',
      content: 'Comment'
    })
  })

  it('preserves large SQL file and comment identifiers for updates and deletions', () => {
    const fileId = '9007199254740993'
    const commentId = '18446744073709551615'

    expect(updateCommentSchema.parse({ fileId, content: 'Updated', commentId })).toEqual({ fileId, content: 'Updated', commentId })
    expect(deleteCommentSchema.parse({ fileId, commentId })).toEqual({ fileId, commentId })
  })

  it.each(['0', '1.5', '-1.5', 'NaN', 'Infinity', 42])('rejects an invalid file reference %s', (fileId) => {
    expect(createOrUpdateCommentSchema.safeParse({ fileId, content: 'Comment' }).success).toBe(false)
    expect(deleteCommentSchema.safeParse({ fileId, commentId: '42' }).success).toBe(false)
  })

  it('rejects a temporary inode for updates and deletions', () => {
    expect(updateCommentSchema.safeParse({ fileId: '-42', content: 'Updated', commentId: '42' }).success).toBe(false)
    expect(deleteCommentSchema.safeParse({ fileId: '-42', commentId: '42' }).success).toBe(false)
  })

  it.each([42, '0', '-42', '042', '1.5', '18446744073709551616'])('rejects an invalid comment identifier %s', (commentId) => {
    expect(updateCommentSchema.safeParse({ fileId: '42', content: 'Updated', commentId }).success).toBe(false)
    expect(deleteCommentSchema.safeParse({ fileId: '42', commentId }).success).toBe(false)
  })
})
