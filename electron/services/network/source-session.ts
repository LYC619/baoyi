import { BrowserWindow, Menu, net, safeStorage, session, type Session } from 'electron'
import { getDb } from '../storage/database.ts'
import { getSettings } from '../storage/settings-store.ts'
import { parseProxyInput, serializeProxyInput, toElectronProxyConfig } from './proxy-rules.ts'
import { hostRequestHeaders, ONLINE_BROWSER_PARTITION, ONLINE_USER_AGENT, onlineVerificationPage } from './online-network-rules.ts'
import { isOriginAllowed, isPrivateOrLoopbackHost } from './url-policy.ts'
import { onNativeLanguageChange, tr } from '../system/language.ts'

export { isOriginAllowed, isPrivateOrLoopbackHost }
import {
  bindCookieCipher,
  clearSourceCookies,
  listSourceCookieStatus,
  loadSourceCookies,
  parseSetCookieHeaders,
  saveSourceCookies,
  type StoredCookie
} from './source-cookies.ts'

const appliedProxy = new Map<string, string>()
const hydratedPartitions = new Set<string>()
const hostHeadersBound = new WeakSet<Session>()
let cipherBound = false

function ensureCookieCipher(): void {
  if (cipherBound) return
  try {
    const db = getDb()
    bindCookieCipher(db, {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
      decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64'))
    })
    cipherBound = true
  } catch {
    /* DB not ready yet */
  }
}

export function partitionForSource(sourceId: string): string {
  const clean = String(sourceId ?? '').trim().toLowerCase()
  if (clean === 'hanime') return 'persist:hanime'
  const slug = clean.replace(/[^a-z0-9_-]/g, '_').slice(0, 48) || 'default'
  return `persist:source-${slug}`
}

function isExplicitProxy(parsed: ReturnType<typeof parseProxyInput>): boolean {
  return parsed.mode === 'http' || parsed.mode === 'socks5' || parsed.mode === 'custom'
}

export function describeProxyRoute(rawProxy: string, resolvedElectronProxy?: string): string {
  const parsed = parseProxyInput(rawProxy)
  if (isExplicitProxy(parsed)) {
    const safeAddr = serializeProxyInput(parsed).replace(/\/\/[^/@]+@/, '//')
    return `自定义代理（${safeAddr}）`
  }
  if (parsed.mode === 'direct') return '直连（未启用代理）'
  const resolved = String(resolvedElectronProxy ?? '').trim()
  if (resolved && resolved.toUpperCase() !== 'DIRECT') {
    const first = resolved.split(';')[0]?.trim() || resolved
    return `系统代理（${first}）`
  }
  return '系统代理（当前系统未设置代理，实际为直连）'
}

export function resolveEffectiveSourceProxy(sourceId: string): { raw: string; fallbackCustom: string } {
  const settings = getSettings(getDb())
  if (sourceId.toLowerCase() === 'hanime') {
    return { raw: settings.proxy ?? '', fallbackCustom: '' }
  }
  const onlineRaw = settings.video_online_proxy ?? 'system://'
  const onlineParsed = parseProxyInput(onlineRaw)
  const videoRaw = settings.proxy ?? ''
  const videoParsed = parseProxyInput(videoRaw)
  if (onlineParsed.mode === 'system' && isExplicitProxy(videoParsed)) {
    return { raw: onlineRaw, fallbackCustom: videoRaw }
  }
  return { raw: onlineRaw, fallbackCustom: '' }
}

