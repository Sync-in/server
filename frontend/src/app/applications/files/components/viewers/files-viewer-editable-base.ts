import { HttpClient, HttpErrorResponse } from '@angular/common/http'
import { computed, DestroyRef, Directive, HostListener, inject, input, model, OnDestroy, output, signal, viewChildren } from '@angular/core'
import { takeUntilDestroyed } from '@angular/core/rxjs-interop'
import { CACHE_LOCK_FILE_TTL } from '@sync-in-server/backend/src/applications/files/core/constants/cache'
import type { FileLockProps } from '@sync-in-server/backend/src/applications/files/core/interfaces/file-props.interface'
import { L10N_LOCALE, L10nLocale } from 'angular-l10n'
import { TooltipDirective } from 'ngx-bootstrap/tooltip'
import { catchError, EMPTY, exhaustMap, filter, firstValueFrom, Subscription, tap, timer } from 'rxjs'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import { MAX_CLIENT_EDITOR_FILE_SIZE } from '../../files.constants'
import type { FileChangeHandler } from '../../interfaces/file-viewer.interface'
import { FileModel } from '../../models/file.model'
import { FilesService } from '../../services/files.service'
import { FilesUploadService } from '../../services/files-upload.service'
import { fileLockPropsToString } from '../utils/file-lock.utils'

const LOCK_REFRESH_INTERVAL_MS = (CACHE_LOCK_FILE_TTL * 1_000) / 6
const HTTP_STATUS_LOCKED = 423

@Directive()
export abstract class FilesViewerEditableBase implements OnDestroy {
  readonly currentHeight = input.required<number>()
  readonly file = input.required<FileModel>()
  readonly fileChange = output<FileModel>()
  readonly contentSaved = output<void>()
  readonly versionPreviewCanceled = output<void>()
  readonly fileChangeHandler = input<FileChangeHandler | undefined>()
  readonly isWriteable = input.required<boolean>()
  readonly isReadonly = model.required<boolean>()
  readonly dialogId = input<string>()
  protected readonly isSupported = signal(false)
  protected readonly isModified = signal(false)
  protected readonly isSaving = signal(false)
  readonly hasPendingChanges = computed(() => this.isModified() || this.isSaving())
  private readonly changingLock = signal(false)
  readonly versionNavigationBusy = computed(() => this.isSaving() || this.changingLock() || this.isPreparingVersionPreview())
  readonly blocksVersionSwitch = computed(() => this.isModified() || this.versionNavigationBusy())
  private readonly unsavedChangesAction = signal<'close' | (() => void) | undefined>(undefined)
  protected readonly warnOnUnsavedChanges = computed(() => this.unsavedChangesAction() !== undefined)
  readonly versionPreviewConfirmationOpen = computed(() => typeof this.unsavedChangesAction() === 'function')
  protected readonly layout = inject(LayoutService)
  protected readonly currentTheme = computed(() => this.layout.getCurrentTheme())
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected readonly http = inject(HttpClient)
  protected readonly filesService = inject(FilesService)
  private readonly userStore = inject(StoreService)
  private readonly tooltips = viewChildren(TooltipDirective)
  protected readonly filesUpload = inject(FilesUploadService)
  protected readonly destroyRef = inject(DestroyRef)
  private lockRefreshSubscription: Subscription | null = null
  private lockRefreshWarningSent = false
  private isDestroyed = false
  private unlockPromise: Promise<boolean> | null = null

  ngOnDestroy() {
    this.stopLockRefresh()
    this.isDestroyed = true
    // Fallback for programmatic closes that bypass onClose().
    if (this.usesFileLock() && !this.isReadonly() && this.file().lock) {
      void this.unlockFile()
    }
  }

  @HostListener('window:pagehide', ['$event'])
  protected onPageHide(event: PageTransitionEvent) {
    if (!event.persisted) {
      this.unlockFileOnPageUnload()
    }
  }

  protected abstract currentFileContent(): string

  protected abstract onContentLoaded(content: string): void

  protected onContentSaved(_content: string): void {
    return
  }

  protected onContentLoadError(e: HttpErrorResponse): void {
    this.layout.sendNotification('error', 'Unable to open document', this.file().name, e)
  }

  protected onSaveFinished(_success: boolean): void {
    return
  }

  protected async toggleReadonly() {
    if (this.changingLock()) return
    if (!this.isReadonly()) {
      await this.leaveEditMode()
    } else if (await this.lockFile()) {
      this.isReadonly.set(false)
    }
  }

