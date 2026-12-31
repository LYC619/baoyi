import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AppSettings, Episode, VideoItem, WatchStatus } from '../../../src/types/index.ts'
import type { SqlDb } from '../storage/schema.ts'
import {
  getEpisode,
  getVideo,
  listEpisodes,
  listVideos,
  syncSeriesStatus,
  updateEpisode,
  updateVideo
} from '../../kinds/video/db.ts'
import { listVideoAssets } from '../../kinds/video/library.ts'
import { persistVideoWorkBundle } from '../../kinds/video/local-sync.ts'
import { recordVideoWatchHistory } from '../../kinds/video/watch-history.ts'
import { HENTAI_CATEGORY } from '../../kinds/video/taxonomy.ts'
import { isRemoteVideoPath } from '../../kinds/video/remote-path.ts'

export interface LanNetworkAddress {
  ip: string
  name: string
  preferred: boolean
}

export interface LanWatchStatus {
  running: boolean
  port: number
  token: string
  selectedIp: string
  addresses: LanNetworkAddress[]
  url: string
  allowHentai: boolean
  hasPin: boolean
}

export interface LanWatchConfigureInput {
  selectedIp?: string
  allowHentai?: boolean
  pin?: string
  rotateToken?: boolean
}

interface PlayableTarget {
  key: string
  episodeId: string | null
  title: string
  label: string
  filePath: string
  fileName: string
  fileSize: number
  durationSec: number
  watchStatus: WatchStatus
  positionSec: number
  posterPath: string
  subtitles: Array<{ index: number; label: string; ext: string; filePath: string }>
}

const VIDEO_MIMES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg'
}

const IMAGE_MIMES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif'
}

const SUBTITLE_EXTS = new Set(['.srt', '.ass', '.ssa', '.vtt'])

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = parts
  if (a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

export function listLanAddresses(): LanNetworkAddress[] {
  const interfaces = os.networkInterfaces()
  const virtualPattern = /wsl|vethernet|hyper-v|vmware|virtualbox|vbox|tailscale|clash|meta|mihomo|sing-box|tun|tap|loopback|docker|zerotier/i
  const wifiOrLanPattern = /wi-?fi|wlan|无线|以太网|ethernet|en\d|eth\d/i
  const found: Array<LanNetworkAddress & { score: number }> = []
  const seen = new Set<string>()

  for (const [name, rows] of Object.entries(interfaces)) {
    for (const row of rows ?? []) {
      const family = String(row.family)
      if (row.internal || (family !== 'IPv4' && family !== '4')) continue
      if (!isPrivateLanIpv4(row.address) || seen.has(row.address)) continue
      seen.add(row.address)
      const isVirtual = virtualPattern.test(name)
      let score = isVirtual ? 10 : 50
      if (!isVirtual && row.address.startsWith('192.168.')) score += 30
      if (!isVirtual && wifiOrLanPattern.test(name)) score += 20
      found.push({
        ip: row.address,
        name,
        preferred: !isVirtual,
        score
      })
    }
  }

  found.sort((a, b) => b.score - a.score || a.ip.localeCompare(b.ip))
  return found.map(({ ip, name, preferred }) => ({ ip, name, preferred }))
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function findSiblingSubtitles(videoPath: string, cache?: Map<string, fs.Dirent[]>): PlayableTarget['subtitles'] {
  if (!videoPath || !path.isAbsolute(videoPath)) return []
  const dir = path.dirname(videoPath)
  const ext = path.extname(videoPath)
  const stem = path.basename(videoPath, ext).toLowerCase()
  if (!stem) return []
  let entries: fs.Dirent[] = []
  try {
    entries = cache?.get(dir) ?? fs.readdirSync(dir, { withFileTypes: true })
    cache?.set(dir, entries)
  } catch {
    return []
  }
  const matches: Array<{ label: string; ext: string; filePath: string }> = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const subExt = path.extname(entry.name).toLowerCase()
    if (!SUBTITLE_EXTS.has(subExt)) continue
    const baseLower = entry.name.slice(0, -subExt.length).toLowerCase()
    if (baseLower !== stem && !baseLower.startsWith(stem + '.') && !baseLower.startsWith(stem + '_') && !baseLower.startsWith(stem + '-')) {
      continue
    }
    const suffix = entry.name.slice(stem.length, -subExt.length).replace(/^[._-]+/, '').trim()
    matches.push({
      label: suffix || subExt.slice(1).toUpperCase(),
      ext: subExt,
      filePath: path.join(dir, entry.name)
    })
    if (matches.length >= 8) break
  }
  matches.sort((a, b) => a.filePath.localeCompare(b.filePath))
  return matches.map((m, index) => ({ index, ...m }))
}

export function srtToWebVtt(srtText: string): string {
  const normalized = srtText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const converted = normalized.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
  return `WEBVTT\n\n${converted}\n`
}

function assTimestamp(input: string): string | null {
  const match = /^(\d+):([0-5]\d):([0-5]\d)[.](\d{1,3})$/.exec(input.trim())
  return match ? `${match[1].padStart(2, '0')}:${match[2]}:${match[3]}.${match[4].padEnd(3, '0')}` : null
}

export function assToWebVtt(text: string): string {
  const cues: string[] = []
  let events = false
  let columns = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text']
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim()
    if (line.startsWith('[')) events = line.toLowerCase() === '[events]'
    if (!events) continue
    if (/^format:/i.test(line)) columns = line.slice(7).toLowerCase().split(',').map((column) => column.trim())
    if (!/^dialogue:/i.test(line) || columns.at(-1) !== 'text') continue
    const fields = line.slice(9).split(',')
    const start = assTimestamp(fields[columns.indexOf('start')] || '')
    const end = assTimestamp(fields[columns.indexOf('end')] || '')
    const caption = fields.slice(columns.length - 1).join(',').replace(/\{[^}]*\}/g, '')
      .replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').trim()
    if (start && end && caption) cues.push(`${start} --> ${end}\n${caption}`)
  }
  return `WEBVTT\n\n${cues.join('\n\n')}\n`
}

export function parseByteRange(rangeHeader: string | undefined, totalSize: number): { start: number; end: number } | 'invalid' | null {
  if (!rangeHeader) return null
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!match || totalSize <= 0) return 'invalid'
  const [, startStr, endStr] = match
  if (!startStr && !endStr) return 'invalid'
  let start: number
  let end: number
  if (!startStr) {
    const suffixLength = Number(endStr)
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return 'invalid'
    start = Math.max(0, totalSize - suffixLength)
    end = totalSize - 1
  } else {
    start = Number(startStr)
    end = endStr ? Number(endStr) : totalSize - 1
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || end < start) {
      return 'invalid'
    }
    end = Math.min(end, totalSize - 1)
  }
  return { start, end }
}

function parseCookies(header = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const rawVal = part.slice(idx + 1).trim()
    try {
      out[part.slice(0, idx).trim()] = decodeURIComponent(rawVal)
    } catch {
      out[part.slice(0, idx).trim()] = rawVal
    }
  }
  return out
}

function readJsonBody(req: IncomingMessage, maxBytes = 16_384): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error('请求内容超出上限'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        const parsed = text ? JSON.parse(text) : {}
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {})
      } catch {
        reject(new Error('请求格式无效'))
      }
    })
    req.on('error', reject)
  })
}

export interface LanMediaServerDeps {
  getDb: () => SqlDb
  getSettings: (db: SqlDb) => Pick<AppSettings, 'hide_hentai'>
  notifyLibraryChanged?: (resourceId?: string) => void
  host?: string
}

