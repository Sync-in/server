import { Inject, Injectable } from '@nestjs/common'
import { and, desc, eq, inArray, SQL, sql } from 'drizzle-orm'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import { type DBSchema } from '../../../infrastructure/database/interfaces/database.interface.js'
import { dbCheckAffectedRows } from '../../../infrastructure/database/utils.js'
import { USER_NOTIFICATION } from '../../users/constants/user.js'
import { userFullNameSQL, users } from '../../users/schemas/users.schema.js'
import type { NotificationContent, NotificationFromUser } from '../interfaces/notification-properties.interface.js'
import type { UserMailNotification } from '../interfaces/user-mail-notification.interface.js'
import type { Notification } from '../schemas/notification.interface.js'
import { notifications } from '../schemas/notifications.schema.js'

@Injectable()
export class NotificationsQueries {
  constructor(@Inject(DB_TOKEN_PROVIDER) private readonly db: DBSchema) {}

  list(userId: number, onlyUnread: boolean = false): Promise<NotificationFromUser[]> {
    const where: SQL[] = [eq(notifications.toUserId, userId), ...(onlyUnread ? [eq(notifications.wasRead, false)] : [])]
    return this.db
      .select({
        id: notifications.id,
        fromUser: { id: users.id, login: users.login, email: users.email, fullName: userFullNameSQL(users) },
        content: notifications.content,
        wasRead: notifications.wasRead,
        createdAt: notifications.createdAt
      } satisfies Record<keyof NotificationFromUser, any>)
      .from(notifications)
      .leftJoin(users, eq(users.id, notifications.fromUserId))
      .where(and(...where))
      .orderBy(desc(notifications.id))
  }

  async create(fromUserId: number | null, toUserIds: number[], content: NotificationContent): Promise<void> {
    dbCheckAffectedRows(
      await this.db.insert(notifications).values(
        toUserIds.map((toUserId: number) => ({
          fromUserId: fromUserId,
          toUserId: toUserId,
          content: content
        }))
      ),
      toUserIds.length
    )
  }

  async wasRead(userId: number, notificationId: Notification['id']): Promise<void> {
    await this.db
      .update(notifications)
      .set({ wasRead: true } as Notification)
      .where(and(eq(notifications.toUserId, userId), eq(notifications.id, notificationId), eq(notifications.wasRead, false)))
  }

  async delete(userId: number, notificationId?: Notification['id']): Promise<void> {
    await this.db
      .delete(notifications)
      .where(and(eq(notifications.toUserId, userId), notificationId === undefined ? undefined : eq(notifications.id, notificationId)))
  }

  async deleteExpired(): Promise<number> {
    const [result] = await this.db.execute(
      sql`DELETE FROM ${notifications} WHERE ${notifications.createdAt} < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 6 MONTH)`
    )
    return result.affectedRows
  }

  usersNotifiedByEmail(userIds: number[]): Promise<UserMailNotification[]> {
    return this.db
      .select({
        id: users.id,
        email: users.email,
        language: users.language,
        notification: users.notification
      } satisfies Record<keyof UserMailNotification, any>)
      .from(users)
      .where(and(inArray(users.id, userIds), eq(users.notification, USER_NOTIFICATION.APPLICATION_EMAIL)))
  }
}
