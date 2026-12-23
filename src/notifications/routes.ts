import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { badRequest, currentUser, fromOurSite } from '../auth/routes'
import { listNotifications, markRead } from './service'

const id = z.number().int().positive().max(2_147_483_647)
/** One notification, or every one up to the newest the person has seen. */
const readBody = z.union([z.strictObject({ id }), z.strictObject({ upTo: id })])

/** The signed-in person's own notifications. */
export async function notificationRoutes(app: FastifyInstance) {
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
  })

  app.get('/', async (request, reply) => {
    const user = await currentUser(request)
    if (!user) return reply.status(401).send({ error: 'Sign in to see your notifications.' })
    return listNotifications(user.id)
  })

  app.post('/read', async (request, reply) => {
    if (!fromOurSite(request)) return reply.status(403).send({ error: 'Request blocked.' })
    const user = await currentUser(request)
    if (!user) return reply.status(401).send({ error: 'Sign in to see your notifications.' })
    const parsed = readBody.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    await markRead(user.id, parsed.data)
    return listNotifications(user.id)
  })
}
