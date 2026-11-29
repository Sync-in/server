import { effect, inject, Injectable } from '@angular/core'
import type { SyncClientAuthDto } from '@sync-in-server/backend/src/applications/sync/dtos/sync-client-auth.dto'
import type {
  SyncClientAuthCookie,
  SyncClientAuthenticatedRegistration,
  SyncClientAuthRegistration
} from '@sync-in-server/backend/src/applications/sync/interfaces/sync-client-auth.interface'
import { OAuthDesktopPortParam } from '@sync-in-server/backend/src/authentication/providers/oidc/auth-oidc-desktop.constants'
import { from, map, Observable } from 'rxjs'
import { NotificationModel } from '../applications/notifications/models/notification.model'
import { CLIENT_APP_COUNTER, CLIENT_SCHEDULER_STATE } from '../applications/sync/constants/client'
import { SyncStatus } from '../applications/sync/interfaces/sync-status.interface'
import { SyncTask } from '../applications/sync/interfaces/sync-task.interface'
import { SYNC_MENU } from '../applications/sync/sync.constants'
import type { AuthResult } from '../auth/auth.interface'
import { StoreService } from '../store/store.service'
import { EVENT } from './constants/events'
import { ElectronIpcRenderer } from './interface'
import { checkIfElectronApp } from './utils'

interface ServerAuthenticationErrorResponse {
  error: string
}

declare global {
  interface Window {
    ipcRenderer: ElectronIpcRenderer
  }
}

@Injectable({
  providedIn: 'root'
})
export class Electron {
  public readonly enabled = checkIfElectronApp()
  public readonly ipcRenderer = this.enabled ? window.ipcRenderer : null
  private readonly store = inject(StoreService)
  private syncTasksCount: Record<number, number> = {}

  constructor() {
    this.store.isElectronApp.set(this.enabled)
    if (this.enabled) {
      effect(() => {
        const user = this.store.user()
        if (!user) return
        this.send(EVENT.APPLICATIONS.SYSTEM_NOTIFICATIONS, user.preferences?.useSystemNotifications ?? true)
      })
      effect(() => {
        const count = this.store.notifications().filter((n: NotificationModel) => !n.wasRead).length
        this.send(EVENT.APPLICATIONS.COUNTER, CLIENT_APP_COUNTER.NOTIFICATIONS, count)
      })
      effect(() => this.send(EVENT.APPLICATIONS.COUNTER, CLIENT_APP_COUNTER.TASKS, this.store.filesActiveTasks().length))
      this.ipcRenderer.on(EVENT.SYNC.SCHEDULER_STATE, (_ev, state: CLIENT_SCHEDULER_STATE) => this.store.clientScheduler.set(state))
      this.ipcRenderer.on(EVENT.SYNC.STATUS, (_ev, sync: SyncStatus) => this.setSync(sync))
      this.ipcRenderer.on(EVENT.SYNC.TASKS_COUNT, (_ev, syncTask: SyncTask) => this.setSyncTasksCount(syncTask))
      this.updateSyncMenuIcon()
      this.getSyncsWithErrors()
      this.getClientSchedulerSettings()
    }
  }

  send(channel: string, ...args: any[]): void {
    if (this.enabled) {
      this.ipcRenderer.send(channel, ...args)
    }
  }

  sendMessage(title: string, body: string) {
    this.send(EVENT.APPLICATIONS.MSG, { title: title, body: body })
  }

  invoke(channel: string, ...args: any[]): Promise<any> {
    if (this.enabled) {
      return this.ipcRenderer.invoke(channel, ...args)
    }
    return undefined
  }

  authenticate(): Observable<SyncClientAuthCookie | SyncClientAuthDto> {
    return from(this.authenticateWithDesktop())
  }

  register(login: string, password: string, code?: string): Observable<AuthResult> {
    // The client handles the registration.
    return from(this.invoke(EVENT.SERVER.REGISTRATION, { login, password, code })).pipe(
      map((e: { ok: boolean; msg?: string }) => ({ success: e.ok, message: e.msg ?? null }) satisfies AuthResult)
    )
  }

  externalRegister(externalAuth: SyncClientAuthRegistration): Observable<boolean> {
    // The registration has already been completed on the server, and the client must be updated accordingly.
    return from(this.invoke(EVENT.SERVER.REGISTRATION, null, externalAuth)).pipe(
      map((e: { ok: boolean; msg?: string }) => {
        if (!e.ok) console.error(`${this.externalRegister.name} - ${e.msg}`)
        return e.ok
      })
    )
  }

  registerAuthenticatedClient(): Observable<SyncClientAuthenticatedRegistration> {
    // Updated desktops complete /register/auth in the main process and only expose
    // the non-sensitive client id to this renderer.
    return from(this.invoke(EVENT.SERVER.REGISTRATION_AUTH))
  }

  async startOIDCDesktopAuth(): Promise<number> {
    const desktop: { redirectPort: number } = await this.invoke(EVENT.OIDC.START_LOOPBACK)
    console.debug(`Starting OIDC desktop auth with port ${desktop.redirectPort}`)
    return desktop.redirectPort
  }

