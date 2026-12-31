export interface SubscriptionHistoryEntry {
  id: string
  name: string
  url: string
  totalCount: number
  importedCount: number
  updatedAt: number
}

export interface LocalScriptHistoryEntry {
  id: string
  kind: 'crawler' | 'plugin'
  name: string
  scriptPath: string
  updatedAt: number
}

const SUB_KEY = 'baoyi.video.subscriptionHistory.v1'
const SCRIPT_KEY = 'baoyi.video.scriptHistory.v1'
const MAX_ENTRIES = 40

function readJson<T>(key: string): T[] {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeJson<T>(key: string, rows: T[]): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(key, JSON.stringify(rows.slice(0, MAX_ENTRIES)))
  } catch {
    /* best-effort */
  }
}

export function loadSubscriptionHistory(): SubscriptionHistoryEntry[] {
  return readJson<SubscriptionHistoryEntry>(SUB_KEY)
}

export function saveSubscriptionHistory(entry: Omit<SubscriptionHistoryEntry, 'id' | 'updatedAt'>): SubscriptionHistoryEntry[] {
  const url = entry.url.trim()
  if (!url) return loadSubscriptionHistory()
  const list = loadSubscriptionHistory().filter((row) => row.url.toLowerCase() !== url.toLowerCase())
  const next: SubscriptionHistoryEntry = {
    id: url.toLowerCase(),
    name: entry.name.trim() || (() => { try { return new URL(url).hostname } catch { return url.slice(0, 40) } })(),
    url,
    totalCount: Math.max(0, entry.totalCount || 0),
    importedCount: Math.max(0, entry.importedCount || 0),
    updatedAt: Date.now()
  }
  const updated = [next, ...list].slice(0, MAX_ENTRIES)
  writeJson(SUB_KEY, updated)
  return updated
}

export function removeSubscriptionHistory(id: string): SubscriptionHistoryEntry[] {
  const updated = loadSubscriptionHistory().filter((row) => row.id !== id)
  writeJson(SUB_KEY, updated)
  return updated
}

export function loadScriptHistory(): LocalScriptHistoryEntry[] {
  return readJson<LocalScriptHistoryEntry>(SCRIPT_KEY)
}

export function saveScriptHistory(entry: Omit<LocalScriptHistoryEntry, 'id' | 'updatedAt'>): LocalScriptHistoryEntry[] {
  const key = (entry.scriptPath || entry.name).trim().toLowerCase()
  if (!key) return loadScriptHistory()
  const list = loadScriptHistory().filter((row) => row.id !== key)
  const next: LocalScriptHistoryEntry = {
    id: key,
    kind: entry.kind,
    name: entry.name.trim() || entry.scriptPath,
    scriptPath: entry.scriptPath.trim(),
    updatedAt: Date.now()
  }
  const updated = [next, ...list].slice(0, MAX_ENTRIES)
  writeJson(SCRIPT_KEY, updated)
  return updated
}

export function removeScriptHistory(id: string): LocalScriptHistoryEntry[] {
  const updated = loadScriptHistory().filter((row) => row.id !== id)
  writeJson(SCRIPT_KEY, updated)
  return updated
}
