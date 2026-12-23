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
export type ManagedPhoto = { id: string; url: string }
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
  photos: ManagedPhoto[]
}
export type ManagedProperty = {
  id: string
  name: string
  city: string
  type: string
  /** Photos of the property as a whole, main one first. */
  photos: ManagedPhoto[]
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
  status: PropertyStatus | 'Photo removed'
  reason?: string
}
/** Orders room numbers the way people read them: 2 before 10, and 9A before 9B. */
const numberOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
export const byNumber = (a: string, b: string) => numberOrder.compare(a, b)
/** Upload rules. The form checks them first, and the API again. */
export const photoLimits = {
  perProperty: 10,
  perRoom: 5,
  maxBytes: 10 * 1024 * 1024,
  /** The longest side must be at least this many pixels. */
  minSide: 800,
  maxPixels: 60_000_000,
  types: ['image/jpeg', 'image/png', 'image/webp'],
}
export const propertyTypes = ['Guesthouse', 'Lodge', 'Hotel', 'Bed and breakfast', 'Apartment']

/** Something a provider or admin is told about. */
export type WorkspaceNotification = {
  id: number
  at: number
  message: string
  /** The page of their workspace it opens, e.g. 'request/NT-1A2B3C4D'. */
  page: string
  read: boolean
}