  async leaveEditModeForPreview(): Promise<boolean> {
    if (this.blocksVersionSwitch()) return false
    // Release the edit lock before showing a revision or restoring the file.
    return this.isReadonly() || (await this.leaveEditMode())
  }

  protected isPreparingVersionPreview(): boolean {
    return false
  }

  promptSaveBeforeVersionPreview(preview: () => void): boolean {
    if (!this.isModified()) return false
    this.unsavedChangesAction.set(preview)
    return true
  }

  protected confirmUnsavedChanges() {
    const action = this.unsavedChangesAction()
    if (action === 'close') this.save(true)
    else if (action) this.save(false, action)
  }

  protected saveFromShortcut() {
    if (this.versionPreviewConfirmationOpen()) {
      this.confirmUnsavedChanges()
    } else {
      this.save()
    }
  }

  protected dismissUnsavedChanges() {
    const canceledVersionPreview = this.versionPreviewConfirmationOpen()
    this.unsavedChangesAction.set(undefined)
    if (canceledVersionPreview) this.versionPreviewCanceled.emit()
  }

  private async leaveEditMode(): Promise<boolean> {
    this.changingLock.set(true)
    try {
      if (!(await this.unlockFile())) return false
      this.isReadonly.set(true)
      return true
    } finally {
      this.changingLock.set(false)
    }
  }

  protected save(exit = false, preview?: () => void) {
    if (!this.canSave()) return
    const content = this.currentFileContent()
    const contentSize = new Blob([content]).size
    if (contentSize >= MAX_CLIENT_EDITOR_FILE_SIZE) {
      this.onSaveFinished(false)
      this.layout.sendNotification('warning', 'Unable to save document', 'File size limit exceeded')
      return
    }
    this.isSaving.set(true)
    this.filesUpload.uploadFileContent(this.file(), content, true).subscribe({
      next: () => {
        if (this.isDestroyed) return
        this.onContentSaved(content)
        // The editor may have changed while this content snapshot was uploading.
        // Only mark it clean when the current content still matches that snapshot.
        this.isModified.set(this.currentFileContent() !== content)
        this.isSaving.set(false)
        // Canceling the prompt during the upload clears the pending version action.
        const openPreview = this.unsavedChangesAction() === preview ? preview : undefined
        this.unsavedChangesAction.set(undefined)
        if (exit && !this.isModified()) {
          this.onClose().catch(console.error)
        } else {
          this.onSaveFinished(true)
        }
        this.file().updateSize(contentSize)
        this.file().updateHTimeAgo()
        this.publishFile()
        this.contentSaved.emit()
        if (!this.hasPendingChanges()) openPreview?.()
      },
      error: (e: HttpErrorResponse) => {
        if (this.isDestroyed) return
        this.isSaving.set(false)
        this.onSaveFinished(false)
        this.layout.sendNotification('error', 'Unable to save document', e.error.message)
      }
    })
  }

  protected canSave(): boolean {
    return this.canEditContent() && this.isModified()
  }

  protected canEditContent(): boolean {
    return !this.isReadonly() && this.isWriteable() && !this.isSaving() && !this.changingLock()
  }

  protected canRestoreEditorFocus(): boolean {
    return !document.activeElement?.closest('.files-viewer-search')
  }

  protected usesFileLock(): boolean {
    return true
  }

  requestClose(): void {
    if (this.isModified()) {
      this.unsavedChangesAction.set('close')
      const dialogId = this.dialogId() ?? this.file().viewerDialogId()
      if (this.layout.windows().some((window) => window.id === dialogId)) {
        this.layout.restoreDialog(dialogId)
      }
    } else {
      this.unsavedChangesAction.set(undefined)
      this.onClose().catch(console.error)
    }
  }

  protected hideTooltips(): void {
    this.tooltips().forEach((tooltip: TooltipDirective) => tooltip.hide())
  }

  protected isActiveDialog(): boolean {
    return this.layout.isDialogActive(this.dialogId() ?? this.file().viewerDialogId())
  }

  protected async onClose() {
    if (this.isSaving()) return
    if (this.usesFileLock() && !this.isReadonly() && !(await this.unlockFile())) return
    this.layout.closeDialog(null, this.dialogId() ?? this.file().viewerDialogId())
  }

