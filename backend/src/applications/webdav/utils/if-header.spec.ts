import { extractAllTokens, extractOneToken, parseIfHeader } from './if-header.js'

describe(parseIfHeader.name, () => {
  it('parses DAV:no-lock as a state token', () => {
    expect(parseIfHeader('(<DAV:no-lock>)')).toEqual([{ noLock: { mustMatch: true } }])
    expect(parseIfHeader('(Not <DAV:no-lock>)')).toEqual([{ noLock: { mustMatch: false } }])
  })

  it('keeps the lock token of a list that is followed by (Not <DAV:no-lock>)', () => {
    expect(parseIfHeader('(<opaquelocktoken:abc>) (Not <DAV:no-lock>)')).toEqual([
      { token: { mustMatch: true, value: 'opaquelocktoken:abc' } },
      { noLock: { mustMatch: false } }
    ])
  })

  it.each(['(<opaquelocktoken:abc> Not <DAV:no-lock>)', '(Not <DAV:no-lock> <opaquelocktoken:abc>)'])(
    'keeps the lock token next to Not <DAV:no-lock> in the same list: %s',
    (header) => {
      expect(parseIfHeader(header)).toEqual([{ token: { mustMatch: true, value: 'opaquelocktoken:abc' }, noLock: { mustMatch: false } }])
    }
  )
})

describe(`${parseIfHeader.name} with <DAV:no-lock> and Not <DAV:no-lock> in one list`, () => {
  it.each(['(<DAV:no-lock> Not <DAV:no-lock>)', '(Not <DAV:no-lock> <DAV:no-lock>)'])('keeps the positive condition: %s', (header) => {
    expect(parseIfHeader(header)).toEqual([{ noLock: { mustMatch: true } }])
  })
})

describe(extractAllTokens.name, () => {
  it.each(['(<opaquelocktoken:abc>) (Not <DAV:no-lock>)', '(<opaquelocktoken:abc> Not <DAV:no-lock>)', '(Not <DAV:no-lock> <opaquelocktoken:abc>)'])(
    'submits the lock token and not DAV:no-lock: %s',
    (header) => {
      expect(extractAllTokens(parseIfHeader(header))).toEqual(['opaquelocktoken:abc'])
    }
  )
})

describe(extractOneToken.name, () => {
  it('returns the lock token when Not <DAV:no-lock> comes last', () => {
    expect(extractOneToken(parseIfHeader('(<opaquelocktoken:abc> Not <DAV:no-lock>)'))).toBe('opaquelocktoken:abc')
  })
})
