/**
 * Integration tests for the booking flow. They run against the database and Redis in .env,
 * creating their own users and properties around Upington (far from the seeded ones) and
 * deleting everything they made afterwards.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import { after, afterEach, before, describe, test } from 'node:test'
import { eq, inArray } from 'drizzle-orm'
import sharp from 'sharp'
import type { ManagedProperty, StayDetails, StayRequest, WorkspaceNotification } from '../src/shared'
import { createSession, destroyAllSessions } from '../src/auth/sessions'
import { sweepExpiredOffers, expireOffer } from '../src/bookings/service'
import { addDays, findPlace, places, suggestPlaces } from '../src/shared'
import { todayInSouthAfrica } from '../src/bookings/validate'
import { db, pool } from '../src/db/client'
import {
  auditLog,
  bookings,
  offers,
  properties,
  roomHolds,
  roomTypes,
  roomUnits,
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
  await roomType(created.id, 'Double', 'Comfort', rooms, rateRand)
  return created.name
}

/** Adds a room type whose rooms are numbered from 101, or from `first`. */
async function roomType(
  propertyId: string,
  name: string,
  category: string,
  count: number,
  rateRand: number,
  first = 101,
) {
  const cents = rateRand * 100
  const [type] = await db
    .insert(roomTypes)
    .values({
      propertyId,
      name,
      category,
      capacity: 2,
      baseRateCents: cents,
      minRateCents: cents,
      maxRateCents: cents,
    })
    .returning()
  await db.insert(roomUnits).values(
    Array.from({ length: count }, (_, i) => ({
      propertyId,
      roomTypeId: type.id,
      number: String(first + i),
    })),
  )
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

async function call(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  who?: Account | string,
  body?: unknown,
) {
  const cookie = typeof who === 'string' ? who : who?.cookie
  const response = await app.inject({
    method,
    url,
    headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    payload: body ? JSON.stringify(body) : undefined,
  })
  return { status: response.statusCode, body: response.json(), headers: response.headers }
}

/** Uploads a file the way the web app does: one photo as the request body. */
async function upload(who: Account, propertyId: string, file: Buffer, room?: string, type = 'image/jpeg') {
  const response = await app.inject({
    method: 'POST',
    url: `/properties/${propertyId}/photos` + (room ? '?room=' + room : ''),
    headers: { cookie: who.cookie, 'content-type': type },
    payload: file,
  })
  return { status: response.statusCode, body: response.json() }
}
const picture = (width = 1000, height = 700) =>
  sharp({ create: { width, height, channels: 3, background: '#7a9' } })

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
  await rm(process.env.PHOTO_DIR!, { recursive: true, force: true })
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

    const taken = await db.select().from(roomHolds).where(inArray(roomHolds.requestRef, refs))
    assert.equal(taken.length, 3, 'one room for three nights, held once')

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
    await roomType(id, 'Studio', 'Basic', 3, 750, 201)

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
      units: [{ number: '7' }],
      rate: 800,
      minimum: 700,
      maximum: 900,
    }

    assert.equal((await call('POST', '/properties', guest, body)).status, 403)
    assert.equal((await call('GET', '/properties')).status, 401)
    assert.equal((await call('POST', '/properties', owner, { ...body, city: 'Not A Real Town' })).status, 400)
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
    const unitIds = [added.body.property.rooms[0].units[0].id]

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
    const unseen = await call('POST', url + '/decision', admin, { status: 'Verified' })
    assert.equal(unseen.status, 409, 'nothing is approved without a photo')
    assert.equal((await upload(owner, place.id, await picture().jpeg().toBuffer())).status, 201)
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
    assert.equal(
      (await call('PUT', blocks, stranger, { unitIds, from: night, to: night, blocked: true })).status,
      404,
    )
    const blocked = await call('PUT', blocks, owner, { unitIds, from: night, to: night, blocked: true })
    assert.deepEqual(blocked.body.property.rooms[0].units[0].blocked, [night])
    assert.equal((await act(owner, offered.ref, { type: 'accept', provider: body.name })).status, 409)
    assert.equal((await submit(guest)).body.request.status, 'No match')
    await call('PUT', blocks, owner, { unitIds, from: night, to: night, blocked: false })
    const reopened = (await submit(guest)).body.request
    assert.equal((await act(owner, reopened.ref, { type: 'accept', provider: body.name })).status, 200)
    const after = (await call('GET', '/properties', owner)).body.properties as ManagedProperty[]
    assert.ok(after[0].rooms[0].units[0].stays[0].nights.includes(night))
    assert.deepEqual((await call('GET', '/properties', stranger)).body.properties, [])
  })

  /** A verified property, with ways to book it and look at its rooms. */
  async function hotel(rooms: number) {
    const guest = await account('guest')
    const owner = await account('provider')
    const name = await property(owner, 'Numbered Rooms', 1, rooms)
    const url = '/properties/' + madeProperties.at(-1)
    const look = async () =>
      ((await call('GET', '/properties', owner)).body.properties as ManagedProperty[])[0].rooms[0]
    const book = async (from: number, nights: number, count = 1) => {
      const dates = { start: addDays(start, from), end: addDays(start, from + nights) }
      const { ref } = (await submit(guest, details({ ...dates, rooms: count, guests: 2 }))).body.request
      const accepted = await act(owner, ref, { type: 'accept', provider: name })
      return { ref: ref as string, status: accepted.status, view: accepted.body.request as StayRequest }
    }
    const unit = async (number: string) => (await look()).units.find(item => item.number === number)!
    const guestSees = async (ref: string) => (await list(guest, 'guest')).find(item => item.ref === ref)!
    return { guest, owner, name, url, look, book, unit, guestSees }
  }

  test('a guest gets a numbered room, which nobody else can have on those nights', async () => {
    const { guest, book, unit, guestSees } = await hotel(2)
    const first = await book(0, 3)
    assert.deepEqual(first.view.roomNumbers, ['101'], 'the property sees the room as soon as it accepts')
    assert.equal((await guestSees(first.ref)).roomNumbers, undefined, 'the guest sees it after confirming')
    const confirmed = await act(guest, first.ref, { type: 'confirm', name: 'Room Guest' })
    assert.deepEqual(confirmed.body.request.roomNumbers, ['101'])
    const [stay] = (await unit('101')).stays
    assert.equal(stay.guestName, 'Room Guest')
    assert.deepEqual(
      stay.nights,
      [0, 1, 2].map(day => addDays(start, day)),
    )

    assert.deepEqual((await book(1, 1)).view.roomNumbers, ['102'], 'an overlapping stay gets the other room')
    const late = await submit(guest, details({ start: addDays(start, 1), end: addDays(start, 2) }))
    assert.equal(late.body.request.status, 'No match', 'both rooms are taken that night')
    assert.deepEqual((await book(3, 2)).view.roomNumbers, ['101'], 'free again on check-out day')
    assert.deepEqual((await book(10, 2, 2)).view.roomNumbers, ['101', '102'], 'two rooms, two numbers')

    // Even a mistake in the code couldn't give the room away twice.
    const [held] = await db.select().from(roomHolds).where(eq(roomHolds.requestRef, first.ref))
    const [other] = await db.select().from(stayRequests).where(eq(stayRequests.guestId, guest.id)).limit(1)
    await assert.rejects(db.insert(roomHolds).values({ ...held, requestRef: other.ref }))
  })

  test('a stay is only accepted when one room is free for all of it', async () => {
    const { guest, url, owner, look, book } = await hotel(2)
    const [one, two] = (await look()).units
    const blocks = `${url}/rooms/${(await look()).id}/blocks`
    const close = (unitId: string, day: number) =>
      call('PUT', blocks, owner, {
        unitIds: [unitId],
        from: addDays(start, day),
        to: addDays(start, day),
        blocked: true,
      })
    await close(one.id, 0)
    await close(two.id, 1)
    const across = await submit(guest, details({ end: addDays(start, 2) }))
    assert.equal(across.body.request.status, 'No match', 'one room is free each night, but not the same one')
    assert.deepEqual((await book(0, 1)).view.roomNumbers, ['102'])
    assert.deepEqual((await book(1, 1)).view.roomNumbers, ['101'])
  })

  test('a provider can move a guest to another free room, and the guest is told', async () => {
    const { guest, owner, url, book, unit, guestSees } = await hotel(3)
    const stranger = await account('provider')
    const stay = await book(0, 3)
    const other = await book(2, 2)
    assert.deepEqual(other.view.roomNumbers, ['102'])
    const [a, b, c] = [await unit('101'), await unit('102'), await unit('103')]
    const move = (who: Account, from: string, to: string) =>
      call('PUT', `${url}/stays/${stay.ref}/room`, who, { from, to })

    assert.equal((await move(stranger, a.id, c.id)).status, 404)
    assert.equal((await move(guest, a.id, c.id)).status, 403)
    assert.equal((await move(owner, a.id, b.id)).status, 409, '102 is taken on the last night')
    assert.equal((await move(owner, c.id, b.id)).status, 409, 'the guest isn’t in 103')
    assert.equal((await move(owner, a.id, c.id)).status, 200)
    assert.equal((await unit('101')).stays.length, 0)
    await act(guest, stay.ref, { type: 'confirm', name: 'Moving Guest' })
    let view = await guestSees(stay.ref)
    assert.deepEqual(view.roomNumbers, ['103'])
    assert.ok(!view.history.some(event => event.message.includes('Room changed')), 'moved before confirming')
    assert.equal((await move(owner, c.id, a.id)).status, 200)
    view = await guestSees(stay.ref)
    assert.deepEqual(view.roomNumbers, ['101'])
    assert.equal(view.history.at(-1)?.message, 'Room changed from 103 to 101.')
  })

  test('rooms can be renumbered, added and closed, but not removed or closed under a guest', async () => {
    const { owner, url, look, book, unit } = await hotel(2)
    const type = await look()
    const [one, two] = type.units
    const save = (units: { id?: string; number: string }[]) =>
      call('PUT', `${url}/rooms/${type.id}`, owner, {
        name: type.name,
        category: type.category,
        capacity: type.capacity,
        rate: type.rate,
        minimum: type.minimum,
        maximum: type.maximum,
        units,
      })
    const { ref } = await book(0, 2)

    const traded = await save([
      { id: one.id, number: '102' },
      { id: two.id, number: '101' },
    ])
    assert.equal(traded.status, 200, 'two rooms can trade numbers')
    assert.equal((await unit('102')).stays[0].ref, ref, 'the guest stays in the same room')
    assert.equal((await save([{ id: two.id, number: '101' }])).status, 409, 'the other room has a guest')
    assert.equal((await save([{ number: '5' }, { number: '5' }])).status, 400)
    assert.equal((await save([])).status, 400)
    assert.equal((await save([{ id: randomUUID(), number: '9' }])).status, 409)
    const grown = await save([{ id: one.id, number: '102' }, { number: '10' }, { number: '9' }])
    assert.deepEqual(
      grown.body.property.rooms[0].units.map((item: { number: string }) => item.number),
      ['9', '10', '102'],
    )
    // The number of a removed room can be used again, but not one that is in use for another room type.
    await roomType(url.split('/').at(-1)!, 'Studio', 'Basic', 1, 500, 101)
    const clash = await save([{ id: one.id, number: '101' }])
    assert.equal(clash.status, 409)
    assert.match(clash.body.error, /already used for Studio/)

    // Closing for a while skips the nights a guest has.
    const blocks = `${url}/rooms/${type.id}/blocks`
    const closing = { unitIds: [one.id], from: start, blocked: true }
    assert.equal((await call('PUT', blocks, owner, { ...closing, to: addDays(start, 1) })).status, 409)
    assert.equal((await call('PUT', blocks, owner, { ...closing, to: addDays(start, 3) })).status, 200)
    assert.deepEqual((await unit('102')).blocked, [addDays(start, 2), addDays(start, 3)])
    assert.equal((await call('PUT', blocks, owner, { ...closing, to: addDays(start, -1) })).status, 400)
  })

  test('a provider adds, orders and removes photos, and guests see them', async () => {
    const { guest, owner, url, look } = await hotel(1)
    const id = url.split('/').at(-1)!
    const admin = await account('admin')
    const stranger = await account('provider')
    const room = await look()
    // A phone photo: held sideways, with the place it was taken hidden inside.
    const phone = await picture(2400, 1800)
      .withExif({ IFD3: { GPSLatitudeRef: 'S', GPSLatitude: '25/1 44/1 0/1' } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer()
    assert.ok((await sharp(phone).metadata()).exif)

    assert.equal((await upload(stranger, id, phone)).status, 404)
    assert.equal((await upload(guest, id, phone)).status, 403)
    assert.equal((await upload(admin, id, phone)).status, 403)
    assert.equal((await upload({ id: '', cookie: '' }, id, phone)).status, 401)
    const first = await upload(owner, id, phone)
    assert.equal(first.status, 201)
    const url1 = first.body.property.photos[0].url as string
    const served = await app.inject({ url: url1 })
    assert.equal(served.headers['content-type'], 'image/webp')
    const info = await sharp(served.rawPayload).metadata()
    assert.deepEqual([info.width, info.height], [1200, 1600], 'shrunk and turned upright')
    assert.equal(info.exif, undefined, 'the hidden location is gone')
    const small = await app.inject({ url: url1.replace('.webp', '-small.webp') })
    assert.equal((await sharp(small.rawPayload).metadata()).height, 640)

    const png = await picture().png().toBuffer()
    await upload(owner, id, png, undefined, 'image/png')
    const inRoom = await upload(owner, id, await picture().webp().toBuffer(), room.id, 'image/webp')
    assert.equal(inRoom.body.property.rooms[0].photos.length, 1)
    const [a, b] = inRoom.body.property.photos as { id: string; url: string }[]
    const reorder = (photoIds: string[]) =>
      call('PUT', url + '/photos/order', owner, { roomId: null, photoIds })
    assert.equal((await reorder([b.id])).status, 409, 'the whole list is needed')
    assert.equal((await reorder([b.id, a.id])).status, 200)

    const offered = (await submit(guest)).body.request as StayRequest
    assert.equal(offered.provider?.image, b.url, 'the first photo is the main one')
    assert.deepEqual(offered.provider?.photos, [b.url, a.url])
    assert.equal(offered.provider?.roomTypes[0].photos.length, 1)

    // Removing: not by others, not the last one while guests can see the property, and the file goes too.
    const remove = (who: Account, photo: string) => call('DELETE', `${url}/photos/${photo}`, who)
    assert.equal((await remove(stranger, a.id)).status, 404)
    assert.equal((await remove(guest, a.id)).status, 403)
    assert.equal((await remove(owner, a.id)).status, 200)
    assert.equal((await app.inject({ url: a.url })).statusCode, 404)
    assert.equal((await remove(owner, b.id)).status, 409)
    assert.equal((await remove(admin, b.id)).status, 200)
    const audit = (await call('GET', '/properties/audit', admin)).body.entries
    assert.equal(audit[0].status, 'Photo removed')
  })

  /** Someone's notifications about this run's properties and requests, oldest first. */
  const told = async (who: Account) =>
    ((await call('GET', '/notifications', who)).body.notifications as WorkspaceNotification[]).reverse()

  test('a property is told about each step of a request, and an admin about bookings', async () => {
    const guest = await account('guest')
    const admin = await account('admin')
    const [near, far] = [await account('provider'), await account('provider')]
    const nearName = await property(near, 'Near', 1)
    const farName = await property(far, 'Far', 5)

    const { ref } = (await submit(guest)).body.request as StayRequest
    const [first] = await told(near)
    assert.match(
      first.message,
      new RegExp(`^New stay request for ${nearName}: .* Respond by \\d\\d:\\d\\d\\.$`),
    )
    assert.deepEqual([first.page, first.read], ['request/' + ref, false])
    assert.deepEqual(await told(far), [], 'nobody else hears about it')

    await passDeadline()
    assert.match((await told(near))[1].message, /^You missed a stay request/)
    assert.match((await told(far))[0].message, /^New stay request/)
    await act(far, ref, { type: 'accept', provider: farName })
    await act(guest, ref, { type: 'confirm', name: 'Thandi' })
    assert.match((await told(far))[1].message, /^The guest confirmed their booking/)
    const booked = (await told(admin)).filter(item => item.page === 'request/' + ref)
    assert.equal(booked.length, 1)
    assert.match(booked[0].message, new RegExp('^New booking at ' + farName))
    assert.deepEqual(await told(guest), [])

    // Nobody can take the next one: both properties decline, and only the admin is told how it ended.
    const next = ((await submit(guest)).body.request as StayRequest).ref
    await act(near, next, { type: 'decline', provider: nearName })
    await act(far, next, { type: 'decline', provider: farName })
    assert.equal((await told(near)).length, 3)
    const ended = (await told(admin)).filter(item => item.page === 'request/' + next)
    assert.match(ended[0].message, /^No property could take a request in Upington/)
  })

  test('a property is told when the guest cancels, runs out of time or swaps to another', async () => {
    const guest = await account('guest')
    const [near, far] = [await account('provider'), await account('provider')]
    const nearName = await property(near, 'Near', 1)
    const farName = await property(far, 'Far', 5)
    const last = async (who: Account) => (await told(who)).at(-1)!.message
    const accepted = async () => {
      const { ref } = (await submit(guest)).body.request as StayRequest
      await act(near, ref, { type: 'accept', provider: nearName })
      return ref
    }

    await act(guest, await accepted(), { type: 'cancel', provider: nearName })
    assert.match(await last(near), /^The guest cancelled/)

    await accepted()
    await passDeadline()
    assert.match(await last(near), /did not confirm their stay .* in time/)

    const kept = await accepted()
    await act(guest, kept, { type: 'swap', provider: nearName })
    assert.match(await last(near), /^A guest is looking for another property/)
    await act(far, kept, { type: 'decline', provider: farName })
    assert.match(await last(near), /^The guest is staying with/)

    const swapped = await accepted()
    await act(guest, swapped, { type: 'swap', provider: nearName })
    await act(far, swapped, { type: 'accept', provider: farName })
    assert.match(await last(near), /^The guest chose another property/)
  })

  test('a guest or property can cancel a confirmed booking until the day before check-in', async () => {
    const guest = await account('guest')
    const other = await account('guest')
    const stranger = await account('provider')
    const owner = await account('provider')
    const admin = await account('admin')
    const name = await property(owner, 'Only', 1, 1)
    const book = async (who: Account, stay = details()) => {
      const { ref } = (await submit(who, stay)).body.request as StayRequest
      await act(owner, ref, { type: 'accept', provider: name })
      assert.equal((await act(who, ref, { type: 'confirm', name: 'Thandi' })).status, 200)
      return ref
    }
    const cancel = (who: Account, ref: string, reason?: string) =>
      act(who, ref, { type: 'cancel', provider: name, ...(reason === undefined ? {} : { reason }) })

    // The guest cancels: the only room is free again, and the property and admin are told.
    const first = await book(guest)
    assert.equal((await cancel(other, first)).status, 404)
    assert.equal((await cancel(stranger, first, 'Mine now')).status, 404)
    const gone = await cancel(guest, first)
    assert.equal(gone.status, 200)
    assert.equal(gone.body.request.status, 'Cancelled')
    assert.deepEqual(gone.body.request.cancellation, { by: 'guest' })
    assert.equal((await cancel(guest, first)).status, 409, 'only once')
    assert.match((await told(owner)).at(-1)!.message, /^The guest cancelled their booking/)
    const heard = (await told(admin)).filter(item => item.page === 'request/' + first)
    assert.match(heard.at(-1)!.message, /^A guest cancelled their booking/)
    const [booking] = await db.select().from(bookings).where(eq(bookings.requestRef, first))
    assert.equal(booking.status, 'cancelled')
    assert.equal((await db.select().from(roomHolds).where(eq(roomHolds.requestRef, first))).length, 0)

    // Someone else books the same nights. The property must give a reason, which the guest sees.
    const second = await book(other)
    assert.equal((await cancel(owner, second)).status, 400)
    assert.equal((await cancel(owner, second, '  ')).status, 400)
    assert.equal((await cancel(owner, second, 'Burst pipe in the room.')).status, 200)
    const [seen] = await list(other, 'guest')
    assert.deepEqual(seen.cancellation, { by: 'property', reason: 'Burst pipe in the room.' })
    assert.equal(seen.provider?.name, name)
    assert.match(seen.history.at(-1)!.message, /cancelled the booking\. Reason: Burst pipe in the room\.$/)

    // Too late on the check-in day, for both of them.
    const today = todayInSouthAfrica()
    const last = await book(guest, details({ start: today, end: addDays(today, 1) }))
    assert.equal((await cancel(guest, last)).status, 409)
    assert.equal((await cancel(owner, last, 'Too late')).status, 409)
    // The day before is fine.
    const tomorrow = await book(other, details({ start: addDays(today, 1), end: addDays(today, 2) }))
    assert.equal((await cancel(other, tomorrow)).status, 200)
  })

  test('a property sees the phone number of a guest only while their booking is confirmed', async () => {
    const guest = await account('guest')
    const owner = await account('provider')
    const stranger = await account('provider')
    const admin = await account('admin')
    const name = await property(owner, 'Call', 1, 1)
    const save = (phone: unknown, who?: Account) => call('PUT', '/auth/me', who, { phone })

    assert.equal((await save('082 123 4567')).status, 401)
    for (const wrong of ['12345', 'call me', '082 123 45678', '+27 082 123 4567', 5])
      assert.equal((await save(wrong, guest)).status, 400, String(wrong))
    assert.equal((await save('+44 20 7946 0000', guest)).body.user.phone, '+442079460000')
    assert.equal((await save('(082) 123-4567', guest)).body.user.phone, '+27821234567')

    const { ref } = (await submit(guest)).body.request as StayRequest
    const phoneFor = async (who: Account, view: 'guest' | 'property' | 'admin') =>
      (await list(who, view)).find(item => item.ref === ref)?.guestPhone
    assert.equal(await phoneFor(owner, 'property'), undefined, 'not while requested')
    await act(owner, ref, { type: 'accept', provider: name })
    assert.equal(await phoneFor(owner, 'property'), undefined, 'not before the guest confirms')
    await act(guest, ref, { type: 'confirm', name: 'Thandi' })
    assert.equal(await phoneFor(owner, 'property'), '+27821234567')
    assert.equal(await phoneFor(stranger, 'property'), undefined)
    assert.equal(await phoneFor(admin, 'admin'), undefined)

    // Once the stay is over it is hidden again.
    const past = { startDate: addDays(todayInSouthAfrica(), -4), endDate: addDays(todayInSouthAfrica(), -1) }
    await db.update(stayRequests).set(past).where(eq(stayRequests.ref, ref))
    assert.equal(await phoneFor(owner, 'property'), undefined, 'not after check-out')
    await db
      .update(stayRequests)
      .set({ startDate: start, endDate: addDays(start, 3) })
      .where(eq(stayRequests.ref, ref))
    await act(guest, ref, { type: 'cancel', provider: name })
    assert.equal(await phoneFor(owner, 'property'), undefined, 'not after cancelling')

    assert.equal((await save('', guest)).body.user.phone, null)
  })

  test('visitors are told apart behind a proxy, and cannot fake their address', async () => {
    const ip = async (proxies: number) => {
      const server = buildServer({ proxies })
      server.get('/ip', async request => ({ ip: request.ip }))
      const response = await server.inject({
        url: '/ip',
        headers: { 'x-forwarded-for': '1.1.1.1, 203.0.113.7' },
      })
      await server.close()
      return response.json().ip
    }
    assert.equal(await ip(0), '127.0.0.1', 'the header is ignored when reached directly')
    assert.equal(await ip(1), '203.0.113.7', 'only the address our proxy added counts')
  })

  test('admins hear about new properties, owners about decisions, and each reads their own', async () => {
    const admin = await account('admin')
    const owner = await account('provider')
    const name = `Told Place ${run}`
    const body = { name, city: 'Upington', type: 'Lodge', features: [] }
    const { id } = (await call('POST', '/properties', owner, body)).body.property as ManagedProperty
    madeProperties.push(id)
    const about = async (who: Account) => (await told(who)).filter(item => item.message.includes(name))

    await upload(owner, id, await picture().jpeg().toBuffer())
    await call('PUT', '/properties/' + id, owner, body) // Still pending: nothing new to say.
    const decide = (status: string, reason = '') =>
      call('POST', `/properties/${id}/decision`, admin, { status, reason })
    await decide('Rejected', 'Wrong address.')
    await call('PUT', '/properties/' + id, owner, body)
    const adminHeard = (await about(admin)).map(item => item.message)
    assert.equal(adminHeard.length, 3)
    assert.match(adminHeard[0], /^New property registered/)
    assert.match(adminHeard[1], /ready for your review/)
    assert.match(adminHeard[2], /sent back for review/)

    await decide('Verified')
    const [rejected, approved] = await about(owner)
    assert.match(rejected.message, /was not approved\. Wrong address\.$/)
    assert.match(approved.message, /is approved/)

    // Reading up to the first leaves the second new, and can't touch anyone else's.
    assert.equal((await call('GET', '/notifications')).status, 401)
    assert.equal((await call('POST', '/notifications/read', admin, { upTo: approved.id })).status, 200)
    assert.equal((await call('GET', '/notifications', owner)).body.unread, 2)
    assert.equal((await call('POST', '/notifications/read', owner, {})).status, 400)
    const read = await call('POST', '/notifications/read', owner, { upTo: rejected.id })
    assert.equal(read.body.unread, 1)
    assert.deepEqual(
      (await about(owner)).map(item => item.read),
      [true, false],
    )
    assert.equal((await call('POST', '/notifications/read', owner, { id: approved.id })).body.unread, 0)
  })

  test('places are found by any usual spelling, and ones that share a name are told apart', () => {
    for (const [typed, name] of [
      ['soshanguve', 'Soshanguve'],
      ['ga rankuwa', 'Ga-Rankuwa'],
      ['Port Elizabeth', 'Gqeberha'],
      ['King Williams Town', 'Qonce'],
      ['arcadia, pretoria', 'Arcadia, Pretoria'],
    ])
      assert.equal(findPlace(typed)?.name, name)
    // Several places have this name, so the guest has to choose one.
    assert.equal(findPlace('Arcadia'), undefined)
    assert.ok(suggestPlaces('Arcadia').length > 1)
    // Every place can be found by its own name, and is in South Africa.
    for (const place of places) {
      assert.equal(findPlace(place.name), place)
      assert.ok(place.province && place.latitude < -22 && place.latitude > -35, place.name)
      assert.ok(place.longitude > 16 && place.longitude < 33, place.name)
    }
  })

  test('files that aren’t suitable photos are refused and leave nothing behind', async () => {
    const { owner, url, look } = await hotel(1)
    const id = url.split('/').at(-1)!
    const files = async () => (await readdir(process.env.PHOTO_DIR!).catch(() => [])).length
    const before = await files()
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"></svg>')
    const good = await picture().jpeg().toBuffer()
    assert.equal((await upload(owner, id, Buffer.from('not a photo'))).status, 400)
    assert.equal((await upload(owner, id, svg)).status, 400, 'an SVG named as a JPG')
    assert.equal((await upload(owner, id, svg, undefined, 'image/svg+xml')).status, 415)
    assert.equal((await upload(owner, id, good.subarray(0, 900))).status, 400, 'cut off part-way')
    assert.equal((await upload(owner, id, await picture(400, 300).jpeg().toBuffer())).status, 400)
    assert.equal((await upload(owner, id, Buffer.alloc(10 * 1024 * 1024 + 1))).status, 413)
    assert.equal((await upload(owner, id, good, randomUUID())).status, 404, 'no such room type')
    assert.equal((await app.inject({ url: '/media/..%2F..%2F.env' })).statusCode, 404)
    assert.equal(await files(), before)

    const room = (await look()).id
    const results = await Promise.all(Array.from({ length: 7 }, () => upload(owner, id, good, room)))
    assert.equal(results.filter(result => result.status === 201).length, 5, 'five photos for a room type')
    assert.equal(results.filter(result => result.status === 409).length, 2)
    assert.equal(await files(), before + 10)
  })
})
