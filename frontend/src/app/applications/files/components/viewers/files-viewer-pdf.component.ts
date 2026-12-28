import { Component, computed, DestroyRef, ElementRef, HostListener, inject, input, signal, viewChild } from '@angular/core'
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser'
import { assetsUrl } from '../../files.constants'
import { FileModel } from '../../models/file.model'
import type { PdfViewerDocumentError, PdfViewerWindow } from './interfaces/files-viewer-pdf.interface'

@Component({
  selector: 'app-files-viewer-pdf',
  template: `
    @if (loadError(); as message) {
      <div [style.height.px]="currentHeight()" class="d-flex align-items-center justify-content-center p-4" role="alert">
        {{ message }}
      </div>
    } @else {
      <iframe #pdfIframe [src]="url()" class="app-viewer-iframe" [style.height.px]="currentHeight()" (load)="onViewerLoaded()"></iframe>
    }
  `
})
export class FilesViewerPdfComponent {
  private readonly pdfIframe = viewChild<ElementRef<HTMLIFrameElement>>('pdfIframe')
  readonly file = input.required<FileModel>()
  readonly currentHeight = input<number>()
  protected readonly loadError = signal<string | null>(null)
  private readonly destroyRef = inject(DestroyRef)
  private readonly sanitizer = inject(DomSanitizer)
  private readonly pdfjsUrl = `${assetsUrl}/pdfjs/web/viewer.html?file=`
  readonly url = computed<SafeResourceUrl | null>(() => {
    if (!this.file()) return null
    const dataUrl = this.file().revisionPreview ? encodeURIComponent(this.file().dataUrl) : this.file().dataUrl
    return this.sanitizer.bypassSecurityTrustResourceUrl(`${this.pdfjsUrl}${dataUrl}`)
  })

  // PDF.js can report a document error before the iframe load event.
  @HostListener('document:webviewerloaded', ['$event'])
  async onViewerReady(event: Event): Promise<void> {
    const source = (event as CustomEvent<{ source: PdfViewerWindow }>).detail?.source
    if (!source || source !== this.pdfIframe()?.nativeElement.contentWindow) return

    const viewer = source.PDFViewerApplication
    if (!viewer) return
    await viewer.initializedPromise
    if (this.destroyRef.destroyed) return

    const onDocumentError = ({ message, reason }: PdfViewerDocumentError): void => {
      // When the prompt is cancelled, PDF.js reports the password request that was dismissed.
      if (this.destroyRef.destroyed || reason === 'No password given' || reason === 'Incorrect Password') return

      viewer.eventBus?.off('documenterror', onDocumentError)
      this.loadError.set(message)
    }
    viewer.eventBus?.on('documenterror', onDocumentError)
  }

  onViewerLoaded(): void {
    setTimeout(() => this.hideEditorButtons(), 100)
  }

  private hideEditorButtons() {
    const doc = this.pdfIframe()?.nativeElement.contentDocument
    if (!doc) return
    doc.querySelector('#downloadButton')?.classList.add('hidden')
    doc.querySelector('#editorModeButtons')?.classList.add('hidden')
    doc.querySelector('#editorModeSeparator')?.classList.add('hidden')
    const secondaryOpenFile = doc.querySelector('#secondaryOpenFile')
    secondaryOpenFile?.classList.add('hidden')
    const separator = secondaryOpenFile?.nextElementSibling?.nextElementSibling
    if (separator?.classList.contains('horizontalToolbarSeparator')) {
      separator.classList.add('hidden')
    }
  }
}
