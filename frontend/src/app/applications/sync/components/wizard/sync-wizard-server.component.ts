import { HttpErrorResponse } from '@angular/common/http'
import { Component, inject, signal, viewChild, WritableSignal } from '@angular/core'
import { FormsModule, ReactiveFormsModule } from '@angular/forms'
import { Router } from '@angular/router'
import { LucideCircleArrowLeft, LucideCircleArrowRight, LucideDynamicIcon, LucideFolderPlus } from '@lucide/angular'
import { FileTree } from '@sync-in-server/backend/src/applications/files/core/interfaces/file-tree.interface'
import { USER_PERMISSION } from '@sync-in-server/backend/src/applications/users/constants/user'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { TooltipModule } from 'ngx-bootstrap/tooltip'
import { AutoResizeDirective } from '../../../../common/directives/auto-resize.directive'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import { FilesService } from '../../../files/services/files.service'
import { SPACES_ICON, SPACES_PATH, SPACES_TITLE } from '../../../spaces/spaces.constants'
import { UserService } from '../../../users/user.service'
import { SyncWizardPath } from '../../models/sync-wizard-path.model'
import { SyncService } from '../../services/sync.service'
import { SYNC_ICON, SYNC_PATH, SYNC_TITLE } from '../../sync.constants'
import { isSameOrDescendantPath, isSynchronizable } from '../../sync.utils'

@Component({
  selector: 'app-sync-wizard-server',
  imports: [LucideDynamicIcon, L10nTranslateDirective, AutoResizeDirective, FormsModule, L10nTranslatePipe, ReactiveFormsModule, TooltipModule],
  templateUrl: 'sync-wizard-server.component.html'
})
export class SyncWizardServerComponent {
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  readonly autoResize = viewChild.required(AutoResizeDirective)
  protected readonly icons = { LucideCircleArrowLeft, LucideCircleArrowRight, LucideFolderPlus }
  protected readonly infoMsg = signal<string | null>(null)
  protected readonly newDirectoryName = signal('')
  protected readonly selectedPath = signal<SyncWizardPath | null>(null)
  protected readonly currentPath = signal('')
  protected readonly currentShowedPath = signal('')
  protected readonly canCreateDir = signal(false)
  private readonly router = inject(Router)
  private readonly store = inject(StoreService)
  private readonly userService = inject(UserService)
  private readonly filesService = inject(FilesService)
  private readonly syncService = inject(SyncService)
  private readonly layout = inject(LayoutService)
  private sizeRequestId = 0
  private readonly rootPaths: SyncWizardPath[] = [
    this.userService.userHavePermission(USER_PERMISSION.PERSONAL_SPACE)
      ? new SyncWizardPath({
          id: SPACES_PATH.PERSONAL,
          name: this.layout.translateString(SPACES_TITLE.PERSONAL_SPACE),
          path: `${SPACES_PATH.FILES}/${SPACES_PATH.PERSONAL}`,
          icon: SPACES_ICON.PERSONAL,
          hasChildren: true,
          enabled: true,
          iconClass: 'primary'
        })
      : null,
    this.userService.userHavePermission(USER_PERMISSION.SPACES)
      ? new SyncWizardPath({
          id: SPACES_PATH.SPACES,
          name: this.layout.translateString(SPACES_TITLE.COLLABORATIVE_SPACES),
          path: SPACES_PATH.SPACES,
          icon: SPACES_ICON.SPACES,
          hasChildren: true,
          enabled: true,
          iconClass: 'primary'
        })
      : null,
    this.userService.userHavePermission(USER_PERMISSION.SHARES)
      ? new SyncWizardPath({
          id: SPACES_PATH.SHARES,
          name: this.layout.translateString(SPACES_TITLE.SHARES),
          path: SPACES_PATH.SHARES,
          icon: SPACES_ICON.SHARES,
          hasChildren: true,
          enabled: true,
          iconClass: 'purple'
        })
      : null
  ].filter(Boolean)
  protected readonly currentPaths: WritableSignal<SyncWizardPath[]> = signal([...this.rootPaths])

  constructor() {
    if (this.syncService.wizard().remotePath) {
      this.browse(this.syncService.wizard().remotePath.path.split('/').slice(0, -1).join('/'), this.syncService.wizard().remotePath.name).catch(
        (e: Error) => {
          console.error(e)
          this.currentPath.set('')
          this.onBack()
        }
      )
    }
    this.layout.setBreadcrumbIcon(SYNC_ICON.WIZARD)
    this.layout.setBreadcrumbNav({
      url: `/${SYNC_PATH.BASE}/${SYNC_PATH.WIZARD}/${SYNC_PATH.WIZARD_SERVER}/${SYNC_TITLE.WIZARD_SERVER}`,
      splicing: 3,
      translating: true,
      sameLink: true
    })
  }

