import type {
  VideoSourceCard,
  VideoSourceDetail,
  VideoSourceErrorCode,
  VideoSourceManifest,
  VideoSourceMirrorCandidate,
  VideoSourcePage,
  VideoSourcePlayInfo
} from '../../../../src/types/video-source.ts'

export type {
  VideoSourceCard,
  VideoSourceDetail,
  VideoSourceErrorCode,
  VideoSourceManifest,
  VideoSourceMirrorCandidate,
  VideoSourcePage,
  VideoSourcePlayInfo
}

export class VideoSourceError extends Error {
  readonly code: VideoSourceErrorCode
  readonly sourceId?: string
  readonly verifyUrl?: string

  constructor(code: VideoSourceErrorCode, message: string, options?: { sourceId?: string; verifyUrl?: string }) {
    super(`${code}: ${message}`)
    this.name = 'VideoSourceError'
    this.code = code
    this.sourceId = options?.sourceId
    this.verifyUrl = options?.verifyUrl
  }
}

export function extractSourceErrorCode(cause: unknown): VideoSourceErrorCode | null {
  if (cause instanceof VideoSourceError) return cause.code
  const msg = cause instanceof Error ? cause.message : String(cause ?? '')
  if (msg.includes('SRC_COOKIE_REQUIRED')) return 'SRC_COOKIE_REQUIRED'
  if (msg.includes('SRC_SITE_VERIFY')) return 'SRC_SITE_VERIFY'
  if (msg.includes('APP_ERROR')) return 'APP_ERROR'
  const code = (cause as { code?: unknown })?.code
  if (code === 'SRC_COOKIE_REQUIRED' || code === 'SRC_SITE_VERIFY' || code === 'APP_ERROR') return code
  return null
}

export function isChallengeError(cause: unknown): boolean {
  const code = extractSourceErrorCode(cause)
  return code === 'SRC_COOKIE_REQUIRED' || code === 'SRC_SITE_VERIFY'
}

export function stripSourceErrorPrefix(message: string): string {
  return String(message ?? '').replace(/^(?:SRC_COOKIE_REQUIRED|SRC_SITE_VERIFY|APP_ERROR)\s*:\s*/i, '').trim()
}

export interface VideoSourceContext {
  signal?: AbortSignal
  baseUrl?: string
}

export interface VideoSource {
  readonly manifest: VideoSourceManifest
  home?(params: { page: number; size: number; category?: string }, ctx?: VideoSourceContext): Promise<VideoSourcePage>
  search?(params: { q: string; page: number; size: number; category?: string }, ctx?: VideoSourceContext): Promise<VideoSourcePage>
  detail(params: { id: string }, ctx?: VideoSourceContext): Promise<VideoSourceDetail>
  playback(params: { id: string; ep?: string }, ctx?: VideoSourceContext): Promise<VideoSourcePlayInfo>
  discoverMirrors?(ctx?: VideoSourceContext): Promise<{ items: VideoSourceMirrorCandidate[] }>
  probeLine?(params: { baseUrl: string }, ctx?: VideoSourceContext): Promise<{ ok: boolean; error?: string }>
}

export function validateSourceManifest(raw: unknown): VideoSourceManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('视频源清单格式无效')
  const obj = raw as Record<string, unknown>
  const id = String(obj.id ?? '').trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(id) || id.includes('..') || /[._-]$/.test(id)) {
    throw new Error('视频源编号仅支持小写字母、数字、点、下划线和短横线，且须以字母或数字起止')
  }
  const name = String(obj.name ?? '').trim()
  if (!name || name.length > 80) throw new Error('视频源名称无效')
  const version = String(obj.version ?? '1.0.0').trim()
  const kind = obj.kind as VideoSourceManifest['kind']
  if (!['builtin', 'catalogue', 'js-plugin', 'maccms', 'tvbox', 'crawler-v3'].includes(kind)) throw new Error('视频源类型不受支持')
  const contentRating = obj.contentRating === 'adult' ? 'adult' : 'general'
  const network = (obj.network && typeof obj.network === 'object' ? obj.network : {}) as Record<string, unknown>
  const strList = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()) : []
  const origins = strList(network.origins)
  const mediaOrigins = strList(network.mediaOrigins)
  const publishOrigins = strList(network.publishOrigins)
  const capabilities = (obj.capabilities && typeof obj.capabilities === 'object' ? obj.capabilities : {}) as VideoSourceManifest['capabilities']
  const categories = Array.isArray(obj.categories)
    ? obj.categories
        .filter((c): c is { id: string; label: string } => Boolean(c && typeof c === 'object' && typeof (c as any).id === 'string' && typeof (c as any).label === 'string'))
        .map((c) => ({ id: c.id.trim(), label: c.label.trim() }))
        .filter((c) => c.id && c.label)
    : undefined

  return {
    id,
    name,
    version,
    apiVersion: '1',
    kind,
    pluginFormat: obj.pluginFormat === 'hghubx-v1' ? 'hghubx-v1' : undefined,
    contentRating,
    description: typeof obj.description === 'string' ? obj.description.trim().slice(0, 400) : undefined,
    homeUrl: typeof obj.homeUrl === 'string' ? obj.homeUrl.trim() : undefined,
    capabilities,
    network: {
      origins,
      mediaOrigins,
      publishOrigins,
      mode: network.mode === 'browser' ? 'browser' : 'http'
    },
    media: obj.media && typeof obj.media === 'object' ? (obj.media as VideoSourceManifest['media']) : undefined,
    categories
  }
}
