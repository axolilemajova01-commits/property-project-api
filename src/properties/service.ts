import { and, asc, desc, eq, gte, inArray, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { addDays, amenities, categories, findPlace, propertyTypes } from '../shared'
import type { AuditEntry, ManagedProperty, PropertyStatus, RoomStay } from '../shared'
import { freeUnits, loadUnits, nightsOf, type Queryable } from '../bookings/inventory'
import { BookingError, type Actor } from '../bookings/service'
import { tellAdmins, tellOwner } from '../notifications/service'
import { loadPhotos, photoUrl } from '../photos/load'
import { realDate, todayInSouthAfrica } from '../bookings/validate'
import { db } from '../db/client'
import {
  auditLog,
  bookings,
  calendarBlocks,
  properties,
  propertyPhotos,
  requestEvents,
  roomHolds,
  roomTypes,
  roomUnits,
  stayRequests,
  users,
} from '../db/schema'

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
    /** Every room of this type. A room keeps its id when its number changes; one left out is removed. */
    units: z
      .array(
        z.object({
          id: z.uuid().optional(),
          number: z.string().trim().min(1, 'Give every room a number.').max(12, 'Keep room numbers short.'),
        }),
      )
      .min(1, 'Add at least one room number.')
      .max(100, 'A room type can have up to 100 rooms.')
      .superRefine((units, context) => {
        const seen = new Set<string>()
        for (const { number } of units) {
          if (seen.has(number.toLowerCase()))
            context.addIssue({ code: 'custom', message: `Room ${number} is listed twice.` })
          seen.add(number.toLowerCase())
        }
      }),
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
const realDay = z.string().refine(realDate, 'Choose a real calendar date.')
export const blockBody = z
  .object({
    unitIds: z.array(z.uuid()).min(1).max(100),
    /** The first and last night, both included. */
    from: realDay,
    to: realDay,
    blocked: z.boolean(),
  })
  .refine(({ from, to }) => to >= from && to <= addDays(from, 365), {
    path: ['to'],
    message: 'The last night must be on or after the first, within a year.',
  })
export const moveBody = z.object({ from: z.uuid(), to: z.uuid() })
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
  const units = await loadUnits(
    db,
    rooms.map(room => room.id),
  )
  const unitIds = units.map(unit => unit.id)
  const [blocks, held] = unitIds.length
    ? await Promise.all([
        db
          .select()
          .from(calendarBlocks)
          .where(and(inArray(calendarBlocks.roomUnitId, unitIds), gte(calendarBlocks.date, from)))
          .orderBy(asc(calendarBlocks.date)),
        db
          .select({
            unitId: roomHolds.roomUnitId,
            night: roomHolds.night,
            ref: roomHolds.requestRef,
            guestName: bookings.guestName,
          })
          .from(roomHolds)
          .leftJoin(bookings, eq(bookings.requestRef, roomHolds.requestRef))
          .where(and(inArray(roomHolds.roomUnitId, unitIds), gte(roomHolds.night, from)))
          .orderBy(asc(roomHolds.night)),
      ])
    : [[], []]
  const blockedByUnit = Map.groupBy(blocks, block => block.roomUnitId)
  const heldByUnit = Map.groupBy(held, hold => hold.unitId)
  const staysIn = (unitId: string): RoomStay[] =>
    [...Map.groupBy(heldByUnit.get(unitId) ?? [], hold => hold.ref)].map(([ref, holds]) => ({
      ref,
      guestName: holds[0].guestName ?? undefined,
      confirmed: holds[0].guestName !== null,
      nights: holds.map(hold => hold.night),
    }))
  const photos = await loadPhotos(
    db,
    found.map(property => property.id),
  )
  const photosOf = (propertyId: string, roomTypeId: string | null) =>
    photos
      .filter(photo => photo.propertyId === propertyId && photo.roomTypeId === roomTypeId)
      .map(photo => ({ id: photo.id, url: photoUrl(photo) }))
  return found.map(property => ({
    id: property.id,
    name: property.name,
    city: property.city,
    type: property.type,
    photos: photosOf(property.id, null),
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
        rate: room.baseRateCents / 100,
        minimum: room.minRateCents / 100,
        maximum: room.maxRateCents / 100,
        units: units
          .filter(unit => unit.roomTypeId === room.id)
          .map(unit => ({
            id: unit.id,
            number: unit.number,
            blocked: (blockedByUnit.get(unit.id) ?? []).map(block => block.date),
            stays: staysIn(unit.id),
          })),
        photos: photosOf(property.id, room.id),
      })),
  }))
}

