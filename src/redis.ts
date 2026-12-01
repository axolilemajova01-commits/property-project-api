import { Redis } from 'ioredis'
import { env } from './env'

/**
 * Creates a Redis connection. BullMQ workers and Socket.IO's pub/sub need their own
 * connections, so callers create one per purpose instead of sharing a single client.
 * maxRetriesPerRequest must be null for BullMQ's blocking commands.
 */
export function createRedis(name: string) {
  const client = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, connectionName: 'ntlo-' + name })
  client.on('error', error => console.error(`[redis:${name}]`, error.message))
  return client
}

/** General-purpose client for caching, rate limits and sessions. */
export const redis = createRedis('main')
