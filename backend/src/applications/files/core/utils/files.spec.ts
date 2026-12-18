import { HttpStatus } from '@nestjs/common'
import type { BigIntStats } from 'node:fs'
import fs, { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { DestinationChangedError, FileError, SourceCleanupError } from '../models/file-error.js'
import { storageQuotaExceededError } from './errors.js'
import {
  copyFileContentToExisting,
  copyFiles,
  createEmptyFile,
  createSizeLimiter,
  getMimeType,
  getProps,
  isCrossDevice,
  isInternalStorageEntry,
  isInternalStoragePath,
  isPathInside,
  moveFiles,
  moveFilesWithCleanup,
  publishStagedUpload,
  sanitizeName,
  serverTemporaryEntryPrefix,
  serverTemporaryEntryUserId,
  temporaryFileName,
  temporaryFilePath,
  temporaryFilePrefix,
  touchFile,
  truncateExistingFile,
  tryReflink,
  uniqueDatedFilePath,
  uniqueFilePathFromDir,
  writeFromStream,
  writeFromStreamAndChecksum,
  writeUploadFromStream,
  writeUploadFromStreamAndChecksum
} from './files.js'
import { FILE_ERROR } from '../constants/errors.js'
import { UploadStreamLimiter } from './upload-file.js'

describe(touchFile.name, () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'touch-file-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('sets the given timestamp, including the Unix epoch', async () => {
    const filePath = path.join(tmpDir, 'file.txt')
    await writeFile(filePath, 'content')

    await touchFile(filePath, 1_700_000_000)
    expect((await stat(filePath)).mtimeMs).toBe(1_700_000_000_000)

    await touchFile(filePath, 0)
    expect((await stat(filePath)).mtimeMs).toBe(0)
  })
})

describe(copyFiles.name, () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'copy-files-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('does not overwrite a destination that appears during a create operation', async () => {
    const srcPath = path.join(tmpDir, 'source.txt')
    const dstPath = path.join(tmpDir, 'destination.txt')
    await writeFile(srcPath, 'source content')
    await writeFile(dstPath, 'destination content')

    await expect(copyFiles(srcPath, dstPath, false, false)).rejects.toMatchObject({ code: expect.stringMatching(/EEXIST$/) })

    await expect(readFile(dstPath, 'utf8')).resolves.toBe('destination content')
  })
})

describe('exclusive file creation and existing-file updates', () => {
  let tmpDir: string
  let srcPath: string
  let dstPath: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'file-write-intent-'))
    srcPath = path.join(tmpDir, 'source.txt')
    dstPath = path.join(tmpDir, 'destination.txt')
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('does not truncate a destination that appears before exclusive creation', async () => {
    await writeFile(dstPath, 'existing content')

    await expect(createEmptyFile(dstPath)).rejects.toMatchObject({ code: 'EEXIST' })

    await expect(readFile(dstPath, 'utf8')).resolves.toBe('existing content')
  })

  it('truncates an existing file without replacing its inode', async () => {
    await writeFile(dstPath, 'existing content')
    const inode = (await stat(dstPath)).ino

    await truncateExistingFile(dstPath)

    await expect(readFile(dstPath, 'utf8')).resolves.toBe('')
    await expect(stat(dstPath)).resolves.toMatchObject({ ino: inode })
  })

  it('does not create a missing file while attempting an existing-file update', async () => {
    await writeFile(srcPath, 'new content')

    await expect(copyFileContentToExisting(srcPath, dstPath)).rejects.toBeInstanceOf(DestinationChangedError)

    await expect(access(dstPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not truncate the destination when the transfer is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await writeFile(srcPath, 'new content')
    await writeFile(dstPath, 'existing content')

    await expect(copyFileContentToExisting(srcPath, dstPath, true, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })

    await expect(readFile(dstPath, 'utf8')).resolves.toBe('existing content')
  })

  it('updates content while preserving the destination inode and mode', async () => {
    await writeFile(srcPath, 'new content', { mode: 0o400 })
    await writeFile(dstPath, 'existing content', { mode: 0o600 })
    const destinationStats = await stat(dstPath)
    const openSpy = vi.spyOn(fs, 'open')

    await copyFileContentToExisting(srcPath, dstPath)

    expect(openSpy).toHaveBeenCalledWith(dstPath, 'r+')
    openSpy.mockRestore()
    await expect(readFile(dstPath, 'utf8')).resolves.toBe('new content')
    await expect(stat(dstPath)).resolves.toMatchObject({ ino: destinationStats.ino, mode: destinationStats.mode })
  })
})

