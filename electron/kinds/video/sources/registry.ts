import type { SqlDb } from '../../../services/storage/schema.ts'
import type { MediaProxyService } from '../../../services/media/media-proxy.ts'
import type { DiscoveryCatalogue } from '../discovery/catalogue.ts'
import { createCatalogueVideoSource } from './builtin/video-object.ts'
import {
  isChallengeError,
  validateSourceManifest,
  VideoSourceError,
  type VideoSource,
  type VideoSourceCard,
  type VideoSourceDetail,
  type VideoSourceManifest,
  type VideoSourcePage,
  type VideoSourcePlayInfo
} from './contract.ts'
import type {
  VideoSourceKind,
  VideoSourceLineProbeResult,
  VideoSourceMirrorCandidate,
  VideoSourceSummary
} from '../../../../src/types/video-source.ts'
import type { VideoStorageState } from '../../../../src/types/video.ts'
import { listSourceCookieStatus } from '../../../services/network/source-cookies.ts'
import { isOriginAllowed } from '../../../services/network/url-policy.ts'

export interface StoredPluginRow {
  id: string
  kind: VideoSourceKind
  name: string
  version: string
  enabled: number
  content_rating: 'general' | 'adult'
  manifest_json: string
  code_or_config: string
  storage_json: string
  updated_at: number
  created_at: number
}

export type PluginSourceFactory = (row: StoredPluginRow) => VideoSource | null

export interface VideoSourceRegistryDeps {
  db: SqlDb
  isHentaiHidden: () => boolean
  builtins: VideoSource[]
  catalogue?: DiscoveryCatalogue
  mediaProxy?: MediaProxyService
  /** 按插件类型动态构建运行时（Step 3/4 注入 js-plugin / maccms / tvbox / crawler-v3） */
  pluginFactory?: PluginSourceFactory
  /** 遇 SRC_COOKIE_REQUIRED / SRC_SITE_VERIFY 时拉起受控安全验证窗口 */
  openChallenge?: (source: VideoSource, verifyUrl: string) => Promise<boolean>
}

export class VideoSourceRegistry {
  private readonly deps: VideoSourceRegistryDeps
  private readonly builtins = new Map<string, VideoSource>()
  private readonly activeBaseUrls = new Map<string, string>()

  constructor(deps: VideoSourceRegistryDeps) {
    this.deps = deps
    for (const src of deps.builtins) {
      this.builtins.set(src.manifest.id, src)
    }
  }

  private isHidden(rating: 'general' | 'adult'): boolean {
    return rating === 'adult' && this.deps.isHentaiHidden()
  }

  private readPluginRows(): StoredPluginRow[] {
    try {
      return this.deps.db
        .prepare('SELECT * FROM video_source_plugins ORDER BY updated_at DESC, id ASC')
        .all() as StoredPluginRow[]
    } catch {
      return []
    }
  }

  private readPluginRow(id: string): StoredPluginRow | undefined {
    try {
      return this.deps.db
        .prepare('SELECT * FROM video_source_plugins WHERE id = ?')
        .get(id) as StoredPluginRow | undefined
    } catch {
      return undefined
    }
  }

  private resolveSource(sourceId: string): VideoSource {
    const id = String(sourceId ?? '').trim().toLowerCase()
    const builtin = this.builtins.get(id)
    if (builtin) {
      if (this.isHidden(builtin.manifest.contentRating)) {
        throw new VideoSourceError('APP_ERROR', '该视频源在当前隐私设置下不可用', { sourceId: id })
      }
      return builtin
    }
    if (id.startsWith('catalogue:') && this.deps.catalogue) {
      const catId = id.slice('catalogue:'.length)
      const catSummary = this.deps.catalogue.sources().find((c) => c.id === catId)
      if (!catSummary) throw new VideoSourceError('APP_ERROR', '找不到指定的网页目录源，请刷新列表后重试', { sourceId: id })
      if (catSummary.disabled) throw new VideoSourceError('APP_ERROR', '该视频源已停用，请先启用', { sourceId: id })
      return createCatalogueVideoSource(this.deps.catalogue, catId)
    }
    const row = this.readPluginRow(id)
    if (!row) throw new VideoSourceError('APP_ERROR', '找不到指定的视频源，请刷新列表后重试', { sourceId: id })
    if (!row.enabled) throw new VideoSourceError('APP_ERROR', '该视频源已停用，请先启用', { sourceId: id })
    if (this.isHidden(row.content_rating)) {
      throw new VideoSourceError('APP_ERROR', '该视频源在当前隐私设置下不可用', { sourceId: id })
    }
    const instance = this.deps.pluginFactory?.(row)
    if (!instance) {
      throw new VideoSourceError('APP_ERROR', '当前运行环境暂不支持启动此类型视频源', { sourceId: id })
    }
    return instance
  }

