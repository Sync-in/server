import { HttpClient, HttpErrorResponse } from '@angular/common/http'
import { inject, Injectable } from '@angular/core'
import { API_COMMENTS_FROM_SPACE, API_COMMENTS_RECENTS } from '@sync-in-server/backend/src/applications/comments/constants/routes'
import type { CreateOrUpdateCommentDto, DeleteCommentDto } from '@sync-in-server/backend/src/applications/comments/dto/comment.dto'
import type { CommentRecent } from '@sync-in-server/backend/src/applications/comments/interfaces/comment-recent.interface'
import type { Comment } from '@sync-in-server/backend/src/applications/comments/schemas/comment.interface'
import { map, Observable } from 'rxjs'
import { AuthLinkService } from '../../../auth/auth-link.service'
import { LayoutService } from '../../../layout/layout.service'
import { StoreService } from '../../../store/store.service'
import type { FileModel } from '../../files/models/file.model'
import { CommentRecentModel } from '../models/comment-recent.model'
import { CommentModel } from '../models/comment.model'

@Injectable({
  providedIn: 'root'
})
export class CommentsService {
  private readonly store = inject(StoreService)
  private readonly layout = inject(LayoutService)
  private readonly http = inject(HttpClient)
  private readonly authLink = inject(AuthLinkService)

  getComments(file: FileModel): Observable<CommentModel[]> {
    return this.http
      .get<Comment[]>(`${API_COMMENTS_FROM_SPACE}/${file.encodedPath}`)
      .pipe(map((comments) => comments.map((comment) => new CommentModel(comment, file.linkUuid))))
  }

  createComment(file: FileModel, createCommentDto: CreateOrUpdateCommentDto): Observable<CommentModel> {
    return this.http
      .post<Comment>(`${API_COMMENTS_FROM_SPACE}/${file.encodedPath}`, createCommentDto)
      .pipe(map((comment) => new CommentModel(comment, file.linkUuid)))
  }

  updateComment(file: FileModel, updateCommentDto: CreateOrUpdateCommentDto): Observable<CommentModel> {
    return this.http
      .patch<Comment>(`${API_COMMENTS_FROM_SPACE}/${file.encodedPath}`, updateCommentDto)
      .pipe(map((comment) => new CommentModel(comment, file.linkUuid)))
  }

  deleteComment(file: FileModel, deleteCommentDto: DeleteCommentDto): Observable<void> {
    return this.http.request<void>('delete', `${API_COMMENTS_FROM_SPACE}/${file.encodedPath}`, {
      body: deleteCommentDto
    })
  }

  loadRecents() {
    const linkUuid = this.authLink.context()?.uuid ?? null
    this.http
      .get<CommentRecent[]>(API_COMMENTS_RECENTS)
      .pipe(map((comments) => comments.map((comment) => new CommentRecentModel(comment, linkUuid))))
      .subscribe({
        next: (cs: CommentRecentModel[]) => this.store.commentsRecents.set(cs),
        error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Comments', 'Unable to load', e)
      })
  }
}
