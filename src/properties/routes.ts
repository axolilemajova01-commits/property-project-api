import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { badRequest, currentUser, fromOurSite } from '../auth/routes'
import { underLimit } from '../auth/sessions'
import { BookingError, type Actor } from '../bookings/service'
import { stayRef } from '../bookings/validate'
import {
  blockBody,
  decide,
  decisionBody,
  editProperty,
  listAudit,
  listProperties,
  moveBody,
  moveStay,
  propertyBody,
  registerProperty,
  roomBody,
  saveRoom,
  setBlock,
} from './service'

type Ids = { Params: { id: string; roomId: string } }
type StayIds = { Params: { id: string; ref: string } }

/** Checks the session's role and that any ids in the address are real ids. Answers the request if not. */
async function allow(request: FastifyRequest, reply: FastifyReply, roles: Actor['role'][]) {
  const user = await currentUser(request)
  if (!user) {
    void reply.status(401).send({ error: 'Sign in to manage properties.' })
    return undefined
  }
  if (!roles.includes(user.role)) {
    void reply.status(403).send({ error: 'This isn’t available for your account.' })
    return undefined
  }
  const ids = Object.entries((request.params ?? {}) as Record<string, string>)
  if (ids.some(([name, id]) => !(name === 'ref' ? stayRef : z.uuid()).safeParse(id).success)) {
    void reply.status(404).send({ error: 'Property not found.' })
    return undefined
  }
  return { userId: user.id, role: user.role }
}

/** Property management: providers run their own properties, admins review them. */
export async function propertyRoutes(app: FastifyInstance) {
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
  })
  app.addHook('preHandler', async (request, reply) => {
    if (request.method !== 'GET' && !fromOurSite(request))
      return reply.status(403).send({ error: 'Request blocked.' })
  })
  const one = async (actor: Actor, id: string) => ({ property: (await listProperties(actor, id))[0] })

  app.get('/', async (request, reply) => {
    const actor = await allow(request, reply, ['provider', 'admin'])
    if (!actor) return reply
    return { properties: await listProperties(actor) }
  })

  app.get('/audit', async (request, reply) => {
    if (!(await allow(request, reply, ['admin']))) return reply
    return { entries: await listAudit() }
  })

  app.post('/', async (request, reply) => {
    const actor = await allow(request, reply, ['provider'])
    if (!actor) return reply
    const parsed = propertyBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    if (!(await underLimit('register:' + actor.userId, 20, 60 * 60)))
      return reply.status(429).send({ error: 'Too many registrations. Try again later.' })
    return reply.status(201).send(await one(actor, await registerProperty(actor, parsed.data)))
  })

  app.put<Ids>('/:id', async (request, reply) => {
    const actor = await allow(request, reply, ['provider'])
    if (!actor) return reply
    const parsed = propertyBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    await editProperty(actor, request.params.id, parsed.data)
    return one(actor, request.params.id)
  })

  app.post<Ids>('/:id/rooms', async (request, reply) => {
    const actor = await allow(request, reply, ['provider'])
    if (!actor) return reply
    const parsed = roomBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    await saveRoom(actor, request.params.id, undefined, parsed.data)
    return reply.status(201).send(await one(actor, request.params.id))
  })

  app.put<Ids>('/:id/rooms/:roomId', async (request, reply) => {
    const actor = await allow(request, reply, ['provider'])
    if (!actor) return reply
    const parsed = roomBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    await saveRoom(actor, request.params.id, request.params.roomId, parsed.data)
    return one(actor, request.params.id)
  })

  app.put<Ids>('/:id/rooms/:roomId/blocks', async (request, reply) => {
    const actor = await allow(request, reply, ['provider'])
    if (!actor) return reply
    const parsed = blockBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    await setBlock(actor, request.params.id, request.params.roomId, parsed.data)
    return one(actor, request.params.id)
  })

  app.put<StayIds>('/:id/stays/:ref/room', async (request, reply) => {
    const actor = await allow(request, reply, ['provider'])
    if (!actor) return reply
    const parsed = moveBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    await moveStay(actor, request.params.id, request.params.ref, parsed.data)
    return one(actor, request.params.id)
  })

  app.post<Ids>('/:id/decision', async (request, reply) => {
    const actor = await allow(request, reply, ['admin'])
    if (!actor) return reply
    const parsed = decisionBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    await decide(actor, request.params.id, parsed.data)
    return one(actor, request.params.id)
  })

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof BookingError) return reply.status(error.status).send({ error: error.message })
    throw error
  })
}
