import {
  genRegexPositiveAndNegativeTerms,
  genTermsPattern,
  likeSearchTermStartPattern,
  MaxSortedList,
  normalizeSearchLimit,
  parseFilesSearchQuery,
  parseSearchTerms,
  requiresLikeSearch
} from './files-search.js'

describe('files search utilities', () => {
  describe(MaxSortedList.name, () => {
    it('should keep the highest scores in descending order', () => {
      const list = new MaxSortedList(3)

      list.insert([2, 'second'])
      list.insert([1, 'first'])
      list.insert([4, 'fourth'])
      list.insert([3, 'third'])

      expect(list.data).toEqual([
        [4, 'fourth'],
        [3, 'third'],
        [2, 'second']
      ])
    })

    it('should ignore lower and duplicate scores when full', () => {
      const list = new MaxSortedList(2)
      list.insert([3, 'first'])
      list.insert([2, 'second'])

      list.insert([1, 'lower'])
      list.insert([2, 'duplicate'])

      expect(list.data).toEqual([
        [3, 'first'],
        [2, 'second']
      ])
    })
  })

  describe(normalizeSearchLimit.name, () => {
    it('should keep search limits within the accepted range', () => {
      expect(normalizeSearchLimit(25)).toBe(25)
      expect(normalizeSearchLimit(1000)).toBe(100)
      expect(normalizeSearchLimit(0)).toBe(1)
      expect(normalizeSearchLimit()).toBe(100)
    })
  })

  describe(genTermsPattern.name, () => {
    it('should match accented and unaccented terms in both directions', () => {
      expect(new RegExp(`^(${genTermsPattern(['resume'])})$`, 'iu').test('résumé')).toBe(true)
      expect(new RegExp(`^(${genTermsPattern(['résumé'])})$`, 'iu').test('resume')).toBe(true)
    })

    it('should generate a Unicode regular expression compatible pattern with hyphenated terms', () => {
      const regexp = new RegExp(`^(${genTermsPattern(['euro-office'])})$`, 'iu')

      expect(regexp.test('eurô-office')).toBe(true)
      expect(regexp.test('euro office')).toBe(false)
    })
  })

  describe(genRegexPositiveAndNegativeTerms.name, () => {
    it('should match CJK terms without requiring ASCII word boundaries', () => {
      const regexp = genRegexPositiveAndNegativeTerms('日本語')

      expect(regexp.test('資料_日本語版.pdf')).toBe(true)
    })

    it('should use Unicode-aware boundaries for non-CJK terms', () => {
      const regexp = genRegexPositiveAndNegativeTerms('файл')

      expect(regexp.test('мой_файл.txt')).toBe(true)
      expect(regexp.test('суперфайл.txt')).toBe(false)
    })

    it('should match hyphenated terms with Unicode-aware boundaries', () => {
      const regexp = genRegexPositiveAndNegativeTerms('euro-office')

      expect(regexp.test('archive/euro-office.pdf')).toBe(true)
      expect(regexp.test('archive/euro office.pdf')).toBe(false)
    })

    it('should exclude negative CJK terms', () => {
      const regexp = genRegexPositiveAndNegativeTerms('文書 -秘密')

      expect(regexp.test('公開文書.txt')).toBe(true)
      expect(regexp.test('秘密文書.txt')).toBe(false)
    })

    it('should exclude complete non-CJK terms without excluding partial words', () => {
      const regexp = genRegexPositiveAndNegativeTerms('report -draft')

      expect(regexp.test('report final.txt')).toBe(true)
      expect(regexp.test('report draft.txt')).toBe(false)
      expect(regexp.test('report drafting.txt')).toBe(true)
    })
  })

  describe(requiresLikeSearch.name, () => {
    it('should detect scripts requiring the LIKE fallback', () => {
      expect(requiresLikeSearch('中文')).toBe(true)
      expect(requiresLikeSearch('ภาษาไทย')).toBe(true)
      expect(requiresLikeSearch('ພາສາລາວ')).toBe(true)
      expect(requiresLikeSearch('ភាសាខ្មែរ')).toBe(true)
      expect(requiresLikeSearch('မြန်မာစာ')).toBe(true)
    })

    it('should keep space-separated scripts on FULLTEXT', () => {
      expect(requiresLikeSearch('खाते के मिलान में त्रुटि')).toBe(false)
      expect(requiresLikeSearch('русский текст')).toBe(false)
      expect(requiresLikeSearch('report')).toBe(false)
    })
  })

  describe(parseSearchTerms.name, () => {
    it('should classify boolean search terms and exact phrases', () => {
      expect(parseSearchTerms('+中文 -秘密 文档 "全文 搜索"')).toEqual([
        { rawValue: '中文', regexpValue: '中文', operator: 'required', requiresLike: true, quoted: false, wildcard: false },
        { rawValue: '秘密', regexpValue: '秘密', operator: 'excluded', requiresLike: true, quoted: false, wildcard: false },
        { rawValue: '文档', regexpValue: '文档', operator: 'optional', requiresLike: true, quoted: false, wildcard: false },
        { rawValue: '全文 搜索', regexpValue: '全文 搜索', operator: 'optional', requiresLike: true, quoted: true, wildcard: false }
      ])
    })

    it('should remove nested modifiers and trailing wildcards', () => {
      expect(parseSearchTerms('++report file*')).toEqual([
        { rawValue: 'report', regexpValue: 'report', operator: 'required', requiresLike: false, quoted: false, wildcard: false },
        { rawValue: 'file', regexpValue: 'file', operator: 'optional', requiresLike: false, quoted: false, wildcard: true }
      ])
      expect(parseSearchTerms('<report >draft ~lower *prefix').map(({ rawValue }) => rawValue)).toEqual(['report', 'draft', 'lower', 'prefix'])
    })

    it('should ignore empty searches and terms below the minimum length', () => {
      expect(parseSearchTerms('')).toEqual([])
      expect(parseSearchTerms('+a valid')).toEqual([
        { rawValue: 'valid', regexpValue: 'valid', operator: 'optional', requiresLike: false, quoted: false, wildcard: false }
      ])
    })

    it('should expose raw and regular expression values', () => {
      expect(parseSearchTerms('file.txt euro-office')).toEqual([
        { rawValue: 'file.txt', regexpValue: 'file\\.txt', operator: 'optional', requiresLike: false, quoted: false, wildcard: false },
        { rawValue: 'euro-office', regexpValue: 'euro-office', operator: 'optional', requiresLike: false, quoted: false, wildcard: false }
      ])
    })
  })

  describe(parseFilesSearchQuery.name, () => {
    it('should group generic search terms by operator', () => {
      const query = parseFilesSearchQuery('+required optional -excluded')

      expect(query.positiveTerms.map(({ rawValue }) => rawValue)).toEqual(['required', 'optional'])
      expect(query.requiredTerms.map(({ rawValue }) => rawValue)).toEqual(['required'])
      expect(query.optionalTerms.map(({ rawValue }) => rawValue)).toEqual(['optional'])
      expect(query.excludedTerms.map(({ rawValue }) => rawValue)).toEqual(['excluded'])
    })
  })

  describe(likeSearchTermStartPattern.name, () => {
    it('should match only before a character requiring the LIKE fallback', () => {
      const regexp = new RegExp(`${likeSearchTermStartPattern()}.`, 'u')

      expect(regexp.test('中文')).toBe(true)
      expect(regexp.test('ภาษาไทย')).toBe(true)
      expect(regexp.test('report')).toBe(false)
    })
  })
})
