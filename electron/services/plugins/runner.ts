import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SqlDb } from '../storage/schema.ts'
import { assertNoSymlinkAncestors, assertSafeUserDirectory } from '../system/safe-dir.ts'
import { locateFfmpeg } from '../../kinds/video/download/ffmpeg.ts'
import type {
  ToolPluginJob,
  ToolPluginManifest,
  ToolPluginRunRequest
} from '../../../src/types/tool-plugin.ts'
import { listAllToolPlugins, validateExternalFfmpegArgs } from './registry.ts'

const MAX_JOBS = 30
const SAFE_TIME_RE = /^(?:\d+(?:\.\d+)?|\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/
const HASH_CHUNK_BYTES = 256 * 1024

interface OutputFileIdentity {
  path: string
  size: bigint
  mtimeMs: bigint
  dev: bigint
  ino: bigint
  fingerprint: string
}

function parseDurationSeconds(stderr: string): number {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr)
  if (!m) return 0
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

function parseTimeStringSeconds(raw: string): number {
  const clean = raw.trim()
  if (/^\d+(?:\.\d+)?$/.test(clean)) return Number(clean)
  const parts = clean.split(':').map(Number)
  if (parts.length === 3 && parts.every(Number.isFinite)) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2]
  }
  if (parts.length === 2 && parts.every(Number.isFinite)) {
    return parts[0] * 60 + parts[1]
  }
  return 0
}

/** 仅允许本地 file 协议读取探测文件，防止特制媒体/清单触发外链请求 */
function probeMediaDuration(ffmpegPath: string, filePath: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath, ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file', '-i', filePath], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    })
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* best-effort */ }
      resolve(0)
    }, 6000)
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-8192)
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(0)
    })
    child.on('close', () => {
      clearTimeout(timer)
      resolve(parseDurationSeconds(stderr))
    })
  })
}

/** 在每个 -i 输入选项前显式注入 -protocol_whitelist file，底层阻断一切网络与非本地文件协议 */
function withLocalFileProtocolOnly(args: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-i') {
      out.push('-protocol_whitelist', 'file')
    }
    out.push(args[i])
  }
  return out
}

function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\0]/g, '_').replace(/\.+$/, '').trim()
  return cleaned || 'output'
}

function candidateOutputPath(dir: string, filename: string, index: number): string {
  const parsed = path.parse(sanitizeFilename(filename))
  const ext = parsed.ext || '.mp4'
  const base = parsed.name || 'output'
  return index === 0 ? path.join(dir, `${base}${ext}`) : path.join(dir, `${base}_${index}${ext}`)
}

function pickPreviewOutputPath(dir: string, filename: string, reserved: ReadonlySet<string>): string {
  for (let n = 0; n < 1000; n++) {
    const candidate = candidateOutputPath(dir, filename, n)
    if (!reserved.has(candidate.toLowerCase()) && !fs.existsSync(candidate)) {
      return candidate
    }
  }
  const parsed = path.parse(sanitizeFilename(filename))
  return path.join(dir, `${parsed.name || 'output'}_${randomUUID().slice(0, 6)}${parsed.ext || '.mp4'}`)
}

/**
 * 以原子防覆盖方式将临时输出文件落盘到目标目录：
 * - 优先使用 `fs.linkSync`（NTFS/POSIX 原子硬链，目标存在立即报 EEXIST，绝不覆盖）；
 * - 若目标卷不支持硬链（如 FAT32/exFAT 返回 EPERM/ENOTSUP/EXDEV），自动降级为 `openSync('wx')` 原子独占建文件并流式写入；
 * - 遇重名自动递增 `_1`、`_2` 后缀重试，直至真正落盘成功。
 */
