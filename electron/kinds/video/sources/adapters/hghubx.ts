import zlib from 'node:zlib'
import type {
  VideoSourceCatalogOption,
  VideoSourceContentRating,
  VideoSourceManifest,
  VideoSourceMediaPolicy
} from '../../../../../src/types/video-source.ts'
import { isPrivateOrLoopbackHost } from '../../../../services/network/url-policy.ts'
import { validateSourceManifest } from '../contract.ts'

export const HGHUBX_SHARE_CODE_PREFIX = 'hghubx-src://'
export const HGHUBX_BUNDLE_PREFIX = 'hghubx-bundle://'
const MAX_SINGLE_PKG_BYTES = 2 * 1024 * 1024 // 2 MiB
const MAX_BUNDLE_JSON_BYTES = 20 * 1024 * 1024 // 20 MiB
const ADULT_HINT_RE = /18\+|成人|伦理|福利|里番|禁漫|色|porn|hentai|nsfw|av\b|jav|hg\b|hghg/i

export interface HghubxManifest {
  schemaVersion: number
  id: string
  name: string
  version: string
  apiVersion: string
  description?: string
  author?: string
  runtime: { kind: string; entry?: string }
  network?: {
    origins?: string[]
    mediaOrigins?: string[]
    publishOrigins?: string[]
    mode?: string
  }
  capabilities?: {
    home?: boolean
    search?: boolean
    catalog?: { categories?: boolean; topics?: boolean; tags?: boolean; rankings?: boolean; authors?: boolean }
    detail?: { episodes?: boolean; related?: boolean; comments?: boolean }
    playback?: { hls?: boolean; mp4?: boolean; subtitles?: boolean; qualities?: boolean }
    posts?: boolean
    account?: boolean
    lines?: boolean
  }
  media?: {
    imageDecrypt?: {
      algorithm: string
      key?: string
      iv?: string
      keyEncoding?: 'utf8' | 'hex' | 'base64'
      offset?: number
      limit?: number
      stripBytes?: number
      maxScanBytes?: number
    }
    hlsUnwrap?: {
      kind: string
      chunk?: string
      encoding?: 'flag-zlib' | 'raw' | 'zlib'
      stripBytes?: number
      maxScanBytes?: number
      allowFmp4?: boolean
    }
    imageHosts?: string[]
    imageHeaders?: Record<string, string>
    coverAspect?: string
  }
  catalog?: {
    shortcuts?: Array<{ id: string; label: string; icon?: string }>
    channels?: Array<{ id: string; label: string; kind?: string; icon?: string }>
  }
}

export interface HghubxSourcePackage {
  schemaVersion: number
  manifest: HghubxManifest
  code: string
  updateUrls?: string[]
  signature?: { algorithm?: string; keyId?: string; publicKey?: string; sig?: string }
}

/**
 * 解包 `hghubx://import?url=<HTTPS地址>` 深链，返回安全的远端 HTTPS 下载地址。
 * 若输入不是 `hghubx://` 深链则返回 null；若深链格式或目标地址不合法则抛出中文错误。
 */
export function unwrapHghubxDeepLink(rawInput: string): string | null {
  const trimmed = String(rawInput ?? '').trim()
  if (!/^hghubx:\/\//i.test(trimmed)) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('HGhubX 导入链接格式无效，请检查是否复制完整')
  }
  const host = parsed.hostname.toLowerCase()
  const pathPart = parsed.pathname.replace(/^\/+/, '').toLowerCase()
  if (host !== 'import' && pathPart !== 'import') {
    throw new Error('不支持的 HGhubX 链接类型，目前仅支持 hghubx://import?url=...')
  }
  const target = (parsed.searchParams.get('url') ?? '').trim()
  if (!target) {
    throw new Error('HGhubX 导入链接缺少 url 参数')
  }
  let targetUrl: URL
  try {
    targetUrl = new URL(target)
  } catch {
    throw new Error('HGhubX 导入链接内的远端地址无效')
  }
  if (!['https:', 'http:'].includes(targetUrl.protocol) || targetUrl.username || targetUrl.password) {
    throw new Error('HGhubX 导入链接仅支持不含账号密码的公网 HTTP(S) 插件地址')
  }
  if (isPrivateOrLoopbackHost(targetUrl.hostname)) {
    throw new Error('已拦截指向本机或内网的插件包地址')
  }
  return targetUrl.href
}

