import { randomBytes } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { applyHlsUnwrap, applyImageDecrypt, type HlsUnwrapRule, type ImageDecryptRule } from './media-transforms.ts'
import { isOriginAllowed, isPrivateOrLoopbackHost } from '../network/url-policy.ts'

export interface MediaProxyTarget {
  url: string
  sourceId?: string
  kind?: 'video' | 'hls' | 'image' | 'segment' | 'key'
  headers?: Record<string, string>
  allowedOrigins?: readonly string[]
  contentRating?: 'general' | 'adult'
  imageDecrypt?: ImageDecryptRule
  hlsUnwrap?: HlsUnwrapRule
  ttlMs?: number
}

interface TokenEntry extends MediaProxyTarget {
  expiresAt: number
  session: string
  children?: Map<string, TokenEntry>
  childIds?: Map<string, string>
}

export interface MediaProxyDeps {
  fetcher: (sourceId: string | undefined, url: string, init: RequestInit) => Promise<Response>
  isHentaiHidden: () => boolean
  /** 仅用于纯 Node 单元测试本地 mock 服务，生产环境永远为 false */
  allowLoopbackForTest?: boolean
  maxTokens?: number
  defaultTtlMs?: number
  loopbackIdleMs?: number
}

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const MAX_REDIRECTS = 5
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024
const MAX_SESSION_URLS = 50_000
const MAX_CHILD_URLS = 100_000
const MAX_TRANSFORM_BYTES = 32 * 1024 * 1024
const MEDIA_HEADER_TIMEOUT_MS = 20_000

async function readBoundedBuffer(response: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(response.headers.get('content-length') || 0)
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => { /* best-effort */ })
    return null
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || !value.byteLength) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => { /* best-effort */ })
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

function isPrivateHost(hostname: string): boolean {
  return isPrivateOrLoopbackHost(hostname)
}

function originMatches(rawUrl: string, allowed?: readonly string[]): boolean {
  if (!allowed || !allowed.length) return true
  return isOriginAllowed(rawUrl, allowed)
}

function sanitizeMediaHeaders(raw?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw) return out
  for (const [k, v] of Object.entries(raw)) {
    const low = k.trim().toLowerCase()
    // 媒体代理允许 Referer / Origin / User-Agent / Accept / Accept-Language；严禁随意注入敏感 Cookie/Authorization 跨站外泄
    if (['referer', 'origin', 'user-agent', 'accept', 'accept-language'].includes(low) && typeof v === 'string' && v.trim()) {
      out[k] = v.trim()
    }
  }
  return out
}

export function isM3u8Response(url: string, contentType: string): boolean {
  if (/mpegurl|x-mpegurl/i.test(contentType)) return true
  try {
    return /\.m3u8$/i.test(new URL(url).pathname)
  } catch {
    return false
  }
}

export function rewriteM3u8Playlist(
  text: string,
  baseUrl: string,
  toProxyUrl: (absUrl: string, kind: 'hls' | 'segment' | 'key') => string
): string {
  const resolveAbs = (raw: string): string => {
    const trimmed = raw.trim()
    if (!trimmed) return ''
    return new URL(trimmed, baseUrl).href
  }
  const lines = text.split(/\r?\n/)
  const out: string[] = []
  let nextIsVariant = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      out.push(line)
      continue
    }
    if (trimmed.startsWith('#')) {
      if (trimmed.startsWith('#EXT-X-STREAM-INF')) nextIsVariant = true
      // 重写 #EXT-X-KEY / #EXT-X-MAP / #EXT-X-MEDIA 中的 URI="..."
      const rewritten = line.replace(/URI="([^"]+)"/gi, (_m, uri: string) => {
        try {
          const abs = resolveAbs(uri)
          const subKind = /^#EXT-X-(?:SESSION-)?KEY:/.test(trimmed) ? 'key' : trimmed.startsWith('#EXT-X-MEDIA:') || /\.m3u8(?:\?|$)/i.test(abs) ? 'hls' : 'segment'
          return `URI="${toProxyUrl(abs, subKind)}"`
        } catch {
          return _m
        }
      })
      out.push(rewritten)
      continue
    }
    try {
      const abs = resolveAbs(trimmed)
      const subKind = nextIsVariant || /\.m3u8(?:\?|$)/i.test(abs) ? 'hls' : 'segment'
      nextIsVariant = false
      out.push(toProxyUrl(abs, subKind))
    } catch {
      nextIsVariant = false
      out.push(line)
    }
  }
  return out.join('\n')
}

