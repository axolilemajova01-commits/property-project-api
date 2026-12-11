import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { badRequest, currentUser, fromOurSite } from '../auth/routes'
import { underLimit } from '../auth/sessions'
import { actOnRequest, BookingError, submitRequest, type Actor } from './service'
import { actionBody, checkDetails, submitBody } from './validate'
import { listRequests, viewRequest, viewRole, type View } from './views'

const viewQuery = z.object({ view: z.enum(['guest', 'property', 'admin']) })

/** The view each role answers action responses in. */
const roleView = { guest: 'guest', provider: 'property', admin: 'admin' } as const

async function signedIn(request: FastifyRequest, reply: FastifyReply): Promise<Actor | undefined> {
  const user = await currentUser(request)
  if (!user) {
    void reply.status(401).send({ error: 'Sign in to manage bookings.' })
    return undefined
  }
  return { userId: user.id, role: user.role }
}

/**
 * Booking routes. The actor always comes from the session cookie; the browser never says who the
 * guest is, what the shortlist or price is, or which property it owns.
 */
export async function bookingRoutes(app: FastifyInstance) {
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
  })
  app.addHook('preHandler', async (request, reply) => {
    if (request.method !== 'GET' && !fromOurSite(request))
      return reply.status(403).send({ error: 'Request blocked.' })
  })

  app.get('/', async (request, reply) => {
    const actor = await signedIn(request, reply)
    if (!actor) return reply
    const parsed = viewQuery.safeParse(request.query)
    if (!parsed.success) return reply.status(400).send({ error: 'Choose a view: guest, property or admin.' })
    const view: View = parsed.data.view
    if (viewRole[view] !== actor.role)
      return reply.status(403).send({ error: 'This view isn’t for your account.' })
    return { requests: await listRequests(actor, view) }
  })

  app.post('/', async (request, reply) => {
    const actor = await signedIn(request, reply)
    if (!actor) return reply
    if (actor.role !== 'guest') return reply.status(403).send({ error: 'Only guests can request a stay.' })
    const parsed = submitBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    const checked = checkDetails(parsed.data.details)
    if ('error' in checked) return reply.status(422).send({ error: checked.error })
    if (!(await underLimit('submit:' + actor.userId, 30, 60 * 60)))
      return reply.status(429).send({ error: 'Too many requests. Try again later.' })
    const { ref, created } = await submitRequest(actor.userId, parsed.data.key, checked.details)
    return reply.status(created ? 201 : 200).send({ request: await viewRequest(actor, 'guest', ref) })
  })

  app.post<{ Params: { ref: string } }>('/:ref/actions', async (request, reply) => {
    const actor = await signedIn(request, reply)
    if (!actor) return reply
    const parsed = actionBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    if (parsed.data.ref !== request.params.ref)
      return reply.status(400).send({ error: 'The reference in the address and the body don’t match.' })
    if (actor.role === 'admin')
      return reply.status(403).send({ error: 'Admins monitor requests but can’t act on them.' })
    await actOnRequest(actor, parsed.data)
    const view = roleView[actor.role]
    const updated = await viewRequest(actor, view, parsed.data.ref)
    if (!updated) return reply.status(404).send({ error: 'Stay request not found.' })
    return { request: updated }
  })

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof BookingError) return reply.status(error.status).send({ error: error.message })
    throw error
  })
}
