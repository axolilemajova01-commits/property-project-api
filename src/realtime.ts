import type { Server as HttpServer } from 'node:http'
import { createAdapter } from '@socket.io/redis-adapter'
import { Server } from 'socket.io'
import { env } from './env'
import { createRedis, watchRedis } from './redis'

/**
 * Socket.IO rooms:
 *   guest:{userId}       a guest's own request updates
 *   property:{propertyId} offers for a provider
 *   admin                 the matching monitor
 * The Redis adapter relays events between API instances, so any instance can emit to any room.
 */
export function createRealtime(server: HttpServer) {
  const pub = createRedis('socket-pub')
  const sub = watchRedis(pub.duplicate({ connectionName: 'ntlo-socket-sub' }), 'socket-sub')
  const io = new Server(server, {
    cors: { origin: env.WEB_ORIGIN, credentials: true },
    adapter: createAdapter(pub, sub),
  })

  io.on('connection', socket => {
    // Room joins will be authorised from the session in phase 1. Until then the client says who it is.
    const { room } = socket.handshake.auth as { room?: string }
    if (typeof room === 'string' && /^(guest|property):[\w-]+$|^admin$/.test(room)) void socket.join(room)
  })

  return {
    io,
    /** The web prototype listens for a string payload on the `notification` event. */
    notify: (room: string, message: string) => io.to(room).emit('notification', message),
    async close() {
      await io.close()
      await Promise.allSettled([pub.quit(), sub.quit()])
    },
  }
}

export type Realtime = ReturnType<typeof createRealtime>
