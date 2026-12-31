import { BrowserWindow, app, dialog, nativeTheme, net, protocol, screen, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerIpcHandlers } from './ipc/handlers'
import { tr, systemMessage, setNativeLanguage } from './services/system/language.ts'

import { IpcActivity } from './ipc/main-window.ts'
import { QuitCoordinator, stopServices } from './services/system/lifecycle.ts'
import { finalizeGameSessions } from './kinds/game/service'
import { closeDb, coversDir, getDb, iconsDir, markDbShuttingDown, postersDir, readStartupNetworkSettings, resetActiveVaultLock, resolveActiveVault, vaultDir } from './services/storage/database'
import { resetVaultToDefault } from './services/storage/vault.ts'
import { getSettings, patchSettings } from './services/storage/settings-store.ts'
import { interruptRunningTasks } from './services/storage/task-records.ts'
import { discoveryPoster, posterReferenced, posterResponse } from './services/media/poster-protocol'
import { initPortable } from './services/storage/portable'
import { initProxy, setBuiltinCloudflarePool, setHanimeHostsEnabled } from './services/network/proxy'
import { mergeCloudflarePool, refreshBuiltinNetworkPool } from './services/network/builtin-pool-updater.ts'
import { buildBuiltinHostResolverRules, pickStartupIp } from './services/hanime/hanime-network-rules'
import { startHeartbeat } from './services/system/timing.ts'
import { imageResponse } from './kinds/image/protocol.ts'
import { closeImageThumbnails } from './kinds/image/thumbnails.ts'
import { ImageFolderSync } from './kinds/image/folder-sync.ts'
import { isWritingTo } from './kinds/image/downloads.ts'
import {musicResponse} from './ipc/music.ts'
import { audioResponse } from './kinds/video/audio-playback.ts'
import {videoPreviewResponse,videoFrameResponse} from './ipc/video-preview.ts'
import { handleMediaProxyRequest } from './ipc/video-sources.ts'
import { BROWSER_CACHE_BUDGET } from './services/storage/storage-usage.ts'
import { archiveLibrarySnapshots } from './services/storage/snapshot-archive.ts'
import { isMainNavigation, isWebNavigation } from './services/network/web-browser-url.ts'

// **必须排在最前面，不能挪进 whenReady。** 绿色版要把 userData 指到 exe 旁边，
// 而下面的 requestSingleInstanceLock 会在 userData 里建锁文件、createWindow 会
// getSettings() 顺手开库 —— 晚一步，这两样就先落在旧位置了，表现是「绿色版旁边
// 有个空 data/，真数据还在 %APPDATA%」
initPortable()
app.commandLine.appendSwitch('disk-cache-size', String(BROWSER_CACHE_BUDGET))
const primaryInstance = app.requestSingleInstanceLock()
let startupError: unknown = null
let startupReady = false
let archiveTimer: ReturnType<typeof setTimeout> | undefined
let snapshotWork: Promise<void> | undefined
let proxyWork: Promise<unknown> | undefined
let imageSync:ImageFolderSync|undefined
let ipc: ReturnType<typeof registerIpcHandlers> | undefined
const activity = new IpcActivity()
const appendFaultLog = (kind: string, detail: unknown): void => {
  try {
    const file = path.join(app.getPath('userData'), 'runtime-faults.log')
    const line = `[${new Date().toISOString()}] [${kind}] ${detail instanceof Error ? detail.stack || detail.message : String(detail)}\n`
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 512 * 1024) {
        fs.writeFileSync(file, line, 'utf8')
        return
      }
    } catch { /* best-effort */ }
    fs.appendFileSync(file, line, 'utf8')
  } catch { /* best-effort */ }
}
const quitting = new QuitCoordinator({
  confirm: async () => ipc ? ipc.confirmQuit() : true,
  stop: async () => {
    clearTimeout(archiveTimer)
    await stopServices(() => ipc ? ipc.stop() : activity.stop(), () => imageSync?.stop(), () => snapshotWork, () => proxyWork)
    await closeImageThumbnails()
  },
  stopTimeoutMs: 10_000,
  canTimeout: () => !activity.exclusive,
  onTimeout: () => appendFaultLog('quit-timeout', '退出收尾超过 10 秒，强制完成退出以防止残留后台进程'),
  quit: () => app.quit(),
  failed: cause => dialog.showErrorBox(tr('尚未退出抱一'), tr('后台任务未能安全停止，资料库仍保持打开。请重试退出。\n{p0}', { p0: systemMessage(cause instanceof Error ? cause.message : String(cause)) }))
})

