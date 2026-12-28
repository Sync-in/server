import { Test, TestingModule } from '@nestjs/testing'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { escapePath } from '../../../../common/functions.js'
import { DB_CHARSET, DB_PATH_COLLATION, DB_TOKEN_PROVIDER } from '../../../../infrastructure/database/constants.js'
import { FILE_REPOSITORY } from '../../core/constants/operations.js'
import { FilesManager } from '../../core/services/files-manager.service.js'
import { FilesQueries } from '../../core/services/files-queries.service.js'
import * as filesUtils from '../../core/utils/files.js'
import { FilesVersions } from '../../versions/services/files-versions.service.js'
import { FileTrash } from '../schemas/file-trash.interface.js'
import { createTableFilesTrash } from '../schemas/files-trash.schema.js'
import { FilesTrashRetention } from './files-trash-retention.service.js'
import { Mock } from 'vitest'

describe(FilesTrashRetention.name, () => {
  let module: TestingModule
  let service: FilesTrashRetention
  let db: { execute: Mock }
  let filesVersions: { removeWithHistory: Mock<FilesVersions['removeWithHistory']> }
  let filesManager: { deletePermanentFileRecords: Mock<FilesManager['deletePermanentFileRecords']> }
  let filesQueries: { selectFileLocations: Mock<FilesQueries['selectFileLocations']> }
  const dialect = new MySqlDialect()

  const asyncGen = <T>(items: T[]) =>
    (async function* () {
      for (const item of items) {
        yield item
      }
    })()

  const fileTrash = (id: string, overrides: Partial<FileTrash> = {}): FileTrash => ({
    id,
    path: `file-${id}.txt`,
    isDir: false,
    ...overrides
  })

  const trashContext = (trashPath: string) => ({
    tableName: 'files_trash_user_1',
    regexBasePath: new RegExp(`^/?${escapePath(trashPath)}/?`)
  })

  const collectParsedRecords = async (trashPath: string): Promise<FileTrash[]> => {
    const records: FileTrash[] = []
    for await (const record of (service as any).parseFiles(trashPath, trashContext(trashPath))) {
      records.push(record)
    }
    return records
  }

  const mockTrashPath = (files: FileTrash[] = [], type: FILE_REPOSITORY.USER | FILE_REPOSITORY.SPACE = FILE_REPOSITORY.USER, retentionDays = 30) => {
    const repository = type === FILE_REPOSITORY.USER ? { id: '9', type } : { id: '9007199254740993', type }
    vi.spyOn(service as any, 'allPaths').mockResolvedValueOnce([{ ...repository, realPath: '/trash', retentionDays }])
    vi.spyOn(service as any, 'createTable').mockResolvedValueOnce(true)
    vi.spyOn(service as any, 'parseFiles').mockReturnValueOnce(asyncGen(files))
  }

  beforeEach(async () => {
    db = { execute: vi.fn() }
    filesVersions = { removeWithHistory: vi.fn<FilesVersions['removeWithHistory']>(async (_target, remove) => remove()) }
    filesManager = {
      deletePermanentFileRecords: vi.fn<FilesManager['deletePermanentFileRecords']>(async (_dbFile, _isDir, removeFile) => removeFile?.())
    }
    filesQueries = { selectFileLocations: vi.fn<FilesQueries['selectFileLocations']>().mockResolvedValue([]) }

    module = await Test.createTestingModule({
      providers: [
        FilesTrashRetention,
        { provide: DB_TOKEN_PROVIDER, useValue: db },
        { provide: FilesVersions, useValue: filesVersions },
        { provide: FilesManager, useValue: filesManager },
        { provide: FilesQueries, useValue: filesQueries }
      ]
    }).compile()

    module.useLogger(['fatal'])
    service = module.get<FilesTrashRetention>(FilesTrashRetention)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
    await module.close()
  })

  it('should create trash tables with a seen run id column', () => {
    const schema = dialect.sqlToQuery(createTableFilesTrash('files_trash_user_1')).sql

    expect(schema).toContain('deletedAt date')
    expect(schema).toContain('INDEX is_dir_deleted_at (isDir, deletedAt)')
    expect(schema).toContain('seen_run_id varchar(64)')
    expect(schema).toContain('INDEX seen_run_id (seen_run_id)')
  })

  it('should use the shared NO PAD collation as the default for the whole trash table', () => {
    const schema = dialect.sqlToQuery(createTableFilesTrash('files_trash_user_1')).sql

    expect(schema).toContain('path    varchar(4096) NOT NULL')
    expect(schema).not.toContain('path    varchar(4096) CHARACTER SET')
    expect(schema).toContain('INDEX path_prefix (path(768))')
    expect(schema).toContain(`CHARACTER SET ${DB_CHARSET}`)
    expect(schema).toContain(`COLLATE ${DB_PATH_COLLATION};`)
    expect(schema).not.toContain('utf8mb4_general_ci')
    expect(schema.split(DB_PATH_COLLATION)).toHaveLength(2)
  })

  it('should escape trash table names as identifiers', () => {
    const tableName = 'files_trash_user_1`; DROP TABLE users; --'

    const query = dialect.sqlToQuery(createTableFilesTrash(tableName))

    expect(query.sql).toContain('CREATE TABLE IF NOT EXISTS `files_trash_user_1``; DROP TABLE users; --`')
  })

  it('should process trash files by batches of 1000 and delete unseen records', async () => {
    const files = Array.from({ length: 1001 }, (_, i) => fileTrash(String(i + 1)))
    mockTrashPath(files)
    const indexTrashBatchSpy = vi.spyOn(service as any, 'indexTrashBatch').mockResolvedValue({ indexedRecords: 0, errorRecords: 0 })
    const deleteUnseenRecordsSpy = vi.spyOn(service as any, 'deleteUnseenRecords').mockResolvedValueOnce(2)
    const cleanupExpiredRecordsSpy = vi.spyOn(service as any, 'cleanupExpiredRecords').mockResolvedValueOnce({ deletedRecords: 3, errorRecords: 0 })

    await service.indexAndCleanTrash()

    expect(indexTrashBatchSpy).toHaveBeenCalledTimes(2)
    expect(indexTrashBatchSpy.mock.calls[0][2]).toHaveLength(1000)
    expect(indexTrashBatchSpy.mock.calls[1][2]).toHaveLength(1)
    expect(deleteUnseenRecordsSpy).toHaveBeenCalledWith('files_trash_user_9', expect.any(String))
    expect(cleanupExpiredRecordsSpy).toHaveBeenCalledWith('files_trash_user_9', {
      id: '9',
      type: FILE_REPOSITORY.USER,
      realPath: '/trash',
      retentionDays: 30
    })
  })

  it('should use the trash retention attached to each repository path', async () => {
    mockTrashPath([fileTrash('1')], FILE_REPOSITORY.SPACE, 14)
    vi.spyOn(service as any, 'indexTrashBatch').mockResolvedValueOnce({ indexedRecords: 1, errorRecords: 0 })
    vi.spyOn(service as any, 'deleteUnseenRecords').mockResolvedValueOnce(0)
    const cleanupExpiredRecordsSpy = vi.spyOn(service as any, 'cleanupExpiredRecords').mockResolvedValueOnce({ deletedRecords: 0, errorRecords: 0 })

    await service.indexAndCleanTrash()

    expect(cleanupExpiredRecordsSpy).toHaveBeenCalledWith('files_trash_space_9007199254740993', {
      id: '9007199254740993',
      type: FILE_REPOSITORY.SPACE,
      realPath: '/trash',
      retentionDays: 14
    })
  })

  it('should skip expired cleanup when unseen records cannot be deleted', async () => {
    mockTrashPath([fileTrash('1')])
    vi.spyOn(service as any, 'indexTrashBatch').mockResolvedValueOnce({ indexedRecords: 1, errorRecords: 0 })
    vi.spyOn(service as any, 'deleteUnseenRecords').mockResolvedValueOnce(null)
    const cleanupExpiredRecordsSpy = vi.spyOn(service as any, 'cleanupExpiredRecords')

    await service.indexAndCleanTrash()

    expect(cleanupExpiredRecordsSpy).not.toHaveBeenCalled()
  })

  it('should index symlinks with their own inode without following them', async () => {
    const trashPath = await fs.mkdtemp(path.join(os.tmpdir(), 'trash-retention-'))
    try {
      await fs.mkdir(path.join(trashPath, 'empty-dir'))
      await fs.mkdir(path.join(trashPath, 'nested-dir'))
      await fs.writeFile(path.join(trashPath, 'nested-dir', 'file.txt'), 'content')
      await fs.symlink('nested-dir', path.join(trashPath, 'directory-link'), 'dir')
      await fs.symlink('missing.txt', path.join(trashPath, 'dangling-link'), 'file')
      const targetStats = await fs.stat(path.join(trashPath, 'nested-dir'), { bigint: true })
      const linkStats = await fs.lstat(path.join(trashPath, 'directory-link'), { bigint: true })
      const danglingStats = await fs.lstat(path.join(trashPath, 'dangling-link'), { bigint: true })
      const records = await collectParsedRecords(trashPath)

      expect(records).toHaveLength(5)
      expect(records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'empty-dir', isDir: true }),
          expect.objectContaining({ path: 'nested-dir', id: BigInt.asUintN(64, targetStats.ino).toString(), isDir: true }),
          expect.objectContaining({ path: 'nested-dir/file.txt', isDir: false }),
          expect.objectContaining({ path: 'directory-link', id: BigInt.asUintN(64, linkStats.ino).toString(), isDir: false }),
          expect.objectContaining({ path: 'dangling-link', id: BigInt.asUintN(64, danglingStats.ino).toString(), isDir: false })
        ])
      )
    } finally {
      await fs.rm(trashPath, { recursive: true, force: true })
    }
  })

  it('should insert changed records and mark unchanged records seen inside a batch', async () => {
    const runId = 'run-1'
    const unchangedId = '9007199254740993'
    const changedId = '9007199254740992'
    db.execute.mockResolvedValueOnce([
      [
        { id: unchangedId, path: `file-${unchangedId}.txt`, isDir: false },
        { id: changedId, path: 'old.txt', isDir: false }
      ]
    ])
    const insertRecordSpy = vi
      .spyOn(service as any, 'insertRecord')
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    const markRecordsSeenSpy = vi.spyOn(service as any, 'markRecordsSeen').mockResolvedValueOnce(true)

    await expect(
      (service as any).indexTrashBatch('files_trash_user_1', runId, [fileTrash(unchangedId), fileTrash(changedId), fileTrash('3')])
    ).resolves.toEqual({ indexedRecords: 2, errorRecords: 1 })

    expect(dialect.sqlToQuery(db.execute.mock.calls[0][0]).params).toEqual([9007199254740993n, 9007199254740992n, 3n])
    expect(insertRecordSpy).toHaveBeenCalledTimes(2)
    expect(insertRecordSpy).toHaveBeenCalledWith('files_trash_user_1', expect.objectContaining({ id: changedId }), runId)
    expect(insertRecordSpy).toHaveBeenCalledWith('files_trash_user_1', expect.objectContaining({ id: '3' }), runId)
    expect(markRecordsSeenSpy).toHaveBeenCalledWith('files_trash_user_1', [unchangedId], runId)
  })

  it('should reset deletedAt when an existing record metadata changes', async () => {
    db.execute.mockResolvedValueOnce([{ affectedRows: 1 }])

    await expect((service as any).insertRecord('files_trash_user_1', fileTrash('18446744073709551615'), 'run-1')).resolves.toBe(true)

    const query = dialect.sqlToQuery(db.execute.mock.calls[0][0])
    expect(query.sql).toContain('ON DUPLICATE KEY UPDATE')
    expect(query.sql).toContain('deletedAt = CURRENT_DATE')
    expect(query.params[0]).toBe('18446744073709551615')
  })

  it('should delete expired records from filesystem and database', async () => {
    const expiredRecords = [fileTrash('1'), fileTrash('2', { path: 'nested' })]
    const getExpiredRecordsSpy = vi
      .spyOn(service as any, 'getExpiredRecords')
      .mockResolvedValueOnce(expiredRecords)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
    vi.spyOn(service as any, 'deleteTrashRecordFile')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
    const deleteRecordsByIdsSpy = vi.spyOn(service as any, 'deleteRecordsByIds').mockResolvedValueOnce(1)

    await expect(
      (service as any).cleanupExpiredRecords('files_trash_user_1', { id: '1', type: FILE_REPOSITORY.USER, realPath: '/trash', retentionDays: 30 })
    ).resolves.toEqual({ deletedRecords: 1, errorRecords: 1 })

    expect(getExpiredRecordsSpy).toHaveBeenCalledTimes(3)
    expect(getExpiredRecordsSpy).toHaveBeenNthCalledWith(1, 'files_trash_user_1', false, 30, [])
    expect(getExpiredRecordsSpy).toHaveBeenNthCalledWith(2, 'files_trash_user_1', false, 30, ['2'])
    expect(getExpiredRecordsSpy).toHaveBeenNthCalledWith(3, 'files_trash_user_1', true, 30, [])
    expect(deleteRecordsByIdsSpy).toHaveBeenCalledWith('files_trash_user_1', ['1'])
  })

  it.each([
    { type: FILE_REPOSITORY.USER, id: '9', scope: { ownerId: '9' } },
    { type: FILE_REPOSITORY.SPACE, id: '9007199254740993', scope: { spaceId: '9007199254740993' } }
  ])('should remove an expired $type trash file within database cleanup and history handling', async ({ type, id, scope }) => {
    const trashPath = await fs.mkdtemp(path.join(os.tmpdir(), 'trash-retention-'))
    const record = fileTrash('1')
    const filePath = path.join(trashPath, record.path)
    try {
      await fs.writeFile(filePath, 'content')
      filesQueries.selectFileLocations.mockResolvedValueOnce([{ id: '42', path: '.', name: record.path }])
      filesVersions.removeWithHistory.mockImplementation(async (_target, remove) => {
        await expect(fs.stat(filePath)).resolves.toBeDefined()
        await remove()
      })

      await expect((service as any).deleteTrashRecordFile({ id, type, realPath: trashPath, retentionDays: 30 }, record)).resolves.toBe(true)
      await expect(fs.stat(filePath)).rejects.toHaveProperty('code', 'ENOENT')
      expect(filesManager.deletePermanentFileRecords).toHaveBeenCalledWith(
        { ...scope, path: record.path, inTrash: true },
        false,
        expect.any(Function),
        ['42']
      )
      expect(filesVersions.removeWithHistory).toHaveBeenCalledWith(
        { dbFile: { ...scope, path: record.path, inTrash: true }, realPath: filePath },
        expect.any(Function)
      )
    } finally {
      await fs.rm(trashPath, { recursive: true, force: true })
    }
  })

  it.each([
    { entry: 'alternate spelling of the same file', isDir: false, otherInode: 7n, nlink: 1n, fileIds: ['42', '43'] },
    { entry: 'distinct hard link', isDir: false, otherInode: 7n, nlink: 2n, fileIds: ['42'] },
    { entry: 'distinct directory', isDir: true, otherInode: 8n, nlink: 2n, fileIds: ['42'] },
    { entry: 'alternate spelling of the same directory', isDir: true, otherInode: 7n, nlink: 2n, fileIds: ['42', '43'] }
  ])('should purge the exact entry and handle a $entry whose name differs in case', async ({ isDir, otherInode, nlink, fileIds }) => {
    const repository = { id: '9', type: FILE_REPOSITORY.USER, realPath: '/trash', retentionDays: 30 }
    const record = fileTrash('7', { path: isDir ? 'reports' : 'report.txt', isDir })
    const otherPath = record.path.toUpperCase()
    const expiredPath = path.join(repository.realPath, record.path)
    const stats = { dev: 1n, ino: 7n, nlink, isDirectory: () => isDir } as NonNullable<Awaited<ReturnType<typeof filesUtils.fileStats>>>
    vi.spyOn(filesUtils, 'fileStats').mockImplementation(async (filePath) => {
      if (filePath === expiredPath) return stats
      if (filePath === path.join(repository.realPath, otherPath)) return { ...stats, ino: otherInode }
      return undefined
    })
    filesQueries.selectFileLocations.mockResolvedValueOnce([
      { id: '42', path: isDir ? record.path : '.', name: isDir ? 'file.txt' : record.path },
      { id: '43', path: isDir ? otherPath : '.', name: isDir ? 'file.txt' : otherPath }
    ])
    const removeFiles = vi.spyOn(filesUtils, 'removeFiles').mockResolvedValue(undefined)

    await expect((service as any).deleteTrashRecordFile(repository, record)).resolves.toBe(true)

    expect(filesManager.deletePermanentFileRecords).toHaveBeenCalledExactlyOnceWith(
      { ownerId: repository.id, path: record.path, inTrash: true },
      isDir,
      expect.any(Function),
      fileIds
    )
    expect(removeFiles).toHaveBeenCalledExactlyOnceWith(expiredPath)
  })

  it('should remove an expired file and its history without database cleanup when no file records match', async () => {
    const repository = { id: '9', type: FILE_REPOSITORY.USER, realPath: '/trash', retentionDays: 30 }
    const record = fileTrash('1')
    const realPath = path.join(repository.realPath, record.path)
    const removeFiles = vi.spyOn(filesUtils, 'removeFiles').mockResolvedValue(undefined)

    await expect((service as any).deleteTrashRecordFile(repository, record)).resolves.toBe(true)

    expect(filesManager.deletePermanentFileRecords).not.toHaveBeenCalled()
    expect(filesVersions.removeWithHistory).toHaveBeenCalledExactlyOnceWith(
      { dbFile: { ownerId: repository.id, path: record.path, inTrash: true }, realPath },
      expect.any(Function)
    )
    expect(removeFiles).toHaveBeenCalledExactlyOnceWith(realPath)
  })

  it('should keep a trash file when automatic database cleanup fails', async () => {
    const trashPath = await fs.mkdtemp(path.join(os.tmpdir(), 'trash-retention-'))
    const repository = { id: '9', type: FILE_REPOSITORY.USER, realPath: trashPath, retentionDays: 30 }
    const record = fileTrash('1')
    const filePath = path.join(trashPath, record.path)
    try {
      await fs.writeFile(filePath, 'content')
      filesQueries.selectFileLocations.mockResolvedValueOnce([{ id: '42', path: '.', name: record.path }])
      filesManager.deletePermanentFileRecords.mockRejectedValueOnce(new Error('database unavailable'))

      await expect((service as any).deleteTrashRecordFile(repository, record)).resolves.toBe(false)
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('content')
    } finally {
      await fs.rm(trashPath, { recursive: true, force: true })
    }
  })

  it('should only query expired directories without indexed descendants', async () => {
    const record = fileTrash('9007199254740993', { path: 'expired', isDir: true, deletedAt: new Date('2026-01-01T00:00:00.000Z') })
    db.execute.mockResolvedValueOnce([[record]])

    await expect((service as any).getExpiredRecords('files_trash_user_1', true, 30, ['9007199254740992'])).resolves.toEqual([record])

    const query = dialect.sqlToQuery(db.execute.mock.calls[0][0])
    expect(query.params).toContain(9007199254740992n)
    expect(query.sql).toContain('NOT EXISTS')
    expect(query.sql).toContain('FROM `files_trash_user_1` AS child')
    expect(query.sql).toContain('child.path LIKE CONCAT')
    expect(query.sql).toContain("ESCAPE '='")
    expect(query.sql).toContain('ORDER BY trash_record.deletedAt, trash_record.id')
  })

  it('should resolve trash record paths inside the trash root only', () => {
    expect((service as any).resolveTrashRecordPath('/trash', fileTrash('1', { path: 'root.txt' }))).toBe('/trash/root.txt')
    expect((service as any).resolveTrashRecordPath('/trash', fileTrash('1', { path: 'nested/old.txt' }))).toBe('/trash/nested/old.txt')
    expect(() => (service as any).resolveTrashRecordPath('/trash', fileTrash('2', { path: '../outside.txt' }))).toThrow('outside trash path')
  })
})
