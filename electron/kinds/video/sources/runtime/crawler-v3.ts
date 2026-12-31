import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import type { SqlDb } from '../../../../services/storage/schema.ts'
import type { VideoCrawlerItem, VideoSourceCatalogOption, VideoSourceContentRating, VideoSourceManifest } from '../../../../../src/types/video-source.ts'
import { isPrivateOrLoopbackHost } from '../../../../services/network/url-policy.ts'
import { collectOnlineVideo } from '../collect.ts'

export type CrawlerV3ErrorCode =
  | 'not_found'
  | 'parse_failed'
  | 'auth_required'
  | 'rate_limited'
  | 'source_unavailable'

export interface CrawlerV3Header {
  name: string
  protocol: 'crawler.v3'
  feeds: VideoSourceCatalogOption[]
  contentRating: VideoSourceContentRating
  scriptPath: string
  interpreter: 'python' | 'node'
}

export interface CrawlerV3Candidate {
  discovery_key: string
  source_id?: string
  locator: Record<string, unknown>
}

export interface CrawlerV3MediaRef {
  type: 'url'
  url: string
  format?: 'direct' | 'hls'
  headers?: Record<string, string>
}

export type CrawlerV3ResolvedItem = VideoCrawlerItem

export interface CrawlerV3RunResult {
  sourceId: string
  feed: string
  discovered: number
  deduped: number
  resolved: number
  collected: number
  items: CrawlerV3ResolvedItem[]
  nextCursor: string
  circuitBroken: boolean
  circuitReason?: string
  itemErrors: Array<{ key: string; code: CrawlerV3ErrorCode; message: string }>
  stderrTail: string[]
}

const MAX_HEADER_LINES = 200
const MAX_LINE_BYTES = 1024 * 1024 // 1 MiB
const MAX_TOTAL_STDOUT_BYTES = 64 * 1024 * 1024 // 64 MiB
const MAX_DISCOVER_PAGES = 10
const VALID_ERROR_CODES = new Set<CrawlerV3ErrorCode>([
  'not_found',
  'parse_failed',
  'auth_required',
  'rate_limited',
  'source_unavailable'
])

