import { tr, setNativeLanguage } from '../services/system/language.ts'
import { app, clipboard, dialog, nativeTheme, shell, type BrowserWindow } from 'electron'
import { validateLanguageSetting } from './validate.ts'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { IpcActivity, mainWindowIpc } from './main-window.ts'
import { optBool, optEnum, optNumber, optRecord, optString, optStringArray, reqArray, reqEnum, reqId, reqNumber, reqRecord, reqString, reqStringArray } from './validate.ts'
import { mergeCloudflarePool, mergeJmApiHosts, parseCustomIps, refreshBuiltinNetworkPool } from '../services/network/builtin-pool-updater.ts'
import { ArchiveLibrary } from '../archive/library.ts'
import type { AIConfig, AppSettings, Category, IdentifyLogQuery, SearchConfig, TaskRecord, TmdbConfig } from '../../src/types'
import { assertLibraryIdle } from './library-backup.ts'
import { stopServices } from '../services/system/lifecycle.ts'
import { removeProfileEntry } from '../services/storage/reset-files.ts'
import { cancelAi, completeWithAi, listModels, testConnection } from '../kinds/software/aiService'
import { clearIdentifyLogs, listIdentifyLogs, listIdentifyReports } from '../services/storage/identify-records.ts'
import { exportSoftwareList } from '../kinds/software/db.ts'
import {
  createTag,
  listCategories,
  listTags,
  mergeTags,
  moveCategory,
  removeCategory,
  removeTag,
  renameTag,
  upsertCategory
} from '../services/taxonomy/taxonomy-store.ts'
import { dataStats, getDb, resetData, resolveSaveBackupRoot, vaultDir } from '../services/storage/database'
import { ALL_APP_MODULES, getSettings, patchSettings } from '../services/storage/settings-store.ts'
import { buildPrivacyPolicy, getPrivacyPolicy, isAdultVideoSourcesHidden, isOnlineComicsHidden } from '../services/privacy/policy.ts'
import { clearTaskRecords, listTaskRecords, saveTaskRecord } from '../services/storage/task-records.ts'
import { isPortable } from '../services/storage/portable'
import { clearTmdbCache, testTmdb } from '../kinds/video/tmdb'
import { clearSearchCache, testSearch } from '../services/network/searchService'
import { clearImageThumbnailCache } from '../kinds/image/protocol.ts'
import { validateDownloadRoot } from '../kinds/image/download-target.ts'
import { validateGameOrganizeRoot } from '../kinds/game/organize.ts'
import {
  getHanimeNetworkStatus,
  getHanimeSession,
  isImageHostsEnabled,
  normalizeProxyRules,
  openHanimeVerification,
  reapplyImageProxy,
  reapplyProxy,
  resolveImageProxyFor,
  resolveProxyFor,
  setBuiltinCloudflarePool,
  setHanimeHostsEnabled,
  setImageHostsEnabled
} from '../services/network/proxy'
import { createHanimeBrowser } from '../services/hanime/hanime-browser.ts'
import { ensureOnlineNetwork } from '../services/network/online-network.ts'
import { parseProxyInput } from '../services/network/proxy-rules.ts'
import { closeArchiveAssistant } from './archive.ts'
import { closeVideoPreview } from './video-preview.ts'
import { reopenComicIngest, stopComicIngest } from './comic-ingest.ts'

type MainIpc = ReturnType<typeof mainWindowIpc>

export interface SystemIpcDeps {
  activity: IpcActivity
  send: (channel: string, payload: unknown) => void
  resetVideoHistory: () => void
  imageSource: { stop: () => Promise<void> | void; reset: (all: boolean) => void }
  resetComic: (all: boolean) => Promise<void>
  refreshLanPrivacy: () => void
}

