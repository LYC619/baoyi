/**
 * 绕过 DNS、直接连到指定 IP 取 Hanime 页面与媒体流 —— 内置直连回退层。
 *
 * Chromium 的 host-resolver-rules 一个域名只能指一个地址，且启动后改不了。
 * 1. 页面层：启动地址不通时，按 Cloudflare 地址池换下一个 IP（SNI/Host 保持原域名）。
 * 2. 媒体 CDN 层（vdownload.hembed.com / 1497203185.rsc.cdn77.org）：参考上游 Han1meViewer
 *    的备用媒体 CDN 与 HTTP/1.1 下载客户端设计，直连遇连接重置或节点黑洞时，解析实时 CDN77
 *    节点池并优先用无 hembed SNI 干扰的 1497203185.rsc.cdn77.org 建立流式连接，记住已跑通的
 *    (host, ip) 组合供后续分片和封面复用。
 *
 * 只在**直连**模式下使用：配了代理时 DNS 与转发出站均交由代理，绝不绕开用户代理设置。
 * 不 import Electron，自检脚本可以在纯 Node 下验它。
 */
import dns from 'node:dns/promises'
import https from 'node:https'
import { Readable } from 'node:stream'
import {
  HANIME_BACKUP_MEDIA_CDN_HOST,
  HANIME_MEDIA_CDN_HOST,
  HANIME_MEDIA_CDN_HOSTS,
  isConnectionFailure,
  isHanimeHost,
  isHanimeMediaCdnHost
} from './hanime-network-rules.ts'

const MAX_REDIRECTS = 5
const MAX_BODY = 32 * 1024 * 1024
const CDN_DNS_TTL_MS = 2 * 60_000

type FetchInput = Parameters<typeof globalThis.fetch>[0]
type FetchInit = Parameters<typeof globalThis.fetch>[1]

function headersOf(init: FetchInit): Record<string, string> {
  const out: Record<string, string> = {}
  const raw = init?.headers
  if (!raw) return out
  if (raw instanceof Headers) { raw.forEach((v, k) => { out[k] = v }); return out }
  if (Array.isArray(raw)) { for (const [k, v] of raw) out[k] = v; return out }
  for (const [k, v] of Object.entries(raw)) out[k] = String(v)
  return out
}

function toResponseHeaders(raw: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers()
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue
    for (const item of Array.isArray(v) ? v : [v]) headers.append(k, item)
  }
  return headers
}

function requestOnce(url: URL, ip: string, init: FetchInit, timeout: number): Promise<Response> {
  return new Promise((resolve, reject) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = { ...headersOf(init), host: url.host }
    const req = https.request({
      host: ip,
      port: url.port ? Number(url.port) : 443,
      servername: url.hostname,
      path: url.pathname + url.search,
      method,
      headers,
      timeout
    }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_BODY) { req.destroy(new Error('响应超过 32 MB')); return }
        chunks.push(chunk)
      })
      res.on('end', () => {
        const status = res.statusCode ?? 0
        const body = status === 204 || status === 304 || method === 'HEAD' ? null : Buffer.concat(chunks)
        resolve(new Response(body, { status, statusText: res.statusMessage ?? '', headers: toResponseHeaders(res.headers) }))
      })
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(Object.assign(new Error(`连接 ${ip} 超时`), { code: 'ETIMEDOUT' })))
    req.on('error', reject)
    const signal = init?.signal
    if (signal) {
      if (signal.aborted) { req.destroy(signal.reason instanceof Error ? signal.reason : new Error('aborted')); return }
      signal.addEventListener('abort', () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error('aborted')), { once: true })
    }
    const body = init?.body
    if (body === undefined || body === null) req.end()
    else if (typeof body === 'string' || body instanceof Uint8Array) req.end(body)
    else reject(new Error('当前请求内容无法通过备用直连发送，请检查「设置 → 影视 → 网络与代理」后重试'))
  })
}

