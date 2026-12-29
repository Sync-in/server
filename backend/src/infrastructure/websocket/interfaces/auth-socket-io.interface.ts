import { Socket } from 'socket.io'
import type { JwtIdentityPayload } from '../../../authentication/interfaces/jwt-payload.interface.js'
import type { AuthLinkIdentity } from '../../../authentication/interfaces/auth-link.interface.js'

export type AuthenticatedSocketIO = Socket & { user: JwtIdentityPayload; tokenExpiresAt: number; linkSession?: AuthLinkIdentity }
