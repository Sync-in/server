export interface IfHeader {
  path?: string
  token?: { mustMatch: boolean; value: string }
  // DAV:no-lock, kept apart so it does not replace a lock token of the same list
  noLock?: { mustMatch: boolean }
  etag?: { mustMatch: boolean; value: string }
}