export function registerSystemIpc(
  getWindow: () => BrowserWindow | null,
  ipcMain: MainIpc,
  deps: SystemIpcDeps
): void {
  const { activity, send, resetVideoHistory, imageSource, resetComic } = deps
  const hanimeBrowser = createHanimeBrowser({
    getSession: getHanimeSession,
    getMainWindow: getWindow,
    isHidden: () => isAdultVideoSourcesHidden(getPrivacyPolicy(getDb()))
  })

  ipcMain.handle('hanime-browser:open', async (_event, url?: string) => {
    url = optString(url, 'url', { max: 8192 })
    await reapplyProxy(getSettings(getDb()).proxy)
    return hanimeBrowser.open(url)
  })

  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    dataDirectory: app.getPath('userData'),
    portable: isPortable()
  }))

  ipcMain.handle('app:stat-paths', async (_e, paths: string[]) => {
    const safePaths = reqStringArray(paths, 'paths', { min: 1, max: 500 })
    return Promise.all(
      safePaths.map(async (p) => {
        if (!path.isAbsolute(p)) return { path: p, kind: 'missing' as const }
        try {
          const st = await fs.lstat(p)
          if (st.isSymbolicLink()) return { path: p, kind: 'symlink' as const }
          if (st.isDirectory()) return { path: p, kind: 'directory' as const }
          if (st.isFile()) return { path: p, kind: 'file' as const }
          return { path: p, kind: 'missing' as const }
        } catch {
          return { path: p, kind: 'missing' as const }
        }
      })
    )
  })

  ipcMain.handle('app:copy', (_e, text: string) => {
    clipboard.writeText(reqString(text, 'text', { allowEmpty: true, max: 1_000_000 }))
  })

  ipcMain.handle('app:global-search', (_e, query?: string, kinds?: string[], limit?: number) => {
    const safeQuery = optString(query, 'query', { allowEmpty: true, max: 300 }) ?? ''
    const safeKinds = optStringArray(kinds, 'kinds', { max: 16 })
    const safeLimit = optNumber(limit, 'limit', { min: 1, max: 60, integer: true }) ?? 24
    const db = getDb()
    const library = new ArchiveLibrary({
      db,
      hideHentai: () => getSettings(db).hide_hentai === true,
      assets: path.join(app.getAppPath(), 'dist/pdfjs')
    })
    return library.search({ query: safeQuery, kinds: safeKinds, limit: safeLimit }).items
  })

  ipcMain.handle('app:open-url', async (_event, value: string) => {
    const raw = reqString(value, 'url', { max: 8192, trim: true })
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      throw new Error('外部链接格式不正确，请确认以 http:// 或 https:// 开头')
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅支持打开 HTTP 或 HTTPS 链接')
    await shell.openExternal(url.href)
  })

  ipcMain.on('win:minimize', () => getWindow()?.minimize())
  ipcMain.on('win:toggle-maximize', () => {
    const win = getWindow()
    if (!win) return
    win.isMaximized() ? win.unmaximize() : win.maximize()
  })
  ipcMain.on('win:close', () => getWindow()?.close())
  ipcMain.handle('win:is-maximized', () => getWindow()?.isMaximized() ?? false)

  ipcMain.handle('tasks:list', () => listTaskRecords(getDb()))
  ipcMain.handle('tasks:save', (_e, task: TaskRecord) => {
    saveTaskRecord(getDb(), reqRecord(task, 'task') as any)
    return true
  })
  ipcMain.handle('tasks:clear', (_e, ids?: string[]) => {
    clearTaskRecords(getDb(), optStringArray(ids, 'ids', { max: 5000 }))
    return true
  })

  ipcMain.handle('categories:list', (_e, kind?: string) =>
    listCategories(getDb(), optString(kind, 'kind', { max: 64 }))
  )
  ipcMain.handle('categories:upsert', (_e, category: Category, kind?: string) => {
    const raw = reqRecord(category, 'category') as unknown as Category
    if ('show_in_all' in raw && raw.show_in_all !== undefined) {
      raw.show_in_all = optBool(raw.show_in_all, 'category.show_in_all')
    }
    return upsertCategory(
      getDb(),
      raw,
      optString(kind, 'kind', { max: 64 })
    )
  })
  ipcMain.handle('categories:remove', (_e, id: string) => removeCategory(getDb(), reqId(id)))
  ipcMain.handle('categories:move', (_e, id: string, delta: number) =>
    moveCategory(getDb(), reqId(id), reqNumber(delta, 'delta', { min: -1000, max: 1000, integer: true }))
  )

  ipcMain.handle('tags:list', (_e, kind?: string) => listTags(getDb(), optString(kind, 'kind', { max: 64 })))
  ipcMain.handle('tags:create', (_e, name: string, kind?: string) =>
    createTag(getDb(), reqString(name, 'name', { max: 120, trim: true }), optString(kind, 'kind', { max: 64 }))
  )
  ipcMain.handle('tags:rename', (_e, id: number, name: string) =>
    renameTag(getDb(), reqNumber(id, 'id', { min: 1, integer: true }), reqString(name, 'name', { max: 120, trim: true }))
  )
  ipcMain.handle('tags:merge', (_e, fromIds: number[], intoId: number) =>
    mergeTags(
      getDb(),
      reqArray<number>(fromIds, 'fromIds', { min: 1, max: 1000 }).map((v, i) =>
        reqNumber(v, `fromIds[${i}]`, { min: 1, integer: true })
      ),
      reqNumber(intoId, 'intoId', { min: 1, integer: true })
    )
  )
  ipcMain.handle('tags:remove', (_e, id: number) =>
    removeTag(getDb(), reqNumber(id, 'id', { min: 1, integer: true }))
  )

  ipcMain.handle('settings:get', () => getSettings(getDb()))
  ipcMain.handle('settings:patch', async (_e, patch: Partial<AppSettings>) => {
    patch = reqRecord(patch, 'patch') as Partial<AppSettings>
    if ('language' in patch) patch.language = validateLanguageSetting(patch.language)
    if ('enabled_modules' in patch) {
      const raw = reqStringArray(patch.enabled_modules, 'enabled_modules', { min: 1, max: ALL_APP_MODULES.length, itemMax: 32 })
      patch.enabled_modules = raw.map((item, i) => reqEnum(item, ALL_APP_MODULES, `enabled_modules[${i}]`))
    }
    if ('proxy' in patch) parseProxyInput(patch.proxy ?? '')
    if ('video_online_proxy' in patch) parseProxyInput(patch.video_online_proxy ?? 'system://')
    if ('image_proxy' in patch) parseProxyInput(optString(patch.image_proxy, 'image_proxy', { allowEmpty: true, max: 2048 }) ?? '')
    if ('image_builtin_hosts' in patch) patch.image_builtin_hosts = optBool(patch.image_builtin_hosts, 'image_builtin_hosts')
    if ('builtin_custom_ips' in patch) {
      const rawCustom = optString(patch.builtin_custom_ips, 'builtin_custom_ips', { allowEmpty: true, max: 2048 }) ?? ''
      parseCustomIps(rawCustom)
      patch.builtin_custom_ips = rawCustom.trim()
    }
    if ('builtin_cloudflare_ips' in patch) patch.builtin_cloudflare_ips = optStringArray(patch.builtin_cloudflare_ips, 'builtin_cloudflare_ips', { max: 32, itemMax: 64 })
    if ('jm_api_hosts' in patch) patch.jm_api_hosts = optStringArray(patch.jm_api_hosts, 'jm_api_hosts', { max: 32, itemMax: 128 })
    for (const [key, label] of [
      ['image_library_root', '图库总根目录'],
      ['image_photo_root', '照片库根目录'],
      ['image_misc_root', '杂图库根目录'],
      ['image_comic_root', '漫画库根目录']
    ] as const) {
      if (key in patch && patch[key] !== undefined) {
        const raw = reqString(patch[key], key, { allowEmpty: true, max: 4096 })
        const trimmed = raw.trim()
        patch[key] = trimmed ? await validateDownloadRoot(trimmed, [app.getPath('userData'), vaultDir()], label, true) : ''
      }
    }
    if ('game_organize_root' in patch && patch.game_organize_root !== undefined) {
      const raw = reqString(patch.game_organize_root, 'game_organize_root', { allowEmpty: true, max: 4096 })
      const trimmed = raw.trim()
      const exeDir = (() => { try { return path.dirname(app.getPath('exe')) } catch { return '' } })()
      patch.game_organize_root = trimmed
        ? await validateGameOrganizeRoot(trimmed, [app.getPath('userData'), vaultDir(), app.getAppPath(), exeDir].filter(Boolean))
        : ''
    }
    const prev = getSettings(getDb())
    const previousPolicy = buildPrivacyPolicy(prev.hide_hentai === true, prev.privacy_rules)
    const prevModulesKey = (prev.enabled_modules ?? ALL_APP_MODULES).join(',')
    const next = patchSettings(getDb(), patch)
    const nextPolicy = buildPrivacyPolicy(next.hide_hentai === true, next.privacy_rules)
    const nextModules = next.enabled_modules ?? [...ALL_APP_MODULES]
    const modulesChanged = prevModulesKey !== nextModules.join(',')
    if ('theme' in patch) {
      const bg = next.theme === 'light' ? '#fbfbfd' : next.theme === 'ink-light' ? '#f4f0e6' : next.theme === 'ink-dark' ? '#15181a' : '#15151c'
      if (nativeTheme) nativeTheme.themeSource = (next.theme === 'light' || next.theme === 'ink-light') ? 'light' : 'dark'
      const win = getWindow()
      if (win && !win.isDestroyed?.()) win.setBackgroundColor?.(bg)
    }
    if ('search' in patch) clearSearchCache()
    if ('tmdb' in patch) clearTmdbCache()
    if ('language' in patch) setNativeLanguage(next.language, app.getPreferredSystemLanguages())
    if (previousPolicy.fingerprint !== nextPolicy.fingerprint || modulesChanged) {
      deps.refreshLanPrivacy()
      await Promise.all([
        ...((previousPolicy.fingerprint !== nextPolicy.fingerprint || !nextModules.includes('video')) ? [closeVideoPreview(false, 'privacy')] : []),
        closeArchiveAssistant(),
        ...((previousPolicy.fingerprint !== nextPolicy.fingerprint || !nextModules.includes('image')) ? [stopComicIngest()] : []),
        ...((isOnlineComicsHidden(nextPolicy) || !nextModules.includes('image')) ? [Promise.resolve(imageSource.stop())] : [])
      ])
      if (nextModules.includes('image') && !isOnlineComicsHidden(nextPolicy)) reopenComicIngest()
    }
    if (isAdultVideoSourcesHidden(nextPolicy) || !nextModules.includes('video')) hanimeBrowser.close()
    if ('proxy' in patch) {
      const applied = await reapplyProxy(next.proxy)
      if (!applied.ok) throw new Error(applied.message)
    }
    if ('image_proxy' in patch) {
      const applied = await reapplyImageProxy(next.image_proxy ?? '')
      if (!applied.ok) throw new Error(applied.message)
    }
    if ('video_online_proxy' in patch) await ensureOnlineNetwork()
    if ('hanime_builtin_hosts' in patch) setHanimeHostsEnabled(next.hanime_builtin_hosts !== false)
    if ('image_builtin_hosts' in patch) setImageHostsEnabled(next.image_builtin_hosts !== false)
    if ('builtin_custom_ips' in patch || 'builtin_cloudflare_ips' in patch) {
      setBuiltinCloudflarePool(mergeCloudflarePool(next.builtin_custom_ips, next.builtin_cloudflare_ips))
    }
    return next
  })

  ipcMain.handle('settings:proxy-status', async (_e, url?: string) => {
    const targetUrl = optString(url, 'url', { max: 2048, trim: true }) || 'https://hanime1.me/'
    return {
      ...getHanimeNetworkStatus(targetUrl),
      rules: normalizeProxyRules(getSettings(getDb()).proxy),
      resolved: await resolveProxyFor(targetUrl)
    }
  })
  ipcMain.handle('settings:image-proxy-status', async (_e, url?: string) => {
    const targetUrl = optString(url, 'url', { max: 2048, trim: true }) || 'https://picaapi.picacomic.com/'
    return {
      rules: normalizeProxyRules(getSettings(getDb()).image_proxy ?? ''),
      resolved: await resolveImageProxyFor(targetUrl),
      builtinHosts: isImageHostsEnabled(),
      ips: getHanimeNetworkStatus(targetUrl).ips,
      jmApiHosts: mergeJmApiHosts(getSettings(getDb()).jm_api_hosts ?? []),
      updatedAt: getSettings(getDb()).builtin_pool_updated_at ?? 0,
      url: targetUrl
    }
  })
  ipcMain.handle('settings:hanime-verify', async (_e, url?: string) => {
    if (isAdultVideoSourcesHidden(getPrivacyPolicy(getDb()))) {
      throw new Error('当前处于隐私保护范围，已禁用此验证窗口')
    }
    return openHanimeVerification(optString(url, 'url', { max: 2048, trim: true }) || 'https://hanime1.me/')
  })

  ipcMain.handle('ai:complete', async (_e, ids?: string[]) =>
    completeWithAi(optStringArray(ids, 'ids', { max: 5000 }), (p) => send('ai:progress', p))
  )
  ipcMain.handle('settings:refresh-builtin-pool', async (_e, scope?: 'all' | 'cloudflare' | 'jm') => {
    const safeScope = optEnum(scope, ['all', 'cloudflare', 'jm'] as const, 'scope') ?? 'all'
    const cur = getSettings(getDb())
    const res = await refreshBuiltinNetworkPool({
      scope: safeScope,
      customRaw: cur.builtin_custom_ips,
      cachedCloudflareIps: cur.builtin_cloudflare_ips,
      cachedJmHosts: cur.jm_api_hosts
    })
    const settings = patchSettings(getDb(), {
      ...(res.cloudflareOk ? { builtin_cloudflare_ips: res.cloudflareIps, hanime_hosts_active_ip: res.fastestIp || cur.hanime_hosts_active_ip } : {}),
      ...(res.jmOk ? { jm_api_hosts: res.jmApiHosts } : {}),
      builtin_pool_updated_at: res.updatedAt
    })
    if (res.cloudflareOk) {
      setBuiltinCloudflarePool(mergeCloudflarePool(settings.builtin_custom_ips, settings.builtin_cloudflare_ips), { activeIp: res.fastestIp })
    }
    return { ...res, settings }
  })

  ipcMain.on('ai:cancel', () => cancelAi())
  ipcMain.handle('ai:test', (_e, config: AIConfig) => testConnection(reqRecord(config, 'config') as unknown as AIConfig))
  ipcMain.handle('ai:models', (_e, config: AIConfig) => listModels(reqRecord(config, 'config') as unknown as AIConfig))
  ipcMain.handle('ai:test-search', (_e, config: SearchConfig) =>
    testSearch(reqRecord(config, 'config') as unknown as SearchConfig)
  )
  ipcMain.handle('ai:test-tmdb', (_e, config: TmdbConfig) =>
    testTmdb(reqRecord(config, 'config') as unknown as TmdbConfig)
  )

  ipcMain.handle('logs:list', (_e, query: IdentifyLogQuery = {}) =>
    listIdentifyLogs(getDb(), (optRecord(query, 'query') ?? {}) as IdentifyLogQuery)
  )
  ipcMain.handle('logs:clear', (_e, resourceKind?: string) =>
    clearIdentifyLogs(getDb(), optString(resourceKind, 'resourceKind', { max: 64 }))
  )
  ipcMain.handle('logs:reports', (_e, resourceKind?: string) =>
    listIdentifyReports(getDb(), optString(resourceKind, 'resourceKind', { max: 64 }))
  )

  ipcMain.handle('data:dir', () => app.getPath('userData'))
  ipcMain.handle('data:open-dir', async () => {
    const dir = app.getPath('userData')
    await fs.mkdir(dir, { recursive: true })
    const err = await shell.openPath(dir)
    if (err) throw new Error('无法打开数据目录：' + err)
    return ''
  })
  ipcMain.handle('data:stats', () => dataStats())
  ipcMain.handle('data:save-backup-root', () => resolveSaveBackupRoot())
  ipcMain.handle('data:open-save-backup-root', async () => {
    const dir = resolveSaveBackupRoot()
    const customRoot = getSettings(getDb()).save_backup_root.trim()
    if (!customRoot) {
      await fs.mkdir(dir, { recursive: true })
    } else {
      await fs.access(dir).catch(() => {
        throw new Error('未找到存档备份目录，请确认所在磁盘已连接')
      })
    }
    const err = await shell.openPath(dir)
    if (err) throw new Error('无法打开存档备份目录：' + err)
    return ''
  })
  ipcMain.handle('data:pick-save-backup-root', async () => {
    const win = getWindow()
    if (!win) return null
    const result = await dialog.showOpenDialog(win, {
      title: tr("选择存档备份存放目录"),
      properties: ['openDirectory', 'createDirectory']
    })
    return result.canceled ? null : result.filePaths[0]
  })

  ipcMain.handle('data:reset', (_e, mode: 'library' | 'all') =>
    activity.reset(async () => {
      mode = reqEnum(mode, ['library', 'all'] as const, 'mode')
      assertLibraryIdle()
      const all = mode === 'all'
      const profile = app.getPath('userData')
      const activeVault = vaultDir()
      try {
        await stopServices(closeArchiveAssistant, () => closeVideoPreview(true), stopComicIngest, imageSource.stop)
        assertLibraryIdle()
        const cacheEntries = [
          'cache/comic-covers',
          'cache/document-covers',
          'cache/image-thumbs',
          'cache/novel-index',
          'comic-logs',
          ...(all ? ['comic-authorizations'] : [])
        ]
        await clearImageThumbnailCache()
        for (const entry of cacheEntries) await removeProfileEntry(profile, entry)
        await removeProfileEntry(activeVault, 'library-layout/game-organize-history.json')
        if (activeVault.toLowerCase() !== profile.toLowerCase()) {
          await removeProfileEntry(profile, 'library-layout/game-organize-history.json')
        }
        if (all) {
          for (const entry of ['archive-assistant', 'comic-preferences.json', 'comic-download-targets.json', 'music-downloads.json']) {
            await removeProfileEntry(activeVault, entry)
            if (activeVault.toLowerCase() !== profile.toLowerCase()) await removeProfileEntry(profile, entry)
          }
        }
        const summary = resetData(all ? 'all' : 'library')
        const settings = getSettings(getDb())
        setNativeLanguage(settings.language, app.getPreferredSystemLanguages())
        if (nativeTheme) nativeTheme.themeSource = (settings.theme === 'light' || settings.theme === 'ink-light') ? 'light' : 'dark'
        const win = getWindow()
        if (win && !win.isDestroyed?.()) {
          win.setBackgroundColor?.(settings.theme === 'light' ? '#fbfbfd' : settings.theme === 'ink-light' ? '#f4f0e6' : settings.theme === 'ink-dark' ? '#15181a' : '#15151c')
        }
        resetVideoHistory()
        clearSearchCache()
        clearTmdbCache()
        imageSource.reset(all)
        await resetComic(all)
        return { summary, settings }
      } finally {
        reopenComicIngest()
      }
    })
  )

  ipcMain.handle('data:export-markdown', async () => {
    const win = getWindow()
    if (!win) return null
    const result = await dialog.showSaveDialog(win, {
      title: tr("导出为 Markdown"),
      defaultPath: path.join('抱一.md'),
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    })
    if (result.canceled || !result.filePath) return null
    await fs.writeFile(result.filePath, toMarkdown(exportSoftwareList(getDb())), 'utf-8')
    return result.filePath
  })
}

