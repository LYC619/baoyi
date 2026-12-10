import { createDecipheriv, createHash } from 'node:crypto'
import tls from 'node:tls'
import { HANIME_CLOUDFLARE_IPS } from '../hanime/hanime-network-rules.ts'
import { JM_API_HOSTS } from '../../kinds/image/comic-source-rules.ts'

export const JM_DOMAIN_SECRET = 'diosfjckwpqpdfjkvnqQjsik'

export const JM_DOMAIN_SERVER_URLS = [
  'https://rup4a04-c03.tos-cn-beijing.bytepluses.com.cn/newsvr-2025.txt',
  'https://rup4a04-c02.tos-cn-hongkong.bytepluses.com/newsvr-2025.txt',
  'https://rup4a04-c01.tos-ap-southeast-1.bytepluses.com/newsvr-2025.txt'
] as const

const DOH_ENDPOINTS = [
  'https://223.5.5.5/resolve',
  'https://1.12.12.12/resolve'
] as const

const CLOUDFLARE_SEED_DOMAINS = [
  'speed.cloudflare.com',
  'pages.dev',
  'workers.dev',
  'cdnjs.cloudflare.com',
  'www.visa.cn',
  'www.garmin.cn'
] as const

const PROBE_SNI_HOST = 'picaapi.picacomic.com'
const ACCEPTED_PROBE_STATUSES = new Set([200, 204, 301, 302, 400, 401, 404])

export interface CloudflareProbeResult {
  ok: boolean
  ip: string
  latencyMs: number
  statusCode: number
}

export interface CloudflarePoolRefreshResult {
  ips: string[]
  fastestIp: string
  fastestLatencyMs: number
  checkedCount: number
  updatedAt: number
}

export interface JmPoolRefreshResult {
  apiHosts: string[]
  updatedAt: number
}

export interface BuiltinPoolRefreshOutcome {
  cloudflareOk: boolean
  jmOk: boolean
  cloudflareIps: string[]
  fastestIp: string
  fastestLatencyMs: number
  jmApiHosts: string[]
  updatedAt: number
}

export function isPublicIpv4(raw: string): boolean {
  const value = String(raw ?? '').trim()
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value)
  if (!match) return false
  const octets = match.slice(1).map(Number)
  if (octets.some((n, idx) => !Number.isInteger(n) || n < 0 || n > 255 || String(n) !== match[idx + 1])) {
    return false
  }
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 169 && b === 254) return false
  if (a === 192 && b === 168) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  return true
}

export function parseCustomIps(raw = ''): string[] {
  const seen = new Set<string>()
  for (const token of String(raw ?? '').split(/[\s,;，；]+/)) {
    const ip = token.trim()
    if (!ip) continue
    if (!isPublicIpv4(ip)) {
      throw new Error('优选 IP 格式不正确，请填写有效的公网 IPv4 地址')
    }
    seen.add(ip)
    if (seen.size >= 24) break
  }
  return [...seen]
}

export function mergeCloudflarePool(
  customRaw = '',
  dynamicIps: readonly string[] = [],
  fallback: readonly string[] = HANIME_CLOUDFLARE_IPS
): string[] {
  const custom = (() => {
    try { return parseCustomIps(customRaw) } catch { return [] }
  })()
  const seen = new Set<string>()
  const out: string[] = []
  for (const candidate of [...custom, ...dynamicIps, ...fallback]) {
    const ip = String(candidate ?? '').trim()
    if (!isPublicIpv4(ip) || seen.has(ip)) continue
    seen.add(ip)
    out.push(ip)
    if (out.length >= 24) break
  }
  return out.length ? out : [...HANIME_CLOUDFLARE_IPS]
}

export function isSafeJmApiHost(raw: string): boolean {
  const host = String(raw ?? '').trim().toLowerCase()
  if (host.length < 4 || host.length > 120) return false
  if (/^\d+(?:\.\d+){3}$/.test(host)) return false
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) return false
  const labels = host.split('.')
  if (labels.some((part) => !part || part.startsWith('-') || part.endsWith('-'))) return false
  const tld = labels[labels.length - 1]
  if (['local', 'lan', 'internal', 'localhost'].includes(tld) || /^\d+$/.test(tld)) return false
  return true
}

export function mergeJmApiHosts(
  dynamicHosts: readonly string[] = [],
  fallback: readonly string[] = JM_API_HOSTS
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of [...dynamicHosts, ...fallback]) {
    const host = String(item ?? '').trim().toLowerCase()
    if (!isSafeJmApiHost(host) || seen.has(host)) continue
    seen.add(host)
    out.push(host)
    if (out.length >= 16) break
  }
  return out
}

