import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { getDb } from '../../services/storage/database.ts'
import { imagePageSource, imagePageStat, readImagePage } from './files.ts'
import { imageThumbnail } from './thumbnails.ts'

const MAX_MEMORY_THUMBS = 256
const MAX_UNTHUMBNAILABLE = 256
const MAX_DISK_THUMB_BYTES = 512 * 1024 * 1024
const MAX_DISK_THUMB_FILES = 20000
const MAX_SINGLE_THUMB_BYTES = 2 * 1024 * 1024
const MAX_CONCURRENT = 4
const TOUCH_INTERVAL_MS = 12 * 60 * 60 * 1000
const ORPHAN_TMP_AGE_MS = 5 * 60 * 1000

const thumbnails = new Map<string, Buffer>()
const unthumbnailable = new Set<string>()
const inFlight = new Map<string, Promise<{ data: Buffer; mime: string }>>()
const activeDiskWrites = new Set<Promise<void>>()

let diskCacheDir = ''
let cacheGeneration = 0
let active = 0
let writesSincePrune = 0
let pruning = false
let startupPruneTimer: ReturnType<typeof setTimeout> | null = null
const queue: Array<() => void> = []

export function setImageThumbCacheDir(dir: string): void {
  diskCacheDir = dir ? path.resolve(dir) : ''
  if (startupPruneTimer && typeof clearTimeout === 'function') {
    clearTimeout(startupPruneTimer)
    startupPruneTimer = null
  }
  if (diskCacheDir && typeof setTimeout === 'function') {
    startupPruneTimer = setTimeout(() => {
      startupPruneTimer = null
      void pruneDiskCache()
    }, 15_000)
    startupPruneTimer.unref?.()
  }
}

export async function clearImageThumbnailCache(): Promise<void> {
  cacheGeneration++
  thumbnails.clear()
  unthumbnailable.clear()
  inFlight.clear()
  if (startupPruneTimer) {
    clearTimeout(startupPruneTimer)
    startupPruneTimer = null
  }
  if (activeDiskWrites.size) {
    await Promise.allSettled([...activeDiskWrites])
  }
  if (!diskCacheDir) return
  await fs.rm(diskCacheDir, { recursive: true, force: true }).catch(() => { /* best-effort */ })
}

function cachePath(key: string): string {
  return path.join(diskCacheDir, key.slice(0, 2), key + '.jpg')
}

function rememberMemory(key: string, data: Buffer): void {
  thumbnails.delete(key)
  thumbnails.set(key, data)
  while (thumbnails.size > MAX_MEMORY_THUMBS) {
    const oldest = thumbnails.keys().next().value
    if (!oldest) break
    thumbnails.delete(oldest)
  }
}

function markUnthumbnailable(key: string): void {
  unthumbnailable.delete(key)
  unthumbnailable.add(key)
  while (unthumbnailable.size > MAX_UNTHUMBNAILABLE) {
    const oldest = unthumbnailable.values().next().value
    if (!oldest) break
    unthumbnailable.delete(oldest)
  }
}

async function withDecodeSlot<T>(run: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT) await new Promise<void>((resolve) => queue.push(resolve))
  else active++
  try {
    return await run()
  } finally {
    const next = queue.shift()
    if (next) next()
    else active--
  }
}

async function readDiskThumb(key: string): Promise<Buffer | null> {
  if (!diskCacheDir) return null
  const file = cachePath(key)
  try {
    const st = await fs.lstat(file)
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 4 || st.size > MAX_SINGLE_THUMB_BYTES) return null
    const data = await fs.readFile(file)
    // Verify JPEG SOI (FF D8) and EOI (FF D9) markers so truncated cache entries self-heal
    if (
      data.length < 4 ||
      data[0] !== 0xff ||
      data[1] !== 0xd8 ||
      data[data.length - 2] !== 0xff ||
      data[data.length - 1] !== 0xd9
    ) {
      return null
    }
    const now = Date.now()
    if (now - st.mtimeMs > TOUCH_INTERVAL_MS) {
      const stamp = new Date(now)
      void fs.utimes(file, stamp, stamp).catch(() => { /* best-effort */ })
    }
    return data
  } catch {
    return null
  }
}

function scheduleDiskWrite(key: string, data: Buffer, gen: number): void {
  if (!diskCacheDir || data.length === 0 || data.length > MAX_SINGLE_THUMB_BYTES) return
  const task = (async () => {
    if (gen !== cacheGeneration || !diskCacheDir) return
    const target = cachePath(key)
    const dir = path.dirname(target)
    const tmp = path.join(dir, `.${key.slice(0, 12)}.${randomUUID().slice(0, 8)}.tmp`)
    let renamed = false
    try {
      await fs.mkdir(dir, { recursive: true })
      if (gen !== cacheGeneration) return
      await fs.writeFile(tmp, data)
      if (gen !== cacheGeneration) return
      await fs.rename(tmp, target)
      renamed = true
      if (++writesSincePrune >= 200) {
        writesSincePrune = 0
        void pruneDiskCache()
      }
    } catch {
      /* best-effort */
    } finally {
      if (!renamed) await fs.unlink(tmp).catch(() => { /* best-effort */ })
    }
  })()
  activeDiskWrites.add(task)
  void task.finally(() => activeDiskWrites.delete(task))
}

