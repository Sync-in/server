import { NgTemplateOutlet } from '@angular/common'
import { HttpErrorResponse, HttpStatusCode } from '@angular/common/http'
import {
  afterNextRender,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  Injector,
  input,
  output,
  signal,
  TemplateRef,
  viewChild
} from '@angular/core'
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop'
import {
  LucideArchiveArrowUp,
  LucideArrowDown,
  LucideDynamicIcon,
  LucideEllipsis,
  LucideEye,
  LucideHardDriveDownload,
  LucideRotateCw,
  LucideSpellCheck,
  LucideTrash,
  LucideUserRound,
  LucideX
} from '@lucide/angular'
import {
  FILE_VERSION_COPY_DESTINATION_EXISTS,
  FILE_VERSION_HISTORY_CHANGED,
  FILE_VERSION_LABEL_MAX_LENGTH
} from '@sync-in-server/backend/src/applications/files/versions/constants/versions'
import type { FileVersionListItem } from '@sync-in-server/backend/src/applications/files/versions/interfaces/file-version-access.interface'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { BsDropdownModule } from 'ngx-bootstrap/dropdown'
import { BsModalRef } from 'ngx-bootstrap/modal'
import {
  catchError,
  EMPTY,
  finalize,
  from,
  map,
  NEVER,
  type Observable,
  of,
  retry,
  startWith,
  Subject,
  switchMap,
  take,
  takeUntil,
  tap,
  throwError,
  timer
} from 'rxjs'
import { AutofocusDirective } from '../../../../common/directives/auto-focus.directive'
import { AutoResizeDirective } from '../../../../common/directives/auto-resize.directive'
import { TimeDateFormatPipe } from '../../../../common/pipes/time-date-format.pipe'
import { ToBytesPipe } from '../../../../common/pipes/to-bytes.pipe'
import { pathSlice } from '../../../../common/utils/functions'
import { dJs } from '../../../../common/utils/time'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import type { FileModel } from '../../../files/models/file.model'
import { FilesService } from '../../../files/services/files.service'
import { UserAvatarComponent } from '../../../users/components/utils/user-avatar.component'
import { userAvatarUrl } from '../../../users/user.functions'
import type { VersionNameTarget } from '../../interfaces/version-name-target.interface'
import type { RestoredVersionFile, VersionRestore } from '../../interfaces/version-restore.interface'
import { canShowFileVersions, suggestedVersionCopyName } from '../../utils/file-versions.utils'

@Component({
  selector: 'app-versions-selection',
  imports: [
    AutofocusDirective,
    AutoResizeDirective,
    BsDropdownModule,
    L10nTranslateDirective,
    L10nTranslatePipe,
    LucideDynamicIcon,
    NgTemplateOutlet,
    TimeDateFormatPipe,
    ToBytesPipe,
    UserAvatarComponent
  ],
  templateUrl: 'versions-selection.component.html',
  styleUrl: 'versions-selection.component.scss'
})
export class VersionsSelectionComponent {
  private static nextViewerHistoryId = 0

