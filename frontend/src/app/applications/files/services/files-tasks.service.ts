import { HttpClient, HttpErrorResponse, HttpStatusCode } from '@angular/common/http'
import { computed, effect, inject, Injectable, signal, untracked } from '@angular/core'
import { FILE_OPERATION } from '@sync-in-server/backend/src/applications/files/core/constants/operations'
import {
  API_FILES_TASKS,
  API_FILES_TASKS_CANCEL,
  API_FILES_TASKS_DELETE,
  API_FILES_TASKS_POLL
} from '@sync-in-server/backend/src/applications/files/core/constants/routes'
import type { FileTasksPollResponse } from '@sync-in-server/backend/src/applications/files/tasks/interfaces/file-task.interface'
import { FileTask, FileTaskStatus } from '@sync-in-server/backend/src/applications/files/tasks/models/file-task'
import { SPACE_REPOSITORY } from '@sync-in-server/backend/src/applications/spaces/constants/spaces'
import { CSRF_ERROR } from '@sync-in-server/backend/src/authentication/constants/auth'
import { currentTimeStamp } from '@sync-in-server/backend/src/common/shared'
import { EMPTY, Observable, Subscription, timer } from 'rxjs'
import { catchError, exhaustMap, tap } from 'rxjs/operators'
import { AuthLinkService } from '../../../auth/auth-link.service'
import { genRandomUUID } from '../../../common/utils/functions'
import { TAB_MENU } from '../../../layout/layout.interfaces'
import { LayoutService } from '../../../layout/layout.service'
import { StoreService } from '../../../store/store.service'
import { FileEvent } from '../interfaces/file-event.interface'
import type { FileTaskClient, FileTaskGeneration, FileTaskState } from '../interfaces/file-task-view.interface'

@Injectable({ providedIn: 'root' })
export class FilesTasksService {
  private readonly http = inject(HttpClient)
  private readonly layout = inject(LayoutService)
  private readonly store = inject(StoreService)
  private readonly authLink = inject(AuthLinkService)
  private readonly onDone: Partial<
    Record<
      FILE_OPERATION,
      { fileEvent: Partial<Pick<FileEvent, 'reload' | 'focus' | 'reloadFocusOnDst' | 'delete'>>; msg: { failed: string; success: string } }
    >
  > = {
    [FILE_OPERATION.DELETE]: {
      fileEvent: { delete: true },
      msg: { success: 'Deletion done', failed: 'Deletion failed' }
    },
    [FILE_OPERATION.MOVE]: {
      fileEvent: { delete: true, reloadFocusOnDst: true },
      msg: { success: 'Move done', failed: 'Move failed' }
    },
    [FILE_OPERATION.COPY]: { msg: { success: 'Copy done', failed: 'Copy failed' }, fileEvent: { reload: true, focus: true } as Partial<FileEvent> },
    [FILE_OPERATION.DOWNLOAD]: {
      fileEvent: { reload: true, focus: true },
      msg: { success: 'Download done', failed: 'Download failed' }
    },
    [FILE_OPERATION.UPLOAD]: {
      fileEvent: { reload: true, focus: true },
      msg: { success: 'Upload done', failed: 'Upload failed' }
    },
    [FILE_OPERATION.COMPRESS]: {
      fileEvent: { reload: true, focus: true },
      msg: { success: 'Compression done', failed: 'Compression failed' }
    },
    [FILE_OPERATION.DECOMPRESS]: {
      fileEvent: { reload: true, focus: true },
      msg: { success: 'Decompression done', failed: 'Decompression failed' }
    }
  }
  private readonly identity = computed(() => {
    const user = this.store.user()
    if (!user || user.isLink !== Boolean(this.authLink.context())) return null
    // A replacement CSRF creates a new context even when the link UUID stays the same.
    return this.authLink.context() ?? `account:${user.id}:${this.store.userImpersonate()}`
  })
  private state: FileTaskState | null = null
  private readonly cancellingTasks = signal<ReadonlySet<string>>(new Set())
  private readonly uploadCancellationHandlers = new Map<string, () => void>()
  private loadSubscription: Subscription = null
  private watcher: Subscription = null
  private readonly watch = timer(1000, 1000).pipe(exhaustMap(() => this.fetchActiveTasks()))

