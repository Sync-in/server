import { USER_NOTIFICATION } from '../../users/constants/user.js'

export interface UserMailNotification {
  id: string
  email: string
  language: string | null
  notification: USER_NOTIFICATION
}
