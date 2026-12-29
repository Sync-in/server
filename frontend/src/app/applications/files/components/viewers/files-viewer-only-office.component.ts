import { HttpClient, HttpErrorResponse } from '@angular/common/http'
import { Component, computed, DestroyRef, inject, input, model, OnDestroy, OnInit, output, signal } from '@angular/core'
import { takeUntilDestroyed } from '@angular/core/rxjs-interop'
import { FILE_MODE } from '@sync-in-server/backend/src/applications/files/core/constants/operations'
import { EURO_OFFICE_APP_LOCK, ONLY_OFFICE_APP_LOCK } from '@sync-in-server/backend/src/applications/files/editors/only-office/only-office.constants'
import type { OnlyOfficeReqDto } from '@sync-in-server/backend/src/applications/files/editors/only-office/only-office.dtos'
import { API_ONLY_OFFICE_SETTINGS } from '@sync-in-server/backend/src/applications/files/editors/only-office/only-office.routes'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import type { FileChangeHandler } from '../../interfaces/file-viewer.interface'
import { FileModel } from '../../models/file.model'
import { FilesService } from '../../services/files.service'
import { fileLockPropsToString, hasSameFileLock } from '../utils/file-lock.utils'
import { OnlyOfficeComponent } from './utils/only-office.component'

@Component({
  selector: 'app-files-viewer-only-office',
  imports: [OnlyOfficeComponent],
  template: `
    @if (documentConfig(); as config) {
      <div [style.height.px]="currentHeight()" [style.color-scheme]="layout.getCurrentTheme()">
        <app-files-onlyoffice-document
          [id]="docId"
          [editorName]="officeEditorName()"
          [documentServerUrl]="config.documentServerUrl"
          [config]="config.config"
          (changesSent)="changesSent.emit()"
          (loadError)="loadError($event)"
        ></app-files-onlyoffice-document>
      </div>
    }
  `
})
export class FilesViewerOnlyOfficeComponent implements OnInit, OnDestroy {
  // OnlyOffice tracks instances by DOM ID, even when two viewers show the same file.
  private static nextViewerId = 0
  readonly file = input.required<FileModel>()
  readonly previewOnly = input(false)
  readonly fileChange = output<FileModel>()
  readonly loadFailed = output<void>()
  readonly changesSent = output<void>()
  readonly fileChangeHandler = input<FileChangeHandler | undefined>()
  readonly isReadonly = model.required<boolean>()
  readonly currentHeight = input.required<number>()
  protected readonly docId = `viewer-doc-${++FilesViewerOnlyOfficeComponent.nextViewerId}`
  protected readonly documentConfig = signal<OnlyOfficeReqDto | null>(null)
  private readonly http = inject(HttpClient)
  private readonly destroyRef = inject(DestroyRef)
  private readonly filesService = inject(FilesService)
  protected readonly layout = inject(LayoutService)
  private readonly store = inject(StoreService)
  // Keep the original user for lock ownership checks when the editor closes.
  private readonly editorUser = this.store.user()
  private shouldReconcileMetadata = false
  protected readonly officeEditorName = computed(() => (this.store.server().files.editors.onlyoffice ? ONLY_OFFICE_APP_LOCK : EURO_OFFICE_APP_LOCK))

  ngOnInit() {
    const revisionId = this.file().revisionPreview?.revisionId
    this.http
      .get<OnlyOfficeReqDto>(`${API_ONLY_OFFICE_SETTINGS}/${this.file().encodedPath}`, {
        params: { ...(revisionId && { revisionId }), ...(this.previewOnly() && { readOnly: '1' }) }
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => {
          if (!data) {
            this.handleLoadError('Unable to open document', 'Settings are missing')
            return
          }
          let lockChanged = false
          if (!revisionId && data.hasLock) {
            if (!hasSameFileLock(this.file().lock, data.hasLock)) {
              this.file().createLock(data.hasLock)
              lockChanged = true
            }
            this.layout.sendNotification('info', 'The file is locked', fileLockPropsToString(data.hasLock))
          }
          this.isReadonly.set(!!revisionId || data.config.editorConfig.mode === FILE_MODE.VIEW)
          this.shouldReconcileMetadata = !this.isReadonly()
          if (!this.isReadonly() && !this.file().lock && this.editorUser) {
            // Set lock on file
            this.file().createLock({
              owner: {
                login: this.editorUser.login,
                fullName: this.editorUser.fullName,
                email: this.editorUser.email
              },
              app: this.officeEditorName(),
              isExclusive: false
            })
            lockChanged = true
          }
          if (lockChanged) this.publishFile()
          data.config.editorConfig.lang = this.layout.getCurrentLanguage()
          data.config.editorConfig.region = data.config.editorConfig.lang
          data.config.editorConfig.customization ??= {}
          data.config.editorConfig.customization.uiTheme = `default-${this.layout.getCurrentTheme()}`
          data.config.editorConfig.customization.compactHeader = true
          data.config.editorConfig.customization.toolbarHideFileName = true
          this.documentConfig.set(data)
        },
        error: (e: HttpErrorResponse) => {
          this.handleLoadError(
            'Unable to open document',
            e.status === 404
              ? this.layout.translateString('office_editor_load_error', { editor: this.officeEditorName() })
              : (e.error?.message ?? e.message)
          )
        }
      })
  }

  loadError(e: { title: string; titleArgs: { editor: string }; message: string }): void {
    this.handleLoadError(this.layout.translateString(e.title, e.titleArgs), e.message)
  }

  private handleLoadError(title: string, message: string) {
    this.layout.sendNotification('error', title, message)
    this.loadFailed.emit()
  }

  ngOnDestroy() {
    if (this.shouldReconcileMetadata) {
      this.filesService.reconcileMetadataAfterEditorClose(this.file(), this.fileChangeHandler())
    }
    if (!this.isReadonly() && this.file().lock && this.file().lock.owner.login === this.editorUser?.login) {
      // Clear the local lock badge. The document server's callback releases the server lock.
      this.file().removeLock()
      this.file().updateNbBadges()
      this.fileChangeHandler()?.(this.file())
    }
  }

  private publishFile() {
    this.file().updateNbBadges()
    this.fileChange.emit(this.file())
  }
}
