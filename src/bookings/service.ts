import { randomBytes } from 'node:crypto'
import { and, asc, eq, inArray, lte } from 'drizzle-orm'
import { canCancelBooking, fittingRooms, matchingStays, type StayDetails } from '../shared'
import { db } from '../db/client'
import { bookings, offers, properties, requestCandidates, requestEvents, stayRequests } from '../db/schema'
import { env } from '../env'
import { freeUnits, holdRooms, loadListings, nightsOf, releaseHolds, type Queryable } from './inventory'
import { tellAdminsCancelled, tellAdminsOutcome, tellProperties } from '../notifications/service'
import { todayInSouthAfrica, type ActionBody } from './validate'

export type Actor = { userId: string; role: 'guest' | 'provider' | 'admin' }
type Request = typeof stayRequests.$inferSelect

/** A failure with the HTTP status the route should answer with. */
export class BookingError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

/** Offer timers to start or stop once the transaction has committed. */
export type Effects = { schedule: { offerId: string; deadline: Date }[]; cancel: string[] }
export type Timers = {
  schedule(offerId: string, deadline: Date): Promise<unknown>
  cancel(offerId: string): Promise<unknown>
}
let timers: Timers = { schedule: async () => {}, cancel: async () => {} }
/** Connects the offer-expiry queue. Until then, timers do nothing and the sweep catches expiry. */
export function useTimers(next: Timers) {
  timers = next
}
async function runEffects(effects: Effects) {
  // A failed timer is not fatal: sweepExpiredOffers picks up anything overdue.
  await Promise.allSettled([
    ...effects.schedule.map(item => timers.schedule(item.offerId, item.deadline)),
    ...effects.cancel.map(offerId => timers.cancel(offerId)),
  ])
}

const responseWindowMs = () => env.OFFER_RESPONSE_SECONDS * 1000
/** When a guest must confirm an accepted request: after the window, or when the check-in day ends if sooner. */
function confirmBy(startDate: string, at: Date) {
  const checkInDayEnds = Date.parse(startDate + 'T00:00:00+02:00') + 24 * 60 * 60 * 1000
  return new Date(Math.min(at.getTime() + env.CONFIRM_WINDOW_SECONDS * 1000, checkInDayEnds))
}
const newRef = () => 'NT-' + randomBytes(4).toString('hex').toUpperCase()

async function addEvent(q: Queryable, ref: string, kind: string, at: Date, propertyId?: string | null) {
  await q.insert(requestEvents).values({ requestRef: ref, kind, at, propertyId: propertyId ?? null })
}

async function lockRequest(q: Queryable, ref: string) {
  const [row] = await q.select().from(stayRequests).where(eq(stayRequests.ref, ref)).for('update')
  return row
}

async function pendingOffer(q: Queryable, ref: string) {
  const [offer] = await q
    .select()
    .from(offers)
    .where(and(eq(offers.requestRef, ref), eq(offers.outcome, 'pending')))
    .for('update')
  return offer
}

/**
 * The next room to offer: at the nearest property not yet offered that is still verified and has
 * space (during a swap, only rooms at the swap rate).
 */
async function nextCandidate(q: Queryable, request: Request, swapRateCents: number | null) {
  const candidates = await q
    .select()
    .from(requestCandidates)
    .where(eq(requestCandidates.requestRef, request.ref))
    .orderBy(asc(requestCandidates.position))
  const offered = new Set(
    (await q.select({ id: offers.propertyId }).from(offers).where(eq(offers.requestRef, request.ref))).map(
      row => row.id,
    ),
  )
  const listings = new Map(
    (
      await loadListings(
        q,
        candidates.map(c => c.propertyId),
      )
    ).map(listing => [listing.id, listing]),
  )
  const nights = nightsOf(request.startDate, request.endDate)
  for (const candidate of candidates) {
    const listing = listings.get(candidate.propertyId)
    if (!listing?.verified || offered.has(candidate.propertyId)) continue
    if (swapRateCents !== null && candidate.rateCents !== swapRateCents) continue
    const room = listing.rooms.find(item => item.id === candidate.roomTypeId)
    if (room && (await freeUnits(q, room.id, nights)).length >= request.rooms) return candidate
  }
  return undefined
}

/**
 * Offers the next room. With none left, a swap falls back to the original match; otherwise the
 * request ends as No match.
 */