  list(includeDisabled = false): VideoSourceSummary[] {
    const cookieCounts = new Map<string, number>()
    try {
      for (const st of listSourceCookieStatus(this.deps.db)) {
        cookieCounts.set(st.sourceId, (cookieCounts.get(st.sourceId) || 0) + st.count)
      }
    } catch {
      /* best-effort */
    }

    const out: VideoSourceSummary[] = []
    for (const src of this.builtins.values()) {
      if (this.isHidden(src.manifest.contentRating)) continue
      out.push({
        id: src.manifest.id,
        name: src.manifest.name,
        version: src.manifest.version,
        kind: src.manifest.kind,
        contentRating: src.manifest.contentRating,
        enabled: true,
        description: src.manifest.description,
        homeUrl: src.manifest.homeUrl,
        activeBaseUrl: this.activeBaseUrls.get(src.manifest.id) || src.manifest.network.origins[0],
        capabilities: src.manifest.capabilities,
        categories: src.manifest.categories,
        cookieCount: cookieCounts.get(src.manifest.id) || 0,
        updatedAt: 0
      })
    }

    for (const row of this.readPluginRows()) {
      if (this.isHidden(row.content_rating)) continue
      if (!includeDisabled && !row.enabled) continue
      let manifest: Partial<VideoSourceManifest> = {}
      try {
        manifest = JSON.parse(row.manifest_json)
      } catch {
        /* fallback to row fields */
      }
      out.push({
        id: row.id,
        name: row.name,
        version: row.version,
        kind: row.kind,
        contentRating: row.content_rating,
        enabled: row.enabled === 1,
        description: manifest.description,
        homeUrl: manifest.homeUrl,
        activeBaseUrl: this.activeBaseUrls.get(row.id) || manifest.network?.origins?.[0],
        capabilities: manifest.capabilities ?? {},
        categories: manifest.categories,
        cookieCount: cookieCounts.get(row.id) || 0,
        updatedAt: Number(row.updated_at) || 0
      })
    }

    if (this.deps.catalogue) {
      for (const cat of this.deps.catalogue.sources()) {
        const enabled = !cat.disabled
        if (!includeDisabled && !enabled) continue
        const sid = `catalogue:${cat.id}`
        out.push({
          id: sid,
          name: cat.name,
          version: '1.0.0',
          kind: 'catalogue',
          contentRating: 'general',
          enabled,
          description: cat.online ? '在线网页目录源' : '本地导入目录源',
          homeUrl: cat.homeUrl || undefined,
          capabilities: { home: true, search: true, playback: { mp4: true }, download: true },
          cookieCount: cookieCounts.get(sid) || 0,
          updatedAt: cat.updatedAt
        })
      }
    }

    return out
  }

  getManifest(sourceId: string): VideoSourceManifest {
    return this.resolveSource(sourceId).manifest
  }

  tryGetManifest(sourceId: string): VideoSourceManifest | null {
    if (!sourceId) return null
    try {
      return this.resolveSource(sourceId).manifest
    } catch {
      return null
    }
  }

