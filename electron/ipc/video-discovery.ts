import { tr } from '../services/system/language.ts'
import { dialog, app, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import fs from 'node:fs/promises'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { SqlDb } from '../services/storage/schema.ts'
import { getSettings, patchSettings } from '../services/storage/settings-store.ts'
import { getPrivacyPolicy, isAdultVideoSourcesHidden } from '../services/privacy/policy.ts'
import { locateFfmpeg } from '../kinds/video/download/ffmpeg.ts'
import { safeDownloadError } from '../kinds/video/download/transfer.ts'
import { reserveWorkDirectory, safeWorkFolderName } from '../kinds/video/bundle.ts'
import { VIDEO_FALLBACK_CATEGORY } from '../kinds/video/taxonomy.ts'
import { registerVideoContent } from '../kinds/video/registration.ts'
import { persistVideoWorkBundle } from '../kinds/video/local-sync.ts'
import { updateVideo } from '../kinds/video/db.ts'
import type { DiscoveryCatalogue } from '../kinds/video/discovery/catalogue.ts'
import type { DiscoverySelection, DiscoveryMark } from '../../src/types/video-discovery.ts'
import { createDiscoveryBrowser } from '../services/network/discovery-browser.ts'
import { createWebBrowser } from '../services/network/web-browser.ts'
import { createWebBrowserSources } from '../services/network/web-browser-sources.ts'
import { sanitizeSniffHeaders } from '../services/network/web-media-sniffer.ts'
import { normalizeWebUrl } from '../services/network/web-browser-url.ts'
import { isPrivateOrLoopbackHost } from '../services/network/url-policy.ts'
import { isSafeLocalExecutablePath } from '../services/system/safe-dir.ts'
import type { WebBrowserSourceInput, WebStreamDownloadInput } from '../../src/types/web-browser.ts'
import type { VideoDownloadJob } from '../../src/types/video-workflow.ts'
import { onlineFetch, ensureOnlineNetwork, onlineNetworkStatus, probeOnlineNetwork } from '../services/network/online-network.ts'
import { createOnlineSource } from '../kinds/video/discovery/online.ts'
import { DEFAULT_PLAYBACK_SITE, playbackUrl } from '../kinds/video/discovery/playback-sites.ts'
import { optEnum, optId, optRecord, optString, optStringArray, reqId, reqRecord, reqString } from './validate.ts'

export function registerDiscoveryIpc(getWindow: () => BrowserWindow | null, ipcMain: Pick<Electron.IpcMain, 'handle'>, catalogue: DiscoveryCatalogue,
  db: SqlDb, savePoster: (url: string, directory: string, signal?: AbortSignal, referer?: string) => Promise<string>,
  downloadStream?: (input: WebStreamDownloadInput) => Promise<VideoDownloadJob>) {
  const browser = createDiscoveryBrowser(getWindow)
  const webBrowser = createWebBrowser(getWindow), webSources = createWebBrowserSources(db)
  const online = createOnlineSource(catalogue, onlineFetch)
  const assertMain = (event: IpcMainInvokeEvent) => {
    const main = getWindow()
    if (!main || main.isDestroyed() || event.sender !== main.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error('只允许主窗口操作来源目录')
  }
  const reqSel = (selection: unknown): DiscoverySelection => { const r = reqRecord(selection, 'selection'); return { sourceId: reqId(r.sourceId, 'selection.sourceId'), entryId: reqId(r.entryId, 'selection.entryId') } }
  ipcMain.handle('video-discovery:online-network-status', (event, url: string) => { assertMain(event); return onlineNetworkStatus(reqString(url, 'url', { max: 8192 })) })
  ipcMain.handle('video-discovery:online-network-probe', (event, url: string) => { assertMain(event); return probeOnlineNetwork(reqString(url, 'url', { max: 8192 })) })
  ipcMain.handle('video-discovery:online-connect', (event, url: string) => { assertMain(event); return online.connect(reqString(url, 'url', { max: 8192 })) })
  ipcMain.handle('video-discovery:online-refresh', (event, id: string) => { assertMain(event); return online.refresh(reqId(id)) })
  ipcMain.handle('video-discovery:online-next', (event, id: string) => { assertMain(event); return online.next(reqId(id)) })
  ipcMain.handle('video-discovery:online-detail', (event, selection: DiscoverySelection) => { assertMain(event); return online.detail(reqSel(selection)) })
  ipcMain.handle('web-browser:open', async (event, url: string) => { assertMain(event); const safeUrl = reqString(url, 'url', { max: 8192 }); await ensureOnlineNetwork(); return webBrowser.open(safeUrl) })
  ipcMain.handle('web-browser:list', event => { assertMain(event); return webSources.list() })
  ipcMain.handle('web-browser:save', (event, input: WebBrowserSourceInput) => { assertMain(event); return webSources.save(reqRecord(input, 'input') as unknown as WebBrowserSourceInput) })
  ipcMain.handle('web-browser:remove', (event, id: string) => { assertMain(event); webSources.remove(reqId(id)) })
  ipcMain.handle('web-browser:streams', event => { assertMain(event); return webBrowser.getStreams() })
  ipcMain.handle('web-browser:streams-clear', event => { assertMain(event); webBrowser.clearStreams() })
  ipcMain.handle('web-browser:sample-page', event => { assertMain(event); return webBrowser.capturePageSample() })
  const assertSafePublicHttpUrl = (raw: string, label: string): string => {
    const normalized = normalizeWebUrl(raw)
    const parsed = new URL(normalized)
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
      throw new Error(`已拦截指向本机或内网地址的${label}`)
    }
    return normalized
  }
  ipcMain.handle('web-browser:download-stream', async (event, input: WebStreamDownloadInput) => {
    assertMain(event)
    if (!downloadStream) throw new Error('下载服务尚未就绪')
    const rec = reqRecord(input, 'input')
    const safeUrl = assertSafePublicHttpUrl(reqString(rec.url, 'url', { max: 8192 }), '媒体流地址')
    const rawPageUrl = optString(rec.pageUrl, 'pageUrl', { allowEmpty: true, max: 8192 }) || ''
    const safePageUrl = rawPageUrl.trim() ? assertSafePublicHttpUrl(rawPageUrl, '来源页地址') : ''
    const rawCoverUrl = optString(rec.coverUrl, 'coverUrl', { allowEmpty: true, max: 8192 }) || ''
    const safeCoverUrl = rawCoverUrl.trim() ? assertSafePublicHttpUrl(rawCoverUrl, '封面地址') : ''
    const streamId = optString(rec.streamId, 'streamId', { allowEmpty: true, max: 128 }) || ''
    const rawHeaders = optRecord(rec.headers, 'headers') as Record<string, string | string[] | undefined> | undefined
    // 敏感凭证（Cookie / Authorization）与双轨音频地址只从主进程嗅探器内部查表，且强校验 streamId 与 url 一致
    const clientHeaders = sanitizeSniffHeaders(rawHeaders, { allowSensitive: false })
    const trustedStream = webBrowser.getStream(streamId || safeUrl)
    if (trustedStream && trustedStream.url !== safeUrl) {
      throw new Error('嗅探流地址与记录不一致，请刷新页面后重试')
    }
    const trustedHeaders = trustedStream?.headers ?? webBrowser.getStreamHeaders(safeUrl)
    const headers: Record<string, string> = { ...clientHeaders, ...trustedHeaders }
    const rawAudioUrl = trustedStream?.audioUrl || ''
    const safeAudioUrl = rawAudioUrl ? assertSafePublicHttpUrl(rawAudioUrl, '音频轨地址') : undefined
    const requestedCategory = optString(rec.category, 'category', { allowEmpty: true, max: 80 })
    const policy = getPrivacyPolicy(db)
    if (policy.enabled && requestedCategory && policy.rules.video_categories.includes(requestedCategory)) {
      throw new Error('所选类型已隐藏，请重新选择')
    }
    await ensureOnlineNetwork()
    return downloadStream({
      streamId: streamId || undefined,
      url: safeUrl,
      ...(safeAudioUrl ? { audioUrl: safeAudioUrl } : {}),
      title: reqString(rec.title, 'title', { max: 300 }),
      streamType: optEnum(rec.streamType, ['hls', 'dash', 'mp4', 'other'] as const, 'streamType'),
      headers,
      pageUrl: safePageUrl,
      coverUrl: safeCoverUrl,
      category: requestedCategory,
      collectionName: optString(rec.collectionName, 'collectionName', { allowEmpty: true, max: 80 }),
      tags: optStringArray(rec.tags, 'tags', { max: 50, itemMax: 80 }),
      root: optString(rec.root, 'root', { allowEmpty: true, max: 4096 })
    })
  })
  const YTDLP_BIN_RE = process.platform === 'win32' ? /^yt-dlp\.exe$/i : /^yt-dlp$/i
  const validateYtDlp = (file: string): boolean => {
    try {
      if (!isSafeLocalExecutablePath(file, YTDLP_BIN_RE)) return false
      const res = spawnSync(file, ['--version'], { windowsHide: true, encoding: 'utf8', timeout: 4000, maxBuffer: 64 * 1024 })
      return res.status === 0 && /^\d{4}\.\d{2}\.\d{2}/.test((res.stdout || '').trim())
    } catch {
      return false
    }
  }
  const locateYtDlp = (): { available: boolean; path: string; source: 'configured' | 'path' | 'none' } => {
    const configured = String(getSettings(db).yt_dlp_path || '').trim()
    if (configured && validateYtDlp(configured)) {
      return { available: true, path: configured, source: 'configured' }
    }
    try {
      const cmd = process.platform === 'win32' ? 'where' : 'which'
      const probe = spawnSync(cmd, ['yt-dlp'], { windowsHide: true, encoding: 'utf8', timeout: 3000 })
      const hit = (probe.stdout || '')
        .split(/\r?\n/)
        .map(s => s.trim())
        .find(s => s && validateYtDlp(s))
      if (hit) return { available: true, path: hit, source: 'path' }
    } catch { /* ignore */ }
    return { available: false, path: '', source: 'none' }
  }
  let activeYtDlp: ChildProcess | null = null
  let activeYtDlpCanceled = false
  app.once('before-quit', () => {
    if (activeYtDlp && !activeYtDlp.killed) {
      try { activeYtDlp.kill() } catch { /* best-effort */ }
    }
  })
  ipcMain.handle('web-browser:ytdlp-status', event => { assertMain(event); return locateYtDlp() })
  ipcMain.handle('web-browser:ytdlp-cancel', event => {
    assertMain(event)
    if (!activeYtDlp || activeYtDlp.killed) return false
    activeYtDlpCanceled = true
    try { activeYtDlp.kill() } catch { /* best-effort */ }
    return true
  })
  ipcMain.handle('web-browser:pick-ytdlp', async event => {
    assertMain(event)
    const win = getWindow()
    if (!win || win.isDestroyed()) return null
    const picked = await dialog.showOpenDialog(win, {
      title: tr('选择 yt-dlp 可执行文件（yt-dlp.exe）'),
      properties: ['openFile'],
      filters: [{ name: tr('可执行文件'), extensions: ['exe'] }]
    })
    if (picked.canceled || !picked.filePaths[0]) return null
    const file = picked.filePaths[0]
    if (!validateYtDlp(file)) {
      throw new Error('所选文件不是有效的 yt-dlp.exe 程序，请确认版本可执行后重试')
    }
    patchSettings(db, { yt_dlp_path: file })
    return file
  })
  ipcMain.handle('web-browser:ytdlp-download', async (event, rawInput: unknown) => {
    assertMain(event)
    if (activeYtDlp && !activeYtDlp.killed) {
      throw new Error('当前已有 yt-dlp 下载任务正在运行，请等待完成或先取消后再试')
    }
    const rec = reqRecord(rawInput, 'input')
    const safeUrl = assertSafePublicHttpUrl(reqString(rec.url, 'url', { max: 8192 }), '视频网页地址')
    const bin = locateYtDlp()
    if (!bin.available) throw new Error('尚未检测到 yt-dlp；请先点击「指定本机 yt-dlp.exe」配置路径，或将其加入系统 PATH')
    const settings = getSettings(db)
    const category = optString(rec.category, 'category', { allowEmpty: true, max: 80 }) || VIDEO_FALLBACK_CATEGORY
    const policy = getPrivacyPolicy(db)
    if (policy.enabled && policy.rules.video_categories.includes(category)) {
      throw new Error('所选类型已隐藏，请重新选择')
    }
    const collectionName = optString(rec.collectionName, 'collectionName', { allowEmpty: true, max: 80 }) || ''
    const tags = (optStringArray(rec.tags, 'tags', { max: 50, itemMax: 80 }) || []).map(t => t.trim()).filter(Boolean)
    const requestedRoot = optString(rec.root, 'root', { allowEmpty: true, max: 4096 }) || ''
    const rootRaw = (requestedRoot && path.isAbsolute(requestedRoot))
      ? requestedRoot
      : (settings.video_download_root || settings.video_scan_dirs[0] || app.getPath('videos'))
    const root = path.resolve(rootRaw)
    const fallbackTitle = optString(rec.title, 'title', { allowEmpty: true, max: 200 }) || new URL(safeUrl).hostname
    const catPart = safeWorkFolderName(category)
    const grpPart = collectionName ? safeWorkFolderName(collectionName) : ''
    const targetParent = path.join(root, catPart, ...(grpPart ? [grpPart] : []))
    const reserved = reserveWorkDirectory(targetParent, fallbackTitle, createHash('sha1').update(safeUrl).digest('hex').slice(0, 10))
    const workDir = reserved.directory
    mkdirSync(workDir, { recursive: true })
    let ffmpegDir = ''
    try {
      const ff = locateFfmpeg(settings.ffmpeg_path, settings.software_scan_dirs)
      if (ff) ffmpegDir = path.dirname(ff)
    } catch { /* optional */ }
    const beforeFiles = new Set(readdirSync(workDir).map(n => n.toLowerCase()))
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--merge-output-format', 'mp4',
      '-o', path.join(workDir, '%(title).120s.%(ext)s'),
      ...(ffmpegDir ? ['--ffmpeg-location', ffmpegDir] : []),
      '--',
      safeUrl
    ]
    activeYtDlpCanceled = false
    await new Promise<void>((resolve, reject) => {
      const child = spawn(bin.path, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
      activeYtDlp = child
      let stderr = ''
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* best-effort */ }
      }, 600_000)
      child.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000) })
      child.on('error', err => {
        clearTimeout(timer)
        if (activeYtDlp === child) activeYtDlp = null
        reject(new Error('yt-dlp 启动失败：' + safeDownloadError(err)))
      })
      child.on('close', code => {
        clearTimeout(timer)
        if (activeYtDlp === child) activeYtDlp = null
        if (activeYtDlpCanceled) return reject(new Error('已取消 yt-dlp 下载'))
        if (code === 0) return resolve()
        const tail = stderr.trim().split(/\r?\n/).slice(-2).join(' ')
        reject(new Error('yt-dlp 下载失败：' + safeDownloadError(tail || `退出码 ${code ?? '未知'}`)))
      })
    })
    const videoExts = new Set(['.mp4', '.mkv', '.webm', '.mov', '.flv', '.ts'])
    const added = readdirSync(workDir)
      .filter(n => !beforeFiles.has(n.toLowerCase()) && videoExts.has(path.extname(n).toLowerCase()))
      .map(n => path.join(workDir, n))
    const finalFile = added[0] || readdirSync(workDir).filter(n => videoExts.has(path.extname(n).toLowerCase())).map(n => path.join(workDir, n))[0]
    if (!finalFile) throw new Error('yt-dlp 执行完成，但未在目标目录找到输出视频文件')
    const parsedTitle = optString(rec.title, 'title', { allowEmpty: true, max: 200 }) || path.parse(finalFile).name
    const reg = registerVideoContent(db, {
      videoType: 'movie',
      directory: workDir,
      root,
      title: parsedTitle,
      category,
      tags,
      metadataState: 'complete',
      items: [{ title: parsedTitle, order: 1, number: 1, season: 0, files: [{ path: finalFile, size: statSync(finalFile).size }] }]
    })
    if (collectionName) updateVideo(db, reg.resourceId, { collection_name: collectionName })
    try { persistVideoWorkBundle(db, reg.resourceId, workDir) } catch { /* best-effort */ }
    const main = getWindow()
    if (main && !main.isDestroyed()) main.webContents.send('video:library-changed', reg.resourceId)
    return { ok: true, filePath: finalFile, title: parsedTitle, message: `已通过 yt-dlp 下载并入库：${parsedTitle}` }
  })
  ipcMain.handle('video-discovery:sources', event => {
    assertMain(event)
    if (isAdultVideoSourcesHidden(getPrivacyPolicy(db))) return []
    return catalogue.sources()
  })
  ipcMain.handle('video-discovery:entries', (event, sourceId: string) => {
    assertMain(event)
    if (isAdultVideoSourcesHidden(getPrivacyPolicy(db))) return []
    return catalogue.entries(reqId(sourceId, 'sourceId'))
  })
  const pending = new Map<string, Promise<string>>()
  let artworkQueue = Promise.resolve('')
  ipcMain.handle('video-discovery:artwork', (event, selection: DiscoverySelection) => {
    assertMain(event)
    if (isAdultVideoSourcesHidden(getPrivacyPolicy(db))) return ''
    selection = reqSel(selection); const entry = catalogue.entry(selection.sourceId, selection.entryId).entry
    const url = entry.coverUrl
    if (!url) return ''
    const key = createHash('sha256').update(url).digest('hex')
    // Give the renderer a catalogue identity. The protocol rechecks it on each read.
    const poster = 'baoyi://poster/?' + new URLSearchParams({source: selection.sourceId, entry: selection.entryId})
    const cached = db.prepare('SELECT path FROM video_discovery_artwork WHERE url_hash=?').get(key) as { path: string } | undefined
    if (cached && existsSync(cached.path)) return poster
    if (pending.has(key)) return pending.get(key)!.then(file => file ? poster : '')
    const request = artworkQueue.then(async () => {
      const file = await savePoster(url, '', undefined, entry.pageUrl)
      db.prepare('INSERT OR REPLACE INTO video_discovery_artwork(url_hash,path) VALUES (?,?)').run(key, file)
      return file
    }).catch(() => '')
    artworkQueue = request; pending.set(key, request)
    void request.then(() => { const timer = setTimeout(() => pending.delete(key), 60000); timer.unref() })
    return request.then(file => file ? poster : '')
  })
  ipcMain.handle('video-discovery:import', async event => {
    assertMain(event)
    const picked = await dialog.showOpenDialog(getWindow()!, { title: tr("导入视频来源目录"), properties: ['openFile'], filters: [{ name: tr("视频来源目录"), extensions: ['json'] }] })
    if (picked.canceled || !picked.filePaths[0]) return null
    const stat = await fs.stat(picked.filePaths[0])
    if (!stat.isFile() || stat.size > 5 * 1024 * 1024) throw new Error('来源目录必须是 5 MB 以内的 JSON 文件')
    return catalogue.importSource(await fs.readFile(picked.filePaths[0], 'utf8'))
  })
  ipcMain.handle('video-discovery:export', async (event, sourceId: string) => {
    assertMain(event); const value = catalogue.get(reqId(sourceId, 'sourceId'))
    const picked = await dialog.showSaveDialog(getWindow()!, { title: tr("导出来源目录"), defaultPath: value.id + '.json', filters: [{ name: 'JSON', extensions: ['json'] }] })
    if (picked.canceled || !picked.filePath) return false
    await fs.writeFile(picked.filePath, JSON.stringify(value, null, 2), 'utf8'); return true
  })
  ipcMain.handle('video-discovery:remove', (event, sourceId: string) => { assertMain(event); catalogue.remove(reqId(sourceId, 'sourceId')) })
  ipcMain.handle('video-discovery:mark', (event, selection: DiscoverySelection, patch: Partial<DiscoveryMark>) => { assertMain(event); const sel = reqSel(selection); return catalogue.mark(sel.sourceId, sel.entryId, reqRecord(patch, 'patch') as Partial<DiscoveryMark>) })
  ipcMain.handle('video-discovery:open', async (event, sourceId: string, entryId?: string, mode?: 'page' | 'play') => {
    assertMain(event)
    if (isAdultVideoSourcesHidden(getPrivacyPolicy(db))) throw new Error('该来源在当前隐私保护范围内不可用')
    if (mode && !['page', 'play'].includes(mode)) throw new Error('打开方式无效')
    await ensureOnlineNetwork()
    browser.open(catalogue.get(reqId(sourceId, 'sourceId')), optId(entryId, 'entryId'), mode)
  })
  // 资料站没有可内播文件时，按番号去播放站搜索页，用通用浏览窗口打开。
  ipcMain.handle('video-discovery:external-play', async (event, selection: DiscoverySelection, siteId?: string) => {
    assertMain(event)
    if (isAdultVideoSourcesHidden(getPrivacyPolicy(db))) throw new Error('该来源在当前隐私保护范围内不可用')
    selection = reqSel(selection); const entry = catalogue.entry(selection.sourceId, selection.entryId).entry
    const url = playbackUrl(optString(siteId, 'siteId', { max: 64 }) || DEFAULT_PLAYBACK_SITE, entry.code)
    if (!url) throw new Error('这部作品没有番号，无法定位在线播放来源')
    await ensureOnlineNetwork()
    return webBrowser.open(url)
  })
}