/** 获取适合传递给外部爬虫子进程（crawler.v3）的代理地址（无可用代理返回空串） */
export async function resolveExternalProxyUrl(targetUrl = 'https://example.com/'): Promise<string> {
  const { raw, fallbackCustom } = resolveEffectiveSourceProxy('crawler-v3')
  const parsed = parseProxyInput(raw)
  if (isExplicitProxy(parsed)) return serializeProxyInput(parsed)
  if (parsed.mode === 'direct') return ''
  try {
    const ses = await ensureSourceSession('crawler-v3')
    const resolved = (await ses.resolveProxy(targetUrl)).trim()
    if (resolved && resolved.toUpperCase() !== 'DIRECT') {
      const m = /^(PROXY|SOCKS5|SOCKS4|SOCKS|HTTPS)\s+([^\s;]+)/i.exec(resolved)
      if (m) {
        const scheme = m[1].toUpperCase().startsWith('SOCKS') ? 'socks5' : m[1].toUpperCase() === 'HTTPS' ? 'https' : 'http'
        return `${scheme}://${m[2]}`
      }
    }
  } catch {
    /* best-effort */
  }
  if (fallbackCustom) {
    const fb = parseProxyInput(fallbackCustom)
    if (isExplicitProxy(fb)) return serializeProxyInput(fb)
  }
  return ''
}

export async function ensureSourceSession(sourceId: string, proxyOverride?: string): Promise<Session> {
  ensureCookieCipher()
  const partition = partitionForSource(sourceId)
  const ses = session.fromPartition(partition)
  if (!hostHeadersBound.has(ses)) {
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      callback({ requestHeaders: hostRequestHeaders(details.requestHeaders, details.webContentsId) })
    })
    hostHeadersBound.add(ses)
  }
  const db = getDb()
  const rawProxy =
    proxyOverride !== undefined
      ? proxyOverride
      : resolveEffectiveSourceProxy(sourceId).raw
  const parsed = parseProxyInput(rawProxy)
  const key = serializeProxyInput(parsed)
  if (appliedProxy.get(partition) !== key) {
    ses.setUserAgent(ONLINE_USER_AGENT, 'zh-TW,zh;q=0.9,ja;q=0.8,en;q=0.7')
    await ses.setProxy(toElectronProxyConfig(parsed))
    appliedProxy.set(partition, key)
  }
  if (!hydratedPartitions.has(partition)) {
    hydratedPartitions.add(partition)
    try {
      const persisted = loadSourceCookies(db, sourceId)
      if (persisted.userAgent) ses.setUserAgent(persisted.userAgent, 'zh-TW,zh;q=0.9,ja;q=0.8,en;q=0.7')
      for (const c of persisted.cookies) {
        const url = `${c.secure ? 'https' : 'http'}://${c.domain.replace(/^\./, '')}${c.path || '/'}`
        await ses.cookies
          .set({
            url,
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path || '/',
            secure: c.secure,
            httpOnly: c.httpOnly,
            sameSite: c.sameSite,
            expirationDate: c.expirationDate
          })
          .catch(() => { /* best-effort */ })
      }
    } catch {
      /* best-effort */
    }
  }
  return ses
}

export async function persistSessionCookies(sourceId: string, originUrl: string, userAgent = ''): Promise<number> {
  ensureCookieCipher()
  const ses = await ensureSourceSession(sourceId)
  const url = new URL(originUrl)
  const raw = await ses.cookies.get({ url: url.origin })
  const mapped: StoredCookie[] = raw.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain || url.hostname,
    path: c.path || '/',
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    sameSite: c.sameSite as StoredCookie['sameSite'],
    ...(c.expirationDate ? { expirationDate: c.expirationDate } : {})
  }))
  const res = saveSourceCookies(getDb(), sourceId, url.origin, mapped, userAgent || ses.getUserAgent())
  return res.count
}

export async function clearSourceSessionCookies(sourceId: string, origin?: string): Promise<number> {
  ensureCookieCipher()
  const partition = partitionForSource(sourceId)
  const ses = session.fromPartition(partition)
  if (origin) {
    const url = new URL(origin)
    const cookies = await ses.cookies.get({ url: url.origin })
    for (const c of cookies) {
      await ses.cookies.remove(url.origin + (c.path || '/'), c.name).catch(() => { /* best-effort */ })
    }
  } else {
    await ses.clearStorageData({ storages: ['cookies'] }).catch(() => { /* best-effort */ })
  }
  hydratedPartitions.delete(partition)
  return clearSourceCookies(getDb(), sourceId, origin)
}

