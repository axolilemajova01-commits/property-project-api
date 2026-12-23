// Loaded before the tests: quieter logs, and settings meant for testing.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.NODE_ENV = 'test'
// Test photos go in a folder of their own, which the tests delete.
process.env.PHOTO_DIR = mkdtempSync(join(tmpdir(), 'ntlo-photos-'))
