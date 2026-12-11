export type Stay = {
  name: string
  city: string
  image: string
  type: string
  rate: number
  score: string
  text: string
  features: string[]
  capacity: number
  rooms: number
  categories: string[]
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
