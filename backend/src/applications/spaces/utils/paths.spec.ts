import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { USER_ROLE } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import {
  ensureTemporaryRootFromStorage,
  existingTemporaryRootFromStorage,
  realPathFromSpace,
  temporaryRootFromSpace,
  temporaryRootFromStorage,
  trashTargetFromSpace
} from './paths.js'

vi.mock('../../../configuration/config.environment.js', () => ({
  configuration: {
    applications: {
      files: {
        usersPath: '/data/users',
        spacesPath: '/data/spaces',
        linksPath: '/data/links'
      }
    }
  }
}))

describe('temporary path resolution', () => {
  const user = new UserModel({ id: '42', login: 'alice', role: USER_ROLE.USER } as any)
  const emptyTrashDbScope = { ownerId: null, spaceId: null, spaceExternalRootId: null, shareExternalId: null, inTrash: true }

  it('uses the existing personal home temporary root', () => {
    expect(temporaryRootFromSpace(user, { inPersonalSpace: true } as any)).toBe('/data/users/alice/tmp')
  })

  it('places native-space artifacts in the managed space temporary root', () => {
    expect(temporaryRootFromSpace(user, { alias: 'project' } as any)).toBe('/data/spaces/project/tmp')
  })

  it('places external-space artifacts under the external storage root', () => {
    expect(temporaryRootFromSpace(user, { root: { externalPath: '/mnt/archive' } } as any)).toBe('/mnt/archive/.sync-in-tmp')
  })

  it('places anchored personal-space artifacts in the owner storage root', () => {
    const space = { root: { file: { path: 'documents' }, owner: { login: 'bob' } } } as any

    expect(temporaryRootFromSpace(user, space)).toBe('/data/users/bob/tmp')
  })

  it('places native and external share artifacts with their physical storage', () => {
    const nativeShare = { root: { file: { space: { id: '1', alias: 'project' } } } } as any
    const externalShare = {
      root: { file: { path: 'shared', space: { id: '1', alias: 'project' }, root: { id: '2', externalPath: '/mnt/archive' } } }
    } as any

    expect(temporaryRootFromSpace(user, nativeShare)).toBe('/data/spaces/project/tmp')
    expect(temporaryRootFromSpace(user, externalShare)).toBe('/mnt/archive/.sync-in-tmp')
  })

  it('uses the shared users namespace for guests and a numeric links namespace for link users', () => {
    const guest = new UserModel({ id: '7', login: 'guest', role: USER_ROLE.GUEST } as any)
    const link = new UserModel({ id: '9', login: 'link-login', role: USER_ROLE.LINK } as any)

    expect(guest.homePath).toBe('/data/users/guest')
    expect(guest.tmpPath).toBe('/data/users/guest/tmp')
    expect(link.homePath).toBe('/data/links/9')
    expect(link.tmpPath).toBe('/data/links/9/tmp')
  })

  it('resolves trash and staging together from the target space', () => {
    expect(trashTargetFromSpace(user, { inPersonalSpace: true } as any)).toEqual({
      dbScope: { ...emptyTrashDbScope, ownerId: '42' },
      mode: 'trash',
      path: '/data/users/alice/trash',
      temporaryRoot: '/data/users/alice/tmp'
    })
    expect(trashTargetFromSpace(user, { id: '1', alias: 'project' } as any)).toEqual({
      dbScope: { ...emptyTrashDbScope, spaceId: '1' },
      mode: 'trash',
      path: '/data/spaces/project/trash',
      temporaryRoot: '/data/spaces/project/tmp'
    })
    expect(
      trashTargetFromSpace(user, {
        id: '1',
        alias: 'project',
        root: { externalPath: '/mnt/archive' },
        inFilesRepository: true
      } as any)
    ).toEqual({
      dbScope: { ...emptyTrashDbScope, spaceId: '1' },
      mode: 'trash',
      path: '/data/spaces/project/trash',
      temporaryRoot: '/data/spaces/project/tmp'
    })
    expect(trashTargetFromSpace(user, { root: { file: { space: { id: '1', alias: 'project' } } } } as any)).toEqual({
      dbScope: { ...emptyTrashDbScope, spaceId: '1' },
      mode: 'trash',
      path: '/data/spaces/project/trash',
      temporaryRoot: '/data/spaces/project/tmp'
    })
    expect(
      trashTargetFromSpace(user, {
        root: { externalPath: '/mnt/archive', file: { space: { id: '1', alias: 'project' } } },
        inSharesRepository: true
      } as any)
    ).toEqual({
      dbScope: { ...emptyTrashDbScope, spaceId: '1' },
      mode: 'trash',
      path: '/data/spaces/project/trash',
      temporaryRoot: '/data/spaces/project/tmp'
    })
  })

  it('permanently deletes external shares and uses the owner trash for an anchored personal root', () => {
    expect(trashTargetFromSpace(user, { root: { externalPath: '/mnt/share' }, inSharesRepository: true } as any)).toEqual({
      mode: 'permanent',
      reason: 'external-share'
    })
    expect(trashTargetFromSpace(user, { root: { file: { path: 'documents' }, owner: { id: '7', login: 'bob' } } } as any)).toEqual({
      dbScope: { ...emptyTrashDbScope, ownerId: '7' },
      mode: 'trash',
      path: '/data/users/bob/trash',
      temporaryRoot: '/data/users/bob/tmp'
    })
    expect(trashTargetFromSpace(user, {} as any)).toBeNull()
  })

  it('rejects direct access to internal temporary paths', () => {
    const space = { inPersonalSpace: false, root: { externalPath: '/mnt/archive' }, inSharesRepository: false } as any

    expect(() => realPathFromSpace(user, { ...space, paths: ['.sync-in-tmp', 'server-user-42-upload-file'] })).toThrow(
      'Internal temporary locations are not accessible'
    )
    expect(() => realPathFromSpace(user, { ...space, paths: ['.SYNC-IN-TMP', 'server-user-42-upload-file'] })).toThrow(
      'Internal temporary locations are not accessible'
    )
  })

  it('keeps regular external paths accessible', () => {
    const space = { inPersonalSpace: false, root: { externalPath: '/mnt/archive' }, paths: ['documents'], inSharesRepository: false } as any

    expect(realPathFromSpace(user, space)).toBe('/mnt/archive/documents')
    expect(realPathFromSpace(user, { ...space, paths: ['.sync-in.uploading'] })).toBe('/mnt/archive/.sync-in.uploading')
  })

  it('preserves the storage base when resolving an external child share and its descendants', () => {
    const space = { inSharesRepository: true, root: { externalPath: '/mnt/archive', file: { path: 'team/docs' } }, paths: [] } as any

    expect(realPathFromSpace(user, space, true)).toEqual(['/mnt/archive', '/mnt/archive/team/docs'])
    expect(realPathFromSpace(user, { ...space, paths: ['report.pdf'] }, true)).toEqual(['/mnt/archive', '/mnt/archive/team/docs/report.pdf'])
  })

  it('restricts an external child share to the shared directory within its storage', () => {
    const space = {
      inSharesRepository: true,
      root: { externalPath: '/mnt/archive', file: { path: 'team/docs' } },
      paths: ['/mnt/archive/team/other']
    } as any

    expect(() => realPathFromSpace(user, space)).toThrow('Location is not allowed')
  })

  it('rejects an external root anchored inside the internal temporary tree', () => {
    const space = {
      inPersonalSpace: false,
      root: { externalPath: '/mnt/archive/.sync-in-tmp' },
      paths: [],
      inSharesRepository: true
    } as any

    expect(() => realPathFromSpace(user, space)).toThrow('Internal temporary locations are not accessible')
  })

  it('does not treat segments above a personal repository as requested entries', () => {
    const reservedLogin = new UserModel({ id: '43', login: '.sync-in.user', role: USER_ROLE.USER } as any)

    expect(realPathFromSpace(reservedLogin, { inPersonalSpace: true, paths: ['documents'] } as any)).toBe('/data/users/.sync-in.user/files/documents')
  })

  it('uses the shared external temporary root', () => {
    expect(temporaryRootFromStorage(path.join('/mnt', 'archive'))).toBe('/mnt/archive/.sync-in-tmp')
  })

  it('rejects a symlink used as an external temporary root without following it', async () => {
    const storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-in-external-root-'))
    const symlinkTarget = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-in-external-target-'))
    try {
      await fs.symlink(symlinkTarget, path.join(storageRoot, '.sync-in-tmp'), 'dir')

      await expect(ensureTemporaryRootFromStorage(storageRoot)).rejects.toMatchObject({
        httpCode: 409,
        message: 'External temporary location must be a regular directory'
      })
      await expect(existingTemporaryRootFromStorage(storageRoot)).rejects.toMatchObject({
        httpCode: 409,
        message: 'External temporary location must be a regular directory'
      })
    } finally {
      await Promise.all([fs.rm(storageRoot, { force: true, recursive: true }), fs.rm(symlinkTarget, { force: true, recursive: true })])
    }
  })
})