  readonly viewerFile = input<FileModel>()
  readonly viewerHistoryOpen = input(false)
  readonly viewerSwitchBlocked = input(false)
  readonly viewerRestoreBlocked = input(false)
  readonly mustCloseEditorToRestore = input(false)
  readonly promptViewerSave = input<(action: () => void) => boolean>()
  readonly prepareViewerRestore = input<() => Promise<boolean>>()
  readonly activeRevisionId = input<string>()
  readonly previewRevision = output<FileModel | undefined>()
  readonly restoredFile = output<RestoredVersionFile>()
  readonly closeHistory = output<void>()
  private readonly store = inject(StoreService)
  private readonly layout = inject(LayoutService)
  protected readonly filesService = inject(FilesService)
  private readonly destroyRef = inject(DestroyRef)
  private readonly injector = inject(Injector)
  private readonly versionsTitle = viewChild<ElementRef<HTMLElement>>('versionsTitle')
  private readonly closeHistoryButton = viewChild<ElementRef<HTMLButtonElement>>('closeHistoryButton')
  private readonly copyNameInput = viewChild<ElementRef<HTMLInputElement>>('copyNameInput')
  private readonly pageSize = 25
  private readonly pages = new Subject<string | undefined>()
  private failedBefore?: string
  private restoreDialog?: BsModalRef
  private nameDialog?: BsModalRef
  private deleteDialog?: BsModalRef
  private previewTrigger?: HTMLButtonElement
  // Keep the previous file's revisions and delete permission out of the new selection.
  private readonly deleteAllowed = signal(false)
  private readonly historyPath = signal<string | undefined>(undefined)
  private readonly loadedVersions = signal<FileVersionListItem[]>([])
  // Mount dropdowns outside the scrollable list, inside the owning viewer dialog.
  protected readonly viewerHistoryId = `viewer-version-history-${++VersionsSelectionComponent.nextViewerHistoryId}`
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected readonly icons = {
    LucideArchiveArrowUp,
    LucideArrowDown,
    LucideEllipsis,
    LucideEye,
    LucideHardDriveDownload,
    LucideRotateCw,
    LucideSpellCheck,
    LucideTrash,
    LucideUserRound,
    LucideX
  }
  protected readonly file = computed(() => this.viewerFile() ?? (canShowFileVersions(this.store) ? this.store.filesSelection()[0] : undefined), {
    equal: () => false
  })
  protected readonly canOpen = computed(() => this.filesService.canOpenRevision(this.file()))
  readonly versions = computed<readonly FileVersionListItem[]>(() => (this.file()?.encodedPath === this.historyPath() ? this.loadedVersions() : []))
  protected readonly loading = signal(true)
  protected readonly loadFailed = signal(false)
  protected readonly hasMore = signal(false)
  protected readonly canRestore = signal(false)
  protected readonly canRestoreCopy = signal(false)
  protected readonly canDelete = computed(() => this.deleteAllowed() && this.file()?.encodedPath === this.historyPath())
  protected readonly restoring = signal(false)
  protected readonly waitingForRestoreLock = signal(false)
  protected readonly restoreTarget = signal<VersionRestore | undefined>(undefined)
  protected readonly restoreAsCopy = signal(false)
  protected readonly restoreCopyName = signal('')
  protected readonly copyNameConflict = signal(false)
  protected readonly canStartRestore = computed(
    () => !this.viewerSwitchBlocked() && !this.restoring() && (this.canRestore() || this.canRestoreCopy())
  )
  protected readonly restoreUnavailable = computed(() => {
    const target = this.restoreTarget()
    if (!target || this.restoring() || this.viewerRestoreBlocked() || target.path !== this.file()?.path) {
      return true
    }
    return this.restoreAsCopy() ? !this.canRestoreCopy() || this.copyNameConflict() : !this.canRestore()
  })
  protected readonly nameTarget = signal<VersionNameTarget | undefined>(undefined)
  protected readonly versionName = signal('')
  protected readonly savingName = signal(false)
  protected readonly deleteTarget = signal<
    { encodedPath: string; file: FileModel; revisionId: string; version: FileVersionListItem | null } | undefined
  >(undefined)
  protected readonly deleting = signal(false)
  protected readonly maxNameLength = FILE_VERSION_LABEL_MAX_LENGTH

  constructor() {
    // Keep the current history when the file's metadata changes.
    toObservable(computed(() => this.file()?.encodedPath))
      .pipe(
        switchMap((encodedPath) => {
          this.loadedVersions.set([])
          this.deleteAllowed.set(false)
          this.historyPath.set(encodedPath)
          this.hasMore.set(false)
          this.canRestore.set(false)
          this.canRestoreCopy.set(false)
          if (!encodedPath) return EMPTY

          return this.pages.pipe(
            startWith(undefined),
            switchMap((before) => this.loadPage(encodedPath, before))
          )
        }),
        takeUntilDestroyed()
      )
      .subscribe()

    this.destroyRef.onDestroy(() => {
      this.closeRestoreDialog()
      this.closeNameDialog()
      this.closeDeleteDialog()
    })
  }

  protected avatarUrl(login: string): string {
    return userAvatarUrl(encodeURIComponent(login))
  }

  protected showCurrentVersion() {
    if (this.viewerFile() && !this.viewerSwitchBlocked()) this.previewRevision.emit(undefined)
  }

  protected async openRevision(version: FileVersionListItem, trigger?: HTMLButtonElement): Promise<void> {
    const file = this.file()
    if (!file || !this.canOpen() || this.viewerSwitchBlocked()) return
    const revisionFile = this.filesService.revisionPreviewFile(file, version)
    if (this.viewerFile()) {
      this.previewTrigger = trigger
      this.previewRevision.emit(revisionFile)
      return
    }

    await this.filesService.openViewerDialog(revisionFile, [file], '', undefined, file)
  }

