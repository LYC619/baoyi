import fs from 'node:fs/promises'
import path from 'node:path'
import type { SqlDb } from './schema.ts'
import type { ModuleFolderUsage, StorageCategory, StorageUsage, StorageUsageItem } from '../../../src/types/storage.ts'

export const BROWSER_CACHE_BUDGET = 64 * 1024 * 1024
const labels: Record<StorageCategory, string> = {
  database: '资料数据库', snapshots: '快照与恢复备份', 'browser-cache': '浏览缓存',
  'site-data': '登录与站点数据', assets: '附图与存档', 'derived-cache': '阅读索引与缩略图', other: '其他数据与渲染缓存'
}
function category(relative: string[]): StorageCategory {
  const parts = relative.map(part => part.toLowerCase()), first = parts[0]
  if (/^baoyi\.db(?:-wal|-shm)?$/.test(first)) return 'database'
  if (['library-snapshots', 'recovery', 'artwork-migrations', 'library-layout'].includes(first) || /^baoyi\.db\..*\.bak$/.test(first)) return 'snapshots'
  if (['icons', 'covers', 'posters', 'save-backups'].includes(first)) return 'assets'
  if (first === 'cache' && ['novel-index', 'document-covers', 'image-thumbs', 'comic-covers'].includes(parts[1])) return 'derived-cache'
  const profile = first === 'partitions' ? parts.slice(2) : parts
  if (['cache', 'code cache'].includes(profile[0])) return 'browser-cache'
  if (first === 'partitions' || ['network', 'local storage', 'session storage', 'indexeddb', 'webstorage', 'service worker', 'pica-auth.bin'].includes(first)) return 'site-data'
  return 'other'
}

/** Reports only this profile. No library source directories are followed. */
export async function readStorageUsage(directory: string): Promise<StorageUsage> {
  const root = path.resolve(directory), warnings: string[] = []
  const items = new Map<StorageCategory, StorageUsageItem>(Object.entries(labels).map(([key, label]) => [key as StorageCategory, { category: key as StorageCategory, label, bytes: 0, files: 0 }]))
  const stack = [root]; let totalBytes = 0, files = 0, visited = 0
  const rootStat = await fs.lstat(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('数据目录不是普通目录')
  while (stack.length) {
    const current = stack.pop()!
    if (++visited > 100000) { warnings.push('目录数量较多，本次统计未完成'); break }
    try {
      const entries = await fs.readdir(current, { withFileTypes: true })
      for (const entry of entries) {
        const file = path.join(current, entry.name), relative = path.relative(root, file)
        try {
          const info = await fs.lstat(file)
          if (info.isSymbolicLink()) { warnings.push('已跳过链接：' + relative); continue }
          if (info.isDirectory()) stack.push(file)
          else if (info.isFile()) {
            const item = items.get(category(relative.split(path.sep)))!
            item.bytes += info.size; item.files++; totalBytes += info.size; files++
          }
        } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push('未能读取：' + relative) }
      }
    } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push('未能读取目录：' + path.relative(root, current)) }
  }
  return { directory: root, totalBytes, files, measuredAt: Date.now(), items: [...items.values()], warnings }
}

export interface BrowserCacheSession { clearCache(): Promise<void>; clearCodeCaches(options: { urls: string[] }): Promise<void> }
/** Deliberately has no storage/cookie deletion capability. Each failure is reported. */
export async function clearBrowserCacheSessions(profiles: { name: string; session: BrowserCacheSession }[]): Promise<string[]> {
  const warnings: string[] = []
  for (const profile of profiles) {
    try { await profile.session.clearCache() } catch { warnings.push(profile.name + '：网页缓存未清理完成') }
    try { await profile.session.clearCodeCaches({ urls: [] }) } catch { warnings.push(profile.name + '：代码缓存未清理完成') }
  }
  return warnings
}

export interface ModuleFolderSpec {
  module: string
  label: string
  role: string
  path: string
  childCount?: number
}

function readJsonSetting(db: SqlDb, key: string): unknown {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value ? JSON.parse(row.value) : null
  } catch {
    return null
  }
}

function normalizeCmpPath(raw: string): string {
  const resolved = path.resolve(raw)
  if (resolved === path.sep) return resolved
  const stripped = resolved.replace(/[\\/]+$/, '')
  return /^[a-zA-Z]:$/.test(stripped) ? (stripped + path.sep).toLowerCase() : stripped.toLowerCase()
}

function isSameOrChildPath(candidate: string, ancestor: string): boolean {
  const a = normalizeCmpPath(ancestor)
  const b = normalizeCmpPath(candidate)
  if (a === b) return true
  const prefix = a.endsWith(path.sep) ? a : a + path.sep
  return b.startsWith(prefix)
}

