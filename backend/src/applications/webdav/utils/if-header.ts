import { urlToPath } from '../../../common/functions.js'
import { IfHeader } from '../interfaces/if-header.interface.js'

//IF HEADER Before : (<locktoken:a-write-lock-token> ["I am an ETag"]) (["I am another ETag"])
//IF HEADER After : [{"path":"/webdav/specs/","token":{"mustMatch":true,"value":"urn:uuid:181d4fae-7d8c-11d0-a765-00a0c91e6bf2"},
//                     "etag":{"mustMatch":true,"value":"W/\"A weak ETag\""}},
//                    {"path":"/webdav/specs/","etag":{"mustMatch":true,"value":"\"strong ETag\""}}]

const ifHeaderRegExp = /(?:<([^>]+)>)?\s*\(([^)]+)\)/g
const ifHeaderInternalRegExp = /((not)|\[([^\]]+)\]|<([^>]+)>|([^\s]+))/gi

// DAV:no-lock is a state token that never matches any current state (RFC 4918 section 10.4.8)
const DAV_NO_LOCK = 'dav:no-lock'

function isNoLockToken(token: string): boolean {
  return token.toLowerCase() === DAV_NO_LOCK
}

function parseIfHeaderInternal(path: string | undefined, group: string) {
  let match = ifHeaderInternalRegExp.exec(group)

  let mustMatch = true
  const state: IfHeader = path ? { path: path } : {}

  while (match) {
    if (match[2]) {
      // not
      // inverse condition
      mustMatch = false
    } else if (match[4] || match[5]) {
      const token = match[4] || match[5]
      if (isNoLockToken(token)) {
        // stored apart so the order of conditions in a list does not matter;
        // a positive <DAV:no-lock> anywhere in the list makes the list fail
        state.noLock = { mustMatch: mustMatch || state.noLock?.mustMatch === true }
      } else {
        // check if a lock token match
        state.token = { mustMatch, value: token }
      }
      mustMatch = true
    } else if (match[3]) {
      // check if etag is matching
      state.etag = { mustMatch, value: match[3] }
      mustMatch = true
    }
    match = ifHeaderInternalRegExp.exec(group)
  }

  return state
}

export function parseIfHeader(ifHeader: string): IfHeader[] {
  const orArray: IfHeader[] = []
  let match = ifHeaderRegExp.exec(ifHeader)
  let path: string | undefined = undefined

  while (match) {
    if (match[1]) {
      path = urlToPath(match[1])
    }
    orArray.push(parseIfHeaderInternal(path, match[2]!))
    match = ifHeaderRegExp.exec(ifHeader)
  }
  return orArray
}

export function extractOneToken(ifHeaders?: IfHeader[]): string {
  return ifHeaders![0].token!.value
}

export function extractAllTokens(ifHeaders?: IfHeader[]): string[] {
  return (ifHeaders ? ifHeaders.map((i: IfHeader) => i.token?.value).filter(Boolean) : []) as string[]
}