export class LanMediaServer {
  private server: http.Server | null = null
  private readonly sockets = new Set<import('node:net').Socket>()
  private readonly transfers = new Map<ServerResponse, { stream: fs.ReadStream; category: string }>()
  private port = 0
  private token = randomBytes(18).toString('base64url')
  private secretSalt = randomBytes(16).toString('hex')
  private selectedIp = ''
  private lifecycle = Promise.resolve()
  private allowHentai = false
  private pin = ''
  private pinFailures = new Map<string, { count: number; resetAt: number }>()
  /** P1-2：全局失败时间戳（滑动 60s 窗口），防多设备/多 IP 并行猜口令。 */
  private globalPinFailures: number[] = []
  static readonly SESSION_TTL_MS = 24 * 60 * 60_000
  static readonly MEDIA_SIG_TTL_MS = 6 * 60 * 60_000
  static readonly GLOBAL_FAILURE_LIMIT = 30
  static readonly PIN_MIN_LENGTH = 6
  private readonly deps: LanMediaServerDeps

  constructor(deps: LanMediaServerDeps) {
    this.deps = deps
  }

  /** P2-2：清掉过期失败记录，超过上限时淘汰最早插入的条目，避免表无限增长。 */
  prunePinFailures(now = Date.now(), max = 1024): void {
    for (const [ip, r] of this.pinFailures) if (r.resetAt <= now) this.pinFailures.delete(ip)
    while (this.pinFailures.size >= max) {
      const oldest = this.pinFailures.keys().next().value
      if (oldest === undefined) break
      this.pinFailures.delete(oldest)
    }
  }
  get pinFailureCount(): number { return this.pinFailures.size }
  recordPinFailureForTest(ip: string, resetAt: number): void { this.pinFailures.set(ip, { count: 1, resetAt }) }

  /** P1-2：单 IP 每分钟 8 次 + 全局每分钟 30 次，任一触发即拒绝。 */
  unlockThrottled(ip: string, now = Date.now()): boolean {
    this.prunePinFailures(now)
    this.globalPinFailures = this.globalPinFailures.filter((t) => t > now - 60_000)
    const r = this.pinFailures.get(ip)
    return this.globalPinFailures.length >= LanMediaServer.GLOBAL_FAILURE_LIMIT || Boolean(r && r.resetAt > now && r.count >= 8)
  }

  recordPinFailure(ip: string, now = Date.now()): void {
    const r = this.pinFailures.get(ip)
    this.pinFailures.set(ip, { count: r && r.resetAt > now ? r.count + 1 : 1, resetAt: now + 60_000 })
    this.globalPinFailures.push(now)
  }

  private effectiveAllowHentai(): boolean {
    const hiddenInSettings = this.deps.getSettings(this.deps.getDb()).hide_hentai === true
    return !hiddenInSettings && this.allowHentai
  }

  /** P1-1：会话凭证 = 签发时间.HMAC，24h 过期；改口令/轮换/重启（盐重生）即失效。 */
  computeAuthProof(issuedAt = Date.now()): string {
    if (!this.pin) return ''
    const mac = createHmac('sha256', this.secretSalt).update(`session:${this.token}:${this.pin}:${issuedAt}`).digest('base64url').slice(0, 32)
    return `${issuedAt}.${mac}`
  }

  verifyAuthProof(proof: string, now = Date.now()): boolean {
    if (!this.pin) return true
    const dot = proof.indexOf('.')
    if (dot <= 0) return false
    const issuedAt = Number(proof.slice(0, dot))
    if (!Number.isSafeInteger(issuedAt) || issuedAt > now + 60_000 || now - issuedAt > LanMediaServer.SESSION_TTL_MS) return false
    return safeEqual(proof, this.computeAuthProof(issuedAt))
  }

  private canonicalMediaScope(pathname: string): string {
    return pathname
      .split('/')
      .filter(Boolean)
      .map((s) => {
        try { return decodeURIComponent(s) } catch { return s }
      })
      .join('\0')
  }

  /** P1-1：外部播放器拿不到 Cookie，给单个媒体路径签发短效签名（6h，按解码后路径段绑定会话盐，免疫播放器重编码差异）。 */
  signMediaPath(pathname: string, now = Date.now()): string {
    if (!this.pin) return ''
    const exp = now + LanMediaServer.MEDIA_SIG_TTL_MS
    const scope = this.canonicalMediaScope(pathname)
    const sig = createHmac('sha256', this.secretSalt).update(`media:${this.token}:${scope}:${exp}`).digest('base64url').slice(0, 32)
    return `exp=${exp}&sig=${sig}`
  }

  verifyMediaSignature(pathname: string, url: URL, now = Date.now()): boolean {
    const exp = Number(url.searchParams.get('exp') ?? '')
    const sig = url.searchParams.get('sig') ?? ''
    if (!sig || !Number.isSafeInteger(exp) || exp < now || exp > now + LanMediaServer.MEDIA_SIG_TTL_MS + 60_000) return false
    const scope = this.canonicalMediaScope(pathname)
    const expected = createHmac('sha256', this.secretSalt).update(`media:${this.token}:${scope}:${exp}`).digest('base64url').slice(0, 32)
    return safeEqual(sig, expected)
  }

  private isPinUnlocked(req: IncomingMessage, _url: URL): boolean {
    if (!this.pin) return true
    const cookies = parseCookies(req.headers.cookie ?? '')
    const cookieProof = cookies.baoyi_lan_auth ?? ''
    return Boolean(cookieProof && this.verifyAuthProof(cookieProof))
  }

  status(): LanWatchStatus {
    const addresses = listLanAddresses()
    const bound = this.server?.address()
    const activeIp = bound && typeof bound !== 'string' ? bound.address : this.deps.host ||
      (addresses.some((address) => address.ip === this.selectedIp) ? this.selectedIp : addresses[0]?.ip) || '127.0.0.1'
    const running = Boolean(this.server && this.port > 0)
    const url = running ? `http://${activeIp}:${this.port}/s/${this.token}` : ''
    return {
      running,
      port: running ? this.port : 0,
      token: this.token,
      selectedIp: activeIp,
      addresses,
      url,
      allowHentai: this.effectiveAllowHentai(),
      hasPin: Boolean(this.pin)
    }
  }

  private change(action: () => Promise<LanWatchStatus>): Promise<LanWatchStatus> {
    const pending = this.lifecycle.then(action)
    this.lifecycle = pending.then(() => undefined, () => undefined)
    return pending
  }

  start(options: LanWatchConfigureInput = {}): Promise<LanWatchStatus> {
    return this.change(() => this.applyConfiguration(options, true))
  }