/** Locks one of the provider's properties, so changes to it and accepted offers take turns. */
export async function lockOwned(q: Queryable, actor: Actor, id: string) {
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
  return db.transaction(async tx => {
    const [created] = await tx
      .insert(properties)
      .values({ ...propertyValues(input), ownerId: actor.userId })
      .onConflictDoNothing({ target: properties.name })
      .returning({ id: properties.id })
    if (!created) throw new BookingError(409, 'That property name was just registered. Use a different name.')
    await tellAdmins(tx, {
      message: `New property registered: ${input.name}, ${findPlace(input.city)!.name}. It needs a photo before you can approve it.`,
      page: 'verification',
      propertyId: created.id,
    })
    return created.id
  })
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
    // Not for every small change while it is already waiting for review.
    if (property.status !== 'pending')
      await tellAdmins(tx, {
        message: `${input.name} was changed and sent back for review.`,
        page: 'verification',
        propertyId: id,
      })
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
    baseRateCents: input.rate * 100,
    minRateCents: input.minimum * 100,
    maxRateCents: input.maximum * 100,
  }
  await db.transaction(async tx => {
    await lockOwned(tx, actor, id)
    if (roomId) {
      const updated = await tx
        .update(roomTypes)
        .set(values)
        .where(and(eq(roomTypes.id, roomId), eq(roomTypes.propertyId, id)))
        .returning({ id: roomTypes.id })
      if (!updated.length) throw new BookingError(404, 'Room type not found.')
    } else {
      const [created] = await tx
        .insert(roomTypes)
        .values({ ...values, propertyId: id })
        .returning({ id: roomTypes.id })
      roomId = created.id
    }
    await saveUnits(tx, id, roomId, input.units)
  })
}

/** Makes a room type's rooms match the list: adds, renumbers and removes. Call with the property locked. */
async function saveUnits(
  q: Queryable,
  propertyId: string,
  roomTypeId: string,
  wanted: { id?: string; number: string }[],
) {
  const existing = await loadUnits(q, [roomTypeId])
  const kept = new Set(wanted.map(unit => unit.id).filter(Boolean))
  if (
    kept.size !== wanted.filter(unit => unit.id).length ||
    [...kept].some(id => !existing.some(unit => unit.id === id))
  )
    throw new BookingError(409, 'These rooms have changed. Close the form and open it again.')

  const elsewhere = await q
    .select({ number: roomUnits.number, type: roomTypes.name })
    .from(roomUnits)
    .innerJoin(roomTypes, eq(roomTypes.id, roomUnits.roomTypeId))
    .where(
      and(
        eq(roomUnits.propertyId, propertyId),
        ne(roomUnits.roomTypeId, roomTypeId),
        isNull(roomUnits.removedAt),
      ),
    )
  for (const { number } of wanted) {
    const clash = elsewhere.find(unit => unit.number.toLowerCase() === number.toLowerCase())
    if (clash) throw new BookingError(409, `Room ${number} is already used for ${clash.type}.`)
  }

  const removed = existing.filter(unit => !kept.has(unit.id))
  if (removed.length) {
    const ids = removed.map(unit => unit.id)
    const [busy] = await q
      .select({ id: roomHolds.roomUnitId })
      .from(roomHolds)
      .where(and(inArray(roomHolds.roomUnitId, ids), gte(roomHolds.night, todayInSouthAfrica())))
      .limit(1)
    if (busy) {
      const number = removed.find(unit => unit.id === busy.id)!.number
      throw new BookingError(409, `Room ${number} has a guest booked. Move them to another room first.`)
    }
    await q.update(roomUnits).set({ removedAt: new Date() }).where(inArray(roomUnits.id, ids))
  }

  const renumbered = wanted.filter(
    unit => unit.id && existing.find(old => old.id === unit.id)!.number !== unit.number,
  )
  // Two rooms can trade numbers, so clear the old numbers before setting the new ones.
  for (const unit of renumbered)
    await q
      .update(roomUnits)
      .set({ number: 'changing ' + unit.id })
      .where(eq(roomUnits.id, unit.id!))
  for (const unit of renumbered)
    await q.update(roomUnits).set({ number: unit.number }).where(eq(roomUnits.id, unit.id!))

  const added = wanted.filter(unit => !unit.id)
  if (added.length)
    await q.insert(roomUnits).values(added.map(({ number }) => ({ propertyId, roomTypeId, number })))
}

