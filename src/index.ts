import { env } from './env'
import { pool } from './db/client'
import { offerQueue, startOfferWorker } from './jobs/offers'
import { createRealtime } from './realtime'
import { redis } from './redis'
import { buildServer } from './server'

const app = buildServer()
const realtime = createRealtime(app.server)

const worker = startOfferWorker(async job => {
  // Phase 2: load the request, mark the offer expired and send it to the next provider.
  app.log.info({ job }, 'Offer expired')
  realtime.notify('admin', `Offer for ${job.ref} expired.`)
})

await app.listen({ port: env.PORT, host: '0.0.0.0' })
app.log.info(`GraphQL ready at http://localhost:${env.PORT}/graphql`)

let closing = false
async function shutdown(signal: string) {
  if (closing) return
  closing = true
  app.log.info(`${signal} received, shutting down`)
  await worker.close()
  await offerQueue.close()
  await realtime.close()
  await app.close()
  await Promise.allSettled([pool.end(), redis.quit()])
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