  constructor() {
    effect(() => {
      const identity = this.identity()
      untracked(() => this.activate(identity))
    })
  }

  captureTaskSession(): FileTaskGeneration | undefined {
    // Capture the session before submitting a task or transfer.
    const identity = this.identity()
    return untracked(() => this.activate(identity)?.generation)
  }

  addTask(task: FileTaskClient, generation: FileTaskGeneration | undefined, displayName?: string) {
    if (!generation) return
    const state = untracked(() => this.activate(this.identity()))
    // The creation response can arrive after this link's cookie has been replaced.
    if (!state || state.generation.owner !== generation.owner) return
    const existing = state.ended.find((endedTask) => endedTask.id === task.id) ?? state.active.find((activeTask) => activeTask.id === task.id)
    if (existing) {
      // The list or poll can see the task before its creation response arrives.
      if (displayName !== undefined) {
        existing.displayName = displayName
        this.publishTasks()
      }
      if (!this.isActiveStatus(existing.status)) this.taskDone(existing, state)
      return
    }
    this.addTaskToState(task, state, displayName)
    if (!this.isActiveStatus(task.status)) this.taskDone(task, state)
  }

  private addTaskToState(task: FileTaskClient, state: FileTaskState, displayName?: string) {
    if (displayName !== undefined) task.displayName = displayName
    this.assignGeneration(task, state)
    if (this.isActiveStatus(task.status)) {
      state.active = this.prependUniqueTasks(state.active, [task])
      if (task.type !== FILE_OPERATION.UPLOAD) this.startWatch()
    } else {
      state.ended = this.prependUniqueTasks(state.ended, [task])
    }
    this.publishTasks()
  }

  createUploadTask(path: string, name: string, totalSize: number): FileTaskClient {
    const task = new FileTask(genRandomUUID(), FILE_OPERATION.UPLOAD, path, name)
    task.status = FileTaskStatus.QUEUED
    task.cancellable = false
    task.startedAt = currentTimeStamp(null, true)
    task.props = { progress: 1, size: 0, totalSize }
    const state = this.activate(this.identity())
    if (state) {
      this.addTaskToState(task, state)
      this.layout.showRSideBarTab(TAB_MENU.TASKS, true)
    }
    return task
  }

  removeAll() {
    if (this.state) this.removeSelectedTasks(this.state.ended, this.state)
  }

  private removeSelectedTasks(tasks: FileTaskClient[], state: FileTaskState) {
    if (!this.isCurrentState(state)) return
    // Keep the requested IDs for reconciliation if more tasks finish while the request is in flight.
    const taskIds = new Set(tasks.map((task) => task.id))
    if (!taskIds.size) return
    this.http.post<void>(API_FILES_TASKS_DELETE, { taskIds: [...taskIds] }).subscribe({
      next: () => {
        if (!this.isCurrentState(state)) return
        state.ended = state.ended.filter((task) => !taskIds.has(task.id))
        this.store.filesEndedTasks.set(state.ended)
      },
      error: (e) => console.error(e)
    })
  }

  cancel(task: FileTaskClient) {
    if (!this.canCancel(task)) return
    this.setTaskCancelling(task.id, true)
    if (task.type === FILE_OPERATION.UPLOAD) {
      // Uploads run in this tab and must be cancelled through their local transfer handler.
      const cancelUpload = this.uploadCancellationHandlers.get(task.id)
      if (cancelUpload) {
        cancelUpload()
      } else {
        this.setTaskCancelling(task.id, false)
      }
      return
    }
    this.http.post<void>(`${API_FILES_TASKS_CANCEL}/${task.id}`, null).subscribe({
      error: (e) => {
        if (this.isCurrentTask(task)) this.setTaskCancelling(task.id, false)
        console.error(e)
      }
    })
  }