function extractFeedsRawJson(head: string): string | null {
  // 1. Real crawler.v3 Python / JS single-line JSON string literal:
  //    CRAWLER_FEEDS = '[{"id":"top","label":"本月最热","default":true}]'
  //    CRAWLER_FEEDS = "[{\"id\":\"top\",...}]"
  const strSingle = /(?:^|[\n;])\s*(?:export\s+)?(?:const|let|var)?\s*CRAWLER_FEEDS\s*=\s*'([^\r\n]+)'/m.exec(head)
  if (strSingle) {
    return strSingle[1].replace(/\\'/g, "'")
  }
  const strDouble = /(?:^|[\n;])\s*(?:export\s+)?(?:const|let|var)?\s*CRAWLER_FEEDS\s*=\s*"((?:\\.|[^"\\\r\n])+)"/m.exec(head)
  if (strDouble) {
    try {
      return JSON.parse(`"${strDouble[1]}"`) as string
    } catch {
      return strDouble[1].replace(/\\"/g, '"')
    }
  }
  // 2. Fallback: raw JSON / JS array literal CRAWLER_FEEDS = [...]
  const arrMatch = /(?:^|[\n;])\s*(?:export\s+)?(?:const|let|var)?\s*CRAWLER_FEEDS\s*=\s*(\[[\s\S]*?\])/m.exec(head)
  if (arrMatch) {
    return arrMatch[1].replace(/'/g, '"').replace(/,\s*([}\]])/g, '$1')
  }
  return null
}

/**
 * 静态读取脚本前 200 行常量（绝不执行脚本）：
 *   CRAWLER_NAME / CRAWLER_PROTOCOL = "crawler.v3" / CRAWLER_FEEDS（单行 JSON 字符串或数组）
 */
export function parseCrawlerV3Header(scriptPath: string): CrawlerV3Header {
  const resolved = path.resolve(String(scriptPath ?? '').trim())
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error('找不到指定的爬虫脚本文件')
  }
  const ext = path.extname(resolved).toLowerCase()
  let interpreter: 'python' | 'node'
  if (ext === '.py') interpreter = 'python'
  else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') interpreter = 'node'
  else throw new Error('外部爬虫脚本仅支持 .py、.js、.mjs 或 .cjs 文件')

  const raw = fs.readFileSync(resolved, 'utf8')
  const head = raw.split(/\r?\n/).slice(0, MAX_HEADER_LINES).join('\n')

  const readStringConst = (name: string): string => {
    const re = new RegExp(`(?:^|[\\n;])\\s*(?:export\\s+)?(?:const|let|var)?\\s*${name}\\s*=\\s*(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)')`, 'm')
    const m = re.exec(head)
    return (m?.[1] ?? m?.[2] ?? '').trim()
  }

  const protocol = readStringConst('CRAWLER_PROTOCOL')
  if (protocol !== 'crawler.v3') {
    throw new Error('无法识别此脚本的采集格式，请选择支持的脚本或联系脚本作者更新。')
  }
  const name = readStringConst('CRAWLER_NAME')
  if (!name) {
    throw new Error('脚本前 200 行未声明 CRAWLER_NAME 名称')
  }
  const rawRating = readStringConst('CRAWLER_CONTENT_RATING')
  const contentRating: VideoSourceContentRating = rawRating === 'adult' ? 'adult' : 'general'

  const feedsRaw = extractFeedsRawJson(head)
  let feeds: Array<VideoSourceCatalogOption & { isDefault?: boolean }> = []
  if (feedsRaw !== null) {
    try {
      const arr = JSON.parse(feedsRaw)
      if (!Array.isArray(arr)) throw new Error('not array')
      feeds = arr
        .map((item) => {
          if (typeof item === 'string' && item.trim()) return { id: item.trim(), label: item.trim() }
          if (item && typeof item === 'object') {
            const o = item as Record<string, unknown>
            const id = String(o.id ?? o.key ?? '').trim()
            const label = String(o.label ?? o.name ?? id).trim()
            if (id && label) return { id, label, isDefault: o.default === true }
          }
          return null
        })
        .filter((x): x is VideoSourceCatalogOption & { isDefault?: boolean } => x !== null)
    } catch {
      throw new Error('CRAWLER_FEEDS 常量不是有效的 JSON 数组')
    }
  }
  if (!feeds.length) {
    feeds = [{ id: 'default', label: '默认', isDefault: true }]
  }
  // 将 default: true 放到首位，便于默认选中
  feeds.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)))

  return {
    name,
    protocol: 'crawler.v3',
    feeds: feeds.map(({ id, label }) => ({ id, label })),
    contentRating,
    scriptPath: resolved,
    interpreter
  }
}

export function buildCrawlerV3Manifest(header: CrawlerV3Header): VideoSourceManifest {
  const hash = crypto.createHash('sha1').update(header.scriptPath.toLowerCase()).digest('hex').slice(0, 8)
  const slug = header.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return {
    id: `crawler-${slug || 'v3'}-${hash}`,
    name: header.name,
    version: '3.0.0',
    apiVersion: '1',
    kind: 'crawler-v3',
    contentRating: header.contentRating,
    description: `外部采集脚本（${path.basename(header.scriptPath)}）`,
    capabilities: { home: false, download: true, catalog: { categories: true } },
    network: { origins: [], mediaOrigins: ['https://*', 'http://*'], mode: 'http' },
    categories: header.feeds
  }
}

function assertSafeMediaRef(ref: unknown, fieldName: string): CrawlerV3MediaRef {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    throw new Error(`爬虫返回的 ${fieldName} 缺少有效对象`)
  }
  const o = ref as Record<string, unknown>
  if (o.type !== 'url') {
    throw new Error(`禁止爬虫自行下载本地文件：${fieldName}.type 必须为 "url"`)
  }
  const urlStr = String(o.url ?? '').trim()
  let parsed: URL
  try {
    parsed = new URL(urlStr)
  } catch {
    throw new Error(`爬虫返回的 ${fieldName}.url 不是合法链接`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error(`爬虫返回的 ${fieldName}.url 仅允许公网 HTTP(S) 链接`)
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(`已拦截爬虫返回的本机或内网 ${fieldName} 地址`)
  }
  const ALLOWED_CRAWLER_HEADERS = new Set(['referer', 'origin', 'user-agent', 'accept', 'accept-language'])
  const headers: Record<string, string> | undefined =
    o.headers && typeof o.headers === 'object'
      ? Object.fromEntries(
          Object.entries(o.headers as Record<string, unknown>).filter(
            ([k, v]) =>
              ALLOWED_CRAWLER_HEADERS.has(k.trim().toLowerCase()) &&
              typeof v === 'string' &&
              v.length <= 2048 &&
              !/[\r\n]/.test(k) &&
              !/[\r\n]/.test(v)
          ) as Array<[string, string]>
        )
      : undefined
  const format = o.format === 'hls' || /\.m3u8(?:\?|$)/i.test(parsed.href) ? 'hls' : 'direct'
  return { type: 'url', url: parsed.href, format, headers }
}

