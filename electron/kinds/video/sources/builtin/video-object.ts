import type { DiscoveryCatalogue } from '../../discovery/catalogue.ts'
import {
  VideoSourceError,
  type VideoSource,
  type VideoSourceCard,
  type VideoSourceDetail,
  type VideoSourceManifest,
  type VideoSourcePage,
  type VideoSourcePlayInfo
} from '../contract.ts'

/**
 * 将已导入或已连接的 video-object / catalogue 发现页清单平滑收编为标准 VideoSource。
 */
export function createCatalogueVideoSource(catalogue: DiscoveryCatalogue, sourceId: string): VideoSource {
  const source = catalogue.get(sourceId)
  const origins: string[] = []
  if (source.homeUrl) {
    try { origins.push(new URL(source.homeUrl).origin) } catch { /* ignore */ }
  }
  const manifest: VideoSourceManifest = {
    id: `catalogue:${source.id}`,
    name: source.name,
    version: '1.0.0',
    apiVersion: '1',
    kind: 'catalogue',
    contentRating: 'general',
    description: source.online ? '在线网页片单' : '本地导入目录源',
    homeUrl: source.homeUrl || undefined,
    capabilities: {
      home: true,
      search: true,
      detail: { episodes: false },
      playback: { mp4: true, hls: false, qualities: true },
      download: true
    },
    network: { origins, mediaOrigins: origins, mode: 'http' }
  }

  const toCard = (card: ReturnType<DiscoveryCatalogue['entries']>[number]): VideoSourceCard => ({
    sourceId: manifest.id,
    id: card.entry.id,
    code: card.entry.code || undefined,
    title: card.entry.title,
    coverUrl: card.entry.coverUrl || '',
    pageUrl: card.entry.pageUrl || card.entry.playUrl || '',
    year: card.entry.year || 0,
    rating: card.entry.rating ? Math.round((card.entry.rating.value / card.entry.rating.scale) * 100) / 10 : 0,
    tags: card.entry.tags || [],
    videoType: 'movie',
    resourceId: card.resourceId || undefined
  })

  return {
    manifest,

    async home({ page, size }): Promise<VideoSourcePage> {
      const all = catalogue.entries(sourceId).map(toCard)
      const safeSize = Math.max(1, Math.min(100, Math.round(size || 40)))
      const safePage = Math.max(1, Math.round(page || 1))
      const pages = Math.max(1, Math.ceil(all.length / safeSize))
      const slice = all.slice((safePage - 1) * safeSize, safePage * safeSize)
      return { items: slice, page: safePage, pages, size: safeSize, total: all.length }
    },

    async search({ q, page, size }): Promise<VideoSourcePage> {
      const needle = String(q ?? '').trim().toLowerCase()
      const all = catalogue
        .entries(sourceId)
        .filter((c) => !needle || [c.entry.title, c.entry.code, ...c.entry.tags].join(' ').toLowerCase().includes(needle))
        .map(toCard)
      const safeSize = Math.max(1, Math.min(100, Math.round(size || 40)))
      const safePage = Math.max(1, Math.round(page || 1))
      const pages = Math.max(1, Math.ceil(all.length / safeSize))
      return {
        items: all.slice((safePage - 1) * safeSize, safePage * safeSize),
        page: safePage,
        pages,
        size: safeSize,
        total: all.length,
        keyword: needle
      }
    },

    async detail({ id }): Promise<VideoSourceDetail> {
      const card = catalogue.entry(sourceId, id)
      return {
        ...toCard(card),
        description: card.entry.description || '',
        episodes: [{ id: card.entry.id, season: 0, episode: 1, title: card.entry.title, pageUrl: card.entry.pageUrl }]
      }
    },

    async playback({ id }): Promise<VideoSourcePlayInfo> {
      const card = catalogue.entry(sourceId, id)
      const entry = card.entry
      const qualities = entry.downloads.map((d) => ({
        label: d.label,
        url: d.url,
        format: (/\.m3u8(?:\?|$)/i.test(d.url) ? 'hls' : 'direct') as 'direct' | 'hls',
        extension: d.extension
      }))
      const videoUrl = entry.mediaUrl || qualities[0]?.url || ''
      if (!videoUrl) {
        throw new VideoSourceError('APP_ERROR', '此作品未提供可直接播放的视频地址，可尝试打开来源页面观看', {
          sourceId: manifest.id
        })
      }
      const format = /\.m3u8(?:\?|$)/i.test(videoUrl) ? 'hls' : 'direct'
      return {
        sourceId: manifest.id,
        itemId: entry.id,
        title: entry.title,
        videoUrl,
        format,
        headers: entry.pageUrl ? { Referer: entry.pageUrl } : undefined,
        qualities: qualities.length ? qualities : [{ label: '默认画质', url: videoUrl, format }],
        coverUrl: entry.coverUrl || '',
        pageUrl: entry.pageUrl || entry.playUrl || ''
      }
    }
  }
}