  focusPreviewTrigger() {
    afterNextRender(
      () => {
        const focusTarget =
          this.previewTrigger?.isConnected && !this.previewTrigger.disabled ? this.previewTrigger : this.closeHistoryButton()?.nativeElement
        focusTarget?.focus({ preventScroll: true })
      },
      { injector: this.injector }
    )
  }

  loadMore() {
    if (!this.loading()) this.pages.next(this.versions().at(-1)?.revisionId)
  }

  refresh() {
    if (this.file()) this.pages.next(undefined)
  }

  retry() {
    if (!this.loading()) this.pages.next(this.failedBefore)
  }

  protected confirmRestore(version: FileVersionListItem, template: TemplateRef<unknown>, trigger: HTMLButtonElement) {
    const file = this.file()
    if (!file || !this.canStartRestore() || this.restoreDialog) return

    const path = file.path
    const openConfirmation = () => {
      if (
        this.destroyRef.destroyed ||
        this.file()?.path !== path ||
        file.path !== path ||
        !this.canStartRestore() ||
        this.viewerRestoreBlocked() ||
        this.restoreDialog
      ) {
        return
      }
      this.restoreAsCopy.set(!this.canRestore())
      this.restoreCopyName.set(this.canRestoreCopy() ? suggestedVersionCopyName(file.name, version.writtenAt ?? version.capturedAt) : '')
      this.copyNameConflict.set(false)
      this.restoreTarget.set({ file, path, version })
      this.restoreDialog = this.layout.openDialog(
        template,
        'sm',
        {},
        {
          ariaLabelledBy: 'version-restore-dialog-title',
          closeInterceptor: () => this.layout.closeModalInterceptor(!this.restoring())
        }
      )
      this.restoreDialog.onHidden?.pipe(take(1)).subscribe(() => {
        this.restoreDialog = undefined
        this.restoreTarget.set(undefined)
      })
    }
    // Let the viewer propagate its cleared saving or export state before opening the dialog.
    if (this.promptViewerSave()?.(() => afterNextRender(openConfirmation, { injector: this.injector }))) {
      this.previewTrigger = trigger
    } else {
      openConfirmation()
    }
  }

  protected closeRestoreDialog() {
    if (this.restoreDialog) this.layout.closeDialog(null, this.restoreDialog.id)
  }

  protected updateRestoreCopyName(name: string) {
    this.restoreCopyName.set(name)
    this.copyNameConflict.set(false)
  }

