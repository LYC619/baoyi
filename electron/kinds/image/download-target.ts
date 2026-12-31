import fs from 'node:fs/promises'
import path from 'node:path'
import type { SqlDb } from '../../services/storage/schema.ts'
import { ImageLibrary } from './library.ts'
import { writeComicJson } from './comic-files.ts'

import { sanitizeImageDirName } from '../../../src/utils/image-path.ts'

export type ComicProvider = 'pica' | 'jm'
export interface DownloadTarget { root: string; directory: string; groupId: string | null; locked: boolean }
export { sanitizeImageDirName }

export function readSingleStringSetting(db: SqlDb, key: string): string {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
  if (!row?.value) return ''
  try {
    const parsed = JSON.parse(row.value)
    return typeof parsed === 'string' ? parsed.trim() : ''
  } catch {
    return ''
  }
}

export function comicProvider(value: unknown): ComicProvider {
  if (value !== 'pica' && value !== 'jm') throw new Error('漫画来源无效')
  return value
}

async function preferences(profile: string): Promise<Partial<Record<ComicProvider, string>>> {
  try {
    return JSON.parse(await fs.readFile(path.join(profile, 'comic-download-targets.json'), 'utf8'))
  } catch {
    return {}
  }
}

let writing = Promise.resolve()
export function rememberDownloadRoot(profile: string, provider: ComicProvider, root: string) {
  const operation = writing
    .catch(() => { /* 原始 Promise 的错误已交给调用方；这里只释放队列或监听。 */ })
    .then(async () => {
      const saved = await preferences(profile)
      saved[provider] = root
      await writeComicJson(path.join(profile, 'comic-download-targets.json'), saved)
    })
  writing = operation
  return operation
}

const INTERNAL_SUBDIRS = new Set([
  'posters', 'backups', 'cache', 'logs', 'comic-authorizations', 'comic-logs', 'video-thumbs',
  'covers', 'icons', 'thumbnails', 'temp', 'tmp', 'save-backups', 'vault-cache', 'snapshots',
  'library-snapshots', 'recovery', 'archive-assistant', 'library-layout', 'project-moves',
  'project-artwork-recovery', 'artwork-migrations', 'hermes',
  'blob_storage', 'code cache', 'crashpad', 'databases', 'dawncache',
  'dawngraphitecache', 'dawnwebgpucache', 'dictionaries', 'fontlookup',
  'gpucache', 'grshadercache', 'indexeddb', 'local storage', 'network',
  'partitions', 'service worker', 'session storage', 'shader_cache',
  'shared dictionary', 'sharedstorage', 'videodecodestats', 'webstorage',
  'webrtc_event_logs',
])

const insidePath = (root: string, target: string): boolean => {
  const a = process.platform === 'win32' ? root.toLowerCase() : root
  const b = process.platform === 'win32' ? target.toLowerCase() : target
  const rel = path.relative(a, b)
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

function mapDirFsError(cause: unknown, label: string): Error {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENODEV' || code === 'ENOEXEC') {
    return new Error(`${label}不存在或已离线，请重新选择目录`)
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new Error(`无权访问该${label}，请更换有写入权限的文件夹`)
  }
  if (code === 'ENOSPC') {
    return new Error(`${label}所在磁盘空间不足，请清理空间或更换文件夹`)
  }
  if (code === 'EIO' || code === 'EBUSY' || code === 'EINVAL' || code === 'ETIMEDOUT' || code === 'UNKNOWN') {
    return new Error(`${label}当前无法访问或已离线，请检查磁盘连接后重试`)
  }
  return new Error(`${label}不可用，请重新选择有效文件夹`)
}

