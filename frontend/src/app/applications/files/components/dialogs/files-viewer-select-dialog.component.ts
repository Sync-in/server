import { Component, computed, inject, Input, signal } from '@angular/core'
import { FormsModule } from '@angular/forms'
import { LucideDynamicIcon, LucideFile, LucideFileText, LucideFileTypeCorner, LucideImage, LucidePencil } from '@lucide/angular'
import { COLLABORA_EDITOR } from '@sync-in-server/backend/src/applications/files/editors/collabora-online/collabora-online.constants'
import {
  EURO_OFFICE_APP_LOCK,
  EURO_OFFICE_EDITOR,
  ONLY_OFFICE_APP_LOCK,
  ONLY_OFFICE_EDITOR
} from '@sync-in-server/backend/src/applications/files/editors/only-office/only-office.constants'
import type { UserPreferences } from '@sync-in-server/backend/src/applications/users/interfaces/user-preferences.interface'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import { UserService } from '../../../users/user.service'
import type { FileViewerChoice } from '../../interfaces/file-viewer.interface'
import { FileModel } from '../../models/file.model'

@Component({
  selector: 'app-files-viewer-select-dialog',
  imports: [LucideDynamicIcon, L10nTranslateDirective, L10nTranslatePipe, FormsModule],
  templateUrl: 'files-viewer-select-dialog.component.html',
  styleUrls: ['./files-viewer-select-dialog.scss']
})
export class FilesViewerSelectDialog {
  @Input({ required: true }) file: FileModel = null
  @Input() viewerKind: FileViewerChoice['kind'] = 'office'
  selectedViewer: FileViewerChoice | null = null
  protected readonly rememberChoice = signal(false)
  protected readonly collaboraEditor = COLLABORA_EDITOR
  protected readonly icons = { LucideFile, LucideFileTypeCorner, LucideFileText }
  protected readonly imageViewerChoices = [
    { selection: { kind: 'image', viewer: 'preview' }, label: 'Preview', description: 'Browse your images in the gallery.', icon: LucideImage },
    { selection: { kind: 'image', viewer: 'photopea' }, label: 'Open in Photopea', description: 'Layers and retouching tools.', icon: LucidePencil }
  ] as const
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected layout = inject(LayoutService)
  private readonly store = inject(StoreService)
  private readonly userService = inject(UserService)
  protected readonly canRememberChoice = computed(() => this.store.user()?.isLink === false)
  protected readonly officeEditorProvider = computed<NonNullable<UserPreferences['editor']>>(() =>
    this.store.server().files.editors.onlyoffice ? ONLY_OFFICE_EDITOR : EURO_OFFICE_EDITOR
  )
  protected readonly officeEditorName = computed(() =>
    this.officeEditorProvider() === EURO_OFFICE_EDITOR ? EURO_OFFICE_APP_LOCK : ONLY_OFFICE_APP_LOCK
  )
  protected readonly pdfViewerChoices = computed(
    () =>
      [
        {
          selection: { kind: 'pdf', viewer: 'preview' },
          label: 'Preview',
          description: 'Read the PDF and browse its pages.',
          icon: LucideFileText
        },
        {
          selection: { kind: 'pdf', viewer: 'office' },
          label: this.officeEditorName(),
          description: 'Edit the PDF and save your changes.',
          icon: LucidePencil
        }
      ] as const
  )

  selectViewer(choice: FileViewerChoice) {
    this.selectedViewer = choice
    this.layout.closeDialog()
  }

  selectOfficeViewer(viewer: NonNullable<UserPreferences['editor']>) {
    if (this.rememberChoice() && this.canRememberChoice()) {
      this.userService.setEditorProviderPreference(viewer)
    }
    this.selectViewer({ kind: 'office', viewer })
  }
}