function isAlreadyInLibrary(db: SqlDb, sourceId: string, candidate: CrawlerV3Candidate): boolean {
  const keys = [candidate.discovery_key, candidate.source_id].filter((v): v is string => Boolean(v))
  for (const key of keys) {
    const found = db
      .prepare(
        `SELECT r.id FROM resource r
         LEFT JOIN video_meta m ON m.resource_id = r.id
         WHERE r.kind = 'video' AND r.is_archived = 0 AND (
           (m.remote_source_id = ? COLLATE NOCASE AND m.remote_id = ? COLLATE NOCASE)
           OR EXISTS (
             SELECT 1 FROM video_sources s
             WHERE s.resource_id = r.id AND s.provider = ? COLLATE NOCASE AND s.external_id = ? COLLATE NOCASE
           )
         )
         LIMIT 1`
      )
      .get(sourceId, key, sourceId, key)
    if (found) return true
  }
  return false
}

const activeCrawlers = new Map<string, ChildProcess>()

export function stopCrawlerV3Run(sourceId: string): boolean {
  const child = activeCrawlers.get(sourceId)
  if (!child) return false
  activeCrawlers.delete(sourceId)
  try {
    if (child.stdin && child.stdin.writable) {
      child.stdin.write(
        JSON.stringify({
          type: 'stop',
          request_id: `stop-${Date.now()}`,
          reason: 'user_stopped',
          deadline_at: new Date(Date.now() + 1000).toISOString()
        }) + '\n'
      )
    }
  } catch {
    /* best-effort */
  }
  setTimeout(() => {
    try {
      if (!child.killed && child.exitCode === null) child.kill('SIGKILL')
    } catch {
      /* best-effort */
    }
  }, 600)
  return true
}

export interface RunCrawlerV3Options {
  db: SqlDb
  sourceId: string
  scriptPath: string
  feed?: string
  cursor?: string
  limit?: number
  timeoutMs?: number
  /** 若开启则将 resolve 出的新作品直接收藏为 remote 记录 */
  collectToLibrary?: boolean
  category?: string
  collectionName?: string
  tags?: string[]
  /** 透传给 job.json network.proxy_url 及 HTTP(S)_PROXY 环境变量 */
  proxyUrl?: string
  /** 站点自定义 config 对象（写入 job.json） */
  config?: Record<string, unknown>
  /** 测试覆盖可执行程序路径（如 node / python） */
  commandOverride?: string
}

/**
 * 执行标准 crawler.v3 外部子进程两阶段协议（对齐 CRAWLER_PROTOCOL.md）：
 *   --job <job.json> → discover → page(items[].locator, next_cursor) → 宿主本地去重 → resolve → item → stop → stopped
 */
