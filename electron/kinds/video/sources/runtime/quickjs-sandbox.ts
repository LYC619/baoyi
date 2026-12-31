import { Worker, type MessagePort } from 'node:worker_threads'
import {
  extractSourceErrorCode,
  stripSourceErrorPrefix,
  validateSourceManifest,
  VideoSourceError,
  type VideoSource,
  type VideoSourceContext,
  type VideoSourceDetail,
  type VideoSourceManifest,
  type VideoSourceMirrorCandidate,
  type VideoSourcePage,
  type VideoSourcePlayInfo
} from '../contract.ts'
import {
  isOriginAllowed,
  isPrivateOrLoopbackHost
} from '../../../../services/network/url-policy.ts'
import type { WorkerHostInfo } from './quickjs-worker.ts'

const DEFAULT_TIMEOUT_MS = 12_000
const PROBE_TIMEOUT_MS = 6_000
const INSPECT_TIMEOUT_MS = 3_000
const MAX_REQUEST_BODY_BYTES = 256 * 1024 // 256 KiB (matches HGhubX host.md)
const MAX_RESPONSE_TEXT_BYTES = 4 * 1024 * 1024 // 4 MiB per plugin fetch response

const DROP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization'
])

export interface SandboxFetchRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  cookies?: Record<string, string | null> | string
  body?: string
  bodyB64?: string
  redirect?: 'follow' | 'manual'
  responseType?: 'text' | 'base64'
  timeoutMs?: number
}

export interface SandboxFetchResponse {
  status: number
  ok: boolean
  url: string
  headers: Record<string, string>
  cookies?: Record<string, string>
  cookieHeader?: string
  text: string
  body: string
  bodyBase64?: string
}

export interface SandboxHostBridge {
  fetch?: (sourceId: string, req: SandboxFetchRequest, allowedOrigins: string[]) => Promise<SandboxFetchResponse>
  browserFetch?: (sourceId: string, req: SandboxFetchRequest, allowedOrigins: string[]) => Promise<SandboxFetchResponse>
  storageGet?: (key: string) => string | null
  storageSet?: (key: string, value: string) => void
  storageDelete?: (key: string) => void
}

function workerEntryUrl(): URL {
  const filename = import.meta.url.endsWith('.ts') ? './quickjs-worker.ts' : './quickjs-source-worker.js'
  return new URL(filename, import.meta.url)
}

function spawnSandboxWorker(): Worker {
  const isTs = import.meta.url.endsWith('.ts')
  return new Worker(workerEntryUrl(), {
    execArgv: isTs ? ['--experimental-strip-types', '--no-warnings'] : []
  })
}

function serializeCookieInput(raw: unknown): string {
  if (typeof raw === 'string') return raw.replace(/[\r\n]/g, '').trim()
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const parts: string[] = []
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (v === null || v === undefined || v === '') continue
      const cleanK = k.trim()
      const cleanV = String(v).trim()
      if (!cleanK || /[\r\n;=]/.test(cleanK) || /[\r\n;]/.test(cleanV)) continue
      parts.push(`${cleanK}=${cleanV}`)
    }
    return parts.join('; ')
  }
  return ''
}