describe(createSizeLimiter.name, () => {
  it('rejects the call that makes the cumulative size exceed the limit', () => {
    const checkSize = createSizeLimiter(5, storageQuotaExceededError)

    expect(() => checkSize(3)).not.toThrow()
    expect(() => checkSize(2)).not.toThrow()
    let sizeError: unknown
    try {
      checkSize(1)
    } catch (error) {
      sizeError = error
    }
    expect(sizeError).toMatchObject({
      httpCode: HttpStatus.INSUFFICIENT_STORAGE,
      message: FILE_ERROR.STORAGE_QUOTA_EXCEEDED,
      name: FileError.name
    })
  })
})

describe(isPathInside.name, () => {
  const basePath = path.join(path.sep, 'tmp', 'output')

  it('accepts only paths inside the base path', () => {
    expect(isPathInside(basePath, path.join(basePath, 'safe', 'file.txt'))).toBe(true)
    expect(isPathInside(basePath, basePath)).toBe(false)
    expect(isPathInside(basePath, basePath, true)).toBe(true)
    expect(isPathInside(path.parse(basePath).root, path.parse(basePath).root)).toBe(false)
    expect(isPathInside(basePath, path.join(basePath, '..', 'zip-slip-proof.txt'))).toBe(false)
    expect(isPathInside(basePath, path.join(path.sep, 'tmp', 'output-evil', 'file.txt'))).toBe(false)
  })
})

describe(isInternalStoragePath.name, () => {
  it('checks path segments relative to the exposed repository root', () => {
    const basePath = path.join(path.sep, 'data', 'users', '.sync-in.user')

    expect(isInternalStoragePath(basePath, path.join(basePath, 'documents', '.sync-in-tmp', 'server-user-42-upload-task-file'))).toBe(true)
    expect(isInternalStoragePath(basePath, path.join(basePath, 'documents', '.SYNC-IN-TMP', 'server-user-42-upload-task-file'))).toBe(true)
    expect(isInternalStoragePath(basePath, path.join(basePath, 'documents', '.SYNC-IN-VERSIONS', 'revision.json'))).toBe(true)
    expect(isInternalStoragePath(basePath, path.join(basePath, 'documents', '.sync-in.uploading'))).toBe(false)
    expect(isInternalStoragePath(basePath, path.join(basePath, 'documents'))).toBe(false)
  })
})

describe(isInternalStorageEntry.name, () => {
  it('reserves every casing of the storage namespace only', () => {
    expect(isInternalStorageEntry('.sync-in-tmp')).toBe(true)
    expect(isInternalStorageEntry('.SYNC-IN-TMP')).toBe(true)
    expect(isInternalStorageEntry('.SYNC-IN-VERSIONS')).toBe(true)
    expect(isInternalStorageEntry('versions')).toBe(false)
    expect(isInternalStorageEntry('.sync-in.uploading')).toBe(false)
    expect(isInternalStorageEntry('.sync-in-tmp-user')).toBe(false)
  })
})

describe(sanitizeName.name, () => {
  it('removes separators before stripping trailing path segments', () => {
    expect(sanitizeName('./')).toBe('')
    expect(sanitizeName('.\\')).toBe('')
    expect(sanitizeName('folder./')).toBe('folder')
    expect(sanitizeName('archive.tar.gz')).toBe('archive.tar.gz')
  })
})

describe(getMimeType.name, () => {
  it('returns draw.io MIME types for diagrams and workbooks', () => {
    expect(getMimeType('/path/to/diagram.drawio', false)).toBe('application-x-drawio')
    expect(getMimeType('/path/to/diagram.dwb', false)).toBe('application-x-drawio-wb')
  })
})

describe(getProps.name, () => {
  it.each([
    { ino: 9_007_199_254_740_993n, id: '-9007199254740993' },
    { ino: 0n, id: '0' }
  ])('returns file ID $id and rounds dates like numeric stats', async ({ ino, id }) => {
    const statSpy = vi.spyOn(fs, 'stat').mockResolvedValueOnce({
      ino,
      size: 12n,
      birthtimeNs: 500_000_000n,
      mtimeNs: 999_600_000n,
      isDirectory: () => false
    } as BigIntStats)
    try {
      await expect(getProps('/docs/file.txt')).resolves.toMatchObject({
        id,
        size: 12,
        ctime: 500,
        mtime: 1000
      })
      expect(statSpy).toHaveBeenCalledWith('/docs/file.txt', { bigint: true })
    } finally {
      statSpy.mockRestore()
    }
  })
})

