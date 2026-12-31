import type { SqlDb } from '../storage/schema.ts'

export interface StoredCookie {
  name: string
  value: string
  domain: string
  path: string
  secure?: boolean
  httpOnly?: boolean
  sameSite?: 'no_restriction' | 'lax' | 'strict' | 'unspecified'
  /** Unix timestamp in seconds; undefined = session cookie */
  expirationDate?: number
}

export interface SourceCookieStatus {
  sourceId: string
  origin: string
  count: number
  updatedAt: number
  hasUserAgent: boolean
}

export interface CookieCipher {
  isAvailable(): boolean
  encrypt(plain: string): string
  decrypt(cipher: string): string
}

const ciphers = new WeakMap<SqlDb, CookieCipher>()

export function bindCookieCipher(db: SqlDb, cipher: CookieCipher): void {
  ciphers.set(db, cipher)
}

function normalizeSourceId(sourceId: string): string {
  const safe = String(sourceId ?? '').trim().toLowerCase()
  if (!safe || safe.length > 80) throw new Error('来源标识无效')
  return safe
}

export function normalizeCookieOrigin(raw: string): string {
  const url = new URL(String(raw ?? '').trim())
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('站点地址必须是有效的 HTTP(S) 链接')
  }
  return url.origin.toLowerCase()
}

function encodeCookieList(db: SqlDb, cookies: StoredCookie[]): string {
  const plain = JSON.stringify(cookies)
  const cipher = ciphers.get(db)
  if (cipher?.isAvailable()) {
    return JSON.stringify({ v: 1, enc: cipher.encrypt(plain) })
  }
  return plain
}

function decodeCookieList(db: SqlDb, raw: string): StoredCookie[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.filter(isValidCookie)
    if (parsed && typeof parsed === 'object' && parsed.v === 1 && typeof parsed.enc === 'string') {
      const cipher = ciphers.get(db)
      if (!cipher?.isAvailable()) return []
      const plain = JSON.parse(cipher.decrypt(parsed.enc))
      return Array.isArray(plain) ? plain.filter(isValidCookie) : []
    }
    return []
  } catch {
    return []
  }
}

function isValidCookie(item: unknown): item is StoredCookie {
  if (!item || typeof item !== 'object') return false
  const c = item as Record<string, unknown>
  return typeof c.name === 'string' && c.name.length > 0 && typeof c.value === 'string' && typeof c.domain === 'string'
}

export function mergeCookies(existing: StoredCookie[], incoming: StoredCookie[], nowSec = Date.now() / 1000): StoredCookie[] {
  const map = new Map<string, StoredCookie>()
  const keyOf = (c: StoredCookie) => `${c.domain.toLowerCase()}|${c.path || '/'}|${c.name}`
  for (const c of existing) {
    if (c.expirationDate !== undefined && c.expirationDate <= nowSec) continue
    map.set(keyOf(c), c)
  }
  for (const c of incoming) {
    const k = keyOf(c)
    if (c.expirationDate !== undefined && c.expirationDate <= nowSec) {
      map.delete(k)
      continue
    }
    map.set(k, {
      name: c.name,
      value: c.value,
      domain: c.domain.toLowerCase(),
      path: c.path || '/',
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      sameSite: c.sameSite,
      ...(c.expirationDate !== undefined ? { expirationDate: c.expirationDate } : {})
    })
  }
  return [...map.values()].slice(0, 200)
}

export function saveSourceCookies(
  db: SqlDb,
  sourceId: string,
  origin: string,
  cookies: StoredCookie[],
  userAgent = '',
  mode: 'merge' | 'replace' = 'merge'
): { count: number; updatedAt: number } {
  const sid = normalizeSourceId(sourceId)
  const normOrigin = normalizeCookieOrigin(origin)
  const existing = mode === 'merge' ? loadSourceCookies(db, sid, normOrigin) : { cookies: [], userAgent: '' }
  const merged = mode === 'merge' ? mergeCookies(existing.cookies, cookies) : mergeCookies([], cookies)
  const ua = userAgent.trim() || existing.userAgent || ''
  const now = Date.now()
  db.prepare(
    `INSERT INTO source_cookies (source_id, origin, cookie_json, user_agent, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(source_id, origin) DO UPDATE SET
       cookie_json = excluded.cookie_json,
       user_agent = CASE WHEN excluded.user_agent != '' THEN excluded.user_agent ELSE source_cookies.user_agent END,
       updated_at = excluded.updated_at`
  ).run(sid, normOrigin, encodeCookieList(db, merged), ua, now)
  return { count: merged.length, updatedAt: now }
}