function parseSetCookieMap(res: Response): { cookies: Record<string, string>; cookieHeader: string } {
  const rawList =
    typeof (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function'
      ? (res.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : []
  const cookies: Record<string, string> = {}
  for (const line of rawList) {
    const first = line.split(';')[0] ?? ''
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const val = first.slice(eq + 1).trim()
    if (!name) continue
    const cleared = /max-age\s*=\s*0\b|max-age\s*=\s*-/i.test(line)
    cookies[name] = cleared ? '' : val
  }
  const cookieHeader = Object.entries(cookies)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
  return { cookies, cookieHeader }
}

function normalizePluginRequest(raw: unknown, allowedOrigins: string[]): SandboxFetchRequest {
  const req: Record<string, unknown> =
    typeof raw === 'string' ? { url: raw } : raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const rawUrl = String(req.url ?? '').trim()
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('插件请求的网址无效')
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('插件只允许发起 HTTP(S) 请求')
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('已拦截插件访问本机或内网地址')
  }
  if (!allowedOrigins.length || !isOriginAllowed(parsed.href, allowedOrigins)) {
    throw new Error('插件请求域名不在 manifest 允许的白名单内')
  }
  const method = String(req.method ?? 'GET').toUpperCase()
  if (!['GET', 'POST', 'HEAD', 'PUT', 'DELETE'].includes(method)) {
    throw new Error('插件仅支持 GET / POST / HEAD / PUT / DELETE 请求')
  }
  const headers: Record<string, string> = {}
  if (req.headers && typeof req.headers === 'object') {
    for (const [k, v] of Object.entries(req.headers as Record<string, unknown>)) {
      if (DROP_HEADERS.has(k.trim().toLowerCase())) continue
      if (typeof v === 'string' && !/[\r\n]/.test(k) && !/[\r\n]/.test(v)) {
        headers[k] = v
      }
    }
  }
  const cookieStr = serializeCookieInput(req.cookies)
  if (cookieStr) {
    const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === 'cookie')
    headers[existingKey || 'Cookie'] = existingKey ? `${headers[existingKey]}; ${cookieStr}` : cookieStr
  }
  const bodyB64 = typeof req.bodyB64 === 'string' && req.bodyB64.trim() ? req.bodyB64.trim() : undefined
  const body = typeof req.body === 'string' ? req.body : undefined
  if (bodyB64) {
    const decoded = Buffer.from(bodyB64, 'base64')
    if (decoded.byteLength > MAX_REQUEST_BODY_BYTES) {
      throw new Error('插件请求体超过 256 KB 上限')
    }
  } else if (body && Buffer.byteLength(body, 'utf8') > MAX_REQUEST_BODY_BYTES) {
    throw new Error('插件请求体超过 256 KB 上限')
  }
  const redirect = req.redirect === 'manual' ? 'manual' : 'follow'
  const responseType = req.responseType === 'base64' ? 'base64' : 'text'
  const timeoutMs = typeof req.timeoutMs === 'number' ? Math.min(Math.max(1000, req.timeoutMs), 20_000) : 10_000
  return { url: parsed.href, method, headers, body, bodyB64, redirect, responseType, timeoutMs }
}

async function defaultHostFetch(
  sourceId: string,
  req: SandboxFetchRequest,
  allowedOrigins: string[]
): Promise<SandboxFetchResponse> {
  const { sourceFetch } = await import('../../../../services/network/source-session.ts')
  const sendBody =
    ['POST', 'PUT', 'DELETE'].includes((req.method ?? 'GET').toUpperCase())
      ? req.bodyB64
        ? Buffer.from(req.bodyB64, 'base64')
        : req.body
      : undefined
  const res = await sourceFetch(sourceId, req.url, {
    method: req.method,
    headers: req.headers,
    body: sendBody,
    redirect: req.redirect ?? 'follow',
    allowedOrigins,
    timeoutMs: req.timeoutMs
  })
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.byteLength > MAX_RESPONSE_TEXT_BYTES) {
    throw new Error('插件网络响应体超过 4 MB 上限')
  }
  const headers: Record<string, string> = {}
  res.headers.forEach((v, k) => {
    if (k.toLowerCase() === 'set-cookie') return
    headers[k.toLowerCase()] = v
  })
  const { cookies, cookieHeader } = parseSetCookieMap(res)
  const isB64 = req.responseType === 'base64'
  const text = isB64 ? '' : buf.toString('utf8')
  return {
    status: res.status,
    ok: res.ok,
    url: res.url || req.url,
    headers,
    cookies,
    cookieHeader,
    text,
    body: text,
    ...(isB64 ? { bodyBase64: buf.toString('base64') } : {})
  }
}

async function defaultHostBrowserFetch(
  sourceId: string,
  req: SandboxFetchRequest,
  allowedOrigins: string[]
): Promise<SandboxFetchResponse> {
  const { browserFetch } = await import('../../../../services/network/source-session.ts')
  const res = await browserFetch(sourceId, req.url, {
    allowedOrigins,
    timeoutMs: req.timeoutMs
  })
  if (Buffer.byteLength(res.body, 'utf8') > MAX_RESPONSE_TEXT_BYTES) {
    throw new Error('插件网络响应体超过 4 MB 上限')
  }
  return {
    status: res.status,
    ok: res.status >= 200 && res.status < 300,
    url: res.url || req.url,
    headers: {},
    cookies: {},
    cookieHeader: '',
    text: res.body,
    body: res.body
  }
}

