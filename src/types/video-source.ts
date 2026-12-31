import type { VideoStorageState, VideoType } from './video'

export type VideoSourceKind = 'builtin' | 'catalogue' | 'js-plugin' | 'maccms' | 'tvbox' | 'crawler-v3'
export type VideoSourceContentRating = 'general' | 'adult'
export type VideoSourceErrorCode = 'SRC_COOKIE_REQUIRED' | 'SRC_SITE_VERIFY' | 'APP_ERROR'

export interface VideoSourceCapabilities {
  home?: boolean
  search?: boolean
  catalog?: {
    categories?: boolean
    rankings?: boolean
    tags?: boolean
  }
  detail?: {
    episodes?: boolean
    related?: boolean
  }
  playback?: {
    hls?: boolean
    mp4?: boolean
    qualities?: boolean
  }
  download?: boolean
  lines?: boolean
  account?: boolean
}

export interface VideoSourceNetworkPolicy {
  /** 业务 API / 页面请求白名单（精确 origin 或 https://*.example.com） */
  origins: string[]
  /** 封面与视频流域名白名单（不进入业务 API host.fetch 白名单） */
  mediaOrigins?: string[]
  /** 发布页精确域名，仅供 discoverMirrors 使用 */
  publishOrigins?: string[]
  mode?: 'http' | 'browser'
}

export interface VideoSourceMediaPolicy {
  imageHosts?: string[]
  imageHeaders?: Record<string, string>
  imageDecrypt?:
    | { mode: 'aes-128-cbc' | 'aes-256-cbc'; key: string; iv?: string; keyEncoding?: 'utf8' | 'hex' | 'base64' }
    | { mode: 'aes-128-ecb' | 'aes-256-ecb'; key: string; keyEncoding?: 'utf8' | 'hex' | 'base64' }
    | { mode: 'xor'; key: string | number[]; keyEncoding?: 'utf8' | 'hex' | 'base64'; offset?: number; limit?: number }
    | { mode: 'prefix-strip'; bytes: number }
    | { mode: 'magic-scan'; maxOffset?: number }
  hlsUnwrap?:
    | { mode: 'png-chunk'; chunk?: string; encoding?: 'flag-zlib' | 'raw' | 'zlib' }
    | { mode: 'prefix-strip'; bytes: number }
    | { mode: 'ts-sync'; maxOffset?: number; fmp4Fallback?: boolean }
}

export interface VideoSourceCatalogOption {
  id: string
  label: string
}

export interface VideoSourceManifest {
  id: string
  name: string
  version: string
  apiVersion: '1'
  kind: VideoSourceKind
  pluginFormat?: 'baoyi' | 'hghubx-v1'
  contentRating: VideoSourceContentRating
  description?: string
  homeUrl?: string
  capabilities: VideoSourceCapabilities
  network: VideoSourceNetworkPolicy
  media?: VideoSourceMediaPolicy
  categories?: VideoSourceCatalogOption[]
}

export interface VideoSourceSummary {
  id: string
  name: string
  version: string
  kind: VideoSourceKind
  contentRating: VideoSourceContentRating
  enabled: boolean
  description?: string
  homeUrl?: string
  activeBaseUrl?: string
  capabilities: VideoSourceCapabilities
  categories?: VideoSourceCatalogOption[]
  cookieCount?: number
  scriptPath?: string
  updatedAt: number
}

export interface VideoSourceCard {
  sourceId: string
  id: string
  code?: string
  title: string
  originalTitle?: string
  coverUrl: string
  /** 经宿主媒体代理包装后的应用内展示地址（baoyi://media-proxy/...） */
  coverProxyUrl?: string
  pageUrl?: string
  year?: number
  rating?: number
  durationSec?: number
  tags: string[]
  videoType?: VideoType
  episodeHint?: string
  /** 若已在本地/在线库中，附带 resourceId 与当前存储态 */
  resourceId?: string
  storageState?: VideoStorageState
}

