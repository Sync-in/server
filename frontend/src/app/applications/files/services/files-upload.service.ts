import { HttpClient, HttpContext, HttpErrorResponse, HttpEvent, HttpEventType, HttpResponse, HttpStatusCode } from '@angular/common/http'
import { effect, inject, Injectable } from '@angular/core'
import { FILE_UPLOAD_MULTIPART_MAX_FILES } from '@sync-in-server/backend/src/applications/files/core/constants/files'
import { API_FILES_OPERATION_UPLOAD, API_FILES_OPERATION_UPLOAD_SESSION } from '@sync-in-server/backend/src/applications/files/core/constants/routes'
import { FileTaskStatus } from '@sync-in-server/backend/src/applications/files/tasks/models/file-task'
import type { FileUploadSessionStatus } from '@sync-in-server/backend/src/applications/files/operations/interfaces/file-upload-session.interface'
import { currentTimeStamp, encodeUrl, unicodeCaselessIdentity } from '@sync-in-server/backend/src/common/shared'
import { catchError, Observable, Subscription, throwError, timeout, TimeoutError } from 'rxjs'
import { SKIP_TRANSPORT_RECOVERY } from '../../../auth/auth.constants'
import type { AuthLinkContext } from '../../../auth/interfaces/auth-link.interface'
import { AuthLinkService } from '../../../auth/auth-link.service'
import { linkHttpContext } from '../../../auth/utils/link-session'
import { genRandomUUID, supportUploadDirectory } from '../../../common/utils/functions'
import { LayoutService } from '../../../layout/layout.service'
import { StoreService } from '../../../store/store.service'
import type { FileTaskClient } from '../interfaces/file-task-view.interface'
import type {
  FileUpload,
  FileUploadDestination,
  FileUploadGroup,
  FileUploadMultipartBatch,
  FileUploadTaskRequest
} from '../interfaces/file-upload.interface'
import { FileModel } from '../models/file.model'
import { getUploadRelativePath, getUploadTopLevelName, renameConflictingUploads } from '../utils/file-upload.utils'
import { FilesTasksService } from './files-tasks.service'
import { FilesService } from './files.service'

@Injectable({ providedIn: 'root' })
export class FilesUploadService {
  public supportUploadDirectory = supportUploadDirectory()
  private readonly http = inject(HttpClient)
  private readonly filesService = inject(FilesService)
  private readonly filesTasksService = inject(FilesTasksService)
  private readonly layout = inject(LayoutService)
  private readonly store = inject(StoreService)
  private readonly authLink = inject(AuthLinkService)
  private readonly maxConcurrentUploads = 3
  private readonly sessionRetryCount = 3
  private readonly sessionRetryWaitMilliSeconds = 2000
  private readonly sessionRetryMaxWaitMilliSeconds = 30000
  private readonly sessionCleanupTimeoutMilliSeconds = 10000
  private readonly progressUpdateInterval = 1000
  private readonly progressUpdateTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly progressUpdatedAt = new Map<string, number>()
  private readonly activeUploads = new Set<FileUploadTaskRequest>()
  private queuedUploads: FileUploadTaskRequest[] = []
  private runningUploads = 0

  constructor() {
    effect(() => {
      const taskSession = this.filesTasksService.captureTaskSession()
      // Stop uploads when the account changes or another tab replaces the link session.
      for (const taskReq of this.activeUploads) {
        if (taskReq.destination.taskSession !== taskSession) {
          this.cancelUploadTask(taskReq, true)
        }
      }
    })
  }