  canCancel(task: FileTaskClient): boolean {
    return (
      this.isCurrentTask(task) &&
      this.isActiveStatus(task.status) &&
      task.cancellable &&
      !this.cancellingTasks().has(task.id) &&
      (task.type !== FILE_OPERATION.UPLOAD || this.uploadCancellationHandlers.has(task.id))
    )
  }

  registerUploadCancellation(task: FileTaskClient, cancel: () => void) {
    if (!this.isCurrentTask(task)) return
    this.uploadCancellationHandlers.set(task.id, cancel)
    task.cancellable = true
    this.updateTask(task)
  }

  unregisterUploadCancellation(task: FileTaskClient) {
    this.uploadCancellationHandlers.delete(task.id)
    task.cancellable = false
  }

  updateTask(task: FileTaskClient, notifyCompletion = true) {
    if (!this.state || !this.isCurrentTask(task)) return
    if (this.isActiveStatus(task.status)) {
      const currentTask = this.state.active.find((activeTask) => activeTask.id === task.id)
      if (!currentTask) return
      Object.assign(currentTask, task)
      // Upload progress only changes the active list.
      this.store.filesActiveTasks.set(this.state.active)
    } else {
      this.setTaskCancelling(task.id, false)
      this.state.active = this.state.active.filter((activeTask) => activeTask.id !== task.id)
      this.addTaskToState(task, this.state)
      this.taskDone(task, this.state, notifyCompletion)
    }
  }

  private loadAll(state: FileTaskState) {
    const generation = state.generation
    this.loadSubscription = this.http.get<FileTask[]>(API_FILES_TASKS).subscribe({
      next: (fileTasks: FileTask[]) => {
        if (!this.isCurrentState(state)) return
        state.historyLoaded = true
        const activeTasks: FileTaskClient[] = []
        const endedTasks: FileTaskClient[] = []
        const knownIds = new Set([...state.active, ...state.ended].map((task) => task.id))
        for (const task of fileTasks) {
          // A task already known to the view is reconciled by polling or by its creation response.
          if (knownIds.has(task.id)) continue
          const target = this.isActiveStatus(task.status) ? activeTasks : endedTasks
          target.push(this.assignGeneration(task, state))
        }
        if (activeTasks.length) state.active = activeTasks.concat(state.active)
        if (endedTasks.length) state.ended = endedTasks.concat(state.ended)
        this.publishTasks()
        if (activeTasks.length) this.startWatch()
      },
      error: (error) => {
        // A request sent with the replaced cookie can fail after the same link has resumed.
        if (this.isCurrentState(state) && state.generation !== generation) this.loadAll(state)
        else console.error(error)
      }
    })
  }

  private startWatch() {
    if (!this.watcher || this.watcher.closed) {
      this.layout.showRSideBarTab(TAB_MENU.TASKS, true)
      this.watcher = this.watch.subscribe()
    }
  }

  private stopWatch(hideSidebar = true) {
    if (!this.watcher || this.watcher.closed) return
    if (hideSidebar) {
      this.layout.hideRSideBarTab(TAB_MENU.TASKS, 3000)
    }
    this.watcher.unsubscribe()
  }

