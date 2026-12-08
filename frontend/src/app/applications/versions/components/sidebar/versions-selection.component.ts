import { HttpErrorResponse } from '@angular/common/http'
import { Component, computed, DestroyRef, inject, signal, TemplateRef } from '@angular/core'
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop'
import { LucideArrowDown, LucideDynamicIcon, LucideEllipsis, LucideRotateCw, LucideUserRound } from '@lucide/angular'
import { FILE_VERSION_LABEL_MAX_LENGTH } from '@sync-in-server/backend/src/applications/files/versions/constants/versions'
import type { FileVersionListItem } from '@sync-in-server/backend/src/applications/files/versions/interfaces/file-version-access.interface'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { BsDropdownModule } from 'ngx-bootstrap/dropdown'
import { BsModalRef } from 'ngx-bootstrap/modal'
import { catchError, EMPTY, finalize, startWith, Subject, switchMap, take, tap } from 'rxjs'
import { AutofocusDirective } from '../../../../common/directives/auto-focus.directive'
import { AutoResizeDirective } from '../../../../common/directives/auto-resize.directive'
import { TimeDateFormatPipe } from '../../../../common/pipes/time-date-format.pipe'
import { ToBytesPipe } from '../../../../common/pipes/to-bytes.pipe'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import { FileModel } from '../../../files/models/file.model'
import { FilesService } from '../../../files/services/files.service'
import { UserAvatarComponent } from '../../../users/components/utils/user-avatar.component'
import { userAvatarUrl } from '../../../users/user.functions'
import type { VersionNameTarget } from '../../interfaces/version-name-target.interface'
import type { VersionRestore } from '../../interfaces/version-restore.interface'
import { canShowFileVersions } from '../../utils/file-versions.utils'

@Component({
  selector: 'app-versions-selection',
  imports: [
    AutofocusDirective,
    AutoResizeDirective,
    BsDropdownModule,
    L10nTranslateDirective,
    L10nTranslatePipe,
    LucideDynamicIcon,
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
  private readonly pageSize = 25
  private readonly pages = new Subject<string | undefined>()
  private failedBefore?: string
  private restoreDialog?: BsModalRef
  private nameDialog?: BsModalRef
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected readonly icons = { LucideArrowDown, LucideEllipsis, LucideRotateCw, LucideUserRound }
  protected readonly file = computed(() => (canShowFileVersions(this.store) ? this.store.filesSelection()[0] : undefined), { equal: () => false })
  protected readonly canOpen = computed(() => this.filesService.canOpenRevision(this.file()))
  protected readonly versions = signal<FileVersionListItem[]>([])
  protected readonly loading = signal(true)
  protected readonly loadFailed = signal(false)
  protected readonly hasMore = signal(false)
  protected readonly canRestore = signal(false)
  protected readonly restoring = signal(false)
  protected readonly restoreTarget = signal<VersionRestore | undefined>(undefined)
  protected readonly nameTarget = signal<VersionNameTarget | undefined>(undefined)
  protected readonly versionName = signal('')
  protected readonly savingName = signal(false)
  protected readonly maxNameLength = FILE_VERSION_LABEL_MAX_LENGTH

  constructor() {
    // Keep the current history when only the selected file's metadata changes.
    toObservable(computed(() => this.file()?.encodedPath))
      .pipe(
        switchMap((encodedPath) => {
          this.versions.set([])
          this.hasMore.set(false)
          this.canRestore.set(false)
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
    if (!file || !this.canRestore() || this.restoring() || this.restoreDialog) return
    this.restoreTarget.set({ file, path: file.path, version })
    this.restoreDialog = this.layout.openDialog(template, 'sm')
    this.restoreDialog.onHidden?.pipe(take(1)).subscribe(() => {
      this.restoreDialog = undefined
      this.restoreTarget.set(undefined)
    })
  }

  closeRestoreDialog() {
    if (this.restoreDialog) this.layout.closeDialog(null, this.restoreDialog.id)
  }

  restore() {
    const target = this.restoreTarget()
    if (!target || target.path !== this.file()?.path || !this.canRestore() || this.restoring()) return

    this.restoring.set(true)
    this.filesService
      .restoreVersion(target.file.encodedPath, target.version.revisionId)
      .pipe(
        switchMap(() => {
          this.closeRestoreDialog()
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
        error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Versions', 'Unable to restore version', e)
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

  private loadPage(encodedPath: string, before?: string) {
    this.loading.set(true)
    this.loadFailed.set(false)
    // Fetch one extra revision to detect the next page without a total count.
    return this.filesService.listVersions(encodedPath, this.pageSize + 1, before).pipe(
      tap(({ versions, canRestore }) => {
        this.canRestore.set(canRestore)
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
