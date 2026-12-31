import { tr } from '../services/system/language.ts'
import { app, dialog, shell, type BrowserWindow } from 'electron'
import path from 'node:path'
import type { mainWindowIpc } from './main-window.ts'
import { videoEpisodePatch, videoPatch, videoQuery, videoRemovalRequest, optBool, optEnum, optNumber, optRecord, optString, optStringArray, reqArray, reqBool, reqEnum, reqId, reqRecord, reqString, reqStringArray } from './validate.ts'
import { assertLibraryIdle } from './library-backup.ts'
import { getDb, postersDir, vaultDir } from '../services/storage/database'
import { getSettings } from '../services/storage/settings-store.ts'
import { assertResourceVisible, getPrivacyPolicy, isAdultVideoSourcesHidden, isModuleHidden, isResourceVisible } from '../services/privacy/policy.ts'
import { getEpisode } from '../kinds/video/db.ts'
import { LanMediaServer, type LanWatchConfigureInput } from '../services/network/lan-media-server.ts'
import type { Episode, VideoItem, VideoQuery } from '../../src/types'
import type { VideoTaxonomyEdit } from '../../src/types/video-taxonomy'
import { videoTaxonomy, editVideoTaxonomy } from '../kinds/video/taxonomy-settings.ts'
import { previewVideoRemoval, applyVideoRemoval, bulkUpdateVideos } from '../kinds/video/management.ts'
import { readLocalVideoBundle } from '../kinds/video/local-files.ts'
import { POSTER_EXTS } from '../kinds/video/posters'
import { proxyVideoSourceCoverUrl } from './video-sources.ts'
import {
  cancelVideoScan,
  clearVideoHistory,
  clearVideoPoster,
  fetchVideoPoster,
  getVideoItem,
  importVideoBundle,
  listVideoEpisodes,
  listVideoHistory,
  listVideoItems,
  playVideo,
  playVideoEpisode,
  reidentifyVideo,
  removeVideo,
  removeVideoHistory,
  renumberVideoEpisodes,
  restoreVideoScraped,
  revealSubtitle,
  revealVideo,
  scanVideos,
  scrapeVideoEpisode,
  searchVideoSource,
  setVideoEpisodeArtwork,
  setVideoPoster,
  updateVideoEpisode,
  updateVideoItem,
  useVideoEpisodeArtwork,
  videoCountsOf,
  videoScanReadiness
} from '../kinds/video/service'

type MainIpc = ReturnType<typeof mainWindowIpc>

