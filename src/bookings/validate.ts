import { z } from 'zod'
import { addDays, amenities, categories, findPlace, type StayDetails } from '../shared'

/**
 * Search limits. These match the checks in ntlo-web's Guest.tsx (checkSearch); change both together.
 */
export const limits = { maxDaysAhead: 365, maxNights: 30, maxGuests: 12, maxRooms: 6 }
export const distanceOptions = [5, 10, 25, 50]

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { error: 'Use a YYYY-MM-DD date.' })

/** The shape of StayDetails. Values are checked against the rules in `checkDetails`. */
export const detailsShape = z.object({
  destination: z.string().trim().min(1).max(100),
  latitude: z.number().finite(),
  longitude: z.number().finite(),
  start: day,
  end: day,
  guests: z.number().int(),
  rooms: z.number().int(),
  category: z.string(),
  options: z.array(z.string()).max(amenities.length),
  distance: z.number(),
})

export const realDate = (value: string) => {
  const date = new Date(value + 'T12:00:00Z')
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

/** Today's date in South Africa, where every Ntlo property is. */
export function todayInSouthAfrica(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(now)
}

/**
 * Checks a stay against the booking rules and returns the version the server trusts: the place's
 * own coordinates replace the browser's, and options are de-duplicated and sorted.
 * Returns an error message instead when the stay can't be booked.
 */
export function checkDetails(
  input: z.infer<typeof detailsShape>,
  now = new Date(),
): { details: StayDetails } | { error: string } {
  const place = findPlace(input.destination)
  if (!place) return { error: 'Choose a town, city or suburb from the suggestions.' }
  // The browser sends the place's centre; anything else means it is out of date or tampered with.
  if (Math.abs(input.latitude - place.latitude) > 0.01 || Math.abs(input.longitude - place.longitude) > 0.01)
    return { error: 'The destination’s location doesn’t match. Choose it again.' }
  if (!realDate(input.start) || !realDate(input.end)) return { error: 'Choose real calendar dates.' }
  const today = todayInSouthAfrica(now)
  if (input.start < today) return { error: 'Check-in can’t be in the past.' }
  if (input.start > addDays(today, limits.maxDaysAhead)) return { error: 'You can book up to a year ahead.' }
  if (input.end <= input.start) return { error: 'Check-out must be after check-in.' }
  if (input.end > addDays(input.start, limits.maxNights))
    return { error: `Stays can be up to ${limits.maxNights} nights.` }
  if (input.guests < 1 || input.guests > limits.maxGuests)
    return { error: `Choose between 1 and ${limits.maxGuests} guests.` }
  if (input.rooms < 1 || input.rooms > Math.min(limits.maxRooms, input.guests))
    return { error: 'Each room needs at least one guest.' }
  if (!categories.includes(input.category)) return { error: 'Choose a room category.' }
  if (input.options.some(option => !amenities.includes(option)))
    return { error: 'One of the requirements isn’t recognised.' }
  if (!distanceOptions.includes(input.distance)) return { error: 'Choose a maximum distance from the list.' }
  return {
    details: {
      destination: place.name,
      latitude: place.latitude,
      longitude: place.longitude,
      start: input.start,
      end: input.end,
      guests: input.guests,
      rooms: input.rooms,
      category: input.category,
      options: [...new Set(input.options)].sort(),
      distance: input.distance,
    },
  }
}

export const submitBody = z.object({
  type: z.literal('submit'),
  key: z.uuid(),
  details: detailsShape,
})

export const stayRef = z.string().regex(/^NT-[0-9A-F]{8}$/)
export const actionBody = z.discriminatedUnion('type', [
  z.object({
    type: z.enum(['accept', 'decline', 'swap']),
    ref: stayRef,
    provider: z.string().trim().min(1).max(200),
  }),
  z.object({
    type: z.literal('cancel'),
    ref: stayRef,
    provider: z.string().trim().min(1).max(200),
    /** Why a property is cancelling a booking. The guest sees it. */
    reason: z.string().trim().max(300).optional(),
  }),
  z.object({ type: z.literal('confirm'), ref: stayRef, name: z.string().trim().min(2).max(100) }),
])
export type ActionBody = z.infer<typeof actionBody>
