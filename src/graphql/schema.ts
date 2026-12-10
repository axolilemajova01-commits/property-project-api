import { createSchema } from 'graphql-yoga'
import { GraphQLError } from 'graphql'
import { and, eq, inArray, isNotNull } from 'drizzle-orm'
import { distanceKm, type Stay } from '@ntlo/shared'
import { db } from '../db/client'
import { properties, roomTypes } from '../db/schema'
import { redis } from '../redis'

const typeDefs = /* GraphQL */ `
  type Health {
    database: Boolean!
    redis: Boolean!
  }

  "A verified property summarised for guest search. Matches the shared Stay type."
  type Stay {
    name: String!
    city: String!
    image: String
    type: String!
    rate: Int!
    score: String
    text: String!
    features: [String!]!
    capacity: Int!
    rooms: Int!
    categories: [String!]!
    latitude: Float!
    longitude: Float!
    "Kilometres from the searched point, when one was given."
    distance: Float
  }

  type Query {
    health: Health!
    "Verified properties, nearest first. Give a point and radius to search around it."
    stays(latitude: Float, longitude: Float, radiusKm: Float): [Stay!]!
  }
`

export async function checkHealth() {
  const [database, cache] = await Promise.allSettled([db.execute('select 1'), redis.ping()])
  return { database: database.status === 'fulfilled', redis: cache.status === 'fulfilled' }
}

type Near = { latitude?: number | null; longitude?: number | null; radiusKm?: number | null }

async function searchStays({ latitude, longitude, radiusKm }: Near): Promise<Stay[]> {
  const hasPoint = latitude != null && longitude != null
  if (hasPoint !== (latitude != null || longitude != null))
    throw new GraphQLError('Give both latitude and longitude.')
  if (hasPoint && (Math.abs(latitude) > 90 || Math.abs(longitude) > 180))
    throw new GraphQLError('That location is out of range.')
  if (radiusKm != null && !(radiusKm > 0 && radiusKm <= 500))
    throw new GraphQLError('Radius must be between 0 and 500 km.')

  // Only verified properties with a known location can be matched.
  const found = await db
    .select()
    .from(properties)
    .where(
      and(eq(properties.status, 'verified'), isNotNull(properties.latitude), isNotNull(properties.longitude)),
    )
  if (!found.length) return []
  const rooms = await db
    .select()
    .from(roomTypes)
    .where(
      inArray(
        roomTypes.propertyId,
        found.map(p => p.id),
      ),
    )
  const stays: Stay[] = found.map(property => {
    const own = rooms.filter(room => room.propertyId === property.id)
    const stay: Stay = {
      name: property.name,
      city: property.city,
      image: property.image ?? '',
      type: property.type,
      rate: own.length ? Math.min(...own.map(room => room.baseRateCents)) / 100 : 0,
      score: property.score ?? '',
      text: property.description,
      features: property.features,
      capacity: Math.max(0, ...own.map(room => room.capacity)),
      rooms: own.reduce((sum, room) => sum + room.count, 0),
      categories: property.categories,
      latitude: property.latitude!,
      longitude: property.longitude!,
    }
    if (hasPoint) stay.distance = Math.round(distanceKm({ latitude, longitude }, stay) * 10) / 10
    return stay
  })
  if (!hasPoint) return stays.sort((a, b) => a.name.localeCompare(b.name))
  return stays
    .filter(stay => radiusKm == null || stay.distance! <= radiusKm)
    .sort((a, b) => a.distance! - b.distance!)
}

export const schema = createSchema({
  typeDefs,
  resolvers: {
    Query: {
      health: () => checkHealth(),
      stays: (_: unknown, args: Near) => searchStays(args),
    },
  },
})