  private async listen(bindHost: string): Promise<LanWatchStatus> {
    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: '服务处理请求时出错' }))
        } else {
          res.destroy()
        }
      })
    })
    srv.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(0, bindHost, () => {
        srv.removeListener('error', reject)
        const addr = srv.address()
        this.port = typeof addr === 'object' && addr ? addr.port : 0
        this.server = srv
        resolve()
      })
    })
    return this.status()
  }

  configure(options: LanWatchConfigureInput): Promise<LanWatchStatus> {
    return this.change(() => this.applyConfiguration(options, Boolean(this.server)))
  }

  private async applyConfiguration(options: LanWatchConfigureInput, run: boolean): Promise<LanWatchStatus> {
    const address = options.selectedIp || this.status().selectedIp
    if (address !== '127.0.0.1' && !listLanAddresses().some((entry) => entry.ip === address)) {
      throw new Error('所选网卡已断开，请重新选择可用地址。')
    }
    const credentialsChanged = options.rotateToken || (options.pin !== undefined && options.pin.trim() !== this.pin)
    this.applyOptions(options)
    if (credentialsChanged) this.closeConnections()
    this.refreshPrivacy()
    const bound = this.server?.address()
    if (!run || (bound && typeof bound !== 'string' && bound.address === address)) return this.status()
    if (this.server) await this.closeListener()
    return this.listen(address)
  }

  private applyOptions(options: LanWatchConfigureInput): void {
    if (options.selectedIp !== undefined) {
      this.selectedIp = String(options.selectedIp).trim()
    }
    if (options.allowHentai !== undefined) {
      this.allowHentai = Boolean(options.allowHentai)
    }
    if (options.pin !== undefined) {
      const nextPin = String(options.pin).trim()
      if (nextPin.length > 16) throw new Error('访问口令长度不能超过 16 位')
      if (nextPin && nextPin.length < LanMediaServer.PIN_MIN_LENGTH) throw new Error(`访问口令至少 ${LanMediaServer.PIN_MIN_LENGTH} 位`)
      if (this.pin !== nextPin) {
        this.pin = nextPin
        this.secretSalt = randomBytes(16).toString('hex')
        this.pinFailures.clear()
        this.globalPinFailures = []
      }
    }
    if (options.rotateToken) {
      this.token = randomBytes(18).toString('base64url')
      this.secretSalt = randomBytes(16).toString('hex')
      this.pinFailures.clear()
      this.globalPinFailures = []
    }
  }

  stop(): Promise<LanWatchStatus> {
    return this.change(() => this.closeListener())
  }

  refreshPrivacy(): void {
    if (!this.effectiveAllowHentai()) this.closeTransfers(true)
  }

  private closeTransfers(privateOnly = false): void {
    for (const [res, transfer] of this.transfers) {
      if (privateOnly && transfer.category !== HENTAI_CATEGORY) continue
      transfer.stream.destroy()
      res.destroy()
      this.transfers.delete(res)
    }
  }

  private closeConnections(): void {
    this.closeTransfers()
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
  }

  private streamMedia(res: ServerResponse, item: VideoItem, filePath: string, range?: { start: number; end: number }): void {
    const stream = fs.createReadStream(filePath, { ...range, highWaterMark: 256 * 1024 })
    this.transfers.set(res, { stream, category: item.category })
    res.once('close', () => {
      this.transfers.delete(res)
      stream.destroy()
    })
    stream.once('error', () => res.destroy())
    stream.pipe(res)
  }

  private async closeListener(): Promise<LanWatchStatus> {
    const srv = this.server
    this.server = null
    this.port = 0
    this.pinFailures.clear()
    this.globalPinFailures = []
    if (!srv) return this.status()
    this.closeConnections()
    await new Promise<void>((resolve) => {
      srv.close(() => resolve())
    })
    return this.status()
  }

  private resolveVisibleWork(d: SqlDb, id: string): VideoItem | null {
    const item = getVideo(d, id)
    if (!item || item.is_archived || item.media_kind === 'audio') return null
    if (item.category === HENTAI_CATEGORY && !this.effectiveAllowHentai()) return null
    return item
  }

  private resolvePlayableTargets(d: SqlDb, item: VideoItem, requestedKey?: string, withSubtitles = true): PlayableTarget[] {
    if (item.storage_state === 'remote' && isRemoteVideoPath(item.path)) return []
    const selectedEpisode = requestedKey ? getEpisode(d, requestedKey) : null
    const episodes = !requestedKey ? listEpisodes(d, item.id) : selectedEpisode?.resource_id === item.id ? [selectedEpisode] : []
    const directoryCache = new Map<string, fs.Dirent[]>()
    const subtitlesFor = (file: string) => withSubtitles ? findSiblingSubtitles(file, directoryCache) : []
    const targets: PlayableTarget[] = []

    const fileValid = (p: string): { ok: boolean; size: number } => {
      if (!p || isRemoteVideoPath(p) || !path.isAbsolute(p)) return { ok: false, size: 0 }
      try {
        const st = fs.statSync(p)
        return st.isFile() ? { ok: true, size: st.size } : { ok: false, size: 0 }
      } catch {
        return { ok: false, size: 0 }
      }
    }

    if (episodes.length > 0) {
      for (const ep of episodes) {
        let candidatePath = ep.path
        let check = fileValid(candidatePath)
        if (!check.ok) {
          for (const asset of listVideoAssets(d, item.id, ep.id)) {
            if (asset.role !== 'video') continue
            const copy = fileValid(asset.path)
            if (!copy.ok) continue
            candidatePath = asset.path
            check = copy
            break
          }
        }
        if (!check.ok) continue
        const epLabel =
          ep.display_label?.trim() ||
          (ep.season > 0 ? `S${String(ep.season).padStart(2, '0')}E${String(ep.episode).padStart(2, '0')}` : `第 ${ep.episode} 集`)
        targets.push({
          key: ep.id,
          episodeId: ep.id,
          title: ep.title?.trim() || path.basename(candidatePath, path.extname(candidatePath)),
          label: epLabel,
          filePath: candidatePath,
          fileName: path.basename(candidatePath),
          fileSize: check.size || ep.file_size,
          durationSec: ep.duration_sec || 0,
          watchStatus: ep.watch_status,
          positionSec: ep.position_sec || 0,
          posterPath: ep.thumbnail_path || ep.poster_path || item.poster_path || '',
          subtitles: subtitlesFor(candidatePath)
        })
      }
      return targets
    }
    // A work with episodes must keep its episode association, including requests using an old asset URL.
    if (requestedKey && listEpisodes(d, item.id).length > 0) return targets

    const pushMovieFile = (key: string, filePath: string, label: string, durationSec = 0) => {
      if (requestedKey && requestedKey !== key) return
      const check = fileValid(filePath)
      if (!check.ok) return
      if (targets.some((t) => t.filePath.toLowerCase() === filePath.toLowerCase())) return
      targets.push({
        key,
        episodeId: null,
        title: item.name_zh || item.name_en || path.basename(filePath, path.extname(filePath)),
        label,
        filePath,
        fileName: path.basename(filePath),
        fileSize: check.size,
        durationSec: durationSec || item.duration_sec || 0,
        watchStatus: item.watch_status,
        positionSec: item.position_sec || 0,
        posterPath: item.poster_path || item.thumbnail_path || '',
        subtitles: subtitlesFor(filePath)
      })
    }

    if (item.parts?.length) {
      item.parts.forEach((part, idx) => {
        pushMovieFile(`part-${idx}`, part.path, part.label || `分卷 ${idx + 1}`, part.duration_sec)
      })
    }
    if (item.path) {
      pushMovieFile('main', item.path, '正片', item.duration_sec)
    }
    const assets = !requestedKey || requestedKey.startsWith('asset-') ? listVideoAssets(d, item.id).filter((asset) => asset.role === 'video') : []
    for (let idx = 0; idx < assets.length; idx++) {
      pushMovieFile(`asset-${idx}`, assets[idx].path, assets[idx].quality || `版本 ${idx + 1}`)
    }
    return targets
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')

    const method = req.method ?? 'GET'
    if (!['GET', 'HEAD', 'POST'].includes(method)) {
      res.writeHead(405).end()
      return
    }

    const hostHeader = req.headers.host || '127.0.0.1'
    let url: URL
    try {
      url = new URL(req.url || '/', `http://${hostHeader}`)
    } catch {
      res.writeHead(400).end()
      return
    }
    const segments = url.pathname.split('/').filter(Boolean).map((s) => {
      try { return decodeURIComponent(s) } catch { return s }
    })

    if (segments[0] !== 's' || !segments[1] || !safeEqual(segments[1], this.token)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('链接已失效，请在电脑端「手机同看」窗口重新扫码。')
      return
    }

    const subPath = segments.slice(2)

    // 1. Entry HTML page
    if (subPath.length === 0 && (method === 'GET' || method === 'HEAD')) {
      const html = renderMobileWebHtml({
        basePath: `/s/${this.token}`,
        allowHentai: this.effectiveAllowHentai(),
        requiresPin: Boolean(this.pin),
        unlocked: this.isPinUnlocked(req, url)
      })
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(method === 'HEAD' ? undefined : html)
      return
    }

    // 2. PIN unlock endpoint
    if (subPath[0] === 'api' && subPath[1] === 'unlock' && method === 'POST') {
      const remoteIp = req.socket.remoteAddress || 'unknown'
      const now = Date.now()
      if (this.unlockThrottled(remoteIp, now)) {
        res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: '尝试次数过多，请一分钟后再试' }))
        return
      }
      const body = await readJsonBody(req)
      const submitted = String(body.pin ?? '').trim()
      if (!this.pin || safeEqual(submitted, this.pin)) {
        this.pinFailures.delete(remoteIp)
        const proof = this.computeAuthProof()
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': `baoyi_lan_auth=${encodeURIComponent(proof)}; Path=/s/${this.token}; Max-Age=${LanMediaServer.SESSION_TTL_MS / 1000}; HttpOnly; SameSite=Lax`
        })
        res.end(JSON.stringify({ ok: true }))
      } else {
        this.recordPinFailure(remoteIp, now)
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: '访问口令不正确' }))
      }
      return
    }

    // Require PIN unlock for all remaining endpoints if PIN is set
    const signedMedia = (subPath[0] === 'stream' || subPath[0] === 'sub') && Boolean(this.pin) && this.verifyMediaSignature(url.pathname, url)
    if (!signedMedia && !this.isPinUnlocked(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, locked: true, error: '请先输入访问口令' }))
      return
    }

    const d = this.deps.getDb()

    // 3. List videos
    if (subPath[0] === 'api' && subPath[1] === 'videos' && subPath.length === 2 && method === 'GET') {
      const hideHentai = !this.effectiveAllowHentai()
      const rawRows = hideHentai
        ? listVideos(d, {}, true)
        : [...listVideos(d, {}, false), ...listVideos(d, { type: 'hentai' }, false)]
      const seenIds = new Set<string>()
      const all = rawRows.filter((v) => {
        if (v.storage_state === 'remote' || v.is_archived || v.media_kind === 'audio' || seenIds.has(v.id)) return false
        seenIds.add(v.id)
        return true
      })
      // P2-1：集数一次聚合查询，海报只做异步存在检查，不再逐条同步查库/查盘
      const counts = new Map<string, { total: number; avail: number }>()
      for (const row of d.prepare("SELECT resource_id AS id, COUNT(*) AS total, SUM(CASE WHEN path IS NOT NULL AND path <> '' THEN 1 ELSE 0 END) AS avail FROM episode GROUP BY resource_id").all() as Array<{ id: string; total: number; avail: number }>) {
        counts.set(row.id, { total: Number(row.total) || 0, avail: Number(row.avail) || 0 })
      }
      const exists = (p: string | null | undefined) => p && path.isAbsolute(p)
        ? fs.promises.access(p).then(() => true, () => false) : Promise.resolve(false)
      const posters = await Promise.all(all.map(async (v) => (await exists(v.poster_path)) || (await exists(v.thumbnail_path))))
      const items = all.map((v, index) => {
        const count = v.video_type === 'series' ? counts.get(v.id) ?? { total: 0, avail: 0 } : { total: 0, avail: 0 }
        const episodes = { length: count.total }
        const availableEpisodes = count.avail
        const hasPoster = posters[index]
        return {
          id: v.id,
          title: v.name_zh || v.name_en || v.file_name,
          subTitle: v.name_zh && v.name_en && v.name_zh !== v.name_en ? v.name_en : '',
          category: v.category || '其他',
          videoType: v.video_type,
          year: v.year || 0,
          rating: v.rating || 0,
          watchStatus: v.watch_status,
          episodeCount: availableEpisodes || (v.video_type === 'series' ? episodes.length : 1),
          hasPoster,
          updatedAt: v.last_watched_at || v.updated_at || v.created_at || 0
        }
      })
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(JSON.stringify({ ok: true, allowHentai: !hideHentai, items }))
      return
    }

    // 4. Work detail & playable targets
    if (subPath[0] === 'api' && subPath[1] === 'videos' && subPath[2] && subPath.length === 3 && method === 'GET') {
      const item = this.resolveVisibleWork(d, subPath[2])
      if (!item) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: '未找到该作品' }))
        return
      }
      const targets = this.resolvePlayableTargets(d, item)
      const signed = (p: string, query = ''): string => {
        const sig = this.signMediaPath(p)
        const q = [query, sig].filter(Boolean).join('&')
        return q ? `${p}?${q}` : p
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(
        JSON.stringify({
          ok: true,
          work: {
            id: item.id,
            title: item.name_zh || item.name_en || item.file_name,
            subTitle: item.name_en || '',
            category: item.category || '其他',
            videoType: item.video_type,
            year: item.year || 0,
            description: item.description || item.summary || '',
            watchStatus: item.watch_status,
            tags: item.category === HENTAI_CATEGORY ? (item.hanime_tags ?? item.tags ?? []) : (item.tags ?? [])
          },
          targets: targets.map((t) => ({
            key: t.key,
            episodeId: t.episodeId,
            title: t.title,
            label: t.label,
            fileName: t.fileName,
            fileSize: t.fileSize,
            durationSec: t.durationSec,
            watchStatus: t.watchStatus,
            positionSec: t.positionSec,
            streamPath: signed(`/s/${this.token}/stream/${encodeURIComponent(item.id)}/${encodeURIComponent(t.key)}/${encodeURIComponent(t.fileName)}`),
            subtitles: t.subtitles.map((sub) => ({
              index: sub.index,
              label: sub.label,
              ext: sub.ext,
              url: signed(`/s/${this.token}/sub/${encodeURIComponent(item.id)}/${encodeURIComponent(t.key)}/${sub.index}${sub.ext}`),
              vttUrl: signed(`/s/${this.token}/sub/${encodeURIComponent(item.id)}/${encodeURIComponent(t.key)}/${sub.index}.vtt`, 'format=vtt')
            }))
          }))
        })
      )
      return
    }

    // 5. Progress & watch status sync back to baoyi.db
    if (subPath[0] === 'api' && subPath[1] === 'progress' && method === 'POST') {
      const body = await readJsonBody(req)
      const resourceId = String(body.resourceId ?? '').trim()
      const episodeId = body.episodeId ? String(body.episodeId).trim() : ''
      const statusRaw = body.watchStatus ? String(body.watchStatus) : ''
      const validStatuses: WatchStatus[] = ['unwatched', 'watching', 'watched', 'dropped']
      const watchStatus = validStatuses.includes(statusRaw as WatchStatus) ? (statusRaw as WatchStatus) : undefined
      const positionSec =
        typeof body.positionSec === 'number' && Number.isFinite(body.positionSec) && body.positionSec >= 0
          ? Math.floor(body.positionSec)
          : undefined

      const item = this.resolveVisibleWork(d, resourceId)
      if (!item) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: '未找到该作品' }))
        return
      }

      const now = Date.now()
      if (episodeId) {
        const ep = getEpisode(d, episodeId)
        if (!ep || ep.resource_id !== item.id) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: '未找到对应集数' }))
          return
        }
        const patch: Partial<Episode> = { watched_at: now }
        if (watchStatus) {
          patch.watch_status = watchStatus
        } else if (ep.watch_status === 'unwatched' && body.startedPlayback) {
          patch.watch_status = 'watching'
        }
        if (positionSec !== undefined) patch.position_sec = positionSec
        updateEpisode(d, ep.id, patch)
        syncSeriesStatus(d, item.id)
      } else {
        const patch: Partial<VideoItem> = { last_watched_at: now }
        if (watchStatus) {
          patch.watch_status = watchStatus
        } else if (item.watch_status === 'unwatched' && body.startedPlayback) {
          patch.watch_status = 'watching'
        }
        if (positionSec !== undefined) patch.position_sec = positionSec
        updateVideo(d, item.id, patch)
      }

      if (d.prepare('SELECT resource_id FROM video_directories WHERE resource_id = ?').get(item.id)) {
        try { persistVideoWorkBundle(d, item.id) } catch { /* best-effort bundle sync */ }
      }
      try {
        recordVideoWatchHistory(d, {
          entryKind: 'library',
          resourceId: item.id,
          episodeId: episodeId || undefined,
          positionSec: positionSec ?? undefined,
          watchedAt: now
        })
      } catch { /* best-effort */ }
      this.deps.notifyLibraryChanged?.(item.id)

      const updatedItem = getVideo(d, item.id)
      const updatedEp = episodeId ? getEpisode(d, episodeId) : null
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          ok: true,
          workWatchStatus: updatedItem?.watch_status ?? item.watch_status,
          episodeWatchStatus: updatedEp?.watch_status ?? null,
          positionSec: updatedEp ? updatedEp.position_sec : (updatedItem?.position_sec ?? 0)
        })
      )
      return
    }

    // 6. Poster image serving
    if (subPath[0] === 'poster' && subPath[1] && (method === 'GET' || method === 'HEAD')) {
      const item = this.resolveVisibleWork(d, subPath[1])
      if (!item) {
        res.writeHead(404).end()
        return
      }
      const candidates = [item.poster_path, item.thumbnail_path].filter(Boolean) as string[]
      if (!candidates.length) {
        const firstEp = listEpisodes(d, item.id).find((e) => e.poster_path || e.thumbnail_path)
        if (firstEp?.poster_path) candidates.push(firstEp.poster_path)
        if (firstEp?.thumbnail_path) candidates.push(firstEp.thumbnail_path)
      }
      const posterFile = candidates.find((p) => path.isAbsolute(p) && fs.existsSync(p) && fs.statSync(p).isFile())
      if (!posterFile) {
        res.writeHead(404).end()
        return
      }
      const stat = fs.statSync(posterFile)
      const mime = IMAGE_MIMES[path.extname(posterFile).toLowerCase()] || 'image/jpeg'
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': stat.size,
        'Cache-Control': 'private, max-age=300'
      })
      if (method === 'HEAD') {
        res.end()
        return
      }
      const stream = fs.createReadStream(posterFile)
      stream.on('error', () => res.destroy())
      res.on('close', () => stream.destroy())
      stream.pipe(res)
      return
    }

    // 7. Subtitle serving (with optional SRT -> WebVTT conversion for web player)
    if (subPath[0] === 'sub' && subPath[1] && subPath[2] && subPath[3] && (method === 'GET' || method === 'HEAD')) {
      const item = this.resolveVisibleWork(d, subPath[1])
      if (!item) {
        res.writeHead(404).end()
        return
      }
      const [target] = this.resolvePlayableTargets(d, item, subPath[2])
      const subIdxMatch = /^(\d+)/.exec(subPath[3])
      const subIdx = subIdxMatch ? Number(subIdxMatch[1]) : -1
      const sub = target?.subtitles.find((s) => s.index === subIdx)
      if (!sub || !fs.existsSync(sub.filePath)) {
        res.writeHead(404).end()
        return
      }
      const rawBuf = fs.readFileSync(sub.filePath)
      const rawText = rawBuf[0] === 0xff && rawBuf[1] === 0xfe ? rawBuf.toString('utf16le') : rawBuf.toString('utf8')
      const asVtt = url.searchParams.get('format') === 'vtt'
      let bodyText = rawText
      if (asVtt && sub.ext === '.srt') bodyText = srtToWebVtt(rawText)
      if (asVtt && (sub.ext === '.ass' || sub.ext === '.ssa')) bodyText = assToWebVtt(rawText)
      const contentType =
        asVtt || sub.ext === '.vtt'
          ? 'text/vtt; charset=utf-8'
          : 'text/plain; charset=utf-8'
      const outBuf = Buffer.from(bodyText, 'utf8')
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': outBuf.length,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      })
      res.end(method === 'HEAD' ? undefined : outBuf)
      return
    }

    // 8. Media byte-range streaming (HTTP 206 Partial Content for MX Player HW+ seeking)
    if (subPath[0] === 'stream' && subPath[1] && subPath[2] && (method === 'GET' || method === 'HEAD')) {
      const item = this.resolveVisibleWork(d, subPath[1])
      if (!item) {
        res.writeHead(404).end()
        return
      }
      const [target] = this.resolvePlayableTargets(d, item, subPath[2], false)
      if (!target || !fs.existsSync(target.filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('媒体文件不可用或尚未就绪')
        return
      }
      const stat = fs.statSync(target.filePath)
      if (!stat.isFile()) {
        res.writeHead(404).end()
        return
      }
      const totalSize = stat.size
      const ext = path.extname(target.filePath).toLowerCase()
      const mime = VIDEO_MIMES[ext] || 'application/octet-stream'
      const range = parseByteRange(req.headers.range, totalSize)

      if (range === 'invalid') {
        res.writeHead(416, {
          'Content-Range': `bytes */${totalSize}`,
          'Accept-Ranges': 'bytes'
        })
        res.end()
        return
      }

      if (range) {
        const chunkLen = range.end - range.start + 1
        res.writeHead(206, {
          'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunkLen,
          'Content-Type': mime,
          'Cache-Control': 'no-store'
        })
        if (method === 'HEAD') {
          res.end()
          return
        }
        this.streamMedia(res, item, target.filePath, range)
        return
      }

      res.writeHead(200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': totalSize,
        'Content-Type': mime,
        'Cache-Control': 'no-store'
      })
      if (method === 'HEAD') {
        res.end()
        return
      }
      this.streamMedia(res, item, target.filePath)
      return
    }

    res.writeHead(404).end()
  }
}