function publishTempOutputAtomically(tempPath: string, outputDir: string, preferredFilename: string): string {
  const tryPublishAt = (candidate: string): boolean => {
    try {
      fs.linkSync(tempPath, candidate)
      try { fs.unlinkSync(tempPath) } catch { /* best-effort */ }
      return true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EEXIST') return false
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(code ?? '')) {
        throw err
      }
      // 降级：独占创建（O_CREAT | O_EXCL）同样保证原子不覆盖
      let dstFd = -1
      let srcFd = -1
      try {
        dstFd = fs.openSync(candidate, 'wx')
      } catch (openErr) {
        if ((openErr as NodeJS.ErrnoException)?.code === 'EEXIST') return false
        throw openErr
      }
      try {
        srcFd = fs.openSync(tempPath, 'r')
        const buf = Buffer.allocUnsafe(256 * 1024)
        for (;;) {
          const n = fs.readSync(srcFd, buf, 0, buf.length, null)
          if (n <= 0) break
          let written = 0
          while (written < n) {
            written += fs.writeSync(dstFd, buf, written, n - written)
          }
        }
        fs.fsyncSync(dstFd)
        fs.closeSync(dstFd)
        dstFd = -1
        fs.closeSync(srcFd)
        srcFd = -1
        try { fs.unlinkSync(tempPath) } catch { /* best-effort */ }
        return true
      } catch (copyErr) {
        if (srcFd >= 0) try { fs.closeSync(srcFd) } catch { /* best-effort */ }
        if (dstFd >= 0) try { fs.closeSync(dstFd) } catch { /* best-effort */ }
        try { fs.unlinkSync(candidate) } catch { /* best-effort */ }
        throw copyErr
      }
    }
  }

  for (let n = 0; n < 1000; n++) {
    const candidate = candidateOutputPath(outputDir, preferredFilename, n)
    if (tryPublishAt(candidate)) return candidate
  }

  const parsed = path.parse(sanitizeFilename(preferredFilename))
  const fallback = path.join(outputDir, `${parsed.name || 'output'}_${randomUUID().slice(0, 8)}${parsed.ext || '.mp4'}`)
  if (tryPublishAt(fallback)) return fallback
  throw new Error('输出目录同名文件过多，未能分配安全文件名')
}

/** 异步流式计算生成文件的全内容 SHA-256 与节点身份，不阻塞主进程且覆盖文件任意字节改动 */
async function computeOutputIdentity(filePath: string): Promise<OutputFileIdentity> {
  const resolved = path.resolve(filePath)
  const lst = await fs.promises.lstat(resolved, { bigint: true })
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error('目标位置不是常规本地文件')
  }
  const handle = await fs.promises.open(resolved, 'r')
  try {
    const st = await handle.stat({ bigint: true })
    if (!st.isFile()) throw new Error('目标位置不是常规本地文件')
    if (lst.ino > 0n && st.ino > 0n && lst.ino !== st.ino) {
      throw new Error('目标文件在读取核验期间发生变化')
    }
    const hash = createHash('sha256')
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
    let offset = 0
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset)
      if (bytesRead <= 0) break
      hash.update(buf.subarray(0, bytesRead))
      offset += bytesRead
    }
    return {
      path: resolved,
      size: st.size,
      mtimeMs: st.mtimeMs,
      dev: st.dev,
      ino: st.ino,
      fingerprint: hash.digest('hex')
    }
  } finally {
    await handle.close()
  }
}

function identitiesMatch(expected: OutputFileIdentity, live: OutputFileIdentity): boolean {
  if (expected.size !== live.size) return false
  if (expected.fingerprint !== live.fingerprint) return false
  const mtimeDiff = expected.mtimeMs >= live.mtimeMs ? expected.mtimeMs - live.mtimeMs : live.mtimeMs - expected.mtimeMs
  if (mtimeDiff > 1n) return false
  if (expected.ino > 0n && live.ino > 0n && (expected.ino !== live.ino || expected.dev !== live.dev)) {
    return false
  }
  return true
}

/** 将 Windows 路径安全转义为 FFmpeg libass/subtitles 滤镜可识别格式 */
function escapeFfmpegFilterPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
}

interface BuiltPlan {
  args: string[]
  preferredFilename: string
  expectedDurationSec?: number
  cleanupFiles: string[]
}

