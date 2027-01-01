import fs from 'node:fs'
import path from 'node:path'

export interface SafeDirOptions {
  label?: string
  protectedRoots?: string[]
  allowNonExistent?: boolean
}

function normalizeCmp(p: string): string {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase()
}

function isSameOrChild(candidate: string, root: string): boolean {
  const c = normalizeCmp(candidate)
  const r = normalizeCmp(root)
  if (!r) return false
  return c === r || c.startsWith(r + path.sep)
}

function systemProtectedDirs(): string[] {
  if (process.platform !== 'win32') {
    return ['/etc', '/bin', '/sbin', '/usr', '/boot', '/dev', '/proc', '/sys']
  }
  const sysDrive = (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '')
  const out = [
    process.env.SystemRoot || `${sysDrive}\\Windows`,
    process.env.ProgramFiles || `${sysDrive}\\Program Files`,
    process.env['ProgramFiles(x86)'] || `${sysDrive}\\Program Files (x86)`,
    process.env.ProgramData || `${sysDrive}\\ProgramData`
  ]
  return out.filter(Boolean)
}

export interface NoSymlinkOptions {
  expect?: 'dir' | 'file' | 'any'
  allowNonExistent?: boolean
}

/**
 * 核验本机绝对路径及其全部已存在祖先均不含符号链接/目录联接。
 * 供插件目录写入、外置文件输入与用户目录设置统一复用。
 */
export function assertNoSymlinkAncestors(rawPath: string, label: string, options: NoSymlinkOptions = {}): string {
  const raw = String(rawPath || '').trim()
  if (!raw || raw.includes('\0')) throw new Error(`${label}路径无效`)
  if (/^\\\\[?.]\\/.test(raw) || raw.startsWith('\\\\')) {
    throw new Error(`${label}不支持网络共享或设备路径，请选择本机磁盘路径`)
  }
  if (!path.isAbsolute(raw)) throw new Error(`${label}必须是绝对路径`)
  const resolved = path.resolve(raw)
  const expect = options.expect ?? 'any'

  let cursor = resolved
  for (;;) {
    try {
      const st = fs.lstatSync(cursor)
      if (st.isSymbolicLink()) {
        throw new Error(`${label}包含符号链接或目录联接，已拒绝操作`)
      }
      if (cursor === resolved) {
        if (expect === 'dir' && !st.isDirectory()) {
          throw new Error(`${label}不是有效的文件夹`)
        }
        if (expect === 'file' && !st.isFile()) {
          throw new Error(`${label}不是有效的本地文件`)
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (cursor === resolved && options.allowNonExistent === false) {
          throw new Error(`找不到目标路径：${label}`)
        }
      } else {
        throw err
      }
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }

  return resolved
}

/**
 * 校验用户配置的目录路径（扫描/整理/备份/资料库目标）：
 * 拒绝相对路径、空字节、设备/UNC 路径、磁盘根目录、Windows 系统目录、符号链接祖先及受保护的应用/资料库目录。
 */
export function assertSafeUserDirectory(rawDir: string, options: SafeDirOptions = {}): string {
  const label = options.label || '所选目录'
  const raw = String(rawDir || '').trim()
  if (!raw || raw.includes('\0')) throw new Error(`${label}路径无效`)
  if (/^\\\\[?.]\\/.test(raw) || raw.startsWith('\\\\')) {
    throw new Error(`${label}不支持网络共享或设备路径，请选择本机磁盘目录`)
  }
  if (!path.isAbsolute(raw)) throw new Error(`${label}必须是绝对路径`)
  const resolved = path.resolve(raw)
  if (resolved === path.parse(resolved).root) {
    throw new Error(`不能直接将磁盘根目录设为${label}，请新建或选择子文件夹`)
  }

  for (const sysDir of systemProtectedDirs()) {
    if (isSameOrChild(resolved, sysDir)) {
      throw new Error(`不能将系统目录设为${label}，请改选个人磁盘文件夹`)
    }
  }

  for (const root of options.protectedRoots ?? []) {
    if (!root || !path.isAbsolute(root)) continue
    if (isSameOrChild(resolved, root) || isSameOrChild(root, resolved)) {
      throw new Error(`${label}不能与抱一程序、缓存或资料库目录重叠`)
    }
  }

  return assertNoSymlinkAncestors(resolved, label, {
    expect: 'dir',
    allowNonExistent: options.allowNonExistent ?? true
  })
}

/**
 * 校验本机可执行文件路径（ffmpeg / yt-dlp / 外部播放器）：
 * 拒绝 UNC、设备路径、相对路径及非普通文件，并按需锚定文件名正则；
 * 若路径为包管理器软链（如 WinGet/Scoop），会解析 realpath 并复核真实目标同样为本机同名可执行文件。
 */
export function isSafeLocalExecutablePath(rawPath: string, expectedName?: RegExp): boolean {
  const checkPath = (candidate: string): boolean => {
    if (!candidate || candidate.includes('\0')) return false
    if (candidate.startsWith('\\\\') || /^\\\\[?.]\\/.test(candidate)) return false
    if (!path.isAbsolute(candidate)) return false
    if (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(candidate)) return false
    if (expectedName && !expectedName.test(path.basename(candidate))) return false
    return true
  }
  const file = String(rawPath || '').trim()
  if (!checkPath(file)) return false
  try {
    if (typeof fs.lstatSync === 'function') {
      const lst = fs.lstatSync(file)
      if (lst.isSymbolicLink()) {
        const real = fs.realpathSync(file)
        if (!checkPath(real)) return false
        return fs.statSync(real).isFile()
      }
      return lst.isFile()
    }
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}
