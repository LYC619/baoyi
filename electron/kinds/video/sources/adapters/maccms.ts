import crypto from 'node:crypto'
import {
  VideoSourceError,
  type VideoSource,
  type VideoSourceCard,
  type VideoSourceContext,
  type VideoSourceDetail,
  type VideoSourceManifest,
  type VideoSourcePage,
  type VideoSourcePlayInfo
} from '../contract.ts'
import type { VideoSourceCatalogOption, VideoSourceContentRating, VideoSourceEpisode, VideoSourceQuality } from '../../../../../src/types/video-source.ts'
import { isPrivateOrLoopbackHost } from '../../../../services/network/url-policy.ts'

export interface MacCmsConfig {
  apiUrl: string
  headers?: Record<string, string>
}

export interface MacCmsLineEpisode {
  lineName: string
  episodeIndex: number
  title: string
  url: string
  format: 'hls' | 'direct'
}

export function normalizeMacCmsApiUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('接口地址无效，请填写完整的 HTTP(S) 链接')
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('接口地址仅支持不含账号密码的 HTTP(S) 链接')
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('已拦截指向本机或内网的视频源接口地址')
  }
  return parsed.href
}

export function buildMacCmsSourceId(prefix: 'maccms' | 'tvbox', nameOrKey: string, apiUrl: string): string {
  const slug = String(nameOrKey ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
  const hash = crypto.createHash('sha1').update(apiUrl).digest('hex').slice(0, 8)
  return `${prefix}-${slug || 'site'}-${hash}`
}

export function buildMacCmsManifest(opts: {
  id?: string
  kind: 'maccms' | 'tvbox'
  name: string
  apiUrl: string
  contentRating?: VideoSourceContentRating
  description?: string
  categories?: VideoSourceCatalogOption[]
}): VideoSourceManifest {
  const safeUrl = normalizeMacCmsApiUrl(opts.apiUrl)
  const origin = new URL(safeUrl).origin
  const id = opts.id || buildMacCmsSourceId(opts.kind, opts.name, safeUrl)
  return {
    id,
    name: String(opts.name ?? '').trim().slice(0, 80) || new URL(safeUrl).hostname,
    version: '1.0.0',
    apiVersion: '1',
    kind: opts.kind,
    contentRating: opts.contentRating === 'adult' ? 'adult' : 'general',
    description: opts.description || `标准 JSON 接口源（${new URL(safeUrl).hostname}）`,
    homeUrl: origin,
    capabilities: {
      home: true,
      search: true,
      catalog: { categories: true },
      detail: { episodes: true },
      playback: { hls: true, mp4: true, qualities: true },
      download: true,
      lines: true
    },
    network: {
      origins: [origin],
      mediaOrigins: ['https://*', 'http://*'],
      mode: 'http'
    },
    categories: opts.categories
  }
}

const DIRECT_MEDIA_EXT_RE = /\.(?:mp4|m4v|webm|mov|mkv|flv|ogv|ts)(?:$|[?#])/i

function normalizeMediaUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  return trimmed.startsWith('//') ? `https:${trimmed}` : trimmed
}

export function classifyMacCmsStreamUrl(rawUrl: string): 'hls' | 'direct' | 'embed' {
  const normalized = normalizeMediaUrl(rawUrl)
  if (!/^https?:\/\//i.test(normalized)) return 'embed'
  const lower = normalized.toLowerCase()
  const pathPart = lower.split(/[?#]/)[0] || lower
  if (pathPart.includes('.m3u8') || lower.includes('.m3u8')) return 'hls'
  if (DIRECT_MEDIA_EXT_RE.test(pathPart)) return 'direct'
  return 'embed'
}

export function parseMacCmsPlayUrls(vodPlayFrom: unknown, vodPlayUrl: unknown): Map<string, MacCmsLineEpisode[]> {
  const fromList = String(vodPlayFrom ?? '')
    .split('$$$')
    .map((s) => s.trim())
  const urlGroups = String(vodPlayUrl ?? '')
    .split('$$$')
    .map((s) => s.trim())

  const playableEntries: Array<{ lineName: string; eps: MacCmsLineEpisode[]; hasHls: boolean }> = []
  for (let g = 0; g < urlGroups.length; g++) {
    const group = urlGroups[g]
    if (!group) continue
    const lineName = fromList[g] || `线路 ${g + 1}`
    const eps: MacCmsLineEpisode[] = []
    const entries = group.split('#').map((s) => s.trim())
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      const dollarIdx = entry.lastIndexOf('$')
      const title = dollarIdx > 0 ? entry.slice(0, dollarIdx).trim() : `第 ${i + 1} 集`
      const url = normalizeMediaUrl(dollarIdx >= 0 ? entry.slice(dollarIdx + 1) : entry)
      if (!/^https?:\/\//i.test(url)) continue
      try {
        const parsed = new URL(url)
        if (isPrivateOrLoopbackHost(parsed.hostname)) continue
      } catch {
        continue
      }
      const kind = classifyMacCmsStreamUrl(url)
      if (kind === 'embed') continue
      const numbered = /^(?:第\s*|EP\s*)?0*(\d{1,5})\s*(?:集|话|期)?$/i.exec(title)
      const episodeIndex = Number(numbered?.[1]) || i + 1
      eps.push({ lineName, episodeIndex, title: title || `第 ${i + 1} 集`, url, format: kind })
    }
    if (eps.length) {
      playableEntries.push({
        lineName,
        eps,
        hasHls: eps.some((e) => e.format === 'hls')
      })
    }
  }

  // HLS 线路优先于直链，确保默认播放与下载命中最稳定的分片流而非网页嵌套页
  playableEntries.sort((a, b) => Number(b.hasHls) - Number(a.hasHls))
  const byLine = new Map<string, MacCmsLineEpisode[]>()
  for (const item of playableEntries) {
    byLine.set(item.lineName, item.eps)
  }
  return byLine
}

function stripHtmlTags(raw: unknown): string {
  return String(raw ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function toCard(sourceId: string, row: Record<string, unknown>): VideoSourceCard {
  const id = String(row.vod_id ?? '').trim()
  const title = String(row.vod_name ?? '未命名').trim()
  const remarks = String(row.vod_remarks ?? '').trim()
  const tags: string[] = []
  for (const field of [row.type_name, row.vod_class, row.vod_area, row.vod_lang]) {
    const raw = String(field ?? '').trim()
    if (!raw) continue
    for (const part of raw.split(/[,，/\s]+/)) {
      if (part.trim() && !tags.includes(part.trim())) tags.push(part.trim())
    }
  }
  const year = Number.parseInt(String(row.vod_year ?? ''), 10) || undefined
  const score = Number.parseFloat(String(row.vod_score ?? row.vod_douban_score ?? '')) || undefined
  const isSeries = /第\d+|全\d+|更新|集|期/i.test(remarks)
  return {
    sourceId,
    id,
    title,
    originalTitle: String(row.vod_en ?? row.vod_sub ?? '').trim() || undefined,
    coverUrl: normalizeMediaUrl(String(row.vod_pic ?? '')),
    year,
    rating: score && score > 0 && score <= 10 ? score : undefined,
    tags: tags.slice(0, 12),
    videoType: isSeries ? 'series' : 'movie',
    episodeHint: remarks || undefined
  }
}

export type MacCmsFetcher = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>

/** 兼容单 `url=` 代理包装接口（如 https://proxy.example/?url=https://vod.example/api.php/provide/vod/） */
export function appendMacCmsQuery(baseUrl: string, params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') qs.set(k, String(v))
  }
  const suffix = qs.toString()
  if (!suffix) return baseUrl
  const outer = new URL(baseUrl)
  const entries = [...outer.searchParams.entries()]
  if (entries.length === 1 && entries[0][0] === 'url' && /^https?:\/\//i.test(entries[0][1])) {
    const inner = entries[0][1]
    const merged = inner.includes('?') ? `${inner}&${suffix}` : `${inner}?${suffix}`
    outer.searchParams.set('url', merged)
    return outer.href
  }
  for (const [k, v] of qs.entries()) {
    outer.searchParams.set(k, v)
  }
  return outer.href
}

export function createMacCmsVideoSource(
  manifest: VideoSourceManifest,
  config: MacCmsConfig,
  customFetcher?: MacCmsFetcher
): VideoSource {
  const apiUrl = normalizeMacCmsApiUrl(config.apiUrl)
  const fetcher: MacCmsFetcher =
    customFetcher ??
    (async (url, init) => {
      const { sourceFetch } = await import('../../../../services/network/source-session.ts')
      return sourceFetch(manifest.id, url, {
        headers: { Accept: 'application/json, text/plain, */*', ...(config.headers ?? {}), ...(init?.headers ?? {}) },
        allowedOrigins: manifest.network.origins,
        signal: init?.signal
      })
    })

  async function requestJson(params: Record<string, string | number | undefined>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const targetUrl = appendMacCmsQuery(apiUrl, params)
    const res = await fetcher(targetUrl, { signal })
    if (!res.ok) {
      throw new VideoSourceError('APP_ERROR', `接口返回 HTTP ${res.status}`, { sourceId: manifest.id })
    }
    const text = (await res.text()).replace(/^﻿/, '').trim()
    if (/^<!doctype|^<html/i.test(text)) {
      throw new VideoSourceError('APP_ERROR', '接口返回了网页内容而不是标准 MacCMS JSON 数据', { sourceId: manifest.id })
    }
    let parsed: Record<string, unknown>
    try {
      const val = JSON.parse(text)
      if (!val || typeof val !== 'object' || Array.isArray(val)) throw new Error('empty')
      parsed = val as Record<string, unknown>
    } catch {
      throw new VideoSourceError('APP_ERROR', '接口返回的不是标准 MacCMS JSON 数据', { sourceId: manifest.id })
    }
    if (parsed.code !== undefined && Number(parsed.code) !== 1 && !Array.isArray(parsed.list)) {
      const msg = String(parsed.msg ?? '').trim()
      throw new VideoSourceError('APP_ERROR', msg || `接口拒绝了本次请求（状态码 ${parsed.code}）`, { sourceId: manifest.id })
    }
    return parsed
  }

  // Keep a small per-source cache of parsed item lines so playback avoids redundant detail fetches when possible
  const lineCache = new Map<string, { title: string; coverUrl: string; lines: Map<string, MacCmsLineEpisode[]> }>()

  async function catalog(data: Record<string, unknown>, signal?: AbortSignal): Promise<Pick<VideoSourcePage, 'categories' | 'warnings'>> {
    let categories = Array.isArray(data.class) ? extractLeafCategories(data.class) : manifest.categories
    if (!categories?.length) {
      try {
        const result = await requestJson({ ac: 'list' }, signal)
        categories = Array.isArray(result.class) ? extractLeafCategories(result.class) : []
      } catch (cause) {
        return { warnings: [`分类暂时读取失败，可点击刷新重试：${cause instanceof Error ? cause.message : String(cause)}`] }
      }
    }
    manifest.categories = categories
    return { categories }
  }

  return {
    manifest,

    async home({ page, category }, ctx?: VideoSourceContext): Promise<VideoSourcePage> {
      const safePage = Math.max(1, Math.round(page || 1))
      let data = await requestJson({ ac: 'videolist', pg: safePage, t: category || undefined }, ctx?.signal)
      let list = Array.isArray(data.list) ? (data.list as Record<string, unknown>[]) : []
      if (!list.length) {
        const alt = await requestJson({ ac: 'detail', pg: safePage, t: category || undefined }, ctx?.signal).catch(() => null)
        if (alt && Array.isArray(alt.list) && alt.list.length) {
          data = alt
          list = alt.list as Record<string, unknown>[]
        }
      }
      const items = list.map((r) => toCard(manifest.id, r)).filter((c) => c.id)
      const total = Number(data.total) || items.length
      const pageCount = Number(data.pagecount) || Math.max(1, Math.ceil(total / Math.max(1, Number(data.limit) || 20)))
      return {
        items,
        ...await catalog(data, ctx?.signal),
        page: Number(data.page) || safePage,
        pages: pageCount,
        size: Number(data.limit) || items.length || 20,
        total
      }
    },

    async search({ q, page, category }, ctx?: VideoSourceContext): Promise<VideoSourcePage> {
      const safePage = Math.max(1, Math.round(page || 1))
      const keyword = String(q ?? '').trim()
      let data = await requestJson({ ac: 'videolist', wd: keyword, pg: safePage, t: category || undefined }, ctx?.signal)
      let list = Array.isArray(data.list) ? (data.list as Record<string, unknown>[]) : []
      if (!list.length) {
        const alt = await requestJson({ ac: 'detail', wd: keyword, pg: safePage, t: category || undefined }, ctx?.signal).catch(() => null)
        if (alt && Array.isArray(alt.list) && alt.list.length) {
          data = alt
          list = alt.list as Record<string, unknown>[]
        }
      }
      const items = list.map((r) => toCard(manifest.id, r)).filter((c) => c.id)
      const total = Number(data.total) || items.length
      const pageCount = Number(data.pagecount) || Math.max(1, Math.ceil(total / Math.max(1, Number(data.limit) || 20)))
      return {
        items,
        ...await catalog(data, ctx?.signal),
        page: Number(data.page) || safePage,
        pages: pageCount,
        size: Number(data.limit) || items.length || 20,
        total,
        keyword
      }
    },

    async detail({ id }, ctx?: VideoSourceContext): Promise<VideoSourceDetail> {
      let data = await requestJson({ ac: 'detail', ids: id }, ctx?.signal).catch(() => null)
      let list = data && Array.isArray(data.list) ? (data.list as Record<string, unknown>[]) : []
      if (!list.length) {
        data = await requestJson({ ac: 'videolist', ids: id }, ctx?.signal)
        list = Array.isArray(data.list) ? (data.list as Record<string, unknown>[]) : []
      }
      const row = list[0]
      if (!row) throw new VideoSourceError('APP_ERROR', '接口中未找到该作品详情', { sourceId: manifest.id })
      const card = toCard(manifest.id, row)
      const lines = parseMacCmsPlayUrls(row.vod_play_from, row.vod_play_url)
      lineCache.set(String(id), { title: card.title, coverUrl: card.coverUrl, lines })

      const byEpisode = new Map<number, MacCmsLineEpisode>()
      for (const eps of lines.values()) for (const ep of eps) {
        if (!byEpisode.has(ep.episodeIndex)) byEpisode.set(ep.episodeIndex, ep)
      }
      const episodes: VideoSourceEpisode[] = [...byEpisode.values()].sort((a,b) => a.episodeIndex - b.episodeIndex).map(ep => ({
        id: String(ep.episodeIndex),
        season: 0,
        episode: ep.episodeIndex,
        title: ep.title,
        displayLabel: ep.title
      }))

      return {
        ...card,
        videoType: episodes.length > 1 ? 'series' : card.videoType,
        description: stripHtmlTags(row.vod_content || row.vod_blurb),
        artist: String(row.vod_director ?? row.vod_actor ?? '').trim() || undefined,
        episodes
      }
    },

    async playback({ id, ep }, ctx?: VideoSourceContext): Promise<VideoSourcePlayInfo> {
      let cached = lineCache.get(String(id))
      if (!cached) {
        await this.detail({ id }, ctx)
        cached = lineCache.get(String(id))
      }
      if (!cached || cached.lines.size === 0) {
        throw new VideoSourceError('APP_ERROR', '该作品暂无可直接播放的直链或 HLS 线路（可能仅提供网页嵌套播放）', { sourceId: manifest.id })
      }
      const targetIndex = ep ? Number(ep) : Math.min(...[...cached.lines.values()].flat().map(row => row.episodeIndex))
      const qualities: VideoSourceQuality[] = []
      for (const [lineName, eps] of cached.lines.entries()) {
        const matched = eps.find(row => row.episodeIndex === targetIndex)
        if (!matched) continue
        qualities.push({
          label: lineName,
          url: matched.url,
          format: matched.format,
          extension: 'mp4',
          headers: config.headers
        })
      }
      if (!qualities.length) {
        throw new VideoSourceError('APP_ERROR', '该集暂无可用播放地址', { sourceId: manifest.id })
      }
      // Sort HLS qualities first so qualities[0] is ALWAYS the best playable stream
      qualities.sort((a, b) => Number(b.format === 'hls') - Number(a.format === 'hls'))
      const best = qualities[0]
      return {
        sourceId: manifest.id,
        itemId: String(id),
        episodeId: String(targetIndex),
        title: cached.title,
        videoUrl: best.url,
        format: best.format,
        headers: best.headers,
        qualities,
        coverUrl: cached.coverUrl
      }
    },

    async probeLine({ baseUrl }, ctx?: VideoSourceContext): Promise<{ ok: boolean }> {
      const target = baseUrl ? new URL(apiUrl.replace(new URL(apiUrl).origin, baseUrl)).href : apiUrl
      const result = await probeMacCmsEndpoint(target, (url, init) =>
        fetcher(url, { ...init, signal: ctx?.signal })
      )
      return { ok: result.kind === 'maccms' }
    }
  }
}

export type MacCmsProbeResult =
  | { kind: 'maccms'; categories: VideoSourceCatalogOption[] }
  | { kind: 'subscription'; rawText: string }

function extractLeafCategories(classes: unknown[]): VideoSourceCatalogOption[] {
  const rows: Array<{ id: string; label: string; pid: string }> = []
  const parentIds = new Set<string>()
  const seen = new Set<string>()
  for (const raw of classes) {
    if (!raw || typeof raw !== 'object') continue
    const c = raw as Record<string, unknown>
    const id = String(c.type_id ?? '').trim()
    const label = String(c.type_name ?? '').trim()
    const pid = String(c.type_pid ?? '0').trim()
    if (!id || !label || seen.has(id)) continue
    seen.add(id)
    if (pid && pid !== '0') parentIds.add(pid)
    rows.push({ id, label, pid })
  }
  const leaves = rows.filter((r) => !parentIds.has(r.id))
  const chosen = leaves.length ? leaves : rows
  return chosen.map((r) => ({ id: r.id, label: r.label })).slice(0, 40)
}

/**
 * 添加单站 MacCMS v10 前强制探测校验：
 * - 命中标准 MacCMS JSON（含 `list` 或 `class`）→ 返回分类列表；
 * - 命中多站订阅（JSON / Base64 / Base58，例如 MoonTV/LunaTV `format=2`）→ 返回 `{ kind: 'subscription', rawText }` 以便自动按订阅导入；
 * - 否则明确拒绝并抛错，绝不静默添加坏源。
 */
export async function probeMacCmsEndpoint(
  apiUrl: string,
  fetcher?: MacCmsFetcher
): Promise<MacCmsProbeResult> {
  const safeUrl = normalizeMacCmsApiUrl(apiUrl)
  const targetUrl = appendMacCmsQuery(safeUrl, { ac: 'list' })
  const fn: MacCmsFetcher =
    fetcher ??
    (async (u) => {
      const { sourceFetch } = await import('../../../../services/network/source-session.ts')
      return sourceFetch('maccms-probe', u, { allowedOrigins: [new URL(safeUrl).origin], timeoutMs: 20_000 })
    })
  const res = await fn(targetUrl)
  if (!res.ok) {
    throw new Error(`探测接口失败（HTTP ${res.status}），请确认地址可访问且代理配置正确`)
  }
  const text = (await res.text()).replace(/^﻿/, '').trim()
  if (!text) {
    throw new Error('接口返回内容为空，不是有效的 MacCMS v10 接口')
  }

  // 先检查是否实际是多站聚合订阅（如 MoonTV / LunaTV / Base58 format=2）
  const { tryDecodeSubscriptionPayload } = await import('./tvbox.ts')
  if (tryDecodeSubscriptionPayload(text)) {
    return { kind: 'subscription', rawText: text }
  }

  if (/^<!doctype|^<html/i.test(text)) {
    throw new Error('该地址返回的是网页 HTML 而非标准 MacCMS v10 JSON 接口（标准接口通常以 /api.php/provide/vod/ 结尾）')
  }

  let json: Record<string, unknown>
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object')
    }
    json = parsed as Record<string, unknown>
  } catch {
    throw new Error('该地址返回的不是标准 MacCMS v10 JSON 数据，请检查地址是否正确；若是多站订阅链接请使用「智能导入」')
  }

  if ('manifest' in json && 'code' in json) {
    throw new Error('该地址返回的是 HGhubX 插件包而不是 MacCMS 接口，请使用「智能导入」添加')
  }

  const hasMacCmsShape = Array.isArray(json.list) || Array.isArray(json.class)
  if (!hasMacCmsShape) {
    const msg = String(json.msg ?? '').trim()
    throw new Error(
      msg
        ? `接口未返回标准 MacCMS 片单数据：${msg}`
        : '该地址返回的 JSON 不包含 MacCMS 标准的 list 或 class 字段，无法作为单站 MacCMS 源添加'
    )
  }

  const categories = Array.isArray(json.class) ? extractLeafCategories(json.class) : []
  return { kind: 'maccms', categories }
}

export async function probeMacCmsCategories(
  apiUrl: string,
  fetcher?: MacCmsFetcher
): Promise<VideoSourceCatalogOption[]> {
  const result = await probeMacCmsEndpoint(apiUrl, fetcher)
  return result.kind === 'maccms' ? result.categories : []
}

export interface MacCmsSiteProbeOutcome {
  id: string
  ok: boolean
  playable: boolean
  ms: number
  reason?: string
  categories?: VideoSourceCatalogOption[]
}

function classifyShortProbeError(err: unknown, isStream: boolean): string {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  const low = raw.toLowerCase()
  if (raw.includes('重定向目标') || raw.includes('跨域') || raw.includes('白名单')) {
    return isStream ? '片源跨域跳转受限' : '接口跨域跳转'
  }
  if (raw.includes('超时') || low.includes('timeout') || low.includes('timed out') || low.includes('abort')) {
    return isStream ? '片源超时' : '接口超时'
  }
  if (low.includes('dns') || low.includes('enotfound') || low.includes('name_not_resolved')) {
    return isStream ? '片源域名解析失败' : '域名解析失败'
  }
  if (raw.includes('内网') || raw.includes('本机')) {
    return '内网地址已拦截'
  }
  return isStream ? '片源无法访问' : '接口无法访问'
}

function pickProbeStreamCandidate(list: Record<string, unknown>[]): { kind: 'hls' | 'direct'; url: string } | null {
  let firstDirect: string | null = null
  for (const row of list.slice(0, 6)) {
    const lines = parseMacCmsPlayUrls(row.vod_play_from, row.vod_play_url)
    for (const eps of lines.values()) {
      for (const ep of eps) {
        if (ep.format === 'hls') return { kind: 'hls', url: ep.url }
        if (!firstDirect && ep.format === 'direct') firstDirect = ep.url
      }
    }
  }
  return firstDirect ? { kind: 'direct', url: firstDirect } : null
}

/**
 * 导入前实测单个 MacCMS 订阅站（对齐 HGhubX `probe_maccms_site`）：
 * 1) 探测 `ac=detail&pg=1`（空列表时回退 `ac=videolist&pg=1`）校验 JSON 与片单非空；
 * 2) 从前若干条目中提取真实可播直链（优先 `.m3u8`，其次 `.mp4` 等直链，自动跳过网页嵌套）；
 * 3) 实际探测片源流地址（M3U8 校验 `#EXTM3U`/`#EXT-X-`；直链校验 `HEAD` 或 `Range: bytes=0-63` 返回 2xx）。
 */
export async function probeMacCmsSubscriptionSite(
  site: { id: string; name: string; apiUrl: string },
  customFetcher?: (url: string, init?: { method?: string; headers?: Record<string, string>; allowedOrigins?: string[]; timeoutMs?: number }) => Promise<Response>
): Promise<MacCmsSiteProbeOutcome> {
  const started = Date.now()
  const fail = (reason: string): MacCmsSiteProbeOutcome => ({
    id: site.id,
    ok: false,
    playable: false,
    ms: Date.now() - started,
    reason
  })

  let safeUrl: string
  let origin: string
  try {
    safeUrl = normalizeMacCmsApiUrl(site.apiUrl)
    origin = new URL(safeUrl).origin
  } catch (err) {
    return fail(err instanceof Error ? err.message : '接口地址无效')
  }

  const doFetch =
    customFetcher ??
    (async (url: string, init?: { method?: string; headers?: Record<string, string>; allowedOrigins?: string[]; timeoutMs?: number }) => {
      const { sourceFetch } = await import('../../../../services/network/source-session.ts')
      return sourceFetch('sub-probe', url, {
        method: init?.method || 'GET',
        headers: init?.headers,
        allowedOrigins: init?.allowedOrigins,
        timeoutMs: init?.timeoutMs ?? 6000
      })
    })

  let list: Record<string, unknown>[] = []
  let categories: VideoSourceCatalogOption[] = []

  try {
    const fetchList = async (ac: 'detail' | 'videolist') => {
      const u = appendMacCmsQuery(safeUrl, { ac, pg: 1 })
      const res = await doFetch(u, {
        headers: { Accept: 'application/json, text/plain, */*' },
        allowedOrigins: [origin],
        timeoutMs: 6500
      })
      if (!res.ok) return { error: `HTTP ${res.status}`, list: [] as Record<string, unknown>[], classes: [] as unknown[] }
      const raw = (await res.text()).replace(/^﻿/, '').trim()
      if (/^<!doctype|^<html/i.test(raw)) {
        return { error: '返回网页而非 JSON', list: [] as Record<string, unknown>[], classes: [] as unknown[] }
      }
      let json: Record<string, unknown>
      try {
        const val = JSON.parse(raw)
        if (!val || typeof val !== 'object' || Array.isArray(val)) throw new Error('bad')
        json = val as Record<string, unknown>
      } catch {
        return { error: '返回非标准 JSON', list: [] as Record<string, unknown>[], classes: [] as unknown[] }
      }
      return {
        error: '',
        list: Array.isArray(json.list) ? (json.list as Record<string, unknown>[]) : [],
        classes: Array.isArray(json.class) ? (json.class as unknown[]) : []
      }
    }

    let first = await fetchList('detail')
    if (!first.list.length && !first.error) {
      first = await fetchList('videolist')
    }
    if (first.error) return fail(first.error)
    if (!first.list.length) return fail('片单为空')
    list = first.list
    if (first.classes.length) categories = extractLeafCategories(first.classes)
  } catch (err) {
    return fail(classifyShortProbeError(err, false))
  }

  const candidate = pickProbeStreamCandidate(list)
  if (!candidate) {
    return fail('无直链片源（仅网页嵌套）')
  }

  // 实测片源媒体地址
  try {
    if (candidate.kind === 'hls') {
      const mres = await doFetch(candidate.url, {
        method: 'GET',
        headers: { Accept: '*/*' },
        timeoutMs: 5500
      })
      if (mres.status === 403 || mres.status === 451) {
        await mres.body?.cancel().catch(() => {})
        return fail(`片源受限 (${mres.status})`)
      }
      if (!mres.ok) {
        await mres.body?.cancel().catch(() => {})
        return fail(`片源异常 (${mres.status})`)
      }
      const mtext = (await mres.text()).slice(0, 65536)
      if (!mtext.includes('#EXTM3U') && !mtext.includes('#EXT-X-')) {
        return fail('播放列表无效')
      }
    } else {
      let mres = await doFetch(candidate.url, {
        method: 'HEAD',
        headers: { Accept: '*/*' },
        timeoutMs: 5500
      })
      if (mres.status === 405) {
        await mres.body?.cancel().catch(() => {})
        mres = await doFetch(candidate.url, {
          method: 'GET',
          headers: { Accept: '*/*', Range: 'bytes=0-63' },
          timeoutMs: 5500
        })
      }
      const status = mres.status
      await mres.body?.cancel().catch(() => {})
      if (status === 403 || status === 451) return fail(`片源受限 (${status})`)
      if (status < 200 || status >= 300) return fail(`片源异常 (${status})`)
    }
  } catch (err) {
    return fail(classifyShortProbeError(err, true))
  }

  return {
    id: site.id,
    ok: true,
    playable: true,
    ms: Date.now() - started,
    categories: categories.length ? categories : undefined
  }
}
