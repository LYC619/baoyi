import type { VideoSourceContentRating, VideoSourceManifest } from '../../../../../src/types/video-source.ts'
import { isPrivateOrLoopbackHost } from '../../../../services/network/url-policy.ts'
import { buildMacCmsManifest, normalizeMacCmsApiUrl, type MacCmsConfig } from './maccms.ts'

export interface ParsedTvBoxSubscription {
  accepted: Array<{ manifest: VideoSourceManifest; config: MacCmsConfig }>
  rejected: Array<{ name: string; reason: string }>
}

const UNSAFE_API_PATTERNS = [
  /\.jar(?:\?|$|#)/i,
  /\.py(?:\?|$|#)/i,
  /\.js(?:\?|$|#)/i,
  /\bcsp_/i,
  /^assets:\/\//i,
  /^file:\/\//i
]

const ADULT_HINT_PATTERN = /18\+|成人|伦理|福利|里番|AV|色|porn|hentai|nsfw/i

const MAX_BASE58_INPUT_BYTES = 768 * 1024
const MAX_BASE58_DECODED_BYTES = 512 * 1024
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const BASE58_MAP = new Int16Array(128).fill(-1)
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  BASE58_MAP[BASE58_ALPHABET.charCodeAt(i)] = i
}

/**
 * 解码 Base58 编码的订阅载荷（例如 MoonTV / LunaTV `format=2` 接口）。
 * 按块（10 位一算）配合原生 BigInt 转换，避免大载荷 O(N^2) 卡顿并严控字节上限。
 */
export function decodeBase58(input: string): Buffer {
  const trimmed = String(input ?? '').trim()
  if (!trimmed) throw new Error('Base58 内容为空')
  let leadingZeros = 0
  let sawNonZero = false
  const digits: number[] = []
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i)
    if (code === 32 || code === 9 || code === 10 || code === 13) continue
    if (code >= 128) throw new Error('包含非 Base58 字符')
    const digit = BASE58_MAP[code]
    if (digit < 0) throw new Error('包含非 Base58 字符')
    if (!sawNonZero) {
      if (digit === 0) {
        leadingZeros++
        if (leadingZeros > MAX_BASE58_DECODED_BYTES) throw new Error('Base58 订阅内容超出体积上限')
        continue
      }
      sawNonZero = true
    }
    if (digits.length >= MAX_BASE58_INPUT_BYTES) throw new Error('Base58 订阅内容超出体积上限')
    digits.push(digit)
  }
  if (!digits.length) return Buffer.alloc(leadingZeros, 0)

  // 分治转大整数，确保数百 KB 的订阅在几毫秒内完成
  const convertSlice = (start: number, end: number): bigint => {
    const len = end - start
    if (len <= 10) {
      let acc = 0n
      for (let i = start; i < end; i++) acc = acc * 58n + BigInt(digits[i])
      return acc
    }
    const mid = (start + end) >> 1
    const hi = convertSlice(start, mid)
    const lo = convertSlice(mid, end)
    return hi * (58n ** BigInt(end - mid)) + lo
  }

  const value = convertSlice(0, digits.length)
  let hex = value.toString(16)
  if (hex.length % 2 === 1) hex = '0' + hex
  const body = hex === '00' ? Buffer.alloc(0) : Buffer.from(hex, 'hex')
  if (leadingZeros + body.length > MAX_BASE58_DECODED_BYTES) {
    throw new Error('Base58 订阅内容超出体积上限')
  }
  return leadingZeros > 0 ? Buffer.concat([Buffer.alloc(leadingZeros, 0), body]) : body
}

function isSubscriptionRoot(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false
  const obj = val as Record<string, unknown>
  if ('manifest' in obj && 'code' in obj) return false
  return (
    (Boolean(obj.api_site) && typeof obj.api_site === 'object' && !Array.isArray(obj.api_site)) ||
    Array.isArray(obj.sites)
  )
}