  protected restore() {
    const target = this.restoreTarget()
    if (!target || target.file.path !== target.path || this.restoreUnavailable()) return

    const asCopy = this.restoreAsCopy()
    const previousLock = target.file.lock
    const request: Observable<{ path: string } | void> = asCopy
      ? this.filesService.restoreVersionAsCopy(target.file.encodedPath, target.version.revisionId, this.restoreCopyName())
      : this.filesService.restoreVersion(target.file.encodedPath, target.version.revisionId)
    // Let the restore endpoint arbitrate the lock while the Office server finishes closing the session.
    const restoreRequest = this.mustCloseEditorToRestore()
      ? request.pipe(
          retry({
            count: 15,
            delay: (error: HttpErrorResponse) => {
              if (error.status !== HttpStatusCode.Locked) return throwError(() => error)
              this.waitingForRestoreLock.set(true)
              return timer(1_000)
            }
          }),
          takeUntil(this.restoreDialog?.onHide ?? NEVER),
          takeUntilDestroyed(this.destroyRef),
          finalize(() => this.waitingForRestoreLock.set(false))
        )
      : request
    this.restoring.set(true)
    const prepare = this.prepareViewerRestore()
    // Recheck the target after waiting for the viewer to release its edit lock.
    const preparedRequest = prepare
      ? from(prepare()).pipe(
          switchMap((ready) =>
            ready && !this.destroyRef.destroyed && this.restoreTarget() === target && this.file()?.path === target.path && this.canRestore()
              ? restoreRequest
              : EMPTY
          )
        )
      : restoreRequest
    preparedRequest
      .pipe(
        switchMap((copy) => {
          this.closeRestoreDialog()
          if (copy) {
            const fileName = pathSlice(copy.path, -1)
            this.layout.sendNotification('success', 'Version restored as a copy', fileName)
            this.store.filesOnEvent.next({ filePath: pathSlice(copy.path, 0, -1), fileName, focus: true, reload: true })
            return EMPTY
          }
          // A successful restore has already acquired and released an exclusive lock.
          if (previousLock?.isExclusive && target.file.lock === previousLock && this.viewerFile()?.path === target.path) {
            target.file.removeLock()
            this.filesService.notifyFileLockChange(target.file)
          }
          this.layout.sendNotification('success', 'Version restored', `${target.file.name} · ${dJs(target.version.capturedAt).format('LLL')}`)
          if (this.file()?.path === target.path) this.pages.next(undefined)
          // Reload the restored content in the viewer even if refreshing its metadata fails.
          return this.filesService.getFileProps(target.path).pipe(catchError(() => of(undefined)))
        }),
        finalize(() => this.restoring.set(false))
      )
      .subscribe({
        next: (props) => {
          if (target.file.path !== target.path) return
          if (props) {
            target.file.mtime = props.file.mtime
            target.file.updateHTimeAgo(props.file.mtime)
            target.file.updateSize(props.file.size)
            this.filesService.notifyFileContentChange(target.file)
          }
          if (!this.destroyRef.destroyed && this.viewerFile()?.path === target.path) {
            this.restoredFile.emit({ file: target.file, permissions: props?.permissions })
          }
        },
        error: (error: HttpErrorResponse) => {
          if (asCopy && error.status === HttpStatusCode.Conflict && error.error?.code === FILE_VERSION_COPY_DESTINATION_EXISTS) {
            this.copyNameConflict.set(true)
            if (!this.destroyRef.destroyed) afterNextRender(() => this.copyNameInput()?.nativeElement.focus(), { injector: this.injector })
          } else if (error.status === HttpStatusCode.Locked && this.viewerFile()) {
            this.layout.sendNotification('warning', 'Versions', 'Temporarily locked')
          } else {
            this.layout.sendNotification('error', 'Versions', 'Unable to restore version', error)
          }
        }
      })
  }

  protected editVersionName(version: FileVersionListItem, template: TemplateRef<unknown>) {
    const encodedPath = this.file()?.encodedPath
    if (!encodedPath || !this.canRestore() || this.loading() || this.savingName() || this.nameDialog) return
    this.nameTarget.set({ encodedPath, version })
    this.versionName.set(version.name ?? '')
    this.nameDialog = this.layout.openDialog(template, 'sm', {}, { ariaLabelledBy: 'version-name-dialog-title' })
    this.nameDialog.onHidden?.pipe(take(1)).subscribe(() => {
      this.nameDialog = undefined
      this.nameTarget.set(undefined)
    })
  }

  protected closeNameDialog() {
    if (this.nameDialog) this.layout.closeDialog(null, this.nameDialog.id)
  }

