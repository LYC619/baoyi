/**
 * 识别「不通过抱一启动」的外部软件使用时间。
 *
 * 综合三个免管理员权限的本地来源：
 * 1. Windows UserAssist 注册表（HKCU\...\Explorer\UserAssist）：
 *    记录通过桌面快捷方式、开始菜单、任务栏、资源管理器双击打开的程序及精确最后运行时间，
 *    即使当时「抱一」没有运行也能读到。
 * 2. 当前正在运行的进程路径：
 *    捕获命令行、第三方启动器或开机自启拉起的正在运行程序。
 * 3. 软件目录配置文件 mtime（readExternalActiveAtAsync）：
 *    补充记录目录内配置/状态文件被改写的时间。
 *
 * 纯逻辑部分不依赖 electron / sqlite，可由 selfcheck 直接导入测试。
 */

import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Windows FILETIME 纪元（1601-01-01）到 Unix 纪元（1970-01-01）的 100ns 偏移 */
const WINDOWS_EPOCH_OFFSET_100NS = 116444736000000000n
/** 最小可信时间戳：2010-01-01，过滤异常零值或初始化占位时间 */
const MIN_VALID_TS = Date.UTC(2010, 0, 1)

/** UserAssist 路径中常见的 KnownFolder GUID 映射 */
const KNOWN_FOLDER_GUIDS: Record<string, (env: NodeJS.ProcessEnv) => string | undefined> = {
  '{6D809377-6AF0-444B-8957-A3773F02200E}': (e) => e.ProgramFiles || 'C:\\Program Files',
  '{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}': (e) => e['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
  '{905E63B6-C1BF-494E-B29C-65B732D3D21A}': (e) => e.ProgramFiles || 'C:\\Program Files',
  '{F38BF404-1D43-42F2-9305-67DE0B28FC23}': (e) => e.SystemRoot || e.windir || 'C:\\Windows',
  '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}': (e) =>
    path.join(e.SystemRoot || e.windir || 'C:\\Windows', 'System32'),
  '{D65231B0-B2F1-4857-A4CE-A8E7C6EA7D27}': (e) =>
    path.join(e.SystemRoot || e.windir || 'C:\\Windows', 'SysWOW64'),
  '{5E6C858F-0E22-4760-9AFE-EA3317B67173}': (e) => e.USERPROFILE,
  '{F1B32785-6FBA-4FCF-9D55-7B8E7F157091}': (e) => e.LOCALAPPDATA,
  '{3EB685DB-65F9-4CF6-A03A-E3EF65729F3D}': (e) => e.APPDATA,
  '{62AB5D82-FDC1-4DC3-A9DD-070D1D495D97}': (e) => e.ProgramData || 'C:\\ProgramData',
  '{B4BFCC3A-DB2C-424C-B029-7FE99A87C641}': (e) =>
    e.USERPROFILE ? path.join(e.USERPROFILE, 'Desktop') : undefined,
  '{374DE290-123F-4565-9164-39C4925E467B}': (e) =>
    e.USERPROFILE ? path.join(e.USERPROFILE, 'Downloads') : undefined,
  '{FDD39AD0-238F-46AF-ADB4-6C85480369C7}': (e) =>
    e.USERPROFILE ? path.join(e.USERPROFILE, 'Documents') : undefined,
  '{A77F5D77-2E2B-44C3-A6A2-ABA601054A51}': (e) =>
    e.APPDATA ? path.join(e.APPDATA, 'Microsoft\\Windows\\Start Menu\\Programs') : undefined
}

/** ROT13 解码（只变换 ASCII 英文字母，中文及符号原样保留） */
export function decodeRot13(input: string): string {
  let out = ''
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i)
    if (c >= 65 && c <= 90) out += String.fromCharCode(65 + ((c - 65 + 13) % 26))
    else if (c >= 97 && c <= 122) out += String.fromCharCode(97 + ((c - 97 + 13) % 26))
    else out += input[i]
  }
  return out
}

/** 展开 UserAssist 路径开头的 KnownFolder GUID，例如 `{6D809377-...}\Foo\bar.exe` */
export function expandKnownFolderGuid(
  decoded: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const match = /^(\{[0-9A-Fa-f-]{36}\})([\\/].*)$/.exec(decoded.trim())
  if (!match) return decoded.trim()
  const resolver = KNOWN_FOLDER_GUIDS[match[1].toUpperCase()]
  const base = resolver?.(env)
  if (!base) return decoded.trim()
  return path.win32.normalize(base + match[2])
}

/** 从 UserAssist 72 字节二进制数据中读取 offset 60..67 的最后运行时间（Unix 毫秒） */
export function parseUserAssistBinary(bytes: Uint8Array, now = Date.now()): number {
  if (bytes.byteLength < 68) return 0
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const low = BigInt(view.getUint32(60, true))
  const high = BigInt(view.getUint32(64, true))
  const fileTime = (high << 32n) | low
  if (fileTime <= WINDOWS_EPOCH_OFFSET_100NS) return 0
  const unixMs = Number((fileTime - WINDOWS_EPOCH_OFFSET_100NS) / 10000n)
  return saneTimestamp(unixMs, now)
}

export function saneTimestamp(ts: number, now = Date.now()): number {
  if (!Number.isFinite(ts) || ts < MIN_VALID_TS || ts > now + 60_000) return 0
  return Math.min(Math.floor(ts), now)
}