// 必须在 app ready 前设置：Chromium 只会在网络栈初始化时读取这项，之后追加不认
// （scripts 里做过实验）。这让 Hanime 直连请求也能绕开受污染的系统 DNS；代理模式
// 仍由 session.setProxy 决定。用户关掉内置 Hosts 后走系统 DNS，改动要重启才到这一层。
// 就绪前只读网络启动选项；资料库升级和密钥处理等系统加密服务就绪后再做。
// 启动地址用上次运行时回退通了的那个（记在设置里），没有就是地址池第一个：
// 第一个地址死了的话，验证窗口和下载都跟着死，只有换启动地址才救得回来。
const hanimeStartup = (() => {
  if (!primaryInstance) return { enabled: false, ip: pickStartupIp() }
  try {
    const s = readStartupNetworkSettings()
    const pool = mergeCloudflarePool(s.builtin_custom_ips, s.builtin_cloudflare_ips)
    return { enabled: s.hanime_builtin_hosts !== false, image: s.image_builtin_hosts !== false, ip: pickStartupIp(s.hanime_hosts_active_ip, pool), pool }
  } catch (cause) { startupError = cause; return { enabled: false, ip: pickStartupIp() } }
})()
const startupRules = buildBuiltinHostResolverRules(hanimeStartup.ip, hanimeStartup.enabled, Boolean(hanimeStartup.image))
if (startupRules) app.commandLine.appendSwitch('host-resolver-rules', startupRules)
setHanimeHostsEnabled(hanimeStartup.enabled, {
  startupIp: hanimeStartup.ip,
  pool: hanimeStartup.pool,
  remember: (ip) => { patchSettings(getDb(), { hanime_hosts_active_ip: ip }) },
  onExhausted: async () => {
    const cur = getSettings(getDb())
    const refreshed = await refreshBuiltinNetworkPool({ scope: 'cloudflare', customRaw: cur.builtin_custom_ips, cachedCloudflareIps: cur.builtin_cloudflare_ips })
    patchSettings(getDb(), { builtin_cloudflare_ips: refreshed.cloudflareIps, hanime_hosts_active_ip: refreshed.fastestIp || cur.hanime_hosts_active_ip, builtin_pool_updated_at: refreshed.updatedAt })
    return mergeCloudflarePool(cur.builtin_custom_ips, refreshed.cloudflareIps)
  }
})

const APP_ROOT = path.join(__dirname, '..')
const RENDERER_DIST = path.join(APP_ROOT, 'dist')
const DEV_SERVER_URL = !app.isPackaged && process.env.VITE_DEV_SERVER_URL
const rendererFile = path.join(RENDERER_DIST, 'index.html')
const rendererEntry = DEV_SERVER_URL ? new URL(DEV_SERVER_URL) : pathToFileURL(rendererFile)

let mainWindow: BrowserWindow | null = null
const getWindow = () => mainWindow

/** 图标走自定义协议，避免渲染进程直接触碰 file:// */
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'baoyi',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true }
  }
])

/**
 * hostname → 去哪个目录里找文件。
 *
 * 白名单式的映射，不是「把 hostname 当路径拼进去」：后者等于让渲染进程指定
 * 读哪个目录。加一种资源就在这儿加一行，加不了别的。
 */
const PROTOCOL_DIRS: Record<string, () => string> = {
  icon: iconsDir,
  cover: coversDir
}

