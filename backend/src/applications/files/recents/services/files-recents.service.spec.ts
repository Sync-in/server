import { Test, TestingModule } from '@nestjs/testing'
import { convertHumanTimeToMs } from '../../../../common/functions.js'
import { currentTimeStamp } from '../../../../common/shared.js'
import { SharesQueries } from '../../../shares/services/shares-queries.service.js'
import { SPACE_REPOSITORY, SPACE_SHARES } from '../../../spaces/constants/spaces.js'
import { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import { SpacesQueries } from '../../../spaces/services/spaces-queries.service.js'
import { USER_PERMISSION } from '../../../users/constants/user.js'
import { FilesQueries } from '../../core/services/files-queries.service.js'
import { FilesRecents } from './files-recents.service.js'
import type { Mock } from 'vitest'
import * as filesUtils from '../../core/utils/files.js'

describe(FilesRecents.name, () => {
  let service: FilesRecents
  let filesQueries: {
    getRecentsFromUser: Mock
    getRecentsFromLocation: Mock
    deleteRecents: Mock
    replaceRecents: Mock
    updateRecents: Mock
    getSpaceFileId: Mock
    upsertRecent: Mock
  }
  let spacesQueries: {
    enabledSpaceIdentities: Mock
  }
  let sharesQueries: {
    enabledShareIdentities: Mock
  }

  beforeEach(async () => {
    filesQueries = {
      getRecentsFromUser: vi.fn().mockResolvedValue([]),
      getRecentsFromLocation: vi.fn().mockResolvedValue([]),
      deleteRecents: vi.fn().mockResolvedValue(undefined),
      replaceRecents: vi.fn().mockResolvedValue(undefined),
      updateRecents: vi.fn().mockResolvedValue(undefined),
      getSpaceFileId: vi.fn().mockResolvedValue(undefined),
      upsertRecent: vi.fn().mockResolvedValue(undefined)
    }
    spacesQueries = {
      enabledSpaceIdentities: vi.fn().mockResolvedValue([])
    }
    sharesQueries = {
      enabledShareIdentities: vi.fn().mockResolvedValue([])
    }
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FilesRecents,
        { provide: FilesQueries, useValue: filesQueries },
        { provide: SpacesQueries, useValue: spacesQueries },
        {
          provide: SharesQueries,
          useValue: sharesQueries
        }
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<FilesRecents>(FilesRecents)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const userWithPermissions = (applications: USER_PERMISSION[] = [], props: Record<string, any> = {}) =>
    ({
      id: '7',
      isAdmin: false,
      preferences: { showHiddenFiles: true },
      applications,
      havePermission: (permission: USER_PERMISSION) => Boolean(props.isAdmin) || applications.includes(permission),
      ...props
    }) as any

  it('should load recents from enabled spaces and shares accessible to the user', async () => {
    const recents = [{ id: '1', name: 'a.txt' }]
    spacesQueries.enabledSpaceIdentities.mockResolvedValueOnce([
      { id: '10', alias: 'first', name: 'First' },
      { id: '11', alias: 'second', name: 'Second' }
    ])
    sharesQueries.enabledShareIdentities.mockResolvedValueOnce([{ id: '20', alias: 'shared', name: 'Shared' }])
    filesQueries.getRecentsFromUser.mockResolvedValueOnce(recents)

    const result = await service.getRecents(
      userWithPermissions([USER_PERMISSION.PERSONAL_SPACE, USER_PERMISSION.SPACES, USER_PERMISSION.SHARES], { isAdmin: true }),
      25
    )

    expect(spacesQueries.enabledSpaceIdentities).toHaveBeenCalledWith('7')
    expect(sharesQueries.enabledShareIdentities).toHaveBeenCalledWith('7', 1)
    expect(filesQueries.getRecentsFromUser).toHaveBeenCalledWith('7', ['10', '11'], ['20'], 25, true)
    expect(result).toBe(recents)
  })

  it('should only load personal recents when user only has personal space permission', async () => {
    await service.getRecents(userWithPermissions([USER_PERMISSION.PERSONAL_SPACE]), 10)

    expect(spacesQueries.enabledSpaceIdentities).not.toHaveBeenCalled()
    expect(sharesQueries.enabledShareIdentities).not.toHaveBeenCalled()
    expect(filesQueries.getRecentsFromUser).toHaveBeenCalledWith('7', [], [], 10, true)
  })

  it('should only load space recents when user only has spaces permission', async () => {
    spacesQueries.enabledSpaceIdentities.mockResolvedValueOnce([{ id: '10', alias: 'space', name: 'Space' }])

    await service.getRecents(userWithPermissions([USER_PERMISSION.SPACES]), 10)

    expect(spacesQueries.enabledSpaceIdentities).toHaveBeenCalledWith('7')
    expect(sharesQueries.enabledShareIdentities).not.toHaveBeenCalled()
    expect(filesQueries.getRecentsFromUser).toHaveBeenCalledWith(undefined, ['10'], [], 10, true)
  })

  it('should only load share recents when user only has shares permission', async () => {
    sharesQueries.enabledShareIdentities.mockResolvedValueOnce([{ id: '20', alias: 'share', name: 'Share' }])

    await service.getRecents(userWithPermissions([USER_PERMISSION.SHARES]), 10)

    expect(spacesQueries.enabledSpaceIdentities).not.toHaveBeenCalled()
    expect(sharesQueries.enabledShareIdentities).toHaveBeenCalledWith('7', 0)
    expect(filesQueries.getRecentsFromUser).toHaveBeenCalledWith(undefined, [], ['20'], 10, true)
  })

  it('should not load any recents source without matching permission', async () => {
    await service.getRecents(userWithPermissions(), 10)

    expect(spacesQueries.enabledSpaceIdentities).not.toHaveBeenCalled()
    expect(sharesQueries.enabledShareIdentities).not.toHaveBeenCalled()
    expect(filesQueries.getRecentsFromUser).toHaveBeenCalledWith(undefined, [], [], 10, true)
  })

  it('should ignore updateRecents when browsing trash repository', async () => {
    await service.updateRecents({ id: '5' } as any, { inTrashRepository: true, url: 'trash/personal' } as any, [])

    expect(filesQueries.getRecentsFromLocation).not.toHaveBeenCalled()
    expect(filesQueries.updateRecents).not.toHaveBeenCalled()
  })

  it('should normalize and map recent deletions to their repositories', async () => {
    await service.deleteRecents([
      { userId: '5', spaceId: '', inPersonalSpace: true, inSharesRepository: false, path: 'files/personal/docs/../old.txt' },
      { userId: '5', spaceId: '9', inPersonalSpace: false, inSharesRepository: false, path: 'files/project/archive' },
      { userId: '5', spaceId: '12', inPersonalSpace: false, inSharesRepository: true, path: 'shares/project/report.pdf' }
    ])

    expect(filesQueries.deleteRecents).toHaveBeenCalledWith([
      { ownerId: '5', path: 'files/personal/old.txt' },
      { spaceId: '9', path: 'files/project/archive' },
      { shareId: '12', path: 'shares/project/report.pdf' }
    ])
  })

  it('should stat and upsert one recent file after an editor update', async () => {
    const now = currentTimeStamp(null, true)
    const file = {
      id: '-123',
      path: 'docs',
      name: 'report.txt',
      isDir: false,
      size: 42,
      ctime: now,
      mtime: now,
      mime: 'text/plain'
    }
    const user = { id: '5' } as any
    const space = {
      id: '9',
      url: 'files/project/docs/report.txt',
      dbFile: { spaceId: '9', path: 'docs/report.txt', inTrash: false },
      inTrashRepository: false,
      inSharesList: false,
      inPersonalSpace: false,
      inSharesRepository: false
    } as any
    vi.spyOn(filesUtils, 'getProps').mockResolvedValueOnce(file)
    filesQueries.getSpaceFileId.mockResolvedValueOnce('9007199254740993')

    await service.updateRecentFromEditor(user, space, '/data/project/docs/report.txt')

    expect(filesUtils.getProps).toHaveBeenCalledWith('/data/project/docs/report.txt', 'docs/report.txt')
    expect(filesQueries.getSpaceFileId).toHaveBeenCalledWith(file, space.dbFile, { withDir: false })
    expect(filesQueries.upsertRecent).toHaveBeenCalledWith(
      { spaceId: '9', path: 'files/project/docs' },
      { id: '9007199254740993', spaceId: '9', path: 'files/project/docs', name: 'report.txt', mtime: now, mime: 'text/plain' }
    )
  })

  it('should ignore an old file after an editor update', async () => {
    vi.spyOn(filesUtils, 'getProps').mockResolvedValueOnce({
      id: '-123',
      path: 'docs',
      name: 'old.txt',
      isDir: false,
      size: 42,
      ctime: 0,
      mtime: currentTimeStamp(null, true) - convertHumanTimeToMs('30d'),
      mime: 'text/plain'
    } as any)

    await service.updateRecentFromEditor(
      { id: '5' } as any,
      {
        id: '',
        url: 'files/personal/docs/old.txt',
        dbFile: { ownerId: '5', path: 'docs/old.txt', inTrash: false },
        inTrashRepository: false,
        inSharesList: false,
        inPersonalSpace: true,
        inSharesRepository: false
      } as any,
      '/data/users/john/files/docs/old.txt'
    )

    expect(filesQueries.getSpaceFileId).not.toHaveBeenCalled()
    expect(filesQueries.upsertRecent).not.toHaveBeenCalled()
  })

  it('should skip persistence when filtered fs recents and db recents are both empty', async () => {
    const oldMtime = currentTimeStamp(null, true) - convertHumanTimeToMs('30d')
    const files = [
      { id: '1', name: 'dir', isDir: true, size: 1, mtime: currentTimeStamp(null, true), mime: 'directory' },
      { id: '2', name: 'zero.txt', isDir: false, size: 0, mtime: currentTimeStamp(null, true), mime: 'text-plain' },
      { id: '3', name: 'old.txt', isDir: false, size: 10, mtime: oldMtime, mime: 'text-plain' }
    ] as any

    await service.updateRecents({ id: '5' } as any, { inTrashRepository: false, inPersonalSpace: true, url: 'files/personal/docs' } as any, files)

    expect(filesQueries.getRecentsFromLocation).toHaveBeenCalledWith({ ownerId: '5', path: 'files/personal/docs' })
    expect(filesQueries.updateRecents).not.toHaveBeenCalled()
  })

  it('diffs recents by exact signed IDs and skips out-of-range IDs', async () => {
    const now = currentTimeStamp(null, true)
    const location = { ownerId: '5', path: 'files/personal/docs' }
    const dbRecents = [
      { id: '101', name: 'old-name.txt', mtime: now - 1000, mime: 'text-plain', ...location },
      { id: '102', name: 'remove-me.txt', mtime: now - 1000, mime: 'text-plain', ...location }
    ]
    const fsFiles = [
      { id: '101', name: 'new-name.txt', isDir: false, size: 100, mtime: now, mime: 'application-pdf' },
      { id: '9007199254740992', name: 'first.txt', isDir: false, size: 200, mtime: now, mime: 'text-plain' },
      { id: '9007199254740993', name: 'second.txt', isDir: false, size: 200, mtime: now, mime: 'text-plain' },
      { id: '-9223372036854775808', name: 'unsigned-inode.txt', isDir: false, size: 200, mtime: now, mime: 'text-plain' },
      { id: '9223372036854775808', name: 'out-of-range.txt', isDir: false, size: 200, mtime: now, mime: 'text-plain' }
    ]
    filesQueries.getRecentsFromLocation.mockResolvedValueOnce(dbRecents)

    await service.updateRecents({ id: '5' } as any, { inTrashRepository: false, inPersonalSpace: true, url: location.path } as any, fsFiles as any)

    expect(filesQueries.getRecentsFromLocation).toHaveBeenCalledWith(location)
    expect(filesQueries.updateRecents).toHaveBeenCalledTimes(1)
    const [actualLocation, toAdd, toUpdate, toRemove] = filesQueries.updateRecents.mock.calls[0]
    expect(actualLocation).toEqual(location)
    expect(toAdd).toEqual([
      { id: '9007199254740992', name: 'first.txt', mtime: now, mime: 'text-plain', ...location },
      { id: '9007199254740993', name: 'second.txt', mtime: now, mime: 'text-plain', ...location },
      { id: '-9223372036854775808', name: 'unsigned-inode.txt', mtime: now, mime: 'text-plain', ...location }
    ])
    expect(toUpdate).toEqual([{ id: '101', name: 'new-name.txt', mtime: now, mime: 'application-pdf' }])
    expect(toRemove).toEqual(['102'])
  })

  it('should replace the shares snapshot and deduplicate by file id', async () => {
    const now = currentTimeStamp(null, true)
    const user = userWithPermissions([USER_PERMISSION.SHARES], { id: '5' })
    const space = new SpaceEnv(SPACE_SHARES, null, false)
    space.setup(user, SPACE_REPOSITORY.SHARES, null, [], [SPACE_REPOSITORY.SHARES])
    const files = [
      { id: '10', name: 'report.pdf', isDir: false, size: 5, mtime: now, mime: 'application-pdf', root: { id: '101' } },
      { id: '10', name: 'report.pdf', isDir: false, size: 5, mtime: now, mime: 'application-pdf', root: { id: '102' } }
    ]
    await service.updateRecents(user, space, files as any)

    expect(filesQueries.getRecentsFromLocation).not.toHaveBeenCalled()
    expect(filesQueries.updateRecents).not.toHaveBeenCalled()
    expect(filesQueries.replaceRecents).toHaveBeenCalledWith({ shareId: ['101', '102'], path: 'shares' }, [
      { id: '10', name: 'report.pdf', mtime: now, mime: 'application-pdf', path: 'shares', shareId: '102' }
    ])
  })

  it('should use repository share id for a single share location', async () => {
    const now = currentTimeStamp(null, true)

    await service.updateRecents(
      { id: '5' } as any,
      { inTrashRepository: false, inSharesList: false, inSharesRepository: true, inPersonalSpace: false, id: '77', url: 'shares/project' } as any,
      [{ id: '1', name: 'doc.txt', isDir: false, size: 1, mtime: now, mime: 'text-plain' }] as any
    )

    expect(filesQueries.getRecentsFromLocation).toHaveBeenCalledWith({ shareId: '77', path: 'shares/project' })
  })

  it('should use space id location for regular space repository', async () => {
    const now = currentTimeStamp(null, true)

    await service.updateRecents(
      { id: '5' } as any,
      { inTrashRepository: false, inSharesList: false, inSharesRepository: false, inPersonalSpace: false, id: '44', url: 'files/engineering' } as any,
      [{ id: '1', name: 'doc.txt', isDir: false, size: 1, mtime: now, mime: 'text-plain' }] as any
    )

    expect(filesQueries.getRecentsFromLocation).toHaveBeenCalledWith({ spaceId: '44', path: 'files/engineering' })
  })
})