function toSourceError(sourceId: string, message: string): Error {
  const code = extractSourceErrorCode(message)
  if (code) {
    return new VideoSourceError(code, stripSourceErrorPrefix(message) || message, { sourceId })
  }
  return new Error(message)
}

interface WorkerRunnerOptions {
  sourceId: string
  code: string
  manifest?: VideoSourceManifest
  allowedOrigins: string[]
  publishOrigins?: string[]
  bridge?: SandboxHostBridge
}

async function handleRpcOp(
  task: { type: 'inspect' | 'call'; method?: string },
  op: string,
  payload: unknown,
  opts: WorkerRunnerOptions
): Promise<unknown> {
  if (task.type === 'inspect') {
    throw new Error('插件加载阶段禁止发起网络或存储调用')
  }
  const origins =
    task.method === 'discoverMirrors'
      ? [...(opts.publishOrigins ?? []), ...opts.allowedOrigins]
      : opts.allowedOrigins

  if (op === 'fetch') {
    const req = normalizePluginRequest(payload, origins)
    const fn = opts.bridge?.fetch ?? defaultHostFetch
    const res = await fn(opts.sourceId, req, origins)
    return {
      cookies: {},
      cookieHeader: '',
      ...res
    }
  }
  if (op === 'browserFetch') {
    const req = normalizePluginRequest(payload, origins)
    const fn = opts.bridge?.browserFetch ?? defaultHostBrowserFetch
    const res = await fn(opts.sourceId, req, origins)
    return {
      cookies: {},
      cookieHeader: '',
      ...res
    }
  }
  if (op === 'storage.get') {
    const key = String(Array.isArray(payload) ? payload[0] : '').trim()
    return opts.bridge?.storageGet ? opts.bridge.storageGet(key) : null
  }
  if (op === 'storage.set') {
    const [key, val] = Array.isArray(payload) ? payload : ['', '']
    if (opts.bridge?.storageSet) opts.bridge.storageSet(String(key ?? '').trim(), String(val ?? ''))
    return true
  }
  if (op === 'storage.delete') {
    const key = String(Array.isArray(payload) ? payload[0] : '').trim()
    if (opts.bridge?.storageDelete) opts.bridge.storageDelete(key)
    return true
  }
  throw new Error('不支持的宿主调用')
}

async function runInIsolatedWorker(
  task: { type: 'inspect' | 'call'; method?: string; params?: unknown; ctx?: { baseUrl?: string }; timeoutMs: number },
  opts: WorkerRunnerOptions
): Promise<unknown> {
  const worker = spawnSandboxWorker()
  const taskId = 1

  const firstExactOrigin =
    opts.manifest?.network.origins.find((o) => /^https?:\/\/[^*]+$/i.test(o)) ||
    opts.manifest?.homeUrl ||
    ''
  const hostInfo: WorkerHostInfo = {
    sourceId: opts.sourceId,
    name: opts.manifest?.name ?? opts.sourceId,
    version: opts.manifest?.version ?? '1.0.0',
    baseUrl: task.ctx?.baseUrl || firstExactOrigin,
    origins: opts.allowedOrigins,
    mediaOrigins: opts.manifest?.network.mediaOrigins ?? [],
    publishOrigins: opts.publishOrigins ?? [],
    networkMode: opts.manifest?.network.mode ?? 'http',
    pluginFormat: opts.manifest?.pluginFormat,
    limits: {
      maxHtmlBytes: 2 * 1024 * 1024,
      maxResponseBytes: 2 * 1024 * 1024,
      timeoutMs: task.timeoutMs
    }
  }

  return await new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(hardTimer)
      void worker.terminate().catch(() => { /* best-effort */ })
      fn()
    }

    // Hard watchdog slightly above QuickJS interrupt timeout to guarantee runaway workers die
    const hardTimer = setTimeout(() => {
      finish(() => reject(new Error('插件沙箱执行超时，已强制终止')))
    }, task.timeoutMs + 1500)

    worker.on('error', (err) => {
      finish(() => reject(toSourceError(opts.sourceId, err.message || '插件沙箱运行异常')))
    })

    worker.on('exit', (code) => {
      if (!settled) {
        finish(() => reject(new Error(`插件沙箱意外退出（退出码 ${code}）`)))
      }
    })

    worker.on('message', async (msg: any) => {
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'task-res' && msg.taskId === taskId) {
        if (msg.ok) finish(() => resolve(msg.result))
        else finish(() => reject(toSourceError(opts.sourceId, String(msg.error || '插件执行失败'))))
        return
      }

      if (msg.type === 'rpc-sync-req') {
        const replyPort = msg.replyPort as MessagePort
        const lock = new Int32Array(msg.lockBuffer as SharedArrayBuffer)
        try {
          const value = await handleRpcOp(task, String(msg.op || ''), msg.payload, opts)
          replyPort.postMessage({ ok: true, value })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          replyPort.postMessage({ ok: false, error: message })
        } finally {
          replyPort.close()
          Atomics.store(lock, 0, 1)
          Atomics.notify(lock, 0, 1)
        }
        return
      }

      if (msg.type === 'rpc-req') {
        const rpcId = msg.rpcId
        try {
          const value = await handleRpcOp(task, String(msg.op || ''), msg.payload, opts)
          if (!settled) worker.postMessage({ type: 'rpc-res', rpcId, ok: true, value })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          if (!settled) worker.postMessage({ type: 'rpc-res', rpcId, ok: false, error: message })
        }
      }
    })

    worker.postMessage({
      type: task.type,
      taskId,
      code: opts.code,
      method: task.method,
      params: task.params,
      ctx: task.ctx,
      hostInfo,
      timeoutMs: task.timeoutMs
    })
  })
}