/** 聚合 7 大模块已绑定的业务目录（自动合并同模块父子目录、排除已在 Vault 内统计的默认目录，不主动扫描磁盘） */
export function collectModuleFolders(db: SqlDb, saveBackupDir?: string, vaultRoot?: string): ModuleFolderSpec[] {
  const rawList: Array<{ module: string; label: string; role: string; path: string }> = []
  const seenExact = new Set<string>()
  const add = (module: string, label: string, role: string, rawPath: unknown, skipIfInVault = false) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return
    const p = path.resolve(rawPath.trim())
    if (skipIfInVault && vaultRoot && isSameOrChildPath(p, vaultRoot)) return
    const key = `${module}::${normalizeCmpPath(p)}::${role}`
    if (seenExact.has(key)) return
    seenExact.add(key)
    rawList.push({ module, label, role, path: p })
  }

  const swDirs = readJsonSetting(db, 'software_scan_dirs')
  if (Array.isArray(swDirs)) swDirs.forEach(d => add('software', '软件', '扫描目录', d))
  add('software', '软件', '整理目标目录', readJsonSetting(db, 'organize_root'))

  const gameDirs = readJsonSetting(db, 'game_scan_dirs')
  if (Array.isArray(gameDirs)) gameDirs.forEach(d => add('game', '游戏', '扫描目录', d))
  add('game', '游戏', '整理目标目录', readJsonSetting(db, 'game_organize_root'))
  // 存档备份目录若仍在 Vault 内，已由「抱一资料库（Vault）」卡片统计，仅在独立外置目录时列出
  add('game', '游戏', '存档备份目录', readJsonSetting(db, 'save_backup_root') || saveBackupDir, true)

  const videoDirs = readJsonSetting(db, 'video_scan_dirs')
  if (Array.isArray(videoDirs)) videoDirs.forEach(d => add('video', '影视 / 音频', '扫描目录', d))
  add('video', '影视 / 音频', '整理根目录', readJsonSetting(db, 'video_organize_root'))
  add('video', '影视 / 音频', '下载目录', readJsonSetting(db, 'video_download_root'))
  add('video', '影视 / 音频', '音乐下载目录', readJsonSetting(db, 'music_download_root'))

  // 图片/漫画/杂图、文库与项目从绑定根目录、resource.source_dir 及分组目录聚合根目录（按路径长度升序，避免截断丢掉浅层父目录）
  add('image', '图片 / 漫画', '图库总根目录', readJsonSetting(db, 'image_library_root'))
  add('image', '图片 / 漫画', '照片库根目录', readJsonSetting(db, 'image_photo_root'))
  add('image', '图片 / 漫画', '杂图库根目录', readJsonSetting(db, 'image_misc_root'))
  add('image', '图片 / 漫画', '漫画库根目录', readJsonSetting(db, 'image_comic_root'))
  try {
    const imgRows = db.prepare(`SELECT DISTINCT r.source_dir FROM resource r LEFT JOIN image_meta m ON m.resource_id = r.id WHERE r.kind = 'image' AND r.source_dir IS NOT NULL AND r.source_dir != '' AND (m.group_id IS NULL OR NOT EXISTS (SELECT 1 FROM image_groups g WHERE g.id = m.group_id AND g.hidden = 1)) ORDER BY length(r.source_dir) ASC, r.source_dir ASC LIMIT 200`).all() as Array<{ source_dir: string }>
    for (const r of imgRows) add('image', '图片 / 漫画', '资源目录', r.source_dir)
  } catch { /* ignore */ }
  try {
    const imgGroupRows = db.prepare("SELECT DISTINCT directory FROM image_groups WHERE hidden = 0 AND directory IS NOT NULL AND directory != '' ORDER BY length(directory) ASC, directory ASC LIMIT 200").all() as Array<{ directory: string }>
    for (const r of imgGroupRows) add('image', '图片 / 漫画', '分组目录', r.directory)
  } catch { /* ignore */ }

  add('document', '文库', '文库根目录', readJsonSetting(db, 'document_data_dir'), true)
  try {
    const docRows = db.prepare(`SELECT DISTINCT r.source_dir FROM resource r WHERE r.kind = 'document' AND r.source_dir IS NOT NULL AND r.source_dir != '' AND NOT EXISTS (SELECT 1 FROM document_recycle x WHERE x.resource_id = r.id AND x.state != 'restored') ORDER BY length(r.source_dir) ASC, r.source_dir ASC LIMIT 200`).all() as Array<{ source_dir: string }>
    for (const r of docRows) add('document', '文库', '来源目录', r.source_dir)
  } catch { /* ignore */ }

  try {
    const pjRows = db.prepare("SELECT DISTINCT source_dir FROM resource WHERE kind = 'project' AND source_dir IS NOT NULL AND source_dir != '' ORDER BY length(source_dir) ASC, source_dir ASC LIMIT 200").all() as Array<{ source_dir: string }>
    for (const r of pjRows) add('project', '项目', '工作区根目录', r.source_dir)
  } catch { /* ignore */ }

  // 按模块分组并合并父子目录：浅层父目录优先保留，其下子目录自动收拢并累计 childCount，避免重复统计
  const moduleOrder = ['software', 'game', 'video', 'image', 'document', 'project']
  const byModule = new Map<string, Array<{ module: string; label: string; role: string; path: string }>>()
  for (const item of rawList) {
    const list = byModule.get(item.module) || []
    list.push(item)
    byModule.set(item.module, list)
  }

  const collapsed: ModuleFolderSpec[] = []
  for (const mod of moduleOrder) {
    const list = byModule.get(mod)
    if (!list?.length) continue
    // 路径越短越靠前，确保顶层父目录先入组
    const sorted = [...list].sort((a, b) => normalizeCmpPath(a.path).length - normalizeCmpPath(b.path).length)
    const kept: Array<{ module: string; label: string; roles: string[]; path: string; childPaths: Set<string> }> = []
    for (const item of sorted) {
      const normItem = normalizeCmpPath(item.path)
      const parent = kept.find(k => isSameOrChildPath(item.path, k.path))
      if (parent) {
        if (!parent.roles.includes(item.role) && parent.roles.length < 2) parent.roles.push(item.role)
        if (normItem !== normalizeCmpPath(parent.path)) parent.childPaths.add(normItem)
      } else {
        kept.push({ module: item.module, label: item.label, roles: [item.role], path: item.path, childPaths: new Set() })
      }
    }
    for (const entry of kept) {
      collapsed.push({
        module: entry.module,
        label: entry.label,
        role: entry.roles.join(' / '),
        path: entry.path,
        ...(entry.childPaths.size > 0 ? { childCount: entry.childPaths.size } : {})
      })
    }
  }

  return collapsed
}

