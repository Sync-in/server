import { NgTemplateOutlet } from '@angular/common'
import { Component, computed, effect, ElementRef, HostListener, inject, Input, OnInit, signal, untracked, viewChild } from '@angular/core'
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop'
import { LucideDynamicIcon, LucideEye, LucideHistory, LucidePencil } from '@lucide/angular'
import type { FileEditorProviders } from '@sync-in-server/backend/src/applications/files/editors/file-editor-providers.interface'
import { SPACE_OPERATION, SPACE_REPOSITORY } from '@sync-in-server/backend/src/applications/spaces/constants/spaces'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { debounceTime, map, Subject } from 'rxjs'
import { TimeDateFormatPipe } from '../../../../common/pipes/time-date-format.pipe'
import { dJs } from '../../../../common/utils/time'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import { VersionsSelectionComponent } from '../../../versions/components/sidebar/versions-selection.component'
import type { RestoredVersionFile } from '../../../versions/interfaces/version-restore.interface'
import { SHORT_MIME } from '../../files.constants'
import type { FileChangeHandler, ImageViewer } from '../../interfaces/file-viewer.interface'
import type { FileModel } from '../../models/file.model'
import { FilesService } from '../../services/files.service'
import { FilesViewerCollaboraOnlineComponent } from '../viewers/files-viewer-collabora-online.component'
import { FilesViewerDrawioComponent } from '../viewers/files-viewer-drawio.component'
import type { FilesViewerEditableBase } from '../viewers/files-viewer-editable-base'
import { FilesViewerImageComponent } from '../viewers/files-viewer-image.component'
import { FilesViewerMarkdownComponent } from '../viewers/files-viewer-markdown.component'
import { FilesViewerMediaComponent } from '../viewers/files-viewer-media.component'
import { FilesViewerOnlyOfficeComponent } from '../viewers/files-viewer-only-office.component'
import { FilesViewerPhotopeaComponent } from '../viewers/files-viewer-photopea.component'
import { FilesViewerPdfComponent } from '../viewers/files-viewer-pdf.component'
import { FilesViewerTextComponent } from '../viewers/files-viewer-text.component'

const HISTORY_REFRESH_DELAY_MS = 3_000

@Component({
  selector: 'app-files-viewer-dialog',
  imports: [
    NgTemplateOutlet,
    FilesViewerPdfComponent,
    FilesViewerMediaComponent,
    FilesViewerTextComponent,
    FilesViewerMarkdownComponent,
    FilesViewerImageComponent,
    LucideDynamicIcon,
    FilesViewerOnlyOfficeComponent,
    FilesViewerPhotopeaComponent,
    FilesViewerCollaboraOnlineComponent,
    FilesViewerDrawioComponent,
    L10nTranslateDirective,
    L10nTranslatePipe,
    TimeDateFormatPipe,
    VersionsSelectionComponent
  ],
  templateUrl: 'files-viewer-dialog.component.html',
  styleUrl: 'files-viewer-dialog.component.scss'
})
export class FilesViewerDialogComponent implements OnInit {
  @Input({ required: true }) currentFile: FileModel
  @Input() sourceFile?: FileModel
  @Input({ required: true }) directoryFiles: FileModel[]
  @Input({ required: true }) set isWriteable(value: boolean) {
    this.canWriteFile.set(value)
  }
  @Input({ required: true }) hookedShortMime: string
  @Input({ required: true }) editorProvider: FileEditorProviders
  @Input() imageViewer: ImageViewer = 'preview'
  @Input() fileChangeHandler?: FileChangeHandler
  private readonly store = inject(StoreService)
  private readonly layout = inject(LayoutService)
  private readonly filesService = inject(FilesService)
  // History actions target the current file even while the viewer displays an older revision.
  private readonly sourceFileState = signal<FileModel | undefined>(undefined, { equal: () => false })
  private readonly requestedFile = signal<FileModel | undefined>(undefined)
  private readonly editableViewer = viewChild<FilesViewerEditableBase>('editableViewer')
  private readonly historyToggle = viewChild<ElementRef<HTMLButtonElement>>('historyToggle')
  protected readonly history = viewChild(VersionsSelectionComponent)
  protected readonly historyOpen = signal(false)
  protected readonly documentRevisionPreview = signal<FileModel | undefined>(undefined)
  protected readonly documentEditingEnded = signal(false)
  protected readonly historyRefreshRequests = new Subject<void>()
  protected readonly versionPreviewConfirmationOpen = computed(() => !!this.editableViewer()?.versionPreviewConfirmationOpen())
  protected readonly switchingVersion = signal(false)
  protected readonly viewerGeneration = signal(0)
  protected readonly historyPreview = computed(() => !!this.currentFile?.revisionPreview || this.viewerGeneration() > 0)
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected readonly currentFileState = signal<FileModel | null>(null, { equal: () => false })
  protected readonly canWriteFile = signal(false)
  protected readonly isWriteableState = computed(() => this.canWriteFile() && !this.activeRevision())
  protected readonly isReadonly = signal(true)
  protected readonly SHORT_MIME = SHORT_MIME
  protected readonly icons = { LucideEye, LucideHistory, LucidePencil }
  protected readonly activeRevision = computed(() => {
    const revision = (this.documentRevisionPreview() ?? this.currentFileState())?.revisionPreview
    if (!revision) return undefined

    const listedVersion = this.history()
      ?.versions()
      .find((version) => version.revisionId === revision.revisionId)
    return listedVersion ? { ...revision, name: listedVersion.name } : revision
  })
  protected readonly versionSwitchBlocked = computed(() => {
    if (this.switchingVersion()) return true
    return this.canBrowseHistoryWhileEditing()
      ? (this.editableViewer()?.versionNavigationBusy() ?? true)
      : !!this.editableViewer()?.blocksVersionSwitch()
  })
  protected readonly versionRestoreBlocked = computed(() => this.versionSwitchBlocked() || !!this.editableViewer()?.blocksVersionSwitch())
  // An Office preview can hide a live editing session that still holds a shared lock.
  protected readonly mustCloseEditorToRestore = computed(() => this.isEditingInDocumentEditor() || !!this.documentRevisionPreview())
  protected readonly versionedFile = computed(() => {
    const file = this.sourceFileState()
    if (this.imageViewer === 'photopea' || (!this.isReadonly() && !this.canBrowseHistoryWhileEditing() && !this.isEditingInDocumentEditor())) {
      return undefined
    }
    if (!this.store.server().files.versionsEnabled || this.store.user()?.isLink) return undefined
    if (!file || file.isDir || file.isDisabled || file.inTrash || file.path.startsWith(`${SPACE_REPOSITORY.TRASH}/`)) return undefined
    return this.filesService.canOpenRevision(file) ? file : undefined
  })
  protected readonly showVersionToggle = computed(
    () => !!this.history()?.versions().length || (this.isEditingInDocumentEditor() && !!this.versionedFile())
  )
  protected readonly revisionTitleSuffix = computed(() => {
    const revision = this.activeRevision()
    if (!revision) return ''
    const date = dJs(revision.capturedAt).format('LLL')
    return revision.name ? ` - ${revision.name} (${date})` : ` - ${date}`
  })
  protected readonly directoryImages = computed(() => {
    const file = this.currentFileState()
    return file?.revisionPreview ? [file] : this.directoryFiles.filter((item) => item.isImage)
  })
  protected openedFile: { dialogId: string; name: string; mimeUrl: string }
  private readonly offsetTop = 42
  protected readonly currentHeight = toSignal(this.layout.resizeEvent.pipe(map(() => window.innerHeight - this.offsetTop)), {
    initialValue: window.innerHeight - this.offsetTop
  })

