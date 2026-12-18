import { MEMBER_TYPE } from '../../users/constants/member.js'
import { createOrUpdateSpaceSchema } from './create-or-update-space.dto.js'

describe('createOrUpdateSpaceSchema', () => {
  const manager = { id: '1', type: MEMBER_TYPE.USER }
  const largeInteger = 2 ** 53

  it.each([
    { id: '', name: 'space', managers: [manager] },
    { name: 'space', managers: [manager], members: null, links: null }
  ])('normalizes missing or null member collections', (input) => {
    expect(createOrUpdateSpaceSchema.parse(input)).toEqual(expect.objectContaining({ members: [], links: [], storageQuota: null }))
  })

  it('normalizes a null alias to an empty string', () => {
    expect(createOrUpdateSpaceSchema.parse({ name: 'space', alias: null, managers: [manager] }).alias).toBe('')
  })

  it('normalizes a zero storage quota to null', () => {
    expect(createOrUpdateSpaceSchema.parse({ name: 'space', storageQuota: 0, managers: [manager] }).storageQuota).toBeNull()
  })

  it('rejects a negative storage quota', () => {
    expect(createOrUpdateSpaceSchema.safeParse({ name: 'space', storageQuota: -1, managers: [manager] }).success).toBe(false)
  })

  it('accepts large space, member and link ids and storage quotas', () => {
    const member = { id: '9007199254740993', type: MEMBER_TYPE.USER, linkId: '18446744073709551615' }
    const result = createOrUpdateSpaceSchema.parse({
      id: '18446744073709551615',
      name: 'space',
      storageQuota: largeInteger,
      managers: [member],
      members: [member],
      links: [member]
    })

    expect(result).toMatchObject({
      id: '18446744073709551615',
      storageQuota: largeInteger,
      managers: [member],
      members: [member],
      links: [member]
    })
  })

  it.each([1, 0, '0', '01', '-1', '1.5', '18446744073709551616'])('rejects invalid space id %s', (id) => {
    expect(createOrUpdateSpaceSchema.safeParse({ id, name: 'space', managers: [manager] }).success).toBe(false)
  })

  it('still rejects a fractional storage quota', () => {
    expect(createOrUpdateSpaceSchema.safeParse({ name: 'space', managers: [manager], storageQuota: 1.5 }).success).toBe(false)
  })

  it('still rejects a fractional member id', () => {
    expect(createOrUpdateSpaceSchema.safeParse({ name: 'space', managers: [manager], members: [{ ...manager, id: '1.5' }] }).success).toBe(false)
  })

  it('preserves a provisional link id', () => {
    const result = createOrUpdateSpaceSchema.parse({
      name: 'space',
      managers: [manager],
      links: [{ id: '-1', type: MEMBER_TYPE.LINK, linkId: '-1' }]
    })

    expect(result.links).toMatchObject([{ id: '-1', linkId: '-1' }])
  })

  it('preserves null ids, storage quotas and member link ids', () => {
    const result = createOrUpdateSpaceSchema.parse({
      name: 'space',
      id: null,
      storageQuota: null,
      managers: [{ ...manager, linkId: null }]
    })

    expect(result).toMatchObject({ id: null, storageQuota: null, managers: [{ linkId: null }] })
  })
})