/** Closes or reopens rooms of one type. Nights a guest already has in a room stay theirs and aren't closed. */
export async function setBlock(actor: Actor, id: string, roomId: string, input: z.infer<typeof blockBody>) {
  if (input.from < todayInSouthAfrica()) throw new BookingError(422, 'Past dates can’t be changed.')
  await db.transaction(async tx => {
    await lockOwned(tx, actor, id)
    const units = (await loadUnits(tx, [roomId])).filter(unit => unit.propertyId === id)
    if (input.unitIds.some(unitId => !units.some(unit => unit.id === unitId)))
      throw new BookingError(404, 'Room not found.')
    const nights = nightsOf(input.from, addDays(input.to, 1))
    if (!input.blocked) {
      await tx
        .delete(calendarBlocks)
        .where(and(inArray(calendarBlocks.roomUnitId, input.unitIds), inArray(calendarBlocks.date, nights)))
      return
    }
    const held = await tx
      .select({ unitId: roomHolds.roomUnitId, night: roomHolds.night })
      .from(roomHolds)
      .where(and(inArray(roomHolds.roomUnitId, input.unitIds), inArray(roomHolds.night, nights)))
    const taken = new Set(held.map(hold => hold.unitId + hold.night))
    const closing = input.unitIds.flatMap(roomUnitId =>
      nights.filter(date => !taken.has(roomUnitId + date)).map(date => ({ roomUnitId, date })),
    )
    if (!closing.length) throw new BookingError(409, 'A guest is booked in on every one of those nights.')
    await tx.insert(calendarBlocks).values(closing).onConflictDoNothing()
  })
}

/**
 * Moves a guest from one room to another of the same type, for the nights still to come. Nights
 * already slept stay on the old room.
 */
export async function moveStay(actor: Actor, id: string, ref: string, input: z.infer<typeof moveBody>) {
  await db.transaction(async tx => {
    // Same lock order as accepting an offer: the request, then the property.
    const [request] = await tx.select().from(stayRequests).where(eq(stayRequests.ref, ref)).for('update')
    await lockOwned(tx, actor, id)
    const upcoming = await tx
      .select({ night: roomHolds.night })
      .from(roomHolds)
      .where(
        and(
          eq(roomHolds.requestRef, ref),
          eq(roomHolds.propertyId, id),
          eq(roomHolds.roomUnitId, input.from),
          gte(roomHolds.night, todayInSouthAfrica()),
        ),
      )
    if (!request || !upcoming.length)
      throw new BookingError(409, 'This guest no longer has that room. Check the latest details.')
    const nights = upcoming.map(hold => hold.night)
    const [from] = await tx.select().from(roomUnits).where(eq(roomUnits.id, input.from))
    const to = (await freeUnits(tx, from.roomTypeId, nights)).find(unit => unit.id === input.to)
    if (!to) throw new BookingError(409, 'That room isn’t free for the whole stay. Choose another one.')
    await tx
      .update(roomHolds)
      .set({ roomUnitId: to.id })
      .where(
        and(
          eq(roomHolds.requestRef, ref),
          eq(roomHolds.roomUnitId, from.id),
          inArray(roomHolds.night, nights),
        ),
      )
    await tx.insert(requestEvents).values({
      requestRef: ref,
      kind: 'moved',
      propertyId: id,
      detail: `${from.number} to ${to.number}`,
    })
  })
}

/** Records an admin's decision on a property that is waiting for review. */
export async function decide(actor: Actor, id: string, input: z.infer<typeof decisionBody>) {
  await db.transaction(async tx => {
    const [property] = await tx.select().from(properties).where(eq(properties.id, id)).for('update')
    if (!property) throw new BookingError(404, 'Property not found.')
    if (property.status !== 'pending' && property.status !== 'info_requested')
      throw new BookingError(409, 'This property has already been reviewed.')
    if (input.status === 'Verified') {
      const [photo] = await tx
        .select({ id: propertyPhotos.id })
        .from(propertyPhotos)
        .where(and(eq(propertyPhotos.propertyId, id), isNull(propertyPhotos.roomTypeId)))
        .limit(1)
      if (!photo)
        throw new BookingError(409, 'This property needs at least one photo before it can be approved.')
    }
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
    const reason = input.reason ? ' ' + input.reason : ''
    await tellOwner(
      tx,
      id,
      {
        Verified: `${property.name} is approved. Guests can book it once it has rooms.`,
        Rejected: `${property.name} was not approved.${reason}`,
        'More information requested': `Ntlo needs more information about ${property.name}.${reason}`,
      }[input.status],
      'properties',
    )
  })
}

/** Property decisions and photos removed by an admin, newest first. */
export async function listAudit(): Promise<AuditEntry[]> {
  const rows = await db
    .select({ id: auditLog.id, at: auditLog.at, actor: users.name, details: auditLog.details })
    .from(auditLog)
    .leftJoin(users, eq(users.id, auditLog.actorId))
    .where(inArray(auditLog.action, ['property.review', 'property.photo_removed']))
    .orderBy(desc(auditLog.id))
    .limit(200)
  return rows.map(row => {
    const details = row.details as { property: string; status: AuditEntry['status']; reason?: string }
    return { id: row.id, at: row.at.getTime(), actor: row.actor ?? 'Administrator', ...details }
  })
}