function registerFileProtocol(): void {
  protocol.handle('baoyi', request => activity.unavailable
    ? new Response(null, {status:503, headers:{'Cache-Control':'no-store'}})
    : activity.run(async () => {
    const url = new URL(request.url)
    if (url.hostname === 'image') return imageResponse(url)
    if (url.hostname === 'online-music') return musicResponse(request)
    if (url.hostname === 'audio') return audioResponse(getDb(),request)
    if (url.hostname === 'video') return videoPreviewResponse(request)
    if (url.hostname === 'video-frame') return videoFrameResponse(request)
    if (url.hostname === 'media-proxy') return handleMediaProxyRequest(request)
    // 海报按完整路径取（?p=），放行规则见 poster-protocol.ts；图标和封面仍按文件名在各自目录里找
    if (url.hostname === 'poster') {
      const db=getDb(), hideHentai=getSettings(db).hide_hentai
      return posterResponse(request.url,{postersDir:postersDir(),hideHentai,isReferenced:file=>posterReferenced(db,file,hideHentai),
        discoveryFile:(source,entry)=>discoveryPoster(db,source,entry,hideHentai)},
        async file=>{
          try {
            const st = fs.lstatSync(file)
            if (!st.isFile() || st.isSymbolicLink()) return new Response(null, { status: 404 })
          } catch {
            return new Response(null, { status: 404 })
          }
          return net.fetch(pathToFileURL(file).href)
        })
    }
    const resolveDir = PROTOCOL_DIRS[url.hostname]
    if (!resolveDir) return new Response('Not Found', { status: 404 })

    // basename 兜底，杜绝 ../ 穿越到那个目录之外，并用 lstat 拒绝符号链接越界
    let decodedPath: string
    try {
      decodedPath = decodeURIComponent(url.pathname)
    } catch {
      return new Response('Bad Request', { status: 400 })
    }
    const name = path.basename(decodedPath)
    if (!name || name === '.' || name === '..' || name.includes('\0')) return new Response('Not Found', { status: 404 })
    const rootDir = path.resolve(resolveDir())
    const file = path.resolve(rootDir, name)
    if (path.dirname(file).toLowerCase() !== rootDir.toLowerCase()) return new Response('Not Found', { status: 404 })
    try {
      const st = fs.lstatSync(file)
      if (!st.isFile() || st.isSymbolicLink()) return new Response('Not Found', { status: 404 })
    } catch {
      return new Response('Not Found', { status: 404 })
    }
    return net.fetch(pathToFileURL(file).toString())
  }))
}

interface SavedWindowState {
  x?: number
  y?: number
  width: number
  height: number
  maximized?: boolean
}

function windowStatePath(): string {
  return path.join(app.getPath('userData'), 'window-state.json')
}

function loadWindowState(): SavedWindowState {
  const fallback: SavedWindowState = { width: 1280, height: 820 }
  try {
    const raw = fs.readFileSync(windowStatePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<SavedWindowState>
    const width = Number.isFinite(parsed.width) ? Math.max(960, Math.round(parsed.width!)) : fallback.width
    const height = Number.isFinite(parsed.height) ? Math.max(640, Math.round(parsed.height!)) : fallback.height
    const state: SavedWindowState = { width, height, maximized: Boolean(parsed.maximized) }
    if (Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
      const x = Math.round(parsed.x!)
      const y = Math.round(parsed.y!)
      const visible = screen.getAllDisplays().some((d) => {
        const wa = d.workArea
        const overlapX = Math.min(x + width, wa.x + wa.width) - Math.max(x, wa.x)
        const overlapY = Math.min(y + height, wa.y + wa.height) - Math.max(y, wa.y)
        return overlapX >= 120 && overlapY >= 80
      })
      if (visible) {
        state.x = x
        state.y = y
      }
    }
    return state
  } catch {
    return fallback
  }
}

function saveWindowState(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  try {
    const maximized = win.isMaximized()
    const bounds = maximized ? win.getNormalBounds() : win.getBounds()
    if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) || bounds.width < 960 || bounds.height < 640) {
      return
    }
    const payload: SavedWindowState = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      maximized
    }
    fs.writeFileSync(windowStatePath(), JSON.stringify(payload), 'utf8')
  } catch {
    // best-effort
  }
}

