import { Queue, Worker } from 'bullmq'
import { createRedis } from '../redis'

/** A delayed job per offer. When it fires, the offer may have passed its response deadline. */
export type OfferExpiryJob = { offerId: string }

/** Tests pass their own name so a running dev server's worker doesn't take their jobs. */
const defaultQueue = 'offer-expiry'
const jobId = (offerId: string) => 'offer-' + offerId

/** BullMQ doesn't close a connection it was given, so closing here closes both. */
export function createOfferQueue(queueName = defaultQueue) {
  const connection = createRedis('queue')
  const queue = new Queue<OfferExpiryJob>(queueName, { connection })
  return Object.assign(queue, {
    async shutdown() {
      await queue.close()
      await connection.quit()
    },
  })
}
export type OfferQueue = ReturnType<typeof createOfferQueue>

/**
 * Schedules expiry. The job id is the offer's own id, so scheduling the same offer twice adds one
 * job. The handler checks the offer in the database, so an early, late or repeated job is harmless.
 */
export function scheduleOfferExpiry(queue: OfferQueue, offerId: string, deadline: Date) {
  return queue.add(
    'expire',
    { offerId },
    {
      jobId: jobId(offerId),
      delay: Math.max(0, deadline.getTime() - Date.now()),
      removeOnComplete: 1000,
      removeOnFail: 5000,
      attempts: 5,
      backoff: { type: 'exponential', delay: 1000 },
    },
  )
}

/** Drops the timer once the provider has responded. A job that already started just finds nothing to do. */
export async function cancelOfferExpiry(queue: OfferQueue, offerId: string) {
  await queue.remove(jobId(offerId))
}

export function startOfferWorker(
  onExpire: (job: OfferExpiryJob) => Promise<unknown>,
  queueName = defaultQueue,
) {
  const connection = createRedis('worker')
  const worker = new Worker<OfferExpiryJob>(queueName, job => onExpire(job.data), { connection })
  worker.on('failed', (job, error) => console.error(`[offer-expiry] ${job?.id} failed:`, error.message))
  return Object.assign(worker, {
    async shutdown() {
      await worker.close()
      await connection.quit()
    },
  })
}
