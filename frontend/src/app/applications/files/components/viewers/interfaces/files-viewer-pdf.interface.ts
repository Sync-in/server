export interface PdfViewerDocumentError {
  message: string
  reason: string | null
}

export interface PdfViewerWindow extends Window {
  readonly PDFViewerApplication?: {
    readonly initializedPromise: Promise<void>
    readonly eventBus: {
      on(eventName: 'documenterror', listener: (event: PdfViewerDocumentError) => void): void
      off(eventName: 'documenterror', listener: (event: PdfViewerDocumentError) => void): void
    } | null
  }
}
