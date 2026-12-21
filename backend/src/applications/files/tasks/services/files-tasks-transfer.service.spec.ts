import fs, { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as filesUtils from '../../core/utils/files.js'
import * as spacesPathUtils from '../../../spaces/utils/paths.js'
import { FILE_OPERATION } from '../../core/constants/operations.js'
import { FilesTasksTransfer } from './files-tasks-transfer.service.js'
import { SourceCleanupError } from '../../core/models/file-error.js'

describe(FilesTasksTransfer.name, () => {
  const cacheKey = 'ftask-7-task-id'
  const taskId = 'task-id'
  const userId = '7'
  let service: FilesTasksTransfer
  let tmpDir: string
  let srcPath: string
  let dstPath: string
  let stagingDir: string

  beforeEach(async () => {
    service = new FilesTasksTransfer()
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'file-tasks-'))
    srcPath = path.join(tmpDir, 'source.txt')
    dstPath = path.join(tmpDir, 'destination.txt')
    stagingDir = path.join(tmpDir, 'tasks')
    vi.spyOn(spacesPathUtils, 'ensureTemporaryRootFromSpace').mockResolvedValue(stagingDir)
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  const copyAbortable = (options: Record<string, any>) =>
    (service as any).copyAbortable(srcPath, dstPath, { executionId: taskId, operation: FILE_OPERATION.COPY, userId, ...options })
  const moveAbortable = (options: Record<string, any>) =>
    (service as any).moveAbortable(srcPath, dstPath, { executionId: taskId, operation: FILE_OPERATION.MOVE, userId, ...options })

  const mockCrossDevice = () => {
    vi.spyOn(fs, 'lstat').mockResolvedValueOnce({ dev: 1n } as any)
    vi.spyOn(fs, 'stat').mockResolvedValueOnce({ dev: 2n } as any)
  }

  it('updates task size and progress through its public copy operation', async () => {
    const content = 'content'
    const srcSpace = {
      realPath: srcPath,
      task: { id: taskId, type: FILE_OPERATION.COPY, cacheKey, props: {} }
    } as any
    const dstSpace = { realPath: dstPath } as any
    await writeFile(srcPath, content)

    await service.copy({ id: '7' } as any, srcSpace, dstSpace, {
      deleteDestination: vi.fn(),
      destinationMode: 'add',
      isDirectory: false,
      overwrite: false,
      recursive: false,
      signal: new AbortController().signal
    })

    expect(srcSpace.task.props).toMatchObject({
      progress: 100,
      size: Buffer.byteLength(content),
      totalSize: Buffer.byteLength(content)
    })
    await expect(readFile(dstPath, 'utf8')).resolves.toBe(content)
  })

  it('ignores internal temporary entries during recursive task copies', async () => {
    srcPath = path.join(tmpDir, 'source')
    dstPath = path.join(tmpDir, 'destination')
    await fs.mkdir(path.join(srcPath, '.sync-in-tmp'), { recursive: true })
    await writeFile(path.join(srcPath, 'report.txt'), 'report')
    await writeFile(path.join(srcPath, '.sync-in.partial'), 'partial')
    await writeFile(path.join(srcPath, '.sync-in-tmp', 'server-user-7-copy-task-id-staging.bin'), 'staging')

    await (service as any).copyEntry(srcPath, dstPath, true, true, new AbortController().signal)

    await expect(readdir(dstPath)).resolves.toEqual(['.sync-in.partial', 'report.txt'])
  })

  it('tracks extracted entries and implicit parent directories', () => {
    const space = {
      task: { cacheKey, props: { progress: 1 } }
    } as any
    const onEntry = service.createExtractionProgressHandler(space)

    onEntry({ path: 'docs/guides/readme.txt', isDirectory: false, size: 7 })
    onEntry({ path: 'docs/images/', isDirectory: true, size: 0 })
    onEntry({ path: 'docs/guides/second.txt', isDirectory: false, size: 5 })
    onEntry({ path: 'docs/guides/readme.txt', isDirectory: false, size: 9 })

    expect(space.task.props).toEqual({
      progress: 1,
      files: 2,
      directories: 3,
      size: 14
    })
  })

  it('publishes a copied file only after the commit hook', async () => {
    const signal = new AbortController().signal
    const temporaryPath = filesUtils.temporaryFilePath(stagingDir, userId, dstPath, FILE_OPERATION.COPY, taskId)
    let transferredBytes = 0
    await writeFile(srcPath, 'content', { mode: 0o400 })
    vi.spyOn(filesUtils, 'tryReflink').mockResolvedValueOnce(false)

    await copyAbortable({
      beforeCommit: async () => {
        await expect(access(dstPath)).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(readFile(temporaryPath, 'utf8')).resolves.toBe('content')
      },
      onTransferStart: vi.fn(),
      onProgress: (bytes: number) => {
        transferredBytes += bytes
      },
      signal,
      stagingDir
    })

    expect(transferredBytes).toBe(Buffer.byteLength('content'))
    expect(path.dirname(temporaryPath)).toBe(stagingDir)
    expect(path.basename(temporaryPath)).toBe(`${filesUtils.temporaryFilePrefix(userId, FILE_OPERATION.COPY, taskId)}destination.txt`)
    await expect(readFile(dstPath, 'utf8')).resolves.toBe('content')
    expect((await fs.stat(dstPath)).mode & 0o777).toBe(0o666 & ~process.umask())
    await expect(access(temporaryPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('updates an existing file without deleting it through the public copy operation', async () => {
    const srcSpace = {
      realPath: srcPath,
      task: { id: taskId, type: FILE_OPERATION.COPY, cacheKey, props: {} }
    } as any
    const dstSpace = { realPath: dstPath } as any
    const deleteDestination = vi.fn()
    await writeFile(srcPath, 'new content')
    await writeFile(dstPath, 'existing content')
    const destinationInode = (await fs.stat(dstPath)).ino
    const temporaryPath = filesUtils.temporaryFilePath(stagingDir, userId, dstPath, FILE_OPERATION.COPY, taskId)
    const overwriteFile = vi.fn(async (write: () => Promise<void>) => {
      await expect(readFile(temporaryPath, 'utf8')).resolves.toBe('new content')
      await expect(readFile(dstPath, 'utf8')).resolves.toBe('existing content')
      await write()
    })

    await service.copy({ id: userId } as any, srcSpace, dstSpace, {
      deleteDestination,
      destinationMode: 'update',
      isDirectory: false,
      overwrite: true,
      overwriteFile,
      recursive: false,
      signal: new AbortController().signal
    })

    expect(deleteDestination).not.toHaveBeenCalled()
    expect(overwriteFile).toHaveBeenCalledExactlyOnceWith(expect.any(Function), temporaryPath)
    await expect(readFile(dstPath, 'utf8')).resolves.toBe('new content')
    await expect(fs.stat(dstPath)).resolves.toMatchObject({ ino: destinationInode })
  })

  it('keeps an existing file when a staged update fails before publication', async () => {
    const error = new Error('commit rejected')
    await writeFile(srcPath, 'new content')
    await writeFile(dstPath, 'existing content')

    await expect(
      copyAbortable({
        beforeCommit: async () => {
          throw error
        },
        destinationMode: 'update',
        overwrite: true,
        signal: new AbortController().signal,
        stagingDir
      })
    ).rejects.toBe(error)

    await expect(readFile(dstPath, 'utf8')).resolves.toBe('existing content')
    await expect(readdir(stagingDir)).resolves.toEqual([])
  })

  it('does not delete an existing file when staged publication fails', async () => {
    const error = new Error('publication failed')
    await writeFile(srcPath, 'new content')
    await writeFile(dstPath, 'existing content')
    vi.spyOn(filesUtils, 'copyFileContentToExisting').mockRejectedValueOnce(error)

    await expect(
      copyAbortable({
        destinationMode: 'update',
        overwrite: true,
        signal: new AbortController().signal,
        stagingDir
      })
    ).rejects.toBe(error)

    await expect(readFile(dstPath, 'utf8')).resolves.toBe('existing content')
    await expect(readdir(stagingDir)).resolves.toEqual([])
  })

  it('cleans the temporary destination when copy is cancelled', async () => {
    const controller = new AbortController()
    await writeFile(srcPath, 'content')
    controller.abort()

    await expect(copyAbortable({ signal: controller.signal, stagingDir })).rejects.toMatchObject({ name: 'AbortError' })

    await expect(access(dstPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readdir(stagingDir)).resolves.toEqual([])
  })

  it('copies directly to a destination on another device', async () => {
    const signal = new AbortController().signal
    let transferStarted = false
    let destinationPrepared = false
    await writeFile(srcPath, 'content')
    mockCrossDevice()

    await copyAbortable({
      beforeCommit: async () => {
        destinationPrepared = true
      },
      onTransferStart: () => {
        expect(destinationPrepared).toBe(true)
        transferStarted = true
      },
      signal,
      stagingDir
    })

    expect(transferStarted).toBe(true)
    await expect(readFile(dstPath, 'utf8')).resolves.toBe('content')
    await expect(readdir(stagingDir)).resolves.toEqual([])
  })

  it('keeps an existing direct-copy destination when overwrite is rejected', async () => {
    const signal = new AbortController().signal
    await writeFile(srcPath, 'new content')
    await writeFile(dstPath, 'existing content')
    mockCrossDevice()

    await expect(copyAbortable({ signal, stagingDir })).rejects.toMatchObject({ code: 'EEXIST' })

    await expect(readFile(dstPath, 'utf8')).resolves.toBe('existing content')
  })

  it('does not prepare a direct-copy destination when already cancelled', async () => {
    const controller = new AbortController()
    const beforeCommit = vi.fn()
    await writeFile(srcPath, 'new content')
    await writeFile(dstPath, 'existing content')
    await fs.mkdir(stagingDir)
    controller.abort()
    mockCrossDevice()

    await expect(copyAbortable({ beforeCommit, overwrite: true, signal: controller.signal, stagingDir })).rejects.toMatchObject({
      name: 'AbortError'
    })

    expect(beforeCommit).not.toHaveBeenCalled()
    await expect(readFile(dstPath, 'utf8')).resolves.toBe('existing content')
  })

  it('preserves a direct-copy error when destination cleanup also fails', async () => {
    const signal = new AbortController().signal
    const transferError = Object.assign(new Error('transfer failed'), { code: 'EIO' })
    await fs.mkdir(stagingDir)
    vi.spyOn(fs, 'lstat').mockImplementation(async (rPath) => {
      if (rPath === stagingDir) return { dev: 1n } as any
      throw transferError
    })
    vi.spyOn(fs, 'stat').mockResolvedValueOnce({ dev: 2n } as any)
    vi.spyOn(filesUtils, 'removeFiles').mockRejectedValueOnce(new Error('cleanup failed'))

    await expect(copyAbortable({ signal, stagingDir })).rejects.toBe(transferError)
  })

  it('copies then removes the source for a cross-device move', async () => {
    const signal = new AbortController().signal
    await writeFile(srcPath, 'content')
    mockCrossDevice()

    await moveAbortable({ signal, stagingDir })

    await expect(readFile(dstPath, 'utf8')).resolves.toBe('content')
    await expect(access(srcPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readdir(stagingDir)).resolves.toEqual([])
  })

  it('keeps same-mount moves atomic without initializing streamed progress', async () => {
    const signal = new AbortController().signal
    const beforeTransfer = vi.fn()
    await writeFile(srcPath, 'content')

    await moveAbortable({ beforeTransfer, signal, stagingDir })

    expect(beforeTransfer).not.toHaveBeenCalled()
    await expect(readFile(dstPath, 'utf8')).resolves.toBe('content')
    await expect(access(srcPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('falls back to instrumented copies when rename reports EXDEV despite device hints', async () => {
    const signal = new AbortController().signal
    const beforeCommit = vi.fn()
    const beforeTransfer = vi.fn()
    const observeCopy = vi.fn()
    const content = 'content'
    const temporaryPath = filesUtils.temporaryFilePath(stagingDir, userId, dstPath, FILE_OPERATION.MOVE, taskId)
    let transferredBytes = 0
    await writeFile(srcPath, content)
    const renameSpy = vi
      .spyOn(fs, 'rename')
      .mockRejectedValueOnce(Object.assign(new Error('cross-mount move'), { code: 'EXDEV' }))
      .mockRejectedValueOnce(Object.assign(new Error('cross-mount staging'), { code: 'EXDEV' }))

    await moveAbortable({
      beforeCommit,
      beforeTransfer,
      observeCopy,
      onProgress: (bytes: number) => {
        transferredBytes += bytes
      },
      signal,
      stagingDir
    })

    expect(beforeCommit).toHaveBeenCalledOnce()
    expect(beforeTransfer).toHaveBeenCalledOnce()
    expect(transferredBytes).toBe(Buffer.byteLength(content))
    expect(renameSpy).toHaveBeenNthCalledWith(1, srcPath, dstPath)
    expect(renameSpy).toHaveBeenNthCalledWith(2, temporaryPath, dstPath)
    expect(observeCopy.mock.calls).toEqual([[temporaryPath], [dstPath]])
    await expect(readFile(dstPath, 'utf8')).resolves.toBe(content)
    await expect(access(srcPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readdir(stagingDir)).resolves.toEqual([])
  })

  it('reports source cleanup failure after keeping the published destination', async () => {
    const signal = new AbortController().signal
    const error = new Error('source cleanup failed')
    await writeFile(srcPath, 'content')
    mockCrossDevice()
    vi.spyOn(filesUtils, 'removeFiles').mockRejectedValueOnce(error)

    const cleanupError = await moveAbortable({ signal, stagingDir })

    expect(cleanupError).toBeInstanceOf(SourceCleanupError)
    expect(cleanupError).toMatchObject({
      cause: error,
      dstPath,
      message: 'Destination was published but the source could not be removed',
      name: SourceCleanupError.name,
      srcPath
    })
    await expect(readFile(srcPath, 'utf8')).resolves.toBe('content')
    await expect(readFile(dstPath, 'utf8')).resolves.toBe('content')
  })
})