function normPathKey(p: string): string {
  return p.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

export interface ActivityTargetItem {
  id: string
  exe_path: string
  source_dir: string
  link_target: string
  launchers: Array<{ path: string }>
  external_active_at: number
}

/**
 * 列出条目所有可能出现在系统启动记录/进程表中的可执行路径（已小写归一化）。
 * 若条目在整理目录里通过 junction 链接，同时还原出 `link_target` 下的真实路径。
 */
export function resolveComparablePaths(item: ActivityTargetItem): string[] {
  const raw = new Set<string>()
  if (item.exe_path) raw.add(item.exe_path)
  for (const l of item.launchers ?? []) {
    if (l?.path) raw.add(l.path)
  }

  const keys = new Set<string>()
  const linkDir = item.source_dir ? normPathKey(item.source_dir) : ''
  const realDir = item.link_target ? item.link_target.trim().replace(/\//g, '\\').replace(/\\+$/, '') : ''

  for (const p of raw) {
    const key = normPathKey(p)
    if (!key) continue
    keys.add(key)
    if (linkDir && realDir && key.startsWith(linkDir + '\\')) {
      const rel = p.trim().replace(/\//g, '\\').slice(linkDir.length)
      keys.add(normPathKey(realDir + rel))
    }
  }
  return [...keys]
}

export interface ExternalActivitySignals {
  /** 归一化小写路径 -> 最后运行时间戳（毫秒） */
  userAssist: Map<string, number>
  /** 当前正在运行进程的归一化小写路径集合 */
  runningPaths: Set<string>
  /** 条目 id -> 目录配置文件最新 mtime（毫秒） */
  configMtimes?: Map<string, number>
}

/**
 * 计算需要回写到数据库的 `external_active_at` 增量列表。
 * 只增不减：只有发现比库里现有 `external_active_at` 至少新 1 秒的时间才返回。
 */
export function computeExternalActivityUpdates(
  items: ActivityTargetItem[],
  signals: ExternalActivitySignals,
  now = Date.now()
): Array<{ id: string; external_active_at: number }> {
  const updates: Array<{ id: string; external_active_at: number }> = []
  for (const item of items) {
    let best = item.external_active_at || 0
    for (const key of resolveComparablePaths(item)) {
      const uaTs = signals.userAssist.get(key)
      if (uaTs && uaTs > best) best = uaTs
      if (signals.runningPaths.has(key) && now > best) best = now
    }
    const cfgTs = signals.configMtimes?.get(item.id)
    if (cfgTs && cfgTs > best) best = cfgTs
    const safeBest = saneTimestamp(best, now)
    if (safeBest > (item.external_active_at || 0) + 1000) {
      updates.push({ id: item.id, external_active_at: safeBest })
    }
  }
  return updates
}

const POWERSHELL_COLLECT_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$ua = @()
$regPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\UserAssist\\{CEBFF5CD-ACE2-4F4F-9178-9926F41749EA}\\Count'
if (Test-Path $regPath) {
  $item = Get-ItemProperty $regPath
  foreach ($p in $item.PSObject.Properties) {
    if ($p.Name -like 'PS*') { continue }
    $bytes = $p.Value
    if ($bytes -is [byte[]] -and $bytes.Length -ge 68) {
      $ft = [BitConverter]::ToInt64($bytes, 60)
      if ($ft -gt 116444736000000000) {
        $ms = [Math]::Floor(($ft - 116444736000000000) / 10000)
        $ua += ,@($p.Name, [Int64]$ms)
      }
    }
  }
}
$procs = @()
$seen = @{}
foreach ($proc in (Get-Process)) {
  $fp = $proc.Path
  if ($fp -and -not $seen.ContainsKey($fp)) {
    $seen[$fp] = $true
    $procs += $fp
  }
}
[PSCustomObject]@{ ua = $ua; procs = $procs } | ConvertTo-Json -Compress -Depth 3
`.trim()

/**
 * 在 Windows 上免提权异步采集 UserAssist 启动记录 + 当前运行中进程路径。
 * 非 Windows 平台或采集出错时安全返回空集合，绝不拖垮主进程。
 */
export async function collectWindowsActivitySignals(
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env
): Promise<{ userAssist: Map<string, number>; runningPaths: Set<string> }> {
  const userAssist = new Map<string, number>()
  const runningPaths = new Set<string>()
  if (process.platform !== 'win32') return { userAssist, runningPaths }

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', POWERSHELL_COLLECT_SCRIPT],
      { windowsHide: true, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }
    )
    const raw = stdout.trim()
    if (!raw) return { userAssist, runningPaths }
    const parsed = JSON.parse(raw) as { ua?: Array<[string, number]>; procs?: string[] }
    if (Array.isArray(parsed.ua)) {
      for (const entry of parsed.ua) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'number') continue
        const ts = saneTimestamp(entry[1], now)
        if (!ts) continue
        const decoded = expandKnownFolderGuid(decodeRot13(entry[0]), env)
        const key = normPathKey(decoded)
        if (!key || !/^[a-z]:\\/.test(key)) continue
        const prev = userAssist.get(key) ?? 0
        if (ts > prev) userAssist.set(key, ts)
      }
    }
    if (Array.isArray(parsed.procs)) {
      for (const p of parsed.procs) {
        if (typeof p !== 'string' || !p.trim()) continue
        runningPaths.add(normPathKey(p))
      }
    }
  } catch {
    // 系统限制或超时时不中断正常使用，仅退回目录配置 mtime 检测
  }
  return { userAssist, runningPaths }
}