  protected async loadContent() {
    if (!this.isReadonly()) {
      await this.lockFile()
    }
    if (this.isDestroyed) return
    this.http
      .get(this.file().dataUrl, { responseType: 'text' })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data: string) => this.onContentLoaded(data),
        error: (e: HttpErrorResponse) => this.onContentLoadError(e)
      })
  }

  protected async lockFile(): Promise<boolean> {
    if (!this.isSupported() || !this.isWriteable() || this.changingLock()) return false
    this.changingLock.set(true)
    try {
      const lock: FileLockProps = await firstValueFrom(this.filesService.lock(this.file()))
      if (this.isDestroyed) {
        this.file().createLock(lock)
        if (!(await this.unlockFile())) {
          this.file().updateNbBadges()
          this.publishFile()
        }
        return false
      }
      this.setFileLock(lock)
      this.startLockRefresh()
      return true
    } catch (e) {
      if (!this.isDestroyed) this.lockError(e as HttpErrorResponse)
      return false
    } finally {
      this.changingLock.set(false)
    }
  }

  protected unlockFile(): Promise<boolean> {
    this.stopLockRefresh()
    if (!this.file().lock) return Promise.resolve(true)
    // Close, toggle and destroy paths must await the same request instead of racing each other.
    if (this.unlockPromise) return this.unlockPromise

    this.unlockPromise = this.releaseLock()
      .then((success) => {
        if (!success && !this.isDestroyed && !this.isReadonly()) this.startLockRefresh()
        return success
      })
      .finally(() => {
        this.unlockPromise = null
      })
    return this.unlockPromise
  }

  private startLockRefresh() {
    if (this.lockRefreshSubscription || this.isDestroyed || !this.isWriteable() || !this.file().lock) return
    this.lockRefreshWarningSent = false
    this.lockRefreshSubscription = timer(LOCK_REFRESH_INTERVAL_MS, LOCK_REFRESH_INTERVAL_MS)
      .pipe(
        filter(() => !this.isReadonly() && this.isWriteable() && !!this.file().lock),
        exhaustMap(() =>
          this.filesService.lock(this.file()).pipe(
            tap((lock: FileLockProps) => {
              this.lockRefreshWarningSent = false
              this.setFileLock(lock)
            }),
            catchError((e: HttpErrorResponse) => {
              this.handleLockRefreshError(e)
              return EMPTY
            })
          )
        )
      )
      .subscribe()
  }

  private stopLockRefresh() {
    this.lockRefreshSubscription?.unsubscribe()
    this.lockRefreshSubscription = null
  }

  private handleLockRefreshError(e: HttpErrorResponse) {
    if (e.status === HTTP_STATUS_LOCKED) {
      this.stopLockRefresh()
      this.lockError(e)
      return
    }
    if (!this.lockRefreshWarningSent) {
      this.lockRefreshWarningSent = true
      this.layout.sendNotification('warning', this.file().name, 'Service unavailable', e)
    }
  }

  private async releaseLock(): Promise<boolean> {
    try {
      await firstValueFrom(this.filesService.unlock(this.file()))
      this.setFileLock()
      return true
    } catch (e) {
      // Keep the local lock and the editor state intact so a later close or toggle can retry.
      this.layout.sendNotification('warning', 'Unable to unlock file', this.file().name, e as HttpErrorResponse)
      return false
    }
  }

  private unlockFileOnPageUnload() {
    // Firefox may cancel this request when closing the tab before it reaches the backend.
    if (this.isReadonly() || !this.file().lock) return
    // Reuse an existing unlock promise so destruction cannot start a competing request.
    void this.unlockFile()
  }

  private lockError(e: HttpErrorResponse) {
    this.stopLockRefresh()
    // Lock availability is independent from editor support: keep the viewer read-only and retryable.
    this.isReadonly.set(true)
    if (e.error?.owner) {
      const lock: FileLockProps = e.error
      this.setFileLock(lock)
      if (lock.owner.login !== this.userStore.user()?.login) {
        this.layout.sendNotification('info', 'The file is locked', fileLockPropsToString(lock))
      }
    } else {
      this.layout.sendNotification('warning', this.file().name, e.error.message)
    }
  }

  private setFileLock(lock?: FileLockProps) {
    const file = this.file()
    if (lock) {
      file.createLock(lock)
    } else {
      file.removeLock()
    }
    file.updateNbBadges()
    this.publishFile()
  }

  private publishFile() {
    if (this.isDestroyed) {
      this.fileChangeHandler()?.(this.file())
      return
    }
    this.fileChange.emit(this.file())
  }
}
