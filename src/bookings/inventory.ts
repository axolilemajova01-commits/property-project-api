import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { addDays, type Stay } from '../shared'
import { db } from '../db/client'
import { calendarBlocks, properties, roomHolds, roomTypes } from '../db/schema'

/** The database, or an open transaction on it. */
export type Queryable = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]

/** A property as the booking flow sees it: its public Stay card plus what the server needs. */
export type Listing = {
  id: string
  ownerId: string | null
  verified: boolean
  /** Cheapest room rate per night, in cents. Stay.rate is the same in rand. */
  rateCents: number
  /** Rooms the property has in total. */
  roomCount: number
  stay: Stay
}

/**
 * Loads properties with a location and their rooms. With `ids`, loads exactly those
 * (verified or not); otherwise every verified property.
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
  return found.map(property => {
    const own = rooms.filter(room => room.propertyId === property.id)
    const rateCents = own.length ? Math.min(...own.map(room => room.baseRateCents)) : 0
    const roomCount = own.reduce((sum, room) => sum + room.count, 0)
    return {
      id: property.id,
      ownerId: property.ownerId,
      verified: property.status === 'verified',
      rateCents,
      roomCount,
      stay: {
        name: property.name,
        city: property.city,
        image: property.image ?? '',
        type: property.type,
        rate: rateCents / 100,
        score: property.score ?? '',
        text: property.description,
        features: property.features,
        capacity: Math.max(0, ...own.map(room => room.capacity)),
        rooms: roomCount,
        categories: property.categories,
        latitude: property.latitude!,
        longitude: property.longitude!,
      },
    }
  })
}

/** Each night of a stay: from check-in up to, but not including, check-out. */
export function nightsOf(start: string, end: string) {
  const nights: string[] = []
  for (let night = start; night < end; night = addDays(night, 1)) nights.push(night)
  return nights
}

/**
 * Whether a property has `rooms` free on every night. Counts rooms held or booked by other
 * requests and nights the provider has blocked (one room per blocked room type and night,
 * as the shared dispatch rules do). Call inside the transaction that will take the hold, after
 * locking the property row, so two requests can't both take the last room.
 */
export async function hasSpace(
  q: Queryable,
  property: { id: string; roomCount: number },
  nights: string[],
  rooms: number,
  exceptRef: string,
) {
  if (!nights.length || rooms > property.roomCount) return false
  const held = await q
    .select({ night: roomHolds.night, rooms: sql<number>`sum(${roomHolds.rooms})::int` })
    .from(roomHolds)
    .where(
      and(
        eq(roomHolds.propertyId, property.id),
        inArray(roomHolds.night, nights),
        sql`${roomHolds.requestRef} <> ${exceptRef}`,
      ),
    )
    .groupBy(roomHolds.night)
  const blocked = await q
    .select({ night: calendarBlocks.date, rooms: sql<number>`count(*)::int` })
    .from(calendarBlocks)
    .innerJoin(roomTypes, eq(roomTypes.id, calendarBlocks.roomTypeId))
    .where(and(eq(roomTypes.propertyId, property.id), inArray(calendarBlocks.date, nights)))
    .groupBy(calendarBlocks.date)
  const used = new Map<string, number>()
  for (const row of [...held, ...blocked]) used.set(row.night, (used.get(row.night) ?? 0) + Number(row.rooms))
  return nights.every(night => (used.get(night) ?? 0) + rooms <= property.roomCount)
}

/** Takes the rooms for every night. The primary key makes a repeat a no-op, never a second hold. */
export async function holdRooms(
  q: Queryable,
  ref: string,
  propertyId: string,
  nights: string[],
  rooms: number,
) {
  await q
    .insert(roomHolds)
    .values(nights.map(night => ({ requestRef: ref, propertyId, night, rooms })))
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
