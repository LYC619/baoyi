import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { VideoCrawlerItem } from '../../../../../src/types/video-source.ts'

export interface PersistedCrawlerPreview {
  sourceId: string
  feed: string
  discovered: number
  deduped: number
  resolved: number
  collected: number
  items: VideoCrawlerItem[]
  nextCursor: string
  circuitBroken: boolean
  circuitReason?: string
  itemErrors: Array<{ key: string; code: string; message: string }>
  stderrTail: string[]
  updatedAt: number
}

const MAX_ITEMS_PER_SOURCE = 500

function cacheFilePath(cacheDir: string, sourceId: string): string {
  const safe = sourceId.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || 'source'
  const digest = createHash('sha1').update(sourceId).digest('hex').slice(0, 10)
  return path.join(cacheDir, `${safe}-${digest}.json`)
}

function stripEphemeral(item: VideoCrawlerItem): VideoCrawlerItem {
  const { coverProxyUrl: _omit, ...rest } = item
  return rest
}

export function loadCrawlerPreviewCache(cacheDir: string, sourceId: string): PersistedCrawlerPreview | null {
  const file = cacheFilePath(cacheDir, sourceId)
  if (!fs.existsSync(file)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PersistedCrawlerPreview>
    if (!parsed || parsed.sourceId !== sourceId || !Array.isArray(parsed.items)) return null
    return {
      sourceId,
      feed: typeof parsed.feed === 'string' ? parsed.feed : 'default',
      discovered: Number(parsed.discovered) || 0,
      deduped: Number(parsed.deduped) || 0,
      resolved: parsed.items.length,
      collected: Number(parsed.collected) || 0,
      items: parsed.items.filter((it): it is VideoCrawlerItem => Boolean(it && typeof it.discovery_key === 'string')),
      nextCursor: typeof parsed.nextCursor === 'string' ? parsed.nextCursor : '',
      circuitBroken: Boolean(parsed.circuitBroken),
      circuitReason: typeof parsed.circuitReason === 'string' ? parsed.circuitReason : undefined,
      itemErrors: Array.isArray(parsed.itemErrors) ? parsed.itemErrors.slice(0, 50) : [],
      stderrTail: Array.isArray(parsed.stderrTail) ? parsed.stderrTail.slice(-100) : [],
      updatedAt: Number(parsed.updatedAt) || Date.now()
    }
  } catch {
    return null
  }
}

export function mergeCrawlerPreviewCache(
  cacheDir: string,
  incoming: Omit<PersistedCrawlerPreview, 'updatedAt'>
): PersistedCrawlerPreview {
  const existing = loadCrawlerPreviewCache(cacheDir, incoming.sourceId)
  const seen = new Set<string>()
  const merged: VideoCrawlerItem[] = []
  for (const item of incoming.items) {
    if (!item?.discovery_key || seen.has(item.discovery_key)) continue
    seen.add(item.discovery_key)
    merged.push(stripEphemeral(item))
  }
  if (existing) {
    for (const item of existing.items) {
      if (!item?.discovery_key || seen.has(item.discovery_key)) continue
      seen.add(item.discovery_key)
      merged.push(stripEphemeral(item))
      if (merged.length >= MAX_ITEMS_PER_SOURCE) break
    }
  }
  const snapshot: PersistedCrawlerPreview = {
    ...incoming,
    items: merged.slice(0, MAX_ITEMS_PER_SOURCE),
    resolved: Math.min(merged.length, MAX_ITEMS_PER_SOURCE),
    itemErrors: (incoming.itemErrors || []).slice(0, 50),
    stderrTail: (incoming.stderrTail || []).slice(-100),
    updatedAt: Date.now()
  }
  fs.mkdirSync(cacheDir, { recursive: true })
  const file = cacheFilePath(cacheDir, incoming.sourceId)
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, file)
  } finally {
    if (fs.existsSync(tmp)) {
      try { fs.rmSync(tmp, { force: true }) } catch { /* best-effort */ }
    }
  }
  return snapshot
}

export function clearCrawlerPreviewCache(cacheDir: string, sourceId: string): boolean {
  const file = cacheFilePath(cacheDir, sourceId)
  if (!fs.existsSync(file)) return false
  try {
    fs.rmSync(file, { force: true })
    return true
  } catch {
    return false
  }
}