export function registerVideoCoreIpc(
  getWindow: () => BrowserWindow | null,
  ipcMain: MainIpc,
  send: (channel: string, payload: unknown) => void
): { stop: () => Promise<unknown>; refreshPrivacy: () => void } {
  const lanServer = new LanMediaServer({
    getDb,
    getSettings,
    notifyLibraryChanged: (id) => send('video:library-changed', id)
  })
  const parseLanInput = (raw: unknown): LanWatchConfigureInput => {
    const rec = optRecord(raw, 'options') ?? {}
    return {
      selectedIp: optString(rec.selectedIp, 'selectedIp', { allowEmpty: true, max: 64, trim: true }),
      allowHentai: optBool(rec.allowHentai, 'allowHentai'),
      pin: optString(rec.pin, 'pin', { allowEmpty: true, max: 16, trim: true }),
      rotateToken: optBool(rec.rotateToken, 'rotateToken')
    }
  }
  ipcMain.handle('video:lan-watch:status', () => lanServer.status())
  ipcMain.handle('video:lan-watch:start', (_e, options?: unknown) => lanServer.start(parseLanInput(options)))
  ipcMain.handle('video:lan-watch:configure', (_e, options: unknown) => lanServer.configure(parseLanInput(reqRecord(options, 'options'))))
  ipcMain.handle('video:lan-watch:stop', () => lanServer.stop())
  const requireVisibleVideo = (id: string) => {
    const db = getDb()
    assertResourceVisible(db, getPrivacyPolicy(db), id)
  }
  const requireVisibleEpisode = (episodeId: string) => {
    const db = getDb()
    const ep = getEpisode(db, episodeId)
    if (ep) assertResourceVisible(db, getPrivacyPolicy(db), ep.resource_id)
  }
  ipcMain.handle('video:taxonomy', (_event, scope: boolean | 'video' | 'audio' | 'hentai') => {
    const safe = typeof scope === 'boolean' ? reqBool(scope,'scope') : reqEnum(scope,['video','audio','hentai'] as const,'scope')
    const policy = getPrivacyPolicy(getDb())
    if (isModuleHidden(policy, 'video') || ((safe === true || safe === 'hentai') && policy.enabled && (policy.rules.video_categories.includes('里番') || policy.rules.hide_adult_video_sources))) {
      throw new Error('此类型已隐藏，请先在设置中恢复显示')
    }
    return videoTaxonomy(getDb(),safe)
  })
  ipcMain.handle('video:edit-taxonomy', (_event, edit: VideoTaxonomyEdit) => {
    const value = reqRecord(edit,'edit')
    const safe = {hentai:reqBool(value.hentai,'hentai'),scope:value.scope === undefined ? undefined : reqEnum(value.scope,['video','audio','hentai'] as const,'scope'),field:reqEnum(value.field,['groups','tags'] as const,'field'),from:value.from === null ? null : reqString(value.from,'from',{max:80,allowEmpty:true}),to:value.to === null ? null : reqString(value.to,'to',{max:80}),ids:optStringArray(value.ids,'ids',{max:500})}
    const policy = getPrivacyPolicy(getDb())
    if (isModuleHidden(policy, 'video') || ((safe.hentai || safe.scope === 'hentai') && policy.enabled && (policy.rules.video_categories.includes('里番') || policy.rules.hide_adult_video_sources))) {
      throw new Error('此类型已隐藏，请先在设置中恢复显示')
    }
    const count = editVideoTaxonomy(getDb(), safe)
    send('video:library-changed', undefined)
    return count
  })
  ipcMain.handle('video:list', (_e, query: VideoQuery = {}) =>
    listVideoItems(videoQuery(query))
  )
  ipcMain.handle('video:get', (_e, id: string) => {
    const safeId = reqId(id)
    const db = getDb()
    if (!isResourceVisible(db, getPrivacyPolicy(db), safeId)) return null
    return getVideoItem(safeId)
  })
  ipcMain.handle('video:update', (_e, id: string, patch: Partial<VideoItem>) => {
    const safeId = reqId(id)
    requireVisibleVideo(safeId)
    return updateVideoItem(safeId, videoPatch(patch))
  })
  ipcMain.handle('video:restore-scraped', (_e, id: string, fields: string[] = []) => {
    const safeId = reqId(id)
    requireVisibleVideo(safeId)
    return restoreVideoScraped(safeId, optStringArray(fields, 'fields', { max: 100 }) ?? [])
  })
  ipcMain.handle('video:remove', async (_e, id: string) => {
    const safeId = reqId(id)
    requireVisibleVideo(safeId)
    await removeVideo(safeId)
    send('video:library-changed', safeId)
  })
  ipcMain.handle('video:counts', (_e, query?: VideoQuery) => videoCountsOf(videoQuery(query)))
  ipcMain.handle('video:reveal', (_e, id: string) => {
    const safeId = reqId(id)
    requireVisibleVideo(safeId)
    return revealVideo(safeId)
  })
  ipcMain.handle('video:reveal-subtitle', (_e, id: string, target: string) => {
    const safeId = reqId(id)
    requireVisibleVideo(safeId)
    return revealSubtitle(safeId, reqString(target, 'target', { max: 4096 }))
  })
  ipcMain.handle('video:play', (_e, id: string) => {
    const safeId = reqId(id)
    requireVisibleVideo(safeId)
    return playVideo(safeId)
  })
  ipcMain.handle('video:play-episode', (_e, episodeId: string) => {
    const safeEpisodeId = reqId(episodeId, 'episodeId')
    requireVisibleEpisode(safeEpisodeId)
    return playVideoEpisode(safeEpisodeId)
  })
  ipcMain.handle('video:history-list', (_e, scope?: unknown, limit?: unknown) =>
    listVideoHistory(
      optEnum(scope, ['all', 'library', 'discover'] as const, 'scope') ?? 'all',
      optNumber(limit, 'limit', { min: 1, max: 500, integer: true }) ?? 200
    ).map((row) => ({
      ...row,
      cover_url:
        row.cover_url && /^https?:\/\//i.test(row.cover_url)
          ? proxyVideoSourceCoverUrl(row.cover_url, row.source_id || undefined, row.content_rating)
          : row.cover_url
    }))
  )
  ipcMain.handle('video:history-remove', (_e, id: unknown) =>
    removeVideoHistory(reqId(id, 'id'))
  )
  ipcMain.handle('video:history-clear', (_e, scope?: unknown) =>
    clearVideoHistory(optEnum(scope, ['all', 'library', 'discover'] as const, 'scope') ?? 'all')
  )
  ipcMain.handle('video:readiness', (_e, forAgent?: boolean) =>
    videoScanReadiness(optBool(forAgent, 'forAgent') === true)
  )
  ipcMain.handle('video:scan', (_e, dirs: string[]) =>
    scanVideos(reqStringArray(dirs, 'dirs', { min: 1, max: 500 }), (p) => send('video:progress', p))
  )
  ipcMain.on('video:cancel', () => cancelVideoScan())
  ipcMain.handle('video:reidentify', (_e, id: string, forceHentai: boolean = false) => {
    const safeId = reqId(id)
    requireVisibleVideo(safeId)
    return reidentifyVideo(safeId, optBool(forceHentai, 'forceHentai') ?? false, (p) => send('video:progress', p))
  })

  ipcMain.handle('video:pick-dirs', async () => {
    const win = getWindow()
    if (!win) return []
    const result = await dialog.showOpenDialog(win, {
      title: tr("选择影视目录（可多选）"),
      properties: ['openDirectory', 'multiSelections']
    })
    return result.canceled ? [] : result.filePaths
  })

  ipcMain.handle('video:episodes', (_e, id: string) => {
    const safeId = reqId(id)
    const db = getDb()
    if (!isResourceVisible(db, getPrivacyPolicy(db), safeId)) return []
    return listVideoEpisodes(safeId)
  })
  ipcMain.handle('video:source-search', (_e, query: string) =>
    searchVideoSource(reqString(query, 'query', { max: 512 }))
  )
  ipcMain.handle('video:bind-source', async (_e, resourceId: unknown, input: unknown) => {
    const id = reqId(resourceId, 'resourceId'), binding = videoSourceBinding(input)
    const registry = getActiveVideoSourceRegistry()
    if (!registry) throw new Error('来源尚未就绪，请稍后重试')
    const db = getDb(), policy = getPrivacyPolicy(db)
    assertResourceVisible(db, policy, id)
    if (isAdultVideoSourcesHidden(policy) && registry.getManifest(binding.sourceId).contentRating === 'adult') {
      throw new Error('该来源在当前隐私保护范围内不可用')
    }
    await refreshSourceDetail(getDb(), registry, id, '', binding)
    const afterBind = getVideoItem(id)
    if (afterBind && !afterBind.poster_path && (afterBind.poster_source || afterBind.remote_cover_url)) {
      try { await fetchVideoPoster(id) } catch { /* best-effort */ }
    }
    send('video:library-changed', id)
  })
  ipcMain.handle('video:episode-scrape', async (_e, resourceId: string, episodeId?: string) => {
    const safeId = reqId(resourceId, 'resourceId')
    const result = await scrapeVideoEpisode(
      safeId,
      optId(episodeId, 'episodeId') || '',
      getActiveVideoSourceRegistry()
    )
    const afterScrape = getVideoItem(safeId)
    if (afterScrape && !afterScrape.poster_path && (afterScrape.poster_source || afterScrape.remote_cover_url)) {
      try { await fetchVideoPoster(safeId) } catch { /* best-effort */ }
    }
    send('video:library-changed', safeId)
    return result
  })
  ipcMain.handle('video:episode-artwork', async (_e, episodeId: string, role: 'poster' | 'thumbnail') => {
    const safeEpisodeId = reqId(episodeId, 'episodeId')
    const safeRole = reqEnum(role, ['poster', 'thumbnail'] as const, 'role')
    const win = getWindow()
    if (!win || win.isDestroyed()) return null
    const picked = await dialog.showOpenDialog(win, {
      title: safeRole === 'poster' ? tr("选择单集封面") : tr("选择单集预览图"),
      properties: ['openFile'],
      filters: [{ name: tr("图片"), extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
    })
    if (picked.canceled || !picked.filePaths[0]) return null
    return setVideoEpisodeArtwork(safeEpisodeId, picked.filePaths[0], safeRole)
  })
  ipcMain.handle('video:renumber-episodes', (_e, id: string, changes: Array<{ episodeId: string; season: number; number: number }>) => {
    const safeId = reqId(id)
    const result = renumberVideoEpisodes(safeId, reqArray(changes, 'changes', { max: 5000 }))
    if (result.ok) send('video:library-changed', safeId)
    return result
  })
  ipcMain.handle('video:use-episode-artwork', (_e, id: string, episodeId: string, role: 'poster' | 'thumbnail') => {
    const safeId = reqId(id)
    const result = useVideoEpisodeArtwork(
      safeId,
      reqId(episodeId, 'episodeId'),
      reqEnum(role, ['poster', 'thumbnail'] as const, 'role')
    )
    if (result.ok) send('video:library-changed', safeId)
    return result
  })
  ipcMain.handle('video:removal-preview', (_e, input) =>
    previewVideoRemoval(getDb(), videoRemovalRequest(input))
  )
  ipcMain.handle('video:removal-apply', async (_e, preview) => {
    assertLibraryIdle()
    const raw = reqRecord(preview, 'preview')
    const safe = { request: videoRemovalRequest(raw.request), fingerprint: reqId(raw.fingerprint, 'fingerprint') }
    for (const id of safe.request.resourceIds) requireVisibleVideo(id)
    const safePath = (name: Parameters<typeof app.getPath>[0]) => { try { return app.getPath(name) } catch { return '' } }
    const internalSubdirs = [
      'posters', 'covers', 'icons', 'cache', 'library-snapshots', 'recovery',
      'hermes', 'save-backups', 'archive-assistant', 'comic-logs',
      'Partitions', 'Cache', 'Code Cache', 'GPUCache', 'Local Storage', 'Session Storage', 'Network',
      'baoyi.db', 'baoyi.db-wal', 'baoyi.db-shm', 'bootstrap.json', 'pica-auth.bin', 'window-state.json'
    ]
    const dataBases = [safePath('userData'), vaultDir()].filter(Boolean)
    const protectedRoots = [
      ...dataBases.flatMap((base) => internalSubdirs.map((sub) => path.join(base, sub))),
      ...(app.isPackaged ? [app.getAppPath(), path.dirname(safePath('exe') || '')] : []),
      ...(process.platform === 'win32'
        ? [
            process.env.SystemRoot || 'C:\\Windows',
            process.env.ProgramFiles || 'C:\\Program Files',
            process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
            process.env.ProgramData || 'C:\\ProgramData'
          ]
        : [])
    ].filter(Boolean)
    const result = await applyVideoRemoval(getDb(), safe, (file) => shell.trashItem(file), protectedRoots)
    send('video:library-changed', safe.request?.resourceIds?.[0])
    return result
  })
  ipcMain.handle('video:bulk-update', (_e, ids: string[], patch) => {
    const safeIds = reqStringArray(ids, 'ids', { min: 1, max: 5000 })
    const value=reqRecord(patch,'patch')
    const safe={category:optString(value.category,'category',{max:80}),collection:optString(value.collection,'collection',{max:80,allowEmpty:true}),addTags:optStringArray(value.addTags,'addTags',{max:30}),removeTags:optStringArray(value.removeTags,'removeTags',{max:30})}
    const db = getDb(), policy = getPrivacyPolicy(db)
    if (policy.enabled && ((safe.category && policy.rules.video_categories.includes(safe.category)) || (safe.collection && policy.rules.video_collections.includes(safe.collection)))) {
      throw new Error('目标分类或分组处于隐私隐藏范围内，请重新选择')
    }
    for (const id of safeIds) assertResourceVisible(db, policy, id)
    const result = bulkUpdateVideos(db, safeIds, safe)
    send('video:library-changed', safeIds[0])
    return result
  })
  ipcMain.handle('video:import-bundle', async () => {
    const win = getWindow()
    if (!win) return null
    const result = await dialog.showOpenDialog(win, {
      title: tr("导入视频目录（支持本地视频或抱一资源包）"),
      properties: ['openDirectory']
    })
    if (result.canceled || !result.filePaths[0]) return null
    const directory = result.filePaths[0]
    if (readLocalVideoBundle(directory)) return importVideoBundle(directory, true)
    const scanResult = await scanVideos([directory], (p) => send('video:progress', p), true)
    return {
      resourceId: scanResult.entries?.find((e) => e.resourceId)?.resourceId || '',
      bundleId: '',
      created: false,
      itemsAdded: scanResult.episodes,
      filesAdded: 0,
      scanResult
    }
  })

  ipcMain.handle('video:update-episode', (_e, episodeId: string, patch: Partial<Episode>) => {
    const safeEpisodeId = reqId(episodeId, 'episodeId')
    requireVisibleEpisode(safeEpisodeId)
    const episode = updateVideoEpisode(safeEpisodeId, videoEpisodePatch(patch))
    return { episode, item: episode ? getVideoItem(episode.resource_id) : null }
  })

  ipcMain.handle('video:fetch-poster', async (_e, id: string) => {
    const safeId = reqId(id)
    requireVisibleVideo(safeId)
    const outcome = await fetchVideoPoster(safeId)
    return { ok: outcome.ok, message: outcome.message, item: outcome.ok ? getVideoItem(safeId) : null }
  })

  ipcMain.handle('video:pick-poster', async (_e, id: string) => {
    const safeId = reqId(id)
    requireVisibleVideo(safeId)
    const win = getWindow()
    if (!win || win.isDestroyed()) return null
    const result = await dialog.showOpenDialog(win, {
      title: getVideoItem(safeId)?.media_kind === 'audio' ? tr("选择音频封面（方形效果最好）") : tr("选择海报图（竖版 2:3 效果最好）"),
      properties: ['openFile'],
      filters: [{ name: tr("图片"), extensions: POSTER_EXTS.map((e) => e.slice(1)) }]
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const outcome = setVideoPoster(safeId, result.filePaths[0])
    return { ...outcome, item: outcome.ok ? getVideoItem(safeId) : null }
  })

  ipcMain.handle('video:clear-poster', (_e, id: string) => {
    const safeId = reqId(id)
    requireVisibleVideo(safeId)
    return clearVideoPoster(safeId)
  })
  ipcMain.handle('video:normalize-bundles-preview', (_e, ids?: string[]) => {
    const safeIds = optStringArray(ids, 'ids', { max: 5000 })
    return previewVideoBundleNormalization(getDb(), safeIds)
  })
  ipcMain.handle('video:normalize-bundles-apply', async (_e, ids?: string[]) => {
    const safeIds = optStringArray(ids, 'ids', { max: 5000 })
    const result = await applyVideoBundleNormalization(getDb(), safeIds)
    send('video:library-changed', safeIds?.[0] || '')
    return result
  })
  ipcMain.handle('video:capture-local-covers', async (_e, ids: string[]) => {
    const safeIds = reqStringArray(ids, 'ids', { min: 1, max: 500 })
    const s = getSettings(getDb())
    const result = await captureLocalVideoCovers(getDb(), safeIds, { file: s.ffmpeg_path || '', roots: s.software_scan_dirs || [] }, postersDir())
    if (result.captured > 0) send('video:library-changed', safeIds[0])
    return result
  })
  return { stop: () => lanServer.stop(), refreshPrivacy: () => lanServer.refreshPrivacy() }
}
import { getActiveVideoSourceRegistry } from './video-sources.ts'
import { videoSourceBinding, optId } from './validate.ts'
import { refreshSourceDetail } from '../kinds/video/sources/library-detail.ts'
import {
  applyVideoBundleNormalization,
  captureLocalVideoCovers,
  previewVideoBundleNormalization
} from '../kinds/video/normalize-bundles.ts'