/**
 * 像 `fetch` 一样取 `url`，但连的是 `ip`。跟随同站重定向（最多 5 次），
 * 跨到非 Hanime 域名的重定向原样返回给调用方，不替它出站。
 */
export async function fetchViaAddress(input: FetchInput, ip: string, init?: FetchInit, timeout = 15_000): Promise<Response> {
  let url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.protocol !== 'https:') throw new Error('备用直连仅支持 HTTPS 安全链接')
  for (let hop = 0; ; hop++) {
    const res = await requestOnce(url, ip, init, timeout)
    if (init?.redirect === 'manual') return res
    const location = res.headers.get('location')
    if (!location || ![301, 302, 303, 307, 308].includes(res.status) || hop >= MAX_REDIRECTS) return res
    const next = new URL(location, url)
    if (next.protocol !== 'https:' || !isHanimeHost(next.hostname)) return res
    const keepMethod = res.status === 307 || res.status === 308
    init = keepMethod ? init : { ...init, method: 'GET', body: undefined }
    url = next
  }
}

export interface DirectMediaRoute {
  host: string
  ip: string
}

export interface DirectMediaOptions {
  connectTimeoutMs?: number
  port?: number
  rejectUnauthorized?: boolean
  resolveIps?: (host: string) => Promise<string[]>
}

let preferredMediaRoute: DirectMediaRoute | null = null
let cachedMediaIps: { ips: string[]; expiresAt: number } | null = null

export function getPreferredDirectMediaRoute(): DirectMediaRoute | null {
  return preferredMediaRoute ? { ...preferredMediaRoute } : null
}

export function resetDirectMediaRoute(): void {
  preferredMediaRoute = null
  cachedMediaIps = null
}

async function resolveMediaCdnIps(customResolver?: (host: string) => Promise<string[]>, forceRefresh = false): Promise<string[]> {
  if (!customResolver && !forceRefresh && cachedMediaIps && cachedMediaIps.expiresAt > Date.now() && cachedMediaIps.ips.length) {
    return cachedMediaIps.ips
  }
  const resolver = customResolver ?? ((host: string) => dns.resolve4(host))
  const settled = await Promise.allSettled(HANIME_MEDIA_CDN_HOSTS.map((host) => resolver(host)))
  const ips = [...new Set(settled.flatMap((item) => item.status === 'fulfilled' ? item.value : []).map((ip) => ip.trim()).filter(Boolean))]
  if (!customResolver && ips.length) cachedMediaIps = { ips, expiresAt: Date.now() + CDN_DNS_TTL_MS }
  return ips
}

function buildMediaRouteCandidates(ips: readonly string[], preferred: DirectMediaRoute | null): DirectMediaRoute[] {
  const routes: DirectMediaRoute[] = []
  const seen = new Set<string>()
  const push = (host: string, ip: string) => {
    const key = `${host}@${ip}`
    if (!ip || seen.has(key)) return
    seen.add(key)
    routes.push({ host, ip })
  }
  if (preferred) push(preferred.host, preferred.ip)
  for (const ip of ips) push(HANIME_BACKUP_MEDIA_CDN_HOST, ip)
  for (const ip of ips) push(HANIME_MEDIA_CDN_HOST, ip)
  return routes
}