async function pruneDiskCache(): Promise<void> {
  if (!diskCacheDir || pruning) return
  pruning = true
  const now = Date.now()
  try {
    const entries: Array<{ file: string; size: number; at: number }> = []
    const buckets = await fs.readdir(diskCacheDir, { withFileTypes: true }).catch(() => [])
    for (const bucket of buckets) {
      if (!bucket.isDirectory() || bucket.isSymbolicLink()) continue
      const bucketDir = path.join(diskCacheDir, bucket.name)
      const files = await fs.readdir(bucketDir, { withFileTypes: true }).catch(() => [])
      for (const f of files) {
        if (!f.isFile() || f.isSymbolicLink()) continue
        const full = path.join(bucketDir, f.name)
        const st = await fs.lstat(full).catch(() => null)
        if (!st || !st.isFile() || st.isSymbolicLink()) continue
        if (f.name.endsWith('.tmp')) {
          if (now - st.mtimeMs > ORPHAN_TMP_AGE_MS) {
            await fs.unlink(full).catch(() => { /* best-effort */ })
          }
          continue
        }
        if (!f.name.endsWith('.jpg')) continue
        entries.push({ file: full, size: st.size, at: st.mtimeMs })
      }
    }
    let totalBytes = entries.reduce((sum, e) => sum + e.size, 0)
    if (entries.length <= MAX_DISK_THUMB_FILES && totalBytes <= MAX_DISK_THUMB_BYTES) return
    entries.sort((a, b) => a.at - b.at)
    let remaining = entries.length
    for (const item of entries) {
      if (remaining <= Math.floor(MAX_DISK_THUMB_FILES * 0.85) && totalBytes <= Math.floor(MAX_DISK_THUMB_BYTES * 0.85)) break
      await fs.unlink(item.file).catch(() => { /* best-effort */ })
      totalBytes -= item.size
      remaining--
    }
  } finally {
    pruning = false
  }
}

export async function imageResponse(url: URL): Promise<Response> {
  const id = url.pathname.slice(1)
  if (!/^[a-f0-9]{32}$/.test(id)) return new Response('Not Found', { status: 404 })
  try {
    const respond = (data: Buffer, mime: string) => {
      // Re-verify authorization (e.g. if a group was hidden while decoding)
      imagePageSource(getDb(), id)
      return new Response(new Uint8Array(data), {
        headers: { 'Content-Type': mime, 'Cache-Control': 'no-store' }
      })
    }
    if (url.searchParams.get('thumb') !== '1') {
      const { data, mime } = await readImagePage(getDb(), id)
      return respond(data, mime)
    }

    // Fast path: stat-only key avoids reading 10MB+ photos or extracting CBZ on cache hit
    const stat = await imagePageStat(getDb(), id)
    const key = createHash('sha256')
      .update(`${id}:${stat.size}:${Math.trunc(stat.mtimeMs)}:${Math.trunc(stat.ctimeMs)}:${stat.entry || ''}:thumb-v1`)
      .digest('hex')

    const memHit = thumbnails.get(key)
    if (memHit) {
      rememberMemory(key, memHit)
      return respond(memHit, 'image/jpeg')
    }

    const diskHit = await readDiskThumb(key)
    if (diskHit) {
      rememberMemory(key, diskHit)
      return respond(diskHit, 'image/jpeg')
    }

    if (unthumbnailable.has(key)) {
      const { data, mime } = await readImagePage(getDb(), id)
      return respond(data, mime)
    }

    // Single-flight deduplication + bounded concurrency ONLY on decode misses
    let pending = inFlight.get(key)
    if (!pending) {
      const gen = cacheGeneration
      pending = withDecodeSlot(async () => {
        const { data, mime } = await readImagePage(getDb(), id)
        const rendered = await imageThumbnail(data).catch(() => null)
        if (!rendered) {
          if (gen === cacheGeneration) markUnthumbnailable(key)
          return { data, mime }
        }
        if (gen === cacheGeneration) {
          rememberMemory(key, rendered)
          scheduleDiskWrite(key, rendered, gen)
        }
        return { data: rendered, mime: 'image/jpeg' }
      })
      inFlight.set(key, pending)
      void pending.finally(() => {
        if (inFlight.get(key) === pending) inFlight.delete(key)
      })
    }

    const result = await pending
    return respond(result.data, result.mime)
  } catch {
    return new Response('Image unavailable', {
      status: 404,
      headers: { 'Cache-Control': 'no-store' }
    })
  }
}
