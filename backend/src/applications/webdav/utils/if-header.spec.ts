import { extractAllTokens, parseIfHeader } from './if-header.js'

describe(parseIfHeader.name, () => {
  it('parses DAV:no-lock as a state token', () => {
    expect(parseIfHeader('(<DAV:no-lock>)')).toEqual([{ token: { mustMatch: true, value: 'DAV:no-lock' } }])
    expect(parseIfHeader('(Not <DAV:no-lock>)')).toEqual([{ token: { mustMatch: false, value: 'DAV:no-lock' } }])
  })

  it('keeps the lock token of a list that is followed by (Not <DAV:no-lock>)', () => {
    expect(parseIfHeader('(<opaquelocktoken:abc>) (Not <DAV:no-lock>)')).toEqual([
      { token: { mustMatch: true, value: 'opaquelocktoken:abc' } },
      { token: { mustMatch: false, value: 'DAV:no-lock' } }
    ])
  })
})

describe(extractAllTokens.name, () => {
  it('does not submit DAV:no-lock as a lock token', () => {
    expect(extractAllTokens(parseIfHeader('(<opaquelocktoken:abc>) (Not <DAV:no-lock>)'))).toEqual(['opaquelocktoken:abc'])
  })
})
