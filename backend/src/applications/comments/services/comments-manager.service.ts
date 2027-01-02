import { toErrorMessage } from '../../../common/errors.js'
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common'
import path from 'node:path'
import type { FileProps } from '../../files/core/interfaces/file-props.interface.js'
import { FilesQueries } from '../../files/core/services/files-queries.service.js'
import { dirName, fileName, fileStorageScope, getProps, isPathExists, isPathInside } from '../../files/core/utils/files.js'
import { NOTIFICATION_APP, NOTIFICATION_APP_EVENT } from '../../notifications/constants/notifications.js'
import { NotificationContent } from '../../notifications/interfaces/notification-properties.interface.js'
import { UserMailNotification } from '../../notifications/interfaces/user-mail-notification.interface.js'
import { NotificationsManager } from '../../notifications/services/notifications-manager.service.js'
import { SharesQueries } from '../../shares/services/shares-queries.service.js'
import { SPACE_ALIAS, SPACE_REPOSITORY } from '../../spaces/constants/spaces.js'
import { SpaceEnv } from '../../spaces/models/space-env.model.js'
import { SpacesManager } from '../../spaces/services/spaces-manager.service.js'
import { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import { PATH_TO_SPACE_SEGMENTS } from '../../spaces/utils/routes.js'
import { USER_PERMISSION } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import { UsersManager } from '../../users/services/users-manager.service.js'
import type { CreateOrUpdateCommentDto, DeleteCommentDto } from '../dto/comment.dto.js'
import { CommentRecent } from '../interfaces/comment-recent.interface.js'
import type { Comment } from '../schemas/comment.interface.js'
import { CommentsQueries } from './comments-queries.service.js'

@Injectable()
export class CommentsManager {
  private readonly logger = new Logger(CommentsManager.name)

  constructor(
    private readonly commentQueries: CommentsQueries,
    private readonly filesQueries: FilesQueries,
    private readonly notificationsManager: NotificationsManager,
    private readonly spacesManager: SpacesManager,
    private readonly spacesQueries: SpacesQueries,
    private readonly usersManager: UsersManager,
    private readonly sharesQueries: SharesQueries
  ) {}

  async getComments(user: UserModel, space: SpaceEnv): Promise<Comment[]> {
    const fileId = await this.getFileId(space)
    if (fileId === undefined) {
      return []
    }
    return this.commentQueries.getComments(user.id, space.dbFile?.ownerId === user.id, fileId)
  }

  async createComment(user: UserModel, space: SpaceEnv, createCommentDto: CreateOrUpdateCommentDto): Promise<Comment> {
    if ((space.dbFile.spaceExternalRootId || space.dbFile.shareExternalId) && space.dbFile.path === '.') {
      // If path is empty a file with path = '.' and name = '.' will be created
      // The space browser does not support this kind of file and will remove it
      // Maybe to implement later
      throw new HttpException('Not supported on this kind of location', HttpStatus.BAD_REQUEST)
    }
    const fileId = await this.getFileId(space, createCommentDto.fileId)
    const commentId = await this.commentQueries.createComment(user.id, fileId, createCommentDto.content)
    this.notify(user, fileId, space, createCommentDto.content).catch((e: Error) =>
      this.logger.error({ tag: this.createComment.name, msg: toErrorMessage(e) })
    )
    return this.getCommentOrThrow(user, space, commentId)
  }

  async updateComment(user: UserModel, space: SpaceEnv, updateCommentDto: CreateOrUpdateCommentDto): Promise<Comment> {
    const [comment] = await this.commentQueries.getComments(user.id, space.dbFile?.ownerId === user.id, null, updateCommentDto.commentId)
    if (!comment) {
      throw new HttpException('Location not found', HttpStatus.NOT_FOUND)
    }
    const fileId = await this.getFileId(space)
    if (fileId === undefined || updateCommentDto.fileId !== fileId || comment.fileId !== fileId) {
      throw new HttpException('File id mismatch', HttpStatus.BAD_REQUEST)
    }
    if (!(await this.commentQueries.updateComment(user.id, updateCommentDto.commentId!, updateCommentDto.fileId, updateCommentDto.content))) {
      throw new HttpException('Unable to update', HttpStatus.INTERNAL_SERVER_ERROR)
    }
    return this.getCommentOrThrow(user, space, comment.id)
  }

  async deleteComment(user: UserModel, space: SpaceEnv, deleteCommentDto: DeleteCommentDto): Promise<void> {
    const fileId = await this.getFileId(space)
    if (fileId === undefined || deleteCommentDto.fileId !== fileId) {
      throw new HttpException('File id mismatch', HttpStatus.BAD_REQUEST)
    }
    if (!(await this.commentQueries.deleteComment(user.id, deleteCommentDto.commentId, fileId, space.dbFile?.ownerId === user.id))) {
      throw new HttpException('You are not allowed to do this action', HttpStatus.FORBIDDEN)
    }
  }

  private async getCommentOrThrow(user: UserModel, space: SpaceEnv, commentId: Comment['id']): Promise<Comment> {
    const [comment] = await this.commentQueries.getComments(user.id, space.dbFile?.ownerId === user.id, null, commentId)
    if (!comment) {
      throw new HttpException('Comment not found', HttpStatus.NOT_FOUND)
    }
    return comment
  }

  private async getFileId(space: SpaceEnv): Promise<string | undefined>
  private async getFileId(space: SpaceEnv, fileId: string): Promise<string>
  private async getFileId(space: SpaceEnv, fileId?: string): Promise<string | undefined> {
    if (!(await isPathExists(space.realPath))) {
      throw new HttpException('Location not found', HttpStatus.NOT_FOUND)
    }
    const fileProps: FileProps = { ...(await getProps(space.realPath, space.dbFile.path)), id: undefined }
    if (fileId !== undefined) {
      // get or create
      return this.filesQueries.getOrCreateSpaceFile(fileId, fileProps, space.dbFile, { rejectIdMismatch: true })
    } else {
      // get only
      return this.filesQueries.getSpaceFileId(fileProps, space.dbFile)
    }
  }

  async getRecents(user: UserModel, limit: number): Promise<CommentRecent[]> {
    return this.commentQueries.getRecentsFromUser(user, limit)
  }

  private async notify(fromUser: UserModel, fileId: string, space: SpaceEnv, comment: string): Promise<void> {
    const candidates = await this.commentQueries.membersToNotify(fromUser.id, fileId)
    if (!candidates.length) return

    const urlSegments = PATH_TO_SPACE_SEGMENTS(space.url)
    const members: UserMailNotification[] = []
    for (const candidate of candidates) {
      const recipient = await this.usersManager.fromUserId(candidate.id)
      if (!recipient?.isActive) continue
      if (await this.canReadCommentedFile(recipient, urlSegments, fileId)) {
        members.push(candidate)
        continue
      }
      if (!space.inPersonalSpace && recipient.id === space.dbFile.ownerId) {
        const repository = space.dbFile.inTrash ? SPACE_REPOSITORY.TRASH : SPACE_REPOSITORY.FILES
        const ownerSegments = PATH_TO_SPACE_SEGMENTS(`${repository}/${SPACE_ALIAS.PERSONAL}/${space.dbFile.path}`)
        if (await this.canReadCommentedFile(recipient, ownerSegments, fileId)) {
          this.sendCommentNotification([candidate], fromUser, ownerSegments.join('/'), comment)
          continue
        }
      }
      const shareUrl = await this.findCommentedFileShare(recipient, space, fileId).catch((e: unknown) => {
        this.logger.error({ tag: this.findCommentedFileShare.name, msg: toErrorMessage(e) })
        return undefined
      })
      const url =
        shareUrl ??
        (await this.findCommentedFileInOriginSpace(recipient, space, fileId).catch((e: unknown) => {
          this.logger.error({ tag: this.findCommentedFileInOriginSpace.name, msg: toErrorMessage(e) })
          return undefined
        }))
      if (url) this.sendCommentNotification([candidate], fromUser, url, comment)
    }
    if (members.length) this.sendCommentNotification(members, fromUser, space.url, comment)
  }

  private async findCommentedFileShare(recipient: UserModel, space: SpaceEnv, fileId: string): Promise<string | undefined> {
    if (!recipient.havePermission(USER_PERMISSION.SHARES)) return undefined
    const sourceScope = fileStorageScope(space.dbFile)
    for (const { file, dbFile } of await this.sharesQueries.shareRootFiles(recipient, null)) {
      if (!file.root?.enabled || (space.inSharesRepository && file.root.alias === space.alias)) continue

      const urlSegments = [SPACE_REPOSITORY.SHARES, file.root.alias]
      if (file.id !== fileId) {
        if (!dbFile || file.isDir === false || !isPathInside(dbFile.path, space.dbFile.path)) continue
        const shareScope = fileStorageScope(dbFile)
        // Descendants of an external share use the highest external ancestor's storage ID.
        const sameStorage = sourceScope.shareExternalId
          ? sourceScope.shareExternalId === shareScope.shareExternalId
          : !shareScope.shareExternalId &&
            sourceScope.ownerId === shareScope.ownerId &&
            sourceScope.spaceId === shareScope.spaceId &&
            sourceScope.spaceExternalRootId === shareScope.spaceExternalRootId &&
            sourceScope.inTrash === shareScope.inTrash
        if (!sameStorage) continue
        urlSegments.push(...path.relative(dbFile.path, space.dbFile.path).split(path.sep))
      }
      if (await this.canReadCommentedFile(recipient, urlSegments, fileId)) return urlSegments.join('/')
    }
    return undefined
  }

  private async findCommentedFileInOriginSpace(recipient: UserModel, space: SpaceEnv, fileId: string): Promise<string | undefined> {
    if (!space.inSharesRepository || space.dbFile.shareExternalId || !recipient.havePermission(USER_PERMISSION.SPACES)) return undefined

    // A personal file anchored in a collaborative space keeps its personal storage identity.
    const source = space.dbFile.spaceId
      ? { spaceId: space.dbFile.spaceId, spaceRootId: space.dbFile.spaceExternalRootId }
      : await this.sharesQueries.shareEnv(space.id)
    if (!source?.spaceId) return undefined

    const [origin] = await this.spacesQueries.spaces(recipient.id, true, source.spaceId)
    if (!origin?.enabled) return undefined

    const repository = space.dbFile.inTrash ? SPACE_REPOSITORY.TRASH : SPACE_REPOSITORY.FILES
    const segments = [repository, origin.alias]
    let relativePath = space.dbFile.path
    if (source.spaceRootId) {
      const root = (await this.spacesQueries.getSpaceRoots(origin.id)).find(({ id }) => id === source.spaceRootId)
      if (!root) return undefined
      segments.push(root.alias)
      if (!space.dbFile.spaceId) {
        if (root.owner?.id !== space.dbFile.ownerId || !root.file?.path || !isPathInside(root.file.path, relativePath, true)) return undefined
        relativePath = path.relative(root.file.path, relativePath)
      }
    } else if (!space.dbFile.spaceId) {
      return undefined
    }
    if (relativePath && relativePath !== '.') segments.push(...PATH_TO_SPACE_SEGMENTS(relativePath))
    return (await this.canReadCommentedFile(recipient, segments, fileId)) ? segments.join('/') : undefined
  }

  private sendCommentNotification(members: UserMailNotification[], fromUser: UserModel, url: string, comment: string): void {
    const notification: NotificationContent = {
      app: NOTIFICATION_APP.COMMENTS,
      event: NOTIFICATION_APP_EVENT.COMMENTS,
      element: fileName(url),
      url: dirName(url)
    }
    this.notificationsManager
      .create(members, notification, {
        author: fromUser,
        content: comment
      })
      .catch((e: Error) => this.logger.error({ tag: this.notify.name, msg: toErrorMessage(e) }))
  }

  private async canReadCommentedFile(recipient: UserModel, urlSegments: string[], fileId: string): Promise<boolean> {
    try {
      const space = await this.spacesManager.resolveAccessibleSpace(recipient, urlSegments)
      // A readable path can refer to a different file after a move or a change to a share root.
      return (await this.getFileId(space)) === fileId
    } catch (e) {
      if (!(e instanceof HttpException) || e.getStatus() >= HttpStatus.INTERNAL_SERVER_ERROR) {
        this.logger.error({ tag: this.canReadCommentedFile.name, msg: toErrorMessage(e) })
      }
      return false
    }
  }
}