function normalizeParams(
  plugin: ToolPluginManifest,
  rawParams: Record<string, string | number | boolean>
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  for (const def of plugin.params) {
    const incoming = rawParams[def.key]
    if (def.type === 'boolean') {
      out[def.key] = incoming === undefined ? Boolean(def.default) : Boolean(incoming)
      continue
    }
    if (def.type === 'number') {
      const n = incoming === undefined || incoming === '' ? Number(def.default) : Number(incoming)
      if (!Number.isFinite(n)) throw new Error(`参数「${def.label}」需填写有效数字`)
      if (def.min !== undefined && n < def.min) throw new Error(`参数「${def.label}」不能小于 ${def.min}`)
      if (def.max !== undefined && n > def.max) throw new Error(`参数「${def.label}」不能大于 ${def.max}`)
      out[def.key] = n
      continue
    }
    const str = String(incoming === undefined ? def.default : incoming).trim()
    if (def.type === 'select' && def.options?.length) {
      if (!def.options.some((o) => o.value === str)) {
        throw new Error(`参数「${def.label}」的选项无效`)
      }
    }
    if (def.type === 'file') {
      const active = !def.showWhen || out[def.showWhen.key] === def.showWhen.equals
      if (active && def.required && !str) throw new Error(`请先选择「${def.label}」`)
      if (str) {
        let safeFile: string
        try {
          safeFile = assertNoSymlinkAncestors(str, def.label, { expect: 'file', allowNonExistent: false })
        } catch {
          throw new Error(`找不到所选文件：${def.label}`)
        }
        if (def.accept?.length) {
          const ext = path.extname(safeFile).toLowerCase()
          if (!def.accept.includes(ext)) {
            throw new Error(`「${def.label}」仅支持 ${def.accept.join(' / ')} 格式`)
          }
        }
        out[def.key] = safeFile
        continue
      }
    } else if (def.required && !str) {
      throw new Error(`请填写「${def.label}」`)
    }
    out[def.key] = str
  }
  return out
}