  protected saveVersionName(name: string | null) {
    const target = this.nameTarget()
    if (!target || target.encodedPath !== this.file()?.encodedPath || !this.canRestore() || this.savingName()) return

    if (name !== null && (!name.length || name.length > this.maxNameLength || name === target.version.name)) return

    this.savingName.set(true)
    this.filesService
      .setVersionName(target.encodedPath, target.version.revisionId, name)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.savingName.set(false))
      )
      .subscribe({
        next: () => {
          this.closeNameDialog()
          if (this.file()?.encodedPath === target.encodedPath) {
            this.loadedVersions.update((versions) =>
              versions.map((version) => (version.revisionId === target.version.revisionId ? { ...version, name: name ?? undefined } : version))
            )
          }
        },
        error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Versions', 'Unable to update version name', e)
      })
  }

  protected deleteUnavailable(version: FileVersionListItem | null): boolean {
    return this.loading() || this.restoring() || this.savingName() || this.deleting() || (!version && this.viewerSwitchBlocked())
  }

  protected confirmDelete(template: TemplateRef<unknown>, version: FileVersionListItem | null) {
    const file = this.file()
    const revision = version ?? this.versions()[0]
    if (!file || !revision || !this.canDelete() || this.deleteUnavailable(version) || this.deleteDialog) return

    this.deleteTarget.set({ encodedPath: file.encodedPath, file, revisionId: revision.revisionId, version })
    this.deleteDialog = this.layout.openDialog(
      template,
      'sm',
      {},
      { ariaLabelledBy: 'version-delete-dialog-title', ariaDescribedby: version ? undefined : 'version-delete-all-description' }
    )
    this.deleteDialog.onHidden?.pipe(take(1)).subscribe(() => {
      this.deleteDialog = undefined
      this.deleteTarget.set(undefined)
    })
  }

  protected closeDeleteDialog(restoreFocusToPath?: string, closeViewerHistory = false) {
    const dialog = this.deleteDialog
    if (!dialog) return

    if (restoreFocusToPath && this.layout.isDialogActive(dialog.id)) {
      dialog.onHidden?.pipe(take(1), takeUntilDestroyed(this.destroyRef)).subscribe(() => {
        // Let the confirmation finish restoring focus before closing or refocusing the panel.
        queueMicrotask(() => {
          if (this.file()?.encodedPath !== restoreFocusToPath) return
          if (closeViewerHistory && this.viewerHistoryOpen()) {
            this.closeHistory.emit()
            return
          }
          const focusTarget = this.closeHistoryButton()?.nativeElement ?? this.versionsTitle()?.nativeElement
          if (!focusTarget?.isConnected) return
          const focusedModal = focusTarget.ownerDocument.activeElement?.closest('modal-container')
          if (!focusedModal || focusedModal === focusTarget.closest('modal-container')) focusTarget.focus({ preventScroll: true })
        })
      })
    }
    this.layout.closeDialog(null, dialog.id)
  }

  protected deleteVersions() {
    const target = this.deleteTarget()
    if (!target || target.encodedPath !== this.file()?.encodedPath || !this.canDelete() || this.deleteUnavailable(target.version)) return

    this.deleting.set(true)
    const request = target.version
      ? this.filesService.deleteVersion(target.encodedPath, target.revisionId)
      : this.filesService.deleteAllVersions(target.encodedPath, target.revisionId)
    request
      .pipe(
        tap(() => {
          this.layout.sendNotification(
            'success',
            target.version ? 'Version deleted' : 'All versions deleted',
            target.version ? `${target.file.name} · ${dJs(target.version.capturedAt).format('LLL')}` : target.file.name
          )
          if (!target.version && this.file()?.encodedPath === target.encodedPath && this.activeRevisionId()) this.showCurrentVersion()
        }),
        // A successful purge closes the viewer's history. A stale purge request still refreshes the list.
        map(() => true),
        catchError((error: HttpErrorResponse) => {
          // Retention or another user may have already removed the requested history or revision.
          if (error.status === HttpStatusCode.NotFound) return of(false)
          if (error.status === HttpStatusCode.Conflict) {
            if (!target.version && error.error?.code === FILE_VERSION_HISTORY_CHANGED) {
              this.layout.sendNotification('warning', 'Versions', 'Unable to delete')
              return of(false)
            }
            this.layout.sendNotification('warning', 'Versions', 'Temporarily locked')
          } else {
            this.layout.sendNotification('error', 'Versions', 'Unable to delete', error)
            // A bulk deletion may have already removed some revisions before reporting an error.
            if (!target.version && this.file()?.encodedPath === target.encodedPath) this.pages.next(undefined)
          }
          return EMPTY
        }),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.deleting.set(false))
      )
      .subscribe((deleted) => {
        this.closeDeleteDialog(target.version ? undefined : target.encodedPath, deleted && !target.version)
        if (this.file()?.encodedPath === target.encodedPath) {
          // Reload after deleting all versions so a concurrent capture remains visible.
          if (target.version) {
            this.loadedVersions.update((versions) => versions.filter((current) => current.revisionId !== target.revisionId))
            if (this.activeRevisionId() === target.revisionId) this.showCurrentVersion()
          }
          this.pages.next(undefined)
        }
      })
  }

  private loadPage(encodedPath: string, before?: string) {
    this.loading.set(true)
    this.loadFailed.set(false)
    // Fetch one extra revision to detect the next page without a total count.
    return this.filesService.listVersions(encodedPath, this.pageSize + 1, before).pipe(
      tap((response) => {
        this.canRestore.set(response.canRestore)
        this.canRestoreCopy.set(!this.viewerFile() && response.canRestoreCopy)
        this.deleteAllowed.set(response.canDelete)
        this.hasMore.set(response.versions.length > this.pageSize)
        const page = response.versions.slice(0, this.pageSize)
        this.loadedVersions.update((current) => (before ? [...current, ...page] : page))
      }),
      catchError(() => {
        this.failedBefore = before
        this.loadFailed.set(true)
        return EMPTY
      }),
      finalize(() => this.loading.set(false))
    )
  }
}