  private fetchActiveTasks(): Observable<unknown> {
    const state = this.state
    if (!state || !this.isCurrentState(state)) return EMPTY
    const trackedIds = state.active.filter((task) => task.type !== FILE_OPERATION.UPLOAD).map((task) => task.id)
    if (!trackedIds.length) {
      this.stopWatch(!state.active.length)
      return EMPTY
    }
    return this.http.post<FileTasksPollResponse>(API_FILES_TASKS_POLL, { trackedIds }).pipe(
      tap((response) => {
        if (this.isCurrentState(state)) this.reconcileServerTasks(state, trackedIds, response)
      }),
      catchError((error: HttpErrorResponse) => {
        // A CSRF mismatch can interrupt polling during session resumption while the server task keeps running.
        if (
          this.authLink.context() &&
          this.isCurrentState(state) &&
          error.error?.message !== CSRF_ERROR.MISMATCH &&
          (error.status === HttpStatusCode.Unauthorized || error.status === HttpStatusCode.Forbidden)
        ) {
          // Stop polling tasks whose link session was rejected.
          const failedTasks = state.active.filter((task) => trackedIds.includes(task.id))
          for (const task of failedTasks) {
            task.status = FileTaskStatus.ERROR
            task.result = error.error?.message ?? error.message
            this.updateTask(task)
          }
        }
        console.warn(error)
        return EMPTY
      })
    )
  }

  private reconcileServerTasks(state: FileTaskState, trackedIds: string[], response: FileTasksPollResponse) {
    const currentTasks = new Map(state.active.map((task) => [task.id, task]))
    const reconcileTask = (task: FileTask): FileTaskClient => {
      const currentTask = currentTasks.get(task.id)
      return currentTask ? Object.assign(currentTask, task) : this.assignGeneration(task, state)
    }
    const endedIds = new Set(state.ended.map((task) => task.id))
    const activeById = new Map(response.active.filter((task) => !endedIds.has(task.id)).map((task) => [task.id, reconcileTask(task)]))
    const tracked = new Set(trackedIds)
    const nextActive: FileTaskClient[] = []
    // Keep updated tasks in place alongside uploads and tasks added since the poll began.
    for (const task of state.active) {
      if (activeById.delete(task.id) || !tracked.has(task.id)) nextActive.push(task)
    }
    state.active = [...nextActive, ...activeById.values()]

    const finished = response.ended.filter((task) => !endedIds.has(task.id)).map(reconcileTask)
    for (const taskId of response.missingIds) {
      const task = currentTasks.get(taskId)
      if (task) finished.push(Object.assign(task, { result: 'Task not found', status: FileTaskStatus.ERROR }))
    }
    state.ended = this.prependUniqueTasks(state.ended, finished)
    for (const task of finished) {
      this.setTaskCancelling(task.id, false)
      this.taskDone(task, state)
    }
    this.publishTasks()
  }

  private activate(identity: FileTaskState['identity'] | null): FileTaskState | null {
    const state = this.state
    if ((state?.identity ?? null) === identity) return state
    // Cancel any in-flight poll before reusing the state for a new link session.
    this.stopWatch(false)
    this.cancellingTasks.set(new Set())
    this.uploadCancellationHandlers.clear()
    if (state && identity && typeof state.identity !== 'string' && typeof identity !== 'string' && state.identity.uuid === identity.uuid) {
      // Keep observing the same server tasks. Pending uploads still belong to the previous cookie.
      state.identity = identity
      state.generation = { owner: state.generation.owner }
      state.active = state.active.filter((task) => task.type !== FILE_OPERATION.UPLOAD).map((task) => this.assignGeneration({ ...task }, state))
      state.ended = state.ended.map((task) => this.assignGeneration({ ...task }, state))
      this.publishTasks()
      if (!state.historyLoaded && this.loadSubscription?.closed) this.loadAll(state)
      if (state.active.length) this.startWatch()
      return state
    }
    this.loadSubscription?.unsubscribe()
    // Returning to the same account after impersonation gets a fresh owner.
    this.state = identity ? { identity, generation: { owner: Symbol() }, active: [], ended: [], historyLoaded: false } : null
    this.publishTasks()
    if (this.state) this.loadAll(this.state)
    return this.state
  }

  private isCurrentState(state: FileTaskState): boolean {
    return state === this.state && state.identity === this.identity()
  }

  isCurrentTask(task: FileTaskClient): boolean {
    return !!this.state && this.state.generation === task.generation && this.isCurrentState(this.state)
  }

  private assignGeneration(task: FileTaskClient, state: FileTaskState): FileTaskClient {
    task.generation = state.generation
    return task
  }

