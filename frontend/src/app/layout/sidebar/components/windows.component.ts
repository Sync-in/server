import { NgOptimizedImage } from '@angular/common'
import { Component, effect, inject } from '@angular/core'
import { LucideDynamicIcon, LucideX } from '@lucide/angular'
import { L10nTranslateDirective } from 'angular-l10n'
import { AutoResizeDirective } from '../../../common/directives/auto-resize.directive'
import { AppWindow, TAB_MENU } from '../../layout.interfaces'
import { LayoutService } from '../../layout.service'

@Component({
  selector: 'app-windows',
  imports: [AutoResizeDirective, LucideDynamicIcon, L10nTranslateDirective, NgOptimizedImage],
  templateUrl: 'windows.component.html'
})
export class WindowsComponent {
  protected readonly icons = { LucideX }
  private readonly layout = inject(LayoutService)
  protected readonly windows = this.layout.windows
  protected readonly displayedWindows = this.layout.displayedWindows

  constructor() {
    effect((onCleanup) => {
      if (this.displayedWindows().length) return

      const timeout = setTimeout(() => {
        if (!this.displayedWindows().length && this.layout.currentRightSideBarTab() === TAB_MENU.WINDOWS) {
          this.layout.toggleRSideBar(false)
        }
      }, 1000)
      onCleanup(() => clearTimeout(timeout))
    })
  }

  onMaximize(window: AppWindow) {
    this.layout.restoreDialog(window.id)
  }

  onClose(ev: MouseEvent, window: AppWindow) {
    ev.preventDefault()
    ev.stopPropagation()
    const modal = this.layout.modalRefs.get(window.id)
    if (modal) {
      modal.content.onClose()
    }
  }

  onCloseAll() {
    for (const w of this.layout.windows()) {
      const modal = this.layout.modalRefs.get(w.id)
      if (modal) {
        modal.content.onClose()
      }
    }
  }
}
