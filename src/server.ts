import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import { createYoga } from 'graphql-yoga'
import { authRoutes } from './auth/routes'
import { bookingRoutes } from './bookings/routes'
import { env } from './env'
import { notificationRoutes } from './notifications/routes'
import { mediaRoutes } from './photos/routes'
import { propertyRoutes } from './properties/routes'
import { checkHealth, schema } from './graphql/schema'
import { loadPlaces } from './shared'

// Requests and properties are checked against the full list of places.
await loadPlaces()

export function buildServer({ proxies = env.TRUST_PROXY } = {}) {
  const app = Fastify({
    // Only believe X-Forwarded-For as far as our own proxies wrote it; a visitor can fake the rest.
    trustProxy: (_address, hop) => hop < proxies,
    logger: {
      level: { production: 'info', test: 'warn', development: 'debug' }[env.NODE_ENV],
      // Log the process id but not the machine's name.
      base: { pid: process.pid },
    },
  })

  const yoga = createYoga({
    schema,
    cors: { origin: env.WEB_ORIGIN, credentials: true },
    graphiql: env.NODE_ENV !== 'production',
  })

  // Keep internal details (database, Redis) out of responses; they go to the log instead.
  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 500
    if (status >= 500) request.log.error(error)
    return reply.status(status).send({
      error: status >= 500 ? 'Something went wrong on our side. Try again in a moment.' : error.message,
    })
  })

  app.register(cookie)
  app.register(authRoutes, { prefix: '/auth' })
  app.register(bookingRoutes, { prefix: '/bookings' })
  app.register(propertyRoutes, { prefix: '/properties' })
  app.register(notificationRoutes, { prefix: '/notifications' })
  app.register(mediaRoutes, { prefix: '/media' })

  // Yoga reads multipart bodies itself.
  app.addContentTypeParser('multipart/form-data', {}, (_req, _payload, done) => done(null))

  app.route({
    url: yoga.graphqlEndpoint,
    method: ['GET', 'POST', 'OPTIONS'],
    handler: async (req, reply) => {
      const response = await yoga.handleNodeRequestAndResponse(req, reply)
      response.headers.forEach((value, key) => {
        reply.header(key, value)
      })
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
