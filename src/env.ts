import { z } from 'zod'

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  WEB_ORIGIN: z.string().url().default('http://localhost:5173'),
  /** How many proxies sit in front of the API. Sign-in limits need it to see each visitor's own address. */
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  /** The folder that uploaded photos are saved in. */
  PHOTO_DIR: z.string().min(1).default('./uploads'),
  /** How long a provider has to respond to an offer. */
  OFFER_RESPONSE_SECONDS: z.coerce.number().int().min(5).max(86400).default(300),
  /** How long a guest has to confirm after a property accepts, or until the check-in day ends if sooner. */
  CONFIRM_WINDOW_SECONDS: z.coerce.number().int().min(60).max(604800).default(86400),
})

const parsed = schema.safeParse(process.env)
if (!parsed.success) {
  console.error('Invalid environment configuration. Copy .env.example to .env.')
  console.error(z.prettifyError(parsed.error))
  process.exit(1)
}

export const env = parsed.data
