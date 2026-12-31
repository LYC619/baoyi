import { currentLocale, onNativeLanguageChange, tr } from '../system/language.ts'
import { BrowserWindow, Menu, clipboard, session } from 'electron'
import { isWebNavigation, normalizeWebUrl } from './web-browser-url.ts'
import { createWebMediaSniffer } from './web-media-sniffer.ts'
import type { SniffedMediaStream, WebPageSampleSnapshot } from '../../../src/types/web-browser.ts'

import { ONLINE_BROWSER_PARTITION } from './online-network-rules.ts'
export const WEB_BROWSER_PARTITION = ONLINE_BROWSER_PARTITION
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)

interface SniffHooks {
  onBeforeSend: (url: string, headers: Record<string, string>) => void
  onHeadersReceived: (url: string, headers: Record<string, string[]>) => void
}
const activeSniffHooks = new Map<number, SniffHooks>()
let webRequestAttached = false

function attachSessionSniffer(browserSession: Electron.Session, webContentsId: number, hooks: SniffHooks): () => void {
  activeSniffHooks.set(webContentsId, hooks)
  if (!webRequestAttached) {
    webRequestAttached = true
    browserSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const target = details.webContentsId !== undefined ? activeSniffHooks.get(details.webContentsId) : undefined
      if (target) target.onBeforeSend(details.url, details.requestHeaders)
      callback({ requestHeaders: details.requestHeaders })
    })
    browserSession.webRequest.onHeadersReceived((details, callback) => {
      const target = details.webContentsId !== undefined ? activeSniffHooks.get(details.webContentsId) : undefined
      if (target) target.onHeadersReceived(details.url, details.responseHeaders || {})
      callback({ responseHeaders: details.responseHeaders })
    })
  }
  return () => {
    activeSniffHooks.delete(webContentsId)
    if (activeSniffHooks.size === 0 && webRequestAttached) {
      webRequestAttached = false
      browserSession.webRequest.onBeforeSendHeaders(null)
      browserSession.webRequest.onHeadersReceived(null)
    }
  }
}

