import { HttpClient } from '@angular/common/http'
import { inject, Injectable } from '@angular/core'
import { API_NOTIFICATIONS } from '@sync-in-server/backend/src/applications/notifications/constants/routes'
import type { NotificationFromUser } from '@sync-in-server/backend/src/applications/notifications/interfaces/notification-properties.interface'
import { catchError, EMPTY, Observable, tap, throwError } from 'rxjs'
import { take } from 'rxjs/operators'
import { AuthLinkService } from '../../auth/auth-link.service'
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
  private readonly authLink = inject(AuthLinkService)
  private readonly shownNotificationIds = new Set<NotificationFromUser['id']>()
  private mutationRevision = 0

  wasReadNotification(notificationId: NotificationFromUser['id']): Observable<void> {
    return this.applyMutation(this.http.patch<void>(`${API_NOTIFICATIONS}/${notificationId}`, null), () => {
      this.store.notifications.update((notifications) => {
        const notification = notifications.find((item) => item.id === notificationId)
        if (!notification) return notifications
        notification.soonRead = false
        notification.wasRead = true
        return [...notifications]
      })
    })
  }

  deleteNotification(notificationId?: NotificationFromUser['id']): Observable<void> {
    return this.applyMutation(this.http.delete<void>(`${API_NOTIFICATIONS}${notificationId ? `/${notificationId}` : ''}`), () => {
      this.store.notifications.update((notifications) => (notificationId ? notifications.filter((item) => item.id !== notificationId) : []))
    })
  }

  checkUnreadNotifications(checkLast = false): void {
    const userId = this.store.user()?.id
    const mutationRevision = this.mutationRevision
    this.http.get<NotificationFromUser[]>(API_NOTIFICATIONS).subscribe((response) => {
      if (userId !== this.store.user()?.id) return
      if (mutationRevision !== this.mutationRevision) {
        // A refresh started before a confirmed mutation can still contain the previous state.
        this.checkUnreadNotifications(checkLast)
        return
      }

      const notifications = response.map((notification) => new NotificationModel(notification, this.authLink.context()?.uuid ?? null))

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

  private applyMutation(request: Observable<void>, update: () => void): Observable<void> {
    const userId = this.store.user()?.id
    // A response can arrive after the active identity has changed.
    return request.pipe(
      tap(() => {
        if (userId !== this.store.user()?.id) return
        this.mutationRevision++
        update()
      }),
      catchError((error) => (userId === this.store.user()?.id ? throwError(() => error) : EMPTY))
    )
  }
}