  async waitOIDCDesktopCallbackParams(): Promise<Record<string, string>> {
    console.debug('Waiting for OIDC desktop callback parameters')
    return await this.invoke(EVENT.OIDC.WAIT_CALLBACK)
  }

  genParamOIDCDesktopPort(desktopPort: number): string {
    return `${OAuthDesktopPortParam}=${desktopPort}`
  }

  openPath(path: string) {
    this.send(EVENT.MISC.FILE_OPEN, path)
  }

  openUrl(url: string) {
    this.send(EVENT.MISC.URL_OPEN, url)
  }

  setActiveAndShow() {
    this.send(EVENT.SERVER.SET_ACTIVE_AND_SHOW)
  }

  private setSync(sync: SyncStatus) {
    if (!sync.state && (sync.localSize !== undefined || sync.remoteSize !== undefined)) {
      this.store.clientSyncPaths.update((syncPaths) => {
        const syncPath = syncPaths.find((path) => path.id === sync.syncPathId)
        if (!syncPath) return syncPaths
        if (sync.localSize !== undefined) syncPath.localSize = sync.localSize
        if (sync.remoteSize !== undefined) syncPath.remoteSize = sync.remoteSize
        return [...syncPaths]
      })
    }
    if (sync.reportOnly) {
      this.store.clientSyncIsReporting.set(sync.state)
      return
    }
    if (sync.state) {
      this.store.clientSyncs.update((syncs) => [...syncs, sync])
    } else {
      this.store.clientSyncs.update((syncs) => syncs.filter((item) => item.syncPathId !== sync.syncPathId))
      this.setSyncTasksCount({ syncPathId: sync.syncPathId, nbTasks: 0 })
      if (sync.lastErrors.length || sync.mainError) {
        this.store.clientSyncsWithErrors.update((syncs) => [...syncs.filter((item) => item.syncPathId !== sync.syncPathId), sync])
      } else {
        this.store.clientSyncsWithErrors.update((syncs) => syncs.filter((item) => item.syncPathId !== sync.syncPathId))
      }
    }
    this.send(EVENT.APPLICATIONS.COUNTER, CLIENT_APP_COUNTER.SYNCS, this.store.clientSyncs().length)
  }

  private setSyncTasksCount(syncTask: SyncTask) {
    if (!this.store.clientSyncs().find((sync) => sync.syncPathId === syncTask.syncPathId)) {
      syncTask.nbTasks = 0
    }
    this.store.clientSyncTask.set(syncTask)

    // set tasks count
    if (syncTask.nbTasks === 0) {
      delete this.syncTasksCount[syncTask.syncPathId]
    } else {
      this.syncTasksCount[syncTask.syncPathId] = syncTask.nbTasks
    }
    this.store.clientSyncTasksCount.set(Object.values(this.syncTasksCount).reduce((a, b) => a + b, 0))
  }

  private getClientSchedulerSettings() {
    this.send(EVENT.SYNC.SCHEDULER_STATE)
  }

  private getSyncsWithErrors() {
    this.invoke(EVENT.SYNC.ERRORS)
      .then((syncs: SyncStatus[]) => this.store.clientSyncsWithErrors.set(syncs))
      .catch(console.error)
  }

  private async authenticateWithDesktop(): Promise<SyncClientAuthCookie | SyncClientAuthDto> {
    try {
      // Updated desktops authenticate the server session in the main process and return the cookie auth payload.
      const auth = await this.invoke(EVENT.SERVER.AUTHENTICATION_COOKIE)
      if (this.isServerAuthenticationErrorResponse(auth)) {
        throw new Error(auth.error)
      }
      return auth
    } catch (e) {
      if (this.secureDesktopAuthUnsupported(e, EVENT.SERVER.AUTHENTICATION_COOKIE)) {
        // Transitional fallback for older desktops that still expose the raw client credential.
        return await this.invoke(EVENT.SERVER.AUTHENTICATION)
      }
      throw e
    }
  }

  private isServerAuthenticationErrorResponse(response: unknown): response is ServerAuthenticationErrorResponse {
    return !!response && typeof response === 'object' && typeof (response as ServerAuthenticationErrorResponse).error === 'string'
  }

  private secureDesktopAuthUnsupported(e: unknown, channel: string): boolean {
    const message = e instanceof Error ? e.message : String(e)
    return message.includes(`Unauthorized ipcRenderer.invoke channel: ${channel}`) || message.includes(`No handler registered for '${channel}'`)
  }

  private updateSyncMenuIcon() {
    effect(() => {
      const syncs = this.store.clientSyncs()
      const errors = this.store.clientSyncsWithErrors()
      const scheduler = this.store.clientScheduler()
      if (syncs.length) {
        SYNC_MENU.count.level.set('purple')
        SYNC_MENU.count.value.set(syncs.length)
      } else if (errors.find((sync: SyncStatus) => sync.lastErrors.length || !!sync.mainError)) {
        SYNC_MENU.count.level.set('danger')
        SYNC_MENU.count.value.set('!')
      } else if (scheduler === CLIENT_SCHEDULER_STATE.DISABLED) {
        SYNC_MENU.count.level.set('warning')
        SYNC_MENU.count.value.set('!')
      } else {
        SYNC_MENU.count.value.set(0)
      }
    })
  }
}