  savePlugin(input: {
    manifest: VideoSourceManifest
    codeOrConfig: string
    enabled?: boolean
  }): VideoSourceSummary {
    const manifest = validateSourceManifest(input.manifest)
    if (this.builtins.has(manifest.id) || manifest.id.startsWith('catalogue:')) {
      throw new Error('该来源编号已被内置源占用，请换用其他编号')
    }
    const now = Date.now()
    const existing = this.readPluginRow(manifest.id)
    const enabled = input.enabled === false ? 0 : 1
    this.deps.db
      .prepare(
        `INSERT INTO video_source_plugins
           (id, kind, name, version, enabled, content_rating, manifest_json, code_or_config, storage_json, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           name = excluded.name,
           version = excluded.version,
           enabled = excluded.enabled,
           content_rating = excluded.content_rating,
           manifest_json = excluded.manifest_json,
           code_or_config = excluded.code_or_config,
           updated_at = excluded.updated_at`
      )
      .run(
        manifest.id,
        manifest.kind,
        manifest.name,
        manifest.version,
        enabled,
        manifest.contentRating,
        JSON.stringify(manifest),
        String(input.codeOrConfig ?? ''),
        existing?.storage_json ?? '{}',
        now,
        existing?.created_at ?? now
      )
    return this.list(true).find((s) => s.id === manifest.id)!
  }