function createWindow(): void {
  const theme = (() => {
    try {
      return getSettings(getDb()).theme
    } catch {
      return 'dark' as const
    }
  })()

  nativeTheme.themeSource = theme === 'light' || theme === 'ink-light' ? 'light' : 'dark'
  const savedBounds = loadWindowState()

  mainWindow = new BrowserWindow({
    x: savedBounds.x,
    y: savedBounds.y,
    width: savedBounds.width,
    height: savedBounds.height,
    minWidth: 960,
    minHeight: 640,
    show: false,
    frame: false,
    backgroundColor:
      theme === 'light'
        ? '#fbfbfd'
        : theme === 'ink-light'
          ? '#f4f0e6'
          : theme === 'ink-dark'
            ? '#15181a'
            : '#15151c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleSaveBounds = () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
    saveBoundsTimer = setTimeout(() => {
      saveBoundsTimer = null
      if (mainWindow) saveWindowState(mainWindow)
    }, 400)
  }

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (savedBounds.maximized) mainWindow.maximize()
    mainWindow.show()
  })
  mainWindow.on('resize', scheduleSaveBounds)
  mainWindow.on('move', scheduleSaveBounds)
  mainWindow.on('close', event => {
    if (saveBoundsTimer) { clearTimeout(saveBoundsTimer); saveBoundsTimer = null }
    if (mainWindow) saveWindowState(mainWindow)
    if (process.platform !== 'darwin' || ipc?.projectBusy()) void quitting.beforeQuit(event)
  })
  mainWindow.on('closed', () => (mainWindow = null))
  mainWindow.on('maximize', () => {
    if (mainWindow) saveWindowState(mainWindow)
    mainWindow?.webContents.send('win:maximize-change', true)
  })
  mainWindow.on('unmaximize', () => {
    if (mainWindow) saveWindowState(mainWindow)
    mainWindow?.webContents.send('win:maximize-change', false)
  })
  mainWindow.on('app-command', (event, cmd) => {
    if (cmd === 'browser-backward') {
      event.preventDefault()
      mainWindow?.webContents.send('win:navigate', 'back')
    } else if (cmd === 'browser-forward') {
      event.preventDefault()
      mainWindow?.webContents.send('win:navigate', 'forward')
    }
  })

  const openExternal = (url: string) => {
    if (isWebNavigation(url)) void shell.openExternal(url).catch(cause => console.error('[打开外链]', cause))
  }
  const guardNavigation = (event: Electron.Event, url: string) => {
    if (isMainNavigation(url, rendererEntry)) return
    event.preventDefault()
    openExternal(url)
  }
  mainWindow.webContents.on('will-navigate', event => guardNavigation(event, event.url))
  mainWindow.webContents.on('will-redirect', event => { if (event.isMainFrame) guardNavigation(event, event.url) })
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault())
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url)
    return { action: 'deny' }
  })
  let lastRenderReloadAt = 0
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    appendFaultLog('render-process-gone', `reason=${details.reason} exitCode=${details.exitCode}`)
    if (quitting.stopping || details.reason === 'clean-exit') return
    const now = Date.now()
    if (mainWindow && !mainWindow.isDestroyed() && now - lastRenderReloadAt > 10_000) {
      lastRenderReloadAt = now
      if (DEV_SERVER_URL) void mainWindow.loadURL(DEV_SERVER_URL)
      else void mainWindow.loadFile(rendererFile)
    }
  })

  if (DEV_SERVER_URL) {
    void mainWindow.loadURL(DEV_SERVER_URL)
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  } else {
    void mainWindow.loadFile(rendererFile)
  }
}

process.on('uncaughtException', (err) => {
  console.error('[抱一] 未捕获异常：', err)
  appendFaultLog('uncaughtException', err)
})
process.on('unhandledRejection', (reason) => {
  console.error('[抱一] 未处理异步异常：', reason)
  appendFaultLog('unhandledRejection', reason)
})