function renderMobileWebHtml(opts: {
  basePath: string
  allowHentai: boolean
  requiresPin: boolean
  unlocked: boolean
}): string {
  const bootJson = JSON.stringify(opts).replace(/</g, '\\u003c')
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>抱一 · 手机同看</title>
<style>
  :root {
    --bg: #111318;
    --card: #191c24;
    --card-hover: #222632;
    --line: rgba(255, 255, 255, 0.08);
    --text: #f1f3f8;
    --sub: #9ca3b4;
    --accent: #7c6af6;
    --accent-soft: rgba(124, 106, 246, 0.16);
    --ok: #38b27b;
    --target-size: 36px;
  }
  @media (pointer: coarse) {
    :root { --target-size: 44px; }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    overflow-wrap: break-word;
    padding-bottom: max(16px, env(safe-area-inset-bottom, 0px));
  }
  img, video { max-inline-size: 100%; block-size: auto; }
  h1, h2, h3 { text-wrap: balance; margin: 0; }
  button, select, input {
    font: inherit;
    color: inherit;
    min-block-size: var(--target-size);
  }
  .top {
    position: sticky;
    top: 0;
    z-index: 10;
    background: rgba(17, 19, 24, 0.92);
    backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--line);
    padding: max(12px, env(safe-area-inset-top, 0px)) 14px 10px;
  }
  .brand {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
  }
  .brand h1 { font-size: 17px; font-weight: 650; }
  .zero-badge {
    font-size: 12px;
    padding: 3px 8px;
    border-radius: 999px;
    background: rgba(56, 178, 123, 0.16);
    color: #6ee7b7;
  }
  .search-row {
    display: flex;
    gap: 8px;
    margin-bottom: 10px;
  }
  .search-input {
    flex: 1;
    min-inline-size: 0;
    padding: 0 12px;
    border-radius: 10px;
    border: 1px solid var(--line);
    background: var(--card);
    outline: none;
  }
  .search-input:focus { border-color: var(--accent); }
  .chips {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding-bottom: 2px;
    scrollbar-width: none;
  }
  .chips::-webkit-scrollbar { display: none; }
  .chip {
    flex: none;
    padding: 0 13px;
    min-block-size: 34px;
    border-radius: 999px;
    border: 1px solid var(--line);
    background: var(--card);
    color: var(--sub);
    font-size: 13px;
    cursor: pointer;
  }
  .chip.active {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
    font-weight: 600;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(136px, 1fr));
    gap: 12px;
    padding: 14px;
  }
  .work-card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 12px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    cursor: pointer;
    text-align: left;
    padding: 0;
  }
  .poster-wrap {
    position: relative;
    aspect-ratio: 2 / 3;
    width: 100%;
    background: linear-gradient(145deg, #252a38, #181b24);
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .poster-wrap img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .poster-letter {
    font-size: 34px;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.35);
  }
  .badge-status {
    position: absolute;
    left: 7px;
    bottom: 7px;
    padding: 2px 7px;
    border-radius: 6px;
    font-size: 11px;
    background: rgba(17, 19, 24, 0.85);
    color: #fff;
  }
  .badge-status.watched { background: rgba(56, 178, 123, 0.88); }
  .badge-status.watching { background: rgba(124, 106, 246, 0.9); }
  .work-meta { padding: 9px 10px 11px; }
  .work-title {
    font-size: 13.5px;
    font-weight: 560;
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .work-sub {
    margin-top: 4px;
    font-size: 11.5px;
    color: var(--sub);
  }
  .empty {
    padding: 48px 20px;
    text-align: center;
    color: var(--sub);
    font-size: 14px;
  }
  .pin-gate {
    max-width: 340px;
    margin: 56px auto;
    padding: 22px;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 14px;
    text-align: center;
  }
  .pin-gate input {
    width: 100%;
    margin: 14px 0 10px;
    padding: 0 12px;
    border-radius: 10px;
    border: 1px solid var(--line);
    background: var(--bg);
    text-align: center;
    font-size: 18px;
    letter-spacing: 3px;
  }
  .btn-primary {
    background: var(--accent);
    color: #fff;
    border: none;
    border-radius: 10px;
    padding: 0 14px;
    font-weight: 600;
    cursor: pointer;
  }
  .btn-ghost {
    background: rgba(255, 255, 255, 0.06);
    color: var(--text);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 0 12px;
    font-size: 13px;
    cursor: pointer;
  }
  .btn-ghost.active-watch {
    border-color: var(--ok);
    color: #6ee7b7;
    background: rgba(56, 178, 123, 0.14);
  }
  .detail-view {
    padding: 14px;
    max-width: 820px;
    margin: 0 auto;
  }
  .detail-nav {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 12px;
    flex-wrap: wrap;
  }
  .player-pref {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    color: var(--sub);
  }
  .player-pref select {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 0 8px;
    min-block-size: 36px;
  }
  .detail-head {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 14px;
    margin-bottom: 14px;
  }
  .detail-head h2 { font-size: 18px; margin-bottom: 6px; }
  .detail-desc {
    font-size: 13px;
    color: var(--sub);
    line-height: 1.55;
    margin: 8px 0 0;
  }
  .ep-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .ep-card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 12px;
  }
  .ep-top {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
  }
  .ep-title { font-size: 14.5px; font-weight: 560; }
  .ep-info { font-size: 12px; color: var(--sub); margin-top: 3px; }
  .ep-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .web-player-box {
    margin-bottom: 14px;
    background: #000;
    border-radius: 12px;
    overflow: hidden;
    border: 1px solid var(--line);
  }
  .web-player-box video {
    width: 100%;
    max-height: 62vh;
    display: block;
  }
  .web-player-bar {
    padding: 8px 12px;
    font-size: 12.5px;
    color: var(--sub);
    background: var(--card);
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .toast {
    position: fixed;
    left: 50%;
    bottom: max(20px, env(safe-area-inset-bottom, 0px));
    transform: translateX(-50%);
    background: rgba(25, 28, 36, 0.96);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: #fff;
    padding: 9px 16px;
    border-radius: 999px;
    font-size: 13px;
    z-index: 99;
    pointer-events: none;
  }
</style>
</head>
<body>
<div id="app"></div>
<script>
const BOOT = ${bootJson};
const state = {
  unlocked: BOOT.unlocked || !BOOT.requiresPin,
  items: [],
  keyword: '',
  filter: 'all',
  loading: false,
  activeWork: null,
  targets: [],
  webPlaying: null,
  playerMode: localStorage.getItem('baoyi.lan.player') || 'mx-auto',
  toastText: ''
};

let toastTimer = null;
function showToast(msg) {
  state.toastText = msg;
  renderToast();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { state.toastText = ''; renderToast(); }, 2400);
}
function renderToast() {
  let el = document.getElementById('toast-el');
  if (!state.toastText) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast-el';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = state.toastText;
}

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return v.toFixed(i >= 2 ? 1 : 0) + ' ' + units[i];
}
function statusText(s) {
  if (s === 'watched') return '已看';
  if (s === 'watching') return '在看';
  if (s === 'dropped') return '搁置';
  return '';
}

