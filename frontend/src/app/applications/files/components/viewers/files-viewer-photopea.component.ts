import { HttpErrorResponse } from '@angular/common/http'
import { Component, ElementRef, HostListener, inject, OnInit, signal, viewChild } from '@angular/core'
import { takeUntilDestroyed } from '@angular/core/rxjs-interop'
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser'
import { PHOTOPEA_FORMAT_BY_EXTENSION } from '@sync-in-server/backend/src/applications/files/editors/photopea/photopea.constants'
import { L10nTranslateDirective } from 'angular-l10n'
import { convertBytesToText, genRandomUUID } from '../../../../common/utils/functions'
import { StoreService } from '../../../../store/store.service'
import { FilesViewerEditableBase } from './files-viewer-editable-base'

@Component({
  selector: 'app-files-viewer-photopea',
  imports: [L10nTranslateDirective],
  styles: [
    `
      .photopea-viewer {
        position: relative;
      }

      .photopea-viewer__state {
        position: absolute;
        z-index: 1;
        inset: 0;
      }
    `
  ],
  template: `
    <div class="photopea-viewer" [style.height.px]="currentHeight()">
      @if (loadError(); as error) {
        <div class="photopea-viewer__state d-flex align-items-center justify-content-center p-4" role="alert">{{ error }}</div>
      } @else if (!loaded()) {
        <div class="photopea-viewer__state d-flex align-items-center justify-content-center" role="status">
          <span class="spinner-border text-primary" aria-hidden="true"></span>
          <span class="visually-hidden" l10nTranslate>Loading...</span>
        </div>
      }
      @if (iframeSrc()) {
        <iframe
          #editorFrame
          class="app-viewer-iframe h-100"
          referrerpolicy="strict-origin"
          [src]="iframeSrc()"
          [attr.inert]="!loaded() || isSaving() ? '' : null"
          title="Photopea image editor"
          allow="clipboard-read *; clipboard-write *; fullscreen"
          sandbox="allow-downloads allow-forms allow-modals allow-popups allow-same-origin allow-scripts"
          allowfullscreen
        ></iframe>
      }
    </div>
  `
})
export class FilesViewerPhotopeaComponent extends FilesViewerEditableBase implements OnInit {
  protected readonly loadError = signal<string | null>(null)
  protected readonly loaded = signal(false)
  protected readonly iframeSrc = signal<SafeResourceUrl | null>(null)
  private readonly editorFrame = viewChild<ElementRef<HTMLIFrameElement>>('editorFrame')
  private readonly sanitizer = inject(DomSanitizer)
  private readonly store = inject(StoreService)
  private readonly documentCountPrefix = 'sync-in:document-count:'
  private readonly documentSource = `sync-in:${genRandomUUID()}`
  private editorOrigin = ''
  private originalContent: ArrayBuffer | null = null
  private loadStage: 'initializing' | 'readingDocuments' | 'importing' | 'confirmingImport' = 'initializing'
  private existingDocumentCount: number | null = null
  private loadTimeout: ReturnType<typeof setTimeout> | null = null
  private saveTimeout: ReturnType<typeof setTimeout> | null = null

  constructor() {
    super()
  }

