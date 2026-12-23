import { Test, TestingModule } from '@nestjs/testing'
import { HttpException, HttpStatus } from '@nestjs/common'
import fs from 'fs/promises'
import { SharesQueries } from '../../../shares/services/shares-queries.service.js'
import { SpacesQueries } from '../../../spaces/services/spaces-queries.service.js'
import { USER_PERMISSION, USER_PERMS_SEP, USER_ROLE } from '../../../users/constants/user.js'
import { UserModel } from '../../../users/models/user.model.js'
import { FilesContentStore } from '../models/files-content-store.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import { configuration } from '../../../../configuration/config.environment.js'
import { FilesContentParser } from './files-content-parser.service.js'
import { FilesSearchManager } from './files-search-manager.service.js'
import { Mock } from 'vitest'

describe(FilesSearchManager.name, () => {
  let service: FilesSearchManager
  let filesIndexer: {
    existingIndexes: Mock
    searchRecords: Mock
  }
  let filesParser: {
    allPaths: Mock
  }
  let spacesQueries: {
    enabledSpaceIdentities: Mock
  }
  let sharesQueries: {
    enabledShareIdentities: Mock
  }
  let contentIndexingEnabled: boolean

  const makeUser = (
    id: string,
    permissions = [USER_PERMISSION.PERSONAL_SPACE, USER_PERMISSION.SPACES, USER_PERMISSION.SHARES],
    role = USER_ROLE.USER
  ) => new UserModel({ id, login: 'search-user', role, permissions: permissions.join(USER_PERMS_SEP) })

  const fileContent = (name: string) => ({
    path: `files/personal/${name}`,
    name,
    mime: 'text-plain',
    size: 1,
    mtime: 1
  })

  beforeEach(async () => {
    filesIndexer = {
      existingIndexes: vi.fn().mockResolvedValue([]),
      searchRecords: vi.fn().mockResolvedValue([])
    }
    filesParser = {
      allPaths: vi.fn()
    }
    spacesQueries = {
      enabledSpaceIdentities: vi.fn().mockResolvedValue([])
    }
    sharesQueries = {
      enabledShareIdentities: vi.fn().mockResolvedValue([])
    }
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FilesSearchManager,
        { provide: FilesContentStore, useValue: filesIndexer },
        { provide: FilesContentParser, useValue: filesParser },
        {
          provide: SpacesQueries,
          useValue: spacesQueries
        },
        { provide: SharesQueries, useValue: sharesQueries }
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<FilesSearchManager>(FilesSearchManager)
    contentIndexingEnabled = configuration.applications.files.contentIndexing.enabled
  })

  afterEach(() => {
    configuration.applications.files.contentIndexing.enabled = contentIndexingEnabled
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('should be defined', () => {
    expect(service).toBeDefined()
  })

  it('should reject full-text search when indexing is disabled', async () => {
    configuration.applications.files.contentIndexing.enabled = false

    await expect(service.search(makeUser('9'), { content: 'report', fullText: true, limit: 10 })).rejects.toEqual(
      new HttpException('Full-text search is disabled', HttpStatus.BAD_REQUEST)
    )
  })

  it('should route to full-text search with space and share ids', async () => {
    configuration.applications.files.contentIndexing.enabled = true
    spacesQueries.enabledSpaceIdentities.mockResolvedValueOnce([
      { id: '1', alias: 'first', name: 'First' },
      { id: '9007199254740993', alias: 'second', name: 'Second' }
    ])
    sharesQueries.enabledShareIdentities.mockResolvedValueOnce([{ id: '4', alias: 'shared', name: 'Shared' }])
    const fullTextSpy = vi.spyOn(service as any, 'searchFullText').mockResolvedValueOnce([fileContent('match.md')])

    const result = await service.search(makeUser('10', [], USER_ROLE.ADMINISTRATOR), { content: 'match', fullText: true, limit: 5 })

    expect(spacesQueries.enabledSpaceIdentities).toHaveBeenCalledWith('10')
    expect(sharesQueries.enabledShareIdentities).toHaveBeenCalledWith('10', 1)
    expect(fullTextSpy).toHaveBeenCalledWith('10', ['1', '9007199254740993'], ['4'], 'match', 5)
    expect(result).toEqual([fileContent('match.md')])
  })

  it('should route to filename search when fullText is false', async () => {
    spacesQueries.enabledSpaceIdentities.mockResolvedValueOnce([{ id: '6', alias: 'reports', name: 'Reports' }])
    sharesQueries.enabledShareIdentities.mockResolvedValueOnce([
      { id: '8', alias: 'first-share', name: 'First share' },
      { id: '9', alias: 'second-share', name: 'Second share' }
    ])
    const nameSearchSpy = vi.spyOn(service as any, 'searchFileNames').mockResolvedValueOnce([fileContent('report.pdf')])

    const result = await service.search(makeUser('3'), { content: 'report', fullText: false, limit: 2 })

    expect(nameSearchSpy).toHaveBeenCalledWith('3', ['6'], ['8', '9'], 'report', 2)
    expect(result).toEqual([fileContent('report.pdf')])
  })

  it('adds current space and share names to search results', async () => {
    spacesQueries.enabledSpaceIdentities.mockResolvedValueOnce([{ id: '6', alias: 'communication', name: 'Communication' }])
    sharesQueries.enabledShareIdentities.mockResolvedValueOnce([{ id: '8', alias: 'public-access', name: 'Public access' }])
    vi.spyOn(service as any, 'searchFileNames').mockResolvedValueOnce([
      { ...fileContent('space.md'), path: 'files/communication/docs' },
      { ...fileContent('share.md'), path: 'shares/public-access/docs' },
      { ...fileContent('personal.md'), path: 'files/personal/docs' }
    ])

    const result = await service.search(makeUser('3'), { content: 'docs', fullText: false, limit: 3 })

    expect(result.map(({ displayRootName }) => displayRootName)).toEqual(['Communication', 'Public access', undefined])
  })

  it('should normalize search limit before routing', async () => {
    const nameSearchSpy = vi.spyOn(service as any, 'searchFileNames').mockResolvedValue([])

    const user = makeUser('3')
    await service.search(user, { content: 'report', fullText: false, limit: 1000 })
    await service.search(user, { content: 'report', fullText: false, limit: 0 })
    await service.search(user, { content: 'report', fullText: false } as any)

    expect(nameSearchSpy.mock.calls.map(([, , , , limit]) => limit)).toEqual([100, 1, 100])
  })

  it.each([
    { permission: USER_PERMISSION.PERSONAL_SPACE, userIds: ['3'], spaceIds: [], shareIds: [], indexes: ['user_3'] },
    { permission: USER_PERMISSION.SPACES, userIds: [], spaceIds: ['6'], shareIds: [], indexes: ['space_6'] },
    { permission: USER_PERMISSION.SHARES, userIds: [], spaceIds: [], shareIds: ['8'], indexes: ['share_8'] }
  ])('should limit both search modes to repositories allowed by $permission', async ({ permission, userIds, spaceIds, shareIds, indexes }) => {
    configuration.applications.files.contentIndexing.enabled = true
    const user = makeUser('3', [permission])
    filesParser.allPaths.mockResolvedValue([])
    spacesQueries.enabledSpaceIdentities.mockResolvedValue([{ id: '6', alias: 'reports', name: 'Reports' }])
    sharesQueries.enabledShareIdentities.mockResolvedValue([{ id: '8', alias: 'shared', name: 'Shared' }])

    await service.search(user, { content: 'report', fullText: false, limit: 5 })
    await service.search(user, { content: 'report', fullText: true, limit: 5 })

    expect(filesParser.allPaths).toHaveBeenCalledExactlyOnceWith(userIds, spaceIds, shareIds)
    expect(filesIndexer.existingIndexes).toHaveBeenCalledExactlyOnceWith(indexes)
    expect(spacesQueries.enabledSpaceIdentities).toHaveBeenCalledTimes(spaceIds.length ? 2 : 0)
    expect(sharesQueries.enabledShareIdentities).toHaveBeenCalledTimes(shareIds.length ? 2 : 0)
  })

  it.each([false, true])('should return no results without a searchable repository (full text: %s)', async (fullText) => {
    configuration.applications.files.contentIndexing.enabled = true

    await expect(service.search(makeUser('3', []), { content: 'report', fullText, limit: 5 })).resolves.toEqual([])

    expect(filesParser.allPaths).not.toHaveBeenCalled()
    expect(filesIndexer.existingIndexes).not.toHaveBeenCalled()
  })

  it('should return empty results when no full-text index exists', async () => {
    filesIndexer.existingIndexes.mockResolvedValueOnce([])

    const result = await (service as any).searchFullText('5', ['1'], ['9007199254740993'], 'invoice', 10)

    expect(filesIndexer.existingIndexes).toHaveBeenCalledWith([
      `user_${5}`,
      `${FILE_REPOSITORY.SPACE}_1`,
      `${FILE_REPOSITORY.SHARE}_9007199254740993`
    ])
    expect(filesIndexer.searchRecords).not.toHaveBeenCalled()
    expect(result).toEqual([])
  })

  it('should map invalid regex full-text errors to a bad request syntax error', async () => {
    filesIndexer.existingIndexes.mockResolvedValueOnce(['user_5'])
    filesIndexer.searchRecords.mockRejectedValueOnce(new Error('Invalid regular expression: /[/'))

    const error = await (service as any).searchFullText('5', [], [], '[', 5).catch((e: HttpException) => e)

    expect(error).toBeInstanceOf(HttpException)
    expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST)
    expect(error.message).toBe('SyntaxError (check special characters)')
  })

  it('should keep storage error details in logs but not in the HTTP error', async () => {
    const storageError = new Error('Failed query: SELECT private_data')
    const loggerSpy = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)
    filesIndexer.existingIndexes.mockResolvedValueOnce(['user_5'])
    filesIndexer.searchRecords.mockRejectedValueOnce(storageError)

    const error = await (service as any).searchFullText('5', [], [], 'report', 5).catch((e: HttpException) => e)

    expect(loggerSpy).toHaveBeenCalledWith(expect.objectContaining({ err: storageError }))
    expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST)
    expect(error.message).toBe('Unable to perform full-text search')
    expect(error.message).not.toContain('private_data')
  })

  it('should stop filename search when the limit is reached', async () => {
    filesParser.allPaths.mockResolvedValue([
      {
        id: '5',
        type: FILE_REPOSITORY.USER,
        paths: [
          { realPath: '/root/file-a.txt', pathPrefix: 'files/personal', isDir: false },
          { realPath: '/root/dir', pathPrefix: 'files/personal', isDir: true }
        ]
      }
    ])
    vi.spyOn(service as any, 'analyzeFile').mockResolvedValue(fileContent('file-a.txt'))
    vi.spyOn(service as any, 'parseFileNames').mockReturnValue(
      (async function* () {
        yield fileContent('from-dir-1.txt')
        yield fileContent('from-dir-2.txt')
      })()
    )

    const result = await (service as any).searchFileNames('5', [], [], 'file', 2)

    expect(result).toHaveLength(2)
    expect(result[0].name).toBe('file-a.txt')
    expect(result[1].name).toBe('from-dir-1.txt')
  })

  it('should ignore parse errors in parseFileNames', async () => {
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(new Error('EACCES'))
    const result: any[] = []

    for await (const item of (service as any).parseFileNames('/forbidden', 'files/personal', /^\/?forbidden\/?/, /a/i)) {
      result.push(item)
    }

    expect(result).toEqual([])
  })

  it('should analyze a matching file and return its metadata', async () => {
    vi.spyOn(fs, 'stat').mockResolvedValueOnce({
      ino: 9_007_199_254_740_993n,
      size: 512n,
      mtimeNs: 1_704_164_645_000_750_000n,
      birthtimeNs: 0n,
      isDirectory: () => false
    } as any)

    const result = await (service as any).analyzeFile('/base/docs/readme.txt', 'files/personal', /^\/?base\/?/, /readme/i)

    expect(result).toEqual({
      path: 'files/personal/docs',
      name: 'readme.txt',
      mime: 'text-plain',
      size: 512,
      mtime: new Date('2024-01-02T03:04:05.001Z').getTime()
    })
  })

  it('should return null for analyzeFile when terms do not match', async () => {
    const statSpy = vi.spyOn(fs, 'stat')

    const result = await (service as any).analyzeFile('/base/docs/readme.txt', 'files/personal', /^\/?base\/?/, /invoice/i)

    expect(result).toBeNull()
    expect(statSpy).not.toHaveBeenCalled()
  })
})