/**
 * 在 QuickJS 隔离沙箱内静态读取并校验单文件 JS 插件的 manifest（不发起任何网络或存储调用）。
 */
export async function inspectJsPluginCode(code: string): Promise<VideoSourceManifest> {
  const trimmed = String(code ?? '').trim()
  if (/^(?:https?|hghubx|hghubx-src|hghubx-bundle):\/\//i.test(trimmed)) {
    throw new Error('检测到你粘贴的是链接或口令，请改用「智能导入」标签直接粘贴导入')
  }
  if (trimmed.startsWith('{')) {
    throw new Error('检测到你粘贴的是 JSON 文本（插件包或订阅清单），请改用「智能导入」标签导入')
  }
  const raw = await runInIsolatedWorker(
    { type: 'inspect', timeoutMs: INSPECT_TIMEOUT_MS },
    { sourceId: 'inspect', code, allowedOrigins: [] }
  )
  if (!raw || typeof raw !== 'object') {
    throw new Error('插件未声明有效的 manifest 清单')
  }
  return validateSourceManifest({ ...(raw as Record<string, unknown>), kind: 'js-plugin' })
}

function toHghubxIdParam(rawId: string, isHghubx: boolean): string | number {
  if (!isHghubx) return rawId
  const n = Number(rawId)
  return /^\d+$/.test(rawId) && Number.isSafeInteger(n) && n > 0 ? n : rawId
}

/**
 * 构建基于 QuickJS WASM + worker_threads 强隔离沙箱的单文件 JS / HGhubX v1 视频源。
 */
