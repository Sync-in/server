import { NgTemplateOutlet } from '@angular/common'
import { HttpErrorResponse, HttpStatusCode } from '@angular/common/http'
import { afterNextRender, Component, computed, DestroyRef, ElementRef, inject, Injector, signal, TemplateRef, viewChild } from '@angular/core'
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
  LucideUserRound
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
import { catchError, EMPTY, finalize, type Observable, of, startWith, Subject, switchMap, take, tap } from 'rxjs'
import { AutofocusDirective } from '../../../../common/directives/auto-focus.directive'
import { AutoResizeDirective } from '../../../../common/directives/auto-resize.directive'
import { TimeDateFormatPipe } from '../../../../common/pipes/time-date-format.pipe'
import { ToBytesPipe } from '../../../../common/pipes/to-bytes.pipe'
import { pathSlice } from '../../../../common/utils/functions'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import { FileModel } from '../../../files/models/file.model'
import { FilesService } from '../../../files/services/files.service'
import { UserAvatarComponent } from '../../../users/components/utils/user-avatar.component'
import { userAvatarUrl } from '../../../users/user.functions'
import type { VersionNameTarget } from '../../interfaces/version-name-target.interface'
import type { VersionRestore } from '../../interfaces/version-restore.interface'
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
  private readonly store = inject(StoreService)
  private readonly layout = inject(LayoutService)
  protected readonly filesService = inject(FilesService)
  private readonly destroyRef = inject(DestroyRef)
  private readonly injector = inject(Injector)
  private readonly versionsTitle = viewChild<ElementRef<HTMLElement>>('versionsTitle')
  private readonly copyNameInput = viewChild<ElementRef<HTMLInputElement>>('copyNameInput')
  private readonly pageSize = 25
  private readonly pages = new Subject<string | undefined>()
  private failedBefore?: string
  private restoreDialog?: BsModalRef
  private nameDialog?: BsModalRef
  private deleteDialog?: BsModalRef
  private readonly deletePermissionPath = signal<string | undefined>(undefined)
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
    LucideUserRound
  }
  protected readonly file = computed(() => (canShowFileVersions(this.store) ? this.store.filesSelection()[0] : undefined), { equal: () => false })
  protected readonly canOpen = computed(() => this.filesService.canOpenRevision(this.file()))
  protected readonly versions = signal<FileVersionListItem[]>([])
  protected readonly loading = signal(true)
  protected readonly loadFailed = signal(false)
  protected readonly hasMore = signal(false)
  protected readonly canRestore = signal(false)
  protected readonly canRestoreCopy = signal(false)
  protected readonly canDelete = computed(() => {
    const encodedPath = this.file()?.encodedPath
    return encodedPath !== undefined && this.deletePermissionPath() === encodedPath
  })
  protected readonly restoring = signal(false)
  protected readonly restoreTarget = signal<VersionRestore | undefined>(undefined)
  protected readonly restoreAsCopy = signal(false)
  protected readonly restoreCopyName = signal('')
  protected readonly copyNameConflict = signal(false)
  protected readonly restoreUnavailable = computed(() => {
    const target = this.restoreTarget()
    if (!target || this.restoring() || target.path !== this.file()?.path) return true
    return this.restoreAsCopy() ? !this.canRestoreCopy() || this.copyNameConflict() : !this.canRestore()
  })
  protected readonly nameTarget = signal<VersionNameTarget | undefined>(undefined)
  protected readonly versionName = signal('')
  protected readonly savingName = signal(false)
  protected readonly deleteTarget = signal<
    { encodedPath: string; file: FileModel; revisionId: string; version: FileVersionListItem | null } | undefined
  >(undefined)
  protected readonly deleting = signal(false)
  protected readonly deleteUnavailable = computed(() => this.loading() || this.restoring() || this.savingName() || this.deleting())
  protected readonly maxNameLength = FILE_VERSION_LABEL_MAX_LENGTH

  constructor() {
    // Keep the current history when only the selected file's metadata changes.
    toObservable(computed(() => this.file()?.encodedPath))
      .pipe(
        switchMap((encodedPath) => {
          this.versions.set([])
          this.hasMore.set(false)
          this.canRestore.set(false)
          this.canRestoreCopy.set(false)
          this.deletePermissionPath.set(undefined)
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

  protected async openRevision(version: FileVersionListItem): Promise<void> {
    const file = this.file()
    if (!file || !this.canOpen()) return

    // The viewer updates file metadata, so keep the selected file separate from the revision.
    const revisionFile = Object.assign(Object.create(FileModel.prototype) as FileModel, file, {
      lock: undefined,
      markdownFragment: undefined,
      revisionPreview: {
        revisionId: version.revisionId,
        url: this.filesService.versionDownloadUrl(file.encodedPath, version.revisionId),
        capturedAt: version.capturedAt,
        name: version.name
      }
    })
    revisionFile.updateSize(version.size)
    await this.filesService.openViewerDialog(revisionFile, [revisionFile], '')
  }

  loadMore() {
    if (!this.loading()) this.pages.next(this.versions().at(-1)?.revisionId)
  }

  refresh() {
    if (this.file() && !this.loading()) this.pages.next(undefined)
  }

  retry() {
    if (!this.loading()) this.pages.next(this.failedBefore)
  }

  confirmRestore(version: FileVersionListItem, template: TemplateRef<unknown>) {
    const file = this.file()
    if (!file || !(this.canRestore() || this.canRestoreCopy()) || this.restoring() || this.restoreDialog) return

    this.restoreAsCopy.set(!this.canRestore())
    this.restoreCopyName.set(this.canRestoreCopy() ? suggestedVersionCopyName(file.name, version.writtenAt ?? version.capturedAt) : '')
    this.copyNameConflict.set(false)
    this.restoreTarget.set({ file, path: file.path, version })
    this.restoreDialog = this.layout.openDialog(template, 'sm', {}, { ariaLabelledBy: 'version-restore-dialog-title' })
    this.restoreDialog.onHidden?.pipe(take(1)).subscribe(() => {
      this.restoreDialog = undefined
      this.restoreTarget.set(undefined)
    })
  }

  closeRestoreDialog() {
    if (this.restoreDialog) this.layout.closeDialog(null, this.restoreDialog.id)
  }

  protected updateRestoreCopyName(name: string) {
    this.restoreCopyName.set(name)
    this.copyNameConflict.set(false)
  }

  restore() {
    const target = this.restoreTarget()
    if (!target || this.restoreUnavailable()) return

    const { encodedPath } = target.file
    const { revisionId } = target.version
    const asCopy = this.restoreAsCopy()
    const request: Observable<{ path: string } | void> = asCopy
      ? this.filesService.restoreVersionAsCopy(encodedPath, revisionId, this.restoreCopyName())
      : this.filesService.restoreVersion(encodedPath, revisionId)
    this.restoring.set(true)
    request
      .pipe(
        switchMap((copy) => {
          this.closeRestoreDialog()
          if (copy) {
            const fileName = pathSlice(copy.path, -1)
            this.layout.sendNotification('success', 'Version restored as a copy', fileName)
            this.store.filesOnEvent.next({ filePath: pathSlice(copy.path, 0, -1), fileName, focus: true, reload: true })
            return EMPTY
          }
          this.layout.sendNotification('success', 'Version restored', target.file.name)
          if (this.file()?.path === target.path) this.pages.next(undefined)
          return this.filesService.getFileProps(target.path).pipe(catchError(() => EMPTY))
        }),
        finalize(() => this.restoring.set(false))
      )
      .subscribe({
        next: (props) => {
          if (!props || target.file.path !== target.path) return
          target.file.mtime = props.file.mtime
          target.file.updateHTimeAgo(props.file.mtime)
          target.file.updateSize(props.file.size)
          this.filesService.notifyFileContentChange(target.file)
        },
        error: (error: HttpErrorResponse) => {
          if (asCopy && error.status === HttpStatusCode.Conflict && error.error?.code === FILE_VERSION_COPY_DESTINATION_EXISTS) {
            this.copyNameConflict.set(true)
            afterNextRender(() => this.copyNameInput()?.nativeElement.focus(), { injector: this.injector })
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
            this.versions.update((versions) =>
              versions.map((version) => (version.revisionId === target.version.revisionId ? { ...version, name: name ?? undefined } : version))
            )
          }
        },
        error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Versions', 'Unable to update version name', e)
      })
  }

  protected confirmDelete(template: TemplateRef<unknown>, version: FileVersionListItem | null) {
    const file = this.file()
    const revision = version ?? this.versions()[0]
    if (!file || !revision || !this.canDelete() || this.deleteUnavailable() || this.deleteDialog) return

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

  protected closeDeleteDialog(restoreFocusToPath?: string) {
    const dialog = this.deleteDialog
    if (!dialog) return

    if (restoreFocusToPath && this.layout.isDialogActive(dialog.id)) {
      dialog.onHidden?.pipe(take(1), takeUntilDestroyed(this.destroyRef)).subscribe(() => {
        // Let the modal finish restoring focus before focusing the panel's stable heading.
        queueMicrotask(() => {
          const title = this.versionsTitle()?.nativeElement
          if (
            title?.isConnected &&
            this.file()?.encodedPath === restoreFocusToPath &&
            !title.ownerDocument.activeElement?.closest('modal-container')
          ) {
            title.focus({ preventScroll: true })
          }
        })
      })
    }
    this.layout.closeDialog(null, dialog.id)
  }

  protected deleteVersions() {
    const target = this.deleteTarget()
    if (!target || target.encodedPath !== this.file()?.encodedPath || !this.canDelete() || this.deleteUnavailable()) return

    const { encodedPath, file, revisionId, version } = target
    this.deleting.set(true)
    const request = version ? this.filesService.deleteVersion(encodedPath, revisionId) : this.filesService.deleteAllVersions(encodedPath, revisionId)
    request
      .pipe(
        tap(() => this.layout.sendNotification('success', version ? 'Version deleted' : 'All versions deleted', file.name)),
        catchError((error: HttpErrorResponse) => {
          // Retention or another user may have already removed the requested history or revision.
          if (error.status === HttpStatusCode.NotFound) return of(undefined)
          if (error.status === HttpStatusCode.Conflict) {
            if (!version && error.error?.code === FILE_VERSION_HISTORY_CHANGED) {
              this.layout.sendNotification('warning', 'Versions', 'Unable to delete')
              return of(undefined)
            }
            this.layout.sendNotification('warning', 'Versions', 'Temporarily locked')
          } else {
            this.layout.sendNotification('error', 'Versions', 'Unable to delete', error)
            // A bulk deletion may have already removed some revisions before reporting an error.
            if (!version && this.file()?.encodedPath === encodedPath) this.pages.next(undefined)
          }
          return EMPTY
        }),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.deleting.set(false))
      )
      .subscribe(() => {
        this.closeDeleteDialog(version ? undefined : encodedPath)
        if (this.file()?.encodedPath === encodedPath) {
          // Reload after deleting all versions so a concurrent capture remains visible.
          if (version) this.versions.update((versions) => versions.filter((current) => current.revisionId !== revisionId))
          this.pages.next(undefined)
        }
      })
  }

  private loadPage(encodedPath: string, before?: string) {
    this.loading.set(true)
    this.loadFailed.set(false)
    // Fetch one extra revision to detect the next page without a total count.
    return this.filesService.listVersions(encodedPath, this.pageSize + 1, before).pipe(
      tap(({ versions, canRestore, canRestoreCopy, canDelete }) => {
        this.canRestore.set(canRestore)
        this.canRestoreCopy.set(canRestoreCopy)
        this.deletePermissionPath.set(canDelete ? encodedPath : undefined)
        this.hasMore.set(versions.length > this.pageSize)
        const page = versions.slice(0, this.pageSize)
        this.versions.update((current) => (before ? [...current, ...page] : page))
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