describe(isCrossDevice.name, () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('compares the source device with the nearest existing destination parent', async () => {
    vi.spyOn(fs, 'lstat').mockResolvedValueOnce({ dev: 1 } as any)
    const statSpy = vi.spyOn(fs, 'stat').mockResolvedValueOnce({ dev: 2 } as any)
    vi.spyOn(fs, 'access').mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error()).mockResolvedValueOnce(undefined)
    const dstPath = path.join(path.sep, 'missing', 'parent', 'destination.txt')

    await expect(isCrossDevice('/source.txt', dstPath)).resolves.toBe(true)

    expect(statSpy).toHaveBeenCalledWith(path.parse(dstPath).root)
  })
})

describe(publishStagedUpload.name, () => {
  it('keeps the existing file when an overwrite cannot be renamed across filesystems', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'publish-upload-'))
    const staged = path.join(directory, 'staged')
    const destination = path.join(directory, 'destination')
    try {
      await writeFile(staged, 'replacement')
      await writeFile(destination, 'original')
      const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('Cross-device rename'), { code: 'EXDEV' }))
      try {
        await expect(publishStagedUpload(staged, destination, true)).rejects.toMatchObject({ httpCode: HttpStatus.CONFLICT })
        expect(rename).toHaveBeenCalledExactlyOnceWith(staged, destination)
        await expect(readFile(destination, 'utf8')).resolves.toBe('original')
        await expect(readFile(staged, 'utf8')).resolves.toBe('replacement')
      } finally {
        rename.mockRestore()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe(moveFiles.name, () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'move-files-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('publishes a file without keeping the staged source', async () => {
    const source = path.join(tmpDir, 'source.txt')
    const destination = path.join(tmpDir, 'destination.txt')
    await writeFile(source, 'complete')

    await moveFiles(source, destination, false)

    await expect(readFile(destination, 'utf8')).resolves.toBe('complete')
    await expect(fs.access(source)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not replace an existing destination', async () => {
    const source = path.join(tmpDir, 'source.txt')
    const destination = path.join(tmpDir, 'destination.txt')
    await Promise.all([writeFile(source, 'new'), writeFile(destination, 'existing')])

    await expect(moveFiles(source, destination, false)).rejects.toThrow('dest already exists.')

    await expect(readFile(source, 'utf8')).resolves.toBe('new')
    await expect(readFile(destination, 'utf8')).resolves.toBe('existing')
  })

  it('reports a cleanup failure only after publishing a cross-volume destination', async () => {
    const source = path.join(tmpDir, 'source.txt')
    const destination = path.join(tmpDir, 'destination.txt')
    await writeFile(source, 'complete')
    const parentStats = await fs.stat(tmpDir)
    parentStats.dev += 1
    const statParent = vi.spyOn(fs, 'stat').mockResolvedValueOnce(parentStats)
    const cause = new Error('Unable to remove the source')
    const remove = vi.spyOn(fs, 'rm').mockRejectedValueOnce(cause)
    const observeCopy = vi.fn(async (copiedPath: string) => {
      expect(remove).not.toHaveBeenCalled()
      await expect(readFile(copiedPath, 'utf8')).resolves.toBe('complete')
    })
    try {
      const result = await moveFilesWithCleanup(source, destination, false, observeCopy)

      expect(result).toBeInstanceOf(SourceCleanupError)
      expect(result).toMatchObject({ srcPath: source, dstPath: destination, cause })
      expect(observeCopy).toHaveBeenCalledExactlyOnceWith(destination)
      await expect(readFile(destination, 'utf8')).resolves.toBe('complete')
      await expect(readFile(source, 'utf8')).resolves.toBe('complete')
    } finally {
      statParent.mockRestore()
      remove.mockRestore()
    }
  })
})

describe(uniqueFilePathFromDir.name, () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'unique-file-path-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('continues numbering a file past occupied names when requested', async () => {
    const source = path.join(tmpDir, 'report-2.txt')
    await Promise.all([writeFile(source, ''), writeFile(path.join(tmpDir, 'report-3.txt'), '')])

    await expect(uniqueFilePathFromDir(source)).resolves.toBe(path.join(tmpDir, 'report-2-1.txt'))
    await expect(uniqueFilePathFromDir(source, { incrementExistingSuffix: true })).resolves.toBe(path.join(tmpDir, 'report-4.txt'))
  })

  it('continues numbering a directory whose name contains a dot', async () => {
    const source = path.join(tmpDir, 'docs.v1-2')
    await fs.mkdir(source)

    await expect(uniqueFilePathFromDir(source, { isDirectory: true, incrementExistingSuffix: true })).resolves.toBe(path.join(tmpDir, 'docs.v1-3'))
  })
})