export function isHghubxShareCode(rawInput: string): boolean {
  const trimmed = String(rawInput ?? '').trim()
  return trimmed.startsWith(HGHUBX_SHARE_CODE_PREFIX) || trimmed.startsWith(HGHUBX_BUNDLE_PREFIX)
}

function gunzipBase64Url(encoded: string, maxOutputBytes: number): string {
  const compact = encoded.replace(/\s+/g, '')
  if (!compact) throw new Error('分享口令内容为空')
  const std = compact.replace(/-/g, '+').replace(/_/g, '/')
  const padLen = (4 - (std.length % 4)) % 4
  const padded = std + '='.repeat(padLen)
  const gz = Buffer.from(padded, 'base64')
  if (!gz.length) throw new Error('分享口令编码无效')
  try {
    const out = zlib.gunzipSync(gz, { maxOutputLength: maxOutputBytes })
    return out.toString('utf8')
  } catch {
    throw new Error('分享口令解压失败或超出体积上限，请确认复制完整')
  }
}

export function isHghubxPackageObject(val: unknown): val is HghubxSourcePackage {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false
  const o = val as Record<string, unknown>
  return (
    Number(o.schemaVersion) === 1 &&
    Boolean(o.manifest && typeof o.manifest === 'object' && !Array.isArray(o.manifest)) &&
    typeof o.code === 'string' &&
    o.code.trim().length > 0
  )
}

export function parseHghubxPackagesFromObject(val: unknown): HghubxSourcePackage[] {
  if (isHghubxPackageObject(val)) return [val]
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const o = val as Record<string, unknown>
    if (Array.isArray(o.sources)) {
      const pkgs = o.sources.filter(isHghubxPackageObject)
      if (pkgs.length) return pkgs
    }
  }
  throw new Error('不是有效的 HGhubX v1 视频源插件包（缺少 schemaVersion、manifest 或 code 字段）')
}

export function decodeHghubxShareCode(rawInput: string): HghubxSourcePackage[] {
  const trimmed = String(rawInput ?? '').trim()
  if (trimmed.startsWith(HGHUBX_SHARE_CODE_PREFIX)) {
    const jsonText = gunzipBase64Url(trimmed.slice(HGHUBX_SHARE_CODE_PREFIX.length), MAX_SINGLE_PKG_BYTES)
    let parsed: unknown
    try {
      parsed = JSON.parse(jsonText)
    } catch {
      throw new Error('HGhubX 分享口令内的插件数据损坏')
    }
    return parseHghubxPackagesFromObject(parsed)
  }
  if (trimmed.startsWith(HGHUBX_BUNDLE_PREFIX)) {
    const jsonText = gunzipBase64Url(trimmed.slice(HGHUBX_BUNDLE_PREFIX.length), MAX_BUNDLE_JSON_BYTES)
    let parsed: unknown
    try {
      parsed = JSON.parse(jsonText)
    } catch {
      throw new Error('HGhubX 多源分享包内的数据损坏')
    }
    return parseHghubxPackagesFromObject(parsed)
  }
  throw new Error('不支持的分享口令格式')
}

