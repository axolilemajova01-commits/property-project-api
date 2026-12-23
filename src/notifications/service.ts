import { and, count, desc, eq, inArray, isNull, lte } from 'drizzle-orm'
import type { Queryable } from '../bookings/inventory'
import { db } from '../db/client'
import { notifications, properties, type stayRequests, users } from '../db/schema'
import type { WorkspaceNotification } from '../shared'

type Request = typeof stayRequests.$inferSelect
type Notice = {
  message: string
  /** The page of the reader's workspace to open, e.g. 'request/NT-1A2B3C4D'. */
  page: string
  requestRef?: string
  propertyId?: string
}

async function add(q: Queryable, userIds: string[], notice: Notice) {
  if (userIds.length)
    await q.insert(notifications).values([...new Set(userIds)].map(userId => ({ ...notice, userId })))
}

/** Saves a notification for every admin. */
export async function tellAdmins(q: Queryable, notice: Notice) {
  const admins = await q.select({ id: users.id }).from(users).where(eq(users.role, 'admin'))
  await add(
    q,
    admins.map(admin => admin.id),
    notice,
  )
}

/** Saves a notification for the property's owner. */
export async function tellOwner(q: Queryable, propertyId: string, message: string, page: string) {
  const [property] = await q
    .select({ ownerId: properties.ownerId })
    .from(properties)
    .where(eq(properties.id, propertyId))
  if (property?.ownerId) await add(q, [property.ownerId], { message, page, propertyId })
}

const day = (date: string) =>
  new Date(date + 'T12:00:00Z').toLocaleDateString('en-ZA', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  })
const time = (at: Date) =>
  at.toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Johannesburg' })

/** What a property's owner is told about a request. The last ones no longer show them the request itself. */
const requestMessages = {
  offered: (name: string, stay: string, respondBy?: Date) =>
    `New stay request for ${name}: ${stay}.` + (respondBy ? ` Respond by ${time(respondBy)}.` : ''),
  confirmed: (name: string, stay: string) => `The guest confirmed their booking at ${name}: ${stay}.`,
  swap_requested: (name: string, stay: string) =>
    `A guest is looking for another property instead of ${name}: ${stay}. Their room stays held for now.`,
  kept_original: (name: string, stay: string) =>
    `The guest is staying with ${name} after all: ${stay}. They still need to confirm.`,
  missed: (name: string, stay: string) =>
    `You missed a stay request for ${name}: ${stay}. It has moved on to another property.`,
  no_room: (name: string, stay: string) =>
    `A stay request for ${name} moved on because its rooms were no longer free: ${stay}.`,
  swapped_away: (name: string, stay: string) =>
    `The guest chose another property instead of ${name}: ${stay}. Their room is free again.`,
  lapsed: (name: string, stay: string) =>
    `The guest did not confirm their stay at ${name} in time: ${stay}. Their room is free again.`,
  cancelled: (name: string, stay: string) => `The guest cancelled their request for ${name}: ${stay}.`,
  booking_cancelled: (name: string, stay: string) =>
    `The guest cancelled their booking at ${name}: ${stay}. Their room is free again.`,
}
/** Requests the owner can still open after being told. */
const stillTheirs = new Set([
  'offered',
  'confirmed',
  'swap_requested',
  'kept_original',
  'lapsed',
  'cancelled',
  'booking_cancelled',
])

const stayOf = (request: Request) =>
  `${day(request.startDate)} to ${day(request.endDate)}, ` +
  `${request.guests} ${request.guests === 1 ? 'guest' : 'guests'}`

/** Tells the owner of each property what happened to a request. Runs inside the change it is about. */
export async function tellProperties(
  q: Queryable,
  request: Request,
  kind: keyof typeof requestMessages,
  propertyIds: (string | null)[],
  respondBy?: Date,
) {
  const ids = propertyIds.filter(id => id !== null)
  if (!ids.length) return
  const found = await q.select().from(properties).where(inArray(properties.id, ids))
  for (const property of found)
    if (property.ownerId)
      await add(q, [property.ownerId], {
        message: requestMessages[kind](property.name, stayOf(request), respondBy),
        page: stillTheirs.has(kind) ? 'request/' + request.ref : 'requests',
        requestRef: request.ref,
        propertyId: property.id,
      })
}

/** Tells admins how a request ended. */
export async function tellAdminsOutcome(q: Queryable, request: Request, propertyName?: string) {
  await tellAdmins(q, {
    message: propertyName
      ? `New booking at ${propertyName}: ${stayOf(request)}.`
      : `No property could take a request in ${request.destination}: ${stayOf(request)}.`,
    page: 'request/' + request.ref,
    requestRef: request.ref,
  })
}

/** Tells admins a confirmed booking was cancelled, and by whom. */
export async function tellAdminsCancelled(
  q: Queryable,
  request: Request,
  propertyName: string,
  by: 'guest' | 'property',
) {
  await tellAdmins(q, {
    message:
      by === 'guest'
        ? `A guest cancelled their booking at ${propertyName}: ${stayOf(request)}.`
        : `${propertyName} cancelled a guest’s booking: ${stayOf(request)}.`,
    page: 'request/' + request.ref,
    requestRef: request.ref,
  })
}

/** Someone's latest notifications, newest first, and how many of all of them are unread. */
export async function listNotifications(userId: string) {
  const mine = eq(notifications.userId, userId)
  const [rows, [unread]] = await Promise.all([
    db.select().from(notifications).where(mine).orderBy(desc(notifications.id)).limit(50),
    db
      .select({ count: count() })
      .from(notifications)
      .where(and(mine, isNull(notifications.readAt))),
  ])
  return {
    unread: unread.count,
    notifications: rows.map((row): WorkspaceNotification => ({
      id: row.id,
      at: row.at.getTime(),
      message: row.message,
      page: row.page,
      read: row.readAt !== null,
    })),
  }
}

/** Marks one as read, or everything up to the newest the person has seen, so one that just arrived stays new. */
export async function markRead(userId: string, which: { id: number } | { upTo: number }) {
  const chosen = 'id' in which ? eq(notifications.id, which.id) : lte(notifications.id, which.upTo)
  await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(eq(notifications.userId, userId), chosen, isNull(notifications.readAt)))
}