describe(uniqueDatedFilePath.name, () => {
  let tmpDir: string

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-16T10:20:30.123Z'))
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'unique-dated-path-'))
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('increments an existing dated file name without changing its extension', async () => {
    const source = path.join(tmpDir, 'report.txt')
    const dated = path.join(tmpDir, 'report-2026.08.16 10-20-30.123.txt')
    const firstCollision = path.join(tmpDir, 'report-2026.08.16 10-20-30.123 (1).txt')
    await Promise.all([writeFile(source, 'source'), writeFile(dated, 'collision'), writeFile(firstCollision, 'collision')])

    await expect(uniqueDatedFilePath(source)).resolves.toEqual({
      isDir: false,
      path: path.join(tmpDir, 'report-2026.08.16 10-20-30.123 (2).txt')
    })
  })

  it('increments an existing dated directory name after its complete name', async () => {
    const source = path.join(tmpDir, 'documents.v1')
    const dated = path.join(tmpDir, 'documents.v1-2026.08.16 10-20-30.123')
    await Promise.all([fs.mkdir(source), fs.mkdir(dated), fs.mkdir(`${dated} (1)`)])

    await expect(uniqueDatedFilePath(source)).resolves.toEqual({
      isDir: true,
      path: `${dated} (2)`
    })
  })

  it('uses the known destination type when the protected trash source has a different type', async () => {
    const protectedDirectory = path.join(tmpDir, 'report.txt')
    await fs.mkdir(protectedDirectory)

    await expect(uniqueDatedFilePath(protectedDirectory, false)).resolves.toEqual({
      isDir: false,
      path: path.join(tmpDir, 'report-2026.08.16 10-20-30.123.txt')
    })
  })
})

describe(writeFromStream.name, () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'write-from-stream-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('writes at the requested offset without appending and accounts each chunk', async () => {
    const filePath = path.join(tmpDir, 'file.txt')
    const accountBytes = vi.fn()
    await writeFile(filePath, 'abc---')

    await writeFromStream(filePath, Readable.from([Buffer.from('de'), Buffer.from('f')]), { start: 3, accountBytes })

    await expect(readFile(filePath, 'utf8')).resolves.toBe('abcdef')
    expect(accountBytes).toHaveBeenNthCalledWith(1, 2)
    expect(accountBytes).toHaveBeenNthCalledWith(2, 1)
  })

  it('propagates a byte accounting error', async () => {
    const filePath = path.join(tmpDir, 'file.txt')

    await expect(
      writeFromStream(filePath, Readable.from([Buffer.from('abcd')]), {
        accountBytes: () => {
          throw storageQuotaExceededError()
        }
      })
    ).rejects.toMatchObject({
      httpCode: HttpStatus.INSUFFICIENT_STORAGE,
      message: FILE_ERROR.STORAGE_QUOTA_EXCEEDED,
      name: FileError.name
    })
  })

  it('aborts a stream when its signal is already aborted', async () => {
    const filePath = path.join(tmpDir, 'file.txt')
    const controller = new AbortController()
    controller.abort()

    await expect(writeFromStream(filePath, Readable.from([Buffer.from('abc')]), { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError'
    })
  })
})

describe(writeFromStreamAndChecksum.name, () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'write-from-stream-checksum-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('propagates a byte accounting error in checksum mode', async () => {
    const filePath = path.join(tmpDir, 'file.txt')

    await expect(
      writeFromStreamAndChecksum(filePath, Readable.from([Buffer.from('abcd')]), 'sha256', {
        accountBytes: () => {
          throw storageQuotaExceededError()
        }
      })
    ).rejects.toMatchObject({
      httpCode: HttpStatus.INSUFFICIENT_STORAGE,
      message: FILE_ERROR.STORAGE_QUOTA_EXCEEDED,
      name: FileError.name
    })
  })
})

