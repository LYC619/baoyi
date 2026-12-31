import { getDb } from '../storage/database.ts'
import { session } from 'electron'
import { getSettings } from '../storage/settings-store.ts'
import { parseProxyInput, serializeProxyInput, toElectronProxyConfig } from './proxy-rules.ts'
import { ONLINE_SOURCE_PARTITION, ONLINE_BROWSER_PARTITION, ONLINE_USER_AGENT, onlineErrorMessage, onlineVerificationPage } from './online-network-rules.ts'
import { isForbiddenMetadataOrUnspecifiedHost, isPrivateOrLoopbackHost } from './url-policy.ts'
import type { OnlineNetworkProbe } from '../../../src/types/video-discovery.ts'
let applied: string | null = null
let queue: Promise<void> = Promise.resolve()

/** A distinct setting for online sources; never changes the Hanime session. */
export function ensureOnlineNetwork(): Promise<void> {
  const raw = getSettings(getDb()).video_online_proxy ?? 'system://'
  const input = parseProxyInput(raw), rules = serializeProxyInput(input)
  const next = queue.then(async () => {
    if (applied === rules) return
    for (const partition of [ONLINE_SOURCE_PARTITION, ONLINE_BROWSER_PARTITION]) {
      const network = session.fromPartition(partition)
      network.setUserAgent(ONLINE_USER_AGENT, 'zh-TW,zh;q=0.9,ja;q=0.8,en;q=0.7')
      await network.setProxy(toElectronProxyConfig(input))
    }
    applied = rules
  })
  queue = next.catch(() => { /* 原始 Promise 的错误已交给调用方；这里只释放队列或监听。 */ })
  return next
}

function normalizeHeaders(input: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {}
  if (!input) return out
  if (Array.isArray(input)) {
    for (const [k, v] of input) out[String(k)] = String(v)
    return out
  }
  if (typeof (input as Headers).forEach === 'function') {
    ;(input as Headers).forEach((v, k) => { out[k] = v })
    return out
  }
  for (const [k, v] of Object.entries(input as Record<string, string>)) {
    if (v !== undefined) out[k] = String(v)
  }
  return out
}

function stripCrossOriginHeaders(base: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) {
    const low = k.toLowerCase()
    if (low === 'authorization' || low === 'cookie') continue
    out[k] = v
  }
  return out
}

export const onlineFetch: typeof globalThis.fetch = async (input, init) => {
  await ensureOnlineNetwork()
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  let current = new URL(rawUrl)
  if (!['http:', 'https:'].includes(current.protocol) || current.username || current.password) {
    throw new Error('请求地址必须是不含凭据的 HTTP(S) 链接')
  }
  if (isForbiddenMetadataOrUnspecifiedHost(current.hostname)) {
    throw new Error('已拦截指向受限地址的请求')
  }
  const initialOrigin = current.origin
  const initialPrivate = isPrivateOrLoopbackHost(current.hostname)
  const baseHeaders = normalizeHeaders(init?.headers)
  const ses = session.fromPartition(ONLINE_SOURCE_PARTITION)
  const maxRedirects = 5

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const sameOrigin = current.origin === initialOrigin
    const headers = sameOrigin ? { ...baseHeaders } : stripCrossOriginHeaders(baseHeaders)
    const res = await ses.fetch(current.href, {
      ...init,
      headers,
      redirect: 'manual',
      credentials: sameOrigin ? (init?.credentials ?? 'include') : 'omit'
    })
    if ([301, 302, 303, 307, 308].includes(res.status) && init?.redirect !== 'manual') {
      const loc = res.headers?.get?.('location')
      await res.body?.cancel?.().catch(() => { /* best-effort */ })
      if (!loc || hop === maxRedirects) throw new Error('网页重定向次数超过限制或缺少跳转地址')
      const next = new URL(loc, current)
      const nextPrivate = isPrivateOrLoopbackHost(next.hostname)
      if (
        !['http:', 'https:'].includes(next.protocol) ||
        next.username ||
        next.password ||
        isForbiddenMetadataOrUnspecifiedHost(next.hostname) ||
        (nextPrivate && (!initialPrivate || next.origin !== initialOrigin))
      ) {
        throw new Error('已拦截不安全的重定向目标')
      }
      current = next
      continue
    }
    return res
  }
  throw new Error('网页重定向次数超过限制')
}

export async function onlineNetworkStatus(url: string): Promise<{ resolved: string }> {
  const target = new URL(url)
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('请输入有效的网站地址')
  await ensureOnlineNetwork()
  return { resolved: await session.fromPartition(ONLINE_SOURCE_PARTITION).resolveProxy(target.href) }
}

export async function probeOnlineNetwork(url: string): Promise<OnlineNetworkProbe> {
  const target = new URL(url)
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('请输入有效的网站地址')
  await ensureOnlineNetwork()
  const network = session.fromPartition(ONLINE_SOURCE_PARTITION)
  const resolved = await network.resolveProxy(target.href)
  let response: Response
  try {
    response = await onlineFetch(target.href, {
      method: 'GET',
      headers: { Accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(15000)
    })
  } catch (cause) {
    throw new Error(`代理路由：${resolved}。${onlineErrorMessage(cause)}`)
  }
  const contentType = response.headers.get('content-type') || ''
  const result: OnlineNetworkProbe = {resolved,status:response.status,statusText:response.statusText,finalUrl:response.url,contentType,outcome:'response_received',pageInspected:false,sampleTruncated:false}
  if (response.status === 407) result.outcome = 'proxy_auth_required'
  else if (response.status === 429) result.outcome = 'rate_limited'
  else if ([401,403].includes(response.status)) result.outcome = 'restricted'
  else if (response.status >= 500) result.outcome = 'server_error'
  else if (!response.ok) result.outcome = 'http_error'
  if (response.ok && (!contentType || /text\/html|application\/xhtml\+xml/i.test(contentType)) && response.body) {
    const reader = response.body.getReader(), chunks: Uint8Array[] = [], budget = 64 * 1024
    let length = 0
    try {
      while (length < budget) {
        const {done,value} = await reader.read()
        if (done) break
        const part = value.slice(0,budget-length); chunks.push(part); length += part.length
        if (length === budget) result.sampleTruncated = true
      }
      const bytes = new Uint8Array(length); let offset = 0
      for (const chunk of chunks) {bytes.set(chunk,offset);offset += chunk.length}
      result.pageInspected = true
      if (onlineVerificationPage(new TextDecoder().decode(bytes))) result.outcome = 'verification_required'
    } catch (cause) {
      throw new Error(`代理路由：${resolved}。读取网页诊断内容失败：${onlineErrorMessage(cause)}`)
    } finally {await reader.cancel().catch(() => { /* best-effort */ });reader.releaseLock()}
  } else await response.body?.cancel().catch(() => { /* best-effort */ })
  return result
}
