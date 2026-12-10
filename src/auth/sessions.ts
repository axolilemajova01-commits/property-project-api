import { createHash, randomBytes } from 'node:crypto'
import type { Role } from '@ntlo/shared'
import { redis } from '../redis'

/**
 * Sessions live in Redis. The browser holds a random token in an httpOnly cookie;
 * Redis stores only its SHA-256, so a Redis dump does not reveal usable tokens.
 */
export const sessionCookie = 'ntlo_session'
export const sessionTtlSeconds = 60 * 60 * 24 * 30

export type Session = { userId: string; role: Role }

const keyFor = (token: string) => 'session:' + createHash('sha256').update(token).digest('base64url')
const userSetFor = (userId: string) => 'user-sessions:' + userId

export async function createSession(session: Session) {
  const token = randomBytes(32).toString('base64url')
  const key = keyFor(token)
  await redis
    .multi()
    .set(key, JSON.stringify(session), 'EX', sessionTtlSeconds)
    .sadd(userSetFor(session.userId), key)
    .expire(userSetFor(session.userId), sessionTtlSeconds)
    .exec()
  return token
}

export async function readSession(token: string | undefined): Promise<Session | null> {
  if (!token) return null
  const raw = await redis.get(keyFor(token))
  if (!raw) return null
  try {
    return JSON.parse(raw) as Session
  } catch {
    return null
  }
}

export async function destroySession(token: string | undefined) {
  if (!token) return
  const key = keyFor(token)
  const raw = await redis.get(key)
  await redis.del(key)
  if (raw) {
    const { userId } = JSON.parse(raw) as Session
    await redis.srem(userSetFor(userId), key)
  }
}

/** Signs a user out everywhere, e.g. after a password change. */
export async function destroyAllSessions(userId: string) {
  const keys = await redis.smembers(userSetFor(userId))
  if (keys.length) await redis.del(...keys)
  await redis.del(userSetFor(userId))
}

/**
 * Counts attempts in a fixed window. Returns true while the caller is under the limit.
 */
export async function underLimit(key: string, limit: number, windowSeconds: number) {
  const [[, count]] = (await redis
    .multi()
    .incr('limit:' + key)
    .expire('limit:' + key, windowSeconds, 'NX')
    .exec()) as [[null, number], unknown]
  return count <= limit
}
