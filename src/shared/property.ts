/** A provider's property as the Property and Admin workspaces see it. */
export type PropertyStatus = 'Pending' | 'Verified' | 'Rejected' | 'More information requested' | 'Suspended'
export type PropertyRoom = {
  id: string
  name: string
  category: string
  capacity: number
  /** How many of this room the property has. */
  count: number
  /** What guests pay per room per night, in rand, between the minimum and maximum. */
  rate: number
  minimum: number
  maximum: number
  /** Nights the provider has closed, as YYYY-MM-DD. */
  blocked: string[]
  /** Rooms held or booked per night. Nights with none are left out. */
  taken: Record<string, number>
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
export const propertyTypes = ['Guesthouse', 'Lodge', 'Hotel', 'Bed and breakfast', 'Apartment']