  private async addFiles(files: FileUpload[], overwrite: boolean, destination: FileUploadDestination) {
    if (!this.canUseDestination(destination)) return
    const taskReqs: FileUploadTaskRequest[] = []
    const maxChunkSize = this.store.server().files.transfers.maxChunkSize

    for (const [key, data] of this.groupFiles(files, maxChunkSize)) {
      const task = this.filesTasksService.createUploadTask(destination.path, key, data.size)
      const taskReq = this.createUploadTaskRequest(
        task,
        async (uploadTask: FileTaskClient, signal: AbortSignal) => {
          let completedSize = 0
          if (
            !overwrite &&
            !data.multipartBatches.length &&
            data.sessionFiles.some((file) => Boolean(file.relativePath || file.webkitRelativePath))
          ) {
            // File sessions target individual files, so create the top-level directory before uploading a directory containing only large files.
            await this.runHttpRequest(this.filesService.make('directory', key, destination.path, true), signal)
          }
          for (const batch of data.multipartBatches) {
            if (!this.canUseDestination(destination)) throw new Error('Cancelled')
            const uploadUrl = `${API_FILES_OPERATION_UPLOAD}/${encodeUrl(`${destination.path}/${key}`)}`
            await this.runHttpRequest(
              this.uploadFiles(uploadUrl, batch.form, overwrite ? 'put' : 'post', destination.linkContext),
              signal,
              (event: HttpEvent<unknown>) => {
                if (event.type === HttpEventType.UploadProgress) {
                  const loaded = event.total ? Math.round((batch.size * event.loaded) / event.total) : Math.min(batch.size, event.loaded)
                  this.updateChunkProgress(uploadTask, data.size, completedSize, loaded)
                }
              }
            )
            completedSize += batch.size
            this.updateChunkProgress(uploadTask, data.size, completedSize, 0)
          }
          for (const file of data.sessionFiles) {
            await this.uploadFileInChunks(file, destination, overwrite, uploadTask, signal, completedSize, data.size, maxChunkSize)
            completedSize += file.size
          }
        },
        files.length === 1,
        destination
      )
      this.activeUploads.add(taskReq)
      this.filesTasksService.registerUploadCancellation(task, () => this.cancelUploadTask(taskReq))
      taskReqs.unshift(taskReq)
    }
    this.queuedUploads.push(...taskReqs)
    this.drainUploadQueue()
    await Promise.all(taskReqs.map((taskReq: FileUploadTaskRequest) => taskReq.completed))
    if (files.length > 1 && this.canUseDestination(destination)) {
      this.notifyUploadBatch(taskReqs)
    }
  }

  async addFilesWithConflictResolution(files: FileUpload[], destinationFiles: FileModel[], destination = this.captureDestination()): Promise<void> {
    let filesToUpload = files
    let overwrite = false
    const incomingNames = new Set(files.map((file) => unicodeCaselessIdentity(getUploadTopLevelName(file))))
    const exist = destinationFiles.filter((file) => incomingNames.has(unicodeCaselessIdentity(file.name)))
    if (exist.length) {
      const action = await this.filesService.openOverwriteDialog(exist)
      if (action === 'cancel') return
      overwrite = action === 'overwrite'
      if (action === 'skip') {
        const existingNames = new Set(exist.map((file) => unicodeCaselessIdentity(file.name)))
        filesToUpload = files.filter((file) => !existingNames.has(unicodeCaselessIdentity(getUploadTopLevelName(file))))
        if (!filesToUpload.length) return
      }
      if (action === 'keepBoth') {
        filesToUpload = renameConflictingUploads(
          files,
          destinationFiles.map((file) => file.name)
        )
      }
    }
    await this.addFiles(filesToUpload, overwrite, destination)
  }

  onDropFiles(ev: any, destinationFiles: FileModel[]) {
    /*
     Important: dataTransfer.items must be accessed synchronously before any async operation; overwrite is handled after all analyses.
     Parameter `destinationFiles`: files already present in the current drop target.
    */
    const destination = this.captureDestination()
    if (ev.dataTransfer.items && ev.dataTransfer.items[0]?.webkitGetAsEntry) {
      this.webkitReadDataTransfer(ev, destinationFiles, destination)
    } else {
      this.addFilesWithConflictResolution([...ev.dataTransfer.files], destinationFiles, destination).catch(console.error)
    }
  }

