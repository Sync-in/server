import { configuration } from '../../../configuration/config.environment.js'
import { PUBLIC_LINKS_ROUTE } from '../../links/constants/routes.js'
import { SPACES_BASE_ROUTE } from '../../spaces/constants/routes.js'
import { SPACE_REPOSITORY } from '../../spaces/constants/spaces.js'
import { SYNC_BASE_ROUTE } from '../../sync/constants/routes.js'
import { NOTIFICATION_APP } from '../constants/notifications.js'
import type { NotificationContentWithUrl } from '../interfaces/notification-properties.interface.js'

function encodePath(path: string): string {
  return path
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')
}

function urlSpaceBase(): string {
  return `${configuration.server.publicUrl}/#/${SPACES_BASE_ROUTE}`
}

export function urlFromSpaceFile(notification: NotificationContentWithUrl): string {
  // A directly shared file uses its share alias, which may match another share's display name.
  const selector = notification.app === NOTIFICATION_APP.COMMENTS && notification.url === SPACE_REPOSITORY.SHARES ? 'selectRoot' : 'select'
  return `${urlSpaceBase()}/${encodePath(notification.url)}?${selector}=${encodeURIComponent(notification.element)}`
}

export function urlFromLink(uuid: string): string {
  return `${configuration.server.publicUrl}/#/${PUBLIC_LINKS_ROUTE.LINK}/${encodeURIComponent(uuid)}`
}

export function urlFromSpace(spaceName?: string): string {
  return `${urlSpaceBase()}${spaceName ? `?select=${encodeURIComponent(spaceName)}` : ''}`
}

export function urlFromSync(): string {
  return `${configuration.server.publicUrl}/#/${SYNC_BASE_ROUTE}`
}
