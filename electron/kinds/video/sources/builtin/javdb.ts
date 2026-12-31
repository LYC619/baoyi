import { normalizeCode, parseJavdbDetail, parseJavdbList } from '../../discovery/adapters/javdb.ts'
import { resolveMissav } from '../../discovery/missav.ts'
import { ONLINE_USER_AGENT, onlineVerificationPage } from '../../../../services/network/online-network-rules.ts'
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

export const JAVDB_MANIFEST: VideoSourceManifest = {
  id: 'javdb',
  name: 'JAVDB',
  version: '1.0.0',
  apiVersion: '1',
  kind: 'builtin',
  contentRating: 'adult',
  description: '内置资料索引与在线解析源',
  homeUrl: 'https://javdb.com/',
  capabilities: {
    home: true,
    search: true,
    detail: { episodes: false },
    playback: { hls: true, mp4: false, qualities: false },
    download: true,
    lines: true
  },
  network: {
    origins: ['https://javdb.com', 'https://*.javdb.com', 'https://missav.ws', 'https://*.missav.ws'],
    mediaOrigins: ['https://*.jdbstatic.com', 'https://*.surrit.com', 'https://*.missav.ws'],
    mode: 'http'
  },
  media: {
    imageHeaders: {
      Referer: 'https://javdb.com/',
      'User-Agent': ONLINE_USER_AGENT
    }
  }
}

async function fetchJavdbHtml(url: string, fetcher: typeof globalThis.fetch, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(15_000)
  const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const res = await fetcher(url, {
    signal: reqSignal,
    credentials: 'include',
    headers: {
      'User-Agent': ONLINE_USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-TW,zh;q=0.9,ja;q=0.8,en;q=0.7',
      Referer: 'https://javdb.com/'
    }
  })
  const html = await res.text()
  if (res.status === 451) {
    throw new VideoSourceError('APP_ERROR', 'JAVDB 对当前网络线路限制访问（HTTP 451），请在代理软件中切换可访问该站点的线路后重试。', {
      sourceId: 'javdb', verifyUrl: url
    })
  }
  if (res.status === 403 || res.status === 503 || onlineVerificationPage(html)) {
    throw new VideoSourceError('SRC_SITE_VERIFY', 'JAVDB 触发人机验证，请完成验证后自动继续', {
      sourceId: 'javdb',
      verifyUrl: url
    })
  }
  if (!res.ok) {
    throw new VideoSourceError('APP_ERROR', `JAVDB 请求失败（HTTP ${res.status}）`, {
      sourceId: 'javdb',
      verifyUrl: url
    })
  }
  return html
}

