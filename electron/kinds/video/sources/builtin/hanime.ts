import { fetchHanimeResource, looksLikeChallenge, looksLikeIpBlocked } from '../../hentai/hanime.ts'
import { HANIME_BASE, parseDetail, parseSearch, searchUrl, toVideoCode, watchUrl } from '../../hentai/selectors.ts'
import { parseVideoSources } from '../../download/sources.ts'
import { HANIME_BROWSER_UA } from '../../../../services/hanime/hanime-network-rules.ts'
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

export const HANIME_MANIFEST: VideoSourceManifest = {
  id: 'hanime',
  name: 'Hanime',
  version: '1.0.0',
  apiVersion: '1',
  kind: 'builtin',
  contentRating: 'adult',
  description: '内置在线视频源，支持自动切换可用线路',
  homeUrl: HANIME_BASE,
  capabilities: {
    home: true,
    search: true,
    catalog: { categories: true, tags: true },
    detail: { episodes: true },
    playback: { hls: true, mp4: true, qualities: true },
    download: true,
    lines: true
  },
  network: {
    origins: ['https://hanime1.me', 'https://hanime1.com', 'https://hanimeone.me', 'https://javchu.com'],
    mediaOrigins: [
      'https://vdownload.hembed.com',
      'https://1497203185.rsc.cdn77.org',
      'https://*.hembed.com',
      'https://*.cdn77.org',
      'https://*.hanime1.me',
      'https://*.hanime1.com',
      'https://*.hanimeone.me',
      'https://*.javchu.com',
      'https://*'
    ],
    mode: 'http'
  },
  media: {
    imageHeaders: {
      Referer: 'https://hanime1.me/',
      'User-Agent': HANIME_BROWSER_UA
    }
  },
  categories: [
    { id: '裏番', label: '里番' },
    { id: '泡麵番', label: '泡面番' },
    { id: 'Motion Anime', label: '动态漫画' },
    { id: '3D動畫', label: '3D 动画' },
    { id: '同人作品', label: '同人作品' }
  ]
}

export interface HanimeSourceDeps {
  fetcher?: typeof globalThis.fetch
}

async function fetchHanimeHtml(
  url: string,
  fetcher: typeof globalThis.fetch,
  signal?: AbortSignal
): Promise<string> {
  const timeout = AbortSignal.timeout(15_000)
  const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const res = await fetcher(url, {
    signal: reqSignal,
    cache: 'no-store',
    headers: {
      'User-Agent': HANIME_BROWSER_UA,
      Referer: HANIME_BASE,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-TW,zh;q=0.9,ja;q=0.8,en;q=0.7'
    }
  })
  const html = await res.text()
  if (looksLikeIpBlocked(html)) {
    throw new VideoSourceError(
      'APP_ERROR',
      '当前网络或代理出口 IP 被 Hanime 拦截，请切换直连内置线路或更换代理地区后重试',
      { sourceId: 'hanime', verifyUrl: url }
    )
  }
  if (res.status === 403 || res.status === 503 || looksLikeChallenge(html)) {
    throw new VideoSourceError(
      'SRC_SITE_VERIFY',
      'Hanime 触发安全验证，请完成验证后自动继续',
      { sourceId: 'hanime', verifyUrl: url }
    )
  }
  if (!res.ok) {
    throw new VideoSourceError('APP_ERROR', `Hanime 请求失败（HTTP ${res.status}）`, {
      sourceId: 'hanime',
      verifyUrl: url
    })
  }
  return html
}

function hitToCard(hit: ReturnType<typeof parseSearch>[number], base: string): VideoSourceCard {
  return {
    sourceId: 'hanime',
    id: hit.videoCode,
    title: hit.title || `Hanime ${hit.videoCode}`,
    coverUrl: hit.coverUrl || '',
    pageUrl: watchUrl(hit.videoCode, base),
    durationSec: hit.durationSec || 0,
    tags: [],
    videoType: 'movie'
  }
}