function tryParseSubscriptionJsonText(text: string): Record<string, unknown> | null {
  const cleaned = String(text ?? '')
    .replace(/^﻿/, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .trim()
  if (!cleaned.startsWith('{')) return null
  if (!cleaned.includes('"api_site"') && !cleaned.includes('"sites"')) return null
  try {
    const parsed = JSON.parse(cleaned)
    return isSubscriptionRoot(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * 尝试将原始订阅文本解码为标准订阅对象，依次兼容：
 * 1. 裸 JSON（支持 BOM 与整行 `//` 注释）
 * 2. Base64 / Base64URL 编码的 JSON
 * 3. Base58 编码的 JSON（MoonTV / LunaTV `format=2`）
 */
export function tryDecodeSubscriptionPayload(rawText: string): Record<string, unknown> | null {
  const trimmed = String(rawText ?? '').replace(/^﻿/, '').trim()
  if (!trimmed || trimmed.startsWith('hghubx-src://') || trimmed.startsWith('hghubx-bundle://')) {
    return null
  }

  // 1. Plain JSON
  const plainJson = tryParseSubscriptionJsonText(trimmed)
  if (plainJson) return plainJson
  if (trimmed.startsWith('{')) return null

  const compact = trimmed.replace(/\s+/g, '')
  if (compact.length < 16) return null

  // 2. Base64 / Base64URL
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) {
    try {
      const normalized = compact.replace(/-/g, '+').replace(/_/g, '/')
      const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
      const decoded = Buffer.from(padded, 'base64').toString('utf8')
      const parsed = tryParseSubscriptionJsonText(decoded)
      if (parsed) return parsed
    } catch {
      /* fall through to Base58 */
    }
  }

  // 3. Base58 (MoonTV / LunaTV `format=2`)
  if (compact.length <= MAX_BASE58_INPUT_BYTES) {
    try {
      const decoded = decodeBase58(compact).toString('utf8')
      const parsed = tryParseSubscriptionJsonText(decoded)
      if (parsed) return parsed
    } catch {
      /* not valid Base58 */
    }
  }

  return null
}

/**
 * 解析 TVBox / MoonTV / LunaTV 标准订阅清单（支持裸 JSON、Base64/Base64URL 与 Base58 `format=2`）。
 *
 * 安全红线：
 * - 严格仅消费标准 JSON/CMS API 站点（公网 HTTP(S) 接口）；
 * - 显式拒绝并跳过所有 JAR、Spider 字节码、JS/Python 动态爬虫（type = 3/4）、本地文件路径及私网地址；
 * - 永不下载或执行顶层 spider 字段指向的外部 JAR。
 */
export function parseTvBoxSubscriptionJson(
  rawText: string,
  defaultRating?: VideoSourceContentRating
): ParsedTvBoxSubscription {
  const root = tryDecodeSubscriptionPayload(rawText)
  if (!root) {
    // 若是合法 JSON 但缺 sites / api_site，给出更明确的提示
    const trimmed = String(rawText ?? '').replace(/^﻿/, '').trim()
    if (trimmed.startsWith('{')) {
      try {
        JSON.parse(trimmed.replace(/^\s*\/\/.*$/gm, ''))
        throw new Error('订阅 JSON 中未找到可识别的 sites 或 api_site 视频源列表')
      } catch (err) {
        if (err instanceof Error && err.message.includes('sites 或 api_site')) throw err
      }
    }
    throw new Error('订阅内容不是有效的 JSON、Base64 或 Base58 订阅格式')
  }

  const accepted: ParsedTvBoxSubscription['accepted'] = []
  const rejected: ParsedTvBoxSubscription['rejected'] = []
  const seenApis = new Set<string>()

  // 1. Standard TVBox `sites: Array<{ key, name, type, api, ext?, ... }>`
  if (Array.isArray(root.sites)) {
    for (const rawSite of root.sites) {
      if (!rawSite || typeof rawSite !== 'object') continue
      const site = rawSite as Record<string, unknown>
      const name = String(site.name ?? site.key ?? '未命名站点').trim() || '未命名站点'
      const type = Number(site.type)
      const api = String(site.api ?? '').trim()

      const isHttp = /^https?:\/\//i.test(api)
      const isStandardJsonSite =
        type === 0 || type === 1 || (isHttp && /\/provide\/vod/i.test(api) && !UNSAFE_API_PATTERNS.some((re) => re.test(api)))

      if (!isStandardJsonSite) {
        rejected.push({
          name,
          reason: `已跳过非标准 JSON 站点（type=${Number.isFinite(type) ? type : '未知'}，不执行 JAR 或外部爬虫）`
        })
        continue
      }
      if (!api || UNSAFE_API_PATTERNS.some((re) => re.test(api))) {
        rejected.push({ name, reason: '已跳过包含 JAR / 脚本或非 HTTP 接口的条目' })
        continue
      }

      let safeUrl: string
      try {
        safeUrl = normalizeMacCmsApiUrl(api)
      } catch (err) {
        rejected.push({ name, reason: err instanceof Error ? err.message : '接口地址不安全' })
        continue
      }
      if (seenApis.has(safeUrl)) continue
      seenApis.add(safeUrl)

      const rating: VideoSourceContentRating =
        defaultRating ?? (ADULT_HINT_PATTERN.test(name) || site.adult === true ? 'adult' : 'general')

      const manifest = buildMacCmsManifest({
        kind: 'tvbox',
        name,
        apiUrl: safeUrl,
        contentRating: rating,
        description: `来自 TVBox JSON 订阅（${new URL(safeUrl).hostname}）`
      })
      accepted.push({ manifest, config: { apiUrl: safeUrl } })
    }
  }

  // 2. MoonTV / LunaTV `api_site: Record<string, { api, name, detail? }>`
  if (root.api_site && typeof root.api_site === 'object' && !Array.isArray(root.api_site)) {
    for (const [key, val] of Object.entries(root.api_site as Record<string, unknown>)) {
      if (!val || typeof val !== 'object') continue
      const entry = val as Record<string, unknown>
      const name = String(entry.name ?? key).trim() || key
      const api = String(entry.api ?? '').trim()
      if (!api || UNSAFE_API_PATTERNS.some((re) => re.test(api))) {
        rejected.push({ name, reason: '已跳过不安全或非标准接口地址' })
        continue
      }
      let safeUrl: string
      try {
        safeUrl = normalizeMacCmsApiUrl(api)
      } catch (err) {
        rejected.push({ name, reason: err instanceof Error ? err.message : '接口地址不安全' })
        continue
      }
      if (seenApis.has(safeUrl)) continue
      seenApis.add(safeUrl)

      const rating: VideoSourceContentRating =
        defaultRating ?? (ADULT_HINT_PATTERN.test(name) || entry.is_adult === true ? 'adult' : 'general')
      const manifest = buildMacCmsManifest({
        kind: 'tvbox',
        name,
        apiUrl: safeUrl,
        contentRating: rating,
        description: `来自生态 JSON 订阅（${new URL(safeUrl).hostname}）`
      })
      accepted.push({ manifest, config: { apiUrl: safeUrl } })
    }
  }

  if (!accepted.length && !rejected.length) {
    throw new Error('订阅 JSON 中未找到可识别的 sites 或 api_site 视频源列表')
  }

  return { accepted, rejected }
}

export function validateSubscriptionUrl(rawUrl: string): string {
  const trimmed = String(rawUrl ?? '').trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('订阅链接无效，请填写完整的 HTTP(S) 地址')
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('订阅链接仅支持不含账号密码的 HTTP(S) 地址')
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('已拦截指向本机或内网的订阅链接')
  }
  return parsed.href
}
