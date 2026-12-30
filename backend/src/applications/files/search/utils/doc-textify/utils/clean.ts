import { regExpLetterOrNumber } from '../../../../../../common/shared.js'
import { DocTextifyOptions } from '../interfaces/doc-textify.interfaces.js'

const regexpLinesAndTabs = /\r?\n|\r|\t|\u00A0/g

export function cleanContent(content: string, options: DocTextifyOptions) {
  if (!content || (content.length <= options.minCharsToExtract && !regExpLetterOrNumber.test(content))) {
    return ''
  }

  let result = content[0]
  let prevChar = content[0]

  for (let i = 1; i < content.length; i++) {
    const currentChar = content[i]

    if (currentChar === prevChar && !regExpLetterOrNumber.test(currentChar)) {
      continue
    }

    result += currentChar
    prevChar = currentChar
  }

  return result.trim().replace(regexpLinesAndTabs, options.newlineDelimiter)
}
