import { z } from 'zod'
import { USER_ONLINE_STATUS } from '../constants/user.js'

export interface UserOnline {
  id: string
  login: string
  email: string
  fullName: string
  onlineStatus: USER_ONLINE_STATUS
}

export interface EventUpdateOnlineStatus {
  userId: string
  status: USER_ONLINE_STATUS
}

export const eventChangeOnlineStatusSchema = z.object({
  status: z.enum(USER_ONLINE_STATUS),
  store: z.boolean()
})

export type EventChangeOnlineStatus = z.infer<typeof eventChangeOnlineStatusSchema>
