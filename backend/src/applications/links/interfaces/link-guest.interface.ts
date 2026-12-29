import type { ShareMembers } from '../../shares/schemas/share-members.interface.js'
import type { User } from '../../users/schemas/user.interface.js'
import type { Link } from '../schemas/link.interface.js'

export type LinkGuest = Link &
  Pick<User, 'language' | 'isActive' | 'currentIp' | 'lastIp' | 'currentAccess' | 'lastAccess' | 'createdAt'> &
  Pick<ShareMembers, 'permissions'>

export type LinkAsUser = Pick<Link, 'uuid' | 'expiresAt' | 'limitAccess' | 'nbAccess' | 'requireAuth'> & {
  user: Omit<User, 'password'> | null
  isAttached: boolean
}