async function sendNextOffer(q: Queryable, request: Request, at: Date, effects: Effects) {
  const next = await nextCandidate(q, request, request.swapRateCents)
  if (next) {
    const deadline = new Date(at.getTime() + responseWindowMs())
    const [offer] = await q
      .insert(offers)
      .values({
        requestRef: request.ref,
        propertyId: next.propertyId,
        roomTypeId: next.roomTypeId,
        sentAt: at,
        deadline,
      })
      .returning({ id: offers.id })
    await q
      .update(stayRequests)
      .set({ status: 'awaiting_provider', currentPropertyId: next.propertyId, deadline, updatedAt: at })
      .where(eq(stayRequests.ref, request.ref))
    await addEvent(q, request.ref, 'offered', at, next.propertyId)
    await tellProperties(q, request, 'offered', [next.propertyId], deadline)
    effects.schedule.push({ offerId: offer.id, deadline })
    return
  }
  if (request.fallbackPropertyId) {
    await q
      .update(stayRequests)
      .set({
        status: 'accepted',
        currentPropertyId: request.fallbackPropertyId,
        fallbackPropertyId: null,
        swapRateCents: null,
        deadline: confirmBy(request.startDate, at),
        updatedAt: at,
      })
      .where(eq(stayRequests.ref, request.ref))
    await addEvent(q, request.ref, 'kept_original', at, request.fallbackPropertyId)
    await tellProperties(q, request, 'kept_original', [request.fallbackPropertyId])
    return
  }
  await q
    .update(stayRequests)
    .set({ status: 'no_match', currentPropertyId: null, deadline: null, updatedAt: at })
    .where(eq(stayRequests.ref, request.ref))
  await addEvent(q, request.ref, 'no_match', at)
  await tellAdminsOutcome(q, request)
}

/** Closes the current offer with `outcome` and moves on to the next candidate. */
async function closeOfferAndAdvance(
  q: Queryable,
  request: Request,
  offerId: string,
  outcome: 'declined' | 'expired' | 'withdrawn',
  kind: string,
  at: Date,
  effects: Effects,
) {
  await q.update(offers).set({ outcome, respondedAt: at }).where(eq(offers.id, offerId))
  await addEvent(q, request.ref, kind, at, request.currentPropertyId)
  // A provider who declined knows already.
  if (outcome !== 'declined')
    await tellProperties(q, request, outcome === 'expired' ? 'missed' : 'no_room', [
      request.currentPropertyId,
    ])
  effects.cancel.push(offerId)
  await sendNextOffer(q, request, at, effects)
}

/** Closes an accepted request the guest didn't confirm in time, and gives the rooms back. */
async function lapse(q: Queryable, request: Request, at: Date) {
  await releaseHolds(q, request.ref)
  await q
    .update(stayRequests)
    .set({ status: 'expired', deadline: null, updatedAt: at })
    .where(eq(stayRequests.ref, request.ref))
  await addEvent(q, request.ref, 'lapsed', at)
  await tellProperties(q, request, 'lapsed', [request.currentPropertyId])
}

const sameDetails = (row: Request, details: StayDetails) =>
  row.destination === details.destination &&
  row.startDate === details.start &&
  row.endDate === details.end &&
  row.guests === details.guests &&
  row.rooms === details.rooms &&
  row.category === details.category &&
  row.maxDistanceKm === details.distance &&
  [...row.options].sort().join('|') === details.options.join('|')

/**
 * Creates a stay request with a server-built shortlist and sends the first offer.
 * The same guest and key again returns the original request; the key with other details is a conflict.
 */
