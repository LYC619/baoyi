import { app, dialog, shell, type BrowserWindow } from 'electron'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { mainWindowIpc } from './main-window.ts'
import { optArray, optBool, optEnum, optId, optNumber, optRecord, optString, reqArray, reqId, reqRecord, reqString } from './validate.ts'
import { getDb, postersDir } from '../services/storage/database.ts'
import { writePosterBuffer } from '../services/media/artwork-files.ts'
import { setVideoSourcePosterHook } from '../kinds/video/service.ts'
import { recordVideoWatchHistory } from '../kinds/video/watch-history.ts'
import { clearCrawlerPreviewCache, loadCrawlerPreviewCache, mergeCrawlerPreviewCache } from '../kinds/video/sources/runtime/crawler-preview-store.ts'
import { getSettings } from '../services/storage/settings-store.ts'
import { getPrivacyPolicy, isAdultVideoSourcesHidden, isResourceVisible } from '../services/privacy/policy.ts'
import { isOriginAllowed } from '../services/network/url-policy.ts'
import { MediaProxyService } from '../services/media/media-proxy.ts'
import {
  clearSourceSessionCookies,
  getSourceCookieStatuses,
  openSourceChallengeWindow,
  resolveExternalProxyUrl,
  sourceDownloadFetch,
  sourceFetch
} from '../services/network/source-session.ts'
import { hanimeMediaFetch } from '../services/network/proxy.ts'
import { fetchHanimeResource } from '../kinds/video/hentai/hanime.ts'
import { isHanimeHost, isHanimeMediaCdnHost } from '../services/hanime/hanime-network-rules.ts'
import { createHanimeVideoSource } from '../kinds/video/sources/builtin/hanime.ts'
import { createJavdbVideoSource } from '../kinds/video/sources/builtin/javdb.ts'
import { createJsPluginVideoSource, inspectJsPluginCode } from '../kinds/video/sources/runtime/quickjs-sandbox.ts'
import { buildCrawlerV3Manifest, parseCrawlerV3Header, runCrawlerV3, stopCrawlerV3Run } from '../kinds/video/sources/runtime/crawler-v3.ts'
import {
  buildMacCmsManifest,
  createMacCmsVideoSource,
  normalizeMacCmsApiUrl,
  probeMacCmsEndpoint,
  probeMacCmsSubscriptionSite
} from '../kinds/video/sources/adapters/maccms.ts'
import { parseTvBoxSubscriptionJson, validateSubscriptionUrl } from '../kinds/video/sources/adapters/tvbox.ts'
import { buildSubscriptionPreview, executeSmartImport } from '../kinds/video/sources/smart-import.ts'
import { VideoSourceRegistry, type PluginSourceFactory } from '../kinds/video/sources/registry.ts'
import type { VideoSource } from '../kinds/video/sources/contract.ts'
import { collectOnlineVideosBatchWithDetail, collectOnlineVideoWithDetail } from '../kinds/video/sources/collect.ts'
import { createUnifiedVideoDownloadWorkflow } from '../kinds/video/download/unified-workflow.ts'
import { transferHanimeMedia } from '../services/hanime/hanime-download.ts'
import { transferVideo } from '../kinds/video/download/transfer.ts'
import { downloadHls } from '../kinds/video/download/hls.ts'
import { locateFfmpeg } from '../kinds/video/download/ffmpeg.ts'
import { getEpisode, getVideo, listEpisodes, syncSeriesStatus, updateEpisode, updateVideo } from '../kinds/video/db.ts'
import {queueDownloadedThumbnail} from '../kinds/video/episode-thumbnail.ts'
import {libraryRestoreInProgress} from './library-backup.ts'
import { resolveRemoteIdentityForWork } from '../kinds/video/remote-path.ts'
import { HENTAI_CATEGORY } from '../kinds/video/taxonomy.ts'
import type { DiscoveryCatalogue } from '../kinds/video/discovery/catalogue.ts'
import type { VideoCrawlerItem, VideoSourceBatchDownloadInput, VideoSourceCollectInput } from '../../src/types/video-source.ts'
import type { WatchStatus } from '../../src/types/video.ts'

type MainIpc = ReturnType<typeof mainWindowIpc>

let activeMediaProxy: MediaProxyService | null = null
let activeRegistry: VideoSourceRegistry | null = null
let pluginFactoryHook: PluginSourceFactory | null = null

export function setVideoSourcePluginFactory(factory: PluginSourceFactory | null): void {
  pluginFactoryHook = factory
}

export function getActiveVideoSourceRegistry(): VideoSourceRegistry | null {
  return activeRegistry
}

export function proxyVideoSourceCoverUrl(
  url: string,
  sourceId?: string,
  contentRating: 'general' | 'adult' = 'general'
): string {
  if (!activeMediaProxy || !url || !/^https?:\/\//i.test(url)) return url
  let headers: Record<string, string> | undefined
  let imageDecrypt: any
  if (sourceId && activeRegistry) {
    const m = activeRegistry.tryGetManifest(sourceId)
    if (m) {
      headers = m.media?.imageHeaders ?? (m.homeUrl ? { Referer: m.homeUrl } : undefined)
      imageDecrypt = m.media?.imageDecrypt
    }
  }
  try {
    return activeMediaProxy.registerToken({
      url,
      sourceId: sourceId || undefined,
      kind: 'image',
      headers,
      contentRating,
      imageDecrypt
    }).url
  } catch {
    return url
  }
}

export function handleMediaProxyRequest(request: Request): Promise<Response> {
  if (!activeMediaProxy) {
    return Promise.resolve(new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } }))
  }
  return activeMediaProxy.handleProtocolRequest(request)
}

export interface VideoSourcesIpcDeps {
  catalogue: DiscoveryCatalogue
  savePoster: (url: string, directory: string, signal?: AbortSignal, referer?: string) => Promise<string>
}

