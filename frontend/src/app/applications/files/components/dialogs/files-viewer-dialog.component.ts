import { NgTemplateOutlet } from '@angular/common'
import { Component, computed, HostListener, inject, Input, model, OnInit, output, signal } from '@angular/core'
import { toSignal } from '@angular/core/rxjs-interop'
import { LucideDynamicIcon, LucideEye, LucidePencil } from '@lucide/angular'
import { FILE_MODE } from '@sync-in-server/backend/src/applications/files/core/constants/operations'
import type { FileEditorProviders } from '@sync-in-server/backend/src/applications/files/editors/file-editor-providers.interface'
import { L10nTranslateDirective } from 'angular-l10n'
import { map } from 'rxjs'
import { dJs } from '../../../../common/utils/time'
import { LayoutService } from '../../../../layout/layout.service'
import { SHORT_MIME } from '../../files.constants'
import type { FileChangeHandler, ImageViewer } from '../../interfaces/file-viewer.interface'
import { FileModel } from '../../models/file.model'
import { FilesViewerCollaboraOnlineComponent } from '../viewers/files-viewer-collabora-online.component'
import { FilesViewerDrawioComponent } from '../viewers/files-viewer-drawio.component'
import { FilesViewerImageComponent } from '../viewers/files-viewer-image.component'
import { FilesViewerMarkdownComponent } from '../viewers/files-viewer-markdown.component'
import { FilesViewerMediaComponent } from '../viewers/files-viewer-media.component'
import { FilesViewerOnlyOfficeComponent } from '../viewers/files-viewer-only-office.component'
import { FilesViewerPhotopeaComponent } from '../viewers/files-viewer-photopea.component'
import { FilesViewerPdfComponent } from '../viewers/files-viewer-pdf.component'
import { FilesViewerTextComponent } from '../viewers/files-viewer-text.component'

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
    L10nTranslateDirective
  ],
  templateUrl: 'files-viewer-dialog.component.html'
})
export class FilesViewerDialogComponent implements OnInit {
  @Input({ required: true }) currentFile: FileModel
  @Input({ required: true }) directoryFiles: FileModel[]
  @Input({ required: true }) mode: FILE_MODE
  @Input({ required: true }) isWriteable: boolean
  @Input({ required: true }) hookedShortMime: string
  @Input({ required: true }) editorProvider: FileEditorProviders
  @Input() imageViewer: ImageViewer = 'preview'
  @Input() fileChangeHandler?: FileChangeHandler
  readonly fileChange = output<FileModel>()
  protected readonly currentFileState = signal<FileModel | null>(null, { equal: () => false })
  protected readonly directoryFilesState = signal<FileModel[]>([])
  protected readonly isWriteableState = signal(false)
  protected readonly editorProviderState = signal<FileEditorProviders | null>(null)
  readonly modalClosing = signal<boolean>(false)
  protected readonly editableViewerReady = signal(false)
  protected readonly isReadonly = model<boolean>(true)
  protected readonly SHORT_MIME = SHORT_MIME
  protected readonly icons = { LucideEye, LucidePencil }
  protected readonly revisionTitleSuffix = computed(() => {
    const revision = this.currentFileState()?.revisionPreview
    if (!revision) return ''
    const date = dJs(revision.capturedAt).format('LLL')
    return revision.name ? ` - ${revision.name} (${date})` : ` - ${date}`
  })
  protected readonly directoryImages = computed(() => this.directoryFilesState().filter((file) => file.isImage))
  private readonly layout = inject(LayoutService)
  private openedFile: { dialogId: string; name: string; mimeUrl: string }
  private readonly offsetTop = 42
  protected readonly currentHeight = toSignal(this.layout.resizeEvent.pipe(map(() => window.innerHeight - this.offsetTop)), {
    initialValue: window.innerHeight - this.offsetTop
  })

  ngOnInit() {
    this.currentFileState.set(this.currentFile)
    this.directoryFilesState.set(this.directoryFiles)
    this.isWriteableState.set(this.isWriteable)
    this.editorProviderState.set(this.editorProvider)
    this.isReadonly.set(
      this.mode === FILE_MODE.VIEW || (this.imageViewer === 'preview' && (this.hookedShortMime === SHORT_MIME.PDF || !this.currentFile.isEditable))
    )
    this.openedFile = { dialogId: this.currentFile.viewerDialogId(), name: this.currentFile.name, mimeUrl: this.currentFile.mimeUrl }
  }

  onClose() {
    const isEditableViewer =
      this.imageViewer !== 'preview' ||
      this.hookedShortMime === SHORT_MIME.TEXT ||
      this.hookedShortMime === SHORT_MIME.MARKDOWN ||
      this.hookedShortMime === SHORT_MIME.DIAGRAM
    if (isEditableViewer && this.editableViewerReady()) {
      // Let the editor confirm whether it can close.
      this.modalClosing.set(true)
      // Force the next state change
      setTimeout(() => this.modalClosing.set(false), 1000)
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
    if (
      this.currentFile.revisionPreview ||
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
    this.fileChange.emit(file)
    this.fileChangeHandler?.(file)
  }
}