function mapImageDecrypt(raw?: NonNullable<HghubxManifest['media']>['imageDecrypt']): VideoSourceMediaPolicy['imageDecrypt'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const alg = String(raw.algorithm ?? '').trim().toLowerCase()
  if (alg === 'aes-128-cbc' || alg === 'aes-256-cbc') {
    if (!raw.key) return undefined
    return { mode: alg, key: raw.key, iv: raw.iv, keyEncoding: raw.keyEncoding }
  }
  if (alg === 'aes-128-ecb' || alg === 'aes-256-ecb') {
    if (!raw.key) return undefined
    return { mode: alg, key: raw.key, keyEncoding: raw.keyEncoding }
  }
  if (alg === 'xor') {
    if (!raw.key) return undefined
    return { mode: 'xor', key: raw.key, keyEncoding: raw.keyEncoding, offset: raw.offset, limit: raw.limit }
  }
  if (alg === 'prefix-strip') {
    if (typeof raw.stripBytes === 'number' && raw.stripBytes > 0) {
      return { mode: 'prefix-strip', bytes: raw.stripBytes }
    }
    return { mode: 'magic-scan', maxOffset: raw.maxScanBytes ?? 4096 }
  }
  if (alg === 'magic-scan') {
    return { mode: 'magic-scan', maxOffset: raw.maxScanBytes ?? 4096 }
  }
  return undefined
}

function mapHlsUnwrap(raw?: NonNullable<HghubxManifest['media']>['hlsUnwrap']): VideoSourceMediaPolicy['hlsUnwrap'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const kind = String(raw.kind ?? '').trim().toLowerCase()
  if (kind === 'png-chunk') {
    return { mode: 'png-chunk', chunk: raw.chunk, encoding: raw.encoding }
  }
  if (kind === 'prefix-strip' && typeof raw.stripBytes === 'number' && raw.stripBytes > 0) {
    return { mode: 'prefix-strip', bytes: raw.stripBytes }
  }
  if (kind === 'ts-sync') {
    return { mode: 'ts-sync', maxOffset: raw.maxScanBytes ?? 8192, fmp4Fallback: raw.allowFmp4 !== false }
  }
  return undefined
}

function sanitizeImageHeaders(raw?: Record<string, string>): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const low = k.trim().toLowerCase()
    if ((low === 'referer' || low === 'user-agent') && typeof v === 'string' && v.trim() && !/[\r\n]/.test(v)) {
      out[low === 'referer' ? 'Referer' : 'User-Agent'] = v.trim()
    }
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * 将 HGhubX v1 插件包转换为抱一标准 VideoSourceManifest + 内联 JS 代码。
 */