  constructor() {
    // A window can be restored while its deferred editor is still loading.
    effect(() => {
      const file = this.requestedFile()
      if (!file || this.versionSwitchBlocked()) return
      this.requestedFile.set(undefined)
      untracked(() => this.selectVersion(file))
    })

    // Office editor events can arrive before Sync-in has finished writing the revision.
    this.historyRefreshRequests.pipe(debounceTime(HISTORY_REFRESH_DELAY_MS), takeUntilDestroyed()).subscribe(() => {
      if (this.historyOpen()) this.history()?.refresh()
    })
  }

  ngOnInit() {
    this.currentFileState.set(this.currentFile)
    this.sourceFileState.set(this.sourceFile ?? (this.currentFile.revisionPreview ? undefined : this.currentFile))
    this.isReadonly.set(this.shouldOpenReadonly(this.currentFile))
    this.openedFile = {
      dialogId: this.currentFile.viewerDialogId(this.hookedShortMime),
      name: this.currentFile.name,
      mimeUrl: this.currentFile.mimeUrl
    }
  }

  showRequestedFile(file: FileModel, canModify: boolean, fileChangeHandler?: FileChangeHandler) {
    if (fileChangeHandler) this.fileChangeHandler = fileChangeHandler
    if (!file.revisionPreview && this.activeRevision()) this.canWriteFile.set(canModify && !file.lock?.isExclusive)
    this.requestedFile.set(file)
  }

  protected selectVersion(requestedFile?: FileModel, afterRestore = false) {
    const file = this.versionedFile()
    if (
      !file ||
      (requestedFile && requestedFile.path !== file.path) ||
      this.versionSwitchBlocked() ||
      this.versionPreviewConfirmationOpen() ||
      (!afterRestore && this.activeRevision()?.revisionId === requestedFile?.revisionPreview?.revisionId)
    ) {
      return
    }
    // A save prompt can defer the switch, so capture the path for validation when it resumes.
    const path = file.path
    const openVersion = () => void this.openVersion(path, requestedFile, afterRestore)
    if (!afterRestore && this.promptSaveBeforeVersionAction(openVersion)) return
    openVersion()
  }