  async browse(path: string, selectByName: string = null) {
    this.currentPath.set(path || '')
    this.setCurrentPaths((await this.filesService.getTreeNode(path)).map((file: FileTree) => new SyncWizardPath(file)))
    this.setCurrentShowedPath()
    this.canCreateDir.set(this.currentPath().length ? isSynchronizable(`${this.currentPath()}/canCreate`, true) : false)
    if (selectByName) {
      const index = this.currentPaths().findIndex((p) => p.name === selectByName)
      if (index > -1) {
        this.onSelect(this.currentPaths()[index])
        this.autoResize().scrollIntoView(Math.max(index, 1) * 30 - 30)
      }
    } else {
      this.onSelect()
      this.autoResize().scrollTop()
    }
  }

  onBack() {
    const segments = this.currentPath().split('/')
    if ((segments.length === 2 && segments[0] === SPACES_PATH.FILES && segments[1] === SPACES_PATH.PERSONAL) || segments.length <= 1) {
      this.currentPath.set('')
      this.onSelect()
      this.initRootPaths()
      this.setCurrentShowedPath()
      this.canCreateDir.set(false)
    } else {
      const backRoute = segments.length === 2 && segments[0] === SPACES_PATH.FILES ? [SPACES_PATH.SPACES] : segments.slice(0, -1)
      this.browse(backRoute.join('/')).catch(console.error)
    }
  }

  addDirectory() {
    const directoryName = this.newDirectoryName().trim()
    if (!this.canCreateDir() || !directoryName) return

    this.filesService.make('directory', directoryName, this.currentPath(), true).subscribe({
      next: () => {
        this.browse(this.currentPath(), directoryName)
          .then(() => this.newDirectoryName.set(''))
          .catch(console.error)
      },
      error: (e: HttpErrorResponse) => this.setInfoMsg(e.error.message)
    })
  }

  onSelect(path?: SyncWizardPath): void {
    this.setInfoMsg(null)
    this.currentPaths().forEach((p) => (p.selected = false))
    if (!path) {
      this.selectPath()
      return
    }
    path.selected = true
    if (!path.isSynchronizable) {
      return
    }
    if (!path.enabled) {
      this.setInfoMsg('This directory is not accessible')
      this.selectPath()
    } else if (path.isAlreadySynced) {
      this.setInfoMsg('This directory is already synced')
      this.selectPath()
    } else {
      if (!path.isWriteable) {
        this.setInfoMsg('This directory is read-only, you will not be able to modify it')
      }
      this.selectPath(path)
    }
  }

  onNext() {
    const path = this.selectedPath()
    if (!path) return
    const requestId = ++this.sizeRequestId
    path.size = null
    this.setServerPath(path)
    this.filesService.getSize(path).subscribe({
      next: (size: number) => this.updateRemoteSize(requestId, path, size),
      error: () => this.updateRemoteSize(requestId, path, undefined)
    })
    this.router.navigate([SYNC_PATH.BASE, SYNC_PATH.WIZARD, SYNC_PATH.WIZARD_SETTINGS]).catch(console.error)
  }

  onPrevious() {
    this.router.navigate([SYNC_PATH.BASE, SYNC_PATH.WIZARD, SYNC_PATH.WIZARD_CLIENT]).catch(console.error)
  }

  setServerPath(serverPath: SyncWizardPath | null) {
    this.syncService.setWizardRemotePath(serverPath)
  }

  private setCurrentPaths(paths?: SyncWizardPath[]) {
    for (const syncPath of this.store.clientSyncPaths()) {
      for (const p of paths) {
        if (isSameOrDescendantPath(syncPath.settings.remotePath, p.serverPath)) {
          p.setAlreadySynced()
        }
      }
    }
    this.currentPaths.set(paths)
  }

  private initRootPaths() {
    this.currentPaths.set([...this.rootPaths])
  }

  private setCurrentShowedPath() {
    this.currentShowedPath.set(this.syncService.translateServerPath(this.currentPath()))
  }

  private selectPath(path: SyncWizardPath | null = null) {
    this.sizeRequestId++
    this.selectedPath.set(path)
    this.setServerPath(path)
  }

  private updateRemoteSize(requestId: number, path: SyncWizardPath, size: number | undefined) {
    if (requestId === this.sizeRequestId && this.selectedPath() === path && this.syncService.wizard().remotePath === path) {
      path.size = size
      this.setServerPath(path)
    }
  }

  private setInfoMsg(msg: string, timeout = false) {
    this.infoMsg.set(msg)
    if (timeout) {
      setTimeout(() => this.infoMsg.set(null), 6000)
    }
  }
}
