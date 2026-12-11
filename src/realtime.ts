import type { Server as HttpServer } from 'node:http'
import { createAdapter } from '@socket.io/redis-adapter'
import { Server } from 'socket.io'
import { eq } from 'drizzle-orm'
import { readSession, sessionCookie } from './auth/sessions'
import { db } from './db/client'
import { properties, users } from './db/schema'
import { env } from './env'
import { createRedis, watchRedis } from './redis'

/**
 * Socket.IO rooms:
 *   guest:{userId}       a guest's own request updates
 *   property:{propertyId} offers for a provider
 *   admin                 the matching monitor
 * Rooms are joined from the session on connection.
 * The Redis adapter relays events between API instances, so any instance can emit to any room.
 */
function cookieValue(header: string | undefined, name: string) {
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === name) return decodeURIComponent(part.slice(at + 1).trim())
  }
  return undefined
}

export function createRealtime(server: HttpServer) {
  const pub = createRedis('socket-pub')
  const sub = watchRedis(pub.duplicate({ connectionName: 'ntlo-socket-sub' }), 'socket-sub')
  const io = new Server(server, {
    cors: { origin: env.WEB_ORIGIN, credentials: true },
    adapter: createAdapter(pub, sub),
  })

  // Rooms come from the session cookie and the database, never from what the browser asks for.
  io.on('connection', async socket => {
    try {
      const token = cookieValue(socket.handshake.headers.cookie, sessionCookie)
      const session = await readSession(token)
      if (!session) return void socket.disconnect(true)
      const [user] = await db.select({ role: users.role }).from(users).where(eq(users.id, session.userId))
      if (!user) return void socket.disconnect(true)
      if (user.role === 'guest') await socket.join('guest:' + session.userId)
      if (user.role === 'admin') await socket.join('admin')
      if (user.role === 'provider') {
        const owned = await db
          .select({ id: properties.id })
          .from(properties)
          .where(eq(properties.ownerId, session.userId))
        await socket.join(owned.map(row => 'property:' + row.id))
      }
    } catch {
      socket.disconnect(true)
    }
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