  private publishTasks() {
    this.store.filesActiveTasks.set(this.state?.active ?? [])
    this.store.filesEndedTasks.set(this.state?.ended ?? [])
  }

  private isActiveStatus(status: FileTaskStatus): boolean {
    return status === FileTaskStatus.PENDING || status === FileTaskStatus.QUEUED
  }

  private setTaskCancelling(taskId: string, cancelling: boolean) {
    this.cancellingTasks.update((taskIds) => {
      if (taskIds.has(taskId) === cancelling) return taskIds
      const nextTaskIds = new Set(taskIds)
      if (cancelling) {
        nextTaskIds.add(taskId)
      } else {
        nextTaskIds.delete(taskId)
      }
      return nextTaskIds
    })
  }

  private prependUniqueTasks(currentTasks: FileTaskClient[], tasks: FileTaskClient[]): FileTaskClient[] {
    if (!tasks.length) return currentTasks
    const taskIds = new Set(tasks.map((task: FileTask) => task.id))
    return [...tasks, ...currentTasks.filter((task: FileTask) => !taskIds.has(task.id))]
  }

  private taskDone(task: FileTaskClient, state: FileTaskState, notifyCompletion = true) {
    if (task.status === FileTaskStatus.CANCELLED || task.completionHandled) return
    // Initial loading, polling and the creation response can observe the same completed task.
    task.completionHandled = true
    if (task.type in this.onDone) {
      if (this.onDone[task.type].fileEvent) {
        const fileEvent: Partial<FileEvent> = { ...this.onDone[task.type].fileEvent, status: task.status }
        if ((task.type === FILE_OPERATION.COPY || task.type === FILE_OPERATION.MOVE) && task.props.src) {
          fileEvent.filePath = task.props.src.path
          fileEvent.fileName = task.props.src.name
          fileEvent.fileDstPath = task.path
        } else {
          fileEvent.filePath = task.path
          fileEvent.fileName = task.name
          if (task.type === FILE_OPERATION.COMPRESS && task.status === FileTaskStatus.SUCCESS) {
            fileEvent.archiveId = task.props.compressInDirectory === false ? task.id : null
          }
        }
        this.store.filesOnEvent.next(fileEvent as FileEvent)
      }
      if (task.status === FileTaskStatus.SUCCESS) {
        if (task.type === FILE_OPERATION.DELETE) {
          this.removeDeletedChildTasks(task, state)
        } else if (notifyCompletion) {
          this.layout.sendNotification('info', this.onDone[task.type].msg.success, task.name)
        }
      } else if (notifyCompletion) {
        this.layout.sendNotification('error', this.onDone[task.type].msg.failed, task.name, {
          error: { message: task.result }
        } as HttpErrorResponse)
      }
    }
  }

  private removeDeletedChildTasks(deleteTask: FileTaskClient, state: FileTaskState) {
    if (deleteTask.path.startsWith(SPACE_REPOSITORY.SHARES)) {
      this.removeSelectedTasks([deleteTask], state)
    } else if (deleteTask.path.startsWith(SPACE_REPOSITORY.TRASH)) {
      const deletedTrashPath = `${deleteTask.path}/${deleteTask.name}`
      const deletedFilesPath = `${SPACE_REPOSITORY.FILES}${deletedTrashPath.slice(SPACE_REPOSITORY.TRASH.length)}`
      const relatedTasks = state.ended.filter((task) => {
        if (task.id === deleteTask.id || task.type !== FILE_OPERATION.DELETE) return false
        const taskPath = `${task.path}/${task.name}`
        return (
          taskPath === deletedTrashPath ||
          taskPath.startsWith(`${deletedTrashPath}/`) ||
          taskPath === deletedFilesPath ||
          taskPath.startsWith(`${deletedFilesPath}/`)
        )
      })
      this.removeSelectedTasks([...relatedTasks, deleteTask], state)
    }
  }
}
