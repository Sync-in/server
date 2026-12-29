import { HttpClient, HttpErrorResponse } from '@angular/common/http'
import {
  Component,
  DestroyRef,
  effect,
  ElementRef,
  HostListener,
  inject,
  input,
  model,
  OnDestroy,
  OnInit,
  output,
  Renderer2,
  signal,
  untracked,
  viewChild
} from '@angular/core'
import { takeUntilDestroyed } from '@angular/core/rxjs-interop'
import { FILE_MODE } from '@sync-in-server/backend/src/applications/files/core/constants/operations'
import { COLLABORA_APP_LOCK } from '@sync-in-server/backend/src/applications/files/editors/collabora-online/collabora-online.constants'
import type { CollaboraOnlineReqDto } from '@sync-in-server/backend/src/applications/files/editors/collabora-online/collabora-online.dtos'
import { API_COLLABORA_ONLINE_SETTINGS } from '@sync-in-server/backend/src/applications/files/editors/collabora-online/collabora-online.routes'
import { USER_THEME } from '@sync-in-server/backend/src/applications/users/constants/user-preferences'
import { L10nTranslateDirective } from 'angular-l10n'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import type { FileChangeHandler } from '../../interfaces/file-viewer.interface'
import { FileModel } from '../../models/file.model'
import { FilesService } from '../../services/files.service'
import { fileLockPropsToString, hasSameFileLock } from '../utils/file-lock.utils'
import type { CollaboraEditorEvent } from './interfaces/files-viewer-collabora-online.interface'

@Component({
  selector: 'app-files-viewer-collabora-online',
  imports: [L10nTranslateDirective],
  template: `
    @if (documentServerUrl(); as serverUrl) {
      <div class="app-collabora-online-border" [style.height.px]="currentHeight()">
        <div #frameContainer class="collabora-scaling" [class.nextcloud-theme]="nextcloudThemeActive()"></div>
        <form #documentForm [action]="serverUrl" method="post" hidden>
          <input type="hidden" name="ui_defaults" [value]="collaboraUiDefaults()" />
          <input type="hidden" name="theme" value="nextcloud" />
        </form>
      </div>
    } @else {
      <div [style.height.px]="currentHeight()" class="d-flex align-items-center justify-content-center" role="status">
        <span class="spinner-border text-primary" aria-hidden="true"></span>
        <span class="visually-hidden" l10nTranslate>Loading...</span>
      </div>
    }
  `,
  styles: [
    `
      .collabora-scaling {
        transform: scale(0.9);
        transform-origin: 0 0;
        width: calc(100% / 0.9);
        height: calc(100% / 0.9);
      }

      @media (hover: hover) and (pointer: fine) {
        .collabora-scaling.nextcloud-theme {
          /* Crop the Nextcloud desktop border and give its space back to the editor. */
          --nextcloud-top-border: 8px;
          clip-path: inset(var(--nextcloud-top-border) 0 0);
          transform: scale(0.9) translateY(calc(-1 * var(--nextcloud-top-border)));
          height: calc(100% / 0.9 + var(--nextcloud-top-border));
        }
      }
    `
  ]
})
export class FilesViewerCollaboraOnlineComponent implements OnInit, OnDestroy {
  // The WOPI form must target a distinct iframe even when the file is open in another dialog.
  private static nextViewerId = 0
  private readonly frameName = `collabora-frame-${++FilesViewerCollaboraOnlineComponent.nextViewerId}`
  readonly file = input.required<FileModel>()
  readonly previewOnly = input(false)
  readonly fileChange = output<FileModel>()
  readonly loadFailed = output<void>()
  readonly saveRequested = output<void>()
  readonly fileChangeHandler = input<FileChangeHandler | undefined>()
  readonly isReadonly = model.required<boolean>()
  readonly currentHeight = input<number>()
  protected readonly documentServerUrl = signal<string | null>(null)
  protected readonly collaboraUiDefaults = signal('')
  protected readonly nextcloudThemeActive = signal(false)
  private readonly http = inject(HttpClient)
  private readonly destroyRef = inject(DestroyRef)
  private readonly filesService = inject(FilesService)
  private readonly layout = inject(LayoutService)
  private readonly renderer = inject(Renderer2)
  // The viewer may close after navigation switches to a different identity.
  private readonly editorUser = inject(StoreService).user()
  private documentFrame: HTMLIFrameElement = null
  private documentServerOrigin: string | null = null
  private shouldReconcileMetadata = false
  private readonly frameContainer = viewChild<ElementRef<HTMLDivElement>>('frameContainer')
  private readonly documentForm = viewChild<ElementRef<HTMLFormElement>>('documentForm')

