import { createHash } from 'node:crypto'
import type { SniffedMediaStream, SniffedStreamType, WebPageSampleSnapshot } from '../../../src/types/web-browser.ts'

const MAX_STREAMS = 80
const MIN_DIRECT_VIDEO_BYTES = 200 * 1024
const ALLOWED_HEADER_NAMES = new Set(['referer', 'origin', 'cookie', 'user-agent', 'authorization'])

const IGNORED_EXT_RE = /\.(?:ts|m4s|m4a|aac|mp3|vtt|srt|ass|png|jpe?g|gif|webp|svg|ico|css|js|woff2?|ttf|map)(?:$|\?)/i
const HLS_URL_RE = /\.m3u8(?:$|\?|#)/i
const DASH_URL_RE = /\.mpd(?:$|\?|#)/i
const MP4_URL_RE = /\.(?:mp4|webm|mov|mkv|flv|m4v)(?:$|\?|#)/i

const HLS_MIME_RE = /(?:application\/vnd\.apple\.mpegurl|application\/x-mpegurl|audio\/mpegurl)/i
const DASH_MIME_RE = /application\/dash\+xml/i
const VIDEO_MIME_RE = /^video\/(mp4|webm|quicktime|x-flv|x-matroska|ogg|x-m4v)/i

export function sanitizeSniffHeaders(
  raw: Record<string, string | string[] | undefined> | undefined,
  options?: { allowSensitive?: boolean }
): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {}
  const allowSensitive = options?.allowSensitive !== false
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const lower = k.toLowerCase()
    if (!ALLOWED_HEADER_NAMES.has(lower)) continue
    if (!allowSensitive && (lower === 'cookie' || lower === 'authorization')) continue
    const val = Array.isArray(v) ? v.join('; ') : String(v ?? '')
    const trimmed = val.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim()
    if (!trimmed) continue
    const canonical =
      lower === 'referer' ? 'Referer'
      : lower === 'origin' ? 'Origin'
      : lower === 'cookie' ? 'Cookie'
      : lower === 'user-agent' ? 'User-Agent'
      : 'Authorization'
    out[canonical] = trimmed.slice(0, 8192)
  }
  return out
}

function redactSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase()
    if (lower === 'cookie' || lower === 'authorization') continue
    out[k] = v
  }
  return out
}

