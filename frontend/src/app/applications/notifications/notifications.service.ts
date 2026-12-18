import { HttpClient } from '@angular/common/http'
import { inject, Injectable } from '@angular/core'
import { API_NOTIFICATIONS, NOTIFICATIONS_ROUTE } from '@sync-in-server/backend/src/applications/notifications/constants/routes'
import type { NotificationFromUser } from '@sync-in-server/backend/src/applications/notifications/interfaces/notification-properties.interface'
import { map, Observable } from 'rxjs'
import { take } from 'rxjs/operators'
import type { ToastRef } from '../../common/components/toast/interfaces/toast.interface'
import { TAB_MENU } from '../../layout/layout.interfaces'
import { LayoutService } from '../../layout/layout.service'
import { StoreService } from '../../store/store.service'
import { NotificationModel } from './models/notification.model'

@Injectable({
  providedIn: 'root'
})
export class NotificationsService {
  private readonly http = inject(HttpClient)
  private readonly store = inject(StoreService)
  private readonly layout = inject(LayoutService)
  private readonly shownNotificationIds = new Set<NotificationFromUser['id']>()

  getNotifications(unread: boolean = false): Observable<NotificationModel[]> {
    return this.http
      .get<NotificationFromUser[]>(`${API_NOTIFICATIONS}${unread ? `/${NOTIFICATIONS_ROUTE.UNREAD}` : ''}`)
      .pipe(map((ns) => ns.map((n) => new NotificationModel(n))))
  }

  wasReadNotification(notificationId: NotificationFromUser['id']): Observable<void> {
    return this.http.patch<void>(`${API_NOTIFICATIONS}/${notificationId}`, null)
  }

  deleteNotification(notificationId?: NotificationFromUser['id']): Observable<void> {
    return this.http.delete<void>(`${API_NOTIFICATIONS}${notificationId ? `/${notificationId}` : ''}`)
  }

  checkUnreadNotifications(checkLast = false): void {
    this.getNotifications().subscribe((notifications: NotificationModel[]) => {
      let layoutNotification: ToastRef | void
      if (checkLast) {
        const notification = notifications[0]
        if (notification && !this.shownNotificationIds.has(notification.id)) {
          this.shownNotificationIds.add(notification.id)
          layoutNotification = this.layout.sendNotification(
            'warning',
            notification.fromUser.fullName,
            this.layout.translateString(`${this.layout.translateString(notification.content.event)}: <b>${notification.content.element}</b>`),
            null,
            { enableHtml: true }
          )
        }
      } else {
        const nbUnread = notifications.filter((n: NotificationModel) => !n.wasRead).length
        if (nbUnread) {
          layoutNotification = this.layout.sendNotification(
            'warning',
            'Notifications',
            this.layout.translateString(nbUnread === 1 ? 'one_notification' : 'nb_notifications', { nb: nbUnread })
          )
        }
      }
      if (layoutNotification) {
        layoutNotification.onTap.pipe(take(1)).subscribe(() => this.layout.showRSideBarTab(TAB_MENU.NOTIFICATIONS, true))
      }
      this.store.notifications.set(notifications)
    })
  }
}