export function parseHttpProbeHead(raw: string): { statusCode: number; cfRay: string } {
  const headEnd = raw.indexOf('\r\n\r\n')
  const headText = headEnd >= 0 ? raw.slice(0, headEnd) : raw
  const lines = headText.split('\r\n')
  const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/i.exec(lines[0] ?? '')
  const statusCode = statusMatch ? Number(statusMatch[1]) : 0
  let cfRay = ''
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(':')
    if (idx <= 0) continue
    if (lines[i].slice(0, idx).trim().toLowerCase() === 'cf-ray') {
      cfRay = lines[i].slice(idx + 1).trim()
      break
    }
  }
  return { statusCode, cfRay }
}

export function isHealthyCloudflareCustomerProbe(head: { statusCode: number; cfRay: string }): boolean {
  return Boolean(head.cfRay) && ACCEPTED_PROBE_STATUSES.has(head.statusCode)
}

export function probeCloudflareCustomerEdge(ip: string, timeoutMs = 2800): Promise<CloudflareProbeResult> {
  if (!isPublicIpv4(ip)) {
    return Promise.resolve({ ok: false, ip, latencyMs: timeoutMs, statusCode: 0 })
  }
  return new Promise((resolve) => {
    const startedAt = Date.now()
    let settled = false
    let received = ''
    const finish = (ok: boolean, statusCode = 0) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve({ ok, ip, latencyMs: Math.max(1, Date.now() - startedAt), statusCode })
    }
    const socket = tls.connect({
      host: ip,
      port: 443,
      servername: PROBE_SNI_HOST,
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: true
    })
    const timer = setTimeout(() => finish(false, 0), timeoutMs)
    socket.once('secureConnect', () => {
      socket.write(
        `GET / HTTP/1.1\r\nHost: ${PROBE_SNI_HOST}\r\nUser-Agent: Mozilla/5.0\r\nConnection: close\r\n\r\n`
      )
    })
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1')
      if (received.includes('\r\n\r\n') || received.length > 8192) {
        const parsed = parseHttpProbeHead(received)
        finish(isHealthyCloudflareCustomerProbe(parsed), parsed.statusCode)
      }
    })
    socket.once('end', () => {
      const parsed = parseHttpProbeHead(received)
      finish(isHealthyCloudflareCustomerProbe(parsed), parsed.statusCode)
    })
    socket.once('error', () => finish(false, 0))
  })
}

export async function discoverCloudflareCandidatesViaDoh(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch
): Promise<string[]> {
  const discovered = new Set<string>()
  const tasks: Array<Promise<void>> = []
  for (const endpoint of DOH_ENDPOINTS) {
    for (const domain of CLOUDFLARE_SEED_DOMAINS) {
      tasks.push(
        (async () => {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 3000)
          try {
            const url = `${endpoint}?name=${encodeURIComponent(domain)}&type=A`
            const res = await fetchImpl(url, {
              headers: { accept: 'application/dns-json' },
              signal: controller.signal
            })
            if (!res.ok) return
            const json = (await res.json()) as { Answer?: Array<{ type?: number; data?: string }> }
            for (const ans of json.Answer ?? []) {
              const ip = String(ans?.data ?? '').trim()
              if (ans?.type === 1 && isPublicIpv4(ip) && !ip.endsWith('.1')) {
                discovered.add(ip)
              }
            }
          } catch {
            /* best-effort DoH discovery */
          } finally {
            clearTimeout(timer)
          }
        })()
      )
    }
  }
  await Promise.allSettled(tasks)
  return [...discovered]
}

export async function refreshCloudflareEdgePool(options: {
  customRaw?: string
  cachedIps?: readonly string[]
  fetchImpl?: typeof globalThis.fetch
  probeImpl?: (ip: string) => Promise<CloudflareProbeResult>
} = {}): Promise<CloudflarePoolRefreshResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const probeImpl = options.probeImpl ?? ((ip: string) => probeCloudflareCustomerEdge(ip, 2800))
  const dohIps = await discoverCloudflareCandidatesViaDoh(fetchImpl)
  const customIps = (() => {
    try { return parseCustomIps(options.customRaw ?? '') } catch { return [] }
  })()

  const candidates: string[] = []
  const seen = new Set<string>()
  for (const ip of [...customIps, ...(options.cachedIps ?? []), ...HANIME_CLOUDFLARE_IPS, ...dohIps]) {
    if (!isPublicIpv4(ip) || seen.has(ip)) continue
    seen.add(ip)
    candidates.push(ip)
    if (candidates.length >= 18) break
  }

  const results: CloudflareProbeResult[] = []
  const concurrency = 6
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
    while (cursor < candidates.length) {
      const target = candidates[cursor++]
      results.push(await probeImpl(target))
    }
  })
  await Promise.all(workers)

  const healthy = results
    .filter((r) => r.ok)
    .sort((a, b) => a.latencyMs - b.latencyMs)
  if (!healthy.length) {
    throw new Error('未能探测到可用的内置节点，请检查网络连接或配置本地代理')
  }
  const ips = healthy.slice(0, 10).map((r) => r.ip)
  return {
    ips,
    fastestIp: healthy[0].ip,
    fastestLatencyMs: healthy[0].latencyMs,
    checkedCount: candidates.length,
    updatedAt: Date.now()
  }
}