  uploadFileContent(file: FileModel, content: string | ArrayBuffer) {
    const url = `${API_FILES_OPERATION_UPLOAD}/${file.encodedPath}`
    const fileName = (file.rootAlias || file.name).normalize()
    const fileContent = new File([content], fileName, { type: file.mime.replace('-', '/') })
    const formData = new FormData()
    formData.append('file', fileContent)
    return this.http.patch<void>(url, formData)
  }

  uploadNewFileContent(directoryPath: string, fileName: string, content: string) {
    const formData = new FormData()
    formData.append('file', new File([new Blob([content])], fileName, { type: 'application/x-drawio' }))
    return this.http.post<void>(`${API_FILES_OPERATION_UPLOAD}/${directoryPath}/${fileName}`, formData)
  }

  private uploadFiles(url: string, form: FormData, method: 'post' | 'put', linkContext: AuthLinkContext | null) {
    return this.http.request(method, url, {
      body: form,
      context: linkHttpContext(linkContext),
      reportUploadProgress: true,
      observe: 'events'
    })
  }

  private async uploadFileInChunks(
    file: FileUpload,
    destination: FileUploadDestination,
    overwrite: boolean,
    task: FileTaskClient,
    signal: AbortSignal,
    completedSize: number,
    totalSize: number,
    chunkSize: number
  ): Promise<void> {
    const uploadId = genRandomUUID()
    const encodedPath = encodeUrl(`${destination.path.replace(/\/$/, '')}/${getUploadRelativePath(file)}`)
    const sessionUrl = `${API_FILES_OPERATION_UPLOAD_SESSION}/${encodeURIComponent(uploadId)}/${encodedPath}`
    // The interceptor uses the captured session to add linkContext and CSRF.
    // This service handles retries for chunks, status checks, and cleanup.
    const context = linkHttpContext(destination.linkContext).set(SKIP_TRANSPORT_RECOVERY, true)
    let offset = 0
    let recoveryAttempts = 0
    let reconcileSession = false
    let sessionCreated = false
    try {
      while (true) {
        if (!this.canUseDestination(destination)) throw new Error('Cancelled')
        if (reconcileSession) {
          try {
            const status = await this.getUploadSessionStatus(sessionUrl, file.size, signal, context)
            // HEAD is authoritative, including after a durability failure rolls the persisted payload back.
            if (status.offset > offset) recoveryAttempts = 0
            offset = status.offset
            sessionCreated = true
            this.updateChunkProgress(task, totalSize, completedSize + offset, 0)
            reconcileSession = false
            if (status.state === 'complete') return
            continue
          } catch (error) {
            if (!sessionCreated && this.isUploadSessionNotFoundError(error)) {
              reconcileSession = false
              continue
            }
            if (signal.aborted || !this.isUploadSessionRetryableError(error)) throw error
            recoveryAttempts = await this.recoverUploadSession(error, recoveryAttempts, signal)
            continue
          }
        }

        const chunkEnd = sessionCreated && offset === file.size ? offset : Math.min(offset + chunkSize, file.size)
        try {
          const status = await this.uploadChunk(
            sessionUrl,
            file,
            offset,
            chunkEnd,
            sessionCreated ? 'patch' : overwrite ? 'put' : 'post',
            task,
            signal,
            completedSize,
            totalSize,
            context
          )
          sessionCreated = true
          if (status.offset !== chunkEnd) throw new Error('Invalid upload offset response')
          offset = status.offset
          recoveryAttempts = 0
          this.updateChunkProgress(task, totalSize, completedSize + offset, 0)
          if (status.state === 'complete') return
        } catch (error) {
          if (signal.aborted || !this.isUploadSessionTransferRecoveryError(error)) throw error
          recoveryAttempts = await this.recoverUploadSession(error, recoveryAttempts, signal)
          reconcileSession = true
          continue
        }
      }
    } catch (error) {
      // An account switch can leave the browser with the wrong cookie for cleanup.
      if (this.canUseDestination(destination)) await this.cleanupUploadSession(sessionUrl, context)
      throw error
    }
  }

