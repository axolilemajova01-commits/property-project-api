import { and, desc, eq, inArray, isNotNull, or } from 'drizzle-orm'
import { byNumber, type Stay, type StayRequest, type Status } from '../shared'
import { db } from '../db/client'
import {
  offers,
  requestCandidates,
  requestEvents,
  roomHolds,
  roomUnits,
  stayRequests,
  users,
} from '../db/schema'
import { loadListings, type Listing } from './inventory'
import { ownedProperties, type Actor } from './service'
import { todayInSouthAfrica } from './validate'

export type View = 'guest' | 'property' | 'admin'
/** Which role may use each view. */
export const viewRole = { guest: 'guest', property: 'provider', admin: 'admin' } as const

type Row = typeof stayRequests.$inferSelect

const statusLabel: Record<Row['status'], Status> = {
  awaiting_provider: 'Awaiting provider',
  accepted: 'Accepted',
  confirmed: 'Confirmed',
  no_match: 'No match',
  cancelled: 'Cancelled',
  expired: 'Expired',
}

const message = (kind: string, name: string, detail: string | null) =>
  ({
    submitted: 'Guest submitted a stay request.',
    offered: `Request sent to ${name}.`,
    declined: `${name} declined the request.`,
    expired: `${name} did not respond in time.`,
    ineligible: `${name} is no longer eligible for this request.`,
    accepted: `${name} accepted the request.`,
    kept_original: 'No alternate accepted. The original match was kept.',
    no_match: 'No eligible providers remain for this request.',
    cancelled: 'Guest cancelled the request.',
    booking_cancelled: 'Guest cancelled the booking.',
    property_cancelled: `${name} cancelled the booking. Reason: ${detail}`,
    lapsed: 'The guest did not confirm in time. The rooms were released.',
    confirmed: 'Guest confirmed the booking.',
    moved: `Room changed from ${detail}.`,
    swap_requested: 'Guest requested a same-price swap.',
    swap_unavailable: 'No eligible alternate is available at the same price. The original match was kept.',
  })[kind] ?? 'Request updated.'

/** Refs the actor may see in a view, newest first. */
async function visibleRefs(actor: Actor, view: View, owned: Set<string>) {
  const newest = desc(stayRequests.createdAt)
  if (view === 'guest')
    return (
      await db
        .select({ ref: stayRequests.ref })
        .from(stayRequests)
        .where(eq(stayRequests.guestId, actor.userId))
        .orderBy(newest)
    ).map(row => row.ref)
  if (view === 'admin')
    return (await db.select({ ref: stayRequests.ref }).from(stayRequests).orderBy(newest)).map(row => row.ref)
  if (!owned.size) return []
  // A provider sees a request while one of its properties has the offer, accepted it, or holds it during a swap.
  const ids = [...owned]
  return (
    await db
      .select({ ref: stayRequests.ref })
      .from(stayRequests)
      .where(
        or(
          and(isNotNull(stayRequests.currentPropertyId), inArray(stayRequests.currentPropertyId, ids)),
          and(isNotNull(stayRequests.fallbackPropertyId), inArray(stayRequests.fallbackPropertyId, ids)),
        ),
      )
      .orderBy(newest)
  ).map(row => row.ref)
}