export function convertHghubxPackage(
  pkg: HghubxSourcePackage,
  ratingOverride?: VideoSourceContentRating
): { manifest: VideoSourceManifest; code: string } {
  if (Number(pkg.schemaVersion) !== 1) {
    throw new Error('暂仅支持 HGhubX schemaVersion = 1 的视频源插件包')
  }
  const m = pkg.manifest
  if (!m || typeof m !== 'object') {
    throw new Error('插件包缺少 manifest 清单')
  }
  if (String(m.apiVersion ?? '1') !== '1') {
    throw new Error('暂仅支持 HGhubX apiVersion = "1" 的视频源插件包')
  }
  if (m.runtime && m.runtime.kind && m.runtime.kind !== 'quickjs') {
    throw new Error(`暂不支持 ${m.runtime.kind} 运行时的插件包`)
  }
  const code = String(pkg.code ?? '')
  if (!code.trim()) throw new Error('插件包缺少可执行的 JS 脚本内容')
  if (Buffer.byteLength(code, 'utf8') > MAX_SINGLE_PKG_BYTES) {
    throw new Error('插件脚本体积超过 2 MB 上限')
  }

  const origins = Array.isArray(m.network?.origins)
    ? m.network!.origins.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
    : []
  const mediaOriginsRaw = Array.isArray(m.network?.mediaOrigins)
    ? m.network!.mediaOrigins.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
    : []
  const publishOrigins = Array.isArray(m.network?.publishOrigins)
    ? m.network!.publishOrigins.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
    : []

  // HGhubX 协议中 mediaOrigins 仅用于清单声明而不拦截动态 CDN，补齐 https://* 以便代理顺畅放行公网 CDN（仍拦截私网/回环）
  const mediaOrigins = [...new Set([...mediaOriginsRaw, 'https://*'])]

  const firstExactOrigin = origins.find((o) => /^https?:\/\/[^*]+$/i.test(o))

  const categories: VideoSourceCatalogOption[] = []
  const seenCat = new Set<string>()
  const pushCat = (idRaw: unknown, labelRaw: unknown) => {
    const id = String(idRaw ?? '').trim()
    const label = String(labelRaw ?? '').trim()
    if (!id || !label || seenCat.has(id)) return
    seenCat.add(id)
    categories.push({ id, label })
  }
  for (const ch of m.catalog?.channels ?? []) {
    if (ch && ch.kind !== 'post') pushCat(ch.id, ch.label)
  }
  for (const sc of m.catalog?.shortcuts ?? []) {
    if (sc) pushCat(sc.id, sc.label)
  }

  const cap = m.capabilities ?? {}
  const canPlay = Boolean(cap.playback?.hls || cap.playback?.mp4 || origins.length > 0)

  const inferredRating: VideoSourceContentRating =
    ratingOverride ??
    (ADULT_HINT_RE.test([m.id, m.name, m.description].filter(Boolean).join(' ')) ? 'adult' : 'general')

  const imageDecrypt = mapImageDecrypt(m.media?.imageDecrypt)
  const hlsUnwrap = mapHlsUnwrap(m.media?.hlsUnwrap)
  const imageHeaders = sanitizeImageHeaders(m.media?.imageHeaders)
  const imageHosts = Array.isArray(m.media?.imageHosts)
    ? m.media!.imageHosts.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : undefined
  const media: VideoSourceMediaPolicy | undefined =
    imageDecrypt || hlsUnwrap || imageHeaders || imageHosts?.length
      ? {
          ...(imageHosts?.length ? { imageHosts } : {}),
          ...(imageHeaders ? { imageHeaders } : {}),
          ...(imageDecrypt ? { imageDecrypt } : {}),
          ...(hlsUnwrap ? { hlsUnwrap } : {})
        }
      : undefined

  const descriptionParts = [
    m.description ? String(m.description).trim() : '',
    m.author ? `作者：${String(m.author).trim()}` : '',
    'HGhubX v1 兼容插件'
  ].filter(Boolean)

  const manifest = validateSourceManifest({
    id: String(m.id ?? '').trim().toLowerCase(),
    name: String(m.name ?? '').trim(),
    version: String(m.version ?? '1.0.0').trim(),
    apiVersion: '1',
    kind: 'js-plugin',
    pluginFormat: 'hghubx-v1',
    contentRating: inferredRating,
    description: descriptionParts.join(' · ').slice(0, 400),
    homeUrl: firstExactOrigin,
    capabilities: {
      home: cap.home !== false,
      search: cap.search !== false,
      catalog: cap.catalog
        ? {
            categories: Boolean(cap.catalog.categories || categories.length > 0),
            rankings: Boolean(cap.catalog.rankings),
            tags: Boolean(cap.catalog.tags)
          }
        : categories.length > 0
          ? { categories: true }
          : undefined,
      detail: {
        episodes: cap.detail?.episodes !== false,
        related: Boolean(cap.detail?.related)
      },
      playback: {
        hls: Boolean(cap.playback?.hls),
        mp4: Boolean(cap.playback?.mp4),
        qualities: Boolean(cap.playback?.qualities)
      },
      download: canPlay,
      lines: Boolean(cap.lines || origins.length > 1),
      account: Boolean(cap.account)
    },
    network: {
      origins,
      mediaOrigins,
      publishOrigins,
      mode: m.network?.mode === 'browser' ? 'browser' : 'http'
    },
    media,
    categories: categories.length ? categories : undefined
  })

  return { manifest, code }
}
