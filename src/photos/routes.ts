import type { FastifyInstance } from 'fastify'
import { readPhotoFile } from './storage'

/** Serves uploaded photos. A photo never changes once saved, so browsers can keep it. */
export async function mediaRoutes(app: FastifyInstance) {
  app.get<{ Params: { name: string } }>('/:name', async (request, reply) => {
    const { name } = request.params
    const known = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(-small)?\.webp$/.test(name)
    const file = known ? await readPhotoFile(name) : undefined
    if (!file) return reply.status(404).send({ error: 'Photo not found.' })
    return reply
      .header('Content-Type', 'image/webp')
      .header('Content-Length', file.size)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .send(file.stream)
  })
}