export interface VideoSourceEpisode {
  id: string
  season?: number
  episode: number
  title: string
  originalTitle?: string
  displayLabel?: string
  description?: string
  originalDescription?: string
  studio?: string
  tags?: string[]
  pageUrl?: string
  coverUrl?: string
  thumbnailUrl?: string
  durationSec?: number
  releaseDate?: number
  publishedAt?: number
}

export interface VideoSourceDetail extends VideoSourceCard {
  description: string
  originalDescription?: string
  artist?: string
  studio?: string
  thumbnailUrl?: string
  hanimeTags?: string[]
  releaseDate?: number
  publishedAt?: number
  episodes: VideoSourceEpisode[]
  warnings?: string[]
}

export interface VideoSourceQuality {
  label: string
  url: string
  proxyUrl?: string
  upstreamUrl?: string
  format: 'direct' | 'hls' | 'dash'
  extension?: string
  headers?: Record<string, string>
}

export interface VideoSourcePlayInfo {
  sourceId: string
  itemId: string
  episodeId?: string
  title: string
  videoUrl: string
  /** 经宿主媒体代理转换后的应用内播放地址（baoyi://media-proxy/...） */
  proxyUrl?: string
  format: 'direct' | 'hls' | 'dash'
  headers?: Record<string, string>
  qualities: VideoSourceQuality[]
  coverUrl?: string
  pageUrl?: string
}

export interface VideoSourcePage {
  items: VideoSourceCard[]
  page: number
  pages: number
  size: number
  total: number
  keyword?: string
  categories?: VideoSourceCatalogOption[]
  warnings?: string[]
}

export interface VideoCrawlerItem {
  discovery_key: string
  source_id: string
  title: string
  description?: string
  author?: string
  duration_seconds?: number
  media: { type: 'url'; url: string; format?: 'direct' | 'hls'; headers?: Record<string, string> }
  thumbnail?: { type: 'url'; url: string; format?: 'direct' | 'hls'; headers?: Record<string, string> }
  detail_url?: string
  year?: number
  rating?: number
  tags?: string[]
  coverProxyUrl?: string
}

export interface VideoSourceCollectInput {
  sourceId: string
  itemId: string
  title: string
  originalTitle?: string
  description?: string
  originalDescription?: string
  coverUrl?: string
  thumbnailUrl?: string
  playUrl?: string
  pageUrl?: string
  studio?: string
  hanimeTags?: string[]
  year?: number
  rating?: number
  durationSec?: number
  releaseDate?: number
  publishedAt?: number
  videoType?: VideoType
  category?: string
  collectionName?: string
  tags?: string[]
  notes?: string
  episodes?: VideoSourceEpisode[]
  /** 为 true 时跳过二次 detail() 补抓（例如调用方已拿齐完整详情） */
  skipDetailFetch?: boolean
}

export interface VideoSourceBatchDownloadInput {
  items: Array<{
    sourceId: string
    itemId: string
    title: string
    playUrl?: string
    episodeIds?: string[]
    coverUrl?: string
    pageUrl?: string
    description?: string
    tags?: string[]
  }>
  category?: string
  collectionName?: string
  tags?: string[]
  root?: string
  sourceLabel?: string
}

export interface VideoSourceLineProbeResult {
  baseUrl: string
  ok: boolean
  latencyMs: number
  error?: string
}

export interface VideoSourceMirrorCandidate {
  url: string
  name?: string
}

export interface SubscriptionPreviewSite {
  id: string
  key: string
  name: string
  apiUrl: string
  origin: string
  contentRating: VideoSourceContentRating
  installed: boolean
}

export interface SubscriptionPreviewResult {
  totalCount: number
  items: SubscriptionPreviewSite[]
  rejected: Array<{ name: string; reason: string }>
}

export interface SubscriptionProbeResult {
  id: string
  ok: boolean
  playable: boolean
  ms: number
  reason?: string
  categories?: VideoSourceCatalogOption[]
}
