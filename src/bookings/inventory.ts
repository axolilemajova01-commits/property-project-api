import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm'
import { addDays, type RoomOption, type Stay } from '../shared'
import { db } from '../db/client'
import { calendarBlocks, properties, roomHolds, roomTypes } from '../db/schema'

/** The database, or an open transaction on it. */
export type Queryable = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]

/** A room type with its database id and exact price. */
export type ListingRoom = RoomOption & { id: string; name: string; rateCents: number }

/** A property as the booking flow sees it: its public Stay card plus what the server needs. */
export type Listing = {
  id: string
  verified: boolean
  rooms: ListingRoom[]
  /** Its rate is the cheapest room's. */
  stay: Stay
}

/**
 * Loads properties with a location and their rooms. With `ids`, loads exactly those
 * (verified or not); otherwise every verified property that has rooms.
 */
export async function loadListings(q: Queryable, ids?: string[]): Promise<Listing[]> {
  if (ids && !ids.length) return []
  const found = await q
    .select()
    .from(properties)
    .where(
      and(
        ids ? inArray(properties.id, ids) : eq(properties.status, 'verified'),
        isNotNull(properties.latitude),
        isNotNull(properties.longitude),
      ),
    )
  if (!found.length) return []
  const rooms = await q
    .select()
    .from(roomTypes)
    .where(
      inArray(
        roomTypes.propertyId,
        found.map(p => p.id),
      ),
    )
  const listings = found.map(property => {
    const own: ListingRoom[] = rooms
      .filter(room => room.propertyId === property.id)
      .map(room => ({
        id: room.id,
        name: room.name,
        category: room.category,
        capacity: room.capacity,
        count: room.count,
        rate: room.baseRateCents / 100,
        rateCents: room.baseRateCents,
      }))
    return {
      id: property.id,
      verified: property.status === 'verified',
      rooms: own,
      stay: {
        name: property.name,
        city: property.city,
        image: property.image ?? '',
        type: property.type,
        rate: own.length ? Math.min(...own.map(room => room.rate)) : 0,
        score: property.score ?? '',
        text: property.description,
        features: property.features,
        capacity: Math.max(0, ...own.map(room => room.capacity)),
        rooms: own.reduce((sum, room) => sum + room.count, 0),
        categories: [...new Set(own.map(room => room.category))],
        roomTypes: own.map(({ category, capacity, count, rate }) => ({ category, capacity, count, rate })),
        latitude: property.latitude!,
        longitude: property.longitude!,
      },
    }
  })
  return ids ? listings : listings.filter(listing => listing.rooms.length)
}

/** Each night of a stay: from check-in up to, but not including, check-out. */
export function nightsOf(start: string, end: string) {
  const nights: string[] = []
  for (let night = start; night < end; night = addDays(night, 1)) nights.push(night)
  return nights
}

/**
 * Whether `rooms` of a room type are free on every night. Counts rooms held or booked by other
 * requests; a night the provider has blocked closes the room type completely. Call inside the
 * transaction that will take the hold, after locking the property row, so two requests can't both
 * take the last room.
 */
export async function hasSpace(
  q: Queryable,
  room: { id: string; count: number },
  nights: string[],
  rooms: number,
  exceptRef: string,
) {
  if (!nights.length || rooms > room.count) return false
  const [blocked] = await q
    .select({ date: calendarBlocks.date })
    .from(calendarBlocks)
    .where(and(eq(calendarBlocks.roomTypeId, room.id), inArray(calendarBlocks.date, nights)))
    .limit(1)
  if (blocked) return false
  const held = await q
    .select({ rooms: sql<number>`sum(${roomHolds.rooms})::int` })
    .from(roomHolds)
    .where(
      and(
        eq(roomHolds.roomTypeId, room.id),
        inArray(roomHolds.night, nights),
        ne(roomHolds.requestRef, exceptRef),
      ),
    )
    .groupBy(roomHolds.night)
  return held.every(night => night.rooms + rooms <= room.count)
}

/** Takes the rooms for every night. The primary key makes a repeat a no-op, never a second hold. */
export async function holdRooms(
  q: Queryable,
  hold: { ref: string; propertyId: string; roomTypeId: string; nights: string[]; rooms: number },
) {
  await q
    .insert(roomHolds)
    .values(
      hold.nights.map(night => ({
        requestRef: hold.ref,
        propertyId: hold.propertyId,
        roomTypeId: hold.roomTypeId,
        night,
        rooms: hold.rooms,
      })),
    )
    .onConflictDoNothing()
}

/** Gives back a request's rooms, at one property or everywhere. */
export async function releaseHolds(q: Queryable, ref: string, propertyId?: string) {
  await q
    .delete(roomHolds)
    .where(
      propertyId
        ? and(eq(roomHolds.requestRef, ref), eq(roomHolds.propertyId, propertyId))
        : eq(roomHolds.requestRef, ref),
    )
}
