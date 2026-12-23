import { and, asc, desc, eq, gte, inArray, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { addDays, amenities, categories, findPlace, propertyTypes } from '../shared'
import type { AuditEntry, ManagedProperty, PropertyStatus } from '../shared'
import type { Queryable } from '../bookings/inventory'
import { BookingError, type Actor } from '../bookings/service'
import { realDate, todayInSouthAfrica } from '../bookings/validate'
import { db } from '../db/client'
import { auditLog, calendarBlocks, properties, roomHolds, roomTypes, users } from '../db/schema'

type StoredStatus = typeof properties.$inferSelect.status
const statusLabel: Record<StoredStatus, PropertyStatus> = {
  pending: 'Pending',
  verified: 'Verified',
  rejected: 'Rejected',
  suspended: 'Suspended',
  info_requested: 'More information requested',
}

export const propertyBody = z.object({
  name: z.string().trim().min(2, 'Enter the property’s name.').max(100),
  city: z.string().trim().refine(findPlace, 'Choose a town, city or suburb from the suggestions.'),
  type: z.enum(propertyTypes, 'Choose a property type.'),
  description: z.string().trim().max(1000).default(''),
  features: z.array(z.enum(amenities)).max(amenities.length).default([]),
})
const rand = z.number().int('Use whole rand.').min(1).max(100_000)
export const roomBody = z
  .object({
    name: z.string().trim().min(1, 'Enter a room name.').max(100),
    category: z.enum(categories, 'Choose a room category.'),
    capacity: z.number().int().min(1).max(20),
    count: z.number().int().min(1).max(500),
    rate: rand,
    minimum: rand,
    maximum: rand,
  })
  .refine(room => room.maximum >= room.minimum, {
    path: ['maximum'],
    message: 'Maximum price must be at least the minimum.',
  })
  .refine(room => room.rate >= room.minimum && room.rate <= room.maximum, {
    path: ['rate'],
    message: 'The nightly rate must be between the minimum and maximum.',
  })
export const blockBody = z.object({
  date: z.string().refine(realDate, 'Choose a real calendar date.'),
  blocked: z.boolean(),
})
export const decisionBody = z
  .object({
    status: z.enum(['Verified', 'Rejected', 'More information requested']),
    reason: z.string().trim().max(500).default(''),
  })
  .refine(decision => decision.status === 'Verified' || decision.reason, {
    path: ['reason'],
    message: 'Enter a reason for this decision.',
  })

/** The provider's own properties, or all of them for an admin, with rooms and availability from last month on. */
export async function listProperties(actor: Actor, id?: string): Promise<ManagedProperty[]> {
  const found = await db
    .select()
    .from(properties)
    .where(
      and(
        actor.role === 'admin' ? undefined : eq(properties.ownerId, actor.userId),
        id ? eq(properties.id, id) : undefined,
      ),
    )
    .orderBy(asc(properties.createdAt))
  if (!found.length) return []
  const rooms = await db
    .select()
    .from(roomTypes)
    .where(
      inArray(
        roomTypes.propertyId,
        found.map(property => property.id),
      ),
    )
    .orderBy(asc(roomTypes.name))
  const from = addDays(todayInSouthAfrica(), -31)
  const roomIds = rooms.map(room => room.id)
  const [blocks, taken] = roomIds.length
    ? await Promise.all([
        db
          .select()
          .from(calendarBlocks)
          .where(and(inArray(calendarBlocks.roomTypeId, roomIds), gte(calendarBlocks.date, from))),
        db
          .select({
            roomTypeId: roomHolds.roomTypeId,
            night: roomHolds.night,
            rooms: sql<number>`sum(${roomHolds.rooms})::int`,
          })
          .from(roomHolds)
          .where(and(inArray(roomHolds.roomTypeId, roomIds), gte(roomHolds.night, from)))
          .groupBy(roomHolds.roomTypeId, roomHolds.night),
      ])
    : [[], []]
  return found.map(property => ({
    id: property.id,
    name: property.name,
    city: property.city,
    type: property.type,
    image: property.image ?? '',
    description: property.description,
    features: property.features,
    status: statusLabel[property.status],
    note: property.reviewNote ?? undefined,
    rooms: rooms
      .filter(room => room.propertyId === property.id)
      .map(room => ({
        id: room.id,
        name: room.name,
        category: room.category,
        capacity: room.capacity,
        count: room.count,
        rate: room.baseRateCents / 100,
        minimum: room.minRateCents / 100,
        maximum: room.maxRateCents / 100,
        blocked: blocks.filter(block => block.roomTypeId === room.id).map(block => block.date),
        taken: Object.fromEntries(
          taken.filter(hold => hold.roomTypeId === room.id).map(hold => [hold.night, hold.rooms]),
        ),
      })),
  }))
}

/** Locks one of the provider's properties, so changes to it and accepted offers take turns. */
async function lockOwned(q: Queryable, actor: Actor, id: string) {
  const [property] = await q
    .select()
    .from(properties)
    .where(and(eq(properties.id, id), eq(properties.ownerId, actor.userId)))
    .for('update')
  if (!property) throw new BookingError(404, 'Property not found.')
  return property
}

async function checkName(q: Queryable, name: string, exceptId?: string) {
  const [taken] = await q
    .select({ id: properties.id })
    .from(properties)
    .where(
      and(
        sql`lower(${properties.name}) = ${name.toLowerCase()}`,
        exceptId ? ne(properties.id, exceptId) : undefined,
      ),
    )
  if (taken)
    throw new BookingError(409, `A property called ${name} is already registered. Use a different name.`)
}

/** Its location is the centre of the chosen town or suburb, which guest searches measure from. */
function propertyValues(input: z.infer<typeof propertyBody>) {
  const place = findPlace(input.city)!
  return {
    name: input.name,
    city: place.name,
    type: input.type,
    description: input.description,
    features: [...new Set(input.features)],
    latitude: place.latitude,
    longitude: place.longitude,
  }
}

export async function registerProperty(actor: Actor, input: z.infer<typeof propertyBody>) {
  await checkName(db, input.name)
  const [created] = await db
    .insert(properties)
    .values({ ...propertyValues(input), ownerId: actor.userId })
    .onConflictDoNothing({ target: properties.name })
    .returning({ id: properties.id })
  if (!created) throw new BookingError(409, 'That property name was just registered. Use a different name.')
  return created.id
}

/** Changes a property that isn't live yet and sends it back for review. */
export async function editProperty(actor: Actor, id: string, input: z.infer<typeof propertyBody>) {
  await db.transaction(async tx => {
    const property = await lockOwned(tx, actor, id)
    if (property.status === 'verified' || property.status === 'suspended')
      throw new BookingError(409, 'A verified property’s details can’t be changed here.')
    await checkName(tx, input.name, id)
    await tx
      .update(properties)
      .set({ ...propertyValues(input), status: 'pending', reviewNote: null })
      .where(eq(properties.id, id))
  })
}

/** Adds a room type, or changes one. New prices apply to new requests; accepted ones keep their rate. */
export async function saveRoom(
  actor: Actor,
  id: string,
  roomId: string | undefined,
  input: z.infer<typeof roomBody>,
) {
  const values = {
    name: input.name,
    category: input.category,
    capacity: input.capacity,
    count: input.count,
    baseRateCents: input.rate * 100,
    minRateCents: input.minimum * 100,
    maxRateCents: input.maximum * 100,
  }
  await db.transaction(async tx => {
    await lockOwned(tx, actor, id)
    if (!roomId) {
      await tx.insert(roomTypes).values({ ...values, propertyId: id })
      return
    }
    const updated = await tx
      .update(roomTypes)
      .set(values)
      .where(and(eq(roomTypes.id, roomId), eq(roomTypes.propertyId, id)))
      .returning({ id: roomTypes.id })
    if (!updated.length) throw new BookingError(404, 'Room not found.')
  })
}

/** Closes or reopens a room type for one night. Stays already accepted for that night are kept. */
export async function setBlock(actor: Actor, id: string, roomId: string, input: z.infer<typeof blockBody>) {
  if (input.date < todayInSouthAfrica()) throw new BookingError(422, 'Past dates can’t be changed.')
  await db.transaction(async tx => {
    await lockOwned(tx, actor, id)
    const [room] = await tx
      .select({ id: roomTypes.id })
      .from(roomTypes)
      .where(and(eq(roomTypes.id, roomId), eq(roomTypes.propertyId, id)))
    if (!room) throw new BookingError(404, 'Room not found.')
    if (input.blocked)
      await tx.insert(calendarBlocks).values({ roomTypeId: roomId, date: input.date }).onConflictDoNothing()
    else
      await tx
        .delete(calendarBlocks)
        .where(and(eq(calendarBlocks.roomTypeId, roomId), eq(calendarBlocks.date, input.date)))
  })
}

/** Records an admin's decision on a property that is waiting for review. */
export async function decide(actor: Actor, id: string, input: z.infer<typeof decisionBody>) {
  await db.transaction(async tx => {
    const [property] = await tx.select().from(properties).where(eq(properties.id, id)).for('update')
    if (!property) throw new BookingError(404, 'Property not found.')
    if (property.status !== 'pending' && property.status !== 'info_requested')
      throw new BookingError(409, 'This property has already been reviewed.')
    const status = (
      { Verified: 'verified', Rejected: 'rejected', 'More information requested': 'info_requested' } as const
    )[input.status]
    await tx
      .update(properties)
      .set({ status, reviewNote: input.status === 'Verified' ? null : input.reason })
      .where(eq(properties.id, id))
    await tx.insert(auditLog).values({
      actorId: actor.userId,
      action: 'property.review',
      target: id,
      details: { property: property.name, status: input.status, reason: input.reason || undefined },
    })
  })
}

/** Property decisions, newest first. */
export async function listAudit(): Promise<AuditEntry[]> {
  const rows = await db
    .select({ id: auditLog.id, at: auditLog.at, actor: users.name, details: auditLog.details })
    .from(auditLog)
    .leftJoin(users, eq(users.id, auditLog.actorId))
    .where(eq(auditLog.action, 'property.review'))
    .orderBy(desc(auditLog.id))
    .limit(200)
  return rows.map(row => {
    const details = row.details as { property: string; status: PropertyStatus; reason?: string }
    return { id: row.id, at: row.at.getTime(), actor: row.actor ?? 'Administrator', ...details }
  })
}