  private async openVersion(path: string, requestedFile: FileModel | undefined, afterRestore: boolean) {
    const file = this.versionedFile()
    if (!file || file.path !== path || this.versionSwitchBlocked()) return
    const preview = requestedFile ?? file
    if (!preview.revisionPreview && this.documentRevisionPreview()) {
      this.documentRevisionPreview.set(undefined)
      return
    }
    this.switchingVersion.set(true)
    try {
      if (!(await this.filesService.checkVersionPreview(preview)) || this.versionedFile()?.path !== path) return
      if (preview.revisionPreview && (this.isEditingInDocumentEditor() || this.documentRevisionPreview())) {
        // Keep the editing session and any unsaved changes alive under the read-only preview.
        this.documentRevisionPreview.set(preview)
        return
      }
      const editor = this.editableViewer()
      if (editor && !(await editor.leaveEditModeForPreview())) return
      // The Office session is closed to release its lock during restoration.
      if (afterRestore) this.documentEditingEnded.set(false)
      if (!preview.revisionPreview) {
        this.isReadonly.set(this.shouldOpenReadonly(preview))
        if (preview !== file) this.sourceFileState.set(preview)
      }
      this.currentFileState.set(preview)
      // Some viewers load their content once on initialization.
      this.viewerGeneration.update((generation) => generation + 1)
    } finally {
      this.switchingVersion.set(false)
    }
  }

  private isEditingInDocumentEditor(): boolean {
    return (
      this.hookedShortMime === SHORT_MIME.DOCUMENT &&
      (this.editorProvider.collabora || this.editorProvider.onlyoffice || this.editorProvider.eurooffice) &&
      !this.isReadonly()
    )
  }

  private canBrowseHistoryWhileEditing(): boolean {
    return !!this.sourceFileState()?.supportsLocalVersionBrowsing(this.hookedShortMime)
  }

  private shouldOpenReadonly(file: FileModel): boolean {
    return (
      !!file.revisionPreview ||
      this.documentEditingEnded() ||
      !this.canWriteFile() ||
      (this.imageViewer === 'preview' && (this.hookedShortMime === SHORT_MIME.PDF || !file.isEditable))
    )
  }

  protected toggleHistory() {
    this.historyOpen.update((open) => !open)
    if (this.historyOpen() && this.isEditingInDocumentEditor()) this.history()?.refresh()
  }

  protected closeHistory() {
    this.historyOpen.set(false)
    this.historyToggle()?.nativeElement.focus()
  }

  protected onDocumentPreviewLoadFailed(preview: FileModel) {
    if (this.documentRevisionPreview() === preview) this.documentRevisionPreview.set(undefined)
  }

  private leaveDocumentEditMode() {
    // Keep the selected revision and replace the editing session with a read-only viewer.
    const preview = this.documentRevisionPreview()
    this.documentEditingEnded.set(true)
    this.isReadonly.set(true)
    if (preview) {
      this.currentFileState.set(preview)
      this.documentRevisionPreview.set(undefined)
    }
    this.viewerGeneration.update((generation) => generation + 1)
  }

  protected readonly promptSaveBeforeVersionAction = (action: () => void): boolean =>
    this.editableViewer()?.promptSaveBeforeVersionPreview(action) ?? false

  protected readonly prepareViewerRestore = async (): Promise<boolean> => {
    if (this.versionRestoreBlocked()) return false
    if (this.mustCloseEditorToRestore()) {
      this.leaveDocumentEditMode()
      return true
    }
    // Release the viewer's edit lock before the server takes its exclusive restore lock.
    return (await this.editableViewer()?.leaveEditModeForPreview()) ?? this.isReadonly()
  }

  protected onVersionRestored(restored: RestoredVersionFile) {
    if (this.sourceFileState()?.path !== restored.file.path) return
    this.sourceFileState.set(restored.file)
    if (restored.permissions !== undefined) this.canWriteFile.set(restored.permissions.includes(SPACE_OPERATION.MODIFY))
    this.selectVersion(undefined, true)
  }

  protected onGalleryFileChange(file: FileModel) {
    this.currentFileState.set(file)
    this.sourceFileState.set(file)
    this.historyOpen.set(false)
  }

  onClose() {
    const editor = this.editableViewer()
    if (editor) {
      editor.requestClose()
    } else {
      this.layout.closeDialog(null, this.openedFile.dialogId)
    }
  }

  onMinimize() {
    this.layout.minimizeDialog(this.openedFile.dialogId, {
      name: this.openedFile.name + this.revisionTitleSuffix(),
      mimeUrl: this.openedFile.mimeUrl
    })
  }

  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(event: BeforeUnloadEvent) {
    // Link logout can reload the page while the closing animation still keeps this listener active.
    if (!this.openedFile || !this.layout.modalRefs.has(this.openedFile.dialogId)) return
    if (
      (this.historyPreview() && this.isReadonly() && !this.editableViewer()?.hasPendingChanges()) ||
      (this.hookedShortMime === SHORT_MIME.IMAGE && (this.imageViewer === 'preview' || this.isReadonly())) ||
      this.hookedShortMime === SHORT_MIME.PDF
    ) {
      return
    }

    event.preventDefault()
    event.returnValue = ''
  }

  protected notifyFileChange(file: FileModel) {
    this.currentFileState.set(file)
    this.fileChangeHandler?.(file)
  }
}