export function loadSourceCookies(
  db: SqlDb,
  sourceId: string,
  origin?: string
): { cookies: StoredCookie[]; userAgent: string; updatedAt: number } {
  const sid = normalizeSourceId(sourceId)
  if (origin) {
    const normOrigin = normalizeCookieOrigin(origin)
    const row = db
      .prepare('SELECT cookie_json, user_agent, updated_at FROM source_cookies WHERE source_id = ? AND origin = ?')
      .get(sid, normOrigin) as { cookie_json: string; user_agent: string; updated_at: number } | undefined
    if (!row) return { cookies: [], userAgent: '', updatedAt: 0 }
    return {
      cookies: decodeCookieList(db, row.cookie_json),
      userAgent: String(row.user_agent ?? ''),
      updatedAt: Number(row.updated_at) || 0
    }
  }
  const rows = db
    .prepare('SELECT cookie_json, user_agent, updated_at FROM source_cookies WHERE source_id = ? ORDER BY updated_at DESC')
    .all(sid) as Array<{ cookie_json: string; user_agent: string; updated_at: number }>
  const all: StoredCookie[] = []
  let ua = ''
  let latest = 0
  for (const row of rows) {
    all.push(...decodeCookieList(db, row.cookie_json))
    if (!ua && row.user_agent) ua = String(row.user_agent)
    latest = Math.max(latest, Number(row.updated_at) || 0)
  }
  return { cookies: mergeCookies([], all), userAgent: ua, updatedAt: latest }
}

export function clearSourceCookies(db: SqlDb, sourceId: string, origin?: string): number {
  const sid = normalizeSourceId(sourceId)
  if (origin) {
    const normOrigin = normalizeCookieOrigin(origin)
    return Number(db.prepare('DELETE FROM source_cookies WHERE source_id = ? AND origin = ?').run(sid, normOrigin).changes)
  }
  return Number(db.prepare('DELETE FROM source_cookies WHERE source_id = ?').run(sid).changes)
}

export function listSourceCookieStatus(db: SqlDb, sourceId?: string): SourceCookieStatus[] {
  const rows = (sourceId
    ? db
        .prepare('SELECT source_id, origin, cookie_json, user_agent, updated_at FROM source_cookies WHERE source_id = ? ORDER BY updated_at DESC')
        .all(normalizeSourceId(sourceId))
    : db
        .prepare('SELECT source_id, origin, cookie_json, user_agent, updated_at FROM source_cookies ORDER BY source_id, updated_at DESC')
        .all()) as Array<{ source_id: string; origin: string; cookie_json: string; user_agent: string; updated_at: number }>
  return rows.map((row) => ({
    sourceId: row.source_id,
    origin: row.origin,
    count: decodeCookieList(db, row.cookie_json).length,
    updatedAt: Number(row.updated_at) || 0,
    hasUserAgent: Boolean(row.user_agent)
  }))
}

export function cookieMatchesUrl(cookie: StoredCookie, target: URL, nowSec = Date.now() / 1000): boolean {
  if (cookie.expirationDate !== undefined && cookie.expirationDate <= nowSec) return false
  if (cookie.secure && target.protocol !== 'https:') return false
  const host = target.hostname.toLowerCase()
  const dom = cookie.domain.toLowerCase().replace(/^\./, '')
  if (host !== dom && !host.endsWith('.' + dom)) return false
  const cookiePath = cookie.path || '/'
  if (cookiePath !== '/' && !target.pathname.startsWith(cookiePath)) return false
  return true
}

export function buildCookieHeader(cookies: StoredCookie[], targetUrl: string): string {
  let target: URL
  try {
    target = new URL(targetUrl)
  } catch {
    return ''
  }
  const matched = cookies.filter((c) => cookieMatchesUrl(c, target))
  return matched.map((c) => `${c.name}=${c.value}`).join('; ')
}

export function parseSetCookieHeaders(setCookies: string[], requestUrl: string): StoredCookie[] {
  let reqUrl: URL
  try {
    reqUrl = new URL(requestUrl)
  } catch {
    return []
  }
  const out: StoredCookie[] = []
  for (const raw of setCookies) {
    const parts = raw.split(';').map((s) => s.trim()).filter(Boolean)
    if (!parts.length) continue
    const eq = parts[0].indexOf('=')
    if (eq <= 0) continue
    const name = parts[0].slice(0, eq).trim()
    const value = parts[0].slice(eq + 1).trim()
    if (!name) continue
    const cookie: StoredCookie = {
      name,
      value,
      domain: reqUrl.hostname.toLowerCase(),
      path: '/'
    }
    for (const attr of parts.slice(1)) {
      const idx = attr.indexOf('=')
      const k = (idx >= 0 ? attr.slice(0, idx) : attr).trim().toLowerCase()
      const v = idx >= 0 ? attr.slice(idx + 1).trim() : ''
      if (k === 'domain' && v) {
        const cleanDom = v.replace(/^\./, '').toLowerCase()
        if (reqUrl.hostname.toLowerCase() === cleanDom || reqUrl.hostname.toLowerCase().endsWith('.' + cleanDom)) {
          cookie.domain = cleanDom
        }
      } else if (k === 'path' && v.startsWith('/')) {
        cookie.path = v
      } else if (k === 'secure') {
        cookie.secure = true
      } else if (k === 'httponly') {
        cookie.httpOnly = true
      } else if (k === 'max-age') {
        const secs = Number(v)
        if (Number.isFinite(secs)) cookie.expirationDate = Date.now() / 1000 + secs
      } else if (k === 'expires') {
        const ts = Date.parse(v)
        if (Number.isFinite(ts)) cookie.expirationDate = ts / 1000
      } else if (k === 'samesite') {
        const low = v.toLowerCase()
        if (low === 'strict' || low === 'lax') cookie.sameSite = low
        else if (low === 'none') cookie.sameSite = 'no_restriction'
      }
    }
    out.push(cookie)
  }
  return out
}
