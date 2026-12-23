/** One kind of room at a property, e.g. two Comfort rooms at R 950. */
export type RoomOption = {
  name: string
  category: string
  capacity: number
  count: number
  /** Per room per night, in rand. */
  rate: number
  photos: string[]
}
export type Stay = {
  id: string
  name: string
  city: string
  /** The main photo, or '' if it has none. */
  image: string
  /** Every photo of the property, main one first. Photos of its rooms are with each room type. */
  photos: string[]
  type: string
  /** The cheapest room's nightly rate. In search results and requests, the rate of the room that fits. */
  rate: number
  score: string
  text: string
  features: string[]
  capacity: number
  rooms: number
  categories: string[]
  roomTypes: RoomOption[]
  latitude: number
  longitude: number
  /** Kilometres from the place the guest searched for. Set by matchingStays. */
  distance?: number
}

export type Role = 'guest' | 'provider' | 'admin'

export const categories = ['Basic', 'Comfort', 'Premium', 'Group']
export const amenities = ['Parking', 'Wheelchair accessibility', 'Pets', 'Kitchen', 'Backup power']

/** Formats a local calendar date as YYYY-MM-DD. */
export function localDate(value = new Date()) {
  return [
    value.getFullYear(),
    String(value.getMonth() + 1).padStart(2, '0'),
    String(value.getDate()).padStart(2, '0'),
  ].join('-')
}

/** Adds whole days to a YYYY-MM-DD date. Uses midday to stay clear of DST edges. */
export function addDays(value: string, days: number) {
  const date = new Date(value + 'T12:00:00')
  date.setDate(date.getDate() + days)
  return localDate(date)
}
