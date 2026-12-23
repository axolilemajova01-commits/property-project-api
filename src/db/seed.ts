// Loads the prototype's fictional sample data. Safe to run more than once.
import { and, eq, isNull } from 'drizzle-orm'
import { hashPassword } from '../auth/password'
import { db, pool } from './client'
import { properties, propertyPhotos, roomTypes, roomUnits, users } from './schema'

const sampleUsers = [
  { name: 'Ntlo Administrator', email: 'admin@example.test', role: 'admin' as const },
  { name: 'Olive Hospitality', email: 'olive@example.test', role: 'provider' as const },
  { name: 'Lerato Mokoena', email: 'lerato@example.test', role: 'guest' as const },
]

type SampleRoom = {
  name: string
  category: string
  capacity: number
  numbers: string[]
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
    latitude: -25.7487,
    longitude: 28.238,
    status: 'verified',
    rooms: [
      {
        name: 'Garden Suite',
        category: 'Comfort',
        capacity: 2,
        numbers: ['101', '102'],
        rate: 950,
        min: 950,
        max: 1300,
      },
      {
        name: 'Olive Studio',
        category: 'Basic',
        capacity: 2,
        numbers: ['201', '202'],
        rate: 750,
        min: 750,
        max: 1000,
      },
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

for (const { rooms, image, ...property } of sampleProperties) {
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
  await db.insert(propertyPhotos).values({ propertyId: inserted.id, position: 0, sampleUrl: image })
  for (const room of rooms) {
    const [type] = await db
      .insert(roomTypes)
      .values({
        propertyId: inserted.id,
        name: room.name,
        category: room.category,
        capacity: room.capacity,
        baseRateCents: room.rate * 100,
        minRateCents: room.min * 100,
        maxRateCents: room.max * 100,
      })
      .returning({ id: roomTypes.id })
    await db
      .insert(roomUnits)
      .values(room.numbers.map(number => ({ propertyId: inserted.id, roomTypeId: type.id, number })))
  }
}

console.log('Seed data loaded.')
await pool.end()
