// Loads the prototype's fictional sample data. Safe to run more than once.
import { and, eq, isNull } from 'drizzle-orm'
import { hashPassword } from '../auth/password'
import { db, pool } from './client'
import { properties, roomTypes, users } from './schema'

const sampleUsers = [
  { name: 'Ntlo Administrator', email: 'admin@example.test', role: 'admin' as const },
  { name: 'Olive Hospitality', email: 'olive@example.test', role: 'provider' as const },
  { name: 'Lerato Mokoena', email: 'lerato@example.test', role: 'guest' as const },
]

type SampleRoom = {
  name: string
  category: string
  capacity: number
  count: number
  rate: number
  min: number
  max: number
}
const sampleProperties: {
  name: string
  city: string
  type: string
  image: string
  score: string
  description: string
  features: string[]
  categories: string[]
  latitude: number
  longitude: number
  status: 'verified' | 'pending'
  rooms: SampleRoom[]
}[] = [
  {
    name: 'The Olive Guesthouse',
    city: 'Pretoria',
    type: 'Guesthouse',
    image: '/photos/olive.jpg',
    score: '4.9',
    description: 'A quiet guesthouse with generous rooms and a leafy courtyard.',
    features: ['Parking', 'Kitchen', 'Backup power'],
    categories: ['Basic', 'Comfort', 'Premium'],
    latitude: -25.7487,
    longitude: 28.238,
    status: 'verified',
    rooms: [
      { name: 'Garden Suite', category: 'Comfort', capacity: 2, count: 2, rate: 950, min: 950, max: 1300 },
      { name: 'Olive Studio', category: 'Basic', capacity: 2, count: 2, rate: 750, min: 750, max: 1000 },
    ],
  },
]

// Every sample account signs in with this password. Development only.
const demoPassword = 'ntlo-demo-2026'
await db.insert(users).values(sampleUsers).onConflictDoNothing({ target: users.email })
await db
  .update(users)
  .set({ passwordHash: await hashPassword(demoPassword) })
  .where(isNull(users.passwordHash))
const owner = await db.query.users.findFirst({ where: (u, { eq }) => eq(u.email, 'olive@example.test') })

for (const { rooms, ...property } of sampleProperties) {
  const [inserted] = await db
    .insert(properties)
    .values({ ...property, ownerId: owner?.id })
    .onConflictDoNothing({ target: properties.name })
    .returning({ id: properties.id })
  if (!inserted) {
    // Databases seeded before properties had coordinates get them now.
    await db
      .update(properties)
      .set({ latitude: property.latitude, longitude: property.longitude })
      .where(and(eq(properties.name, property.name), isNull(properties.latitude)))
    continue
  }
  await db.insert(roomTypes).values(
    rooms.map(room => ({
      propertyId: inserted.id,
      name: room.name,
      category: room.category,
      capacity: room.capacity,
      count: room.count,
      baseRateCents: room.rate * 100,
      minRateCents: room.min * 100,
      maxRateCents: room.max * 100,
    })),
  )
}

console.log('Seed data loaded.')
await pool.end()
