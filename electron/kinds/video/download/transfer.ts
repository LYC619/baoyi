import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { bufferedWriter } from './buffered-writer.ts'
import { HANIME_BROWSER_UA } from '../../../services/hanime/hanime-network-rules.ts'
import { isPrivateOrLoopbackHost } from '../../../services/network/url-policy.ts'

export const DOWNLOAD_UA = HANIME_BROWSER_UA
export interface TransferProgress {
  checkingCache?: boolean
  phase: 'downloading' | 'finalizing'
  receivedBytes: number
  /** 0 = unknown; do not invent a percentage. */
  totalBytes: number
  bytesPerSecond: number
  message?: string
}

/** Queue time is not network inactivity. Nested connection budgets share this hook. */
export const DOWNLOAD_QUEUE = Symbol('download-queue')
export type DownloadRequestInit = RequestInit & { [DOWNLOAD_QUEUE]?: (waiting: boolean) => void }
export function createDownloadTimeout(ms: number, message: string) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined, waiting = 0, closed = false
  const tick = () => { clearTimeout(timer); if (!closed && !waiting) timer = setTimeout(() => controller.abort(new Error(message)), ms) }
  return { controller, tick,
    queue: (queued: boolean) => { waiting = Math.max(0, waiting + (queued ? 1 : -1)); tick() },
    close: () => { closed = true; clearTimeout(timer) }
  }
}
export interface TransferResult extends TransferProgress {
  destination: string
  warnings: string[]
}
export interface TransferOptions {
  /** Stable content/quality identity, never a signed URL. */
  resumeKey?: string
  format?: 'direct' | 'hls' | 'dash'
  /** Resolve the same content and quality again after an expired signed URL. */
  refreshSource?: () => Promise<{url:string;format?:'direct'|'hls'|'dash'}>
  url: string
  destination: string
  referer: string
  headers?: Record<string, string>
  /** 双轨音视频下载音频轨时放行 audio/* MIME 类型 */
  allowAudioMime?: boolean
  signal: AbortSignal
  fetch: typeof globalThis.fetch
  onProgress?: (progress: TransferProgress) => void
  idleTimeoutMs?: number
  recoverNetwork?: () => Promise<unknown>
  /** Filesystem boundary for offline failure injection. */
  io?: typeof fs
}

export class DestinationExistsError extends Error {}