if (!primaryInstance) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (quitting.stopping) return
    if (!mainWindow || mainWindow.isDestroyed()) {
      if (startupReady) createWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.focus()
  })

  void app.whenReady().then(async () => {
    setNativeLanguage('system', app.getPreferredSystemLanguages())
    if (startupError) throw startupError
    if (quitting.stopping) return
    // 外部资料库离线时明确告知用户，绝不静默退回默认目录建空库
    const vaultStatus = resolveActiveVault()
    if (vaultStatus.offlineVaultPath) {
      const choice = await dialog.showMessageBox({
        type: 'warning',
        title: tr('外置资料库目录暂时不可访问'),
        message: tr('当前绑定的资料库文件夹未就绪，可能位于未挂载的外接硬盘或网络位置。'),
        detail: tr('绑定的资料库路径：{p0}\n\n请连接磁盘后重新打开抱一；如果确认不再使用该位置，也可以切回默认本地数据目录。', { p0: vaultStatus.offlineVaultPath }),
        buttons: [tr('退出稍后重试'), tr('切回默认数据目录')],
        defaultId: 0,
        cancelId: 0
      })
      if (choice.response !== 1) {
        app.exit(0)
        return
      }
      resetVaultToDefault(app.getPath('userData'))
      resetActiveVaultLock()
    }
    // 默认是空操作，只有带 BAOYI_TIMING=1 起才真的跑
    startHeartbeat()

    registerFileProtocol()
    interruptRunningTasks(getDb())
    setNativeLanguage(getSettings(getDb()).language, app.getPreferredSystemLanguages())
    ipc = registerIpcHandlers(getWindow, activity)
    // 代理不 await：它只影响联网刮削，拦住建窗口不值得。里面自己吞异常 ——
    // 填错一个代理地址不该变成「应用打不开」
    proxyWork = initProxy(() => {
      const s = getSettings(getDb())
      return { video: s.proxy, image: s.image_proxy ?? '', imageHosts: s.image_builtin_hosts !== false }
    })
    createWindow()
    imageSync=new ImageFolderSync(getDb,()=>{if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send('image:changed')},isWritingTo)
    imageSync.start()
    app.on('browser-window-focus',()=>imageSync?.focus())
    startupReady = true
    // Immutable older recovery points can be compressed after the window is usable.
    archiveTimer = setTimeout(() => {
      snapshotWork = archiveLibrarySnapshots(vaultDir()).then(result => {
        for (const warning of result.warnings) console.warn('[抱一] 快照整理：' + warning)
      }).catch(cause => console.warn('[抱一] 快照整理未完成，原件保留：', cause))
    }, 5000)
    archiveTimer.unref()
    if (!process.env.BAOYI_TEST_DATA_DIR && !process.env.BAOYI_USER_DATA_DIR && !app.commandLine.hasSwitch('user-data-dir')) {
      const poolTimer = setTimeout(() => {
        if (quitting.stopping) return
        const cur = getSettings(getDb())
        if ((cur.hanime_builtin_hosts === false && cur.image_builtin_hosts === false) || Date.now() - (cur.builtin_pool_updated_at ?? 0) < 24 * 3600_000) return
        void refreshBuiltinNetworkPool({ scope: 'all', customRaw: cur.builtin_custom_ips, cachedCloudflareIps: cur.builtin_cloudflare_ips, cachedJmHosts: cur.jm_api_hosts }).then((res) => {
          if (quitting.stopping) return
          patchSettings(getDb(), {
            ...(res.cloudflareOk ? { builtin_cloudflare_ips: res.cloudflareIps, hanime_hosts_active_ip: res.fastestIp || cur.hanime_hosts_active_ip } : {}),
            ...(res.jmOk ? { jm_api_hosts: res.jmApiHosts } : {}),
            builtin_pool_updated_at: res.updatedAt
          })
          if (res.cloudflareOk) setBuiltinCloudflarePool(mergeCloudflarePool(cur.builtin_custom_ips, res.cloudflareIps), { activeIp: res.fastestIp })
        }).catch(() => { /* best-effort background pool keep-alive */ })
      }, 12_000)
      poolTimer.unref()
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  }).catch(cause => {
    console.error('[抱一] 启动已停止：', cause)
    let activeDir = app.getPath('userData')
    try { activeDir = vaultDir() } catch { /* fallback to userData */ }
    dialog.showErrorBox(tr('抱一未能安全启动'),
      tr('未继续载入资料库。请保留数据与已有快照，检查磁盘空间和目录权限后重试。\n\n数据目录：{p0}\n\n{p1}', { p0: activeDir, p1: systemMessage(cause instanceof Error ? cause.message : String(cause)) }))
    markDbShuttingDown()
    closeDb()
    app.exit(1)
  })

  app.on('window-all-closed', () => {
    if (!quitting.stopping && process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', event => { void quitting.beforeQuit(event) })
  app.on('will-quit', () => {
    // No renderer or background writer remains. Game sessions are the final DB writes.
    if (startupReady) finalizeGameSessions()
    markDbShuttingDown()
    closeDb()
  })
}