function buildBuiltinPlan(
  plugin: ToolPluginManifest,
  inputPath: string,
  params: Record<string, string | number | boolean>,
  tempOutputPathForExt: (ext: string) => { tmp: string; preferredFilename: string }
): BuiltPlan {
  const stem = path.parse(inputPath).name

  if (plugin.id === 'builtin.video-extract-audio') {
    const format = String(params.format || 'mp3')
    const quality = String(params.quality || '320k')
    const aacCopy = Boolean(params.aacCopy)
    const { tmp, preferredFilename } = tempOutputPathForExt(`.${format}`)
    const args = ['-i', inputPath, '-vn']
    if (format === 'mp3') {
      args.push('-c:a', 'libmp3lame', '-b:a', quality, tmp)
    } else if (format === 'm4a') {
      if (aacCopy) args.push('-c:a', 'copy', '-movflags', '+faststart', tmp)
      else args.push('-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tmp)
    } else if (format === 'flac') {
      args.push('-c:a', 'flac', tmp)
    } else {
      args.push('-c:a', 'pcm_s16le', tmp)
    }
    return { args, preferredFilename: preferredFilename || `${stem}_audio.${format}`, cleanupFiles: [] }
  }

  if (plugin.id === 'builtin.video-compress') {
    const codec = String(params.codec || 'h264')
    const quality = String(params.quality || 'balanced')
    const resolution = String(params.resolution || 'original')
    const audioBitrate = String(params.audioBitrate || '128k')
    const { tmp, preferredFilename } = tempOutputPathForExt('.mp4')
    const crf = quality === 'high' ? '20' : quality === 'small' ? '28' : '24'
    const args = ['-i', inputPath]
    if (resolution === '1080p') {
      args.push('-vf', "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2")
    } else if (resolution === '720p') {
      args.push('-vf', "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2")
    }
    if (codec === 'h265') {
      args.push('-c:v', 'libx265', '-crf', crf, '-preset', 'medium', '-tag:v', 'hvc1')
    } else {
      args.push('-c:v', 'libx264', '-crf', crf, '-preset', 'medium', '-pix_fmt', 'yuv420p')
    }
    if (audioBitrate === 'copy') args.push('-c:a', 'copy')
    else args.push('-c:a', 'aac', '-b:a', audioBitrate)
    args.push('-movflags', '+faststart', tmp)
    return { args, preferredFilename: preferredFilename || `${stem}_compressed.mp4`, cleanupFiles: [] }
  }

  if (plugin.id === 'builtin.video-add-subtitle') {
    const subPath = String(params.subtitleFile || '')
    const mode = String(params.mode || 'soft')
    const container = mode === 'soft' ? String(params.container || 'mkv') : 'mp4'
    const fontSize = Math.max(12, Math.min(48, Number(params.fontSize) || 22))
    const { tmp, preferredFilename } = tempOutputPathForExt(`.${container}`)

    if (mode === 'soft') {
      const subCodec = container === 'mp4' ? 'mov_text' : 'copy'
      const args = [
        '-i',
        inputPath,
        '-i',
        subPath,
        '-map',
        '0:v',
        '-map',
        '0:a?',
        '-map',
        '1:0',
        '-c:v',
        'copy',
        '-c:a',
        'copy',
        '-c:s',
        subCodec,
        ...(container === 'mp4' ? ['-movflags', '+faststart'] : []),
        tmp
      ]
      return { args, preferredFilename: preferredFilename || `${stem}_subtitled.${container}`, cleanupFiles: [] }
    }

    // 硬字幕烧录：把字幕复制到纯 ASCII 临时文件，彻底规避 Windows 中文/方括号/单引号路径转义坑
    const subExt = path.extname(subPath).toLowerCase() || '.srt'
    const tempSub = path.join(os.tmpdir(), `baoyi_sub_${randomUUID().replace(/-/g, '')}${subExt}`)
    fs.copyFileSync(subPath, tempSub)
    const escaped = escapeFfmpegFilterPath(tempSub)
    const filter =
      subExt === '.ass' || subExt === '.ssa'
        ? `ass='${escaped}'`
        : `subtitles='${escaped}':force_style='FontSize=${fontSize},Outline=1'`
    const args = [
      '-i',
      inputPath,
      '-vf',
      filter,
      '-c:v',
      'libx264',
      '-crf',
      '22',
      '-preset',
      'medium',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'copy',
      '-movflags',
      '+faststart',
      tmp
    ]
    return { args, preferredFilename: preferredFilename || `${stem}_subtitled.mp4`, cleanupFiles: [tempSub] }
  }

  if (plugin.id === 'builtin.video-trim-clip') {
    const startTime = String(params.startTime || '00:00:00').trim()
    const duration = String(params.duration || '00:00:30').trim()
    const mode = String(params.mode || 'fast')
    if (!SAFE_TIME_RE.test(startTime)) throw new Error('开始时间格式不正确，请使用 00:01:20 或秒数（如 80）')
    if (!SAFE_TIME_RE.test(duration)) throw new Error('截取时长格式不正确，请使用 00:00:30 或秒数（如 30）')
    const expectedDurationSec = parseTimeStringSeconds(duration)
    if (expectedDurationSec <= 0) throw new Error('截取时长必须大于 0 秒')
    const { tmp, preferredFilename } = tempOutputPathForExt('.mp4')
    const args =
      mode === 'accurate'
        ? ['-ss', startTime, '-i', inputPath, '-t', duration, '-c:v', 'libx264', '-crf', '20', '-preset', 'medium', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tmp]
        : ['-ss', startTime, '-i', inputPath, '-t', duration, '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', tmp]
    return { args, preferredFilename: preferredFilename || `${stem}_clip.mp4`, expectedDurationSec, cleanupFiles: [] }
  }

  throw new Error(`未找到内置插件执行器：${plugin.id}`)
}

function buildExternalPlan(
  plugin: ToolPluginManifest,
  inputPath: string,
  params: Record<string, string | number | boolean>,
  tempOutputPathForExt: (ext: string, renderedName: string) => { tmp: string; preferredFilename: string }
): BuiltPlan {
  // 执行前再次校验外置清单本身（防止手工修改磁盘 plugin.json 后绕过导入校验）
  const templateArgs = validateExternalFfmpegArgs(plugin.args || [], {
    phase: 'manifest',
    params: plugin.params
  })

  const stem = path.parse(inputPath).name
  const renderedName = sanitizeFilename(
    plugin.output.template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (_match, token: string) => {
      if (token === 'stem') return stem
      if (token.startsWith('param.')) {
        const key = token.slice(6)
        return String(params[key] ?? '')
      }
      if (token in params) return String(params[token] ?? '')
      return ''
    })
  )
  const ext = path.extname(renderedName) || '.mp4'
  const { tmp, preferredFilename } = tempOutputPathForExt(ext, renderedName)

  const allowedInputs = new Set<string>([inputPath])
  for (const def of plugin.params) {
    if (def.type === 'file') {
      const fileVal = String(params[def.key] || '').trim()
      if (fileVal) allowedInputs.add(fileVal)
    }
  }

  const expandedArgs = templateArgs.map((raw) => {
    if (raw === '{input}') return inputPath
    if (raw === '{output}') return tmp
    return raw.replace(/\{param\.([a-zA-Z0-9_]+)\}/g, (_m, key: string) => {
      const val = params[key]
      if (val === undefined) throw new Error(`插件模板引用了未定义参数：${key}`)
      const str = String(val)
      if (/[\r\n\0]/.test(str)) throw new Error(`参数「${key}」包含不支持的字符`)
      return str
    })
  })

  // 展开后再走一遍严格参数解析与协议/输出/滤镜复核，彻底杜绝通过参数值间接注入网络地址或越界输出
  const safeArgs = validateExternalFfmpegArgs(expandedArgs, {
    phase: 'expanded',
    params: plugin.params,
    allowedInputs,
    expectedOutput: tmp
  })

  const durationVal = params.duration ? parseTimeStringSeconds(String(params.duration)) : 0
  return {
    args: safeArgs,
    preferredFilename,
    ...(durationVal > 0 ? { expectedDurationSec: durationVal } : {}),
    cleanupFiles: []
  }
}

