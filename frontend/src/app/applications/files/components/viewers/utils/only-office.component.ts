import { Component, DestroyRef, inject, input, OnDestroy, OnInit, output } from '@angular/core'
import { FILE_MODE } from '@sync-in-server/backend/src/applications/files/core/constants/operations'
import type { OnlyOfficeConfig } from '@sync-in-server/backend/src/applications/files/editors/only-office/only-office.interfaces'
import loadScript from './only-office.utils'

@Component({
  selector: 'app-files-onlyoffice-document',
  template: '<div [id]="id()"></div>'
})
export class OnlyOfficeComponent implements OnInit, OnDestroy {
  readonly id = input.required<string>()
  readonly editorName = input.required<string>()
  readonly documentServerUrl = input.required<string>()
  readonly config = input.required<OnlyOfficeConfig>()
  readonly changesSent = output<void>()
  readonly loadError = output<{ title: string; titleArgs: { editor: string }; message: string }>()
  private readonly destroyRef = inject(DestroyRef)
  private editor?: { destroyEditor(): void }

  ngOnInit(): void {
    let url = this.documentServerUrl()
    if (!url.endsWith('/')) url += '/'
    const docApiUrl = `${url}web-apps/apps/api/documents/api.js`
    loadScript(docApiUrl)
      .then(() => this.onLoad())
      .catch(() => {
        this.onError(-2)
      })
  }

  ngOnDestroy() {
    this.editor?.destroyEditor()
  }

  private onLoad() {
    if (this.destroyRef.destroyed) return
    try {
      if (!window.DocsAPI) {
        this.onError(-3)
        return
      }

      const config: OnlyOfficeConfig = JSON.parse(JSON.stringify(this.config()))
      if (config.editorConfig?.mode === FILE_MODE.EDIT) {
        let modified = false
        config.events = {
          ...config.events,
          onDocumentStateChange: (event) => {
            // A clean state after an edit signals transfer to the editor server, before Sync-in receives the file.
            if (modified && event.data === false) this.changesSent.emit()
            modified = event.data
          }
        }
      }
      this.editor = window.DocsAPI.DocEditor(this.id(), config)
    } catch (err) {
      console.error(err)
      this.onError(-1)
    }
  }

  private onError(errorCode: number) {
    if (this.destroyRef.destroyed) return
    const error = {
      title: 'office_editor_unknown_error',
      titleArgs: { editor: this.editorName() },
      message: `Code: ${errorCode}`
    }

    switch (errorCode) {
      case -2:
        error.title = 'office_editor_load_error'
        error.message = 'The document server may be unreachable or the configuration is invalid'
        break
      case -3:
        error.title = 'office_editor_init_error'
        error.message = 'DocsAPI not available'
        break
    }

    this.loadError.emit(error)
  }
}