  private uploadChunk(
    sessionUrl: string,
    file: FileUpload,
    offset: number,
    chunkEnd: number,
    method: 'patch' | 'post' | 'put',
    task: FileTaskClient,
    signal: AbortSignal,
    completedSize: number,
    totalSize: number,
    context: HttpContext
  ): Promise<FileUploadSessionStatus> {
    return this.runHttpRequest(
      this.http.request<void>(method, sessionUrl, {
        body: file.slice(offset, chunkEnd),
        context,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Upload-Length': String(file.size),
          'Upload-Offset': String(offset)
        },
        observe: 'events',
        reportUploadProgress: true
      }),
      signal,
      (event: HttpEvent<void>) => {
        if (event.type === HttpEventType.UploadProgress) {
          this.updateChunkProgress(task, totalSize, completedSize + offset, event.loaded)
        }
      }
    ).then((event) => {
      if (!(event instanceof HttpResponse)) throw new Error('Invalid upload chunk response')
      return this.parseUploadSessionStatus(event, file.size)
    })
  }

  private async getUploadSessionStatus(
    sessionUrl: string,
    expectedSize: number,
    signal: AbortSignal,
    context: HttpContext
  ): Promise<FileUploadSessionStatus> {
    const response = await this.runHttpRequest(this.http.head<void>(sessionUrl, { observe: 'response', context }), signal)
    return this.parseUploadSessionStatus(response, expectedSize)
  }

  private parseUploadSessionStatus(response: HttpResponse<unknown>, expectedSize: number): FileUploadSessionStatus {
    const status = {
      offset: this.parseUploadSessionIntegerHeader(response, 'Upload-Offset'),
      size: this.parseUploadSessionIntegerHeader(response, 'Upload-Length'),
      state: response.headers.get('Upload-State')
    }
    if (
      status.size !== expectedSize ||
      status.offset > status.size ||
      !['complete', 'ready', 'uploading'].includes(status.state ?? '') ||
      (status.state === 'uploading' ? status.offset >= status.size : status.offset !== status.size)
    ) {
      throw new Error('Invalid upload session status response')
    }
    return status as FileUploadSessionStatus
  }

  private parseUploadSessionIntegerHeader(response: HttpResponse<unknown>, header: string): number {
    const value = response.headers.get(header)
    if (!value || !/^\d+$/.test(value)) throw new Error(`Invalid ${header} response header`)
    const parsed = Number(value)
    if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid ${header} response header`)
    return parsed
  }

  private isUploadSessionRetryableError(error: unknown): error is HttpErrorResponse {
    return (
      error instanceof HttpErrorResponse &&
      (error.status === 0 ||
        error.status === HttpStatusCode.Locked ||
        (error.status >= 500 && error.status < 600 && error.status !== HttpStatusCode.InsufficientStorage))
    )
  }

  private isUploadSessionConflictError(error: unknown): error is HttpErrorResponse {
    return error instanceof HttpErrorResponse && error.status === 409
  }

  private isUploadSessionNotFoundError(error: unknown): error is HttpErrorResponse {
    return error instanceof HttpErrorResponse && error.status === HttpStatusCode.NotFound
  }

  private isUploadSessionTransferRecoveryError(error: unknown): error is HttpErrorResponse {
    return this.isUploadSessionRetryableError(error) || this.isUploadSessionConflictError(error)
  }

  private cleanupUploadSession(sessionUrl: string, context: HttpContext): Promise<void> {
    return this.retryUploadSessionRequest(() =>
      this.runHttpRequest(
        this.http.delete<void>(sessionUrl, { context }).pipe(
          timeout(this.sessionCleanupTimeoutMilliSeconds),
          catchError((error) =>
            throwError(() => (error instanceof TimeoutError ? new HttpErrorResponse({ status: 0, statusText: 'Cleanup timed out' }) : error))
          )
        )
      )
    ).catch(() => undefined)
  }

  private async retryUploadSessionRequest<T>(request: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await request()
      } catch (error) {
        if (!this.isUploadSessionRetryableError(error) || attempt >= this.sessionRetryCount) throw error
        await this.waitForUploadSessionRetry(error, attempt + 1)
      }
    }
  }

  private async recoverUploadSession(error: HttpErrorResponse, attempt: number, signal: AbortSignal): Promise<number> {
    if (attempt >= this.sessionRetryCount) throw error
    await this.waitForUploadSessionRetry(error, attempt + 1, signal)
    return attempt + 1
  }

  private waitForUploadSessionRetry(error: HttpErrorResponse, attempt: number, signal?: AbortSignal): Promise<void> {
    const retryAfterSeconds = Number(error.headers.get('Retry-After') ?? NaN)
    const retryAfterDelay = Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0 ? retryAfterSeconds * 1000 : 0
    const backoffDelay = Math.min(this.sessionRetryWaitMilliSeconds * 2 ** Math.max(0, attempt - 1), this.sessionRetryMaxWaitMilliSeconds)
    const delay = Math.min(Math.max(retryAfterDelay, backoffDelay), this.sessionRetryMaxWaitMilliSeconds)
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason)
        return
      }
      const onAbort = () => {
        clearTimeout(timer)
        reject(signal?.reason)
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, delay)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private runHttpRequest<T>(request: Observable<T>, signal?: AbortSignal, onNext?: (value: T) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason)
        return
      }
      let latestValue!: T
      let settled = false
      const subscription = new Subscription()
      const settle = (done: () => void) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        done()
      }
      const onAbort = () => {
        settle(() => reject(signal?.reason))
        subscription.unsubscribe()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      subscription.add(
        request.subscribe({
          next: (value: T) => {
            latestValue = value
            onNext?.(value)
          },
          error: (error) => settle(() => reject(error)),
          complete: () => settle(() => resolve(latestValue))
        })
      )
    })
  }

  private notifyUploadBatch(taskReqs: FileUploadTaskRequest[]) {
    let succeeded = 0
    let failed = 0
    let cancelled = 0
    // A directory upload can partially succeed, so count task statuses rather than individual files.
    for (const taskReq of taskReqs) {
      switch (taskReq.task.status) {
        case FileTaskStatus.SUCCESS:
          succeeded++
          break
        case FileTaskStatus.ERROR:
          failed++
          break
        case FileTaskStatus.CANCELLED:
          cancelled++
          break
      }
    }
    const message = [
      succeeded ? this.layout.translateString(succeeded === 1 ? 'one_element_uploaded' : 'nb_elements_uploaded', { nb: succeeded }) : null,
      failed ? this.layout.translateString(failed === 1 ? 'one_element_failed' : 'nb_elements_failed', { nb: failed }) : null,
      cancelled ? this.layout.translateString(cancelled === 1 ? 'one_element_cancelled' : 'nb_elements_cancelled', { nb: cancelled }) : null
    ]
      .filter(Boolean)
      .join(' · ')
    this.layout.sendNotification(
      failed ? 'error' : cancelled ? 'warning' : 'info',
      failed ? 'Upload failed' : cancelled ? 'Cancelled' : 'Upload done',
      message
    )
  }

  private createUploadTaskRequest(
    task: FileTaskClient,
    run: (task: FileTaskClient, signal: AbortSignal) => Promise<void>,
    notifyCompletion: boolean,
    destination: FileUploadDestination
  ): FileUploadTaskRequest {
    let resolveCompleted: () => void = () => undefined
    const completed = new Promise<void>((resolve) => {
      resolveCompleted = () => resolve()
    })
    return {
      completed,
      controller: new AbortController(),
      destination,
      done: false,
      notifyCompletion,
      resolveCompleted,
      run,
      started: false,
      task
    }
  }

  private drainUploadQueue() {
    while (this.runningUploads < this.maxConcurrentUploads && this.queuedUploads.length) {
      const taskReq = this.queuedUploads.shift()
      if (!taskReq || taskReq.done) continue
      this.runningUploads++
      void this.runUploadTask(taskReq).finally(() => {
        this.runningUploads--
        this.drainUploadQueue()
      })
    }
  }

  private async runUploadTask(taskReq: FileUploadTaskRequest): Promise<void> {
    if (taskReq.done) return
    if (!this.canUseDestination(taskReq.destination)) {
      this.cancelUploadTask(taskReq, true)
      return
    }
    taskReq.started = true
    taskReq.task.status = FileTaskStatus.PENDING
    taskReq.task.startedAt = currentTimeStamp(null, true)
    this.filesTasksService.updateTask(taskReq.task)
    try {
      await taskReq.run(taskReq.task, taskReq.controller.signal)
      taskReq.task.props.progress = 100
      taskReq.task.status = FileTaskStatus.SUCCESS
    } catch (e: any) {
      if (this.isUploadCancelled(e)) {
        this.setUploadCancelled(taskReq.task)
      } else {
        this.setUploadError(taskReq.task, e)
      }
    } finally {
      this.finishUploadTask(taskReq)
    }
  }

  private finishUploadTask(taskReq: FileUploadTaskRequest) {
    if (taskReq.done) return
    this.clearProgressUpdate(taskReq.task.id)
    taskReq.done = true
    if (taskReq.task.status !== FileTaskStatus.PENDING && taskReq.task.status !== FileTaskStatus.QUEUED) {
      taskReq.task.endedAt = currentTimeStamp(null, true)
    }
    this.activeUploads.delete(taskReq)
    this.filesTasksService.unregisterUploadCancellation(taskReq.task)
    if (this.canUseDestination(taskReq.destination)) {
      this.filesTasksService.updateTask(taskReq.task, taskReq.notifyCompletion)
    }
    taskReq.resolveCompleted()
  }

  private cancelUploadTask(taskReq: FileUploadTaskRequest, clearProgress = false) {
    if (taskReq.done) return
    if (clearProgress) this.clearProgressUpdate(taskReq.task.id)
    taskReq.controller.abort(new Error('Cancelled'))
    if (!taskReq.started) {
      this.queuedUploads = this.queuedUploads.filter((queuedTaskReq: FileUploadTaskRequest) => queuedTaskReq !== taskReq)
      this.setUploadCancelled(taskReq.task)
      this.finishUploadTask(taskReq)
    }
  }

  private canUseDestination(destination: FileUploadDestination): boolean {
    return !!destination.taskSession && destination.taskSession === this.filesTasksService.captureTaskSession()
  }

  private isUploadCancelled(e: any): boolean {
    return e?.message === 'Cancelled'
  }

  private setUploadCancelled(task: FileTaskClient) {
    task.status = FileTaskStatus.CANCELLED
    task.result = 'Cancelled'
  }

  private setUploadError(task: FileTaskClient, e: any) {
    task.status = FileTaskStatus.ERROR
    task.result = e.status === 0 ? e.statusText : e.error?.message || e.message
  }

  private updateChunkProgress(task: FileTaskClient, totalSize: number, confirmedOffset: number, currentChunkLoaded: number) {
    task.props.size = Math.min(totalSize, confirmedOffset + currentChunkLoaded)
    task.props.progress = totalSize ? Math.min(99, Math.round((100 * task.props.size) / totalSize)) : task.props.progress || 1
    this.scheduleProgressUpdate(task)
  }

  private scheduleProgressUpdate(task: FileTaskClient) {
    const now = Date.now()
    const lastUpdate = this.progressUpdatedAt.get(task.id) || 0
    const elapsed = now - lastUpdate
    if (elapsed >= this.progressUpdateInterval) {
      this.emitProgressUpdate(task)
      return
    }
    if (this.progressUpdateTimers.has(task.id)) return
    const timer = setTimeout(() => {
      this.progressUpdateTimers.delete(task.id)
      this.emitProgressUpdate(task)
    }, this.progressUpdateInterval - elapsed)
    this.progressUpdateTimers.set(task.id, timer)
  }

  private emitProgressUpdate(task: FileTaskClient) {
    this.progressUpdatedAt.set(task.id, Date.now())
    this.filesTasksService.updateTask(task)
  }

  private clearProgressUpdate(taskId: string) {
    const timer = this.progressUpdateTimers.get(taskId)
    if (timer) {
      clearTimeout(timer)
      this.progressUpdateTimers.delete(taskId)
    }
    this.progressUpdatedAt.delete(taskId)
  }

  private captureDestination(): FileUploadDestination {
    // Keep the drop target and its identity across directory enumeration and overwrite prompts.
    return {
      path: this.filesService.currentRoute,
      linkContext: this.authLink.context(),
      taskSession: this.filesTasksService.captureTaskSession()
    }
  }

  private groupFiles(files: FileUpload[], maxBatchSize: number | null): Map<string, FileUploadGroup> {
    const groups = new Map<string, FileUploadGroup>()
    for (const file of files) {
      const uploadPath = getUploadRelativePath(file)
      const key = getUploadTopLevelName(file)
      const group = groups.get(key) ?? { multipartBatches: [], sessionFiles: [], size: 0 }
      if (maxBatchSize !== null && file.size > maxBatchSize) {
        group.sessionFiles.push(file)
      } else {
        let batch: FileUploadMultipartBatch | undefined = group.multipartBatches.at(-1)
        if (!batch || batch.fileCount === FILE_UPLOAD_MULTIPART_MAX_FILES || (maxBatchSize !== null && batch.size + file.size > maxBatchSize)) {
          batch = { fileCount: 0, form: new FormData(), size: 0 }
          group.multipartBatches.push(batch)
        }
        batch.form.append('file', file, uploadPath)
        batch.fileCount++
        batch.size += file.size
      }
      group.size += file.size
      groups.set(key, group)
    }
    return groups
  }

  private webkitReadDataTransfer(ev: any, destinationFiles: FileModel[], destination: FileUploadDestination) {
    let queue = ev.dataTransfer.items.length
    const files: FileUpload[] = []
    const readDirectory = (reader: any) => {
      reader.readEntries(function (entries: any[]) {
        if (entries.length) {
          queue += entries.length
          for (const entry of entries) {
            if (entry.isFile) {
              entry.file((file: FileUpload) => {
                fileReadSuccess(entry, file)
              }, readError)
            } else if (entry.isDirectory) {
              readDirectory(entry.createReader())
            }
          }
          readDirectory(reader)
        } else {
          decrement()
        }
      }, readError)
    }
    const fileReadSuccess = (entry: { fullPath?: string }, file: FileUpload) => {
      setRelativePath(entry, file)
      files.push(file)
      decrement()
    }
    const readError = (fileError: any) => {
      decrement()
      throw fileError
    }
    const decrement = () => {
      if (--queue == 0) {
        this.addFilesWithConflictResolution(files, destinationFiles, destination).catch(console.error)
      }
    }

    const setRelativePath = (entry: { fullPath?: string }, file: FileUpload) => {
      if (entry.fullPath && entry.fullPath !== `/${file.name}`) {
        file.relativePath = entry.fullPath.startsWith('/') ? entry.fullPath.slice(1) : entry.fullPath
      }
    }

    for (const item of ev.dataTransfer.items) {
      const entry = item.webkitGetAsEntry()
      if (!entry) {
        decrement()
        return
      }
      if (entry.isFile) {
        fileReadSuccess(entry, item.getAsFile())
      } else {
        readDirectory(entry.createReader())
      }
    }
  }
}