export interface ToolPluginRunnerDeps {
  getDb: () => SqlDb
  getVaultDir: () => string
  getFfmpegConfig: () => string
  getProtectedRoots: () => string[]
  onProgress?: (job: ToolPluginJob) => void
  trashFile?: (filePath: string) => Promise<void>
}

export class ToolPluginService {
  private jobs = new Map<string, ToolPluginJob>()
  private controllers = new Map<string, AbortController>()
  private reservedOutputs = new Set<string>()
  private outputIdentities = new Map<string, OutputFileIdentity>()
  private undoingJobs = new Set<string>()
  private readonly deps: ToolPluginRunnerDeps

  constructor(deps: ToolPluginRunnerDeps) {
    this.deps = deps
  }

  getEnvironment() {
    const configured = this.deps.getFfmpegConfig()
    let ffmpegPath = ''
    try {
      ffmpegPath = locateFfmpeg(configured) || ''
    } catch {
      ffmpegPath = ''
    }
    return {
      ffmpegReady: Boolean(ffmpegPath),
      ffmpegPath,
      pluginsDir: path.join(path.resolve(this.deps.getVaultDir()), 'plugins')
    }
  }

  listJobs(): ToolPluginJob[] {
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  getJob(jobId: string): ToolPluginJob | undefined {
    return this.jobs.get(jobId)
  }

  private trimHistory() {
    const sorted = this.listJobs()
    for (const stale of sorted.slice(MAX_JOBS)) {
      if (stale.status !== 'running') {
        this.jobs.delete(stale.id)
        this.outputIdentities.delete(stale.id)
      }
    }
  }

  private emit(job: ToolPluginJob) {
    this.deps.onProgress?.({ ...job })
  }

  cancel(jobId: string): boolean {
    const ctrl = this.controllers.get(jobId)
    if (!ctrl) return false
    ctrl.abort(new Error('用户已手动停止任务'))
    return true
  }

  shutdown(): void {
    for (const [id, ctrl] of this.controllers) {
      ctrl.abort(new Error('应用退出，已停止正在运行的工具任务'))
      this.controllers.delete(id)
    }
  }

  async undoOutput(jobId: string): Promise<{ removed: boolean; job: ToolPluginJob }> {
    const job = this.jobs.get(jobId)
    if (!job) throw new Error('找不到这条工具执行记录')
    if (job.status !== 'completed' || !job.outputPath) {
      throw new Error('该记录没有可撤回的生成文件')
    }
    if (job.outputRemoved) return { removed: false, job: { ...job } }
    if (this.undoingJobs.has(jobId)) {
      throw new Error('正在撤回该生成文件，请稍候')
    }
    // 双重保险：绝不允许删除原始输入文件
    if (path.resolve(job.outputPath).toLowerCase() === path.resolve(job.inputPath).toLowerCase()) {
      throw new Error('安全保护：不能删除原始输入文件')
    }

    const expectedIdentity = this.outputIdentities.get(jobId)
    if (!expectedIdentity || expectedIdentity.path.toLowerCase() !== path.resolve(job.outputPath).toLowerCase()) {
      throw new Error('找不到该生成文件的核验记录，为防止误删已取消撤回')
    }

    this.undoingJobs.add(jobId)
    try {
      let lst: fs.BigIntStats
      try {
        lst = fs.lstatSync(job.outputPath, { bigint: true })
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          job.outputRemoved = true
          this.outputIdentities.delete(jobId)
          return { removed: false, job: { ...job } }
        }
        throw err
      }
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error('当前位置已不再是本次生成的媒体文件，为防止误删已保留现状')
      }

      const liveIdentity = await computeOutputIdentity(job.outputPath)
      if (!identitiesMatch(expectedIdentity, liveIdentity)) {
        throw new Error('该文件在生成后已被修改或替换为其他文件，为防止误删已保留当前文件')
      }

      // 回收前二次复核 inode / size / mtime，尽量缩小校验到回收之间的竞态窗口
      const recheck = fs.lstatSync(job.outputPath, { bigint: true })
      if (
        recheck.isSymbolicLink() ||
        !recheck.isFile() ||
        recheck.size !== liveIdentity.size ||
        recheck.mtimeMs !== liveIdentity.mtimeMs ||
        (liveIdentity.ino > 0n && recheck.ino > 0n && recheck.ino !== liveIdentity.ino) ||
        (liveIdentity.dev > 0n && recheck.dev > 0n && recheck.dev !== liveIdentity.dev)
      ) {
        throw new Error('该文件在撤回期间发生变化，为防止误删已保留当前文件')
      }

      if (this.deps.trashFile) {
        await this.deps.trashFile(job.outputPath)
      } else {
        fs.unlinkSync(job.outputPath)
      }
      job.outputRemoved = true
      this.outputIdentities.delete(jobId)
      this.emit(job)
      return { removed: true, job: { ...job } }
    } finally {
      this.undoingJobs.delete(jobId)
    }
  }

  /** 校验参数并后台启动执行，立即返回已创建的 running 任务与完成 Promise（供 IPC 非阻塞调用与单测 await） */
  start(request: ToolPluginRunRequest): { job: ToolPluginJob; done: Promise<ToolPluginJob> } {
    const db = this.deps.getDb()
    const vaultDir = this.deps.getVaultDir()
    const plugins = listAllToolPlugins(db, vaultDir)
    const plugin = plugins.find((p) => p.id === request.pluginId)
    if (!plugin) throw new Error('找不到对应的工具插件，请刷新后重试')
    if (!plugin.enabled) throw new Error(`插件「${plugin.name}」当前已停用，请先启用再运行`)

    const ffmpegPath = locateFfmpeg(this.deps.getFfmpegConfig())
    if (!ffmpegPath) {
      throw new Error('尚未检测到本机 FFmpeg，请先在「设置 → 通用设置 → 工具插件」中指定 ffmpeg.exe 路径')
    }

    const rawInput = String(request.inputPath || '').trim()
    if (!rawInput || !fs.existsSync(rawInput)) {
      throw new Error('找不到所选的输入文件，请确认文件仍在原位')
    }
    let inputPath: string
    try {
      inputPath = assertNoSymlinkAncestors(rawInput, '输入文件', { expect: 'file', allowNonExistent: false })
    } catch {
      throw new Error('请选择实际的本地媒体文件（不支持目录或符号链接）')
    }
    const inputStat = fs.lstatSync(inputPath)
    if (!inputStat.isFile() || inputStat.isSymbolicLink()) {
      throw new Error('请选择实际的本地媒体文件（不支持目录或符号链接）')
    }
    const inputExt = path.extname(inputPath).toLowerCase()
    if (plugin.input.accept.length && !plugin.input.accept.includes(inputExt)) {
      throw new Error(`插件「${plugin.name}」仅支持 ${plugin.input.accept.join(' / ')} 格式文件`)
    }

    const outputDir = request.outputDir?.trim()
      ? assertSafeUserDirectory(request.outputDir, {
          label: '输出目录',
          protectedRoots: this.deps.getProtectedRoots(),
          allowNonExistent: true
        })
      : assertNoSymlinkAncestors(path.dirname(inputPath), '输出目录', { expect: 'dir', allowNonExistent: false })
    fs.mkdirSync(outputDir, { recursive: true })

    const params = normalizeParams(plugin, request.params || {})
    const stem = path.parse(inputPath).name
    let previewOutputPath = ''
    let preferredFilename = ''
    let tempOutputPath = ''

    const allocatePaths = (ext: string, explicitName?: string) => {
      const cleanExt = ext.startsWith('.') ? ext : `.${ext}`
      const defaultBase =
        explicitName ||
        sanitizeFilename(
          plugin.output.template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (_m, token: string) => {
            if (token === 'stem') return stem
            if (token.startsWith('param.')) return String(params[token.slice(6)] ?? '')
            return String(params[token] ?? '')
          })
        )
      preferredFilename = path.extname(defaultBase) ? defaultBase : `${defaultBase}${cleanExt}`
      previewOutputPath = pickPreviewOutputPath(outputDir, preferredFilename, this.reservedOutputs)
      tempOutputPath = path.join(outputDir, `.baoyi-tool-${randomUUID().replace(/-/g, '')}${cleanExt}`)
      return { tmp: tempOutputPath, preferredFilename }
    }

    const plan =
      plugin.origin === 'builtin'
        ? buildBuiltinPlan(plugin, inputPath, params, (ext) => allocatePaths(ext))
        : buildExternalPlan(plugin, inputPath, params, (ext, rendered) => allocatePaths(ext, rendered))

    const reservedKey = previewOutputPath.toLowerCase()
    this.reservedOutputs.add(reservedKey)

    const jobId = randomUUID()
    const startedAt = Date.now()
    const job: ToolPluginJob = {
      id: jobId,
      pluginId: plugin.id,
      pluginName: plugin.name,
      inputPath,
      outputPath: previewOutputPath,
      status: 'running',
      progress: 0,
      speed: '',
      elapsedMs: 0,
      inputSize: inputStat.size,
      outputSize: 0,
      createdAt: startedAt
    }
    this.jobs.set(jobId, job)
    this.trimHistory()
    this.emit(job)

    const ctrl = new AbortController()
    this.controllers.set(jobId, ctrl)

    const done = (async (): Promise<ToolPluginJob> => {
      try {
        const probedSec = await probeMediaDuration(ffmpegPath, inputPath)
        const targetDurationSec =
          plan.expectedDurationSec && probedSec > 0
            ? Math.min(plan.expectedDurationSec, probedSec)
            : plan.expectedDurationSec || probedSec

        await new Promise<void>((resolve, reject) => {
          const safeFfmpegArgs = withLocalFileProtocolOnly(plan.args)
          const fullArgs = ['-n', '-hide_banner', '-nostdin', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', ...safeFfmpegArgs]
          const child = spawn(ffmpegPath, fullArgs, {
            cwd: outputDir,
            windowsHide: true,
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe']
          })
          let stderr = ''
          let stdoutBuf = ''
          let lastEmit = 0

          const onAbort = () => {
            try { child.kill() } catch { /* best-effort */ }
          }
          ctrl.signal.addEventListener('abort', onAbort, { once: true })
          if (ctrl.signal.aborted) onAbort()

          child.stdout?.on('data', (chunk) => {
            stdoutBuf += String(chunk)
            const lines = stdoutBuf.split(/\r?\n/)
            stdoutBuf = lines.pop() ?? ''
            let changed = false
            for (const line of lines) {
              const idx = line.indexOf('=')
              if (idx < 0) continue
              const k = line.slice(0, idx).trim()
              const v = line.slice(idx + 1).trim()
              if (k === 'out_time_us' || k === 'out_time_ms') {
                const us = Number(v)
                if (Number.isFinite(us) && us >= 0 && targetDurationSec > 0) {
                  const pct = Math.min(99, Math.max(0, Math.round((us / 1_000_000 / targetDurationSec) * 100)))
                  if (pct !== job.progress) {
                    job.progress = pct
                    changed = true
                  }
                }
              } else if (k === 'speed' && v && v !== 'N/A') {
                job.speed = v
                changed = true
              } else if (k === 'progress' && v === 'end') {
                job.progress = 100
                changed = true
              }
            }
            const now = Date.now()
            if (changed && now - lastEmit >= 160) {
              job.elapsedMs = now - startedAt
              lastEmit = now
              this.emit(job)
            }
          })

          child.stderr?.on('data', (chunk) => {
            stderr = (stderr + String(chunk)).slice(-2000)
          })
          child.on('error', (err) => {
            ctrl.signal.removeEventListener('abort', onAbort)
            reject(err)
          })
          child.on('close', (code) => {
            ctrl.signal.removeEventListener('abort', onAbort)
            if (ctrl.signal.aborted) {
              return reject(ctrl.signal.reason instanceof Error ? ctrl.signal.reason : new Error('已取消'))
            }
            if (code === 0) return resolve()
            reject(new Error(`处理失败：${stderr.trim() || `FFmpeg 退出码 ${code}`}`))
          })
        })

        if (!fs.existsSync(tempOutputPath)) {
          throw new Error('处理未生成输出文件，请检查原视频音轨或参数设置')
        }
        const publishedPath = publishTempOutputAtomically(tempOutputPath, outputDir, plan.preferredFilename)
        const identity = await computeOutputIdentity(publishedPath)
        this.outputIdentities.set(jobId, identity)
        job.outputPath = publishedPath
        job.status = 'completed'
        job.progress = 100
        job.outputSize = Number(identity.size)
        job.elapsedMs = Date.now() - startedAt
        job.finishedAt = Date.now()
        this.emit(job)
        return { ...job }
      } catch (cause) {
        try { if (tempOutputPath && fs.existsSync(tempOutputPath)) fs.rmSync(tempOutputPath, { force: true }) } catch { /* best-effort */ }
        job.status = ctrl.signal.aborted ? 'cancelled' : 'failed'
        job.error = cause instanceof Error ? cause.message : String(cause)
        job.elapsedMs = Date.now() - startedAt
        job.finishedAt = Date.now()
        this.emit(job)
        throw cause
      } finally {
        this.reservedOutputs.delete(reservedKey)
        this.controllers.delete(jobId)
        for (const file of plan.cleanupFiles) {
          try { fs.rmSync(file, { force: true }) } catch { /* best-effort */ }
        }
      }
    })()

    return { job: { ...job }, done }
  }

  async run(request: ToolPluginRunRequest): Promise<ToolPluginJob> {
    return this.start(request).done
  }
}