async function apiFetch(sub, init) {
  const res = await fetch(BOOT.basePath + sub, Object.assign({ credentials: 'same-origin' }, init));
  if (res.status === 401) {
    state.unlocked = false;
    render();
    throw new Error('需要口令验证');
  }
  return res.json();
}

async function loadList() {
  state.loading = true;
  render();
  try {
    const data = await apiFetch('/api/videos');
    if (data.ok) {
      state.items = data.items || [];
    }
  } catch (e) {
    showToast(e.message || '加载列表失败');
  } finally {
    state.loading = false;
    render();
  }
}

async function openWork(id) {
  try {
    const data = await apiFetch('/api/videos/' + encodeURIComponent(id));
    if (!data.ok) { showToast(data.error || '无法读取作品'); return; }
    state.activeWork = data.work;
    state.targets = data.targets || [];
    state.webPlaying = null;
    window.scrollTo(0, 0);
    render();
  } catch (e) {
    showToast(e.message || '读取失败');
  }
}

function buildMxIntentUrl(target, mode) {
  const streamAbs = location.origin + target.streamPath;
  const withoutScheme = streamAbs.replace(/^https?:\\/\\//i, '');
  const scheme = streamAbs.startsWith('https:') ? 'https' : 'http';
  const fullTitle = state.activeWork
    ? (state.targets.length > 1 ? state.activeWork.title + ' · ' + target.label + ' ' + target.title : state.activeWork.title)
    : target.title;
  const parts = [
    'Intent',
    'scheme=' + scheme,
    'action=android.intent.action.VIEW',
    'type=video/*',
    'S.title=' + encodeURIComponent(fullTitle)
  ];
  if (target.positionSec && target.positionSec > 5) {
    parts.push('i.position=' + Math.floor(target.positionSec * 1000));
  }
  if (mode === 'mx-ad') {
    parts.push('package=com.mxtech.videoplayer.ad');
    parts.push('S.browser_fallback_url=' + encodeURIComponent(location.href));
  } else if (mode === 'mx-pro') {
    parts.push('package=com.mxtech.videoplayer.pro');
    parts.push('S.browser_fallback_url=' + encodeURIComponent(location.href));
  }
  parts.push('end');
  return 'intent://' + withoutScheme + '#' + parts.join(';');
}

let progressQueue = Promise.resolve();
function syncProgress(target, patch) {
  const work = state.activeWork;
  if (!work) return Promise.resolve(false);
  const pending = progressQueue.then(() => saveProgress(work, target, patch));
  progressQueue = pending.catch(() => false);
  return pending;
}

async function saveProgress(work, target, patch) {
  try {
    const res = await apiFetch('/api/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceId: work.id,
        episodeId: target ? target.episodeId : null,
        ...patch
      })
    });
    if (!res.ok) throw new Error(res.error || '无法保存观看进度');
    work.watchStatus = res.workWatchStatus;
    const card = state.items.find((item) => item.id === work.id);
    if (card) card.watchStatus = res.workWatchStatus;
    if (state.activeWork !== work) return true;
    for (const [index, entry] of state.targets.entries()) {
      if (entry.episodeId !== target.episodeId) continue;
      entry.watchStatus = res.episodeWatchStatus || res.workWatchStatus;
      entry.positionSec = res.positionSec;
      const button = document.querySelector('[data-watched="' + index + '"]');
      const badge = document.querySelector('[data-status="' + index + '"]');
      if (button) {
        button.classList.toggle('active-watch', entry.watchStatus === 'watched');
        button.textContent = entry.watchStatus === 'watched' ? '✓ 已看' : '标为已看';
      }
      if (badge) { badge.textContent = statusText(entry.watchStatus); badge.hidden = !badge.textContent; }
    }
    return true;
  } catch {
    showToast('观看进度未保存，请检查连接后重试');
    return false;
  }
}

