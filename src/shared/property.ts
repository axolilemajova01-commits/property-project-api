/** A provider's property as the Property and Admin workspaces see it. */
export type PropertyStatus = 'Pending' | 'Verified' | 'Rejected' | 'More information requested' | 'Suspended'
/** A guest's time in one room. */
export type RoomStay = {
  ref: string
  /** Set once the guest has confirmed. */
  guestName?: string
  confirmed: boolean
  /** The nights they have this room, as YYYY-MM-DD, in order. */
  nights: string[]
}
/** One real room, with the number on its door. */
export type RoomUnit = {
  id: string
  number: string
  /** Nights the provider has closed, as YYYY-MM-DD. */
  blocked: string[]
  stays: RoomStay[]
}
/** A room type, e.g. "Garden Suite", and its rooms. */
export type PropertyRoom = {
  id: string
  name: string
  category: string
  capacity: number
  /** What guests pay per room per night, in rand, between the minimum and maximum. */
  rate: number
  minimum: number
  maximum: number
  /** In number order. */
  units: RoomUnit[]
}
export type ManagedProperty = {
  id: string
  name: string
  city: string
  type: string
  image: string
  description: string
  features: string[]
  status: PropertyStatus
  /** Why an admin rejected it or asked for more information. */
  note?: string
  rooms: PropertyRoom[]
}
export type AuditEntry = {
  id: number
  at: number
  actor: string
  property: string
  status: PropertyStatus
  reason?: string
}
/** Orders room numbers the way people read them: 2 before 10, and 9A before 9B. */
const numberOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
export const byNumber = (a: string, b: string) => numberOrder.compare(a, b)
export const propertyTypes = ['Guesthouse', 'Lodge', 'Hotel', 'Bed and breakfast', 'Apartment']
