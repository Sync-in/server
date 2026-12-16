import type { JwtIdentityPayload, JwtPayloadBase } from '../../../../authentication/interfaces/jwt-payload.interface.js'
import { TOKEN_TYPE } from '../../../../authentication/interfaces/token.interface.js'
import type { FastifySpaceRequest } from '../../../spaces/interfaces/space-request.interface.js'

export interface JwtIdentityCollaboraOnlinePayload extends JwtIdentityPayload {
  spaceUrl: string
  dbFileHash: string
  postMessageOrigin?: string
  revisionId?: string
  readOnly?: true
}

export interface JwtPayloadCollaboraOnline extends JwtPayloadBase {
  identity: JwtIdentityCollaboraOnlinePayload
  tokenType: TOKEN_TYPE.COLLABORA_ONLINE
}

export interface FastifyCollaboraOnlineSpaceRequest extends FastifySpaceRequest {
  user: FastifySpaceRequest['user'] &
    Partial<Pick<JwtIdentityCollaboraOnlinePayload, 'spaceUrl' | 'dbFileHash' | 'revisionId' | 'readOnly' | 'postMessageOrigin'>>
  params: FastifySpaceRequest['params'] & { dbFileHash?: string }
}

export interface CollaboraOnlineCheckFileInfo {
  BaseFileName: string
  BreadcrumbDocName: string
  OwnerId: string
  UserId: string
  UserFriendlyName: string
  Version: string
  Size: number
  LastModifiedTime: string
  ReadOnly: boolean
  PostMessageOrigin?: string
  UserExtraInfo: { avatar: string }
  UserCanNotWriteRelative: true
  UserCanWrite: boolean
  UserCanRename: false
  SupportsRename: false
  SupportsUpdate: boolean
  SupportsExport: boolean
  SupportsCoauth: boolean
  SupportsLocks: boolean
  SupportsGetLock: boolean
}
