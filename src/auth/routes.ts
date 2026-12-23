import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { eq } from 'drizzle-orm'
import { checkPassword, parsePhone } from '../shared'
import { z } from 'zod'
import { db } from '../db/client'
import { users } from '../db/schema'
import { env } from '../env'
import { burnPasswordCheck, hashPassword, verifyPassword } from './password'
import {
  createSession,
  destroySession,
  readSession,
  sessionCookie,
  sessionTtlSeconds,
  underLimit,
} from './sessions'

const email = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email({ error: 'Enter a valid email address.' }))
const signUpBody = z
  .object({
    name: z.string().trim().min(2, { error: 'Enter your full name.' }).max(100),
    email,
    password: z.string(),
    // Admin accounts are never self-service.
    role: z.enum(['guest', 'provider']),
  })
  .superRefine((body, context) => {
    // Same rules the sign-up form shows, so a request that skips the form gets the same answer.
    const failed = checkPassword(body.password, body).rules.find(rule => !rule.met)
    if (failed) context.addIssue({ code: 'custom', path: ['password'], message: failed.error })
  })

const logInBody = z.object({ email, password: z.string().min(1, { error: 'Enter your password.' }).max(128) })

/** An empty phone number removes it. */
const profileBody = z.object({
  phone: z
    .string()
    .trim()
    .max(40)
    .transform((typed, context) => {
      if (!typed) return null
      const phone = parsePhone(typed)
      if (phone) return phone
      context.addIssue({
        code: 'custom',
        message: 'Enter a phone number like 082 123 4567 or +44 20 7946 0000.',
      })
      return z.NEVER
    }),
})

type PublicUser = {
  id: string
  name: string
  email: string
  phone: string | null
  role: 'guest' | 'provider' | 'admin'
  /** Names of the properties a provider owns, so the workspace shows only their own requests. */
  properties: string[]
}
async function toPublic(user: typeof users.$inferSelect): Promise<PublicUser> {
  const owned =
    user.role === 'provider'
      ? await db.query.properties.findMany({
          columns: { name: true },
          where: (p, { eq }) => eq(p.ownerId, user.id),
        })
      : []
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    properties: owned.map(item => item.name),
  }
}

function setSessionCookie(reply: FastifyReply, token: string) {
  reply.setCookie(sessionCookie, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.NODE_ENV === 'production',
    path: '/',
    maxAge: sessionTtlSeconds,
  })
}

/** Rejects state-changing requests from other sites. SameSite=Lax already blocks most of these. */
export function fromOurSite(request: FastifyRequest) {
  const origin = request.headers.origin
  return !origin || origin === env.WEB_ORIGIN
}

export function badRequest(reply: FastifyReply, error: z.ZodError) {
  const fields: Record<string, string> = {}
  for (const issue of error.issues) fields[String(issue.path[0] ?? 'form')] ??= issue.message
  return reply.status(400).send({ error: Object.values(fields)[0], fields })
}

/** Resolves the signed-in user from the session cookie, or null. */
export async function currentUser(request: FastifyRequest) {
  const session = await readSession(request.cookies[sessionCookie])
  if (!session) return null
  const user = await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, session.userId) })
  return user ? await toPublic(user) : null
}

export async function authRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (request, reply) => {
    if (request.method !== 'GET' && !fromOurSite(request))
      return reply.status(403).send({ error: 'Request blocked.' })
  })

  app.post('/signup', async (request, reply) => {
    const parsed = signUpBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    if (!(await underLimit('signup:' + request.ip, 10, 60 * 60))) {
      return reply.status(429).send({ error: 'Too many sign-up attempts. Try again later.' })
    }
    const { password, ...details } = parsed.data

    const [created] = await db
      .insert(users)
      .values({ ...details, passwordHash: await hashPassword(password) })
      .onConflictDoNothing({ target: users.email })
      .returning()
    if (!created) {
      return reply.status(409).send({
        error: 'An account with this email already exists. Log in instead.',
        fields: { email: 'This email is already registered.' },
      })
    }

    setSessionCookie(reply, await createSession({ userId: created.id, role: created.role }))
    return reply.status(201).send({ user: await toPublic(created) })
  })

  app.post('/login', async (request, reply) => {
    const parsed = logInBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    const { email, password } = parsed.data

    const allowed =
      (await underLimit('login-ip:' + request.ip, 30, 15 * 60)) &&
      (await underLimit('login-email:' + email, 10, 15 * 60))
    if (!allowed)
      return reply.status(429).send({ error: 'Too many attempts. Wait 15 minutes and try again.' })

    const user = await db.query.users.findFirst({ where: (u, { eq }) => eq(u.email, email) })
    const valid = user?.passwordHash
      ? await verifyPassword(password, user.passwordHash)
      : (await burnPasswordCheck(password), false)
    if (!user || !valid) return reply.status(401).send({ error: 'Email or password is incorrect.' })

    setSessionCookie(reply, await createSession({ userId: user.id, role: user.role }))
    return { user: await toPublic(user) }
  })

  app.post('/logout', async (request, reply) => {
    await destroySession(request.cookies[sessionCookie])
    reply.clearCookie(sessionCookie, { path: '/' })
    return { ok: true }
  })

  app.get('/me', async (request, reply) => {
    const user = await currentUser(request)
    if (!user) return reply.status(401).send({ error: 'Not signed in.' })
    return { user }
  })

  app.put('/me', async (request, reply) => {
    const user = await currentUser(request)
    if (!user) return reply.status(401).send({ error: 'Not signed in.' })
    const parsed = profileBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    const [saved] = await db.update(users).set(parsed.data).where(eq(users.id, user.id)).returning()
    return { user: await toPublic(saved) }
  })
}
