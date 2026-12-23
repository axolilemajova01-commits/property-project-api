import { distanceKm } from './places'
import type { RoomOption, Stay } from './stay'

export type Status = 'Awaiting provider' | 'Accepted' | 'Confirmed' | 'No match' | 'Cancelled' | 'Expired'
export type StayDetails = {
  /** The place the guest searched for, and its centre. */
  destination: string
  latitude: number
  longitude: number
  start: string
  end: string
  guests: number
  rooms: number
  category: string
  options: string[]
  distance: number
}
export type DispatchEvent = { at: number; message: string }
export type StayRequest = StayDetails & {
  ref: string
  /** The account that made the request. */
  guestId: string
  status: Status
  provider?: Stay
  /** The kind of room offered, e.g. "Garden Suite". */
  room?: string
  /** The numbers of the rooms given to the guest. Guests see them once they have confirmed. */
  roomNumbers?: string[]
  candidates: Stay[]
  tried: string[]
  /** When the provider must respond, or, once accepted, when the guest must confirm by. */
  deadline?: number
  fallback?: Stay
  swapped: boolean
  guestName?: string
  /** Only the property sees it, from when the guest confirms until they check out. */
  guestPhone?: string
  /** Set when a confirmed booking was cancelled, rather than a request that was never booked. */
  cancellation?: { by: 'guest' | 'property'; reason?: string }
  history: DispatchEvent[]
}
/** A confirmed booking can be cancelled, by the guest or the property, until the day before check-in. */
export const canCancelBooking = (checkIn: string, today: string) => today < checkIn
export const nightsFor = (details: StayDetails) =>
  Math.round((Date.parse(details.end) - Date.parse(details.start)) / 86400000)
export const priceFor = (request: StayRequest) =>
  nightsFor(request) * request.rooms * (request.provider?.rate ?? 0)

/** Stays that suit the request, nearest first, each with its distance from the searched place. */
export function matchingStays(details: StayDetails, stays: Stay[]) {
  return suitableStays(details, stays).filter(stay => stay.distance <= details.distance)
}
/**
 * Room types that suit the request, cheapest first. A request takes all its rooms from one room type
 * in the chosen category, so the price and the availability are those of the room the guest gets.
 */
export function fittingRooms<T extends RoomOption>(details: StayDetails, rooms: T[]) {
  return rooms
    .filter(
      room =>
        room.category === details.category &&
        room.count >= details.rooms &&
        room.capacity * details.rooms >= details.guests,
    )
    .sort((a, b) => a.rate - b.rate)
}
/** Like matchingStays, but ignoring the distance limit. Used to suggest the nearest option. */
export function suitableStays(details: StayDetails, stays: Stay[]) {
  return stays
    .flatMap(stay => {
      const [room] = fittingRooms(details, stay.roomTypes)
      if (!room || !details.options.every(option => stay.features.includes(option))) return []
      return [{ ...stay, rate: room.rate, distance: Math.round(distanceKm(details, stay) * 10) / 10 }]
    })
    .sort((a, b) => a.distance - b.distance)
}