export async function validateDownloadRoot(
  value: unknown,
  protectedDirs: string[] = [],
  label = '漫画存放目录',
  probeWrite = false
): Promise<string> {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 4096 ||
    !path.isAbsolute(value) ||
    /^[\\/][^\\/]/.test(value) ||
    value.split(/[\\/]/).includes('..')
  ) {
    throw new Error(`请先选择有效的${label}`)
  }
  const normalizedInput = path.resolve(value)
  let st: Awaited<ReturnType<typeof fs.lstat>>
  try {
    st = await fs.lstat(normalizedInput)
  } catch (cause) {
    throw mapDirFsError(cause, label)
  }
  if (st.isSymbolicLink()) throw new Error(`暂不支持将符号链接作为${label}，请选择真实文件夹`)
  if (!st.isDirectory()) throw new Error(`${label}位置不是目录`)
  let resolved: string
  try {
    resolved = await fs.realpath(normalizedInput)
  } catch (cause) {
    throw mapDirFsError(cause, label)
  }
  if (resolved.toLowerCase() !== normalizedInput.toLowerCase()) {
    throw new Error(`${label}路径包含符号链接，请选择真实文件夹`)
  }
  if (resolved === path.parse(resolved).root) {
    throw new Error(`不能直接将磁盘根目录设为${label}，请新建或选择子文件夹`)
  }
  try {
    await fs.access(resolved, fs.constants.R_OK | fs.constants.W_OK)
  } catch {
    throw new Error(`${label}不可写，请更换有写入权限的文件夹`)
  }
  const low = resolved.toLowerCase()
  for (const dir of protectedDirs.filter(Boolean)) {
    const p = await fs.realpath(dir).catch(() => path.resolve(dir))
    const pLow = p.toLowerCase()
    if (low === pLow || insidePath(resolved, p)) {
      throw new Error(`不能使用软件内部数据目录或其上级目录作为${label}，请选择其他文件夹`)
    }
    if (insidePath(p, resolved)) {
      const firstSeg = path.relative(p, resolved).split(/[\\/]/)[0]?.toLowerCase() || ''
      if (INTERNAL_SUBDIRS.has(firstSeg) || firstSeg.startsWith('.')) {
        throw new Error(`不能使用软件内部数据目录作为${label}，请选择其他文件夹`)
      }
    }
  }
  if (probeWrite) {
    const probe = path.join(resolved, `.baoyi-write-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    try {
      const fh = await fs.open(probe, 'wx')
      await fh.close()
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOSPC') throw new Error(`${label}所在磁盘空间不足，请清理空间或更换文件夹`)
      throw new Error(`${label}不可写，请更换有写入权限的文件夹`)
    } finally {
      await fs.unlink(probe).catch(() => { /* best-effort */ })
    }
  }
  return resolved
}

export async function validatePlannedDirectory(
  value: unknown,
  protectedDirs: string[] = [],
  label = '分类存放目录'
): Promise<string> {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 4096 ||
    !path.isAbsolute(value) ||
    /^[\\/][^\\/]/.test(value) ||
    value.split(/[\\/]/).includes('..')
  ) {
    throw new Error(`请先选择有效的${label}`)
  }
  const normalizedInput = path.resolve(value)
  if (normalizedInput === path.parse(normalizedInput).root) {
    throw new Error(`不能直接将磁盘根目录设为${label}，请新建或选择子文件夹`)
  }
  let ancestor = normalizedInput
  let st: Awaited<ReturnType<typeof fs.lstat>> | null = null
  while (true) {
    try {
      st = await fs.lstat(ancestor)
      break
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw mapDirFsError(cause, label)
      const parent = path.dirname(ancestor)
      if (parent === ancestor) throw mapDirFsError(cause, label)
      ancestor = parent
    }
  }
  if (st.isSymbolicLink()) throw new Error(`暂不支持将符号链接作为${label}，请选择真实文件夹`)
  if (!st.isDirectory()) throw new Error(`${label}位置不是目录`)
  let realAncestor: string
  try {
    realAncestor = await fs.realpath(ancestor)
  } catch (cause) {
    throw mapDirFsError(cause, label)
  }
  if (realAncestor.toLowerCase() !== ancestor.toLowerCase()) {
    throw new Error(`${label}路径包含符号链接，请选择真实文件夹`)
  }
  try {
    await fs.access(realAncestor, fs.constants.R_OK | fs.constants.W_OK)
  } catch {
    throw new Error(`${label}不可写，请更换有写入权限的文件夹`)
  }
  const relTail = path.relative(ancestor, normalizedInput)
  const effective = relTail ? path.join(realAncestor, relTail) : realAncestor
  const low = effective.toLowerCase()
  for (const dir of protectedDirs.filter(Boolean)) {
    const p = await fs.realpath(dir).catch(() => path.resolve(dir))
    const pLow = p.toLowerCase()
    if (low === pLow || insidePath(effective, p)) {
      throw new Error(`不能使用软件内部数据目录或其上级目录作为${label}，请选择其他文件夹`)
    }
    if (insidePath(p, effective)) {
      const firstSeg = path.relative(p, effective).split(/[\\/]/)[0]?.toLowerCase() || ''
      if (INTERNAL_SUBDIRS.has(firstSeg) || firstSeg.startsWith('.')) {
        throw new Error(`不能使用软件内部数据目录作为${label}，请选择其他文件夹`)
      }
    }
  }
  return effective
}

export const IMAGE_TYPE_FOLDER = {
  photo: '照片',
  misc: '杂图',
  comic: '漫画'
} as const

export function resolveEffectiveImageRoot(
  db: SqlDb,
  type: 'photo' | 'misc' | 'comic'
): { base: string; derivedTypeDir: string; isOverride: boolean; label: string } | null {
  const overrideKey = type === 'comic' ? 'image_comic_root' : type === 'misc' ? 'image_misc_root' : 'image_photo_root'
  const overrideLabel = type === 'comic' ? '漫画库根目录' : type === 'misc' ? '杂图库根目录' : '照片库根目录'
  const override = readSingleStringSetting(db, overrideKey)
  if (override) return { base: override, derivedTypeDir: override, isOverride: true, label: overrideLabel }
  const libraryRoot = readSingleStringSetting(db, 'image_library_root')
  if (libraryRoot) {
    return {
      base: libraryRoot,
      derivedTypeDir: path.join(libraryRoot, IMAGE_TYPE_FOLDER[type]),
      isOverride: false,
      label: '图库总根目录'
    }
  }
  return null
}

export async function resolveDownloadTargetRoot(
  db: SqlDb,
  value: unknown,
  protectedDirs: string[] = [],
  groupId: string | null = null
): Promise<string> {
  if (
    typeof value === 'string' &&
    value.length <= 4096 &&
    path.isAbsolute(value) &&
    !/^[\\/][^\\/]/.test(value) &&
    !value.split(/[\\/]/).includes('..')
  ) {
    const resolvedCfg = resolveEffectiveImageRoot(db, 'comic')
    if (resolvedCfg) {
      const validBase = await validateDownloadRoot(resolvedCfg.base, protectedDirs, resolvedCfg.label).catch(() => '')
      if (validBase) {
        const comicBase = resolvedCfg.isOverride ? validBase : path.join(validBase, IMAGE_TYPE_FOLDER.comic)
        const group = groupId
          ? new ImageLibrary(db).groups().find(g => g.id === groupId && g.type === 'comic' && !g.hidden)
          : undefined
        const expected = group ? path.join(comicBase, sanitizeImageDirName(group.name)) : comicBase
        const candidate = path.resolve(value)
        if (candidate.toLowerCase() === expected.toLowerCase()) {
          let exists = true
          try {
            await fs.lstat(candidate)
          } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code === 'ENOENT') exists = false
            else throw mapDirFsError(cause, '漫画存放目录')
          }
          if (!exists) {
            await validatePlannedDirectory(candidate, protectedDirs, '漫画存放目录')
            try {
              await fs.mkdir(candidate, { recursive: !resolvedCfg.isOverride })
            } catch (cause) {
              if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw mapDirFsError(cause, '漫画存放目录')
            }
          }
        }
      }
    }
  }
  return validateDownloadRoot(value, protectedDirs)
}

export async function downloadTarget(
  db: SqlDb,
  profile: string,
  provider: ComicProvider,
  workId = '',
  groupId: string | null = null,
  protectedDirs: string[] = []
): Promise<DownloadTarget> {
  const library = new ImageLibrary(db)
  if (workId) {
    if (typeof workId !== 'string' || workId.length > 100) throw new Error('作品编号无效')
    const row = db.prepare('SELECT resource_id AS id FROM image_meta WHERE source=? AND source_id=?').get(provider, workId) as
      | { id: string }
      | undefined
    if (row) {
      const item = library.get(row.id)
      if (!item) throw new Error('已有作品不可用，请核对分类')
      return { root: path.dirname(item.path), directory: path.basename(item.path), groupId: item.groupId, locked: true }
    }
  }
  const saved = await preferences(profile)
  const group = library.groups().find(g => g.id === groupId && g.type === 'comic' && !g.hidden)
  let root = ''
  const resolvedCfg = resolveEffectiveImageRoot(db, 'comic')
  if (resolvedCfg) {
    const validBase = await validateDownloadRoot(resolvedCfg.base, protectedDirs, resolvedCfg.label).catch(() => '')
    if (validBase) {
      const comicBase = resolvedCfg.isOverride ? validBase : path.join(validBase, IMAGE_TYPE_FOLDER.comic)
      root = group ? path.join(comicBase, sanitizeImageDirName(group.name)) : comicBase
    }
  }
  if (!root && group?.directory) {
    root = await validateDownloadRoot(group.directory, protectedDirs).catch(() => '')
  }
  if (!root && saved[provider]) root = saved[provider]!
  if (!root && provider === 'jm') {
    try {
      root = JSON.parse(await fs.readFile(path.join(profile, 'comic-preferences.json'), 'utf8')).root || ''
    } catch {
      /* 旧目录偏好不可读时继续使用当前下载目录默认值。 */
    }
  }
  return { root, directory: '', groupId: group?.id || null, locked: false }
}