export function getSourceCookieStatuses(sourceId?: string) {
  ensureCookieCipher()
  return listSourceCookieStatus(getDb(), sourceId)
}

export interface SourceFetchOptions extends RequestInit {
  allowedOrigins?: readonly string[]
  maxRedirects?: number
  timeoutMs?: number
}

export async function sourceFetch(
  sourceId: string,
  rawUrl: string,
  options: SourceFetchOptions = {}
): Promise<Response> {
  const proxyPolicy = resolveEffectiveSourceProxy(sourceId)
  let activeProxyRaw = proxyPolicy.raw
  let ses = await ensureSourceSession(sourceId, activeProxyRaw)
  const maxRedirects = options.maxRedirects ?? 5
  const allowedOrigins = options.allowedOrigins ?? []
  const timeoutMs = options.timeoutMs ?? 15_000
  const initial = new URL(rawUrl)
  if (!['http:', 'https:'].includes(initial.protocol) || initial.username || initial.password) {
    throw new Error('请求地址无效')
  }
  if (isPrivateOrLoopbackHost(initial.hostname)) {
    throw new Error('已拦截指向本机或内网地址的请求')
  }
  if (allowedOrigins.length && !isOriginAllowed(initial.href, allowedOrigins)) {
    throw new Error('请求域名不在该来源允许的白名单内')
  }

  // 若在线来源代理保持默认「跟随系统」，而系统未配置代理且用户已配置自定义影视代理，则平滑衔接影视代理
  let resolvedProxyStr = await ses.resolveProxy(initial.href).catch(() => '')
  if (
    proxyPolicy.fallbackCustom &&
    (!resolvedProxyStr.trim() || resolvedProxyStr.trim().toUpperCase() === 'DIRECT')
  ) {
    activeProxyRaw = proxyPolicy.fallbackCustom
    ses = await ensureSourceSession(sourceId, activeProxyRaw)
    resolvedProxyStr = await ses.resolveProxy(initial.href).catch(() => '')
  }

  const runFetchOnce = async (targetSession: Session, proxyLabel: string): Promise<Response> => {
    let current = initial
    const baseHeaders = new Headers(options.headers)
    if (!baseHeaders.has('User-Agent')) baseHeaders.set('User-Agent', targetSession.getUserAgent() || ONLINE_USER_AGENT)
    const timeoutController = new AbortController()
    const timer = setTimeout(
      () => timeoutController.abort(new Error(`网络请求超时（当前路由：${proxyLabel}），请检查网络连接或在「设置 → 影视 → 网络与代理」中核对在线来源代理配置`)),
      timeoutMs
    )
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutController.signal]) : timeoutController.signal

    try {
      for (let hop = 0; hop <= maxRedirects; hop++) {
        const headers = new Headers(baseHeaders)
        const sameOrigin = current.origin === initial.origin
        if (!sameOrigin) {
          headers.delete('Authorization')
          headers.delete('Cookie')
        }
        const res = await targetSession.fetch(current.href, {
          ...options,
          headers,
          redirect: 'manual',
          credentials: sameOrigin ? 'include' : 'omit',
          signal
        })

        // 增量学习 Set-Cookie
        const setCookies =
          typeof (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function'
            ? (res.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
            : res.headers.get('set-cookie')
              ? [res.headers.get('set-cookie')!]
              : []
        if (setCookies.length && sameOrigin && sourceId !== 'web-sniff') {
          const parsed = parseSetCookieHeaders(setCookies, current.href)
          if (parsed.length) {
            try {
              saveSourceCookies(getDb(), sourceId, current.origin, parsed, targetSession.getUserAgent())
            } catch {
              /* best-effort */
            }
          }
        }

        if ([301, 302, 303, 307, 308].includes(res.status) && options.redirect !== 'manual') {
          const loc = res.headers.get('location')
          await res.body?.cancel().catch(() => { /* best-effort */ })
          if (!loc || hop === maxRedirects) throw new Error('网页重定向次数超过限制或缺少跳转地址')
          const nextUrl = new URL(loc, current)
          if (!['http:', 'https:'].includes(nextUrl.protocol) || isPrivateOrLoopbackHost(nextUrl.hostname)) {
            throw new Error('已拦截不安全的重定向目标')
          }
          if (allowedOrigins.length && !isOriginAllowed(nextUrl.href, allowedOrigins)) {
            throw new Error('重定向目标不在该来源允许的域名范围内')
          }
          current = nextUrl
          continue
        }
        return res
      }
      throw new Error('网页重定向次数超过限制')
    } catch (err) {
      if (timeoutController.signal.aborted && timeoutController.signal.reason instanceof Error) {
        throw timeoutController.signal.reason
      }
      const msg = err instanceof Error ? err.message : String(err ?? '')
      if (/ERR_TIMED_OUT|ERR_CONNECTION|ERR_PROXY|ERR_NAME_NOT_RESOLVED|fetch failed|ETIMEDOUT|ECONNREFUSED|ECONNRESET/i.test(msg)) {
        throw new Error(`无法连接目标地址（当前路由：${proxyLabel}），请检查网络连接或在「设置 → 影视 → 网络与代理」中核对在线来源代理配置`)
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  const primaryLabel = describeProxyRoute(activeProxyRaw, resolvedProxyStr)
  try {
    return await runFetchOnce(ses, primaryLabel)
  } catch (err) {
    if (
      proxyPolicy.fallbackCustom &&
      activeProxyRaw !== proxyPolicy.fallbackCustom &&
      !options.signal?.aborted
    ) {
      const fallbackSes = await ensureSourceSession(sourceId, proxyPolicy.fallbackCustom)
      const fbLabel = describeProxyRoute(proxyPolicy.fallbackCustom)
      return await runFetchOnce(fallbackSes, fbLabel)
    }
    throw err
  }
}

/**
 * 专用下载网络适配器：通过 Chromium net.request 发起 GET/HEAD 请求，
 * 显式声明 referrerPolicy='unsafe-url'（避免 B 站等 CDN 因跨站完整 Referer 触发 net::ERR_BLOCKED_BY_CLIENT），
 * 正确返回手动重定向 3xx，并对 web-sniff 直接复用内置网页浏览器的持久化会话 Cookie。
 */
export async function sourceDownloadFetch(
  sourceId: string,
  rawUrl: string,
  init: RequestInit = {}
): Promise<Response> {
  const initial = new URL(rawUrl)
  if (!['http:', 'https:'].includes(initial.protocol) || initial.username || initial.password) {
    throw new Error('下载地址必须是不含凭据的 HTTP(S) 地址')
  }
  if (isPrivateOrLoopbackHost(initial.hostname)) {
    throw new Error('已拦截指向本机或内网地址的下载请求')
  }
  const method = (init.method ?? 'GET').toUpperCase()
  if ((method !== 'GET' && method !== 'HEAD') || init.body) {
    throw new Error('下载请求只支持 GET 或 HEAD')
  }

  let targetSession: Session
  if (sourceId === 'web-sniff') {
    targetSession = session.fromPartition(ONLINE_BROWSER_PARTITION)
    const proxyPolicy = resolveEffectiveSourceProxy('web-sniff')
    const parsed = parseProxyInput(proxyPolicy.raw)
    const key = serializeProxyInput(parsed)
    if (appliedProxy.get(ONLINE_BROWSER_PARTITION) !== key) {
      await targetSession.setProxy(toElectronProxyConfig(parsed))
      appliedProxy.set(ONLINE_BROWSER_PARTITION, key)
    }
    const resolved = await targetSession.resolveProxy(initial.href).catch(() => '')
    if (proxyPolicy.fallbackCustom && (!resolved.trim() || resolved.trim().toUpperCase() === 'DIRECT')) {
      const fbParsed = parseProxyInput(proxyPolicy.fallbackCustom)
      const fbKey = serializeProxyInput(fbParsed)
      if (appliedProxy.get(ONLINE_BROWSER_PARTITION) !== fbKey) {
        await targetSession.setProxy(toElectronProxyConfig(fbParsed))
        appliedProxy.set(ONLINE_BROWSER_PARTITION, fbKey)
      }
    }
  } else {
    const proxyPolicy = resolveEffectiveSourceProxy(sourceId)
    targetSession = await ensureSourceSession(sourceId, proxyPolicy.raw)
    const resolved = await targetSession.resolveProxy(initial.href).catch(() => '')
    if (proxyPolicy.fallbackCustom && (!resolved.trim() || resolved.trim().toUpperCase() === 'DIRECT')) {
      targetSession = await ensureSourceSession(sourceId, proxyPolicy.fallbackCustom)
    }
  }

  const signal = init.signal ?? undefined
  signal?.throwIfAborted()
  const credentials = init.credentials === 'omit' ? 'omit' : 'include'
  const redirectMode = init.redirect === 'manual' ? 'manual' : 'follow'

  return new Promise<Response>((resolve, reject) => {
    const req = net.request({
      url: initial.href,
      method,
      session: targetSession,
      useSessionCookies: credentials === 'include',
      credentials,
      redirect: redirectMode,
      cache: init.cache,
      referrerPolicy: 'unsafe-url'
    })
    let aborted = false
    const cancelRequest = () => { if (!aborted) { aborted = true; req.abort() } }
    let incoming: any
    let settled = false
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const fail = (err: Error) => {
      cleanup()
      if (!settled) { settled = true; reject(err) }
      if (incoming && !incoming.destroyed) incoming.destroy(err)
    }
    const onAbort = () => {
      fail(signal?.reason instanceof Error ? signal.reason : new Error('下载已取消'))
      cancelRequest()
    }
    req.on('error', fail)
    let redirectCount = 0
    let currentHref = initial.href
    req.on('redirect', (status, _method, location) => {
      if (redirectMode !== 'manual') {
        try {
          redirectCount++
          if (redirectCount > 5) {
            fail(new Error('下载重定向次数超过限制'))
            cancelRequest()
            return
          }
          const next = new URL(location, currentHref)
          if (!['http:', 'https:'].includes(next.protocol) || next.username || next.password || isPrivateOrLoopbackHost(next.hostname)) {
            fail(new Error('已拦截指向本机或内网地址的下载重定向'))
            cancelRequest()
            return
          }
          currentHref = next.href
          req.followRedirect()
        } catch {
          fail(new Error('下载重定向地址无效'))
          cancelRequest()
        }
        return
      }
      if (settled) return
      settled = true
      cleanup()
      resolve(new Response(null, { status, headers: { location } }))
      cancelRequest()
    })
    req.on('response', (response: any) => {
      if (settled) { response.destroy(); return }
      incoming = response
      let ended = false
      response.once('end', () => { ended = true; cleanup() })
      response.once('close', () => { cleanup(); if (!ended) cancelRequest() })
      response.on('error', fail)
      try {
        const headers = new Headers()
        for (const [name, values] of Object.entries(response.headers)) {
          for (const value of Array.isArray(values) ? values : [values]) {
            if (value !== undefined) headers.append(name, value)
          }
        }
        const noBody = method === 'HEAD' || [204, 205, 304].includes(response.statusCode)
        let bodySettled = false
        const body = noBody ? null : new ReadableStream<Uint8Array>({
          start(controller) {
            response.on('data', (chunk: Buffer) => {
              if (bodySettled) return
              controller.enqueue(new Uint8Array(chunk))
              if ((controller.desiredSize ?? 0) <= 0) response.pause()
            })
            response.once('end', () => { if (!bodySettled) { bodySettled = true; controller.close() } })
            response.once('error', (error: Error) => { if (!bodySettled) { bodySettled = true; controller.error(error) } })
            response.once('close', () => { if (!bodySettled) { bodySettled = true; controller.error(new Error('下载连接中断，请重试')) } })
          },
          pull() { if (!bodySettled) response.resume() },
          cancel() { bodySettled = true; cancelRequest(); response.destroy() }
        }, { highWaterMark: 256 * 1024, size: chunk => chunk.byteLength })
        settled = true
        resolve(new Response(body, { status: response.statusCode, headers }))
        if (noBody) response.resume()
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)))
        cancelRequest()
      }
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const headers = new Headers(init.headers)
      if (!headers.has('User-Agent')) headers.set('User-Agent', targetSession.getUserAgent() || ONLINE_USER_AGENT)
      headers.forEach((value, name) => {
        // web-sniff 统一由浏览器持久化会话自动附带匹配域名的 Cookie，绝不从外部头盲目注入跨站凭证
        if (sourceId === 'web-sniff' && /^(cookie|authorization|proxy-authorization)$/i.test(name)) return
        req.setHeader(name, value)
      })
      req.end()
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)))
      cancelRequest()
    }
  })
}