/** Builds the wire objects the web app expects, showing each role only what it may see. */
async function present(rows: Row[], view: View, owned: Set<string>): Promise<StayRequest[]> {
  if (!rows.length) return []
  const refs = rows.map(row => row.ref)
  const [candidates, offered, events, held, phones] = await Promise.all([
    db.select().from(requestCandidates).where(inArray(requestCandidates.requestRef, refs)),
    db.select().from(offers).where(inArray(offers.requestRef, refs)).orderBy(offers.sentAt),
    db.select().from(requestEvents).where(inArray(requestEvents.requestRef, refs)).orderBy(requestEvents.id),
    db
      .select({
        ref: roomHolds.requestRef,
        propertyId: roomHolds.propertyId,
        night: roomHolds.night,
        number: roomUnits.number,
      })
      .from(roomHolds)
      .innerJoin(roomUnits, eq(roomUnits.id, roomHolds.roomUnitId))
      .where(inArray(roomHolds.requestRef, refs)),
    view === 'property'
      ? db
          .select({ guestId: users.id, phone: users.phone })
          .from(users)
          .where(inArray(users.id, [...new Set(rows.map(row => row.guestId))]))
      : [],
  ])
  const today = todayInSouthAfrica()
  const propertyIds = new Set<string>()
  for (const row of candidates) propertyIds.add(row.propertyId)
  for (const row of rows)
    for (const id of [row.currentPropertyId, row.fallbackPropertyId]) if (id) propertyIds.add(id)
  const listings = new Map((await loadListings(db, [...propertyIds])).map(item => [item.id, item]))

  return rows.map(row => {
    const shortlist = candidates.filter(c => c.requestRef === row.ref).sort((a, b) => a.position - b.position)
    const card = (id: string | null, rateCents?: number): Stay | undefined => {
      const listing: Listing | undefined = id ? listings.get(id) : undefined
      if (!listing) return undefined
      const roomTypeId = offered.find(o => o.requestRef === row.ref && o.propertyId === id)?.roomTypeId
      const candidate =
        shortlist.find(c => c.roomTypeId === roomTypeId) ?? shortlist.find(c => c.propertyId === id)
      return {
        ...listing.stay,
        rate:
          rateCents === undefined && !candidate
            ? listing.stay.rate
            : (rateCents ?? candidate!.rateCents) / 100,
        distance: candidate?.distanceKm,
      }
    }
    const accepted = ['accepted', 'confirmed', 'expired', 'cancelled'].includes(row.status)
    const ending = events.find(
      e => e.requestRef === row.ref && ['booking_cancelled', 'property_cancelled'].includes(e.kind),
    )
    // A property is offered at most one room per request, so its offer says which.
    const roomAt = (id: string | null) => {
      const offer = offered.find(o => o.requestRef === row.ref && o.propertyId === id)
      return offer && listings.get(offer.propertyId)?.rooms.find(room => room.id === offer.roomTypeId)?.name
    }
    const sees = (id: string | null) => view !== 'property' || (id !== null && owned.has(id))
    const name = (id: string | null) => (sees(id) ? (card(id)?.name ?? 'A provider') : 'Another provider')

    // The rooms on the last night: a guest who is moved mid-stay has a different room before that.
    const numbersAt = (id: string | null) => {
      const theirs = held.filter(hold => hold.ref === row.ref && hold.propertyId === id)
      const last = theirs.reduce((latest, hold) => (hold.night > latest ? hold.night : latest), '')
      return theirs
        .filter(hold => hold.night === last)
        .map(hold => hold.number)
        .sort(byNumber)
    }
    // Room changes before the guest confirms are the property's business, as are those at another property.
    const confirmedEvent = events.find(e => e.requestRef === row.ref && e.kind === 'confirmed')
    const showsEvent = (e: (typeof events)[number]) =>
      e.kind !== 'moved' ||
      (view === 'guest' ? Boolean(confirmedEvent && e.id > confirmedEvent.id) : sees(e.propertyId))

    let status = statusLabel[row.status]
    let provider = card(row.currentPropertyId, accepted ? (row.acceptedRateCents ?? undefined) : undefined)
    let fallback = card(row.fallbackPropertyId, row.acceptedRateCents ?? undefined)
    let room = roomAt(row.currentPropertyId)
    let numbers = numbersAt(row.currentPropertyId)
    let deadline = row.deadline?.getTime()
    if (view === 'property' && !sees(row.currentPropertyId)) {
      // This provider's property is the held original while the guest tries a swap: show it as theirs.
      status = 'Accepted'
      provider = fallback
      room = roomAt(row.fallbackPropertyId)
      numbers = numbersAt(row.fallbackPropertyId)
      deadline = undefined
    }
    if (view === 'property') fallback = undefined // Providers never see the property kept in reserve.

    const request: StayRequest = {
      ref: row.ref,
      guestId: row.guestId,
      destination: row.destination,
      latitude: row.latitude,
      longitude: row.longitude,
      start: row.startDate,
      end: row.endDate,
      guests: row.guests,
      rooms: row.rooms,
      category: row.category,
      options: row.options,
      distance: row.maxDistanceKm,
      status,
      provider,
      candidates:
        view === 'property'
          ? []
          : [...new Set(shortlist.map(c => c.propertyId))]
              .map(id => card(id))
              .filter((stay): stay is Stay => Boolean(stay)),
      tried: offered
        .filter(o => o.requestRef === row.ref && sees(o.propertyId))
        .map(o => card(o.propertyId)?.name)
        .filter((n): n is string => Boolean(n)),
      swapped: row.swapped,
      history: events
        .filter(e => e.requestRef === row.ref && showsEvent(e))
        .map(e => ({ at: e.at.getTime(), message: message(e.kind, name(e.propertyId), e.detail) })),
    }
    if (provider && room) request.room = room
    if (provider && numbers.length && (view !== 'guest' || row.status === 'confirmed'))
      request.roomNumbers = numbers
    if (deadline !== undefined) request.deadline = deadline
    if (fallback) request.fallback = fallback
    if (row.guestName) request.guestName = row.guestName
    // So the property can call a guest who is running late, and not once the stay is over.
    if (row.status === 'confirmed' && row.endDate >= today && sees(row.currentPropertyId)) {
      const phone = phones.find(item => item.guestId === row.guestId)?.phone
      if (phone) request.guestPhone = phone
    }
    if (ending)
      request.cancellation = {
        by: ending.kind === 'booking_cancelled' ? 'guest' : 'property',
        reason: ending.detail ?? undefined,
      }
    if (!request.provider) delete request.provider
    return request
  })
}

/** Every request the actor may see in a view. */
export async function listRequests(actor: Actor, view: View) {
  const owned = view === 'property' ? await ownedProperties(db, actor.userId) : new Set<string>()
  const refs = await visibleRefs(actor, view, owned)
  if (!refs.length) return []
  const rows = await db.select().from(stayRequests).where(inArray(stayRequests.ref, refs))
  const ordered = refs.map(ref => rows.find(row => row.ref === ref)!)
  return present(ordered, view, owned)
}

/** One request as the actor sees it in a view, or undefined if it is not theirs to see. */
export async function viewRequest(actor: Actor, view: View, ref: string) {
  const owned = view === 'property' ? await ownedProperties(db, actor.userId) : new Set<string>()
  const [row] = await db.select().from(stayRequests).where(eq(stayRequests.ref, ref))
  if (!row) return undefined
  if (view === 'guest' && row.guestId !== actor.userId) return undefined
  if (view === 'property') {
    // After a decline the provider no longer sees it, but the response still reports what they did.
    const theirs =
      (row.currentPropertyId && owned.has(row.currentPropertyId)) ||
      (row.fallbackPropertyId && owned.has(row.fallbackPropertyId))
    if (!theirs) {
      const [presented] = await present([row], view, owned)
      return {
        ...presented,
        status: statusLabel[row.status],
        provider: undefined,
        room: undefined,
        roomNumbers: undefined,
        deadline: undefined,
      }
    }
  }
  return (await present([row], view, owned))[0]
}
