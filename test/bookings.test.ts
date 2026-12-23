/**
 * Integration tests for the booking flow. They run against the database and Redis in .env,
 * creating their own users and properties around Upington (far from the seeded ones) and
 * deleting everything they made afterwards.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, describe, test } from 'node:test'
import { eq, inArray, sql } from 'drizzle-orm'
import type { ManagedProperty, StayDetails, StayRequest } from '../src/shared'
import { createSession, destroyAllSessions } from '../src/auth/sessions'
import { sweepExpiredOffers, expireOffer } from '../src/bookings/service'
import { addDays } from '../src/shared'
import { todayInSouthAfrica } from '../src/bookings/validate'
import { db, pool } from '../src/db/client'
import {
  auditLog,
  bookings,
  offers,
  properties,
  roomHolds,
  roomTypes,
  stayRequests,
  users,
} from '../src/db/schema'
import { createOfferQueue, scheduleOfferExpiry, startOfferWorker } from '../src/jobs/offers'
import { redis } from '../src/redis'
import { buildServer } from '../src/server'

const app = buildServer()
const run = randomUUID().slice(0, 8)
const upington = { latitude: -28.4478, longitude: 21.2561 }
const start = addDays(todayInSouthAfrica(), 10)

type Account = { id: string; cookie: string }
const madeUsers: string[] = []
const madeProperties: string[] = []

async function account(role: 'guest' | 'provider' | 'admin', name = role): Promise<Account> {
  const [user] = await db
    .insert(users)
    .values({ name: `Test ${name}`, email: `${name}.${randomUUID()}@example.test`, role })
    .returning()
  madeUsers.push(user.id)
  return { id: user.id, cookie: await sessionFor(user.id, role) }
}

/** A fresh session for the same account, as a new browser would have. */
async function sessionFor(userId: string, role: 'guest' | 'provider' | 'admin') {
  return 'ntlo_session=' + (await createSession({ userId, role }))
}

/** A verified property near Upington. `offsetKm` sets how far from the town centre it is. */
async function property(owner: Account, name: string, offsetKm: number, rooms = 2, rateRand = 1000) {
  const [created] = await db
    .insert(properties)
    .values({
      ownerId: owner.id,
      name: `${name} ${run}`,
      city: 'Upington',
      type: 'Guesthouse',
      features: ['Parking'],
      latitude: upington.latitude + offsetKm / 111,
      longitude: upington.longitude,
      status: 'verified',
    })
    .returning()
  madeProperties.push(created.id)
  await db.insert(roomTypes).values({
    propertyId: created.id,
    name: 'Double',
    category: 'Comfort',
    capacity: 2,
    count: rooms,
    baseRateCents: rateRand * 100,
    minRateCents: rateRand * 100,
    maxRateCents: rateRand * 100,
  })
  return created.name
}

const details = (overrides: Partial<StayDetails> = {}): StayDetails => ({
  destination: 'Upington',
  ...upington,
  start,
  end: addDays(start, 3),
  guests: 2,
  rooms: 1,
  category: 'Comfort',
  options: ['Parking'],
  distance: 25,
  ...overrides,
})

async function call(method: 'GET' | 'POST' | 'PUT', url: string, who?: Account | string, body?: unknown) {
  const cookie = typeof who === 'string' ? who : who?.cookie
  const response = await app.inject({
    method,
    url,
    headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    payload: body ? JSON.stringify(body) : undefined,
  })
  return { status: response.statusCode, body: response.json(), headers: response.headers }
}

const submit = (guest: Account, stay = details(), key = randomUUID()) =>
  call('POST', '/bookings', guest, { type: 'submit', key, details: stay })
const act = (who: Account, ref: string, action: Record<string, unknown>) =>
  call('POST', `/bookings/${ref}/actions`, who, { ref, ...action })
const list = async (who: Account | string, view: string) =>
  (await call('GET', '/bookings?view=' + view, who)).body.requests as StayRequest[]

/** Expires every pending offer, as if the response window had passed. Each call moves the clock on a day. */
let clock = Date.now()
const passDeadline = () => sweepExpiredOffers(new Date((clock += 24 * 60 * 60 * 1000)), madeUsers)

before(async () => {
  await app.ready()
})

