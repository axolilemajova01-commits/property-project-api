import { createSchema } from 'graphql-yoga'
import { and, eq, ilike, inArray } from 'drizzle-orm'
import type { Stay } from '@ntlo/shared'
import { db } from '../db/client'
import { properties, roomTypes } from '../db/schema'
import { redis } from '../redis'

const typeDefs = /* GraphQL */ `
  type Health {
    database: Boolean!
    redis: Boolean!
  }

  "A verified property summarised for guest search. Matches the web app's Stay type."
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
    distance: Float!
    categories: [String!]!
  }

  type Query {
    health: Health!
    stays(destination: String!): [Stay!]!
  }
`

export async function checkHealth() {
  const [database, cache] = await Promise.allSettled([db.execute('select 1'), redis.ping()])
  return { database: database.status === 'fulfilled', redis: cache.status === 'fulfilled' }
}

async function searchStays(destination: string): Promise<Stay[]> {
  const found = await db
    .select()
    .from(properties)
    .where(and(eq(properties.status, 'verified'), ilike(properties.city, destination.trim())))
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
  return found
    .map(property => {
      const own = rooms.filter(room => room.propertyId === property.id)
      return {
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
        distance: property.distanceKm,
        categories: property.categories,
      }
    })
    .sort((a, b) => a.distance - b.distance)
}

export const schema = createSchema({
  typeDefs,
  resolvers: {
    Query: {
      health: () => checkHealth(),
      stays: (_: unknown, args: { destination: string }) => searchStays(args.destination),
    },
  },
})
