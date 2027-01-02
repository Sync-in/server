import { HttpErrorResponse } from '@angular/common/http'
import { AfterViewInit, Component, effect, ElementRef, inject, OnDestroy, viewChildren } from '@angular/core'
import { Router } from '@angular/router'
import { LucideDynamicIcon, LucideTrash, LucideX } from '@lucide/angular'
import { NOTIFICATION_APP } from '@sync-in-server/backend/src/applications/notifications/constants/notifications'
import { L10nTranslateDirective } from 'angular-l10n'
import { AutoResizeDirective } from '../../../../common/directives/auto-resize.directive'
import { TimeAgoPipe } from '../../../../common/pipes/time-ago.pipe'
import { LayoutService } from '../../../../layout/layout.service'
import { StoreService } from '../../../../store/store.service'
import { SPACES_PATH } from '../../../spaces/spaces.constants'
import { UserAvatarComponent } from '../../../users/components/utils/user-avatar.component'
import { NotificationModel } from '../../models/notification.model'
import { NotificationsService } from '../../notifications.service'

@Component({
  selector: 'app-notifications',
  imports: [L10nTranslateDirective, AutoResizeDirective, LucideDynamicIcon, TimeAgoPipe, UserAvatarComponent],
  templateUrl: 'notifications.component.html'
})
export class NotificationsComponent implements AfterViewInit, OnDestroy {
  private readonly notificationsHtml = viewChildren<ElementRef<HTMLElement>>('notificationsHtml')
  protected readonly store = inject(StoreService)
  protected readonly icons = { LucideX, LucideTrash }
  private readonly router = inject(Router)
  private readonly layout = inject(LayoutService)
  private readonly notificationsService = inject(NotificationsService)
  private observer?: IntersectionObserver

  constructor() {
    // Re-observe the elements if notifications array has changes
    effect(() => {
      this.store.unreadNotifications()
      this.notificationsHtml()
      setTimeout(() => this.observeUnreadNotifications(), 0)
    })
  }

  ngAfterViewInit(): void {
    this.observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const element = entry.target as HTMLElement
            const notificationIndex = this.notificationsHtml().findIndex((el) => el.nativeElement === element)
            if (notificationIndex !== -1) {
              const notification = this.store.notifications()[notificationIndex]
              if (notification && !notification.wasRead) {
                notification.wasRead = true
                notification.soonRead = true
                this.store.notifications.update((notifications) => [...notifications])
                const userId = this.store.user()?.id
                // This delayed update belongs to the identity that saw the notification.
                setTimeout(() => {
                  if (userId === this.store.user()?.id) this.wasRead(notification, element)
                }, 2000)
              }
            }
          }
        })
      },
      {
        threshold: 0.5
      }
    )
  }

  ngOnDestroy() {
    this.observer?.disconnect()
    this.observer = undefined
  }

  remove(notificationId?: NotificationModel['id']) {
    this.notificationsService.deleteNotification(notificationId).subscribe({
      error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Notifications', 'Unable to delete', e)
    })
  }

  goto(n: NotificationModel) {
    if (n.content.externalUrl) {
      window.open(n.content.externalUrl, '_blank', 'noopener')
    } else {
      const element = n.content.app === NOTIFICATION_APP.SYNC ? n.content.element.split('/').at(-1) : n.content.element
      const selector = n.content.app === NOTIFICATION_APP.COMMENTS && n.content.url === SPACES_PATH.SHARES ? 'selectRoot' : 'select'
      this.router.navigate([SPACES_PATH.SPACES, ...n.content.url.split('/')], { queryParams: { [selector]: element } }).catch(console.error)
    }
  }

  private observeUnreadNotifications() {
    // Only watch the unread notifications
    if (!this.observer) return
    this.notificationsHtml().forEach((notificationElement, index) => {
      const notification: NotificationModel = this.store.notifications()[index]
      if (notification && !notification.wasRead) {
        this.observer.observe(notificationElement.nativeElement)
      }
    })
  }

  private wasRead(notification: NotificationModel, element: HTMLElement) {
    this.notificationsService.wasReadNotification(notification.id).subscribe({
      next: () => this.observer?.unobserve(element),
      error: (e: HttpErrorResponse) => {
        this.store.notifications.update((notifications) => {
          if (!notifications.includes(notification) || !notification.soonRead) return notifications
          notification.wasRead = false
          notification.soonRead = false
          return [...notifications]
        })
        this.layout.sendNotification('error', 'Notifications', 'Mark as read', e)
      }
    })
  }
}
