import { randomUUID } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import sharp, { type Metadata } from 'sharp'
import { z } from 'zod'
import { photoLimits } from '../shared'
import { BookingError, type Actor } from '../bookings/service'
import { db } from '../db/client'
import { auditLog, properties, propertyPhotos, roomTypes } from '../db/schema'
import { tellAdmins, tellOwner } from '../notifications/service'
import { lockOwned } from '../properties/service'
import { removePhotoFile, savePhotoFile } from './storage'

const fileNames = (id: string) => [`${id}.webp`, `${id}-small.webp`]

/**
 * Checks an upload really is a photo and makes the two sizes Ntlo shows. Re-encoding drops everything
 * else in the file, including the GPS location that phones save.
 */
async function prepare(upload: Buffer) {
  const unreadable = new BookingError(400, 'That file isn’t a photo we can read. Use a JPG, PNG or WebP.')
  const options = { limitInputPixels: photoLimits.maxPixels }
  let info: Metadata
  try {
    info = await sharp(upload, options).metadata()
  } catch {
    throw unreadable
  }
  if (!['jpeg', 'png', 'webp'].includes(info.format ?? '')) throw unreadable
  if (Math.max(info.width ?? 0, info.height ?? 0) < photoLimits.minSide)
    throw new BookingError(
      400,
      `That photo is too small. Use one at least ${photoLimits.minSide} pixels on its longest side.`,
    )
  const resize = (side: number, quality: number) =>
    sharp(upload, options)
      .rotate() // Turns it the way the phone was held, before that detail is dropped.
      .resize(side, side, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality })
      .toBuffer()
  try {
    return [await resize(1600, 80), await resize(640, 75)]
  } catch {
    throw unreadable
  }
}

const inGroup = (propertyId: string, roomTypeId: string | null) =>
  and(
    eq(propertyPhotos.propertyId, propertyId),
    roomTypeId ? eq(propertyPhotos.roomTypeId, roomTypeId) : isNull(propertyPhotos.roomTypeId),
  )

/** Adds a photo of the property, or of one of its room types, after the ones it has. */
export async function addPhoto(actor: Actor, propertyId: string, roomTypeId: string | null, upload: Buffer) {
  // Check who is asking before spending any work on the picture.
  await db.transaction(tx => lockOwned(tx, actor, propertyId))
  const sizes = await prepare(upload)
  const id = randomUUID()
  const names = fileNames(id)
  try {
    for (const [i, name] of names.entries()) await savePhotoFile(name, sizes[i])
    await db.transaction(async tx => {
      const property = await lockOwned(tx, actor, propertyId)
      if (roomTypeId) {
        const [room] = await tx
          .select({ id: roomTypes.id })
          .from(roomTypes)
          .where(and(eq(roomTypes.id, roomTypeId), eq(roomTypes.propertyId, propertyId)))
        if (!room) throw new BookingError(404, 'Room type not found.')
      }
      const existing = await tx.select().from(propertyPhotos).where(inGroup(propertyId, roomTypeId))
      const most = roomTypeId ? photoLimits.perRoom : photoLimits.perProperty
      if (existing.length >= most)
        throw new BookingError(409, `You can have up to ${most} photos here. Remove one first.`)
      const position = Math.max(-1, ...existing.map(photo => photo.position)) + 1
      await tx.insert(propertyPhotos).values({ id, propertyId, roomTypeId, position })
      if (property.status === 'pending' && !roomTypeId && !existing.length)
        await tellAdmins(tx, {
          message: `${property.name} now has a photo and is ready for your review.`,
          page: 'verification',
          propertyId,
        })
    })
  } catch (error) {
    await Promise.allSettled(names.map(removePhotoFile))
    throw error
  }
}

export const orderBody = z.object({
  roomId: z.uuid().nullable(),
  photoIds: z.array(z.uuid()).min(1).max(photoLimits.perProperty),
})

/** Puts a property's or room type's photos in a new order. The first is the main one. */
export async function orderPhotos(actor: Actor, propertyId: string, input: z.infer<typeof orderBody>) {
  await db.transaction(async tx => {
    await lockOwned(tx, actor, propertyId)
    const existing = await tx.select().from(propertyPhotos).where(inGroup(propertyId, input.roomId))
    const wanted = new Set(input.photoIds)
    if (
      wanted.size !== input.photoIds.length ||
      wanted.size !== existing.length ||
      existing.some(photo => !wanted.has(photo.id))
    )
      throw new BookingError(409, 'These photos have changed. Check them and try again.')
    for (const [position, id] of input.photoIds.entries())
      await tx.update(propertyPhotos).set({ position }).where(eq(propertyPhotos.id, id))
  })
}

/** Removes a photo: a provider from their own property, or an admin from any, which is recorded. */
export async function removePhoto(actor: Actor, propertyId: string, photoId: string) {
  await db.transaction(async tx => {
    let property: typeof properties.$inferSelect | undefined
    if (actor.role === 'admin')
      [property] = await tx.select().from(properties).where(eq(properties.id, propertyId)).for('update')
    else property = await lockOwned(tx, actor, propertyId)
    if (!property) throw new BookingError(404, 'Property not found.')
    const [photo] = await tx
      .select()
      .from(propertyPhotos)
      .where(and(eq(propertyPhotos.id, photoId), eq(propertyPhotos.propertyId, propertyId)))
    if (!photo) throw new BookingError(404, 'Photo not found.')
    if (actor.role !== 'admin' && property.status === 'verified' && !photo.roomTypeId) {
      const left = await tx.select().from(propertyPhotos).where(inGroup(propertyId, null))
      if (left.length === 1)
        throw new BookingError(409, 'Guests need at least one photo of your property. Add another one first.')
    }
    await tx.delete(propertyPhotos).where(eq(propertyPhotos.id, photoId))
    if (actor.role === 'admin') {
      await tellOwner(
        tx,
        propertyId,
        `Ntlo removed a photo of ${property.name}. Check your photos and replace it if you need to.`,
        'photos/' + propertyId,
      )
      await tx.insert(auditLog).values({
        actorId: actor.userId,
        action: 'property.photo_removed',
        target: propertyId,
        details: { property: property.name, status: 'Photo removed' },
      })
    }
  })
  await Promise.allSettled(fileNames(photoId).map(removePhotoFile))
}