  togglePlugin(sourceId: string, enabled: boolean): boolean {
    const id = String(sourceId ?? '').trim().toLowerCase()
    if (this.builtins.has(id)) {
      throw new Error('内置核心视频源不支持停用')
    }
    if (id.startsWith('catalogue:') && this.deps.catalogue) {
      return this.deps.catalogue.setEnabled(id.slice('catalogue:'.length), enabled)
    }
    const changes = this.deps.db
      .prepare('UPDATE video_source_plugins SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(enabled ? 1 : 0, Date.now(), id).changes
    return Number(changes) > 0
  }

  removePlugin(sourceId: string): boolean {
    const id = String(sourceId ?? '').trim().toLowerCase()
    if (this.builtins.has(id)) {
      throw new Error('内置核心视频源不可移除')
    }
    this.activeBaseUrls.delete(id)
    if (id.startsWith('catalogue:') && this.deps.catalogue) {
      const catId = id.slice('catalogue:'.length)
      const exists = this.deps.catalogue.sources().some((c) => c.id === catId)
      if (!exists) return false
      this.deps.catalogue.remove(catId)
      return true
    }
    const changes = this.deps.db
      .prepare('DELETE FROM video_source_plugins WHERE id = ?')
      .run(id).changes
    return Number(changes) > 0
  }

  getPluginStorage(sourceId: string): Record<string, string> {
    const row = this.readPluginRow(sourceId)
    if (!row) return {}
    try {
      const parsed = JSON.parse(row.storage_json)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  setPluginStorage(sourceId: string, key: string, value: string | null): void {
    const current = this.getPluginStorage(sourceId)
    if (value === null) {
      delete current[key]
    } else {
      if (Object.keys(current).length >= 64 && !(key in current)) {
        throw new Error('单源本地存储键数已达上限（64 键）')
      }
      if (Buffer.byteLength(value, 'utf8') > 32 * 1024) {
        throw new Error('单源本地存储单键值超出上限（32 KB）')
      }
      current[key] = value
    }
    this.deps.db
      .prepare('UPDATE video_source_plugins SET storage_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(current), Date.now(), sourceId)
  }

  private allowedMediaOrigins(manifest: VideoSourceManifest): string[] {
    const list = [...(manifest.network.mediaOrigins ?? []), ...(manifest.network.origins ?? [])]
    return [...new Set(list.filter(Boolean))]
  }

  private enrichCard(card: VideoSourceCard, manifest: VideoSourceManifest): VideoSourceCard {
    const out: VideoSourceCard = { ...card, sourceId: manifest.id }
    // 关联库内已有记录与存储态
    const linked = this.deps.db
      .prepare(
        `SELECT r.id, COALESCE(m.storage_state, 'local') AS storage_state
         FROM resource r
         LEFT JOIN video_meta m ON m.resource_id = r.id
         WHERE r.kind = 'video' AND r.is_archived = 0 AND (
           (m.remote_source_id = ? COLLATE NOCASE AND m.remote_id = ? COLLATE NOCASE)
           OR EXISTS (
             SELECT 1 FROM video_sources s
             WHERE s.resource_id = r.id AND s.provider = ? COLLATE NOCASE AND s.external_id = ? COLLATE NOCASE
               AND (s.scope = 'work' OR s.provider = 'hanime' COLLATE NOCASE)
           )
         )
         LIMIT 1`
      )
      .get(manifest.id, card.id, manifest.id, card.id) as { id: string; storage_state: VideoStorageState } | undefined
    if (linked) {
      out.resourceId = linked.id
      out.storageState = linked.storage_state
    }
    // 远端封面统一走内置播放器
    if (out.coverUrl && /^https?:\/\//i.test(out.coverUrl) && this.deps.mediaProxy) {
      const allowed = this.allowedMediaOrigins(manifest)
      const imageAllowed = manifest.media?.imageHosts?.length ? [...manifest.media.imageHosts, ...allowed] : allowed
      const registerCover = (origins?: string[]) =>
        this.deps.mediaProxy!.registerToken({
          url: out.coverUrl,
          sourceId: manifest.id,
          kind: 'image',
          headers: manifest.media?.imageHeaders ?? (manifest.homeUrl ? { Referer: manifest.homeUrl } : undefined),
          allowedOrigins: origins && origins.length ? origins : undefined,
          contentRating: manifest.contentRating,
          imageDecrypt: manifest.media?.imageDecrypt
        })
      try {
        out.coverProxyUrl = registerCover(imageAllowed).url
      } catch {
        // 第三方图床域名未列进 mediaOrigins 时仍通过代理（保持 SSRF 内网拦截）
        try {
          out.coverProxyUrl = registerCover(undefined).url
        } catch {
          /* ignore private or invalid cover URL */
        }
      }
    }
    return out
  }

  private async runWithChallengeRetry<T>(
    source: VideoSource,
    fn: (baseUrl?: string) => Promise<T>
  ): Promise<T> {
    const baseUrl = this.activeBaseUrls.get(source.manifest.id)
    try {
      return await fn(baseUrl)
    } catch (err) {
      if (isChallengeError(err) && this.deps.openChallenge) {
        const verifyUrl =
          (err instanceof VideoSourceError && err.verifyUrl) ||
          baseUrl ||
          source.manifest.homeUrl ||
          source.manifest.network.origins[0] ||
          ''
        if (verifyUrl) {
          const passed = await this.deps.openChallenge(source, verifyUrl)
          if (passed) {
            return await fn(baseUrl)
          }
        }
      }
      throw err
    }
  }

  async browse(
    sourceId: string,
    params: { page?: number; size?: number; category?: string } = {},
    signal?: AbortSignal
  ): Promise<VideoSourcePage> {
    const source = this.resolveSource(sourceId)
    if (!source.home) throw new VideoSourceError('APP_ERROR', '该视频源未提供首页浏览能力', { sourceId })
    const page = await this.runWithChallengeRetry(source, (baseUrl) =>
      source.home!({ page: params.page ?? 1, size: params.size ?? 24, category: params.category }, { signal, baseUrl })
    )
    this.saveCategories(source.manifest.id, page.categories)
    return { ...page, items: page.items.map((item) => this.enrichCard(item, source.manifest)) }
  }

  async search(
    sourceId: string,
    params: { q: string; page?: number; size?: number; category?: string },
    signal?: AbortSignal
  ): Promise<VideoSourcePage> {
    const source = this.resolveSource(sourceId)
    if (!source.search) throw new VideoSourceError('APP_ERROR', '该视频源未提供搜索能力', { sourceId })
    const page = await this.runWithChallengeRetry(source, (baseUrl) =>
      source.search!(
        { q: params.q, page: params.page ?? 1, size: params.size ?? 24, category: params.category },
        { signal, baseUrl }
      )
    )
    this.saveCategories(source.manifest.id, page.categories)
    return { ...page, items: page.items.map((item) => this.enrichCard(item, source.manifest)) }
  }

  private saveCategories(sourceId: string, categories?: VideoSourcePage['categories']): void {
    if (!categories?.length) return
    const row = this.readPluginRow(sourceId)
    if (!row) return
    const manifest = validateSourceManifest(JSON.parse(row.manifest_json))
    if (JSON.stringify(manifest.categories) === JSON.stringify(categories)) return
    manifest.categories = categories
    this.deps.db.prepare('UPDATE video_source_plugins SET manifest_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(manifest), Date.now(), sourceId)
  }

  async detail(sourceId: string, itemId: string, signal?: AbortSignal): Promise<VideoSourceDetail> {
    const source = this.resolveSource(sourceId)
    const detail = await this.runWithChallengeRetry(source, (baseUrl) =>
      source.detail({ id: itemId }, { signal, baseUrl })
    )
    const enriched = this.enrichCard(detail, source.manifest)
    return { ...detail, ...enriched }
  }

  async playback(sourceId: string, itemId: string, ep?: string, signal?: AbortSignal): Promise<VideoSourcePlayInfo> {
    const source = this.resolveSource(sourceId)
    const info = await this.runWithChallengeRetry(source, (baseUrl) =>
      source.playback({ id: itemId, ep }, { signal, baseUrl })
    )
    const out: VideoSourcePlayInfo = { ...info, sourceId: source.manifest.id }
    if (out.videoUrl && /^https?:\/\//i.test(out.videoUrl) && this.deps.mediaProxy) {
      const allowed = this.allowedMediaOrigins(source.manifest)
      const registerPlayTarget = (targetUrl: string, fmt: string | undefined, headers?: Record<string, string>) => {
        const kind = fmt === 'hls' ? ('hls' as const) : ('video' as const)
        try {
          return this.deps.mediaProxy!.registerToken({
            url: targetUrl,
            sourceId: source.manifest.id,
            kind,
            headers,
            allowedOrigins: allowed.length ? allowed : undefined,
            contentRating: source.manifest.contentRating,
            hlsUnwrap: source.manifest.media?.hlsUnwrap
          })
        } catch (err) {
          // 若仅因第三方媒体 CDN 不在声明的 mediaOrigins 内，放行公网 CDN 但保留 MediaProxy 严格 SSRF/内网拦截
          if (err instanceof Error && err.message.includes('白名单')) {
            return this.deps.mediaProxy!.registerToken({
              url: targetUrl,
              sourceId: source.manifest.id,
              kind,
              headers,
              allowedOrigins: undefined,
              contentRating: source.manifest.contentRating,
              hlsUnwrap: source.manifest.media?.hlsUnwrap
            })
          }
          throw err
        }
      }
      const reg = registerPlayTarget(out.videoUrl, out.format, out.headers)
      out.proxyUrl = reg.url
      const sourceQualities = out.qualities.length
        ? out.qualities
        : [{ label: '默认画质', url: out.videoUrl, format: out.format, headers: out.headers }]
      out.qualities = sourceQualities.map((q) => {
        if (!/^https?:\/\//i.test(q.url)) return q
        const qReg = registerPlayTarget(q.url, q.format, q.headers ?? out.headers)
        return { ...q, upstreamUrl: q.upstreamUrl || q.url, url: qReg.url, proxyUrl: qReg.url }
      })
    }
    return out
  }

  /** 为外部播放器（PotPlayer/MPV）按需签发短生命周期 127.0.0.1 回环地址 */
  async playbackLoopback(sourceId: string, itemId: string, ep?: string, signal?: AbortSignal): Promise<{ url: string; title: string }> {
    if (!this.deps.mediaProxy) throw new Error('媒体代理尚未就绪')
    const source = this.resolveSource(sourceId)
    const info = await this.runWithChallengeRetry(source, (baseUrl) =>
      source.playback({ id: itemId, ep }, { signal, baseUrl })
    )
    const allowed = this.allowedMediaOrigins(source.manifest)
    const target = {
      url: info.videoUrl,
      sourceId: source.manifest.id,
      kind: info.format === 'hls' ? 'hls' as const : 'video' as const,
      headers: info.headers,
      allowedOrigins: allowed.length ? allowed : undefined,
      contentRating: source.manifest.contentRating,
      hlsUnwrap: source.manifest.media?.hlsUnwrap
    }
    let issued
    try { issued = await this.deps.mediaProxy.issueLoopbackUrl(target) }
    catch (cause) {
      if (!(cause instanceof Error) || !cause.message.includes('白名单')) throw cause
      issued = await this.deps.mediaProxy.issueLoopbackUrl({ ...target, allowedOrigins: undefined })
    }
    return { url: issued.url, title: info.title }
  }

  async discoverMirrors(sourceId: string, signal?: AbortSignal): Promise<VideoSourceMirrorCandidate[]> {
    const source = this.resolveSource(sourceId)
    if (!source.discoverMirrors) return []
    const res = await source.discoverMirrors({ signal })
    const valid: VideoSourceMirrorCandidate[] = []
    const seen = new Set<string>()
    for (const item of res.items ?? []) {
      try {
        const u = new URL(item.url)
        if (!['http:', 'https:'].includes(u.protocol)) continue
        const origin = u.origin.toLowerCase()
        if (seen.has(origin)) continue
        seen.add(origin)
        valid.push({ url: origin, name: item.name })
      } catch {
        /* ignore invalid candidate */
      }
    }
    // 将发现的镜像写入该插件的 origins 白名单（如为非内置插件）
    const row = this.readPluginRow(source.manifest.id)
    if (row && valid.length) {
      try {
        const manifest = validateSourceManifest(JSON.parse(row.manifest_json))
        manifest.network.origins = [...new Set([...manifest.network.origins, ...valid.map((v) => v.url)])]
        this.deps.db
          .prepare('UPDATE video_source_plugins SET manifest_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(manifest), Date.now(), row.id)
      } catch {
        /* best-effort */
      }
    }
    return valid
  }

  async probeLines(sourceId: string, candidateUrls?: string[], signal?: AbortSignal): Promise<VideoSourceLineProbeResult[]> {
    const source = this.resolveSource(sourceId)
    const allowedOrigins = [...source.manifest.network.origins, ...(source.manifest.network.publishOrigins ?? [])]
    const origins = (candidateUrls?.length ? candidateUrls : source.manifest.network.origins)
      .filter((o) => /^https?:\/\/[^*]+$/i.test(o) && isOriginAllowed(o, allowedOrigins))
    const results: VideoSourceLineProbeResult[] = []
    for (const baseUrl of origins) {
      const started = Date.now()
      const timeout = AbortSignal.timeout(6000)
      const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
      try {
        let ok = false
        let error: string | undefined
        if (source.probeLine) {
          const probe = await source.probeLine({ baseUrl }, { signal: reqSignal, baseUrl })
          ok = probe.ok
          if (!ok && probe.error) error = probe.error
        } else {
          const { sourceFetch } = await import('../../../services/network/source-session.ts')
          let res = await sourceFetch(source.manifest.id, baseUrl, { method: 'HEAD', signal: reqSignal, allowedOrigins: source.manifest.network.origins })
          if (res.status === 405) {
            res = await sourceFetch(source.manifest.id, baseUrl, { method: 'GET', signal: reqSignal, allowedOrigins: source.manifest.network.origins })
            void res.body?.cancel().catch(() => { /* best-effort */ })
          }
          ok = res.status >= 200 && res.status < 400
          if (!ok) {
            if (res.status === 451) error = '线路受限（HTTP 451），常见于当前代理地区节点被站点屏蔽，请切换其他地区节点'
            else if (res.status === 403) error = '站点拦截请求（HTTP 403），可能需要人机验证或更换节点'
            else if (res.status === 404) error = '接口地址不存在（HTTP 404），请检查线路地址'
            else error = `站点返回异常（HTTP ${res.status}）`
          }
        }
        results.push({ baseUrl, ok, latencyMs: Date.now() - started, ...(error ? { error } : {}) })
      } catch (err) {
        results.push({
          baseUrl,
          ok: false,
          latencyMs: Date.now() - started,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
    results.sort((a, b) => Number(b.ok) - Number(a.ok) || a.latencyMs - b.latencyMs)
    const fastest = results.find((r) => r.ok)
    if (fastest) this.activeBaseUrls.set(source.manifest.id, fastest.baseUrl)
    return results
  }
}
