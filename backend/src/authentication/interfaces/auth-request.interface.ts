import { FastifyRequest } from 'fastify'
import { UserModel } from '../../applications/users/models/user.model.js'
import type { AuthLink } from './auth-link.interface.js'

export interface FastifyAuthenticatedRequest extends FastifyRequest {
  query: Record<string, unknown> | undefined
  user: UserModel
  linkSession?: AuthLink
}