export function decryptJmDomainPayload(cipherText: string, secret = JM_DOMAIN_SECRET): string[] {
  const cleaned = String(cipherText ?? '').replace(/^[^\x20-\x7E]+/, '').trim()
  if (!cleaned || cleaned.length > 65536 || !/^[A-Za-z0-9+/=\r\n]+$/.test(cleaned)) {
    throw new Error('漫画域名配置格式无效')
  }
  const keyHex = createHash('md5').update(secret).digest('hex')
  const decipher = createDecipheriv('aes-256-ecb', Buffer.from(keyHex, 'utf8'), null)
  const plain = Buffer.concat([decipher.update(Buffer.from(cleaned, 'base64')), decipher.final()]).toString('utf8')
  let parsed: { Server?: unknown }
  try {
    parsed = JSON.parse(plain) as { Server?: unknown }
  } catch {
    throw new Error('漫画域名列表解析失败')
  }
  if (!Array.isArray(parsed.Server)) {
    throw new Error('漫画域名列表缺少有效节点')
  }
  const hosts = mergeJmApiHosts(
    parsed.Server.filter((v): v is string => typeof v === 'string'),
    []
  )
  if (!hosts.length) {
    throw new Error('未解析到安全的漫画域名')
  }
  return hosts
}

export async function refreshJmDomainPool(options: {
  fetchImpl?: typeof globalThis.fetch
  urls?: readonly string[]
} = {}): Promise<JmPoolRefreshResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const urls = options.urls ?? JM_DOMAIN_SERVER_URLS
  let lastError: unknown = null
  for (const url of urls) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const res = await fetchImpl(url, { signal: controller.signal })
      if (!res.ok) continue
      const text = await res.text()
      const apiHosts = decryptJmDomainPayload(text)
      if (apiHosts.length) {
        return { apiHosts, updatedAt: Date.now() }
      }
    } catch (err) {
      lastError = err
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('无法拉取最新漫画域名列表，将继续使用内置备用域名')
}

let inflightRefresh: Promise<BuiltinPoolRefreshOutcome> | null = null

export async function refreshBuiltinNetworkPool(options: {
  scope?: 'all' | 'cloudflare' | 'jm'
  customRaw?: string
  cachedCloudflareIps?: readonly string[]
  cachedJmHosts?: readonly string[]
} = {}): Promise<BuiltinPoolRefreshOutcome> {
  const scope = options.scope ?? 'all'
  if (scope === 'all' && inflightRefresh) return inflightRefresh

  const run = async (): Promise<BuiltinPoolRefreshOutcome> => {
    const [cfRes, jmRes] = await Promise.allSettled([
      scope === 'jm'
        ? Promise.reject(new Error('skipped'))
        : refreshCloudflareEdgePool({
            customRaw: options.customRaw,
            cachedIps: options.cachedCloudflareIps
          }),
      scope === 'cloudflare'
        ? Promise.reject(new Error('skipped'))
        : refreshJmDomainPool()
    ])

    const cloudflareOk = cfRes.status === 'fulfilled'
    const jmOk = jmRes.status === 'fulfilled'
    if (!cloudflareOk && !jmOk) {
      if (scope === 'jm' && jmRes.status === 'rejected') throw jmRes.reason
      if (cfRes.status === 'rejected') throw cfRes.reason
      throw new Error('内置连接节点测速未成功，请检查网络或开启代理')
    }

    const updatedAt = Date.now()
    return {
      cloudflareOk,
      jmOk,
      cloudflareIps: cloudflareOk ? cfRes.value.ips : [...(options.cachedCloudflareIps ?? [])],
      fastestIp: cloudflareOk ? cfRes.value.fastestIp : '',
      fastestLatencyMs: cloudflareOk ? cfRes.value.fastestLatencyMs : 0,
      jmApiHosts: jmOk ? jmRes.value.apiHosts : [...(options.cachedJmHosts ?? [])],
      updatedAt
    }
  }

  if (scope !== 'all') return run()
  inflightRefresh = run().finally(() => {
    inflightRefresh = null
  })
  return inflightRefresh
}