export function createJavdbVideoSource(deps: { fetcher: typeof globalThis.fetch }): VideoSource {
  const { fetcher } = deps
  const pageUrls = new Map<string, string>()
  const toCard = (entry: ReturnType<typeof parseJavdbList>['entries'][number]): VideoSourceCard => {
    if (entry.pageUrl) {
      pageUrls.set(entry.id, entry.pageUrl)
      if (entry.code) pageUrls.set(entry.code, entry.pageUrl)
    }
    return {
      sourceId: 'javdb',
      id: entry.code || entry.id,
      code: entry.code || '',
      title: entry.title,
      coverUrl: entry.coverUrl || '',
      pageUrl: entry.pageUrl || '',
      year: entry.year || 0,
      rating: entry.rating ? Math.round((entry.rating.value / entry.rating.scale) * 100) / 10 : 0,
      tags: entry.tags || [],
      videoType: 'movie'
    }
  }

  return {
    manifest: JAVDB_MANIFEST,

    async home({ page }, ctx?: VideoSourceContext): Promise<VideoSourcePage> {
      const base = ctx?.baseUrl || 'https://javdb.com'
      const safePage = Math.max(1, Math.round(page || 1))
      const url = new URL(`/rankings/movies?p=daily&t=censored&page=${safePage}`, base).href
      const html = await fetchJavdbHtml(url, fetcher, ctx?.signal)
      const parsed = parseJavdbList({ html, url })
      const items = parsed.entries.map(toCard)
      return {
        items,
        page: safePage,
        pages: parsed.nextPageUrl ? safePage + 1 : safePage,
        size: items.length || 40,
        total: items.length
      }
    },

    async search({ q, page }, ctx?: VideoSourceContext): Promise<VideoSourcePage> {
      const base = ctx?.baseUrl || 'https://javdb.com'
      const keyword = String(q ?? '').trim()
      const safePage = Math.max(1, Math.round(page || 1))
      const url = new URL(`/search?q=${encodeURIComponent(keyword)}&f=all&page=${safePage}`, base).href
      const html = await fetchJavdbHtml(url, fetcher, ctx?.signal)
      const parsed = parseJavdbList({ html, url })
      const items = parsed.entries.map(toCard)
      return {
        items,
        page: safePage,
        pages: parsed.nextPageUrl ? safePage + 1 : safePage,
        size: items.length || 40,
        total: items.length,
        keyword
      }
    },

    async detail({ id }, ctx?: VideoSourceContext): Promise<VideoSourceDetail> {
      const base = ctx?.baseUrl || 'https://javdb.com'
      const cleanId = String(id ?? '').trim()
      let pageUrl = /^https?:\/\//i.test(cleanId)
        ? cleanId
        : pageUrls.get(cleanId) || ''
      if (!pageUrl && /^[A-Za-z0-9]+$/.test(cleanId)) {
        pageUrl = new URL(`/v/${encodeURIComponent(cleanId)}`, base).href
      }
      if (!pageUrl) {
        const code = normalizeCode(cleanId)
        const searchUrl = new URL(`/search?q=${encodeURIComponent(code || cleanId)}&f=all`, base).href
        const searchHtml = await fetchJavdbHtml(searchUrl, fetcher, ctx?.signal)
        const entries = parseJavdbList({ html: searchHtml, url: searchUrl }).entries
        entries.forEach(toCard)
        pageUrl = entries.find((entry) => entry.code === code)?.pageUrl || ''
        if (!pageUrl) {
          throw new VideoSourceError('APP_ERROR', 'JAVDB 未找到这个番号的作品，请核对番号后重新搜索。', { sourceId: 'javdb' })
        }
      }
      const html = await fetchJavdbHtml(pageUrl, fetcher, ctx?.signal)
      const detail = parseJavdbDetail({ html, url: pageUrl })
      return {
        sourceId: 'javdb',
        id: detail.code || cleanId,
        code: detail.code || cleanId,
        title: detail.title || cleanId,
        description: detail.description || '',
        coverUrl: detail.coverUrl || '',
        pageUrl,
        year: detail.year || 0,
        rating: detail.rating ? Math.round((detail.rating.value / detail.rating.scale) * 100) / 10 : 0,
        tags: detail.tags || [],
        videoType: 'movie',
        episodes: [{ id: detail.code || cleanId, season: 0, episode: 1, title: detail.title || cleanId, pageUrl }]
      }
    },

    async playback({ id }, ctx?: VideoSourceContext): Promise<VideoSourcePlayInfo> {
      const code = String(id ?? '').trim()
      const resolved = await resolveMissav(code, fetcher, ctx?.signal ?? new AbortController().signal)
      return {
        sourceId: 'javdb',
        itemId: code,
        title: code,
        videoUrl: resolved.m3u8,
        format: 'hls',
        headers: resolved.headers,
        qualities: [{ label: '在线片源', url: resolved.m3u8, format: 'hls', extension: 'mp4', headers: resolved.headers }],
        coverUrl: resolved.coverUrl || '',
        pageUrl: resolved.pageUrl || ''
      }
    },

    async probeLine({ baseUrl }, ctx?: VideoSourceContext): Promise<{ ok: boolean; error?: string }> {
      const target = /javdb/i.test(baseUrl) ? new URL('/rankings/movies?p=daily&t=censored&page=1', baseUrl).href : baseUrl
      const timeout = AbortSignal.timeout(8_000)
      const reqSignal = ctx?.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout
      const res = await fetcher(target, {
        method: 'GET',
        signal: reqSignal,
        credentials: 'include',
        headers: {
          'User-Agent': ONLINE_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'zh-TW,zh;q=0.9,ja;q=0.8,en;q=0.7',
          Referer: `${baseUrl.replace(/\/+$/, '')}/`
        }
      })
      if (res.status === 451) {
        void res.body?.cancel().catch(() => { /* best-effort */ })
        return { ok: false, error: '线路受限（HTTP 451），常见于韩国等地区代理节点被屏蔽，请切换其他地区节点' }
      }
      if (res.status === 403 || res.status === 503) {
        void res.body?.cancel().catch(() => { /* best-effort */ })
        return { ok: false, error: `站点触发验证或拦截（HTTP ${res.status}），可点击「验证」过盾或切换线路` }
      }
      if (res.status < 200 || res.status >= 400) {
        void res.body?.cancel().catch(() => { /* best-effort */ })
        return { ok: false, error: `线路响应异常（HTTP ${res.status}）` }
      }
      let html = ''
      if (res.body) {
        const reader = res.body.getReader()
        const chunks: Uint8Array[] = []
        let total = 0
        const MAX_PROBE_BYTES = 64 * 1024
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value) continue
            const remaining = MAX_PROBE_BYTES - total
            if (value.byteLength >= remaining) {
              chunks.push(value.subarray(0, remaining))
              await reader.cancel().catch(() => { /* best-effort */ })
              break
            }
            chunks.push(value)
            total += value.byteLength
          }
        } catch { /* best-effort */ }
        html = Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8')
      }
      if (onlineVerificationPage(html)) {
        return { ok: false, error: '站点触发人机验证，请完成安全验证后再使用' }
      }
      return { ok: true }
    }
  }
}