function launchExternal(idx) {
  const target = state.targets[idx];
  if (!target) return;
  if (state.playerMode === 'web') {
    playInWeb(idx);
    return;
  }
  void syncProgress(target, { startedPlayback: true });
  const isAndroid = /Android/i.test(navigator.userAgent);
  if (!isAndroid) {
    window.open(location.origin + target.streamPath, '_blank');
    return;
  }
  location.href = buildMxIntentUrl(target, state.playerMode);
}

function playInWeb(idx) {
  const target = state.targets[idx];
  if (!target) return;
  state.webPlaying = target;
  void syncProgress(target, { startedPlayback: true });
  render();
  const videoEl = document.getElementById('lan-web-video');
  if (videoEl) {
    if (target.positionSec > 3) {
      videoEl.addEventListener('loadedmetadata', () => {
        if (target.positionSec < videoEl.duration - 5) videoEl.currentTime = target.positionSec;
      }, { once: true });
    }
    let lastReport = 0;
    videoEl.addEventListener('timeupdate', () => {
      const now = Date.now();
      if (now - lastReport > 10000 && videoEl.currentTime > 1) {
        lastReport = now;
        if (state.webPlaying === target && videoEl.isConnected) void syncProgress(target, { positionSec: Math.floor(videoEl.currentTime), startedPlayback: true });
      }
    });
    videoEl.addEventListener('ended', () => {
      if (state.webPlaying === target && videoEl.isConnected) void syncProgress(target, { watchStatus: 'watched', positionSec: 0 }).then(ok => { if (ok) showToast('已自动同步为「已看」'); });
    });
    videoEl.play().catch(() => {});
  }
}

