import proxyAddr from '@fastify/proxy-addr'
import type { Socket } from 'socket.io'
import { configuration } from '../../configuration/config.environment.js'

const trustedProxies =
  typeof configuration.server.trustProxy === 'string' && configuration.server.trustProxy
    ? configuration.server.trustProxy.split(',').map((address) => address.trim())
    : configuration.server.trustProxy
const trustProxy = trustedProxies === true ? () => true : proxyAddr.compile(trustedProxies || [])

export function getClientAddress(socket: Socket) {
  if (configuration.server.trustProxy && socket.request?.socket?.remoteAddress) {
    return proxyAddr(socket.request, trustProxy)
  }

  return socket.handshake.address || socket.conn.remoteAddress
}