export function registerVideoSourcesIpc(
  getWindow: () => BrowserWindow | null,
  ipcMain: MainIpc,
  send: (channel: string, payload: unknown) => void,
  deps: VideoSourcesIpcDeps
): { stop: () => Promise<void>; registry: VideoSourceRegistry; mediaProxy: MediaProxyService; unifiedDownloads: ReturnType<typeof createUnifiedVideoDownloadWorkflow> } {
  const isHentaiHidden = () => isAdultVideoSourcesHidden(getPrivacyPolicy(getDb()))

  const mediaProxy = new MediaProxyService({
    isHentaiHidden,
    fetcher: async (sourceId, url, init) => {
      const host = (() => { try { return new URL(url).hostname } catch { return '' } })()
      if (isHanimeMediaCdnHost(host)) {
        return hanimeMediaFetch(url, init)
      }
      if (isHanimeHost(host)) {
        return fetchHanimeResource(url, init)
      }
      if (sourceId === 'hanime') {
        return hanimeMediaFetch(url, init)
      }
      return sourceFetch(sourceId || 'default', url, init)
    }
  })
  activeMediaProxy = mediaProxy

  const hanimeSource = createHanimeVideoSource()
  const javdbSource = createJavdbVideoSource({
    fetcher: (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      return sourceFetch('javdb', url, init)
    }
  })

  const crawlerPreviews = new Map<string, Map<string, VideoCrawlerItem>>()
  const crawlerCacheDir = () => path.join(app.getPath('userData'), 'crawler-previews')
  const ensureCrawlerPreviewsLoaded = (sourceId: string): Map<string, VideoCrawlerItem> => {
    const existing = crawlerPreviews.get(sourceId)
    if (existing) return existing
    const loaded = loadCrawlerPreviewCache(crawlerCacheDir(), sourceId)
    const map = new Map<string, VideoCrawlerItem>((loaded?.items || []).map((item) => [item.discovery_key, item]))
    crawlerPreviews.set(sourceId, map)
    return map
  }
  const hydratePreviewCovers = (sourceId: string, items: VideoCrawlerItem[], adult: boolean): VideoCrawlerItem[] =>
    items.map((item) => ({
      ...item,
      coverProxyUrl: item.thumbnail?.url
        ? mediaProxy.registerToken({
            url: item.thumbnail.url,
            headers: item.thumbnail.headers,
            sourceId,
            kind: 'image',
            contentRating: adult ? 'adult' : 'general'
          }).url
        : undefined
    }))
  const registry: VideoSourceRegistry = new VideoSourceRegistry({
    db: getDb(),
    isHentaiHidden,
    builtins: [hanimeSource, javdbSource],
    catalogue: deps.catalogue,
    mediaProxy,
    pluginFactory: (row): VideoSource | null => {
      const custom = pluginFactoryHook?.(row)
      if (custom) return custom
      let manifest: any = null
      try {
        manifest = JSON.parse(row.manifest_json)
      } catch {
        return null
      }
      if (row.kind === 'js-plugin') {
        return createJsPluginVideoSource({
          manifest,
          code: row.code_or_config,
          bridge: {
            storageGet: (key) => registry.getPluginStorage(row.id)[key] ?? null,
            storageSet: (key, val) => registry.setPluginStorage(row.id, key, val),
            storageDelete: (key) => registry.setPluginStorage(row.id, key, null)
          }
        })
      }
      if (row.kind === 'maccms' || row.kind === 'tvbox') {
        try {
          const cfg = JSON.parse(row.code_or_config)
          return createMacCmsVideoSource(manifest, cfg)
        } catch {
          return null
        }
      }
      if (row.kind === 'crawler-v3') {
        return {
          manifest,
          async detail({ id }) {
            const preview = ensureCrawlerPreviewsLoaded(row.id).get(id)
            if (preview) return {
              sourceId: row.id, id, title: preview.title, description: preview.description || '',
              coverUrl: preview.thumbnail?.url || '', pageUrl: preview.detail_url || '', tags: preview.tags || [], episodes: []
            }
            const db = getDb()
            const found = db
              .prepare("SELECT r.id FROM resource r JOIN video_meta m ON m.resource_id = r.id WHERE m.remote_source_id = ? AND m.remote_id = ? LIMIT 1")
              .get(row.id, id) as { id: string } | undefined
            const item = found ? getVideo(db, found.id) : null
            return {
              sourceId: row.id,
              id,
              title: item?.name_zh || id,
              description: item?.description || '',
              coverUrl: item?.remote_cover_url || '',
              pageUrl: item?.official_url || '',
              tags: item?.tags || [],
              episodes: []
            }
          },
          async playback({ id }) {
            const preview = ensureCrawlerPreviewsLoaded(row.id).get(id)
            const db = getDb()
            const found = db
              .prepare("SELECT r.id FROM resource r JOIN video_meta m ON m.resource_id = r.id WHERE m.remote_source_id = ? AND m.remote_id = ? LIMIT 1")
              .get(row.id, id) as { id: string } | undefined
            const item = found ? getVideo(db, found.id) : null
            const playUrl = preview?.media.url || item?.remote_play_url || ''
            if (!playUrl || !/^https?:\/\//i.test(playUrl)) {
              throw new Error('该爬虫条目暂无可播放的远端媒体地址')
            }
            const format = preview?.media.format || (/\.m3u8(?:\?|$)/i.test(playUrl) ? 'hls' as const : 'direct' as const)
            const headers = preview?.media.headers || (item?.official_url && /^https?:\/\//i.test(item.official_url)
              ? { Referer: item.official_url }
              : undefined)
            return {
              sourceId: row.id,
              itemId: id,
              title: preview?.title || item?.name_zh || id,
              videoUrl: playUrl,
              format,
              headers,
              qualities: [{ label: '原始流', url: playUrl, format, extension: 'mp4', headers }],
              coverUrl: preview?.thumbnail?.url || item?.remote_cover_url || '',
              pageUrl: preview?.detail_url || item?.official_url || ''
            }
          }
        }
      }
      return null
    },
    openChallenge: async (source, verifyUrl) => {
      const result = await openSourceChallengeWindow(source.manifest.id, verifyUrl, {
        allowedOrigins: [...source.manifest.network.origins, ...(source.manifest.network.publishOrigins ?? [])],
        getMainWindow: getWindow,
        mode: 'verify'
      })
      return result.ok
    }
  })
  activeRegistry = registry
  const readBoundedBytes = async (response: Response, maxBytes: number): Promise<Buffer> => {
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => { /* best-effort */ })
      throw new Error(`封面超过 ${Math.round(maxBytes / (1024 * 1024))} MB`)
    }
    if (!response.body) return Buffer.alloc(0)
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => { /* best-effort */ })
        throw new Error(`封面超过 ${Math.round(maxBytes / (1024 * 1024))} MB`)
      }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  }

  setVideoSourcePosterHook({
    fetchImage: async (sourceId, url, referer) => {
      const manifest = registry.tryGetManifest(sourceId)
      if (!manifest) return null
      const token = mediaProxy.registerToken({
        url,
        sourceId,
        kind: 'image',
        headers: { ...(referer ? { Referer: referer } : {}), ...manifest.media?.imageHeaders },
        imageDecrypt: manifest.media?.imageDecrypt,
        contentRating: manifest.contentRating
      })
      const response = await mediaProxy.handleProtocolRequest(new Request(token.url))
      if (!response.ok) throw new Error(`封面请求失败：HTTP ${response.status}`)
      return readBoundedBytes(response, 15 * 1024 * 1024)
    },
    fetchFreshCoverUrl: async (sourceId, remoteId) => {
      if (!registry.tryGetManifest(sourceId)) return ''
      const detail = await registry.detail(sourceId, remoteId)
      return detail.coverUrl || ''
    }
  })

  const unifiedDownloads = createUnifiedVideoDownloadWorkflow({
    db: getDb(),
    registry,
    downloadsDirectory: () => getSettings(getDb()).video_download_root || getSettings(getDb()).video_scan_dirs[0] || app.getPath('videos'),
    strictQuality: () => getSettings(getDb()).video_download_strict_quality === true,
    transferHanime: transferHanimeMedia,
    transferDirect: (options, sourceId) =>
      transferVideo({
        ...options,
        fetch: (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          return sourceDownloadFetch(sourceId || 'default', url, init)
        }
      }),
    transferHls: ({ url, destination, headers, sourceId, signal, onProgress }) => {
      const s = getSettings(getDb())
      let ffmpeg = ''
      try {
        ffmpeg = locateFfmpeg(s.ffmpeg_path, s.software_scan_dirs) || ''
      } catch {
        ffmpeg = ''
      }
      const targetDestination = ffmpeg ? destination : destination.replace(/\.mp4$/i, '.ts')
      return downloadHls({
        url,
        destination: targetDestination,
        headers,
        signal,
        ffmpeg,
        onProgress,
        hlsUnwrap: registry.tryGetManifest(sourceId)?.media?.hlsUnwrap,
        fetch: (input, init) => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          return sourceDownloadFetch(sourceId || 'default', u, init)
        }
      })
    },
    locateFfmpeg: () => {
      const s = getSettings(getDb())
      try { return locateFfmpeg(s.ffmpeg_path, s.software_scan_dirs) || '' } catch { return '' }
    },
    savePoster: async (url, directory, signal, referer, sourceId) => {
      if (!sourceId) return deps.savePoster(url, directory, signal, referer)
      const manifest = registry.tryGetManifest(sourceId)
      if (!manifest) return deps.savePoster(url, directory, signal, referer)
      const token = mediaProxy.registerToken({ url, sourceId, kind: 'image',
        headers: { ...(referer ? { Referer: referer } : {}), ...manifest.media?.imageHeaders },
        imageDecrypt: manifest.media?.imageDecrypt, contentRating: manifest.contentRating })
      const response = await mediaProxy.handleProtocolRequest(new Request(token.url, { signal }))
      if (!response.ok) throw new Error(`封面请求失败：HTTP ${response.status}`)
      const bytes = await readBoundedBytes(response, 15 * 1024 * 1024)
      return writePosterBuffer(bytes, directory, postersDir())
    },
    onChange: (job) => {
      if (!isHentaiHidden() || job.category !== HENTAI_CATEGORY) {
        send('video-workflow:changed', job)
      }
    },
    onLibraryChange: (resourceId) => send('video:library-changed', resourceId),
    onRegistered: (id,file) => {
      const db=getDb()
      void queueDownloadedThumbnail(db,id,file,getSettings(db),postersDir,work=>send('video:library-changed',work),()=>!libraryRestoreInProgress() && getDb()===db)
    }
  })

  ipcMain.handle('video-source:list', (_e, includeDisabled?: unknown) =>
    registry.list(optBool(includeDisabled, 'includeDisabled') === true)
  )

  ipcMain.handle('video-source:browse', (_e, sourceId: unknown, params?: unknown) => {
    const sid = reqString(sourceId, 'sourceId', { max: 120 })
    const rec = optRecord(params, 'params') ?? {}
    return registry.browse(sid, {
      page: optNumber(rec.page, 'page', { min: 1, max: 10_000, integer: true }) ?? 1,
      size: optNumber(rec.size, 'size', { min: 1, max: 100, integer: true }) ?? 24,
      category: optString(rec.category, 'category', { allowEmpty: true, max: 120 })
    })
  })

  ipcMain.handle('video-source:search', (_e, sourceId: unknown, params: unknown) => {
    const sid = reqString(sourceId, 'sourceId', { max: 120 })
    const rec = reqRecord(params, 'params')
    return registry.search(sid, {
      q: reqString(rec.q, 'q', { max: 300 }),
      page: optNumber(rec.page, 'page', { min: 1, max: 10_000, integer: true }) ?? 1,
      size: optNumber(rec.size, 'size', { min: 1, max: 100, integer: true }) ?? 24,
      category: optString(rec.category, 'category', { allowEmpty: true, max: 120 })
    })
  })

  ipcMain.handle('video-source:detail', (_e, sourceId: unknown, itemId: unknown) =>
    registry.detail(reqString(sourceId, 'sourceId', { max: 120 }), reqString(itemId, 'itemId', { max: 300 }))
  )

  ipcMain.handle('video-source:playback', async (_e, sourceId: unknown, itemId: unknown, ep?: unknown) => {
    const sid = reqString(sourceId, 'sourceId', { max: 120 })
    const iid = reqString(itemId, 'itemId', { max: 300 })
    const epId = optString(ep, 'ep', { allowEmpty: true, max: 300 }) || undefined
    const info = await registry.playback(sid, iid, epId)
    try {
      const manifest = registry.getManifest(sid)
      recordVideoWatchHistory(getDb(), {
        entryKind: 'discover',
        sourceId: sid,
        remoteId: iid,
        episodeId: epId || '',
        title: info.title || iid,
        coverUrl: info.coverUrl || '',
        contentRating: manifest.contentRating === 'adult' ? 'adult' : 'general'
      })
    } catch { /* best-effort */ }
    return info
  })

  ipcMain.handle('video-source:collect', async (_e, payload: unknown) => {
    const rec = reqRecord(payload, 'payload')
    const db = getDb()
    if (Array.isArray(rec.items)) {
      const items = reqArray(rec.items, 'items', { min: 1, max: 200 }) as VideoSourceCollectInput[]
      const shared = optRecord(rec.shared, 'shared')
      const res = await collectOnlineVideosBatchWithDetail(db, registry, items, {
        category: optString(shared?.category, 'shared.category', { allowEmpty: true, max: 80 }),
        collectionName: optString(shared?.collectionName, 'shared.collectionName', { allowEmpty: true, max: 80 }),
        tags: optArray(shared?.tags, 'shared.tags', { max: 50 })?.map((t) => String(t))
      })
      if (res.collected[0]?.resourceId) send('video:library-changed', res.collected[0].resourceId)
      return res
    }
    const outcome = await collectOnlineVideoWithDetail(db, registry, rec as unknown as VideoSourceCollectInput)
    send('video:library-changed', outcome.resourceId)
    return outcome
  })

  ipcMain.handle('video-source:batch-download', (_e, payload: unknown) => {
    const rec = reqRecord(payload, 'payload')
    const items = reqArray(rec.items, 'items', { min: 1, max: 100 }) as VideoSourceBatchDownloadInput['items']
    return unifiedDownloads.enqueueBatch({
      items,
      category: optString(rec.category, 'category', { allowEmpty: true, max: 80 }),
      collectionName: optString(rec.collectionName, 'collectionName', { allowEmpty: true, max: 80 }),
      tags: optArray(rec.tags, 'tags', { max: 50 })?.map((t) => String(t)),
      root: optString(rec.root, 'root', { allowEmpty: true, max: 4096 }),
      sourceLabel: optString(rec.sourceLabel, 'sourceLabel', { allowEmpty: true, max: 256, trim: true })
    })
  })

  ipcMain.handle('video-source:jobs', () =>
    unifiedDownloads.list().filter((j) => !isHentaiHidden() || j.category !== HENTAI_CATEGORY)
  )
  ipcMain.handle('video-source:cancel-job', (_e, id: unknown) => unifiedDownloads.cancel(reqId(id)))
  ipcMain.handle('video-source:dismiss-job', (_e, id: unknown) => unifiedDownloads.dismiss(reqId(id)))

  ipcMain.handle('video-source:auth-open', async (_e, sourceId: unknown, targetUrl?: unknown, mode?: unknown) => {
    const sid = reqString(sourceId, 'sourceId', { max: 120 })
    const manifest = registry.getManifest(sid)
    if (manifest.contentRating === 'adult' && isHentaiHidden()) {
      throw new Error('该来源在当前隐私保护范围内不可用')
    }
    const allowedOrigins = [...manifest.network.origins, ...(manifest.network.publishOrigins ?? [])]
    const url = optString(targetUrl, 'targetUrl', { allowEmpty: true, max: 4096 }) || manifest.homeUrl || manifest.network.origins[0]
    if (!url) throw new Error('该来源未提供登录或验证页面地址')
    if (allowedOrigins.length && !isOriginAllowed(url, allowedOrigins)) {
      throw new Error('所选验证地址不在该来源允许的域名范围内')
    }
    const safeMode = optEnum(mode, ['verify', 'login'] as const, 'mode') ?? 'login'
    return openSourceChallengeWindow(sid, url, {
      allowedOrigins,
      getMainWindow: getWindow,
      mode: safeMode
    })
  })

  ipcMain.handle('video-source:cookies-status', (_e, sourceId?: unknown) =>
    getSourceCookieStatuses(optString(sourceId, 'sourceId', { allowEmpty: true, max: 120 }) || undefined)
  )

  ipcMain.handle('video-source:cookies-clear', (_e, sourceId: unknown, origin?: unknown) =>
    clearSourceSessionCookies(
      reqString(sourceId, 'sourceId', { max: 120 }),
      optString(origin, 'origin', { allowEmpty: true, max: 4096 }) || undefined
    )
  )

  ipcMain.handle('video-source:proxy-cover', (_e, resourceId: unknown) => {
    const id = reqId(resourceId, 'resourceId')
    const db = getDb()
    const item = getVideo(db, id)
    if (!item || !isResourceVisible(db, getPrivacyPolicy(db), id)) return ''
    const url = item.remote_cover_url || (/^https?:\/\//i.test(item.poster_source || '') ? item.poster_source! : '')
    if (!url || !/^https?:\/\//i.test(url)) return ''
    const sid = item.remote_source_id || (item.hanime_id ? 'hanime' : undefined)
    let headers: Record<string, string> | undefined
    let imageDecrypt: any
    if (sid) {
      try {
        const m = registry.getManifest(sid)
        headers = m.media?.imageHeaders ?? (m.homeUrl ? { Referer: m.homeUrl } : undefined)
        imageDecrypt = m.media?.imageDecrypt
      } catch {
        /* fallback without manifest */
      }
    }
    try {
      return mediaProxy.registerToken({
        url,
        sourceId: sid,
        kind: 'image',
        headers,
        contentRating: item.category === HENTAI_CATEGORY ? 'adult' : 'general',
        imageDecrypt
      }).url
    } catch {
      return ''
    }
  })

  ipcMain.handle('video-source:play-resource', async (_e, resourceId: unknown, episodeId?: unknown) => {
    const id = reqId(resourceId, 'resourceId')
    const requestedId = optId(episodeId, 'episodeId')
    const db = getDb()
    const item = getVideo(db, id)
    if (!item || (isHentaiHidden() && item.category === HENTAI_CATEGORY)) {
      throw new Error('该作品在当前范围不可用')
    }
    const remote = resolveRemoteIdentityForWork(db, id)
    if (!remote) {
      throw new Error('该作品没有关联在线视频源，请使用本地播放')
    }
    const episodes = listEpisodes(db, id)
    const recent = episodes.filter(e => e.watch_status === 'watching').sort((a,b) => (b.watched_at || 0) - (a.watched_at || 0))[0]
    const epId = requestedId || recent?.id || episodes[0]?.id
    let epRemoteId: string | undefined
    if (epId) {
      const epSrc = db
        .prepare("SELECT external_id FROM video_sources WHERE resource_id = ? AND episode_id = ? AND provider = ? COLLATE NOCASE AND scope = 'episode' ORDER BY confirmed DESC LIMIT 1")
        .get(id, epId, remote.sourceId) as { external_id: string } | undefined
      epRemoteId = epSrc?.external_id
      if (!epRemoteId && (episodes.length !== 1 || episodes[0]?.id !== epId || item.video_type === 'series')) {
        throw new Error('这一集没有对应的在线地址，请刷新来源或改用本地播放')
      }
    }
    const playInfo = await registry.playback(remote.sourceId, remote.remoteId, epRemoteId)
    return {
      ...playInfo,
      resourceId: id,
      episodeId: playInfo.episodeId || epRemoteId,
      localEpisodeId: epId,
      episodes: episodes.map((e) => ({
        id: e.id,
        season: e.season,
        episode: e.episode,
        title: e.title || e.display_label || `第 ${e.episode} 集`,
        positionSec: e.position_sec,
        watchStatus: e.watch_status
      }))
    }
  })

  ipcMain.handle('video-source:external-play', async (_e, sourceId: unknown, itemId: unknown, ep?: unknown) => {
    const sid = reqString(sourceId, 'sourceId', { max: 120 })
    const iid = reqString(itemId, 'itemId', { max: 300 })
    const epId = optString(ep, 'ep', { allowEmpty: true, max: 300 }) || undefined
    const issued = await registry.playbackLoopback(sid, iid, epId)
    const customPlayer = getSettings(getDb()).video_player_path?.trim() || ''
    if (customPlayer && fs.existsSync(customPlayer)) {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(customPlayer, [issued.url], { shell: false, detached: true, stdio: 'ignore' })
        child.once('error', reject)
        child.once('spawn', () => {
          child.unref()
          resolve()
        })
      })
      return { ok: true, url: issued.url, player: customPlayer }
    }
    await shell.openExternal(issued.url)
    return { ok: true, url: issued.url, player: '' }
  })

  ipcMain.handle('video-source:save-progress', (_e, payload: unknown) => {
    const rec = reqRecord(payload, 'payload')
    const resourceId = reqId(rec.resourceId, 'resourceId')
    let episodeId = optId(rec.episodeId, 'episodeId')
    const remoteEpisodeId = optString(rec.remoteEpisodeId, 'remoteEpisodeId', { max: 300 })
    const progressSourceId = optString(rec.sourceId, 'sourceId', { max: 120 })
    const positionSec = optNumber(rec.positionSec, 'positionSec', { min: 0, max: 86_400 * 10, integer: true }) ?? 0
    const durationSec = optNumber(rec.durationSec, 'durationSec', { min: 0, max: 86_400 * 10, integer: true }) ?? 0
    const explicitStatus = optEnum(rec.watchStatus, ['unwatched', 'watching', 'watched', 'dropped'] as const, 'watchStatus')
    const db = getDb()
    const item = getVideo(db, resourceId)
    if (!item || (isHentaiHidden() && item.category === HENTAI_CATEGORY)) {
      throw new Error('该作品在当前范围不可用')
    }
    const now = Date.now()
    if (!episodeId && remoteEpisodeId) {
      const match = db.prepare("SELECT episode_id FROM video_sources WHERE resource_id = ? AND provider = ? COLLATE NOCASE AND external_id = ? AND scope = 'episode' AND episode_id IS NOT NULL LIMIT 1")
        .get(resourceId, progressSourceId || item.remote_source_id, remoteEpisodeId) as { episode_id: string } | undefined
      if (!match && (item.video_type === 'series' || listEpisodes(db, resourceId).length)) throw new Error('未找到已收藏的对应剧集，请重新打开作品后播放')
      episodeId = match?.episode_id
    }
    const autoWatched = durationSec > 0 && positionSec / durationSec >= 0.92
    if (episodeId) {
      const ep = getEpisode(db, episodeId)
      if (!ep || ep.resource_id !== resourceId) throw new Error('单集不存在')
      const nextStatus: WatchStatus =
        explicitStatus ?? (autoWatched ? 'watched' : ep.watch_status === 'watched' ? 'watched' : 'watching')
      updateEpisode(db, episodeId, {
        position_sec: positionSec,
        ...(durationSec > 0 && !ep.duration_sec ? { duration_sec: durationSec } : {}),
        watch_status: nextStatus,
        watched_at: now
      })
      syncSeriesStatus(db, resourceId)
    } else {
      const nextStatus: WatchStatus =
        explicitStatus ?? (autoWatched ? 'watched' : item.watch_status === 'watched' ? 'watched' : 'watching')
      updateVideo(db, resourceId, {
        position_sec: positionSec,
        ...(durationSec > 0 && !item.duration_sec ? { duration_sec: durationSec } : {}),
        watch_status: nextStatus,
        last_watched_at: now
      })
    }
    try {
      recordVideoWatchHistory(db, {
        entryKind: 'library',
        resourceId,
        episodeId: episodeId || undefined,
        positionSec,
        durationSec,
        watchedAt: now
      })
    } catch { /* best-effort */ }
    send('video:progress-changed', resourceId)
    return { ok: true }
  })

  ipcMain.handle('video-source:probe-lines', (_e, sourceId: unknown, urls?: unknown) =>
    registry.probeLines(
      reqString(sourceId, 'sourceId', { max: 120 }),
      optArray(urls, 'urls', { max: 32 })?.map((u) => String(u))
    )
  )

  ipcMain.handle('video-source:discover-mirrors', (_e, sourceId: unknown) =>
    registry.discoverMirrors(reqString(sourceId, 'sourceId', { max: 120 }))
  )

  const remoteImportFetcher = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) =>
    sourceFetch('remote-import', url, {
      headers: init?.headers,
      signal: init?.signal,
      timeoutMs: 30_000
    })

  ipcMain.handle('video-source:smart-import', async (_e, payload: unknown) => {
    const rec = reqRecord(payload, 'payload')
    const input = reqString(rec.input, 'input', { max: 4 * 1024 * 1024 })
    const name = optString(rec.name, 'name', { allowEmpty: true, max: 80 }) || undefined
    const rating = optEnum(rec.contentRating, ['general', 'adult'] as const, 'contentRating')
    const previewSubscription = optBool(rec.previewSubscription, 'previewSubscription') === true
    return executeSmartImport(
      { input, name, contentRating: rating, previewSubscription },
      { registry, isHentaiHidden, fetcher: remoteImportFetcher }
    )
  })

  ipcMain.handle('video-source:preview-subscription', async (_e, payload: unknown) => {
    const rec = reqRecord(payload, 'payload')
    const rating = optEnum(rec.contentRating, ['general', 'adult'] as const, 'contentRating')
    let rawText = optString(rec.jsonText, 'jsonText', { allowEmpty: true, max: 4 * 1024 * 1024 }) ?? ''
    const url = optString(rec.url, 'url', { allowEmpty: true, max: 4096 })
    if (!rawText && url) {
      const safeUrl = validateSubscriptionUrl(url)
      const res = await sourceFetch('tvbox-preview', safeUrl, { timeoutMs: 30_000 })
      if (!res.ok) throw new Error(`拉取订阅失败（HTTP ${res.status}）`)
      rawText = await res.text()
    }
    if (!rawText.trim()) throw new Error('请填写订阅链接或粘贴订阅内容')
    return buildSubscriptionPreview(rawText, { registry, isHentaiHidden }, rating)
  })

  ipcMain.handle('video-source:probe-subscription-sites', async (_e, rawSites: unknown) => {
    const list = reqArray(rawSites, 'sites', { max: 16 })
    const targets = list.map((entry, idx) => {
      const rec = reqRecord(entry, `sites[${idx}]`)
      return {
        id: reqString(rec.id, `sites[${idx}].id`, { max: 120 }),
        name: optString(rec.name, `sites[${idx}].name`, { allowEmpty: true, max: 120 }) || '',
        apiUrl: reqString(rec.apiUrl, `sites[${idx}].apiUrl`, { max: 4096 })
      }
    })
    return Promise.all(targets.map((site) => probeMacCmsSubscriptionSite(site)))
  })

  ipcMain.handle('video-source:import-subscription-sites', async (_e, payload: unknown) => {
    const rec = reqRecord(payload, 'payload')
    const rawSites = reqArray(rec.sites, 'sites', { max: 200 })
    const defaultRating = optEnum(rec.defaultRating, ['general', 'adult'] as const, 'defaultRating')
    const imported = []
    const rejected: Array<{ name: string; reason: string }> = []
    for (let i = 0; i < rawSites.length; i++) {
      const item = reqRecord(rawSites[i], `sites[${i}]`)
      const name = reqString(item.name, `sites[${i}].name`, { max: 120 })
      const apiUrl = reqString(item.apiUrl, `sites[${i}].apiUrl`, { max: 4096 })
      const id = optString(item.id, `sites[${i}].id`, { allowEmpty: true, max: 120 }) || undefined
      const rating =
        optEnum(item.contentRating, ['general', 'adult'] as const, `sites[${i}].contentRating`) ??
        defaultRating ??
        'general'
      const rawCats = optArray(item.categories, `sites[${i}].categories`, { max: 60 })
      const categories = rawCats
        ?.map((c) => {
          const cr = optRecord(c, 'category')
          if (!cr) return null
          const cid = optString(cr.id, 'category.id', { max: 64 })
          const label = optString(cr.label, 'category.label', { max: 80 })
          return cid && label ? { id: cid, label } : null
        })
        .filter((x): x is { id: string; label: string } => Boolean(x))
      try {
        const safeUrl = normalizeMacCmsApiUrl(apiUrl)
        const manifest = buildMacCmsManifest({
          id,
          kind: 'tvbox',
          name,
          apiUrl: safeUrl,
          contentRating: rating,
          categories: categories && categories.length ? categories : undefined
        })
        if (isHentaiHidden() && manifest.contentRating === 'adult') {
          rejected.push({ name, reason: '已按隐私设置跳过成人分级站点' })
          continue
        }
        imported.push(
          registry.savePlugin({
            manifest,
            codeOrConfig: JSON.stringify({ apiUrl: safeUrl })
          })
        )
      } catch (err) {
        rejected.push({ name, reason: err instanceof Error ? err.message : String(err) })
      }
    }
    return { imported, rejected }
  })

  ipcMain.handle('video-source:register-plugin', async (_e, payload: unknown) => {
    const rec = reqRecord(payload, 'payload')
    const code = reqString(rec.code, 'code', { max: 2 * 1024 * 1024 })
    const trimmed = code.trim()
    // 兼容在 JS 插件框里直接粘贴 HGhubX 插件包 JSON 或分享口令
    if (trimmed.startsWith('hghubx://') || trimmed.startsWith('hghubx-src://') || trimmed.startsWith('hghubx-bundle://') || trimmed.startsWith('{')) {
      const smart = await executeSmartImport(
        { input: trimmed },
        { registry, isHentaiHidden, fetcher: remoteImportFetcher }
      )
      if (smart.detectedKind === 'hghubx-plugin' && smart.imported[0]) {
        return smart.imported[0]
      }
      throw new Error('检测到你粘贴的是多站订阅清单而非单文件 JS 插件，请使用「智能导入」标签一键导入')
    }
    const manifest = await inspectJsPluginCode(code)
    if (isHentaiHidden() && manifest.contentRating === 'adult') {
      throw new Error('当前隐私设置已隐藏成人内容，无法启用该视频源')
    }
    return registry.savePlugin({ manifest, codeOrConfig: code, enabled: optBool(rec.enabled, 'enabled') })
  })

  ipcMain.handle('video-source:import-subscription', async (_e, payload: unknown) => {
    const rec = reqRecord(payload, 'payload')
    const kind = optEnum(rec.kind, ['maccms', 'tvbox'] as const, 'kind')
    if (!kind) throw new Error('请选择 MacCMS v10 或 TVBox 订阅类型')
    const rating = optEnum(rec.contentRating, ['general', 'adult'] as const, 'contentRating')

    if (kind === 'maccms') {
      const rawUrl = reqString(rec.url, 'url', { max: 4096 })
      if (/^hghubx(?:-src|-bundle)?:\/\//i.test(rawUrl.trim())) {
        const smart = await executeSmartImport(
          { input: rawUrl, contentRating: rating },
          { registry, isHentaiHidden, fetcher: remoteImportFetcher }
        )
        return { imported: smart.imported, rejected: smart.rejected }
      }
      const apiUrl = normalizeMacCmsApiUrl(rawUrl)
      const name = optString(rec.name, 'name', { allowEmpty: true, max: 80 }) || new URL(apiUrl).hostname
      // 强制探测校验：确认返回的是标准 MacCMS JSON；若实际是多站订阅（如 format=2），自动按订阅解析导入
      const probe = await probeMacCmsEndpoint(apiUrl, remoteImportFetcher)
      if (probe.kind === 'subscription') {
        const parsed = parseTvBoxSubscriptionJson(probe.rawText, rating)
        const imported = []
        const rejected = [...parsed.rejected]
        for (const item of parsed.accepted) {
          if (isHentaiHidden() && item.manifest.contentRating === 'adult') {
            rejected.push({ name: item.manifest.name, reason: '已按隐私设置跳过成人分级站点' })
            continue
          }
          imported.push(
            registry.savePlugin({
              manifest: item.manifest,
              codeOrConfig: JSON.stringify(item.config)
            })
          )
        }
        return { imported, rejected }
      }
      const manifest = buildMacCmsManifest({
        kind: 'maccms',
        name,
        apiUrl,
        contentRating: rating ?? 'general',
        categories: probe.categories
      })
      if (isHentaiHidden() && manifest.contentRating === 'adult') {
        throw new Error('当前隐私设置已隐藏成人内容，无法添加该视频源')
      }
      const saved = registry.savePlugin({
        manifest,
        codeOrConfig: JSON.stringify({ apiUrl })
      })
      return { imported: [saved], rejected: [] as Array<{ name: string; reason: string }> }
    }

    // TVBox / MoonTV / LunaTV subscription (also gracefully accepts hghubx:// links & share codes)
    let rawJson = optString(rec.jsonText, 'jsonText', { allowEmpty: true, max: 4 * 1024 * 1024 }) || ''
    const rawUrl = optString(rec.url, 'url', { allowEmpty: true, max: 4096 }) || ''
    if (!rawJson.trim() && /^hghubx(?:-src|-bundle)?:\/\//i.test(rawUrl.trim())) {
      const smart = await executeSmartImport(
        { input: rawUrl, contentRating: rating },
        { registry, isHentaiHidden, fetcher: remoteImportFetcher }
      )
      return { imported: smart.imported, rejected: smart.rejected }
    }
    if (rawJson.trim() && /^hghubx(?:-src|-bundle)?:\/\//i.test(rawJson.trim())) {
      const smart = await executeSmartImport(
        { input: rawJson, contentRating: rating },
        { registry, isHentaiHidden, fetcher: remoteImportFetcher }
      )
      return { imported: smart.imported, rejected: smart.rejected }
    }
    if (!rawJson.trim()) {
      const subUrl = validateSubscriptionUrl(reqString(rec.url, 'url', { max: 4096 }))
      const res = await remoteImportFetcher(subUrl)
      if (!res.ok) throw new Error(`拉取订阅失败（HTTP ${res.status}）`)
      rawJson = await res.text()
    }
    // 若拉下来的其实是 HGhubX 插件包 JSON，自动交给智能导入处理
    const trimmedBody = rawJson.replace(/^﻿/, '').trim()
    if (trimmedBody.startsWith('{') && trimmedBody.includes('"manifest"') && trimmedBody.includes('"code"')) {
      const smart = await executeSmartImport(
        { input: trimmedBody, contentRating: rating },
        { registry, isHentaiHidden, fetcher: remoteImportFetcher }
      )
      return { imported: smart.imported, rejected: smart.rejected }
    }
    const parsed = parseTvBoxSubscriptionJson(rawJson, rating)
    const imported = []
    const rejected = [...parsed.rejected]
    for (const item of parsed.accepted) {
      if (isHentaiHidden() && item.manifest.contentRating === 'adult') {
        rejected.push({ name: item.manifest.name, reason: '已按隐私设置跳过成人分级站点' })
        continue
      }
      imported.push(
        registry.savePlugin({
          manifest: item.manifest,
          codeOrConfig: JSON.stringify(item.config)
        })
      )
    }
    return { imported, rejected }
  })

  ipcMain.handle('video-source:toggle', (_e, sourceId: unknown, enabled: unknown) =>
    registry.togglePlugin(reqString(sourceId, 'sourceId', { max: 120 }), optBool(enabled, 'enabled') === true)
  )

  ipcMain.handle('video-source:remove', (_e, sourceId: unknown) => {
    const sid = reqString(sourceId, 'sourceId', { max: 120 })
    stopCrawlerV3Run(sid)
    crawlerPreviews.delete(sid)
    clearCrawlerPreviewCache(crawlerCacheDir(), sid)
    void clearSourceSessionCookies(sid).catch(() => { /* best-effort */ })
    return registry.removePlugin(sid)
  })

  ipcMain.handle('video-source:register-crawler', async (_e, payload?: unknown) => {
    const rec = optRecord(payload, 'payload') ?? {}
    let scriptPath = optString(rec.scriptPath, 'scriptPath', { allowEmpty: true, max: 4096 }) || ''
    if (!scriptPath.trim()) {
      const win = getWindow()
      const picked = win
        ? await dialog.showOpenDialog(win, {
            title: '选择外部采集脚本',
            properties: ['openFile'],
            filters: [{ name: '爬虫脚本', extensions: ['py', 'js', 'mjs', 'cjs'] }]
          })
        : await dialog.showOpenDialog({
            title: '选择外部采集脚本',
            properties: ['openFile'],
            filters: [{ name: '爬虫脚本', extensions: ['py', 'js', 'mjs', 'cjs'] }]
          })
      if (picked.canceled || !picked.filePaths[0]) return null
      scriptPath = picked.filePaths[0]
    }
    const header = parseCrawlerV3Header(scriptPath)
    if (isHentaiHidden() && header.contentRating === 'adult') {
      throw new Error('当前隐私设置已隐藏成人内容，无法导入该外部爬虫')
    }
    const manifest = buildCrawlerV3Manifest(header)
    const saved = registry.savePlugin({
      manifest,
      codeOrConfig: JSON.stringify({ scriptPath: header.scriptPath, interpreter: header.interpreter })
    })
    return { ...saved, scriptPath: header.scriptPath }
  })

  ipcMain.handle('video-source:crawler-run', async (_e, payload: unknown) => {
    const rec = reqRecord(payload, 'payload')
    const sourceId = reqString(rec.sourceId, 'sourceId', { max: 120 })
    const db = getDb()
    const row = db
      .prepare("SELECT * FROM video_source_plugins WHERE id = ? AND kind = 'crawler-v3'")
      .get(sourceId) as { id: string; enabled: number; content_rating: string; code_or_config: string } | undefined
    if (!row) throw new Error('找不到指定的外部爬虫源')
    if (!row.enabled) throw new Error('该外部爬虫源已停用，请先启用')
    if (isHentaiHidden() && row.content_rating === 'adult') {
      throw new Error('该视频源在当前隐私设置下不可用')
    }
    const cfg = JSON.parse(row.code_or_config) as { scriptPath: string }
    const proxyUrl = await resolveExternalProxyUrl().catch(() => '')
    const result = await runCrawlerV3({
      db,
      sourceId,
      scriptPath: cfg.scriptPath,
      feed: optString(rec.feed, 'feed', { allowEmpty: true, max: 120 }),
      cursor: optString(rec.cursor, 'cursor', { allowEmpty: true, max: 500 }),
      limit: optNumber(rec.limit, 'limit', { min: 1, max: 200, integer: true }) ?? 20,
      collectToLibrary: optBool(rec.collectToLibrary, 'collectToLibrary') === true,
      category: optString(rec.category, 'category', { allowEmpty: true, max: 80 }),
      collectionName: optString(rec.collectionName, 'collectionName', { allowEmpty: true, max: 80 }),
      tags: optArray(rec.tags, 'tags', { max: 50 })?.map(String),
      proxyUrl: proxyUrl || undefined
    })
    const persisted = mergeCrawlerPreviewCache(crawlerCacheDir(), result)
    crawlerPreviews.set(sourceId, new Map(persisted.items.map((item) => [item.discovery_key, item])))
    const hydratedItems = hydratePreviewCovers(sourceId, persisted.items, row.content_rating === 'adult')
    if (result.collected > 0) send('video:library-changed', sourceId)
    return { ...result, items: hydratedItems, resolved: hydratedItems.length }
  })

  ipcMain.handle('video-source:crawler-previews', (_e, sourceId: unknown) => {
    const sid = reqString(sourceId, 'sourceId', { max: 120 })
    const db = getDb()
    const row = db
      .prepare("SELECT id, content_rating FROM video_source_plugins WHERE id = ? AND kind = 'crawler-v3'")
      .get(sid) as { id: string; content_rating: string } | undefined
    if (!row) return null
    if (isHentaiHidden() && row.content_rating === 'adult') return null
    const cached = loadCrawlerPreviewCache(crawlerCacheDir(), sid)
    if (!cached) return null
    crawlerPreviews.set(sid, new Map(cached.items.map((item) => [item.discovery_key, item])))
    return { ...cached, items: hydratePreviewCovers(sid, cached.items, row.content_rating === 'adult') }
  })

  ipcMain.handle('video-source:crawler-previews-clear', (_e, sourceId: unknown) => {
    const sid = reqString(sourceId, 'sourceId', { max: 120 })
    const row = getDb()
      .prepare("SELECT content_rating FROM video_source_plugins WHERE id = ? AND kind = 'crawler-v3'")
      .get(sid) as { content_rating: string } | undefined
    if (row && isHentaiHidden() && row.content_rating === 'adult') {
      throw new Error('该视频源在当前隐私设置下不可用')
    }
    crawlerPreviews.delete(sid)
    return clearCrawlerPreviewCache(crawlerCacheDir(), sid)
  })

  ipcMain.handle('video-source:crawler-stop', (_e, sourceId: unknown) =>
    stopCrawlerV3Run(reqString(sourceId, 'sourceId', { max: 120 }))
  )

  return {
    registry,
    mediaProxy,
    unifiedDownloads,
    stop: async () => {
      setVideoSourcePosterHook(null)
      await Promise.all([unifiedDownloads.stop(), mediaProxy.stop()])
      crawlerPreviews.clear()
      activeMediaProxy = null
      activeRegistry = null
    }
  }
}