function toMarkdown(data: ReturnType<typeof exportSoftwareList>): string {
  const esc = (s: string) => s.replace(/\r?\n+/g, ' ').trim()
  const out: string[] = [
    '# 抱一 · 本地软件清单',
    '',
    `导出时间：${new Date(data.exported_at).toLocaleString('sv')}　共 ${data.software.length} 个`,
    ''
  ]

  const byCategory = new Map<string, typeof data.software>()
  for (const item of data.software) {
    const key = item.category || '未分类'
    if (!byCategory.has(key)) byCategory.set(key, [])
    byCategory.get(key)!.push(item)
  }

  for (const [category, items] of byCategory) {
    out.push(`## ${category}`, '')
    for (const item of items) {
      const title = [item.name_zh, item.name_en].filter(Boolean).join(' · ') || item.file_name
      out.push(`### ${title}${item.is_archived ? '（已归档）' : ''}`, '')
      if (item.summary) out.push(esc(item.summary), '')
      if (item.tags.length) out.push(`标签：${item.tags.join('、')}`, '')
      if (item.official_url) out.push(`官网：${item.official_url}`, '')
      if (item.description) out.push(esc(item.description), '')
      if (item.why_choose) out.push(`**为什么选它**：${esc(item.why_choose)}`, '')
      if (item.use_cases) out.push(`**使用场景**：${esc(item.use_cases)}`, '')
      if (item.notes) out.push(`**备注**：${esc(item.notes)}`, '')
      if (item.alternatives.length) out.push(`**淘汰的同类**：${item.alternatives.join('、')}`, '')
    }
  }
  return out.join('\n')
}
