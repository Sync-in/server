import type { Comment } from '@sync-in-server/backend/src/applications/comments/schemas/comment.interface'
import { userAvatarUrl } from '../../users/user.functions'

export class CommentModel implements Comment {
  id: Comment['id']
  userId: Comment['userId']
  fileId: string
  content: string
  createdAt: Date
  modifiedAt: Date

  // extra properties
  author: Comment['author'] & { avatarUrl: string }
  isFileOwner: boolean

  // states
  dateToShow: Date
  isEdited: boolean
  wasModified = false
  isHover: boolean

  constructor(props: Comment, linkUuid: string | null) {
    Object.assign(this, props)
    this.author.avatarUrl = userAvatarUrl(this.author.login, linkUuid)
    this.wasModified = this.createdAt !== this.modifiedAt
    this.dateToShow = this.wasModified ? this.modifiedAt : this.createdAt
  }
}
