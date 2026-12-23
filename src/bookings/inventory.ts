import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import { addDays, byNumber, type RoomOption, type Stay } from '../shared'
import { db } from '../db/client'
import { loadPhotos, photoUrl } from '../photos/load'
import { calendarBlocks, properties, roomHolds, roomTypes, roomUnits } from '../db/schema'

/** The database, or an open transaction on it. */
export type Queryable = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]

/** A room type with its database id and exact price. */
export type ListingRoom = RoomOption & { id: string; rateCents: number }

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
  const units = await loadUnits(
    q,
    rooms.map(room => room.id),
  )
  const photos = await loadPhotos(
    q,
    found.map(p => p.id),
  )
  const photosOf = (propertyId: string, roomTypeId: string | null) =>
    photos.filter(p => p.propertyId === propertyId && p.roomTypeId === roomTypeId).map(photoUrl)
  const listings = found.map(property => {
    const pictures = photosOf(property.id, null)
    const own: ListingRoom[] = rooms
      .filter(room => room.propertyId === property.id)
      .map(room => ({
        id: room.id,
        name: room.name,
        category: room.category,
        capacity: room.capacity,
        count: units.filter(unit => unit.roomTypeId === room.id).length,
        rate: room.baseRateCents / 100,
        rateCents: room.baseRateCents,
        photos: photosOf(property.id, room.id),
      }))
    return {
      id: property.id,
      verified: property.status === 'verified',
      rooms: own,
      stay: {
        id: property.id,
        name: property.name,
        city: property.city,
        image: pictures[0] ?? '',
        photos: pictures,
        type: property.type,
        rate: own.length ? Math.min(...own.map(room => room.rate)) : 0,
        score: property.score ?? '',
        text: property.description,
        features: property.features,
        capacity: Math.max(0, ...own.map(room => room.capacity)),
        rooms: own.reduce((sum, room) => sum + room.count, 0),
        categories: [...new Set(own.map(room => room.category))],
        roomTypes: own.map(({ name, category, capacity, count, rate, photos }) => ({
          name,
          category,
          capacity,
          count,
          rate,
          photos,
        })),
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

/** Every room in use of the given room types, in number order. */
export async function loadUnits(q: Queryable, roomTypeIds: string[]) {
  if (!roomTypeIds.length) return []
  const units = await q
    .select()
    .from(roomUnits)
    .where(and(inArray(roomUnits.roomTypeId, roomTypeIds), isNull(roomUnits.removedAt)))
  return units.sort((a, b) => byNumber(a.number, b.number))
}

/**
 * The rooms of a type that are free on every one of the nights, in number order: not closed, and not
 * held or booked. A guest keeps one room for the whole stay, so a room free only some nights doesn't
 * count. Call inside the transaction that will take the hold, after locking the property row.
 */
export async function freeUnits(q: Queryable, roomTypeId: string, nights: string[]) {
  const units = await loadUnits(q, [roomTypeId])
  if (!units.length || !nights.length) return []
  const ids = units.map(unit => unit.id)
  const held = await q
    .select({ id: roomHolds.roomUnitId })
    .from(roomHolds)
    .where(and(inArray(roomHolds.roomUnitId, ids), inArray(roomHolds.night, nights)))
  const closed = await q
    .select({ id: calendarBlocks.roomUnitId })
    .from(calendarBlocks)
    .where(and(inArray(calendarBlocks.roomUnitId, ids), inArray(calendarBlocks.date, nights)))
  const unavailable = new Set([...held, ...closed].map(row => row.id))
  return units.filter(unit => !unavailable.has(unit.id))
}

/** Gives the rooms to a request for every night. */
export async function holdRooms(
  q: Queryable,
  hold: { ref: string; propertyId: string; unitIds: string[]; nights: string[] },
) {
  await q.insert(roomHolds).values(
    hold.unitIds.flatMap(roomUnitId =>
      hold.nights.map(night => ({
        requestRef: hold.ref,
        propertyId: hold.propertyId,
        roomUnitId,
        night,
      })),
    ),
  )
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