export interface ChallengeWindowOptions {
  title?: string
  allowedOrigins?: readonly string[]
  timeoutMs?: number
  getMainWindow?: () => BrowserWindow | null
  mode?: 'verify' | 'login'
}

export interface ChallengeWindowResult {
  ok: boolean
  cookiesCount: number
  userAgent: string
  finalUrl: string
  html?: string
}

/**
 * 打开按 sourceId 隔离的受控验证 / 登录窗口（用于过 Cloudflare 盾或站点登录）。
 * 通过后自动同步 Cookie 与 UA 落库，关闭窗口并返回结果供调用方自动重试。
 */
export async function openSourceChallengeWindow(
  sourceId: string,
  targetUrl: string,
  options: ChallengeWindowOptions = {}
): Promise<ChallengeWindowResult> {
  const url = new URL(targetUrl)
  if (!['http:', 'https:'].includes(url.protocol) || isPrivateOrLoopbackHost(url.hostname)) {
    throw new Error('验证或登录页面地址无效')
  }
  const ses = await ensureSourceSession(sourceId)
  const allowedOrigins = options.allowedOrigins?.length ? options.allowedOrigins : [url.origin]
  const timeoutMs = options.timeoutMs ?? (options.mode === 'login' ? 180_000 : 90_000)
  const mode = options.mode ?? 'verify'
  const main = options.getMainWindow?.() ?? null

  return new Promise<ChallengeWindowResult>((resolve, reject) => {
    let settled = false
    const win = new BrowserWindow({
      width: 1020,
      height: 760,
      minWidth: 680,
      minHeight: 500,
      title: options.title || (mode === 'login' ? tr('站点登录与凭据保存 · 抱一') : tr('站点安全验证 · 抱一')),
      parent: main && !main.isDestroyed() ? main : undefined,
      webPreferences: {
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true
      }
    })

    const finish = async (ok: boolean, html?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      offLang()
      ses.removeListener('will-download', blockDownload)
      const finalUrl = !win.isDestroyed() ? win.webContents.getURL() || url.href : url.href
      const ua = !win.isDestroyed() ? win.webContents.getUserAgent() : ses.getUserAgent()
      let cookiesCount = 0
      try {
        cookiesCount = await persistSessionCookies(sourceId, finalUrl.startsWith('http') ? finalUrl : url.href, ua)
      } catch {
        /* best-effort */
      }
      if (!win.isDestroyed()) win.close()
      resolve({ ok, cookiesCount, userAgent: ua, finalUrl, html })
    }

    const timer = setTimeout(() => {
      void finish(false)
    }, timeoutMs)

    const blockDownload = (event: Electron.Event, _item: Electron.DownloadItem, sender: Electron.WebContents) => {
      if (sender === win.webContents) event.preventDefault()
    }
    ses.on('will-download', blockDownload)

    const allowedNav = (navUrl: string) => {
      if (navUrl === 'about:blank') return true
      try {
        const parsed = new URL(navUrl)
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return false
        if (isPrivateOrLoopbackHost(parsed.hostname)) return false
        const host = parsed.hostname.toLowerCase()
        if (host === 'challenges.cloudflare.com' || host.endsWith('.cloudflare.com') || host.endsWith('.hcaptcha.com')) return true
        return isOriginAllowed(navUrl, allowedOrigins)
      } catch {
        return false
      }
    }

    win.webContents.on('will-navigate', (event, navUrl) => {
      if (!allowedNav(navUrl)) event.preventDefault()
    })
    win.webContents.on('will-redirect', (event, navUrl) => {
      if (!allowedNav(navUrl)) event.preventDefault()
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

    const buildMenu = () => {
      if (win.isDestroyed()) return
      win.setMenu(
        Menu.buildFromTemplate([
          { label: tr('刷新页面'), accelerator: 'CmdOrCtrl+R', click: () => win.webContents.reload() },
          {
            label: mode === 'login' ? tr('已完成登录并保存状态') : tr('已完成验证并继续'),
            click: async () => {
              let html = ''
              try {
                html = String(await win.webContents.executeJavaScript('document.documentElement.outerHTML'))
              } catch {
                /* best-effort */
              }
              await finish(true, html)
            }
          }
        ])
      )
    }

    const offLang = onNativeLanguageChange(() => buildMenu())
    buildMenu()

    if (mode === 'verify') {
      win.webContents.on('did-finish-load', async () => {
        if (settled || win.isDestroyed()) return
        try {
          const html = String(await win.webContents.executeJavaScript('document.documentElement.outerHTML'))
          if (html.length > 200 && !onlineVerificationPage(html)) {
            await finish(true, html)
          }
        } catch {
          /* wait for manual confirm or next load */
        }
      })
    }

    win.once('closed', () => {
      if (!settled) {
        void finish(mode === 'login')
      }
    })

    win.loadURL(url.href).catch((err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        offLang()
        ses.removeListener('will-download', blockDownload)
        if (!win.isDestroyed()) win.close()
        reject(err)
      }
    })
  })
}

export async function browserFetch(
  sourceId: string,
  rawUrl: string,
  options: {
    allowedOrigins?: readonly string[]
    timeoutMs?: number
    interactive?: boolean
    getMainWindow?: () => BrowserWindow | null
  } = {}
): Promise<{ status: number; url: string; body: string }> {
  // 先走同会话 Chromium fetch 快路径（带持久 Cookie 与代理）
  const res = await sourceFetch(sourceId, rawUrl, {
    allowedOrigins: options.allowedOrigins,
    timeoutMs: options.timeoutMs ?? 15_000,
    headers: { Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8' }
  })
  const text = await res.text()
  if (res.ok && !onlineVerificationPage(text)) {
    return { status: res.status, url: res.url || rawUrl, body: text }
  }
  if (!options.interactive) {
    throw new Error(
      res.status === 401 || res.status === 403
        ? 'SRC_COOKIE_REQUIRED: 该来源需要站点验证或登录，请先完成验证后重试'
        : 'SRC_SITE_VERIFY: 站点触发人机验证，请完成验证后自动继续'
    )
  }
  const verified = await openSourceChallengeWindow(sourceId, rawUrl, {
    allowedOrigins: options.allowedOrigins,
    getMainWindow: options.getMainWindow,
    mode: 'verify'
  })
  if (!verified.ok) {
    throw new Error('SRC_SITE_VERIFY: 未完成站点安全验证，已取消本次请求')
  }
  if (verified.html && !onlineVerificationPage(verified.html)) {
    return { status: 200, url: verified.finalUrl || rawUrl, body: verified.html }
  }
  const retry = await sourceFetch(sourceId, rawUrl, {
    allowedOrigins: options.allowedOrigins,
    timeoutMs: options.timeoutMs ?? 15_000
  })
  const retryBody = await retry.text()
  if (!retry.ok || onlineVerificationPage(retryBody)) {
    throw new Error('SRC_SITE_VERIFY: 验证后仍被站点拦截，请检查网络代理或重新验证')
  }
  return { status: retry.status, url: retry.url || rawUrl, body: retryBody }
}