export class MediaProxyService {
  private readonly deps: MediaProxyDeps
  private readonly tokens = new Map<string, TokenEntry>()
  private childCount = 0
  private readonly maxTokens: number
  private readonly defaultTtlMs: number
  private readonly loopbackIdleMs: number
  private loopbackServer: http.Server | null = null
  private loopbackPort = 0
  private loopbackTimer: ReturnType<typeof setTimeout> | null = null
  private activeLoopbackStreams = 0

  constructor(deps: MediaProxyDeps) {
    this.deps = deps
    this.maxTokens = deps.maxTokens ?? 2048
    this.defaultTtlMs = deps.defaultTtlMs ?? 6 * 60 * 60_000
    this.loopbackIdleMs = deps.loopbackIdleMs ?? 15 * 60_000
  }

  private validateUrl(raw: string, allowedOrigins?: readonly string[]): URL {
    const url = new URL(raw)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('媒体地址无效')
    }
    if (!this.deps.allowLoopbackForTest && isPrivateHost(url.hostname)) {
      throw new Error('已拦截指向本机或内网的媒体地址')
    }
    if (!originMatches(url.href, allowedOrigins)) {
      throw new Error('媒体域名不在允许的白名单内')
    }
    return url
  }

  private dropSession(id: string): void {
    this.childCount -= this.tokens.get(id)?.children?.size ?? 0
    this.tokens.delete(id)
  }

  private prune(): void {
    const now = Date.now()
    for (const [k, v] of this.tokens) {
      if (v.expiresAt <= now) this.dropSession(k)
    }
    while (this.tokens.size >= this.maxTokens) {
      const oldest = this.tokens.keys().next().value
      if (!oldest) break
      this.dropSession(oldest)
    }
  }

  registerToken(target: MediaProxyTarget): { token: string; url: string; expiresAt: number } {
    const validated = this.validateUrl(target.url, target.allowedOrigins)
    this.prune()
    const token = randomBytes(18).toString('base64url')
    const expiresAt = Date.now() + (target.ttlMs ?? this.defaultTtlMs)
    this.tokens.set(token, {
      ...target,
      session: token,
      url: validated.href,
      headers: sanitizeMediaHeaders(target.headers),
      expiresAt
    })
    return { token, url: `baoyi://media-proxy/${token}`, expiresAt }
  }

  private lookup(token: string): TokenEntry | null {
    const session = token.slice(0, 24)
    const root = this.tokens.get(session)
    if (!root) return null
    const entry = session === token ? root : root.children?.get(token)
    if (!entry) return null
    if (entry.expiresAt <= Date.now()) {
      this.dropSession(session)
      return null
    }
    if (entry.contentRating === 'adult' && this.deps.isHentaiHidden()) {
      return null
    }
    this.tokens.delete(session)
    this.tokens.set(session, root)
    return entry
  }

  private async fetchWithGuards(
    entry: TokenEntry,
    rangeHeader: string | null,
    method: string,
    signal?: AbortSignal,
    omitReferer = false
  ): Promise<{ response: Response; finalUrl: string }> {
    let current = this.validateUrl(entry.url, entry.allowedOrigins)
    const baseHeaders: Record<string, string> = {
      'User-Agent': DEFAULT_UA,
      ...(entry.headers ?? {})
    }
    if (omitReferer) {
      delete baseHeaders.Referer
      delete baseHeaders.referer
      delete baseHeaders.Origin
      delete baseHeaders.origin
    }
    if (rangeHeader) baseHeaders.Range = rangeHeader

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const headerAbort = new AbortController()
      const timer = setTimeout(() => {
        headerAbort.abort(new Error('媒体服务器响应超时，请检查网络或代理设置'))
      }, MEDIA_HEADER_TIMEOUT_MS)
      const hopSignal = signal ? AbortSignal.any([signal, headerAbort.signal]) : headerAbort.signal
      let res: Response
      try {
        res = await this.deps.fetcher(entry.sourceId, current.href, {
          method,
          headers: baseHeaders,
          redirect: 'manual',
          signal: hopSignal
        })
      } finally {
        clearTimeout(timer)
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location')
        await res.body?.cancel().catch(() => { /* best-effort */ })
        if (!loc || hop === MAX_REDIRECTS) throw new Error('媒体重定向次数超限')
        current = this.validateUrl(new URL(loc, current).href, entry.allowedOrigins)
        continue
      }
      return { response: res, finalUrl: current.href }
    }
    throw new Error('媒体重定向次数超限')
  }

  private async serveEntry(
    entry: TokenEntry,
    method: string,
    rangeHeader: string | null,
    transport: 'protocol' | 'loopback',
    signal?: AbortSignal
  ): Promise<Response> {
    if (!['GET', 'HEAD'].includes(method)) {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    }
    let { response, finalUrl } = await this.fetchWithGuards(entry, rangeHeader, method, signal, false)
    // 无 Referer 自动回退一次（仅在带了 Referer 且返回 403 时触发）
    const hadReferer = Boolean(entry.headers && (entry.headers.Referer || entry.headers.referer))
    if (response.status === 403 && hadReferer) {
      await response.body?.cancel().catch(() => { /* best-effort */ })
      const retry = await this.fetchWithGuards(entry, rangeHeader, method, signal, true)
      response = retry.response
      finalUrl = retry.finalUrl
    }

    const contentType = response.headers.get('content-type') || ''
    const passHeaders = new Headers()
    for (const h of ['content-type', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const v = response.headers.get(h)
      if (v) passHeaders.set(h, v)
    }
    passHeaders.set('Cache-Control', 'no-store')
    passHeaders.set('X-Content-Type-Options', 'nosniff')

    if (!response.ok || method === 'HEAD') {
      const len = response.headers.get('content-length')
      if (len) passHeaders.set('Content-Length', len)
      await response.body?.cancel().catch(() => { /* best-effort */ })
      return new Response(null, { status: response.status, statusText: response.statusText, headers: passHeaders })
    }

    // 1. M3U8 清单自动改写（若声明了 png-chunk 解包，先解包 PNG 封装清单）
    if (entry.kind === 'hls' || isM3u8Response(finalUrl, contentType)) {
      const bounded = await readBoundedBuffer(response, MAX_PLAYLIST_BYTES)
      if (!bounded) {
        return new Response('播放清单体积超出限制', { status: 502 })
      }
      let rawBuf: Buffer = bounded
      if (entry.hlsUnwrap?.mode === 'png-chunk' && !rawBuf.toString('utf8').trimStart().startsWith('#EXTM3U')) {
        rawBuf = applyHlsUnwrap(rawBuf, entry.hlsUnwrap)
      }
      const playlistText = rawBuf.toString('utf8')
      if (!playlistText.includes('#EXTM3U') && !playlistText.includes('#EXT-X-')) {
        return new Response('来源返回的播放列表无效，请重新解析来源', {
          status: 502,
          headers: { 'Cache-Control': 'no-store' }
        })
      }
      // 主清单、子清单和分片共享同一有效期和容量槽；重复加载清单时复用地址。
      const root = this.lookup(entry.session)
      if (!root) return new Response(null, { status: 404 })
      const children = root.children ??= new Map()
      const childIds = root.childIds ??= new Map()
      let overflow = false
      const rewritten = rewriteM3u8Playlist(playlistText, finalUrl, (absUrl, subKind) => {
        const url = this.validateUrl(absUrl, root.allowedOrigins).href
        const key = `${subKind}:${url}`
        let token = childIds.get(key)
        if (!token) {
          if (children.size >= MAX_SESSION_URLS) { overflow = true; return '' }
          token = root.session + randomBytes(12).toString('base64url')
          childIds.set(key, token)
          children.set(token, {
            session: root.session, url, kind: subKind, sourceId: root.sourceId,
            headers: root.headers, allowedOrigins: root.allowedOrigins, contentRating: root.contentRating,
            hlsUnwrap: subKind === 'key' ? undefined : root.hlsUnwrap, expiresAt: root.expiresAt
          })
          this.childCount++
        }
        return transport === 'loopback' && this.loopbackPort
          ? `http://127.0.0.1:${this.loopbackPort}/p/${token}`
          : `baoyi://media-proxy/${token}`
      })
      if (overflow) {
        this.dropSession(root.session)
        return new Response('播放清单分片过多，请切换线路', { status: 502 })
      }
      for (const [id, other] of this.tokens) {
        if (this.childCount <= MAX_CHILD_URLS) break
        if (other !== root && other.children?.size) this.dropSession(id)
      }
      passHeaders.set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8')
      passHeaders.set('Content-Length', String(Buffer.byteLength(rewritten, 'utf8')))
      return new Response(rewritten, { status: 200, headers: passHeaders })
    }

    // 2. 声明式图片解密 / HLS 分片解包
    if ((entry.kind === 'image' && entry.imageDecrypt) || (entry.kind === 'segment' && entry.hlsUnwrap)) {
      const bounded = await readBoundedBuffer(response, MAX_TRANSFORM_BYTES)
      if (!bounded) return new Response('媒体分片体积超出限制', { status: 502 })
      let buf: Buffer = bounded
      if (entry.kind === 'image' && entry.imageDecrypt) buf = applyImageDecrypt(buf, entry.imageDecrypt)
      if (entry.kind === 'segment' && entry.hlsUnwrap) buf = applyHlsUnwrap(buf, entry.hlsUnwrap)
      passHeaders.set('Content-Length', String(buf.byteLength))
      if (entry.kind === 'segment' && entry.hlsUnwrap) passHeaders.set('Content-Type', 'video/mp2t')
      return new Response(new Uint8Array(buf), { status: 200, headers: passHeaders })
    }

    // 3. 普通媒体直通流（完整保留 206 / Range）
    const len = response.headers.get('content-length')
    if (len) passHeaders.set('Content-Length', len)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: passHeaders
    })
  }

  private withCors(response: Response): Response {
    const headers = new Headers(response.headers)
    headers.set('Access-Control-Allow-Origin', '*')
    headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
    headers.set('Access-Control-Allow-Headers', 'Range, Content-Type, Accept')
    headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type')
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  }

  /** 应用内协议处理：baoyi://media-proxy/<token>（空闲时不监听任何端口） */
  async handleProtocolRequest(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return this.withCors(new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } }))
    }
    try {
      const url = new URL(request.url)
      if (url.hostname !== 'media-proxy') return this.withCors(new Response(null, { status: 404 }))
      const token = url.pathname.replace(/^\/+/, '').split('/')[0] || ''
      const entry = this.lookup(token)
      if (!entry) return this.withCors(new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } }))
      const res = await this.serveEntry(entry, request.method, request.headers.get('range'), 'protocol', request.signal)
      return this.withCors(res)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return this.withCors(new Response(msg, { status: 502, headers: { 'Cache-Control': 'no-store' } }))
    }
  }

  private bumpLoopbackIdle(): void {
    if (this.loopbackTimer) clearTimeout(this.loopbackTimer)
    this.loopbackTimer = setTimeout(() => {
      if (this.activeLoopbackStreams <= 0) {
        void this.closeLoopback()
      }
    }, this.loopbackIdleMs)
    this.loopbackTimer.unref?.()
  }

  private async ensureLoopbackServer(): Promise<number> {
    if (this.loopbackServer && this.loopbackPort > 0) {
      this.bumpLoopbackIdle()
      return this.loopbackPort
    }
    const server = http.createServer((req, res) => {
      void this.handleLoopbackHttp(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        const addr = server.address()
        this.loopbackPort = typeof addr === 'object' && addr ? addr.port : 0
        this.loopbackServer = server
        resolve()
      })
    })
    this.bumpLoopbackIdle()
    return this.loopbackPort
  }

  private async handleLoopbackHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.activeLoopbackStreams++
    this.bumpLoopbackIdle()
    const controller = new AbortController()
    req.once('close', () => controller.abort())
    try {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1')
      const m = /^\/p\/([A-Za-z0-9_-]+)$/.exec(parsed.pathname)
      const entry = m ? this.lookup(m[1]) : null
      if (!entry) {
        res.writeHead(404, { 'Cache-Control': 'no-store' })
        res.end()
        return
      }
      const response = await this.serveEntry(
        entry,
        req.method || 'GET',
        typeof req.headers.range === 'string' ? req.headers.range : null,
        'loopback',
        controller.signal
      )
      const headers: Record<string, string> = {}
      response.headers.forEach((v, k) => {
        headers[k] = v
      })
      res.writeHead(response.status, headers)
      if (!response.body || req.method === 'HEAD') {
        res.end()
        return
      }
      const nodeStream = Readable.fromWeb(response.body as any)
      await new Promise<void>((resolve) => {
        nodeStream.on('error', () => {
          res.destroy()
          resolve()
        })
        res.on('close', resolve)
        res.on('finish', resolve)
        nodeStream.pipe(res)
      })
    } catch {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    } finally {
      this.activeLoopbackStreams = Math.max(0, this.activeLoopbackStreams - 1)
      this.bumpLoopbackIdle()
    }
  }

  /** 仅外部播放器（PotPlayer/MPV）与手机同看按需签发短生命周期 127.0.0.1 回环地址 */
  async issueLoopbackUrl(target: MediaProxyTarget): Promise<{ url: string; token: string; expiresAt: number }> {
    const port = await this.ensureLoopbackServer()
    const reg = this.registerToken({ ...target, ttlMs: target.ttlMs ?? 2 * 60 * 60_000 })
    return {
      url: `http://127.0.0.1:${port}/p/${reg.token}`,
      token: reg.token,
      expiresAt: reg.expiresAt
    }
  }

  get loopbackRunning(): boolean {
    return this.loopbackServer !== null && this.loopbackPort > 0
  }

  private async closeLoopback(): Promise<void> {
    if (this.loopbackTimer) {
      clearTimeout(this.loopbackTimer)
      this.loopbackTimer = null
    }
    const srv = this.loopbackServer
    this.loopbackServer = null
    this.loopbackPort = 0
    if (!srv) return
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }

  async stop(): Promise<void> {
    this.tokens.clear()
    this.childCount = 0
    await this.closeLoopback()
  }
}