export function createHanimeVideoSource(deps: HanimeSourceDeps = {}): VideoSource {
  const fetcher = () => deps.fetcher ?? fetchHanimeResource

  return {
    manifest: HANIME_MANIFEST,

    async home({ page, category }, ctx?: VideoSourceContext): Promise<VideoSourcePage> {
      const base = ctx?.baseUrl || HANIME_BASE
      const safePage = Math.max(1, Math.round(page || 1))
      const url = new URL('/search', base)
      url.searchParams.set('genre', category || '裏番')
      url.searchParams.set('sort', '最新上市')
      if (safePage > 1) url.searchParams.set('page', String(safePage))
      const html = await fetchHanimeHtml(url.href, fetcher(), ctx?.signal)
      const hits = parseSearch(html, base)
      const items = hits.map((h) => hitToCard(h, base))
      return {
        items,
        page: safePage,
        pages: items.length > 0 ? safePage + 1 : safePage,
        size: items.length || 24,
        total: items.length
      }
    },

    async search({ q, page, category }, ctx?: VideoSourceContext): Promise<VideoSourcePage> {
      const base = ctx?.baseUrl || HANIME_BASE
      const keyword = String(q ?? '').trim()
      const safePage = Math.max(1, Math.round(page || 1))
      const url = new URL(searchUrl(keyword, { page: safePage, genre: category || '裏番', base }))
      const html = await fetchHanimeHtml(url.href, fetcher(), ctx?.signal)
      const hits = parseSearch(html, base)
      const items = hits.map((h) => hitToCard(h, base))
      return {
        items,
        page: safePage,
        pages: items.length > 0 ? safePage + 1 : safePage,
        size: items.length || 24,
        total: items.length,
        keyword
      }
    },

    async detail({ id }, ctx?: VideoSourceContext): Promise<VideoSourceDetail> {
      const base = ctx?.baseUrl || HANIME_BASE
      const code = toVideoCode(id, base) || String(id).trim()
      if (!/^\d{1,20}$/.test(code)) {
        throw new VideoSourceError('APP_ERROR', '无效的 Hanime 作品编号', { sourceId: 'hanime' })
      }
      const pageUrl = watchUrl(code, base)
      const html = await fetchHanimeHtml(pageUrl, fetcher(), ctx?.signal)
      const parsed = parseDetail(html, base)
      const posterUrl = parsed.posterUrl || parsed.coverUrl || parsed.thumbnailUrl || ''
      const thumbnailUrl = parsed.thumbnailUrl || parsed.coverUrl || ''
      const dateStamp = parsed.releaseDate || parsed.publishedAt || 0
      const year = dateStamp > 0 ? new Date(dateStamp).getUTCFullYear() : 0
      const rawEpisodes = parsed.episodes.length
        ? parsed.episodes
        : [{
            videoCode: code,
            title: parsed.chineseTitle || parsed.title || `Hanime ${code}`,
            coverUrl: thumbnailUrl || posterUrl,
            durationSec: parsed.durationSec || 0
          }]
      return {
        sourceId: 'hanime',
        id: code,
        title: parsed.seriesName || parsed.chineseTitle || parsed.title || `Hanime ${code}`,
        originalTitle: parsed.title || '',
        description: parsed.introduction || '',
        originalDescription: parsed.introduction || '',
        coverUrl: posterUrl,
        thumbnailUrl,
        pageUrl,
        year: year > 1900 ? year : undefined,
        durationSec: parsed.durationSec || 0,
        releaseDate: parsed.releaseDate || 0,
        publishedAt: parsed.publishedAt || 0,
        artist: parsed.artist || '',
        studio: parsed.artist || '',
        tags: parsed.tags || [],
        hanimeTags: parsed.tags || [],
        videoType: rawEpisodes.length > 1 ? 'series' : 'movie',
        episodes: rawEpisodes.map((ep, idx) => {
          const isCurrent = ep.videoCode === code
          return {
            id: ep.videoCode,
            season: 0,
            episode: idx + 1,
            title: ep.title || `第 ${idx + 1} 集`,
            originalTitle: isCurrent ? parsed.title || '' : undefined,
            description: isCurrent ? parsed.introduction || '' : undefined,
            originalDescription: isCurrent ? parsed.introduction || '' : undefined,
            studio: parsed.artist || undefined,
            tags: isCurrent ? parsed.tags || [] : undefined,
            coverUrl: ep.coverUrl || (isCurrent ? posterUrl : ''),
            thumbnailUrl: isCurrent ? thumbnailUrl : ep.coverUrl || '',
            durationSec: ep.durationSec || (isCurrent ? parsed.durationSec || 0 : 0),
            releaseDate: isCurrent ? parsed.releaseDate || 0 : 0,
            publishedAt: isCurrent ? parsed.publishedAt || 0 : 0,
            pageUrl: watchUrl(ep.videoCode, base)
          }
        })
      }
    },

    async playback({ id, ep }, ctx?: VideoSourceContext): Promise<VideoSourcePlayInfo> {
      const base = ctx?.baseUrl || HANIME_BASE
      const targetCode = toVideoCode(ep || id, base) || String(ep || id).trim()
      if (!/^\d{1,20}$/.test(targetCode)) {
        throw new VideoSourceError('APP_ERROR', '无效的 Hanime 播放编号', { sourceId: 'hanime' })
      }
      const pageUrl = watchUrl(targetCode, base)
      const html = await fetchHanimeHtml(pageUrl, fetcher(), ctx?.signal)
      const sources = parseVideoSources(html, base)
      if (!sources.candidates.length) {
        throw new VideoSourceError('APP_ERROR', '该作品页面未解析到可播放的视频地址', {
          sourceId: 'hanime',
          verifyUrl: pageUrl
        })
      }
      const headers = {
        Referer: pageUrl,
        'User-Agent': HANIME_BROWSER_UA
      }
      const qualities = sources.candidates.map((c) => ({
        label: c.label,
        url: c.url,
        format: (c.format ?? 'direct') as 'direct' | 'hls' | 'dash',
        extension: c.extension,
        headers
      }))
      const primary = qualities[0]
      return {
        sourceId: 'hanime',
        itemId: id,
        episodeId: targetCode,
        title: sources.title || `Hanime ${targetCode}`,
        videoUrl: primary.url,
        format: primary.format,
        headers,
        qualities,
        coverUrl: sources.posterUrl || sources.thumbnailUrl || '',
        pageUrl
      }
    },

    async probeLine({ baseUrl }, ctx?: VideoSourceContext): Promise<{ ok: boolean }> {
      try {
        const html = await fetchHanimeHtml(new URL('/', baseUrl).href, fetcher(), ctx?.signal)
        return { ok: html.length > 200 }
      } catch {
        return { ok: false }
      }
    }
  }
}
