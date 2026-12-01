import Fastify from 'fastify'
import { createYoga } from 'graphql-yoga'
import { env } from './env'
import { checkHealth, schema } from './graphql/schema'

export function buildServer() {
  const app = Fastify({ logger: { level: env.NODE_ENV === 'production' ? 'info' : 'debug' } })

  const yoga = createYoga({
    schema,
    cors: { origin: env.WEB_ORIGIN, credentials: true },
    graphiql: env.NODE_ENV !== 'production',
  })

  // Yoga reads multipart bodies itself.
  app.addContentTypeParser('multipart/form-data', {}, (_req, _payload, done) => done(null))

  app.route({
    url: yoga.graphqlEndpoint,
    method: ['GET', 'POST', 'OPTIONS'],
    handler: async (req, reply) => {
      const response = await yoga.handleNodeRequestAndResponse(req, reply)
      response.headers.forEach((value, key) => { reply.header(key, value) })
      reply.status(response.status)
      reply.send(response.body)
      return reply
    },
  })

  app.get('/health', async (_req, reply) => {
    const health = await checkHealth()
    return reply.status(health.database && health.redis ? 200 : 503).send(health)
  })

  return app
}
