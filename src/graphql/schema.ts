import { createSchema } from 'graphql-yoga'
import { GraphQLError } from 'graphql'
import { distanceKm, type Stay } from '../shared'
import { loadListings } from '../bookings/inventory'
import { db } from '../db/client'
import { redis } from '../redis'

const typeDefs = /* GraphQL */ `
  type Health {
    database: Boolean!
    redis: Boolean!
  }

  "One kind of room at a property."
  type RoomOption {
    name: String!
    category: String!
    capacity: Int!
    count: Int!
    "Per room per night, in rand."
    rate: Float!
    photos: [String!]!
  }

  "A verified property summarised for guest search. Matches the shared Stay type."
  type Stay {
    id: ID!
    name: String!
    city: String!
    "The main photo. Empty when the property has none."
    image: String
    photos: [String!]!
    type: String!
    "The cheapest room's nightly rate."
    rate: Float!
    score: String
    text: String!
    features: [String!]!
    capacity: Int!
    rooms: Int!
    categories: [String!]!
    roomTypes: [RoomOption!]!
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

  const stays = (await loadListings(db)).map(({ stay }): Stay =>
    hasPoint ? { ...stay, distance: Math.round(distanceKm({ latitude, longitude }, stay) * 10) / 10 } : stay,
  )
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