  constructor() {
    effect((onCleanup) => {
      const container = this.frameContainer()?.nativeElement
      const form = this.documentForm()?.nativeElement
      if (!container || !form) return

      const frame = this.renderer.createElement('iframe') as HTMLIFrameElement
      // Chromium requires the frame name to be set before insertion for form target resolution.
      this.renderer.setProperty(frame, 'name', this.frameName)
      this.renderer.setAttribute(
        frame,
        'title',
        untracked(() => this.file().name)
      )
      this.renderer.addClass(frame, 'app-viewer-iframe')
      this.renderer.setAttribute(frame, 'allow', 'clipboard-read *; clipboard-write *; fullscreen')
      this.renderer.setStyle(frame, 'height', '100%')
      this.renderer.appendChild(container, frame)
      this.documentFrame = frame
      onCleanup(() => {
        this.documentFrame = null
        this.renderer.removeChild(container, frame)
      })
      this.renderer.setProperty(form, 'target', this.frameName)
      form.submit()
    })
  }

  ngOnInit() {
    const revisionId = this.file().revisionPreview?.revisionId
    this.http
      .get<CollaboraOnlineReqDto>(`${API_COLLABORA_ONLINE_SETTINGS}/${this.file().encodedPath}`, {
        params: { ...(revisionId && { revisionId }), ...(this.previewOnly() && { readOnly: '1' }) }
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => {
          if (!data) {
            this.handleLoadError('Settings are missing')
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
          this.isReadonly.set(!!revisionId || data.mode === FILE_MODE.VIEW)
          this.shouldReconcileMetadata = !this.isReadonly()
          if (!this.isReadonly() && !this.file().lock && this.editorUser) {
            // Set lock on file
            this.file().createLock({
              owner: {
                login: this.editorUser.login,
                fullName: this.editorUser.fullName,
                email: this.editorUser.email
              },
              app: COLLABORA_APP_LOCK,
              isExclusive: false
            })
            lockChanged = true
          }
          if (lockChanged) this.publishFile()
          const documentServerUrl = new URL(data.documentServerUrl)
          documentServerUrl.searchParams.set('lang', this.layout.getCurrentLanguage())
          const theme = this.layout.getCurrentTheme()
          if (theme === USER_THEME.DARK) {
            // Collabora renders its loading screen before applying the form's UI defaults.
            documentServerUrl.searchParams.set('darkTheme', 'true')
          }
          this.documentServerOrigin = documentServerUrl.origin
          // Give Sync-in's theme priority over Collabora's saved preference at startup.
          this.collaboraUiDefaults.set(`UITheme=${theme};SavedUIState=false;`)
          this.documentServerUrl.set(documentServerUrl.toString())
        },
        error: (e: HttpErrorResponse) => this.handleLoadError(e.error?.message ?? e.message)
      })
  }

  private handleLoadError(message: string) {
    this.layout.sendNotification('error', 'Unable to open document', message)
    this.loadFailed.emit()
  }

  @HostListener('window:message', ['$event'])
  onEditorMessage(event: MessageEvent) {
    if (!this.documentFrame?.contentWindow || event.source !== this.documentFrame.contentWindow || event.origin !== this.documentServerOrigin) return

    let data: CollaboraEditorEvent
    try {
      data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data
    } catch {
      return
    }
    if (data?.MessageId === 'UI_Save' && typeof event.data === 'string' && !this.isReadonly()) {
      // UI_Save reports the user's action before the WOPI write finishes.
      this.saveRequested.emit()
    }
    if (data?.MessageId !== 'Doc_Title') return

    // Collabora can ignore the requested theme. The reported branding determines whether to crop.
    const productName = data.Values?.ProductName
    this.nextcloudThemeActive.set(typeof productName === 'string' && /^Nextcloud Office(?: (?:Writer|Calc|Impress|Draw))?$/.test(productName))
  }

  ngOnDestroy() {
    if (this.shouldReconcileMetadata) {
      this.filesService.reconcileMetadataAfterEditorClose(this.file(), this.fileChangeHandler())
    }
    if (!this.isReadonly() && this.file().lock && this.file().lock.owner.login === this.editorUser?.login) {
      // Clear the local lock badge. Collabora releases the server lock through WOPI.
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
