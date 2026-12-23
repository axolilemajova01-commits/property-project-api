import { asc, inArray } from 'drizzle-orm'
import type { Queryable } from '../bookings/inventory'
import { propertyPhotos } from '../db/schema'

type Row = typeof propertyPhotos.$inferSelect

/** The address of a photo. Uploaded ones also have a small version, with `-small` before `.webp`. */
export const photoUrl = (photo: Pick<Row, 'id' | 'sampleUrl'>) => photo.sampleUrl ?? `/media/${photo.id}.webp`

/** Photos of the given properties and their room types, in the order the provider chose. */
export async function loadPhotos(q: Queryable, propertyIds: string[]) {
  if (!propertyIds.length) return []
  return q
    .select()
    .from(propertyPhotos)
    .where(inArray(propertyPhotos.propertyId, propertyIds))
    .orderBy(asc(propertyPhotos.position))
}
