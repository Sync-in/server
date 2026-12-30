import type { Socket } from 'socket.io'
import type { JwtIdentityPayload } from '../../../authentication/interfaces/jwt-payload.interface.js'
import type { AuthLinkIdentity } from '../../../authentication/interfaces/auth-link.interface.js'

export type SocketWithClientAddress = Socket & { clientAddress: string | undefined }

export type AuthenticatedSocketIO = SocketWithClientAddress & { user: JwtIdentityPayload; tokenExpiresAt: number; linkSession?: AuthLinkIdentity }
