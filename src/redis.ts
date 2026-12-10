import { Redis, type RedisOptions } from 'ioredis'
import { env } from './env'

const lastLogged = new Map<string, string>()

/** Logs each connection's errors once per distinct error, not on every reconnect attempt. */
function watch(client: Redis, name: string) {
  client.on('error', (error: Error & { code?: string }) => {
    const summary = error.code ?? error.message
    if (lastLogged.get(name) === summary) return
    lastLogged.set(name, summary)
    console.error(`[redis:${name}] ${summary}`)
  })
  client.on('ready', () => {
    if (lastLogged.delete(name)) console.info(`[redis:${name}] reconnected`)
  })
  return client
}

/**
 * Creates a long-lived Redis connection for BullMQ and Socket.IO. These wait for Redis
 * to come back (maxRetriesPerRequest: null, which BullMQ requires for blocking commands).
 */
export function createRedis(name: string, options: RedisOptions = {}) {
  return watch(
    new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, connectionName: 'ntlo-' + name, ...options }),
    name,
  )
}

/** Adds an error handler to a duplicated connection. */
export const watchRedis = watch

/**
 * Client for request handling: sessions, rate limits and caching. It fails fast while
 * Redis is down so an HTTP request returns an error instead of hanging.
 */
export const redis = createRedis('main', { maxRetriesPerRequest: 1, enableOfflineQueue: false })
