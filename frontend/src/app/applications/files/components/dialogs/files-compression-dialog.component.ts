import { Component, EventEmitter, HostListener, inject, Input, OnInit, Output, signal } from '@angular/core'
import { FormsModule } from '@angular/forms'
import { LucideDynamicIcon, LucideFileArchive } from '@lucide/angular'
import { TAR_EXTENSION, TAR_GZ_EXTENSION, ZIP_EXTENSION } from '@sync-in-server/backend/src/applications/files/core/constants/compress'
import type { CompressFileDto } from '@sync-in-server/backend/src/applications/files/operations/dto/file-operations.dto'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { AutofocusDirective } from '../../../../common/directives/auto-focus.directive'
import { LayoutService } from '../../../../layout/layout.service'
import { FilesService } from '../../services/files.service'

@Component({
  selector: 'app-files-compression-dialog',
  templateUrl: 'files-compression-dialog.component.html',
  imports: [LucideDynamicIcon, FormsModule, AutofocusDirective, L10nTranslateDirective, L10nTranslatePipe]
})
export class FilesCompressionDialogComponent implements OnInit {
  @Input() archiveProps: CompressFileDto = {
    name: '',
    files: [],
    compressInDirectory: true,
    compression: false,
    extension: TAR_EXTENSION
  }
  @Output() submitEvent = new EventEmitter()
  public disableInDirCompression = false
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected readonly layout = inject(LayoutService)
  protected readonly archiveExtensions: CompressFileDto['extension'][] = [TAR_EXTENSION, ZIP_EXTENSION]
  protected readonly icons = { LucideFileArchive }
  protected readonly submitted = signal(false)
  private readonly filesService = inject(FilesService)
  // Keep the original destination if the dialog outlives the current directory.
  private readonly directoryPath = this.filesService.currentRoute

  ngOnInit() {
    if (this.disableInDirCompression) {
      this.archiveProps.compressInDirectory = false
    }
  }

  @HostListener('document:keyup.enter')
  onEnter() {
    this.onSubmit()
  }

  onSubmit() {
    if (this.archiveProps.name && !this.submitted()) {
      this.submitted.set(true)
      this.filesService.compress(this.archiveProps, this.directoryPath)
      this.submitEvent.emit()
      this.layout.closeDialog()
    }
  }

  extensionLabel(extension: CompressFileDto['extension']) {
    return extension === TAR_EXTENSION && this.archiveProps.compression ? TAR_GZ_EXTENSION : extension
  }
}
