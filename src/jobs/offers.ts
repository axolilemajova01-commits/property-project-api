import { Queue, Worker } from 'bullmq'
import { createRedis } from '../redis'

/** A delayed job per offer. When it fires, the offer has passed its response deadline. */
export type OfferExpiryJob = { ref: string; propertyId: string }

const queueName = 'offer-expiry'
const queueConnection = createRedis('queue')
export const offerQueue = new Queue<OfferExpiryJob>(queueName, { connection: queueConnection })

/** Schedules expiry. The job id makes this idempotent: re-sending the same offer won't double-schedule. */
export function scheduleOfferExpiry(job: OfferExpiryJob, deadline: Date) {
  return offerQueue.add('expire', job, {
    jobId: `${job.ref}:${job.propertyId}`,
    delay: Math.max(0, deadline.getTime() - Date.now()),
    removeOnComplete: 1000,
    removeOnFail: 5000,
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
  })
}

/** Cancels the timer when a provider responds before the deadline. */
export async function cancelOfferExpiry(job: OfferExpiryJob) {
  await offerQueue.remove(`${job.ref}:${job.propertyId}`)
}

export function startOfferWorker(onExpire: (job: OfferExpiryJob) => Promise<void>) {
  const worker = new Worker<OfferExpiryJob>(queueName, job => onExpire(job.data), {
    connection: createRedis('worker'),
  })
  worker.on('failed', (job, error) => console.error(`[offer-expiry] ${job?.id} failed:`, error.message))
  return worker
}