function openStreamingMediaOnce(
  url: URL,
  route: DirectMediaRoute,
  init: FetchInit,
  options: DirectMediaOptions
): Promise<Response> {
  const timeoutMs = options.connectTimeoutMs ?? 4_000
  const port = options.port ?? (url.port ? Number(url.port) : 443)
  const method = (init?.method ?? 'GET').toUpperCase()
  const reqHeaders = headersOf(init)
  for (const key of Object.keys(reqHeaders)) {
    if (key.toLowerCase() === 'host') delete reqHeaders[key]
  }
  reqHeaders.Host = route.host

  return new Promise((resolve, reject) => {
    let settled = false
    const signal = init?.signal
    const onAbort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error('aborted')
      req.destroy(reason)
      if (!settled) { settled = true; reject(reason) }
    }
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      return
    }
    const headerTimer = setTimeout(() => {
      const err = Object.assign(new Error(`连接媒体节点 ${route.ip} 超时`), { code: 'ETIMEDOUT' })
      req.destroy(err)
    }, timeoutMs)

    const reqOptions: https.RequestOptions & { ALPNProtocols?: string[] } = {
      host: route.ip,
      port,
      servername: route.host,
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: options.rejectUnauthorized ?? true,
      path: url.pathname + url.search,
      method,
      headers: reqHeaders
    }
    const req = https.request(reqOptions, (res) => {
      clearTimeout(headerTimer)
      const status = res.statusCode ?? 0
      if (status >= 500) {
        signal?.removeEventListener('abort', onAbort)
        res.resume()
        settled = true
        reject(Object.assign(new Error(`媒体节点返回 HTTP ${status}`), { code: 'ECONNRESET' }))
        return
      }
      settled = true
      const headers = toResponseHeaders(res.headers)
      if (status === 204 || status === 304 || method === 'HEAD' || [301, 302, 303, 307, 308].includes(status)) {
        signal?.removeEventListener('abort', onAbort)
        res.resume()
        resolve(new Response(null, { status, statusText: res.statusMessage ?? '', headers }))
        return
      }
      const invalidateIfCurrent = () => {
        if (preferredMediaRoute?.ip === route.ip && preferredMediaRoute?.host === route.host) {
          preferredMediaRoute = null
        }
      }
      res.once('error', invalidateIfCurrent)
      res.once('close', () => {
        signal?.removeEventListener('abort', onAbort)
        if (!res.complete && !signal?.aborted) invalidateIfCurrent()
        if (!req.destroyed) req.destroy()
      })
      const webStream = Readable.toWeb(res) as ReadableStream<Uint8Array>
      resolve(new Response(webStream, { status, statusText: res.statusMessage ?? '', headers }))
    })

    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    req.on('error', (err) => {
      clearTimeout(headerTimer)
      signal?.removeEventListener('abort', onAbort)
      if (preferredMediaRoute?.ip === route.ip && preferredMediaRoute?.host === route.host) {
        preferredMediaRoute = null
      }
      if (!settled) { settled = true; reject(err) }
    })
    req.end()
  })
}

export async function streamHanimeMediaDirect(
  input: FetchInput,
  init?: FetchInit,
  options: DirectMediaOptions = {}
): Promise<Response> {
  let url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.protocol !== 'https:' || !isHanimeMediaCdnHost(url.hostname)) {
    throw new Error('备用媒体直连仅支持受信任的 Hanime 媒体 CDN HTTPS 链接')
  }
  for (let hop = 0; ; hop++) {
    let ips = await resolveMediaCdnIps(options.resolveIps)
    if (!ips.length && !preferredMediaRoute) {
      ips = await resolveMediaCdnIps(options.resolveIps, true)
    }
    const candidates = buildMediaRouteCandidates(ips, preferredMediaRoute)
    if (!candidates.length) {
      throw Object.assign(new Error('无法解析视频服务器地址，请检查网络或 DNS 设置'), { code: 'ENOTFOUND' })
    }
    let lastError: unknown
    let response: Response | undefined
    for (const route of candidates) {
      init?.signal?.throwIfAborted()
      try {
        response = await openStreamingMediaOnce(url, route, init, options)
        preferredMediaRoute = route
        break
      } catch (err) {
        if (init?.signal?.aborted) throw init.signal.reason ?? err
        lastError = err
        if (!isConnectionFailure(err)) throw err
      }
    }
    if (!response) throw lastError ?? new Error('无法连接视频服务器')
    if (init?.redirect === 'manual') return response
    const location = response.headers.get('location')
    if (!location || ![301, 302, 303, 307, 308].includes(response.status) || hop >= MAX_REDIRECTS) return response
    const next = new URL(location, url)
    if (next.protocol !== 'https:' || !isHanimeMediaCdnHost(next.hostname)) return response
    url = next
  }
}