export function createJsPluginVideoSource(opts: {
  manifest: VideoSourceManifest
  code: string
  bridge?: SandboxHostBridge
  /** 仅允许调短单次调用超时上限（用于测试或快速探测），不得超过 12s */
  timeoutMs?: number
}): VideoSource {
  const manifest = validateSourceManifest({ ...opts.manifest, kind: 'js-plugin' })
  const isHghubx = manifest.pluginFormat === 'hghubx-v1'
  const callTimeoutMs = Math.min(DEFAULT_TIMEOUT_MS, Math.max(500, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  const runnerOpts: WorkerRunnerOptions = {
    sourceId: manifest.id,
    code: opts.code,
    manifest,
    allowedOrigins: manifest.network.origins,
    publishOrigins: manifest.network.publishOrigins,
    bridge: opts.bridge
  }

  const invoke = (method: string, params: unknown, ctx?: VideoSourceContext, timeoutMs = callTimeoutMs) =>
    runInIsolatedWorker({ type: 'call', method, params, ctx: { baseUrl: ctx?.baseUrl }, timeoutMs }, runnerOpts)

  const normalizeCard = (it: any) => {
    const epCount = Number(it?.episode_count ?? it?.total_episodes) || 0
    const hint = it?.episodeHint
      ? String(it.episodeHint)
      : epCount > 1
        ? it?.is_finished
          ? `共 ${epCount} 集`
          : `更新至 ${epCount} 集`
        : undefined
    const ratingVal = Number(it?.rating ?? it?.score) || undefined
    return {
      sourceId: manifest.id,
      id: String(it?.id ?? it?.video_id ?? ''),
      code: it?.code ? String(it.code) : undefined,
      title: String(it?.title ?? '未命名'),
      originalTitle: it?.originalTitle ? String(it.originalTitle) : undefined,
      coverUrl: String(it?.coverUrl ?? it?.cover ?? ''),
      pageUrl: it?.pageUrl ? String(it.pageUrl) : undefined,
      year: Number(it?.year) || undefined,
      rating: ratingVal && ratingVal > 0 && ratingVal <= 10 ? ratingVal : undefined,
      durationSec: Number(it?.durationSec ?? it?.duration) || undefined,
      tags: Array.isArray(it?.tags) ? it.tags.map(String).filter(Boolean) : [],
      videoType: (it?.videoType === 'series' || epCount > 1 ? 'series' : 'movie') as 'movie' | 'series',
      episodeHint: hint
    }
  }

  const normalizePage = (raw: any, fallbackPage: number): VideoSourcePage => {
    const list = Array.isArray(raw?.items) ? raw.items : []
    const pg = raw?.pagination && typeof raw.pagination === 'object' ? raw.pagination : raw
    return {
      items: list.map(normalizeCard).filter((it: any) => it.id),
      page: Number(pg?.page) || fallbackPage,
      pages: Math.max(1, Number(pg?.pages) || 1),
      size: Number(pg?.size) || list.length || 24,
      total: Number(pg?.total) || list.length,
      keyword: raw?.keyword ? String(raw.keyword) : undefined
    }
  }

  const source: VideoSource = {
    manifest,

    async home(params, ctx): Promise<VideoSourcePage> {
      if (isHghubx && params.category) {
        try {
          const res = await invoke(
            'category',
            { cate: params.category, page: params.page, size: params.size, sort: null, jsonOnly: true },
            ctx
          )
          return normalizePage(res, params.page)
        } catch (err) {
          if (!(err instanceof Error && err.message.includes('未实现 category'))) throw err
        }
      }
      const res = await invoke('home', { page: params.page, size: params.size, category: params.category }, ctx)
      return normalizePage(res, params.page)
    },

    async search(params, ctx): Promise<VideoSourcePage> {
      const payload = isHghubx
        ? { q: params.q, page: params.page, size: params.size, kind: 'video' }
        : params
      const res = await invoke('search', payload, ctx)
      return normalizePage(res, params.page)
    },

    async detail(params, ctx): Promise<VideoSourceDetail> {
      const raw = (await invoke('detail', { id: toHghubxIdParam(params.id, isHghubx) }, ctx)) as any
      const card = normalizeCard({ ...raw, id: raw?.id ?? params.id })
      const rawEpisodes = Array.isArray(raw?.episodes) ? raw.episodes : []
      const authorName =
        typeof raw?.author === 'string'
          ? raw.author
          : raw?.author && typeof raw.author === 'object' && typeof raw.author.name === 'string'
            ? raw.author.name
            : raw?.artist || raw?.studio || ''
      return {
        ...card,
        description: String(raw?.description ?? ''),
        artist: authorName ? String(authorName) : undefined,
        studio: authorName ? String(authorName) : undefined,
        videoType: raw?.videoType === 'series' || rawEpisodes.length > 1 ? 'series' : card.videoType,
        episodes: rawEpisodes.map((ep: any, idx: number) => {
          const epNum = Number(ep?.ep_num ?? ep?.episode) || idx + 1
          return {
            id: String(ep?.ep_num ?? ep?.id ?? epNum),
            season: Number(ep?.season) || 0,
            episode: epNum,
            title: String(ep?.title ?? `第 ${epNum} 集`),
            displayLabel: ep?.displayLabel ? String(ep.displayLabel) : undefined,
            pageUrl: ep?.pageUrl ? String(ep.pageUrl) : undefined,
            coverUrl: ep?.coverUrl ? String(ep.coverUrl) : undefined,
            durationSec: Number(ep?.durationSec ?? ep?.duration) || undefined
          }
        })
      }
    },

    async playback(params, ctx): Promise<VideoSourcePlayInfo> {
      const payload = isHghubx
        ? { id: toHghubxIdParam(params.id, true), ep: Math.max(1, Number(params.ep) || 1) }
        : params
      const raw = (await invoke('playback', payload, ctx)) as any
      const headers = raw?.headers && typeof raw.headers === 'object' ? (raw.headers as Record<string, string>) : undefined

      const rawQualities = Array.isArray(raw?.qualities) ? raw.qualities : []
      const mappedQualities = rawQualities
        .filter((q: any) => q && typeof q.url === 'string' && /^https?:\/\//i.test(q.url.trim()))
        .map((q: any) => {
          const qUrl = String(q.url).trim()
          const qFmt = (q.format === 'hls' || /\.m3u8(?:\?|$)/i.test(qUrl) ? 'hls' : 'direct') as 'hls' | 'direct'
          return {
            label: String(q.label ?? q.id ?? '默认画质'),
            url: qUrl,
            format: qFmt,
            extension: q.extension ? String(q.extension) : 'mp4',
            headers: q.headers && typeof q.headers === 'object' ? (q.headers as Record<string, string>) : headers
          }
        })

      const mainUrl = String(
        raw?.videoUrl ??
          raw?.video_url ??
          raw?.streams?.main ??
          raw?.url ??
          mappedQualities[0]?.url ??
          raw?.video_url_hevc ??
          raw?.streams?.hevc ??
          ''
      ).trim()
      if (!mainUrl) throw new VideoSourceError('APP_ERROR', '插件未返回有效的视频播放地址', { sourceId: manifest.id })

      const format = raw?.format === 'hls' || /\.m3u8(?:\?|$)/i.test(mainUrl) ? 'hls' : 'direct'
      const qualities = mappedQualities.length
        ? mappedQualities
        : [{ label: '默认画质', url: mainUrl, format: format as 'hls' | 'direct', extension: 'mp4', headers }]

      const hevcUrl = String(raw?.video_url_hevc ?? raw?.streams?.hevc ?? '').trim()
      if (hevcUrl && hevcUrl !== mainUrl && !qualities.some((q: { url: string }) => q.url === hevcUrl)) {
        const hevcFmt = /\.m3u8(?:\?|$)/i.test(hevcUrl) ? ('hls' as const) : ('direct' as const)
        qualities.push({ label: 'HEVC 高清', url: hevcUrl, format: hevcFmt, extension: 'mp4', headers })
      }

      return {
        sourceId: manifest.id,
        itemId: params.id,
        episodeId: params.ep,
        title: String(raw?.title ?? params.id),
        videoUrl: mainUrl,
        format,
        headers,
        qualities,
        coverUrl: raw?.coverUrl || raw?.cover ? String(raw.coverUrl || raw.cover) : undefined,
        pageUrl: raw?.pageUrl ? String(raw.pageUrl) : undefined
      }
    }
  }

  if (manifest.network.publishOrigins?.length) {
    source.discoverMirrors = async (ctx): Promise<{ items: VideoSourceMirrorCandidate[] }> => {
      const raw = (await invoke('discoverMirrors', {}, ctx, PROBE_TIMEOUT_MS)) as any
      const items = Array.isArray(raw?.items) ? raw.items : Array.isArray(raw) ? raw : []
      return {
        items: items
          .filter((x: any) => x && typeof x.url === 'string')
          .map((x: any) => ({ url: String(x.url), name: x.name ? String(x.name) : undefined }))
      }
    }
  }

  if (manifest.capabilities.lines) {
    source.probeLine = async (params, ctx): Promise<{ ok: boolean }> => {
      try {
        const raw = (await invoke('probeLine', params, ctx, PROBE_TIMEOUT_MS)) as any
        return { ok: Boolean(raw?.ok || Array.isArray(raw?.items)) }
      } catch (err) {
        if (err instanceof Error && err.message.includes('未实现 probeLine')) {
          const homeRes = (await invoke('home', { page: 1, size: 1 }, { ...ctx, baseUrl: params.baseUrl }, PROBE_TIMEOUT_MS)) as any
          return { ok: Array.isArray(homeRes?.items) }
        }
        return { ok: false }
      }
    }
  }

  return source
}
