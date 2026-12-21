import { currentTimeStamp, SERVER_NAME } from '../../../common/shared.js'
import type { FileLock } from '../../files/locks/interfaces/file-lock.interface.js'
import { DEPTH, LOCK_SCOPE, NS_PREFIX, WEBDAV_APP_LOCK } from '../constants/webdav.js'
import { LOCK_DISCOVERY } from './webdav.js'

describe(LOCK_DISCOVERY.name, () => {
  const baseLock = {
    lockId: 'lock-1',
    owner: { id: '1', login: 'jo', fullName: 'Jo Doe', email: 'jo@sync-in.com' },
    dbFilePath: 'files/jo/report.txt',
    key: 'key-1',
    depth: DEPTH.RESOURCE,
    expiration: currentTimeStamp() + 60
  }

  it('lists a lock created without options, such as a lock taken by the server itself', () => {
    const lock = { ...baseLock, app: SERVER_NAME } as FileLock
    const active = LOCK_DISCOVERY([lock])[0][`${NS_PREFIX}:activelock`]
    expect(active[`${NS_PREFIX}:owner`]).toBe(`Jo Doe (jo@sync-in.com) - ${SERVER_NAME}`)
    expect(active[`${NS_PREFIX}:locktoken`]).toEqual({ [`${NS_PREFIX}:href`]: SERVER_NAME })
    expect(active[`${NS_PREFIX}:lockscope`]).toEqual({ [`${NS_PREFIX}:${LOCK_SCOPE.EXCLUSIVE}`]: null })
  })

  it('includes the lock info given by the WebDAV client', () => {
    const lock = {
      ...baseLock,
      app: WEBDAV_APP_LOCK,
      options: { lockRoot: null, lockToken: 'opaquelocktoken:1', lockScope: LOCK_SCOPE.EXCLUSIVE, lockInfo: 'Office' }
    } as FileLock
    const active = LOCK_DISCOVERY([lock])[0][`${NS_PREFIX}:activelock`]
    expect(active[`${NS_PREFIX}:owner`]).toBe(`Jo Doe (jo@sync-in.com) - Office ${WEBDAV_APP_LOCK}`)
  })
})