/** Keep signed URLs / credentials out of user-facing errors and logs. */
export function safeDownloadError(error: unknown): string {
  const cleaned = (error instanceof Error ? error.message : String(error))
    .replace(/https?:\/\/[^\s<>"']+/gi, '[链接已隐藏]')
    .replace(/\b(cookie|authorization)\s*[:=][^\r\n]*/gi, '$1=[已隐藏]')
    .replace(/[\r\n]+/g, ' ').trim().slice(0, 1000)
  if (/^net::ERR_CONNECTION_(?:RESET|CLOSED|ABORTED)\b/i.test(cleaned)) return '视频服务器连接中断或节点波动，请点击重试或检查网络设置'
  if (/^net::ERR_(?:CONNECTION_TIMED_OUT|TIMED_OUT)\b/i.test(cleaned)) return '连接视频服务器超时，请重试或检查网络设置'
  if (/^net::ERR_(?:NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED)\b/i.test(cleaned)) return '无法解析视频服务器域名，请检查网络或 DNS 设置'
  if (/^net::ERR_(?:PROXY_CONNECTION_FAILED|SOCKS_CONNECTION_\w+|TUNNEL_CONNECTION_FAILED)\b/i.test(cleaned)) return '无法连接所配置的代理服务器，请检查「设置 → 影视 → 网络与代理」后重试'
  if (/^net::ERR_CONNECTION_REFUSED\b/i.test(cleaned)) return '视频服务器或本地代理拒绝连接，请检查网络与代理设置'
  if (/^net::ERR_INTERNET_DISCONNECTED\b/i.test(cleaned)) return '当前网络已断开，请恢复网络连接后重试'
  if (/^net::ERR_BLOCKED_BY_CLIENT\b/i.test(cleaned)) return '下载请求被来源防盗链策略拦截，请刷新来源页面后重试'
  return cleaned
}
export function httpUrl(raw: string, base?: string): string {
  const url = new URL(raw, base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('下载地址必须是不含凭据的 HTTP(S) 地址')
  }
  return url.href
}

/** Abort stalled boundaries even when a mock/underlying reader ignores its fetch signal. */
export function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if(signal.aborted) { void pending.catch(() => { /* 原始 Promise 的错误已交给调用方；这里只释放队列或监听。 */ }); signal.throwIfAborted() }
  return new Promise<T>((resolve, reject) => {
    const aborted = () => { signal.removeEventListener('abort', aborted); reject(signal.reason) }
    signal.addEventListener('abort', aborted, { once: true })
    pending.then(value => { signal.removeEventListener('abort', aborted); resolve(value) }, err => {
      signal.removeEventListener('abort', aborted); reject(err)
    })
  })
}

export function checkContainer(head: Buffer): void {
  const text = head.toString('utf8').trimStart()
  if (/^#EXTM3U/i.test(text)) throw new Error('收到 HLS 播放清单，需要分片下载')
  if (head.length === 0) throw new Error('服务器返回空视频文件')
  // Verify the container rather than trusting an .mp4 URL or a server's MIME header.
  const box = head.subarray(4, 8).toString('ascii')
  const iso = head.length >= 12 && ['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(box)
  const webm = head.length >= 4 && head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
  const avi = head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'AVI '
  const ogg = head.subarray(0, 4).toString() === 'OggS'
  const mpeg = head.length >= 4 && head[0] === 0 && head[1] === 0 && head[2] === 1 && [0xba, 0xb3].includes(head[3])
  const mpegTs =
    (head.length >= 189 && head[0] === 0x47 && head[188] === 0x47) ||
    (head.length >= 197 && head[4] === 0x47 && head[196] === 0x47)
  if (!iso && !webm && !avi && !ogg && !mpeg && !mpegTs) {
    throw new Error('返回内容不是受支持的视频文件，可能是登录或 Cloudflare 验证页面')
  }
}

/** Stream to a private sibling, then publish without ever replacing an existing target. */
export async function transferVideo(options: TransferOptions): Promise<TransferResult> {
  const io = options.io ?? fs
  const destination = path.resolve(options.destination)
  if (!path.isAbsolute(options.destination)) throw new Error('下载保存位置必须是绝对路径')
  let url = httpUrl(options.url)
  const referer = httpUrl(options.referer)
  const watchdog = createDownloadTimeout(options.idleTimeoutMs ?? 30_000, '下载连接或读取长时间无进展，已超时')
  const signal = AbortSignal.any([options.signal, watchdog.controller.signal])
  const resetTimer = watchdog.tick
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let response: Response | undefined
  let temporary = ''
  let published = false
  let failure: unknown
  let receivedBytes = 0
  let totalBytes = 0
  let bytesPerSecond = 0
  let lastTick = 0
  let lastSpeedAt=Date.now(),lastSpeedBytes=0
  let phase: TransferProgress['phase'] = 'downloading'
  const warnings: string[] = []
  const emit = (force = false) => {
    const now = Date.now()
    if (!force && now - lastTick < 250) return
    lastTick = now
    bytesPerSecond = Math.max(0,Math.round((receivedBytes-lastSpeedBytes)*1000/Math.max(1,now-lastSpeedAt)))
    lastSpeedBytes=receivedBytes;lastSpeedAt=now
    try { options.onProgress?.({ phase, receivedBytes, totalBytes, bytesPerSecond }) } catch (cause) { console.error('[后台通知或记录]', cause) }
  }
  try {
    signal.throwIfAborted()
    try {
      await io.lstat(destination)
      throw new DestinationExistsError('目标文件已存在，请另选文件名；不会覆盖已有文件')
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
    resetTimer()
    const initialOrigin = new URL(url).origin
    for (let redirects = 0; ; redirects++) {
      const currentOrigin = new URL(url).origin
      const extraHeaders: Record<string, string> = {}
      if (options.headers) {
        for (const [k, v] of Object.entries(options.headers)) {
          if (currentOrigin !== initialOrigin && /^(?:cookie|authorization)$/i.test(k)) continue
          extraHeaders[k] = v
        }
      }
      const pending = options.fetch(url, {
        headers: { 'User-Agent': DOWNLOAD_UA, Referer: referer, Accept: '*/*', 'Accept-Encoding': 'identity', ...extraHeaders },
        signal, redirect: 'manual', [DOWNLOAD_QUEUE]: watchdog.queue
      } as DownloadRequestInit)
      // If cancellation wins before headers, dispose a late response instead of leaking its body.
      void pending.then(res => { if (signal.aborted) void res.body?.cancel().catch(() => { /* best-effort */ }) }, () => {})
      response = await abortable(pending, signal)
      resetTimer()
      if (![301, 302, 303, 307, 308].includes(response.status)) break
      void response.body?.cancel().catch(() => { /* best-effort */ })
      if (redirects >= 5) throw new Error('下载重定向次数过多')
      const location = response.headers.get('location')
      if (!location) throw new Error('下载重定向缺少目标地址')
      url = httpUrl(location, url)
      const nextHost = new URL(url).hostname
      if (isPrivateOrLoopbackHost(nextHost)) throw new Error('已拦截指向本机或内网地址的下载重定向')
    }
    if (!response.ok || response.status === 206 || response.headers.has('content-range')) {
      throw new Error('下载 HTTP ' + response.status + (response.status === 403 ? '：请完成内置 Cloudflare 验证后重新解析' : '：未收到完整视频响应'))
    }
    const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if(/mpegurl/.test(mime))throw new Error('收到 HLS 播放清单，需要分片下载')
    if(/dash\+xml/.test(mime))throw new Error('收到 DASH 播放清单，需要分片下载')
    const allowedAudio = options.allowAudioMime === true && mime.startsWith('audio/')
    if (mime && !mime.startsWith('video/') && !allowedAudio && !['application/octet-stream', 'binary/octet-stream', 'application/mp4'].includes(mime)) {
      throw new Error('服务器未返回视频内容（' + mime + '），请验证后重新解析')
    }
    const length = response.headers.get('content-length') ?? ''
    const encoding = response.headers.get('content-encoding')
    if ((!encoding || encoding === 'identity') && /^\d+$/.test(length) && Number.isSafeInteger(Number(length))) totalBytes = Number(length)
    if (!response.body) throw new Error('服务器返回空视频响应')
    const candidate = path.join(path.dirname(destination), '.' + path.basename(destination) + '.' + randomUUID() + '.baoyi-part')
    handle = await io.open(candidate, 'wx', 0o600)
    temporary = candidate // Never unlink a file that this invocation did not create.
    reader = response.body.getReader()
    const writer=bufferedWriter(bytes=>handle!.writeFile(bytes))
    let head = Buffer.alloc(0)
    let checked = false
    emit(true)
    for (;;) {
      signal.throwIfAborted()
      const chunk = await abortable(reader.read(), signal)
      if (chunk.done) break
      resetTimer()
      const bytes = Buffer.from(chunk.value)
      if (!bytes.length) continue
      if (!checked) {
        head = Buffer.concat([head, bytes.subarray(0, 32 - head.length)])
        if (head.length >= 16) { checkContainer(head); checked = true }
      }
      await writer.write(bytes)
      receivedBytes += bytes.length
      if (totalBytes && receivedBytes > totalBytes) throw new Error('视频大小超过响应声明长度，文件完整性检查失败')
      emit(receivedBytes === bytes.length)
    }
    if (!checked) checkContainer(head)
    if (!receivedBytes) throw new Error('服务器返回空视频文件')
    if (totalBytes && receivedBytes !== totalBytes) throw new Error('视频大小与声明长度不符，下载不完整')
    signal.throwIfAborted()
    await writer.flush()
    phase = 'finalizing'
    emit(true)
    await handle.sync()
    await handle.close(); handle = undefined
    emit(true)
    signal.throwIfAborted()
    try { await io.link(temporary, destination) }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') throw new DestinationExistsError('目标文件在下载期间已存在，未覆盖；请另选文件名')
      if (['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(code ?? '')) {
        throw new Error('当前目录不支持安全发布下载文件，请改用 NTFS 目录（' + code + '）')
      }
      throw err
    }
    published = true // Commit point: a late cancel cannot undo this completed file.
  } catch (err) { failure = err }
  finally {
    watchdog.close()
    if (reader) { void reader.cancel().catch(() => { /* best-effort */ }); reader.releaseLock() }
    else if (response?.body) void response.body.cancel().catch(() => { /* best-effort */ })
    if (handle) {
      try { await handle.close() } catch (err) { warnings.push('关闭临时文件失败：' + safeDownloadError(err)) }
    }
    if (temporary) {
      try { await io.unlink(temporary) }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push('清理临时文件失败：' + temporary + '；' + safeDownloadError(err))
      }
    }
  }
  if (!published) {
    if (failure instanceof DestinationExistsError && !warnings.length) throw failure
    throw new Error([safeDownloadError(failure ?? new Error('下载未完成')), ...warnings].join('；'))
  }
  return { phase, destination, receivedBytes, totalBytes, bytesPerSecond, warnings }
}
