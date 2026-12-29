import { USER_ONLINE_STATUS } from '@sync-in-server/backend/src/applications/users/constants/user'
import type { UserOnline } from '@sync-in-server/backend/src/applications/users/interfaces/websocket.interface'
import { popFromObject } from '@sync-in-server/backend/src/common/shared'
import { USER_ONLINE_STATUS_LIST } from '../user.constants'
import { userAvatarUrl } from '../user.functions'

export class UserOnlineModel implements UserOnline {
  id: UserOnline['id']
  login: string
  email: string
  fullName: string
  onlineStatus: USER_ONLINE_STATUS

  // extra properties
  avatarUrl: string
  onlineTextStatus: string

  constructor(props: UserOnline, linkUuid: string | null = null) {
    this.setOnlineStatus(popFromObject('status', props))
    this.avatarUrl = userAvatarUrl(props.login, linkUuid)
    Object.assign(this, props)
  }

  setOnlineStatus(status: USER_ONLINE_STATUS) {
    this.onlineStatus = status
    this.onlineTextStatus = USER_ONLINE_STATUS_LIST[status]
  }
}
