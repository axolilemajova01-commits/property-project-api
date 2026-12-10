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
  {
    name: 'Thaba View Lodge',
    city: 'Polokwane',
    type: 'Lodge',
    image: '/photos/thaba.jpg',
    score: '4.8',
    description: 'A relaxed lodge with spacious rooms and an outdoor pool.',
    features: ['Parking', 'Pets', 'Backup power'],
    categories: ['Comfort', 'Premium', 'Group'],
    latitude: -23.8885,
    longitude: 29.4862,
    status: 'verified',
    rooms: [
      { name: 'Family Room', category: 'Comfort', capacity: 6, count: 6, rate: 1250, min: 1100, max: 1600 },
    ],
  },
  {
    name: 'Morningside Suites',
    city: 'Johannesburg',
    type: 'Apartment',
    image: '/photos/morningside.jpg',
    score: '4.9',
    description: 'An easy city stay with a living area and a fully equipped kitchen.',
    features: ['Parking', 'Kitchen', 'Wheelchair accessibility'],
    categories: ['Comfort', 'Premium', 'Group'],
    latitude: -26.079,
    longitude: 28.058,
    status: 'verified',
    rooms: [
      {
        name: 'One-bedroom Suite',
        category: 'Comfort',
        capacity: 4,
        count: 5,
        rate: 1100,
        min: 1000,
        max: 1500,
      },
    ],
  },
  {
    name: 'Jacaranda House',
    city: 'Pretoria',
    type: 'Guesthouse',
    image: '/photos/morningside.jpg',
    score: '4.8',
    description: 'A peaceful city retreat with a private kitchen and room to unwind.',
    features: ['Parking', 'Kitchen', 'Backup power'],
    categories: ['Basic', 'Comfort', 'Premium'],
    latitude: -25.77,
    longitude: 28.237,
    status: 'verified',
    rooms: [
      { name: 'Courtyard Room', category: 'Comfort', capacity: 2, count: 4, rate: 950, min: 900, max: 1250 },
    ],
  },
  {
    name: 'Riverside BNB',
    city: 'Midrand',
    type: 'Guesthouse',
    image: '/photos/hero.jpg',
    score: '',
    description: 'A riverside bed and breakfast awaiting verification.',
    features: ['Parking'],
    categories: ['Basic', 'Comfort'],
    latitude: -25.9969,
    longitude: 28.1361,
    status: 'pending',
    rooms: [
      { name: 'River Room', category: 'Comfort', capacity: 2, count: 4, rate: 850, min: 800, max: 1100 },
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
    .values({ ...property, ownerId: property.name === 'The Olive Guesthouse' ? owner?.id : undefined })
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
