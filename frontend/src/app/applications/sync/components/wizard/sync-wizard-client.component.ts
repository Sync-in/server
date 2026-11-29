import { Component, inject, Renderer2, signal } from '@angular/core'
import { Router } from '@angular/router'
import { LucideCircleArrowRight, LucideCircleX, LucideDynamicIcon, LucideHardDriveDownload } from '@lucide/angular'
import { L10nTranslateDirective } from 'angular-l10n'
import { ELECTRON_DIALOG } from '../../../../electron/constants/dialogs'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import { getAssetsMimeUrl, mimeDirectory } from '../../../files/files.constants'
import type { FileModel } from '../../../files/models/file.model'
import { SyncPathModel } from '../../models/sync-path.model'
import { SyncService } from '../../services/sync.service'
import { SYNC_ICON, SYNC_PATH, SYNC_TITLE } from '../../sync.constants'
import { isSameOrDescendantPath } from '../../sync.utils'

@Component({
  selector: 'app-sync-wizard-client',
  imports: [LucideDynamicIcon, L10nTranslateDirective],
  templateUrl: 'sync-wizard-client.component.html'
})
export class SyncWizardClientComponent {
  protected readonly pathIsValid = signal(false)
  protected readonly infoMsg = signal<string | null>(null)

  protected readonly syncService = inject(SyncService)
  protected readonly icons = { LucideCircleX, LucideCircleArrowRight, LucideHardDriveDownload }
  private readonly router = inject(Router)
  private readonly renderer = inject(Renderer2)
  private readonly store = inject(StoreService)
  private readonly layout = inject(LayoutService)
  private sizeRequestId = 0

  constructor() {
    this.layout.setBreadcrumbIcon(SYNC_ICON.WIZARD)
    this.layout.setBreadcrumbNav({
      url: `/${SYNC_PATH.BASE}/${SYNC_PATH.WIZARD}/${SYNC_PATH.WIZARD_CLIENT}/${SYNC_TITLE.WIZARD_CLIENT}`,
      splicing: 3,
      translating: true,
      sameLink: true
    })
    if (this.syncService.wizard().localPath) {
      this.checkSelection()
    }
    const routeState = this.router.currentNavigation()?.extras.state as { file: FileModel }
    if (routeState?.file) {
      this.syncService.addFileToRemotePath(routeState.file)
    }
  }

  dragOver(ev: any) {
    ev.preventDefault()
    if (ev.dataTransfer.items[0].type) {
      return false
    } else {
      ev.dataTransfer.dropEffect = 'copy'
      ev.stopPropagation()
      if (ev.target.classList.contains('dropzone')) {
        this.renderer.addClass(ev.target, 'active')
      }
    }
    return true
  }

  dragLeave(ev: any) {
    ev.preventDefault()
    if (ev.target.classList.contains('dropzone')) {
      this.renderer.removeClass(ev.target, 'active')
    }
  }

  drop(ev: any) {
    ev.preventDefault()
    ev.stopPropagation()
    const element: FileSystemEntry = ev.dataTransfer.items[0].webkitGetAsEntry()
    if (element && element.isDirectory) {
      this.selectLocalPath(element.name, this.syncService.getFilePath(ev.dataTransfer.files[0]))
      return true
    } else {
      return false
    }
  }

  onSelect() {
    this.syncService.showOpenDialog({ properties: [ELECTRON_DIALOG.DIRECTORY, ELECTRON_DIALOG.CREATE_DIRECTORY], defaultPath: '' }).then((ev) => {
      if (!ev.canceled) {
        this.selectLocalPath(ev.filePaths[0].split('\\').pop().split('/').pop(), ev.filePaths[0])
      }
    })
  }

  onReset() {
    this.sizeRequestId++
    this.syncService.setWizardLocalPath(null)
    this.pathIsValid.set(false)
    this.infoMsg.set(null)
  }

  onNext() {
    this.router.navigate([SYNC_PATH.BASE, SYNC_PATH.WIZARD, SYNC_PATH.WIZARD_SERVER]).catch(console.error)
  }

  onCancel() {
    this.sizeRequestId++
    this.router.navigate([SYNC_PATH.BASE, SYNC_PATH.PATHS]).catch(console.error)
    this.syncService.resetWizard()
  }

  private selectLocalPath(name: string, path: string) {
    const requestId = ++this.sizeRequestId
    this.syncService.setWizardLocalPath({ name, path, mimeUrl: getAssetsMimeUrl(mimeDirectory), origin: null, size: null })
    if (this.checkSelection()) {
      this.syncService
        .getLocalPathSize(path)
        .then((size: number) => this.updateLocalSize(requestId, path, size))
        .catch(() => this.updateLocalSize(requestId, path, undefined))
    }
  }

  private updateLocalSize(requestId: number, path: string, size: number | undefined) {
    if (requestId === this.sizeRequestId && this.syncService.wizard().localPath?.path === path) {
      this.syncService.updateWizardLocalPath({ size })
    }
  }

  private checkSelection(): boolean {
    const root = this.store
      .clientSyncPaths()
      .find((sp: SyncPathModel) => isSameOrDescendantPath(sp.settings.localPath, this.syncService.wizard().localPath.path))
    if (root) {
      this.pathIsValid.set(false)
      this.syncService.updateWizardLocalPath({
        mimeUrl: getAssetsMimeUrl(`${mimeDirectory}_sync`),
        origin: root.settings.localPath
      })
      this.infoMsg.set('The parent directory is already synced')
      return false
    } else {
      this.infoMsg.set(null)
      this.pathIsValid.set(true)
      return true
    }
  }
}