export async function submitRequest(guestId: string, key: string, details: StayDetails, now = new Date()) {
  const replay = async () => {
    const [existing] = await db
      .select()
      .from(stayRequests)
      .where(and(eq(stayRequests.guestId, guestId), eq(stayRequests.submissionKey, key)))
    if (!existing) return undefined
    if (!sameDetails(existing, details))
      throw new BookingError(409, 'This request key was already used for a different stay.')
    return { ref: existing.ref, created: false }
  }
  const earlier = await replay()
  if (earlier) return earlier

  const effects: Effects = { schedule: [], cancel: [] }
  try {
    const ref = await db.transaction(async tx => {
      const ref = newRef()
      const [request] = await tx
        .insert(stayRequests)
        .values({
          ref,
          guestId,
          submissionKey: key,
          destination: details.destination,
          latitude: details.latitude,
          longitude: details.longitude,
          startDate: details.start,
          endDate: details.end,
          guests: details.guests,
          rooms: details.rooms,
          category: details.category,
          options: details.options,
          maxDistanceKm: details.distance,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
      // The shortlist and its rates come from the database, never from the browser.
      const listings = await loadListings(tx)
      const byName = new Map(listings.map(listing => [listing.stay.name, listing]))
      const shortlist = matchingStays(
        details,
        listings.map(listing => listing.stay),
      )
      const rooms = shortlist.flatMap(stay => {
        const listing = byName.get(stay.name)!
        return fittingRooms(details, listing.rooms).map(room => ({ stay, listing, room }))
      })
      if (rooms.length)
        await tx.insert(requestCandidates).values(
          rooms.map(({ stay, listing, room }, position) => ({
            requestRef: ref,
            propertyId: listing.id,
            roomTypeId: room.id,
            position,
            distanceKm: stay.distance,
            rateCents: room.rateCents,
          })),
        )
      await addEvent(tx, ref, 'submitted', now)
      await sendNextOffer(tx, request, now, effects)
      return ref
    })
    await runEffects(effects)
    return { ref, created: true }
  } catch (error) {
    // Two identical submissions at once: the unique (guest, key) index lets only one in.
    const cause = error as { code?: string; cause?: { code?: string } }
    if ((cause.code ?? cause.cause?.code) === '23505') {
      const raced = await replay()
      if (raced) return raced
    }
    throw error
  }
}

/** Property ids the provider owns. */
export async function ownedProperties(q: Queryable, userId: string) {
  return new Set(
    (await q.select({ id: properties.id }).from(properties).where(eq(properties.ownerId, userId))).map(
      row => row.id,
    ),
  )
}

/** Cancels a confirmed booking and gives its rooms back. The caller has checked who is asking. */
async function cancelBooking(
  q: Queryable,
  request: Request,
  property: { id: string; name: string },
  by: 'guest' | 'property',
  at: Date,
  reason?: string,
) {
  if (!canCancelBooking(request.startDate, todayInSouthAfrica(at)))
    throw new BookingError(409, 'A booking can only be cancelled until the day before check-in.')
  await releaseHolds(q, request.ref)
  await q.update(bookings).set({ status: 'cancelled' }).where(eq(bookings.requestRef, request.ref))
  await q
    .update(stayRequests)
    .set({ status: 'cancelled', updatedAt: at })
    .where(eq(stayRequests.ref, request.ref))
  await q.insert(requestEvents).values({
    requestRef: request.ref,
    kind: by === 'guest' ? 'booking_cancelled' : 'property_cancelled',
    at,
    propertyId: property.id,
    detail: reason,
  })
  if (by === 'guest') await tellProperties(q, request, 'booking_cancelled', [property.id])
  await tellAdminsCancelled(q, request, property.name, by)
}

/**
 * Applies a guest's or provider's action. Ownership and offer identity are checked against the
 * database; the property name from the browser is only an expected value for the current offer.
 */
export async function actOnRequest(actor: Actor, action: ActionBody, now = new Date()) {
  const effects: Effects = { schedule: [], cancel: [] }
  let conflict: string | undefined
  await db.transaction(async tx => {
    const request = await lockRequest(tx, action.ref)
    if (!request) throw new BookingError(404, 'Stay request not found.')
    const nights = nightsOf(request.startDate, request.endDate)
    const current = request.currentPropertyId
      ? (await loadListings(tx, [request.currentPropertyId]))[0]
      : undefined
    const expect = (name: string) => {
      if (!current || current.stay.name !== name)
        throw new BookingError(409, 'This request has changed. Check its latest status.')
    }

    if (action.type === 'accept' || action.type === 'decline') {
      if (actor.role !== 'provider')
        throw new BookingError(403, 'Only property providers can respond to offers.')
      const owned = await ownedProperties(tx, actor.userId)
      const everOffered = (
        await tx.select({ id: offers.propertyId }).from(offers).where(eq(offers.requestRef, request.ref))
      ).some(row => owned.has(row.id))
      if (!everOffered) throw new BookingError(404, 'Stay request not found.')
      // A retried accept that already went through returns the accepted request.
      if (
        action.type === 'accept' &&
        request.status === 'accepted' &&
        current &&
        owned.has(current.id) &&
        current.stay.name === action.provider &&
        request.fallbackPropertyId === null
      )
        return
      const offer = await pendingOffer(tx, request.ref)
      if (request.status !== 'awaiting_provider' || !offer || !owned.has(offer.propertyId))
        throw new BookingError(409, 'This offer is no longer waiting for your response.')
      expect(action.provider)
      if (offer.deadline <= now) {
        await closeOfferAndAdvance(tx, request, offer.id, 'expired', 'expired', now, effects)
        conflict = 'This offer expired before you responded.'
        return
      }
      if (action.type === 'decline') {
        await closeOfferAndAdvance(tx, request, offer.id, 'declined', 'declined', now, effects)
        return
      }
      // Lock the property so concurrent accepts for it take turns, then recheck room.
      await tx
        .select({ id: properties.id })
        .from(properties)
        .where(eq(properties.id, offer.propertyId))
        .for('update')
      const listing = (await loadListings(tx, [offer.propertyId]))[0]
      const room = listing?.rooms.find(item => item.id === offer.roomTypeId)
      // Ntlo gives the guest the first free rooms. The provider can move them afterwards.
      const units = room ? (await freeUnits(tx, room.id, nights)).slice(0, request.rooms) : []
      if (!listing?.verified || !room || units.length < request.rooms) {
        await closeOfferAndAdvance(tx, request, offer.id, 'withdrawn', 'ineligible', now, effects)
        conflict = 'The rooms for these dates are no longer available.'
        return
      }
      const [candidate] = await tx
        .select()
        .from(requestCandidates)
        .where(and(eq(requestCandidates.requestRef, request.ref), eq(requestCandidates.roomTypeId, room.id)))
      await holdRooms(tx, {
        ref: request.ref,
        propertyId: listing.id,
        unitIds: units.map(unit => unit.id),
        nights,
      })
      // A swap that worked: give back the original property's rooms.
      if (request.fallbackPropertyId) {
        await releaseHolds(tx, request.ref, request.fallbackPropertyId)
        await tellProperties(tx, request, 'swapped_away', [request.fallbackPropertyId])
      }
      await tx.update(offers).set({ outcome: 'accepted', respondedAt: now }).where(eq(offers.id, offer.id))
      await tx
        .update(stayRequests)
        .set({
          status: 'accepted',
          deadline: confirmBy(request.startDate, now),
          fallbackPropertyId: null,
          swapRateCents: null,
          acceptedRateCents: candidate.rateCents,
          updatedAt: now,
        })
        .where(eq(stayRequests.ref, request.ref))
      await addEvent(tx, request.ref, 'accepted', now, listing.id)
      effects.cancel.push(offer.id)
      return
    }

    if (action.type === 'cancel' && actor.role === 'provider') {
      const owned = await ownedProperties(tx, actor.userId)
      if (!current || !owned.has(current.id)) throw new BookingError(404, 'Stay request not found.')
      if (request.status !== 'confirmed')
        throw new BookingError(409, 'Only a confirmed booking can be cancelled by the property.')
      expect(action.provider)
      if (!action.reason) throw new BookingError(400, 'Tell the guest why you are cancelling.')
      const property = { id: current.id, name: current.stay.name }
      await cancelBooking(tx, request, property, 'property', now, action.reason)
      return
    }

    // Guest actions: only on the guest's own requests.
    if (actor.role !== 'guest') throw new BookingError(403, 'Only the guest can change this request.')
    if (request.guestId !== actor.userId) throw new BookingError(404, 'Stay request not found.')

    // An acceptance the guest left too long: release it now rather than waiting for the sweep.
    if (request.status === 'accepted' && request.deadline && request.deadline <= now) {
      await lapse(tx, request, now)
      conflict = 'The time to confirm this booking has passed. Send a new request.'
      return
    }

    if (action.type === 'confirm') {
      if (request.status === 'confirmed') return // Already confirmed: return it, book nothing new.
      if (request.status !== 'accepted' || !current || request.acceptedRateCents === null)
        throw new BookingError(409, 'Only an accepted request can be confirmed.')
      const [accepted] = await tx
        .select({ roomTypeId: offers.roomTypeId })
        .from(offers)
        .where(
          and(
            eq(offers.requestRef, request.ref),
            eq(offers.propertyId, current.id),
            eq(offers.outcome, 'accepted'),
          ),
        )
      const totalCents = request.acceptedRateCents * nights.length * request.rooms
      await tx
        .insert(bookings)
        .values({
          requestRef: request.ref,
          guestId: request.guestId,
          propertyId: current.id,
          roomTypeId: accepted.roomTypeId,
          guestName: action.name,
          startDate: request.startDate,
          endDate: request.endDate,
          nights: nights.length,
          rooms: request.rooms,
          rateCents: request.acceptedRateCents,
          totalCents,
        })
        .onConflictDoNothing({ target: bookings.requestRef })
      await tx
        .update(stayRequests)
        .set({ status: 'confirmed', guestName: action.name, deadline: null, updatedAt: now })
        .where(eq(stayRequests.ref, request.ref))
      await addEvent(tx, request.ref, 'confirmed', now)
      await tellProperties(tx, request, 'confirmed', [current.id])
      await tellAdminsOutcome(tx, request, current.stay.name)
      return
    }

    if (action.type === 'cancel' && request.status === 'confirmed' && current) {
      expect(action.provider)
      await cancelBooking(tx, request, { id: current.id, name: current.stay.name }, 'guest', now)
      return
    }

    if (action.type === 'cancel') {
      if (request.status !== 'awaiting_provider' && request.status !== 'accepted')
        throw new BookingError(409, 'This request can no longer be cancelled.')
      expect(action.provider)
      const offer = await pendingOffer(tx, request.ref)
      if (offer) {
        await tx.update(offers).set({ outcome: 'withdrawn', respondedAt: now }).where(eq(offers.id, offer.id))
        effects.cancel.push(offer.id)
      }
      await releaseHolds(tx, request.ref)
      await tx
        .update(stayRequests)
        .set({
          status: 'cancelled',
          deadline: null,
          fallbackPropertyId: null,
          swapRateCents: null,
          updatedAt: now,
        })
        .where(eq(stayRequests.ref, request.ref))
      await addEvent(tx, request.ref, 'cancelled', now)
      await tellProperties(tx, request, 'cancelled', [request.currentPropertyId, request.fallbackPropertyId])
      return
    }

    // Same-price swap: offer an alternate at the accepted rate, keeping the original held meanwhile.
    if (request.status !== 'accepted' || request.swapped || request.acceptedRateCents === null)
      throw new BookingError(409, 'A swap isn’t available for this request.')
    expect(action.provider)
    if (!(await nextCandidate(tx, request, request.acceptedRateCents))) {
      await tx
        .update(stayRequests)
        .set({ swapped: true, updatedAt: now })
        .where(eq(stayRequests.ref, request.ref))
      await addEvent(tx, request.ref, 'swap_unavailable', now)
      return
    }
    const [swapping] = await tx
      .update(stayRequests)
      .set({
        fallbackPropertyId: request.currentPropertyId,
        swapRateCents: request.acceptedRateCents,
        swapped: true,
        updatedAt: now,
      })
      .where(eq(stayRequests.ref, request.ref))
      .returning()
    await addEvent(tx, request.ref, 'swap_requested', now, request.currentPropertyId)
    await tellProperties(tx, request, 'swap_requested', [request.currentPropertyId])
    await sendNextOffer(tx, swapping, now, effects)
  })
  await runEffects(effects)
  if (conflict) throw new BookingError(409, conflict)
}

/**
 * Expires one offer if it is still pending and past its deadline, then moves the request on.
 * Safe to run twice or early: it only acts on a pending, overdue offer.
 */
export async function expireOffer(offerId: string, now = new Date()) {
  const effects: Effects = { schedule: [], cancel: [] }
  const result = await db.transaction(async tx => {
    const [peek] = await tx.select({ ref: offers.requestRef }).from(offers).where(eq(offers.id, offerId))
    if (!peek) return 'missing'
    const request = await lockRequest(tx, peek.ref) // Same lock order as actions: request first.
    const [offer] = await tx.select().from(offers).where(eq(offers.id, offerId)).for('update')
    if (!request || offer.outcome !== 'pending') return 'done'
    if (offer.deadline > now) return 'early'
    await closeOfferAndAdvance(tx, request, offer.id, 'expired', 'expired', now, effects)
    return 'expired'
  })
  await runEffects(effects)
  return result
}

/**
 * Expires every overdue offer, in case a timer was lost, and closes accepted requests whose time to
 * confirm has passed. One failure doesn't stop the rest. Returns how many requests moved on.
 * `guestIds` limits it to those guests' requests, which the tests use to leave other data alone.
 */
export async function sweepExpiredOffers(now = new Date(), guestIds?: string[]) {
  const theirs = guestIds && inArray(stayRequests.guestId, guestIds)
  const overdue = await db
    .select({ id: offers.id })
    .from(offers)
    .innerJoin(stayRequests, eq(stayRequests.ref, offers.requestRef))
    .where(and(eq(offers.outcome, 'pending'), lte(offers.deadline, now), theirs))
  let moved = 0
  for (const { id } of overdue) {
    try {
      if ((await expireOffer(id, now)) === 'expired') moved++
    } catch (error) {
      console.error(`[sweep] offer ${id} failed:`, error)
    }
  }
  const unconfirmed = await db
    .select({ ref: stayRequests.ref })
    .from(stayRequests)
    .where(and(eq(stayRequests.status, 'accepted'), lte(stayRequests.deadline, now), theirs))
  for (const { ref } of unconfirmed) {
    try {
      await db.transaction(async tx => {
        const request = await lockRequest(tx, ref)
        if (request?.status !== 'accepted' || !request.deadline || request.deadline > now) return
        await lapse(tx, request, now)
        moved++
      })
    } catch (error) {
      console.error(`[sweep] request ${ref} failed:`, error)
    }
  }
  return moved
}