const MAX_FILES_PER_MODULE_DIR = 50000
const PER_FOLDER_TIME_BUDGET_MS = 4_000
const MAX_TOTAL_MODULE_FILES = 350000
const MODULE_SCAN_TIME_BUDGET_MS = 25_000

async function scanSingleFolder(
  target: string,
  budget: { deadline: number; remainingFiles: number }
): Promise<{ exists: boolean; files: number; bytes: number; truncated: boolean }> {
  try {
    const rootStat = await fs.lstat(target)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return { exists: false, files: 0, bytes: 0, truncated: false }
  } catch {
    return { exists: false, files: 0, bytes: 0, truncated: false }
  }
  const folderDeadline = Math.min(budget.deadline, Date.now() + PER_FOLDER_TIME_BUDGET_MS)
  if (Date.now() >= folderDeadline || budget.remainingFiles <= 0) {
    return { exists: true, files: 0, bytes: 0, truncated: true }
  }
  let files = 0, bytes = 0, visited = 0, truncated = false
  const stack = [target]
  while (stack.length) {
    if (Date.now() >= folderDeadline || budget.remainingFiles <= 0) { truncated = true; break }
    const current = stack.pop()!
    if (++visited > MAX_FILES_PER_MODULE_DIR) { truncated = true; break }
    let entries: import('node:fs').Dirent[]
    try { entries = await fs.readdir(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (files >= MAX_FILES_PER_MODULE_DIR || budget.remainingFiles <= 0 || Date.now() >= folderDeadline) { truncated = true; break }
      if (entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) { stack.push(full); continue }
      if (entry.isFile()) {
        try {
          const st = await fs.stat(full)
          files++; budget.remainingFiles--; bytes += st.size
        } catch { /* ignore */ }
        continue
      }
      try {
        const st = await fs.lstat(full)
        if (st.isSymbolicLink()) continue
        if (st.isDirectory()) stack.push(full)
        else if (st.isFile()) { files++; budget.remainingFiles--; bytes += st.size }
      } catch { /* ignore */ }
    }
    if (truncated) break
  }
  return { exists: true, files, bytes, truncated }
}

export async function readModuleFoldersUsage(db: SqlDb, saveBackupDir?: string, vaultRoot?: string): Promise<ModuleFolderUsage[]> {
  const specs = collectModuleFolders(db, saveBackupDir, vaultRoot)
  const budget = { deadline: Date.now() + MODULE_SCAN_TIME_BUDGET_MS, remainingFiles: MAX_TOTAL_MODULE_FILES }
  const results: ModuleFolderUsage[] = []
  for (const spec of specs) {
    const scanned = await scanSingleFolder(spec.path, budget)
    results.push({ ...spec, ...scanned })
  }
  return results
}