afterEach(async () => {
  if (madeProperties.length) {
    const refs = (
      await db
        .select({ ref: stayRequests.ref })
        .from(stayRequests)
        .where(inArray(stayRequests.guestId, madeUsers.length ? madeUsers : [randomUUID()]))
    ).map(row => row.ref)
    if (refs.length) {
      await db.delete(bookings).where(inArray(bookings.requestRef, refs))
      await db.delete(stayRequests).where(inArray(stayRequests.ref, refs))
    }
    await db.delete(properties).where(inArray(properties.id, madeProperties.splice(0)))
  }
})

after(async () => {
  for (const id of madeUsers) await destroyAllSessions(id)
  if (madeUsers.length) {
    // Requests made without test properties (no match) still need removing before their users.
    await db.delete(stayRequests).where(inArray(stayRequests.guestId, madeUsers))
    await db.delete(auditLog).where(inArray(auditLog.actorId, madeUsers))
    await db.delete(properties).where(inArray(properties.ownerId, madeUsers))
    await db.delete(users).where(inArray(users.id, madeUsers))
  }
  await app.close()
  await Promise.allSettled([pool.end(), redis.quit()])
})

describe('booking flow', () => {
  test('guest submits, provider accepts, guest confirms; fresh sessions see the same', async () => {
    const guest = await account('guest')
    const owner = await account('provider')
    const admin = await account('admin')
    const name = await property(owner, 'Karoo Rest', 2, 2, 1250)

    const submitted = await submit(guest)
    assert.equal(submitted.status, 201)
    assert.equal(submitted.headers['cache-control'], 'no-store')
    const request: StayRequest = submitted.body.request
    assert.match(request.ref, /^NT-[0-9A-F]{8}$/)
    assert.equal(request.status, 'Awaiting provider')
    assert.equal(request.guestId, guest.id)
    assert.equal(request.provider?.name, name)
    assert.equal(request.provider?.rate, 1250)
    assert.ok(request.deadline && request.deadline > Date.now())
    assert.deepEqual(request.tried, [name])

    // The same reference is in the provider's inbox.
    const inbox = await list(owner, 'property')
    assert.deepEqual(
      inbox.map(item => item.ref),
      [request.ref],
    )
    assert.deepEqual(inbox[0].candidates, [], 'providers do not see the shortlist')

    const accepted = await act(owner, request.ref, { type: 'accept', provider: name })
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.request.status, 'Accepted')

    const seen = (await list(guest, 'guest')).find(item => item.ref === request.ref)
    assert.equal(seen?.status, 'Accepted')

    const confirmed = await act(guest, request.ref, { type: 'confirm', name: 'Thandi Test' })
    assert.equal(confirmed.status, 200)
    assert.equal(confirmed.body.request.status, 'Confirmed')
    assert.equal(confirmed.body.request.guestName, 'Thandi Test')

    // Money is worked out on the server from the accepted rate: R1,250 × 3 nights × 1 room.
    const [booking] = await db.select().from(bookings).where(eq(bookings.requestRef, request.ref))
    assert.equal(booking.rateCents, 125000)
    assert.equal(booking.totalCents, 125000 * 3)

    // A repeated confirmation returns the booking and doesn't make another.
    const again = await act(guest, request.ref, { type: 'confirm', name: 'Thandi Test' })
    assert.equal(again.status, 200)
    const count = await db.select().from(bookings).where(eq(bookings.requestRef, request.ref))
    assert.equal(count.length, 1)

    // New browser sessions for both accounts see the confirmed booking.
    const freshGuest = await sessionFor(guest.id, 'guest')
    const freshOwner = await sessionFor(owner.id, 'provider')
    const guestView = (await list(freshGuest, 'guest')).find(item => item.ref === request.ref)
    const ownerView = (await list(freshOwner, 'property')).find(item => item.ref === request.ref)
    assert.equal(guestView?.status, 'Confirmed')
    assert.equal(ownerView?.status, 'Confirmed')
    assert.equal(ownerView?.guestName, 'Thandi Test')
    assert.ok((await list(admin, 'admin')).some(item => item.ref === request.ref))
  })

  test('blocks people who should not see or change a request', async () => {
    const guest = await account('guest')
    const otherGuest = await account('guest')
    const owner = await account('provider')
    const otherOwner = await account('provider')
    const name = await property(owner, 'Orange River Lodge', 3)
    await property(otherOwner, 'Kalahari Inn', 30) // Outside the 25 km limit, so never offered.
    const { body } = await submit(guest)
    const ref = body.request.ref

    assert.equal((await call('GET', '/bookings?view=guest')).status, 401)
    assert.equal((await submit({ id: '', cookie: '' })).status, 401)
    assert.equal((await call('GET', '/bookings?view=property', guest)).status, 403)
    assert.equal((await call('GET', '/bookings?view=admin', owner)).status, 403)
    assert.equal((await call('GET', '/bookings?view=everything', guest)).status, 400)
    assert.equal((await submit(owner)).status, 403, 'providers cannot submit')

    assert.deepEqual(await list(otherGuest, 'guest'), [])
    assert.deepEqual(await list(otherOwner, 'property'), [])
    assert.equal((await act(otherGuest, ref, { type: 'cancel', provider: name })).status, 404)
    assert.equal((await act(otherOwner, ref, { type: 'accept', provider: name })).status, 404)
    assert.equal((await act(guest, ref, { type: 'accept', provider: name })).status, 403)

    // The path and body must name the same request.
    const mismatch = await call('POST', `/bookings/${ref}/actions`, guest, {
      type: 'cancel',
      ref: 'NT-00000000',
      provider: name,
    })
    assert.equal(mismatch.status, 400)

    // Another site can't post with the guest's cookie.
    const foreign = await app.inject({
      method: 'POST',
      url: `/bookings/${ref}/actions`,
      headers: { cookie: guest.cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
      payload: JSON.stringify({ type: 'cancel', ref, provider: name }),
    })
    assert.equal(foreign.statusCode, 403)

    // Can't confirm before a provider accepts.
    assert.equal((await act(guest, ref, { type: 'confirm', name: 'Early Bird' })).status, 409)
  })

  test('rejects stays that break the rules', async () => {
    const guest = await account('guest')
    const owner = await account('provider')
    await property(owner, 'Rule Check Lodge', 2)
    const cases: Partial<StayDetails>[] = [
      { start: addDays(todayInSouthAfrica(), -1), end: addDays(todayInSouthAfrica(), 2) },
      { end: start },
      { end: addDays(start, 31) },
      { guests: 13 },
      { rooms: 3, guests: 2 },
      { category: 'Palace' },
      { options: ['Helipad'] },
      { distance: 7 },
      { destination: 'Atlantis' },
      { latitude: -26.2 },
      { start: '2026-02-30' },
    ]
    for (const overrides of cases) {
      const response = await submit(guest, details(overrides))
      assert.ok([400, 422].includes(response.status), `${JSON.stringify(overrides)} gave ${response.status}`)
    }
    const malformed = await call('POST', '/bookings', guest, {
      type: 'submit',
      key: 'not-a-uuid',
      details: details(),
    })
    assert.equal(malformed.status, 400)
    // Browser-sent shortlists, prices and guest ids are ignored, not trusted.
    const sneaky = await call('POST', '/bookings', guest, {
      type: 'submit',
      key: randomUUID(),
      details: details(),
      guestId: randomUUID(),
      stays: [{ name: 'Fake', rate: 1 }],
    })
    assert.equal(sneaky.status, 201)
    assert.equal(sneaky.body.request.guestId, guest.id)
    assert.equal(sneaky.body.request.provider.rate, 1000)
  })

  test('a replayed submission returns the same request; a reused key with other details is a conflict', async () => {
    const guest = await account('guest')
    const owner = await account('provider')
    await property(owner, 'Replay Guesthouse', 2)
    const key = randomUUID()

    const [first, second] = await Promise.all([submit(guest, details(), key), submit(guest, details(), key)])
    assert.deepEqual([first.status, second.status].sort(), [200, 201])
    assert.equal(first.body.request.ref, second.body.request.ref)
    const third = await submit(guest, details(), key)
    assert.equal(third.status, 200)
    assert.equal(third.body.request.ref, first.body.request.ref)

    const different = await submit(guest, details({ guests: 1 }), key)
    assert.equal(different.status, 409)
    const rows = await db.select().from(stayRequests).where(eq(stayRequests.guestId, guest.id))
    assert.equal(rows.length, 1)
    assert.equal((await db.select().from(offers).where(eq(offers.requestRef, rows[0].ref))).length, 1)
  })

  test('decline and expiry move the request on; a stale response is a conflict', async () => {
    const guest = await account('guest')
    const owners = [await account('provider'), await account('provider'), await account('provider')]
    const names = [
      await property(owners[0], 'Nearest Stay', 1),
      await property(owners[1], 'Middle Stay', 5),
      await property(owners[2], 'Farthest Stay', 9),
    ]
    const { body } = await submit(guest)
    const ref = body.request.ref
    assert.equal(body.request.provider.name, names[0])

    const declined = await act(owners[0], ref, { type: 'decline', provider: names[0] })
    assert.equal(declined.status, 200)
    assert.equal((await list(owners[0], 'property')).length, 0, 'gone from the decliner’s inbox')
    assert.equal((await list(owners[1], 'property'))[0]?.ref, ref)

    // Middle Stay misses the deadline: the request goes to Farthest Stay.
    assert.equal(await passDeadline(), 1)
    assert.equal(await sweepExpiredOffers(new Date(clock), madeUsers), 0, 'expiring again does nothing')
    const guestView = (await list(guest, 'guest'))[0]
    assert.equal(guestView.provider?.name, names[2])
    assert.deepEqual(guestView.tried, names)
    assert.ok(guestView.history.some(event => event.message === `${names[1]} did not respond in time.`))

    // Other providers' names are hidden from the provider history.
    const providerHistory = (await list(owners[2], 'property'))[0].history.map(event => event.message)
    assert.ok(providerHistory.includes('Another provider declined the request.'))
    assert.ok(!providerHistory.some(message => message.includes(names[0])))

    // Middle Stay answers late: a conflict, and nothing changes.
    const late = await act(owners[1], ref, { type: 'accept', provider: names[1] })
    assert.equal(late.status, 409)
    // The guest acting on an old view (expecting Middle Stay) is a conflict too.
    assert.equal((await act(guest, ref, { type: 'cancel', provider: names[1] })).status, 409)

    // Farthest Stay misses its deadline too: no providers left.
    await passDeadline()
    const final = (await list(guest, 'guest'))[0]
    assert.equal(final.status, 'No match')
    assert.equal(final.provider, undefined)
  })

  test('a provider responding after the deadline gets a conflict and the request moves on', async () => {
    const guest = await account('guest')
    const owners = [await account('provider'), await account('provider')]
    const first = await property(owners[0], 'Slow Lodge', 1)
    const second = await property(owners[1], 'Quick Lodge', 4)
    const { body } = await submit(guest)
    await db
      .update(offers)
      .set({ deadline: new Date(Date.now() - 1000) })
      .where(eq(offers.requestRef, body.request.ref))

    const response = await act(owners[0], body.request.ref, { type: 'accept', provider: first })
    assert.equal(response.status, 409)
    const now = (await list(guest, 'guest'))[0]
    assert.equal(now.provider?.name, second)
    assert.equal(now.status, 'Awaiting provider')
  })

  test('the expiry queue expires an offer once, even when the job is scheduled twice', async () => {
    const guest = await account('guest')
    const owners = [await account('provider'), await account('provider')]
    await property(owners[0], 'Queue First', 1)
    const next = await property(owners[1], 'Queue Second', 4)
    const { body } = await submit(guest)
    const [offer] = await db.select().from(offers).where(eq(offers.requestRef, body.request.ref))
    const deadline = new Date(Date.now() + 1000)
    await db.update(offers).set({ deadline }).where(eq(offers.id, offer.id))

    const queueName = 'offer-expiry-test-' + run
    const queue = createOfferQueue(queueName)
    const handled: string[] = []
    const worker = startOfferWorker(
      async ({ offerId }) => handled.push(await expireOffer(offerId)),
      queueName,
    )
    try {
      await scheduleOfferExpiry(queue, offer.id, deadline)
      await scheduleOfferExpiry(queue, offer.id, deadline) // Same job id: not added twice.
      for (let waited = 0; waited < 15000 && !handled.length; waited += 250)
        await new Promise(resolve => setTimeout(resolve, 250))
      assert.deepEqual(handled, ['expired'])
      assert.equal(await expireOffer(offer.id), 'done', 'a late duplicate is harmless')
      assert.equal((await list(guest, 'guest'))[0].provider?.name, next)
    } finally {
      await worker.shutdown()
      await queue.shutdown()
    }
  })

  test('two requests racing for the last room: only one gets it', async () => {
    const guests = [await account('guest'), await account('guest')]
    const owner = await account('provider')
    const backupOwner = await account('provider')
    const name = await property(owner, 'Single Room Inn', 1, 1)
    const backup = await property(backupOwner, 'Backup Inn', 6, 1)
    const refs = [(await submit(guests[0])).body.request.ref, (await submit(guests[1])).body.request.ref]
    // Both were offered the nearest property, since an offer doesn't take a room.
    assert.equal((await list(owner, 'property')).length, 2)

    const results = await Promise.all(refs.map(ref => act(owner, ref, { type: 'accept', provider: name })))
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409])

    const nights = await db
      .select({ night: roomHolds.night, rooms: sql<number>`sum(${roomHolds.rooms})::int` })
      .from(roomHolds)
      .where(inArray(roomHolds.requestRef, refs))
      .groupBy(roomHolds.night, roomHolds.propertyId)
    assert.ok(
      nights.every(row => Number(row.rooms) <= 1),
      'never more than one room held per property and night',
    )

    // The loser went on to the backup property.
    const loser = refs[results.findIndex(r => r.status === 409)]
    const loserView = (await list(guests[refs.indexOf(loser)], 'guest'))[0]
    assert.equal(loserView.provider?.name, backup)

    // A retried accept for the winner doesn't take a second hold.
    const winner = refs[results.findIndex(r => r.status === 200)]
    const retry = await Promise.all([
      act(owner, winner, { type: 'accept', provider: name }),
      act(owner, winner, { type: 'accept', provider: name }),
    ])
    assert.deepEqual(
      retry.map(r => r.status),
      [200, 200],
    )
    const held = await db.select().from(roomHolds).where(eq(roomHolds.requestRef, winner))
    assert.equal(held.length, 3)
  })

  test('same-price swap: the alternate takes over, or the original is kept', async () => {
    const guest = await account('guest')
    const owners = [await account('provider'), await account('provider'), await account('provider')]
    const original = await property(owners[0], 'Swap Original', 1, 2, 900)
    const alternate = await property(owners[1], 'Swap Alternate', 3, 2, 900)
    await property(owners[2], 'Swap Pricier', 5, 2, 1500) // Different price: never offered in a swap.

    // First request: the alternate accepts.
    let ref = (await submit(guest)).body.request.ref
    await act(owners[0], ref, { type: 'accept', provider: original })
    const swapping = await act(guest, ref, { type: 'swap', provider: original })
    assert.equal(swapping.status, 200)
    assert.equal(swapping.body.request.provider.name, alternate)
    assert.equal(swapping.body.request.fallback.name, original)
    assert.equal(swapping.body.request.swapped, true)
    // The original provider still sees its accepted booking, without the alternate's name.
    const originalView = (await list(owners[0], 'property')).find(item => item.ref === ref)
    assert.equal(originalView?.status, 'Accepted')
    assert.equal(originalView?.provider?.name, original)
    await act(owners[1], ref, { type: 'accept', provider: alternate })
    let view = (await list(guest, 'guest')).find(item => item.ref === ref)!
    assert.equal(view.provider?.name, alternate)
    assert.equal(view.fallback, undefined)
    const holders = await db
      .selectDistinct({ id: roomHolds.propertyId })
      .from(roomHolds)
      .where(eq(roomHolds.requestRef, ref))
    assert.equal(holders.length, 1, 'the original property’s rooms were given back')
    assert.equal((await act(guest, ref, { type: 'swap', provider: alternate })).status, 409, 'one swap only')

    // Second request: the alternate doesn't answer, so the original is kept.
    ref = (await submit(guest, details(), randomUUID())).body.request.ref
    await act(owners[0], ref, { type: 'accept', provider: original })
    await act(guest, ref, { type: 'swap', provider: original })
    await passDeadline()
    view = (await list(guest, 'guest')).find(item => item.ref === ref)!
    assert.equal(view.status, 'Accepted')
    assert.equal(view.provider?.name, original)
    assert.ok(view.history.some(event => event.message.includes('original match was kept')))
    assert.equal((await act(guest, ref, { type: 'confirm', name: 'Swap Guest' })).status, 200)
    const [booking] = await db.select().from(bookings).where(eq(bookings.requestRef, ref))
    assert.equal(booking.totalCents, 90000 * 3)
  })

  test('cancelling gives the rooms back', async () => {
    const guest = await account('guest')
    const owner = await account('provider')
    const name = await property(owner, 'Cancel Cottage', 2, 1)
    const ref = (await submit(guest)).body.request.ref
    await act(owner, ref, { type: 'accept', provider: name })
    assert.ok((await db.select().from(roomHolds).where(eq(roomHolds.requestRef, ref))).length > 0)
    const cancelled = await act(guest, ref, { type: 'cancel', provider: name })
    assert.equal(cancelled.body.request.status, 'Cancelled')
    assert.equal((await db.select().from(roomHolds).where(eq(roomHolds.requestRef, ref))).length, 0)
    assert.equal((await act(guest, ref, { type: 'cancel', provider: name })).status, 409)

    // The freed room can be taken by the next guest.
    const next = await account('guest')
    const nextRef = (await submit(next)).body.request.ref
    assert.equal((await act(owner, nextRef, { type: 'accept', provider: name })).status, 200)
  })

  test('a request is matched, priced and limited by rooms of its own category', async () => {
    const guest = await account('guest')
    const owner = await account('provider')
    const name = await property(owner, 'Two Room Types', 1, 1, 950) // One Comfort room.
    const id = madeProperties.at(-1)!
    const money = { baseRateCents: 75000, minRateCents: 75000, maxRateCents: 75000 }
    await db
      .insert(roomTypes)
      .values({ propertyId: id, name: 'Studio', category: 'Basic', capacity: 2, count: 3, ...money })

    const comfort = (await submit(guest)).body.request
    assert.equal(comfort.provider.rate, 950, 'priced from the Comfort room, not the cheaper Basic one')
    assert.equal(comfort.room, 'Double')
    assert.equal((await act(owner, comfort.ref, { type: 'accept', provider: name })).status, 200)
    const second = (await submit(guest)).body.request
    assert.equal(second.status, 'No match', 'the Basic rooms don’t count as Comfort space')
    const basic = (await submit(guest, details({ category: 'Basic' }))).body.request
    assert.equal(basic.provider.rate, 750)
    assert.equal(basic.room, 'Studio')
    assert.equal((await submit(guest, details({ category: 'Premium' }))).body.request.status, 'No match')

    await act(guest, comfort.ref, { type: 'confirm', name: 'Room Guest' })
    const [booking] = await db.select().from(bookings).where(eq(bookings.requestRef, comfort.ref))
    assert.equal(booking.totalCents, 95000 * 3)
  })

  test('an acceptance the guest doesn’t confirm in time releases the rooms', async () => {
    const guest = await account('guest')
    const owner = await account('provider')
    const name = await property(owner, 'Patient Lodge', 1, 1)
    const ref = (await submit(guest)).body.request.ref
    const accepted = (await act(owner, ref, { type: 'accept', provider: name })).body.request
    assert.ok(accepted.deadline > Date.now(), 'the guest is given a time to confirm by')
    await passDeadline()
    await passDeadline()
    const lapsed = (await list(guest, 'guest'))[0]
    assert.equal(lapsed.status, 'Expired')
    assert.equal((await db.select().from(roomHolds).where(eq(roomHolds.requestRef, ref))).length, 0)
    assert.equal((await act(guest, ref, { type: 'confirm', name: 'Too Late' })).status, 409)

    // Confirming late is refused even before the sweep has run.
    const next = (await submit(guest)).body.request.ref
    await act(owner, next, { type: 'accept', provider: name })
    await db
      .update(stayRequests)
      .set({ deadline: new Date(Date.now() - 1000) })
      .where(eq(stayRequests.ref, next))
    assert.equal((await act(guest, next, { type: 'confirm', name: 'Too Late' })).status, 409)
    assert.equal((await db.select().from(bookings).where(eq(bookings.requestRef, next))).length, 0)
    assert.equal((await list(guest, 'guest'))[0].status, 'Expired')
  })

  test('a registered property takes bookings once reviewed, and blocked dates close it', async () => {
    const guest = await account('guest')
    const owner = await account('provider')
    const stranger = await account('provider')
    const admin = await account('admin')
    const body = { name: `New Place ${run}`, city: 'upington', type: 'Lodge', features: ['Parking'] }
    const room = {
      name: 'Suite',
      category: 'Comfort',
      capacity: 2,
      count: 1,
      rate: 800,
      minimum: 700,
      maximum: 900,
    }

    assert.equal((await call('POST', '/properties', guest, body)).status, 403)
    assert.equal((await call('GET', '/properties')).status, 401)
    assert.equal((await call('POST', '/properties', owner, { ...body, city: 'Atlantis' })).status, 400)
    const created = await call('POST', '/properties', owner, body)
    assert.equal(created.status, 201)
    const place = created.body.property as ManagedProperty
    madeProperties.push(place.id)
    assert.equal(place.status, 'Pending')
    assert.equal(place.city, 'Upington')
    const again = await call('POST', '/properties', stranger, { ...body, name: body.name.toUpperCase() })
    assert.equal(again.status, 409)

    const url = '/properties/' + place.id
    assert.equal((await call('POST', url + '/rooms', stranger, room)).status, 404)
    assert.equal((await call('POST', url + '/rooms', owner, { ...room, rate: 950 })).status, 400)
    const added = await call('POST', url + '/rooms', owner, room)
    assert.equal(added.status, 201)
    const roomId = added.body.property.rooms[0].id

    // Not offered until an admin has verified it.
    assert.equal((await submit(guest)).body.request.status, 'No match')
    assert.equal((await call('POST', url + '/decision', owner, { status: 'Verified' })).status, 403)
    assert.equal((await call('POST', url + '/decision', admin, { status: 'Rejected' })).status, 400)
    const asked = { status: 'More information requested', reason: 'Which road is it on?' }
    assert.equal((await call('POST', url + '/decision', admin, asked)).status, 200)
    const mine = (await call('GET', '/properties', owner)).body.properties as ManagedProperty[]
    assert.equal(mine[0].note, asked.reason)
    const edited = await call('PUT', url, owner, { ...body, description: 'On Main Road.' })
    assert.equal(edited.body.property.status, 'Pending')
    assert.equal((await call('POST', url + '/decision', admin, { status: 'Verified' })).status, 200)
    assert.equal((await call('POST', url + '/decision', admin, { status: 'Verified' })).status, 409)
    assert.equal((await call('PUT', url, owner, body)).status, 409, 'live details can’t skip review')
    const audit = (await call('GET', '/properties/audit', admin)).body.entries
    assert.equal(audit[0].property, body.name)

    // A block closes the date for new requests, and for an offer that is already out.
    const blocks = `${url}/rooms/${roomId}/blocks`
    const night = addDays(start, 1)
    const offered = (await submit(guest)).body.request
    assert.equal(offered.provider.name, body.name)
    assert.equal((await call('PUT', blocks, stranger, { date: night, blocked: true })).status, 404)
    const blocked = await call('PUT', blocks, owner, { date: night, blocked: true })
    assert.deepEqual(blocked.body.property.rooms[0].blocked, [night])
    assert.equal((await act(owner, offered.ref, { type: 'accept', provider: body.name })).status, 409)
    assert.equal((await submit(guest)).body.request.status, 'No match')
    await call('PUT', blocks, owner, { date: night, blocked: false })
    const reopened = (await submit(guest)).body.request
    assert.equal((await act(owner, reopened.ref, { type: 'accept', provider: body.name })).status, 200)
    const after = (await call('GET', '/properties', owner)).body.properties as ManagedProperty[]
    assert.equal(after[0].rooms[0].taken[night], 1)
    assert.deepEqual((await call('GET', '/properties', stranger)).body.properties, [])
  })
})