describe('upload stream writers', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'write-upload-from-stream-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('uses the limiter offset and reports only accepted chunks', async () => {
    const filePath = path.join(tmpDir, 'file.txt')
    const onProgress = vi.fn()
    const limiter = new UploadStreamLimiter(6).createFileLimiter(3)
    await writeFile(filePath, 'abc')

    await writeUploadFromStream(filePath, Readable.from([Buffer.from('de'), Buffer.from('f')]), { limiter, onProgress })

    await expect(readFile(filePath, 'utf8')).resolves.toBe('abcdef')
    expect(onProgress).toHaveBeenNthCalledWith(1, 2)
    expect(onProgress).toHaveBeenNthCalledWith(2, 1)
  })

  it('does not report a chunk rejected by the limiter', async () => {
    const filePath = path.join(tmpDir, 'file.txt')
    const onProgress = vi.fn()
    const limiter = new UploadStreamLimiter(3).createFileLimiter()

    await expect(writeUploadFromStream(filePath, Readable.from([Buffer.from('abcd')]), { limiter, onProgress })).rejects.toMatchObject({
      httpCode: HttpStatus.PAYLOAD_TOO_LARGE,
      message: FILE_ERROR.MAX_FILE_SIZE_EXCEEDED,
      name: FileError.name
    })
    expect(onProgress).not.toHaveBeenCalled()
  })

  it('does not overwrite an existing file in exclusive mode', async () => {
    const filePath = path.join(tmpDir, 'file.txt')
    const limiter = new UploadStreamLimiter(1024).createFileLimiter()
    await writeFile(filePath, 'existing')

    await expect(writeUploadFromStream(filePath, Readable.from(['replacement']), { exclusive: true, limiter })).rejects.toMatchObject({
      code: 'EEXIST'
    })
    await expect(readFile(filePath, 'utf8')).resolves.toBe('existing')
  })

  it('enforces the limiter in checksum mode', async () => {
    const filePath = path.join(tmpDir, 'file.txt')
    const limiter = new UploadStreamLimiter(3).createFileLimiter()

    await expect(writeUploadFromStreamAndChecksum(filePath, Readable.from([Buffer.from('abcd')]), 'sha256', { limiter })).rejects.toMatchObject({
      httpCode: HttpStatus.PAYLOAD_TOO_LARGE,
      message: FILE_ERROR.MAX_FILE_SIZE_EXCEEDED,
      name: FileError.name
    })
  })
})

describe(temporaryFilePath.name, () => {
  it('uses the operation, execution id and sanitized basename', () => {
    const parentPath = path.join(path.sep, 'storage', '.sync-in-tmp')

    expect(temporaryFilePath(parentPath, '42', '../report.pdf', 'upload', 'task/id')).toBe(
      path.join(parentPath, 'server-user-42-upload-task-id-report.pdf')
    )
    expect(temporaryFilePrefix('42', 'compress', 'task-id')).toBe('server-user-42-compress-task-id-')
  })

  it('keeps generated names within the filesystem byte limit while preserving the extension', () => {
    const name = temporaryFileName('42', `${'é'.repeat(200)}.tar.gz`, 'compress', 'task-id')

    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255)
    expect(name.endsWith('.gz')).toBe(true)
  })
})

describe(serverTemporaryEntryUserId.name, () => {
  it('uses canonical positive user identifiers', () => {
    expect(serverTemporaryEntryPrefix('9007199254740993')).toBe('server-user-9007199254740993-')
    expect(serverTemporaryEntryUserId('server-user-9007199254740993-upload-task-file')).toBe('9007199254740993')
  })

  it.each([
    'desktop-client-download-file',
    'server-user-0-upload-file',
    'server-user-01-upload-file',
    'server-user-18446744073709551616-upload-file'
  ])('rejects an unmanaged or invalid entry: %s', (value) => expect(serverTemporaryEntryUserId(value)).toBeUndefined())

  it.each(['0', '-1', '18446744073709551616'])('rejects an invalid generated user identifier: %s', (userId) => {
    expect(() => serverTemporaryEntryPrefix(userId)).toThrow('Invalid temporary-file user id')
  })
})

describe(tryReflink.name, () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns true when the reflink succeeds', async () => {
    const copySpy = vi.spyOn(fs, 'copyFile').mockResolvedValueOnce(undefined)

    await expect(tryReflink('/src', '/dst')).resolves.toBe(true)
    expect(copySpy).toHaveBeenCalledWith('/src', '/dst', fs.constants.COPYFILE_FICLONE_FORCE)
  })

  it.each(['EOPNOTSUPP', 'EXDEV', 'EPERM'])('returns false on %s so the caller falls back to a regular copy', async (code) => {
    vi.spyOn(fs, 'copyFile').mockRejectedValueOnce(Object.assign(new Error(code), { code }))

    await expect(tryReflink('/src', '/dst')).resolves.toBe(false)
  })

  it('rethrows other errors', async () => {
    vi.spyOn(fs, 'copyFile').mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))

    await expect(tryReflink('/src', '/dst')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
