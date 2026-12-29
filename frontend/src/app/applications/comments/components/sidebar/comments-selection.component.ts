import { HttpErrorResponse } from '@angular/common/http'
import { Component, computed, inject, linkedSignal, signal } from '@angular/core'
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop'
import { LucideDynamicIcon, LucideSquarePen } from '@lucide/angular'
import { isProvisionalId } from '@sync-in-server/backend/src/common/shared'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { catchError, EMPTY, filter, switchMap, tap } from 'rxjs'
import { AutofocusDirective } from '../../../../common/directives/auto-focus.directive'
import { AutoResizeDirective } from '../../../../common/directives/auto-resize.directive'
import { TimeAgoPipe } from '../../../../common/pipes/time-ago.pipe'
import { TimeDateFormatPipe } from '../../../../common/pipes/time-date-format.pipe'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import { FilesService } from '../../../files/services/files.service'
import { UserAvatarComponent } from '../../../users/components/utils/user-avatar.component'
import { CommentModel } from '../../models/comment.model'
import { CommentsService } from '../../services/comments.service'

@Component({
  selector: 'app-comments-selection',
  imports: [
    AutofocusDirective,
    L10nTranslateDirective,
    AutoResizeDirective,
    L10nTranslatePipe,
    LucideDynamicIcon,
    TimeDateFormatPipe,
    TimeAgoPipe,
    UserAvatarComponent
  ],
  templateUrl: 'comments-selection.component.html'
})
export class CommentsSelectionComponent {
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected readonly commentEditContent = signal('')
  protected readonly comments = signal<CommentModel[]>([])
  protected readonly icons = { LucideSquarePen }
  private readonly store = inject(StoreService)
  protected readonly file = computed(() => (this.store.filesSelection().length ? this.store.filesSelection()[0] : null))
  // Refreshing the folder can clear the selection before recreating the same file model.
  private readonly draftFilePath = linkedSignal({
    source: () => this.file()?.path,
    computation: (path, previous): string | undefined => path ?? previous?.value
  })
  protected readonly commentContent = linkedSignal({ source: this.draftFilePath, computation: () => '' })
  private readonly layout = inject(LayoutService)
  private readonly commentsService = inject(CommentsService)
  private readonly filesService = inject(FilesService)
  constructor() {
    toObservable(this.file)
      .pipe(
        switchMap((file) => {
          this.comments.set([])
          this.commentEditContent.set('')
          if (!file?.hasComments) return EMPTY
          return this.commentsService.getComments(file).pipe(
            // The selection signal can change before it emits through toObservable.
            filter(() => file === this.file()),
            tap((comments) => {
              if (!comments.length && file.hasComments) {
                file.hasComments = false
                this.filesService.notifyFileCommentsChange(file)
              }
            }),
            catchError((e: HttpErrorResponse) => {
              if (file === this.file()) this.layout.sendNotification('error', 'Comments', 'Unable to load', e)
              return EMPTY
            })
          )
        }),
        takeUntilDestroyed()
      )
      .subscribe((comments) => this.comments.set(comments))
  }

  onEditComment(comment: CommentModel) {
    if (!comment.isEdited) {
      this.comments().forEach((c) => (c.isEdited = false))
    }
    comment.isEdited = !comment.isEdited
    this.commentEditContent.set(comment.isEdited ? comment.content : '')
    this.comments.set([...this.comments()])
  }

  postComment() {
    const file = this.file()
    const content = this.commentContent()
    if (!file || !content) return
    const path = file.path
    const fileId = file.id
    const userId = this.store.user()?.id

    this.commentsService.createComment(file, { content, fileId }).subscribe({
      next: (c: CommentModel) => {
        if (userId !== this.store.user()?.id) return
        const selectedFile = this.file()
        // A folder refresh can recreate this file before the server assigns its ID.
        const updatedFile =
          selectedFile?.path === path && (selectedFile.id === c.fileId || (selectedFile.id === fileId && isProvisionalId(fileId)))
            ? selectedFile
            : file
        const fileChanged = updatedFile.id !== c.fileId || !updatedFile.hasComments
        updatedFile.id = c.fileId
        updatedFile.hasComments = true
        if (fileChanged) this.filesService.notifyFileCommentsChange(updatedFile)
        if (this.draftFilePath() === path && this.commentContent() === content) this.commentContent.set('')
        if (updatedFile !== selectedFile) return
        this.comments.update((comments) => (comments.some((comment) => comment.id === c.id) ? comments : [c, ...comments]))
        this.store.filesSelection.update((files) => [...files])
      },
      error: (e: HttpErrorResponse) => {
        if (userId === this.store.user()?.id && this.file()?.path === path) this.layout.sendNotification('error', 'Comment', 'Unable to create', e)
      }
    })
  }

  removeComment(comment: CommentModel) {
    const file = this.file()
    if (!file) return

    this.commentsService.deleteComment(file, { commentId: comment.id, fileId: file.id }).subscribe({
      next: () => {
        if (file !== this.file()) return
        this.comments.update((comments) => comments.filter((c) => c.id !== comment.id))
        const hasComments = !!this.comments().length
        const fileChanged = file.hasComments !== hasComments
        file.hasComments = hasComments
        if (fileChanged) this.filesService.notifyFileCommentsChange(file)
        this.store.filesSelection.update((files) => [...files])
      },
      error: (e: HttpErrorResponse) => {
        if (file === this.file()) this.layout.sendNotification('error', 'Comment', 'Unable to delete', e)
      }
    })
  }

  updateComment(comment: CommentModel, content: string) {
    const file = this.file()
    if (!file) return

    this.commentsService.updateComment(file, { commentId: comment.id, fileId: file.id, content: content }).subscribe({
      next: (c: CommentModel) => {
        if (file !== this.file()) return
        comment.isEdited = false
        this.commentEditContent.set('')
        Object.assign(comment, c)
        this.comments.set([...this.comments()])
      },
      error: (e: HttpErrorResponse) => {
        if (file === this.file()) this.layout.sendNotification('error', 'Comment', 'Unable to update', e)
      }
    })
  }
}
