import type { IncomingMessage, ServerResponse } from 'node:http'
import { finished } from 'node:stream'

const MAX_DISCARD_BYTES = 2 * 1024 * 1024
const DISCARD_TIMEOUT_MS = 2000
const CLOSE_TIMEOUT_MS = 1000

export function discardRejectedUploadBody(request: IncomingMessage, response: ServerResponse): void {
  if (request.httpVersionMajor !== 1 || request.readableEnded || request.destroyed) return
  if (!request.headers['transfer-encoding'] && (!request.headers['content-length'] || request.headers['content-length'] === '0')) return

  let discardedBytes = 0
  const discardTimeout = setTimeout(closeAfterReply, DISCARD_TIMEOUT_MS).unref()
  const stopWatchingBody = finished(request, { writable: false }, stopDiscarding)

  // Busboy may still be attached when the handler stops iterating over parts.
  request.unpipe().on('data', onData).resume()

  function stopDiscarding() {
    clearTimeout(discardTimeout)
    request.off('data', onData)
    stopWatchingBody()
  }

  function onData(chunk: Buffer) {
    discardedBytes += chunk.length
    if (discardedBytes > MAX_DISCARD_BYTES) closeAfterReply()
  }

  function closeAfterReply() {
    stopDiscarding()
    request.pause()
    const stopWatchingReply = finished(response, { readable: false }, (error) => {
      stopWatchingReply()
      if (error || !response.writableFinished || request.socket.destroyed || request.socket.writableEnded) return
      request.socket.end()
      const closeTimeout = setTimeout(() => request.socket.destroy(), CLOSE_TIMEOUT_MS).unref()
      request.socket.once('close', () => clearTimeout(closeTimeout))
    })
  }
}
