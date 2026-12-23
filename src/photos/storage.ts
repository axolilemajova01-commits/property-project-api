import { mkdir, open, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { env } from '../env'

/**
 * Where photo files live: a folder on this server for now. To move them to cloud storage, change only
 * this file. Names are made by the server, never taken from an upload.
 */
const folder = resolve(env.PHOTO_DIR)

export async function savePhotoFile(name: string, data: Buffer) {
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, name), data, { flag: 'wx' })
}

/** The file as a stream, or undefined if there isn't one. */
export async function readPhotoFile(name: string) {
  try {
    const file = await open(join(folder, name))
    const { size } = await file.stat()
    return { size, stream: file.createReadStream() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function removePhotoFile(name: string) {
  await rm(join(folder, name), { force: true })
}