export function classifySniffedStream(
  url: string,
  mimeType = '',
  contentLength = 0
): SniffedStreamType | null {
  if (!/^https?:\/\//i.test(url)) return null
  let pathname = ''
  try {
    pathname = new URL(url).pathname
  } catch {
    return null
  }
  const cleanMime = mimeType.split(';')[0].trim().toLowerCase()

  // 排除明显 HLS 分片 / 字幕 / 静态资源 / 初始化小段
  if (cleanMime === 'video/mp2t' || IGNORED_EXT_RE.test(pathname)) return null
  if (/\/init\.mp4$/i.test(pathname)) return null

  if (HLS_MIME_RE.test(cleanMime) || HLS_URL_RE.test(url)) return 'hls'
  if (DASH_MIME_RE.test(cleanMime) || DASH_URL_RE.test(url)) return 'dash'
  if (VIDEO_MIME_RE.test(cleanMime) || MP4_URL_RE.test(url)) {
    if (contentLength > 0 && contentLength < MIN_DIRECT_VIDEO_BYTES) return null
    return 'mp4'
  }
  return null
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

function buildStreamLabel(type: SniffedStreamType, contentLength: number): string {
  const base =
    type === 'hls' ? 'HLS 流 (m3u8)'
    : type === 'dash' ? 'DASH 流 (mpd)'
    : type === 'mp4' ? '直链视频 (MP4)'
    : '媒体流'
  const size = formatSize(contentLength)
  return size ? `${base} · ${size}` : base
}

export function createWebMediaSniffer(onChange?: (streams: SniffedMediaStream[]) => void) {
  const items = new Map<string, SniffedMediaStream>()
  const pendingHeaders = new Map<string, { headers: Record<string, string>; at: number }>()
  const jsonEndpoints = new Set<string>()
  let lastPageUrl = ''
  let lastPageTitle = ''
  let lastCoverUrl = ''

  const notify = () => {
    try {
      onChange?.(list())
    } catch {
      /* best-effort */
    }
  }

  function prunePending() {
    if (pendingHeaders.size < 400) return
    const cutoff = Date.now() - 120_000
    for (const [k, v] of pendingHeaders) {
      if (v.at < cutoff) pendingHeaders.delete(k)
    }
    while (pendingHeaders.size >= 400) {
      const oldest = pendingHeaders.keys().next().value
      if (!oldest) break
      pendingHeaders.delete(oldest)
    }
  }

  function setPageContext(ctx: { pageUrl?: string; pageTitle?: string; coverUrl?: string }) {
    if (ctx.pageUrl !== undefined) lastPageUrl = ctx.pageUrl
    if (ctx.pageTitle !== undefined) lastPageTitle = ctx.pageTitle
    if (ctx.coverUrl !== undefined) lastCoverUrl = ctx.coverUrl
  }

  function recordRequestHeaders(url: string, rawHeaders: Record<string, string | string[] | undefined>) {
    if (!/^https?:\/\//i.test(url)) return
    prunePending()
    const headers = sanitizeSniffHeaders(rawHeaders)
    pendingHeaders.set(url, { headers, at: Date.now() })
    const kind = classifySniffedStream(url)
    if (kind) {
      upsert(url, kind, '', 0, headers)
    }
  }

  function recordResponseHeaders(
    url: string,
    rawResponseHeaders: Record<string, string | string[] | undefined>,
    fallbackRequestHeaders?: Record<string, string | string[] | undefined>
  ) {
    if (!/^https?:\/\//i.test(url)) return
    let contentType = ''
    let contentLength = 0
    for (const [k, v] of Object.entries(rawResponseHeaders || {})) {
      const lower = k.toLowerCase()
      const first = Array.isArray(v) ? v[0] : v
      if (lower === 'content-type' && first) contentType = String(first)
      else if (lower === 'content-length' && first) {
        const n = Number(first)
        if (Number.isFinite(n) && n > 0) contentLength = n
      }
    }
    if (/application\/json/i.test(contentType) && jsonEndpoints.size < 30) {
      jsonEndpoints.add(url)
    }
    const kind = classifySniffedStream(url, contentType, contentLength)
    if (!kind) return
    const reqHeaders = pendingHeaders.get(url)?.headers ?? sanitizeSniffHeaders(fallbackRequestHeaders)
    upsert(url, kind, contentType.split(';')[0].trim(), contentLength, reqHeaders)
  }

  function upsert(
    url: string,
    streamType: SniffedStreamType,
    mimeType: string,
    contentLength: number,
    headers: Record<string, string>
  ) {
    let host = ''
    try {
      host = new URL(url).host
    } catch {
      return
    }
    const id = createHash('sha1').update(url).digest('hex').slice(0, 16)
    const prev = items.get(id)
    const mergedLength = contentLength > 0 ? contentLength : (prev?.contentLength ?? 0)
    const mergedMime = mimeType || prev?.mimeType || ''
    const mergedHeaders = { ...(prev?.headers ?? {}), ...headers }
    const next: SniffedMediaStream = {
      id,
      url,
      streamType,
      mimeType: mergedMime,
      contentLength: mergedLength,
      headers: mergedHeaders,
      pageUrl: prev?.pageUrl || lastPageUrl || mergedHeaders.Referer || '',
      pageTitle: prev?.pageTitle || lastPageTitle || host,
      coverUrl: prev?.coverUrl || lastCoverUrl || '',
      host,
      label: buildStreamLabel(streamType, mergedLength),
      detectedAt: prev?.detectedAt ?? Date.now()
    }
    items.delete(id)
    items.set(id, next)
    while (items.size > MAX_STREAMS) {
      const oldest = items.keys().next().value
      if (!oldest) break
      items.delete(oldest)
    }
    notify()
  }

  function recordPageStream(input: {
    url: string
    audioUrl?: string
    streamType: SniffedStreamType
    label?: string
    mimeType?: string
    contentLength?: number
    pageUrl?: string
    pageTitle?: string
    coverUrl?: string
    headers?: Record<string, string>
  }) {
    if (!input.url || !/^https?:\/\//i.test(input.url)) return
    let host = ''
    try { host = new URL(input.url).host } catch { return }
    const id = createHash('sha1').update(input.url + (input.audioUrl || '')).digest('hex').slice(0, 16)
    const prev = items.get(id)
    const headers = sanitizeSniffHeaders(input.headers)
    const next: SniffedMediaStream = {
      id,
      url: input.url,
      ...(input.audioUrl && /^https?:\/\//i.test(input.audioUrl) ? { audioUrl: input.audioUrl } : {}),
      streamType: input.streamType,
      mimeType: input.mimeType || prev?.mimeType || '',
      contentLength: input.contentLength || prev?.contentLength || 0,
      headers: { ...(prev?.headers ?? {}), ...headers },
      pageUrl: input.pageUrl || prev?.pageUrl || lastPageUrl || '',
      pageTitle: input.pageTitle || prev?.pageTitle || lastPageTitle || host,
      coverUrl: input.coverUrl || prev?.coverUrl || lastCoverUrl || '',
      host,
      label: input.label || buildStreamLabel(input.streamType, input.contentLength || 0),
      detectedAt: prev?.detectedAt ?? Date.now()
    }
    items.delete(id)
    items.set(id, next)
    while (items.size > MAX_STREAMS) {
      const oldest = items.keys().next().value
      if (!oldest) break
      items.delete(oldest)
    }
    notify()
  }

  function list(): SniffedMediaStream[] {
    return [...items.values()]
      .sort((a, b) => b.detectedAt - a.detectedAt)
      .map(x => ({
        ...structuredClone(x),
        headers: redactSensitiveHeaders(x.headers)
      }))
  }

  function getStream(idOrUrl: string): { url: string; audioUrl?: string; headers: Record<string, string> } | null {
    if (!idOrUrl) return null
    const direct = items.get(idOrUrl)
    if (direct) return { url: direct.url, audioUrl: direct.audioUrl, headers: { ...direct.headers } }
    for (const item of items.values()) {
      if (item.url === idOrUrl) return { url: item.url, audioUrl: item.audioUrl, headers: { ...item.headers } }
    }
    return null
  }

  function getStreamHeaders(idOrUrl: string): Record<string, string> {
    const found = getStream(idOrUrl)
    if (found) return found.headers
    return { ...(pendingHeaders.get(idOrUrl)?.headers ?? {}) }
  }

  function clear() {
    items.clear()
    pendingHeaders.clear()
    jsonEndpoints.clear()
    notify()
  }

  function snapshot(htmlSnippet?: string): WebPageSampleSnapshot | null {
    if (!lastPageUrl && items.size === 0) return null
    return {
      pageUrl: lastPageUrl,
      pageTitle: lastPageTitle,
      coverUrl: lastCoverUrl,
      streams: list(),
      capturedAt: Date.now(),
      ...(htmlSnippet ? { htmlSnippet: htmlSnippet.slice(0, 64_000) } : {}),
      jsonEndpoints: [...jsonEndpoints].slice(0, 30)
    }
  }

  return {
    setPageContext,
    recordRequestHeaders,
    recordResponseHeaders,
    recordPageStream,
    list,
    getStream,
    getStreamHeaders,
    clear,
    snapshot
  }
}
