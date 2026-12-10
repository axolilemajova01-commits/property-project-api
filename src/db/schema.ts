import {
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'

// Money is stored as integer cents (ZAR) to avoid floating-point rounding.

export const roleEnum = pgEnum('role', ['guest', 'provider', 'admin'])
export const propertyStatusEnum = pgEnum('property_status', ['pending', 'verified', 'rejected', 'suspended'])
export const requestStatusEnum = pgEnum('request_status', [
  'awaiting_provider',
  'accepted',
  'confirmed',
  'no_match',
  'cancelled',
])
export const offerOutcomeEnum = pgEnum('offer_outcome', [
  'pending',
  'accepted',
  'declined',
  'expired',
  'withdrawn',
])
export const bookingStatusEnum = pgEnum('booking_status', ['confirmed', 'cancelled', 'completed'])

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  phone: text('phone'),
  passwordHash: text('password_hash'),
  role: roleEnum('role').notNull().default('guest'),
  createdAt: createdAt(),
})

export const properties = pgTable(
  'properties',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id').references(() => users.id),
    name: text('name').notNull().unique(),
    city: text('city').notNull(),
    type: text('type').notNull(),
    description: text('description').notNull().default(''),
    image: text('image'),
    score: text('score'),
    features: text('features').array().notNull().default([]),
    categories: text('categories').array().notNull().default([]),
    // Distance from the city centre until real geolocation search replaces it.
    distanceKm: doublePrecision('distance_km').notNull().default(0),
    latitude: doublePrecision('latitude'),
    longitude: doublePrecision('longitude'),
    status: propertyStatusEnum('status').notNull().default('pending'),
    createdAt: createdAt(),
  },
  table => [index('properties_city_idx').on(table.city)],
)

export const roomTypes = pgTable(
  'room_types',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    propertyId: uuid('property_id')
      .notNull()
      .references(() => properties.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    category: text('category').notNull(),
    capacity: integer('capacity').notNull(),
    count: integer('count').notNull(),
    baseRateCents: integer('base_rate_cents').notNull(),
    minRateCents: integer('min_rate_cents').notNull(),
    maxRateCents: integer('max_rate_cents').notNull(),
  },
  table => [index('room_types_property_idx').on(table.propertyId)],
)

/** One row per room type and night that the provider has closed. */
export const calendarBlocks = pgTable(
  'calendar_blocks',
  {
    roomTypeId: uuid('room_type_id')
      .notNull()
      .references(() => roomTypes.id, { onDelete: 'cascade' }),
    date: date('date', { mode: 'string' }).notNull(),
  },
  table => [primaryKey({ columns: [table.roomTypeId, table.date] })],
)

export const stayRequests = pgTable(
  'stay_requests',
  {
    ref: text('ref').primaryKey(),
    guestId: uuid('guest_id').references(() => users.id),
    destination: text('destination').notNull(),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    endDate: date('end_date', { mode: 'string' }).notNull(),
    guests: integer('guests').notNull(),
    rooms: integer('rooms').notNull(),
    category: text('category').notNull(),
    options: text('options').array().notNull().default([]),
    maxDistanceKm: doublePrecision('max_distance_km').notNull(),
    status: requestStatusEnum('status').notNull().default('awaiting_provider'),
    currentPropertyId: uuid('current_property_id').references(() => properties.id),
    fallbackPropertyId: uuid('fallback_property_id').references(() => properties.id),
    deadline: timestamp('deadline', { withTimezone: true }),
    swapped: boolean('swapped').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => [index('stay_requests_status_idx').on(table.status)],
)

/** Every offer sent to a provider. Replaces the prototype's `tried` list. */
export const offers = pgTable(
  'offers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestRef: text('request_ref')
      .notNull()
      .references(() => stayRequests.ref, { onDelete: 'cascade' }),
    propertyId: uuid('property_id')
      .notNull()
      .references(() => properties.id),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
    outcome: offerOutcomeEnum('outcome').notNull().default('pending'),
  },
  table => [
    index('offers_request_idx').on(table.requestRef),
    index('offers_property_idx').on(table.propertyId),
  ],
)

export const requestEvents = pgTable(
  'request_events',
  {
    id: serial('id').primaryKey(),
    requestRef: text('request_ref')
      .notNull()
      .references(() => stayRequests.ref, { onDelete: 'cascade' }),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    message: text('message').notNull(),
  },
  table => [index('request_events_request_idx').on(table.requestRef)],
)

export const bookings = pgTable('bookings', {
  id: uuid('id').primaryKey().defaultRandom(),
  requestRef: text('request_ref')
    .notNull()
    .unique()
    .references(() => stayRequests.ref),
  propertyId: uuid('property_id')
    .notNull()
    .references(() => properties.id),
  roomTypeId: uuid('room_type_id').references(() => roomTypes.id),
  guestName: text('guest_name').notNull(),
  nights: integer('nights').notNull(),
  rooms: integer('rooms').notNull(),
  totalCents: integer('total_cents').notNull(),
  status: bookingStatusEnum('status').notNull().default('confirmed'),
  createdAt: createdAt(),
})

export const auditLog = pgTable('audit_log', {
  id: serial('id').primaryKey(),
  actorId: uuid('actor_id').references(() => users.id),
  action: text('action').notNull(),
  target: text('target').notNull(),
  details: jsonb('details'),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
})