  async ngOnInit() {
    const externalServer = this.store.server().files.editors.photopea
    if (externalServer == null) {
      this.failToLoad()
      return
    }

    const editorUrl = new URL(externalServer)
    this.editorOrigin = editorUrl.origin
    this.isSupported.set(true)
    if (!this.isReadonly() && !(await this.lockFile())) {
      if (this.destroyRef.destroyed) return
      this.isReadonly.set(true)
    }
    if (this.destroyRef.destroyed) return
    editorUrl.hash = encodeURIComponent(
      JSON.stringify({
        environment: this.canEditContent() ? { customIO: { save: 'app.echoToOE("sync-in:save");' } } : {}
      })
    )
    this.http
      .get(this.file().dataUrl, { responseType: 'arraybuffer' })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (content) => {
          this.originalContent = content
          this.loadTimeout = setTimeout(() => this.failToLoad(), 120_000)
          this.iframeSrc.set(this.sanitizer.bypassSecurityTrustResourceUrl(editorUrl.toString()))
        },
        error: (e: HttpErrorResponse) => this.failToLoad(e)
      })
  }

  @HostListener('window:message', ['$event'])
  onMessage(event: MessageEvent) {
    const frame = this.editorFrame()?.nativeElement
    if (!frame?.contentWindow || event.source !== frame.contentWindow || event.origin !== this.editorOrigin) return

    if (event.data instanceof ArrayBuffer) {
      if (this.saveTimeout !== null) this.saveToSyncIn(event.data)
      return
    }
    if (typeof event.data === 'string' && event.data.startsWith(this.documentCountPrefix)) {
      if (this.loadTimeout !== null && this.loadStage === 'readingDocuments' && this.existingDocumentCount === null) {
        const count = event.data.slice(this.documentCountPrefix.length)
        const documentCount = Number(count)
        if (/^\d+$/.test(count) && Number.isSafeInteger(documentCount)) this.existingDocumentCount = documentCount
        else this.failToLoad()
      }
      return
    }
    switch (event.data) {
      case 'done':
        this.onEditorDone(frame.contentWindow)
        break
      case 'sync-in:loaded':
        if (this.loadTimeout !== null && this.loadStage === 'confirmingImport') this.finishLoad()
        break
      case 'sync-in:load-failed':
        if (this.loadTimeout !== null && this.loadStage === 'confirmingImport') this.failToLoad()
        break
      case 'sync-in:save':
        this.save()
        break
      case 'sync-in:wrong-document':
        if (this.saveTimeout !== null) this.failToSave()
        break
    }
  }

  protected currentFileContent(): string {
    return ''
  }

  protected onContentLoaded(_content: string): void {
    return
  }

  protected override requestClose() {
    this.onClose().catch(console.error)
  }

  protected override save() {
    if (!this.loaded() || !this.canEditContent()) return
    const format = PHOTOPEA_FORMAT_BY_EXTENSION.get(this.file().getExtension())
    if (!format) return
    this.isSaving.set(true)
    this.saveTimeout = setTimeout(() => this.failToSave(), 120_000)
    this.postToPhotopea(`
      try {
        if (app.activeDocument.source === ${JSON.stringify(this.documentSource)}) {
          app.activeDocument.saveToOE(${JSON.stringify(format)});
        } else {
          app.echoToOE("sync-in:wrong-document");
        }
      } catch (error) {
        app.echoToOE("sync-in:wrong-document");
      }
    `)
  }

  override ngOnDestroy() {
    if (this.loadTimeout !== null) clearTimeout(this.loadTimeout)
    if (this.saveTimeout !== null) clearTimeout(this.saveTimeout)
    super.ngOnDestroy()
  }

  private onEditorDone(frame: Window) {
    if (this.loadTimeout === null) return
    if (this.loadStage === 'initializing') {
      this.loadStage = 'readingDocuments'
      this.postToPhotopea(`app.echoToOE("${this.documentCountPrefix}" + app.documents.length);`)
      return
    }
    if (this.existingDocumentCount === null) return

    if (this.loadStage === 'readingDocuments' && this.originalContent !== null) {
      // Wait for the document count script's acknowledgement before sending the file.
      this.loadStage = 'importing'
      frame.postMessage(this.originalContent, this.editorOrigin, [this.originalContent])
      this.originalContent = null
    } else if (this.loadStage === 'importing') {
      this.loadStage = 'confirmingImport'
      // Photopea assigns the source "file" to documents imported from an ArrayBuffer.
      this.postToPhotopea(`
        try {
          var imported = false;
          if (app.documents.length === ${this.existingDocumentCount + 1}) {
            var document = app.documents[${this.existingDocumentCount}];
            if (document.source === "file") {
              document.name = ${JSON.stringify(this.file().name)};
              document.source = ${JSON.stringify(this.documentSource)};
              imported = true;
            }
          }
          app.echoToOE(imported ? "sync-in:loaded" : "sync-in:load-failed");
        } catch (error) {
          app.echoToOE("sync-in:load-failed");
        }
      `)
    }
  }

  private finishLoad() {
    clearTimeout(this.loadTimeout)
    this.loadTimeout = null
    this.loaded.set(true)
  }

  private postToPhotopea(script: string) {
    this.editorFrame()?.nativeElement.contentWindow?.postMessage(script, this.editorOrigin)
  }

  private saveToSyncIn(content: ArrayBuffer) {
    clearTimeout(this.saveTimeout)
    this.saveTimeout = null
    if (this.isReadonly() || !this.isWriteable()) {
      this.failToSave()
      return
    }
    const sizeError = this.getSizeLimitError(content.byteLength)
    if (sizeError) {
      this.failToSave(new Error(sizeError))
      return
    }
    this.filesUpload
      .uploadFileContent(this.file(), content, true)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.finishSave(content.byteLength),
        error: (e: HttpErrorResponse) => this.failToSave(e)
      })
  }

  private failToSave(error?: Error | HttpErrorResponse) {
    if (this.saveTimeout !== null) clearTimeout(this.saveTimeout)
    this.saveTimeout = null
    this.isSaving.set(false)
    this.layout.sendNotification('error', 'Unable to save document', error?.message || this.file().name)
  }

  private finishSave(size: number) {
    this.isSaving.set(false)
    this.file().updateSize(size)
    this.file().updateHTimeAgo()
    this.fileChange.emit(this.file())
  }

  private getSizeLimitError(size: number): string | null {
    const maxUploadSize = this.store.server().files.transfers.maxUploadSize
    if (maxUploadSize == null || size <= maxUploadSize) return null
    const reason = this.layout.translateString('File size limit exceeded')
    return `${reason} (${convertBytesToText(size, 2)} / ${convertBytesToText(maxUploadSize, 2, true)})`
  }

  private failToLoad(error?: HttpErrorResponse) {
    if (this.loadTimeout !== null) clearTimeout(this.loadTimeout)
    this.loadTimeout = null
    this.originalContent = null
    this.iframeSrc.set(null)
    this.loadError.set(this.layout.translateString('Unable to open document'))
    if (this.isSupported() && !this.isReadonly()) void this.toggleReadonly()
    this.layout.sendNotification('error', 'Unable to open document', this.file().name, error)
  }
}