export async function runCrawlerV3(opts: RunCrawlerV3Options): Promise<CrawlerV3RunResult> {
  const header = parseCrawlerV3Header(opts.scriptPath)
  const feed = opts.feed && header.feeds.some((f) => f.id === opts.feed) ? opts.feed : header.feeds[0]?.id || 'default'
  const targetCount = Math.min(Math.max(1, Math.round(opts.limit ?? 20)), 200)
  const timeoutMs = Math.min(Math.max(2_000, opts.timeoutMs ?? 120_000), 600_000)
  const deadlineAt = Date.now() + timeoutMs

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-crawler-v3-'))
  const jobJsonPath = path.join(workDir, 'job.json')
  const taskId = `task-${crypto.randomUUID()}`
  const proxyUrl = String(opts.proxyUrl ?? '').trim()

  const jobPayload: Record<string, unknown> = {
    protocol: 'crawler.v3',
    task_id: taskId,
    crawler_id: opts.sourceId,
    feed_id: feed,
    work_dir: workDir,
    config: opts.config ?? {},
    network: proxyUrl ? { proxy_url: proxyUrl } : {}
  }
  fs.writeFileSync(jobJsonPath, JSON.stringify(jobPayload, null, 2), 'utf8')

  const cmd =
    opts.commandOverride ||
    (header.interpreter === 'node' ? process.execPath : process.platform === 'win32' ? 'python' : 'python3')
  const args =
    header.interpreter === 'python'
      ? ['-u', header.scriptPath, '--job', jobJsonPath]
      : [header.scriptPath, '--job', jobJsonPath]

  // Stop any previous run for the same source
  stopCrawlerV3Run(opts.sourceId)

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '',
    SYSTEMROOT: process.env.SYSTEMROOT || '',
    TEMP: process.env.TEMP || os.tmpdir(),
    TMP: process.env.TMP || os.tmpdir(),
    USERPROFILE: process.env.USERPROFILE || '',
    HOME: process.env.HOME || '',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    BAOYI_CRAWLER_PROTOCOL: 'crawler.v3',
    ...(header.interpreter === 'node' ? { ELECTRON_RUN_AS_NODE: '1' } : {})
  }
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl
    env.HTTPS_PROXY = proxyUrl
    env.http_proxy = proxyUrl
    env.https_proxy = proxyUrl
  }

  const child = spawn(cmd, args, {
    shell: false,
    windowsHide: true,
    cwd: workDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env
  })
  activeCrawlers.set(opts.sourceId, child)

  const stderrTail: string[] = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue
      stderrTail.push(line.slice(0, 500))
      if (stderrTail.length > 50) stderrTail.shift()
    }
  })

  let totalStdoutBytes = 0
  let stdoutExceeded = false
  const lineQueue: Array<Record<string, unknown>> = []
  let lineWaiter: ((val: Record<string, unknown> | null) => void) | null = null
  let streamClosed = false
  let protocolError: Error | null = null

  const pushLine = (obj: Record<string, unknown>) => {
    if (lineWaiter) {
      const w = lineWaiter
      lineWaiter = null
      w(obj)
    } else {
      lineQueue.push(obj)
    }
  }

  const closeQueue = (err?: Error) => {
    if (err && !protocolError) protocolError = err
    streamClosed = true
    if (lineWaiter) {
      const w = lineWaiter
      lineWaiter = null
      w(null)
    }
  }

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const bytes = Buffer.byteLength(line, 'utf8')
    if (bytes > MAX_LINE_BYTES) {
      stdoutExceeded = true
      closeQueue(new Error('外部爬虫单行输出超过 1 MB 上限，已强制终止'))
      try { child.kill('SIGKILL') } catch { /* best-effort */ }
      return
    }
    totalStdoutBytes += bytes + 1
    if (totalStdoutBytes > MAX_TOTAL_STDOUT_BYTES) {
      stdoutExceeded = true
      closeQueue(new Error('外部爬虫总输出超过 64 MB 上限，已强制终止'))
      try { child.kill('SIGKILL') } catch { /* best-effort */ }
      return
    }
    if (!line.trim()) return
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        pushLine(parsed as Record<string, unknown>)
      }
    } catch {
      closeQueue(new Error('外部爬虫 stdout 输出了非 JSONL 协议内容'))
      try { child.kill('SIGKILL') } catch { /* best-effort */ }
    }
  })
  rl.on('close', () => closeQueue())
  child.on('error', (err) => closeQueue(new Error(`启动外部爬虫进程失败：${err.message}`)))
  child.on('exit', () => closeQueue())

  const watchdog = setTimeout(() => {
    closeQueue(new Error('外部爬虫超出本次任务时限，已强制终止'))
    try { child.kill('SIGKILL') } catch { /* best-effort */ }
  }, timeoutMs + 500)

  const readNextMessage = async (maxWaitTs = deadlineAt): Promise<Record<string, unknown> | null> => {
    while (true) {
      if (Date.now() > maxWaitTs) {
        throw new Error('外部爬虫超出本次任务时限，已强制终止')
      }
      let msg: Record<string, unknown> | null
      if (lineQueue.length) {
        msg = lineQueue.shift()!
      } else {
        if (protocolError) throw protocolError
        if (streamClosed) return null
        msg = await new Promise<Record<string, unknown> | null>((resolve) => {
          lineWaiter = resolve
        })
        if (protocolError) throw protocolError
      }
      if (!msg) return null
      // 忽略保活 heartbeat 帧，继续等待最终响应
      if (msg.type === 'heartbeat') continue
      return msg
    }
  }

  let reqSeq = 0
  const nextReqId = () => `request-${++reqSeq}`
  const deadlineIso = () => new Date(deadlineAt).toISOString()

  const sendCommand = (cmdObj: Record<string, unknown>) => {
    if (!child.stdin.writable) throw new Error('外部爬虫进程输入流已关闭')
    child.stdin.write(JSON.stringify(cmdObj) + '\n')
  }

  const result: CrawlerV3RunResult = {
    sourceId: opts.sourceId,
    feed,
    discovered: 0,
    deduped: 0,
    resolved: 0,
    collected: 0,
    items: [],
    nextCursor: '',
    circuitBroken: false,
    itemErrors: [],
    stderrTail
  }

  let stopReason = 'target_reached'

  try {
    let cursor: string | null = opts.cursor && opts.cursor.trim() ? opts.cursor.trim() : null
    const seenInBatch = new Set<string>()
    let pageRound = 0

    while (result.resolved < targetCount && pageRound < MAX_DISCOVER_PAGES) {
      pageRound++
      if (Date.now() > deadlineAt) {
        result.circuitBroken = true
        result.circuitReason = '已达到本次任务时限，停止继续发现'
        stopReason = 'time_limit'
        break
      }

      const remainingNeed = targetCount - result.resolved
      const discoverLimit = Math.min(100, Math.max(remainingNeed, 24))
      const discoverReqId = nextReqId()

      sendCommand({
        type: 'discover',
        request_id: discoverReqId,
        cursor,
        limit: discoverLimit,
        deadline_at: deadlineIso()
      })

      const pageMsg = await readNextMessage()
      if (!pageMsg) {
        if (stderrTail.length) {
          result.circuitBroken = true
          result.circuitReason = stderrTail[stderrTail.length - 1]
        }
        break
      }

      const pType = String(pageMsg.type ?? '')
      if (pType === 'error') {
        const code = VALID_ERROR_CODES.has(pageMsg.code as CrawlerV3ErrorCode)
          ? (pageMsg.code as CrawlerV3ErrorCode)
          : 'source_unavailable'
        const message = String(pageMsg.message ?? '爬虫 discover 阶段返回错误')
        result.circuitBroken = true
        result.circuitReason = message
        result.itemErrors.push({ key: '', code, message })
        stopReason = 'source_error'
        break
      }

      if (pType !== 'page') {
        throw new Error(`爬虫返回了未预期的 discover 响应类型：${pType || '未知'}`)
      }

      const rawItems = Array.isArray(pageMsg.items) ? (pageMsg.items as Array<Record<string, unknown>>) : []
      const nextCursorVal =
        typeof pageMsg.next_cursor === 'string' && pageMsg.next_cursor.trim()
          ? pageMsg.next_cursor.trim()
          : null
      result.nextCursor = nextCursorVal ?? ''

      const candidates: CrawlerV3Candidate[] = []
      for (const rawItem of rawItems) {
        if (!rawItem || typeof rawItem !== 'object') continue
        const discoveryKey = String(rawItem.discovery_key ?? '').trim()
        if (!discoveryKey) continue
        const sourceItemId = typeof rawItem.source_id === 'string' && rawItem.source_id.trim()
          ? rawItem.source_id.trim()
          : undefined
        const locator =
          rawItem.locator && typeof rawItem.locator === 'object' && !Array.isArray(rawItem.locator)
            ? (rawItem.locator as Record<string, unknown>)
            : {}
        candidates.push({ discovery_key: discoveryKey, source_id: sourceItemId, locator })
      }
      result.discovered += candidates.length

      if (stdoutExceeded) break

      // Host-side deduplication before Phase 2
      const toResolve: CrawlerV3Candidate[] = []
      for (const c of candidates) {
        if (seenInBatch.has(c.discovery_key) || isAlreadyInLibrary(opts.db, opts.sourceId, c)) {
          result.deduped++
          continue
        }
        seenInBatch.add(c.discovery_key)
        toResolve.push(c)
      }

      // Phase 2: resolve ONLY uncollected candidates up to targetCount
      for (const candidate of toResolve) {
        if (result.resolved >= targetCount) break
        if (Date.now() > deadlineAt) {
          result.circuitBroken = true
          result.circuitReason = '已达到本次任务时限，停止后续解析'
          stopReason = 'time_limit'
          break
        }

        const resolveReqId = nextReqId()
        const candPayload: Record<string, unknown> = {
          discovery_key: candidate.discovery_key,
          locator: candidate.locator
        }
        if (candidate.source_id) candPayload.source_id = candidate.source_id

        sendCommand({
          type: 'resolve',
          request_id: resolveReqId,
          candidate: candPayload,
          deadline_at: deadlineIso()
        })

        const msg = await readNextMessage()
        if (!msg) break

        const type = String(msg.type ?? '')
        if (type === 'error') {
          const scope = msg.scope === 'source' ? 'source' : 'item'
          const code = VALID_ERROR_CODES.has(msg.code as CrawlerV3ErrorCode)
            ? (msg.code as CrawlerV3ErrorCode)
            : 'parse_failed'
          const message = String(msg.message ?? '解析失败')
          if (scope === 'source' || code === 'auth_required' || code === 'rate_limited') {
            result.circuitBroken = true
            result.circuitReason = message
            stopReason = 'source_error'
            break
          }
          result.itemErrors.push({ key: candidate.discovery_key, code, message })
          continue
        }

        if (type === 'item') {
          const media = assertSafeMediaRef(msg.media, 'media')
          let thumbnail: CrawlerV3MediaRef | undefined
          if (msg.thumbnail) {
            try { thumbnail = assertSafeMediaRef(msg.thumbnail, 'thumbnail') }
            catch (cause) { result.itemErrors.push({ key: candidate.discovery_key, code: 'parse_failed', message: `封面不可用，已保留作品：${cause instanceof Error ? cause.message : String(cause)}` }) }
          }
          const detailUrl =
            typeof msg.detail_url === 'string' && /^https?:\/\//i.test(msg.detail_url.trim())
              ? msg.detail_url.trim()
              : undefined
          const sourceItemId = String(msg.source_id ?? candidate.source_id ?? candidate.discovery_key).trim()
          const resolvedItem: CrawlerV3ResolvedItem = {
            discovery_key: String(msg.discovery_key ?? candidate.discovery_key).trim(),
            source_id: sourceItemId,
            title: String(msg.title ?? sourceItemId).trim() || sourceItemId,
            description: typeof msg.description === 'string' ? msg.description : undefined,
            author: typeof msg.author === 'string' ? msg.author.trim() : undefined,
            duration_seconds: Number(msg.duration_seconds) > 0 ? Math.round(Number(msg.duration_seconds)) : undefined,
            media,
            thumbnail,
            detail_url: detailUrl,
            tags: Array.isArray(msg.tags) ? msg.tags.map(String).filter(Boolean) : undefined
          }
          result.resolved++
          result.items.push(resolvedItem)
          if (opts.collectToLibrary === true) {
            collectOnlineVideo(opts.db, {
              sourceId: opts.sourceId,
              itemId: resolvedItem.discovery_key,
              title: resolvedItem.title,
              description: resolvedItem.description,
              coverUrl: resolvedItem.thumbnail?.url || '',
              playUrl: resolvedItem.media.url,
              pageUrl: resolvedItem.detail_url,
              studio: resolvedItem.author,
              durationSec: resolvedItem.duration_seconds,
              category: opts.category || (header.contentRating === 'adult' ? '里番' : '其他'),
              collectionName: opts.collectionName,
              tags: [...new Set([...(resolvedItem.tags ?? []), ...(opts.tags ?? [])])],
              skipDetailFetch: true
            })
            result.collected++
          }
        }
      }

      if (result.circuitBroken || stdoutExceeded) break
      if (!nextCursorVal || nextCursorVal === cursor) {
        stopReason = 'exhausted'
        break
      }
      cursor = nextCursorVal
    }

    // Graceful stop handshake per CRAWLER_PROTOCOL.md
    if (child.exitCode === null && !child.killed && child.stdin.writable) {
      try {
        sendCommand({
          type: 'stop',
          request_id: nextReqId(),
          reason: stopReason,
          deadline_at: new Date(Date.now() + 1000).toISOString()
        })
        await Promise.race([
          readNextMessage(Date.now() + 900).catch(() => null),
          new Promise<void>((r) => setTimeout(r, 900))
        ])
      } catch {
        /* best-effort graceful stop */
      }
    }

    return result
  } finally {
    clearTimeout(watchdog)
    activeCrawlers.delete(opts.sourceId)
    rl.close()
    try {
      child.stdin.end()
    } catch {
      /* best-effort */
    }
    try {
      if (!child.killed && child.exitCode === null) child.kill('SIGKILL')
    } catch {
      /* best-effort */
    }
    try {
      fs.rmSync(workDir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
}