/** Plain user-addressed browser; remote pages never receive the app's preload. */
export function createWebBrowser(getMainWindow: () => BrowserWindow | null) {
  let window: BrowserWindow | null = null
  let home = '', target = '', lastDescription = '', lastTitle = '', failed = false
  let navigate: (url: string) => void = () => {}
  let refreshMenu: () => void = () => {}
  const pushStreams = (streams: SniffedMediaStream[]) => {
    const main = getMainWindow()
    if (main && !main.isDestroyed()) main.webContents.send('web-browser:streams-changed', streams)
    refreshMenu()
  }
  const sniffer = createWebMediaSniffer(pushStreams)

  function open(raw: unknown): string {
    const url = normalizeWebUrl(raw), main = getMainWindow()
    if (!main || main.isDestroyed()) throw new Error('主窗口不可用')
    home = url
    if (window && !window.isDestroyed()) {
      refreshMenu(); navigate(url); if (window.isMinimized()) window.restore(); window.show(); window.focus(); return url
    }
    const browserSession = session.fromPartition(WEB_BROWSER_PARTITION)
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    browserSession.setPermissionCheckHandler(() => false)
    const win = new BrowserWindow({ width: 1120, height: 820, minWidth: 720, minHeight: 500, title: tr('网页浏览 · 抱一'),
      autoHideMenuBar: false,
      webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } })
    window = win
    const contents = win.webContents
    const webContentsId = contents.id
    let popupUrl = '', popupCount = 0
    const currentAddress = () => isWebNavigation(contents.getURL()) ? contents.getURL() : target
    const returnToApp = (edit: boolean) => {
      const host = getMainWindow()
      if (!host || host.isDestroyed()) return
      if (host.isMinimized()) host.restore(); host.show(); host.focus()
      if (edit) host.webContents.send('web-browser:edit-address', currentAddress())
    }
    const MULTI_PART_SUFFIXES = new Set([
      'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
      'co.jp', 'ne.jp', 'or.jp', 'go.jp', 'ac.jp',
      'co.uk', 'org.uk', 'gov.uk', 'ac.uk',
      'com.tw', 'org.tw', 'edu.tw', 'com.hk', 'org.hk',
      'co.kr', 'or.kr', 'com.au', 'net.au', 'com.sg', 'com.br', 'com.my',
      'github.io', 'pages.dev', 'vercel.app', 'netlify.app', 'workers.dev', 'web.app'
    ])
    const isSameRootSite = (fromUrl: string, toUrl: string): boolean => {
      try {
        const a = new URL(fromUrl), b = new URL(toUrl)
        const hostA = a.hostname.toLowerCase().replace(/\.+$/, '')
        const hostB = b.hostname.toLowerCase().replace(/\.+$/, '')
        const isIpOrLocal = (h: string) => h === 'localhost' || /^[\d.]+$/.test(h) || h.includes(':')
        if (isIpOrLocal(hostA) || isIpOrLocal(hostB)) return a.origin === b.origin
        const rootDomain = (host: string) => {
          const clean = host.replace(/^www\./, '')
          const parts = clean.split('.').filter(Boolean)
          if (parts.length <= 2) return parts.join('.')
          const tail2 = parts.slice(-2).join('.')
          if (MULTI_PART_SUFFIXES.has(tail2) && parts.length >= 3) {
            return parts.slice(-3).join('.')
          }
          return tail2
        }
        return rootDomain(hostA) === rootDomain(hostB)
      } catch {
        return false
      }
    }
    let pageProbeTimer: ReturnType<typeof setTimeout> | null = null
    const inspectPageMedia = (scheduleFollowUp = false) => {
      if (win.isDestroyed() || contents.isDestroyed()) return
      const requestedUrl = currentAddress()
      sniffer.setPageContext({ pageUrl: requestedUrl, pageTitle: lastTitle })
      void contents.executeJavaScript(`(() => {
        const og = document.querySelector('meta[property="og:image"],meta[name="twitter:image"]')?.getAttribute('content') || '';
        const poster = document.querySelector('video[poster]')?.getAttribute('poster') || '';
        const rawCover = (og || poster || '').trim();
        let cover = '';
        if (rawCover) { try { cover = new URL(rawCover, location.href).href; } catch {} }
        const streams = [];
        try {
          const info = window.__playinfo__;
          const dash = info && (info.data && info.data.dash || info.result && info.result.dash);
          if (dash && Array.isArray(dash.video) && dash.video.length) {
            const audios = Array.isArray(dash.audio) ? [...dash.audio].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0)) : [];
            const bestAudio = audios[0] && (audios[0].baseUrl || audios[0].base_url || (audios[0].backupUrl && audios[0].backupUrl[0])) || '';
            const seen = new Set();
            const videos = [...dash.video].sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0));
            for (const v of videos) {
              const vUrl = v.baseUrl || v.base_url || (v.backupUrl && v.backupUrl[0]) || '';
              if (!vUrl || !/^https?:\\/\\//i.test(vUrl)) continue;
              const qLabel = (v.height ? v.height + 'P' : 'MP4') + (v.codecs && /^avc/i.test(v.codecs) ? ' (H.264)' : '');
              const key = (v.height || 0) + ':' + (v.codecs || '').slice(0, 4);
              if (seen.has(key)) continue;
              seen.add(key);
              streams.push({ url: vUrl, audioUrl: bestAudio, label: qLabel, streamType: 'mp4' });
              if (streams.length >= 4) break;
            }
          }
          const durl = info && (info.data && info.data.durl || info.result && info.result.durl);
          if (!streams.length && Array.isArray(durl) && durl[0] && durl[0].url) {
            streams.push({ url: durl[0].url, label: 'MP4', streamType: 'mp4' });
          }
        } catch {}
        try {
          let domCount = 0;
          for (const el of document.querySelectorAll('video[src], video source[src]')) {
            if (domCount >= 8) break;
            const raw = (el.getAttribute('src') || '').trim();
            if (!raw || raw.startsWith('blob:') || raw.startsWith('data:')) continue;
            try {
              const abs = new URL(raw, location.href).href;
              if (/^https?:\\/\\//i.test(abs)) {
                streams.push({ url: abs, label: /\\.m3u8(?:$|\\?)/i.test(abs) ? 'HLS (m3u8)' : 'MP4', streamType: /\\.m3u8(?:$|\\?)/i.test(abs) ? 'hls' : 'mp4' });
                domCount++;
              }
            } catch {}
          }
        } catch {}
        return { cover, title: document.title || '', streams };
      })()`, true).then((res: any) => {
        if (!res || typeof res !== 'object' || win.isDestroyed() || contents.isDestroyed()) return
        if (currentAddress() !== requestedUrl) return
        const pageUrl = requestedUrl
        const pageTitle = (typeof res.title === 'string' && res.title.trim()) ? res.title.trim().slice(0, 100) : lastTitle
        const coverUrl = typeof res.cover === 'string' && /^https?:\/\//i.test(res.cover) ? res.cover : ''
        sniffer.setPageContext({ pageUrl, pageTitle, ...(coverUrl ? { coverUrl } : {}) })
        if (Array.isArray(res.streams) && res.streams.length) {
          // 仅记录 Referer 与 User-Agent；下载时由专用浏览器会话按流域名自动附带 Cookie，避免跨站泄露登录态
          const headers: Record<string, string> = {
            Referer: pageUrl,
            'User-Agent': contents.getUserAgent()
          }
          for (const s of res.streams.slice(0, 12)) {
            if (!s || typeof s.url !== 'string') continue
            sniffer.recordPageStream({
              url: s.url,
              audioUrl: typeof s.audioUrl === 'string' ? s.audioUrl : undefined,
              streamType: s.streamType === 'hls' ? 'hls' : 'mp4',
              label: typeof s.label === 'string' ? s.label : undefined,
              pageUrl,
              pageTitle,
              coverUrl,
              headers
            })
          }
        }
      }).catch(() => { /* best-effort */ })
      if (scheduleFollowUp) {
        if (pageProbeTimer) clearTimeout(pageProbeTimer)
        pageProbeTimer = setTimeout(() => { pageProbeTimer = null; inspectPageMedia(false) }, 1400)
      }
    }
    const updateMenu = () => {
      if (win.isDestroyed() || contents.isDestroyed()) return
      const address = currentAddress()
      const sniffed = sniffer.list()
      win.setMenu(Menu.buildFromTemplate([
        { label: tr('主页'), click: () => navigate(home) },
        { label: tr('后退'), enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() },
        { label: tr('前进'), enabled: contents.navigationHistory.canGoForward(), click: () => contents.navigationHistory.goForward() },
        { label: tr('刷新'), accelerator: 'CmdOrCtrl+R', click: () => failed ? navigate(target) : contents.reload() },
        { label: tr('更换网址'), accelerator: 'CmdOrCtrl+L', click: () => returnToApp(true) },
        { label: tr('复制网址'), enabled: !!address, click: () => { const value = currentAddress(); if (isWebNavigation(value)) clipboard.writeText(value) } },
        {
          label: sniffed.length ? tr('已嗅探视频 ({p0})', { p0: sniffed.length }) : tr('视频嗅探中'),
          submenu: sniffed.length
            ? [
                { label: tr('返回抱一查看并下载 ({p0} 条)', { p0: sniffed.length }), click: () => returnToApp(false) },
                { type: 'separator' as const },
                ...sniffed.slice(0, 8).map(stream => ({
                  label: `${stream.label} · ${stream.host}`,
                  click: () => { clipboard.writeText(stream.url); returnToApp(false) }
                })),
                { type: 'separator' as const },
                { label: tr('清空嗅探列表'), click: () => sniffer.clear() }
              ]
            : [{ label: tr('播放页面视频后将自动捕获 m3u8 / mp4 地址'), enabled: false }]
        },
        { label: popupCount ? tr('已拦截弹窗 ({p0})', { p0: popupCount }) : tr('弹窗拦截已开启'), enabled: !!popupUrl, submenu: [
          { label: tr('在独立窗口打开最近弹窗'), click: () => {
            if (!popupUrl) return
            const popup = createWebBrowser(getMainWindow)
            childBrowsers.add(popup)
            try { popup.open(popupUrl) } catch { childBrowsers.delete(popup) }
          } },
          { label: tr('复制弹窗网址'), click: () => { if (popupUrl) clipboard.writeText(popupUrl) } }
        ] },
        { label: tr('返回抱一'), click: () => returnToApp(false) }
      ]))
    }
    const detachSniffer = attachSessionSniffer(browserSession, webContentsId, {
      onBeforeSend: (reqUrl, reqHeaders) => {
        sniffer.setPageContext({ pageUrl: currentAddress(), pageTitle: lastTitle })
        sniffer.recordRequestHeaders(reqUrl, reqHeaders)
      },
      onHeadersReceived: (reqUrl, respHeaders) => {
        sniffer.recordResponseHeaders(reqUrl, respHeaders)
      }
    })
    navigate = (value: string) => {
      if (win.isDestroyed() || !isWebNavigation(value)) return
      target = value; failed = false
      sniffer.setPageContext({ pageUrl: value, pageTitle: '', coverUrl: '' })
      win.setTitle(tr('{p0} · 网页浏览 · 抱一', { p0: new URL(value).host }))
      void contents.loadURL(value).catch(() => { /* did-fail-load presents the error. */ })
    }
    const guard = (event: Electron.Event, value: string) => {
      if (!isWebNavigation(value)) { event.preventDefault(); win.setTitle(tr('此窗口只支持 HTTP(S) 网页 · 抱一')) }
    }
    contents.on('will-navigate', guard)
    contents.on('will-redirect', (event, value, _inPlace, mainFrame) => { if (mainFrame) guard(event, value) })
    contents.setWindowOpenHandler(({ url: value }) => {
      if (isWebNavigation(value)) {
        // 同主域正常新页签链接（如 B 站首页点进视频页）直接在当前窗口导航，只拦截跨站弹窗
        if (isSameRootSite(currentAddress(), value)) {
          queueMicrotask(() => { if (!win.isDestroyed()) navigate(value) })
          return { action: 'deny' }
        }
        popupUrl = value; popupCount++; updateMenu()
      }
      return { action: 'deny' }
    })
    contents.on('did-start-navigation', (_event, value, _inPlace, mainFrame) => {
      if (mainFrame && isWebNavigation(value)) { target = value; failed = false; sniffer.setPageContext({ pageUrl: value }) }
    })
    const renderFailurePage = (validatedUrl: string, description: string) => {
      const html = `<!doctype html><html lang="${currentLocale.value}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeHtml(tr('网页加载失败'))}</title></head><body style="background:#1c1c2c;color:#ececf5;font-family:system-ui;padding:64px;line-height:1.8"><h1>${escapeHtml(tr('网页加载失败'))}</h1><p style="overflow-wrap:anywhere">${escapeHtml(validatedUrl)}</p><p>${escapeHtml(description)}</p><p>${escapeHtml(tr('可使用上方菜单“刷新”重试，或选择“更换网址”。'))}</p></body></html>`
      void contents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(cause => { console.error(cause); if (!win.isDestroyed()) win.setTitle(tr('网页加载失败 · 抱一')) })
    }
    contents.on('page-title-updated', (event, title) => {
      event.preventDefault()
      lastTitle = title.replace(/[\u0000-\u001f]/g, '').slice(0, 70)
      sniffer.setPageContext({ pageTitle: lastTitle })
      win.setTitle(failed ? tr('网页加载失败 · 抱一') : tr('{p0} · 抱一', { p0: new URL(target).host + ' · ' + lastTitle }))
    })
    contents.on('did-fail-load', (_event, code, description, validatedUrl, mainFrame) => {
      if (!mainFrame || code === -3 || !isWebNavigation(validatedUrl) || win.isDestroyed()) return
      target = validatedUrl; lastDescription = description; failed = true
      renderFailurePage(validatedUrl, description)
    })
    contents.on('did-navigate', () => { updateMenu(); inspectPageMedia(true) })
    contents.on('did-navigate-in-page', () => { updateMenu(); inspectPageMedia(true) })
    contents.on('did-stop-loading', () => { updateMenu(); inspectPageMedia(true) })
    const blockDownload = (event: Electron.Event, _item: Electron.DownloadItem, sender: Electron.WebContents) => {
      if (sender === contents) { event.preventDefault(); win.setTitle(tr('此窗口暂不接入文件下载 · 抱一')) }
    }
    browserSession.on('will-download', blockDownload)
    refreshMenu = updateMenu
    const offLang = onNativeLanguageChange(() => {
      if (win.isDestroyed()) return
      updateMenu()
      if (failed && target) {
        win.setTitle(tr('网页加载失败 · 抱一'))
        renderFailurePage(target, lastDescription)
      } else if (target) {
        win.setTitle(lastTitle ? tr('{p0} · 抱一', { p0: new URL(target).host + ' · ' + lastTitle }) : tr('{p0} · 网页浏览 · 抱一', { p0: new URL(target).host }))
      } else {
        win.setTitle(tr('网页浏览 · 抱一'))
      }
    })
    const parentClosed = () => { if (!win.isDestroyed()) win.close() }
    main.once('closed', parentClosed)
    win.once('closed', () => {
      if (pageProbeTimer) { clearTimeout(pageProbeTimer); pageProbeTimer = null }
      offLang(); browserSession.removeListener('will-download', blockDownload); main.removeListener('closed', parentClosed)
      detachSniffer()
      if (window === win) { window = null; refreshMenu = () => {} }
    })
    win.setMenuBarVisibility(true); updateMenu(); navigate(url)
    return url
  }

  async function capturePageSample(): Promise<WebPageSampleSnapshot | null> {
    let htmlSnippet = ''
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      try {
        const html = await window.webContents.executeJavaScript('document.documentElement?.outerHTML?.slice(0, 64000) || ""', true)
        if (typeof html === 'string') htmlSnippet = html
      } catch {
        /* best-effort */
      }
    }
    return sniffer.snapshot(htmlSnippet || undefined)
  }

  const childBrowsers = new Set<ReturnType<typeof createWebBrowser>>()
  function close(): void {
    for (const child of childBrowsers) child.close()
    childBrowsers.clear()
    if (window && !window.isDestroyed()) window.close()
  }

  return {
    open,
    close,
    getStreams: () => sniffer.list(),
    getStream: (idOrUrl: string) => sniffer.getStream(idOrUrl),
    getStreamHeaders: (idOrUrl: string) => sniffer.getStreamHeaders(idOrUrl),
    clearStreams: () => sniffer.clear(),
    capturePageSample
  }
}
