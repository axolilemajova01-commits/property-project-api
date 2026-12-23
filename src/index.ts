import { env } from './env'
import { expireOffer, sweepExpiredOffers, useTimers } from './bookings/service'
import { pool } from './db/client'
import { cancelOfferExpiry, createOfferQueue, scheduleOfferExpiry, startOfferWorker } from './jobs/offers'
import { createRealtime } from './realtime'
import { redis } from './redis'
import { buildServer } from './server'

const app = buildServer()
const realtime = createRealtime(app.server)

const offerQueue = createOfferQueue()
useTimers({
  schedule: (offerId, deadline) => scheduleOfferExpiry(offerQueue, offerId, deadline),
  cancel: offerId => cancelOfferExpiry(offerQueue, offerId),
})
const worker = startOfferWorker(async ({ offerId }) => {
  const result = await expireOffer(offerId)
  // Fired a moment early (clock skew): try again shortly; the database decides.
  if (result === 'early') throw new Error('Offer not due yet')
  if (result === 'expired') app.log.info({ offerId }, 'Offer expired')
})

// Every 30 seconds: release accepted rooms nobody confirmed, and expire offers whose timer was lost.
const sweep = async () => {
  try {
    const count = await sweepExpiredOffers()
    if (count) app.log.info({ count }, 'Moved on overdue requests')
  } catch (error) {
    app.log.error(error, 'Offer sweep failed')
  }
}
void sweep()
const sweeper = setInterval(sweep, 30_000)

await app.listen({ port: env.PORT, host: '0.0.0.0' })
app.log.info(`API ready at http://localhost:${env.PORT}`)

let closing = false
async function shutdown(signal: string) {
  if (closing) return
  closing = true
  app.log.info(`${signal} received, shutting down`)
  clearInterval(sweeper)
  await worker.shutdown()
  await offerQueue.shutdown()
  await realtime.close()
  await app.close()
  await Promise.allSettled([pool.end(), redis.quit()])
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