async function copyText(text, label) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(label || '已复制链接');
  } catch {
    showToast('复制失败，请长按地址手动复制');
  }
}

function filteredItems() {
  const kw = state.keyword.trim().toLowerCase();
  return state.items.filter((item) => {
    if (state.filter === 'watching' && item.watchStatus !== 'watching') return false;
    if (state.filter === 'watched' && item.watchStatus !== 'watched') return false;
    if (state.filter === 'unwatched' && item.watchStatus !== 'unwatched') return false;
    if (state.filter === 'movie' && (item.videoType !== 'movie' || item.category === '里番')) return false;
    if (state.filter === 'series' && (item.videoType !== 'series' || item.category === '里番')) return false;
    if (state.filter === 'hentai' && item.category !== '里番') return false;
    if (kw && !(item.title + ' ' + item.subTitle + ' ' + item.category).toLowerCase().includes(kw)) return false;
    return true;
  });
}

function render() {
  const root = document.getElementById('app');
  if (!state.unlocked) {
    root.innerHTML = \`
      <div class="pin-gate">
        <h2>输入访问口令</h2>
        <p style="font-size:13px;color:var(--sub);margin:8px 0 0">电脑端已开启访问口令保护</p>
        <form id="pin-form">
          <input id="pin-input" type="password" inputmode="numeric" placeholder="请输入口令" autocomplete="off" autofocus />
          <button type="submit" class="btn-primary" style="width:100%">进入影视库</button>
        </form>
      </div>\`;
    document.getElementById('pin-form').onsubmit = async (e) => {
      e.preventDefault();
      const pin = document.getElementById('pin-input').value.trim();
      const res = await fetch(BOOT.basePath + '/api/unlock', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin })
      }).then((r) => r.json()).catch(() => ({ ok: false, error: '连接失败' }));
      if (res.ok) {
        state.unlocked = true;
        await loadList();
      } else {
        showToast(res.error || '口令错误');
      }
    };
    return;
  }

  if (state.activeWork) {
    const w = state.activeWork;
    const wp = state.webPlaying;
    root.innerHTML = \`
      <div class="detail-view">
        <div class="detail-nav">
          <button type="button" class="btn-ghost" id="btn-back">← 返回海报墙</button>
          <label class="player-pref">
            打开方式
            <select id="sel-player">
              <option value="mx-auto" \${state.playerMode==='mx-auto'?'selected':''}>唤起 MX / 外部播放器（推荐）</option>
              <option value="mx-ad" \${state.playerMode==='mx-ad'?'selected':''}>指定 MX Player 免费版</option>
              <option value="mx-pro" \${state.playerMode==='mx-pro'?'selected':''}>指定 MX Player Pro</option>
              <option value="web" \${state.playerMode==='web'?'selected':''}>网页内直接播放</option>
            </select>
          </label>
        </div>
        \${wp ? \`
          <div class="web-player-box">
            <video id="lan-web-video" controls playsinline src="\${esc(wp.streamPath)}">
              \${(wp.subtitles || []).map((s, idx) => \`<track kind="subtitles" label="\${esc(s.label)}" src="\${esc(s.vttUrl)}" \${idx===0?'default':''} />\`).join('')}
            </video>
            <div class="web-player-bar">
              <span>正在播放：\${esc(wp.label)} · \${esc(wp.title)}</span>
              <button type="button" class="btn-ghost" id="btn-close-web" style="min-block-size:30px;padding:0 10px">收起</button>
            </div>
          </div>
        \` : ''}
        <div class="detail-head">
          <h2>\${esc(w.title)}</h2>
          <div class="work-sub">\${esc(w.category)}\${w.year ? ' · ' + w.year : ''} · 共 \${state.targets.length} 个可播文件</div>
          \${w.description ? \`<p class="detail-desc">\${esc(w.description)}</p>\` : ''}
        </div>
        \${state.targets.length === 0 ? '<div class="empty">该作品暂未关联可读取的本地视频文件</div>' : \`
          <div class="ep-list">
            \${state.targets.map((t, idx) => \`
              <div class="ep-card">
                <div class="ep-top">
                  <div>
                    <div class="ep-title">\${esc(t.label)} · \${esc(t.title)}</div>
                    <div class="ep-info">
                      \${formatBytes(t.fileSize)}
                      \${t.positionSec > 5 ? ' · 上次播至 ' + Math.floor(t.positionSec / 60) + '分' + (t.positionSec % 60) + '秒' : ''}
                      \${t.subtitles.length ? ' · 含外挂字幕 (' + t.subtitles.length + ')' : ''}
                    </div>
                  </div>
                  <span class="zero-badge" data-status="\${idx}" \${statusText(t.watchStatus) ? '' : 'hidden'}>\${statusText(t.watchStatus)}</span>
                </div>
                <div class="ep-actions">
                  <button type="button" class="btn-primary" data-play="\${idx}">
                    \${state.playerMode === 'web' ? '▶ 网页播放' : '▶ MX 播放器打开'}
                  </button>
                  \${state.playerMode !== 'web' ? \`<button type="button" class="btn-ghost" data-web="\${idx}">网页内播</button>\` : ''}
                  <button type="button" class="btn-ghost \${t.watchStatus==='watched'?'active-watch':''}" data-watched="\${idx}">
                    \${t.watchStatus === 'watched' ? '✓ 已看' : '标为已看'}
                  </button>
                  <button type="button" class="btn-ghost" data-copy="\${idx}">复制串流直链</button>
                  \${t.subtitles.length ? \`<button type="button" class="btn-ghost" data-copysub="\${idx}">复制字幕链接</button>\` : ''}
                </div>
              </div>
            \`).join('')}
          </div>
        \`}
      </div>\`;

    document.getElementById('btn-back').onclick = () => { state.activeWork = null; state.webPlaying = null; render(); };
    document.getElementById('sel-player').onchange = (e) => {
      state.playerMode = e.target.value;
      localStorage.setItem('baoyi.lan.player', state.playerMode);
      render();
    };
    const closeWeb = document.getElementById('btn-close-web');
    if (closeWeb) closeWeb.onclick = () => { state.webPlaying = null; render(); };
    root.querySelectorAll('[data-play]').forEach((btn) => {
      btn.onclick = () => launchExternal(Number(btn.dataset.play));
    });
    root.querySelectorAll('[data-web]').forEach((btn) => {
      btn.onclick = () => playInWeb(Number(btn.dataset.web));
    });
    root.querySelectorAll('[data-watched]').forEach((btn) => {
      btn.onclick = () => {
        const t = state.targets[Number(btn.dataset.watched)];
        const next = t.watchStatus === 'watched' ? 'unwatched' : 'watched';
        btn.disabled = true;
        void syncProgress(t, { watchStatus: next }).then(ok => { if (ok) showToast(next === 'watched' ? '已同步为「已看」' : '已恢复为「未看」'); }).finally(() => { btn.disabled = false; });
      };
    });
    root.querySelectorAll('[data-copy]').forEach((btn) => {
      btn.onclick = () => {
        const t = state.targets[Number(btn.dataset.copy)];
        void copyText(location.origin + t.streamPath, '已复制串流地址，可粘贴到任意播放器');
      };
    });
    root.querySelectorAll('[data-copysub]').forEach((btn) => {
      btn.onclick = () => {
        const t = state.targets[Number(btn.dataset.copysub)];
        if (t.subtitles[0]) void copyText(location.origin + t.subtitles[0].url, '已复制字幕地址，可在 MX 播放器「字幕 → 在线字幕/打开」粘贴');
      };
    });
    return;
  }

  const list = filteredItems();
  const chips = [
    ['all', '全部'],
    ['watching', '在看'],
    ['unwatched', '未看'],
    ['movie', '电影'],
    ['series', '剧集'],
    ...(BOOT.allowHentai ? [['hentai', '里番']] : []),
    ['watched', '已看']
  ];

  root.innerHTML = \`
    <header class="top">
      <div class="brand">
        <h1>抱一 · 手机同看</h1>
        <span class="zero-badge">局域网直连 · 0 流量</span>
      </div>
      <div class="search-row">
        <input id="kw-input" class="search-input" type="search" placeholder="搜索片名或分类…" value="\${esc(state.keyword)}" />
        <button type="button" class="btn-ghost" id="btn-refresh">刷新</button>
      </div>
      <div class="chips">
        \${chips.map(([k, label]) => \`<button type="button" class="chip \${state.filter===k?'active':''}" data-chip="\${k}">\${label}</button>\`).join('')}
      </div>
    </header>
    \${state.loading ? '<div class="empty">正在读取影视库…</div>' : list.length === 0 ? '<div class="empty">当前筛选下暂无作品</div>' : \`
      <main class="grid">
        \${list.map((item) => \`
          <button type="button" class="work-card" data-open="\${esc(item.id)}">
            <div class="poster-wrap">
              \${item.hasPoster
                ? \`<img loading="lazy" src="\${BOOT.basePath}/poster/\${encodeURIComponent(item.id)}" alt="\${esc(item.title)}" />\`
                : \`<span class="poster-letter">\${esc(item.title.slice(0, 1))}</span>\`}
              \${statusText(item.watchStatus) ? \`<span class="badge-status \${item.watchStatus}">\${statusText(item.watchStatus)}</span>\` : ''}
            </div>
            <div class="work-meta">
              <div class="work-title">\${esc(item.title)}</div>
              <div class="work-sub">\${esc(item.category)}\${item.episodeCount > 1 ? ' · ' + item.episodeCount + ' 集' : ''}</div>
            </div>
          </button>
        \`).join('')}
      </main>
    \`}
  \`;

  const kwInput = document.getElementById('kw-input');
  kwInput.oninput = (e) => {
    state.keyword = e.target.value;
    const pos = kwInput.selectionStart;
    render();
    const nextInput = document.getElementById('kw-input');
    if (nextInput) { nextInput.focus(); nextInput.setSelectionRange(pos, pos); }
  };
  document.getElementById('btn-refresh').onclick = () => loadList();
  root.querySelectorAll('[data-chip]').forEach((btn) => {
    btn.onclick = () => { state.filter = btn.dataset.chip; render(); };
  });
  root.querySelectorAll('[data-open]').forEach((card) => {
    card.onclick = () => openWork(card.dataset.open);
  });
}

if (state.unlocked) { void loadList(); } else { render(); }
</script>
</body>
</html>`
}
