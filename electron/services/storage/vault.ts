import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { SqlDb } from './schema.ts'
import { getPrivacyPolicy, resourcePrivacySql } from '../privacy/policy.ts'
import { assertSafeUserDirectory } from '../system/safe-dir.ts'
import { readSnapshotInventory } from './library-snapshots.ts'
import type { PathRemapPreview, PathRemapResult, SnapshotPruneResult } from '../../../src/types/storage.ts'

export interface BootstrapConfig {
  vaultPath?: string
  maxUpgradeSnapshots?: number
  updatedAt?: number
}

export const DEFAULT_MAX_UPGRADE_SNAPSHOTS = 8
const BOOTSTRAP_FILE = 'bootstrap.json'

/** 随资料库（Vault）一起迁移的业务资产目录 */
export const VAULT_ASSET_DIRS = [
  'icons',
  'covers',
  'posters',
  'save-backups',
  'library-snapshots',
  'recovery',
  'archive-assistant',
  'library-layout',
  'project-moves',
  'project-artwork-recovery',
  'artwork-migrations'
] as const

/** 随资料库（Vault）一起迁移的业务配置文件 */
export const VAULT_ASSET_FILES = [
  'comic-preferences.json',
  'comic-download-targets.json',
  'music-downloads.json'
] as const

export function bootstrapFilePath(userDataDir: string): string {
  return path.join(path.resolve(userDataDir), BOOTSTRAP_FILE)
}

export function readBootstrapConfig(userDataDir: string): BootstrapConfig {
  const file = bootstrapFilePath(userDataDir)
  if (!fs.existsSync(file)) return {}
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const rec = raw as Record<string, unknown>
    const vaultPath = typeof rec.vaultPath === 'string' && rec.vaultPath.trim() ? path.resolve(rec.vaultPath.trim()) : undefined
    const maxUpgradeSnapshots =
      typeof rec.maxUpgradeSnapshots === 'number' && Number.isInteger(rec.maxUpgradeSnapshots) && rec.maxUpgradeSnapshots >= 1 && rec.maxUpgradeSnapshots <= 100
        ? rec.maxUpgradeSnapshots
        : undefined
    return {
      ...(vaultPath ? { vaultPath } : {}),
      ...(maxUpgradeSnapshots ? { maxUpgradeSnapshots } : {}),
      updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : undefined
    }
  } catch {
    return {}
  }
}

export function writeBootstrapConfig(userDataDir: string, config: BootstrapConfig): void {
  const dir = path.resolve(userDataDir)
  fs.mkdirSync(dir, { recursive: true })
  const file = bootstrapFilePath(dir)
  const payload: BootstrapConfig = {
    ...(config.vaultPath ? { vaultPath: path.resolve(config.vaultPath) } : {}),
    maxUpgradeSnapshots: config.maxUpgradeSnapshots ?? DEFAULT_MAX_UPGRADE_SNAPSHOTS,
    updatedAt: Date.now()
  }
  const tmp = `${file}.${randomUUID()}.tmp`
  let fd: number | undefined
  try {
    fd = fs.openSync(tmp, 'wx')
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(tmp, file)
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* best-effort */ }
    }
    try { fs.rmSync(tmp, { force: true }) } catch { /* best-effort */ }
  }
}

export interface VaultResolution {
  vaultDir: string
  isCustomVault: boolean
  maxUpgradeSnapshots: number
  /** 当 bootstrap.json 明确配置了外部路径但目录当前不可访问（如移动硬盘未连接）时，返回该离线路径 */
  offlineVaultPath?: string
}

/**
 * 解析当前生效的资料库目录（Vault）。
 * 显式指定 `--user-data-dir`（隔离测试）或绿色版模式下始终返回 userDataDir，确保零串库。
 * 若配置了外部目录但该目录当前离线，不会静默当成默认库，而是标注 offlineVaultPath 交由启动期处理。
 */
export function resolveVaultDirectory(
  userDataDir: string,
  options: { explicitUserData?: boolean; portable?: boolean } = {}
): VaultResolution {
  const base = path.resolve(userDataDir)
  const config = readBootstrapConfig(base)
  const maxUpgradeSnapshots = config.maxUpgradeSnapshots ?? DEFAULT_MAX_UPGRADE_SNAPSHOTS
  if (options.explicitUserData || options.portable || !config.vaultPath) {
    return { vaultDir: base, isCustomVault: false, maxUpgradeSnapshots }
  }
  const candidate = path.resolve(config.vaultPath)
  try {
    if (fs.existsSync(candidate)) {
      const stat = fs.lstatSync(candidate)
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        return { vaultDir: candidate, isCustomVault: candidate.toLowerCase() !== base.toLowerCase(), maxUpgradeSnapshots }
      }
    }
  } catch {
    /* Fall through to offline detection */
  }
  if (candidate.toLowerCase() === base.toLowerCase()) {
    return { vaultDir: base, isCustomVault: false, maxUpgradeSnapshots }
  }
  return { vaultDir: base, isCustomVault: false, maxUpgradeSnapshots, offlineVaultPath: candidate }
}

function isNested(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function realPathOrSelf(target: string): string {
  try {
    return fs.realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

export function validateVaultTarget(targetDir: string, currentVaultDir: string, cacheDir: string): string {
  const raw = String(targetDir || '').trim()
  if (!raw || !path.isAbsolute(raw)) throw new Error('请选择有效的绝对路径文件夹')
  const resolved = assertSafeUserDirectory(raw, { label: '资料库目录', allowNonExistent: true })

  // 先做同路径与嵌套检查，避免在校验失败前提前创建空目录
  const realTargetPre = realPathOrSelf(resolved)
  const realCurrent = realPathOrSelf(currentVaultDir)
  const realCache = realPathOrSelf(cacheDir)
  if (realTargetPre.toLowerCase() === realCurrent.toLowerCase()) throw new Error('目标目录与当前资料库目录相同')
  if (isNested(realCache, realTargetPre) || isNested(realTargetPre, realCache)) {
    throw new Error('资料库目录不能与本机缓存目录互相嵌套，请选择独立文件夹')
  }
  if (isNested(realCurrent, realTargetPre) || isNested(realTargetPre, realCurrent)) {
    throw new Error('目标目录不能与当前资料库目录互相嵌套，请选择外部独立文件夹')
  }

  fs.mkdirSync(resolved, { recursive: true })
  const stat = fs.lstatSync(resolved)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('目标位置必须是普通文件夹，不能是符号链接')

  const realTarget = realPathOrSelf(resolved)
  if (realTarget.toLowerCase() === realCurrent.toLowerCase()) throw new Error('目标目录与当前资料库目录相同')
  if (isNested(realCache, realTarget) || isNested(realTarget, realCache)) {
    throw new Error('资料库目录不能与本机缓存目录互相嵌套，请选择独立文件夹')
  }
  if (isNested(realCurrent, realTarget) || isNested(realTarget, realCurrent)) {
    throw new Error('目标目录不能与当前资料库目录互相嵌套，请选择外部独立文件夹')
  }

  const probe = path.join(resolved, `.baoyi-vault-probe-${process.pid}-${randomUUID().slice(0, 6)}`)
  try {
    fs.writeFileSync(probe, '')
    fs.unlinkSync(probe)
  } catch {
    throw new Error('所选目录没有写入权限，请换一个可写文件夹')
  }
  return resolved
}

function copyDirectoryRecursive(src: string, dest: string, warnings: string[]): { copied: number; failed: number } {
  if (!fs.existsSync(src)) return { copied: 0, failed: 0 }
  const srcStat = fs.lstatSync(src)
  if (!srcStat.isDirectory() || srcStat.isSymbolicLink()) return { copied: 0, failed: 0 }
  fs.mkdirSync(dest, { recursive: true })
  let copied = 0
  let failed = 0
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name)
    const to = path.join(dest, entry.name)
    try {
      const info = fs.lstatSync(from)
      if (info.isSymbolicLink()) {
        warnings.push(`已跳过符号链接：${entry.name}`)
        continue
      }
      if (info.isDirectory()) {
        const sub = copyDirectoryRecursive(from, to, warnings)
        copied += sub.copied
        failed += sub.failed
      } else if (info.isFile()) {
        if (!fs.existsSync(to)) {
          fs.copyFileSync(from, to)
          copied++
        } else {
          const destStat = fs.lstatSync(to)
          if (!destStat.isFile() || destStat.isSymbolicLink()) {
            warnings.push(`目标位置不是普通文件，已跳过：${entry.name}`)
            failed++
            continue
          }
          if (destStat.size !== info.size) {
            fs.copyFileSync(from, to)
            copied++
          }
        }
      }
    } catch {
      warnings.push(`复制失败：${entry.name}`)
      failed++
    }
  }
  return { copied, failed }
}

/**
 * 将当前资料库安全迁移复制到新目录（VACUUM INTO + 重写新库中指向旧 Vault 的内部资产路径 + 复制资产 + 校验），保留原目录不删除。
 */
export function migrateVaultToDirectory(
  db: SqlDb,
  currentVaultDir: string,
  targetDir: string,
  userDataDir: string,
  verifyDb: (file: string) => void,
  openWritableDb?: (file: string) => SqlDb & { close?: () => void }
): { vaultDir: string; copiedFiles: number; rewrittenPaths: number; warnings: string[] } {
  const dest = validateVaultTarget(targetDir, currentVaultDir, userDataDir)
  const destDb = path.join(dest, 'baoyi.db')
  if (fs.existsSync(destDb)) {
    throw new Error('目标目录中已存在 baoyi.db。如需接管已有资料库，请使用「绑定已有资料库」')
  }
  const existingEntries = fs.readdirSync(dest).filter(name => !name.startsWith('.'))
  if (existingEntries.length > 0) {
    throw new Error('迁移目标文件夹必须为空文件夹，请新建一个空目录作为资料库目录')
  }

  const warnings: string[] = []
  let copiedFiles = 0
  let criticalFailures = 0
  // VACUUM INTO 导出包含 WAL 的完整一致性数据库快照
  db.prepare('VACUUM INTO ?').run(destDb)
  verifyDb(destDb)
  copiedFiles++

  const criticalDirs = new Set<string>(['icons', 'covers', 'posters', 'save-backups', 'archive-assistant'])
  for (const sub of VAULT_ASSET_DIRS) {
    const res = copyDirectoryRecursive(path.join(currentVaultDir, sub), path.join(dest, sub), warnings)
    copiedFiles += res.copied
    if (criticalDirs.has(sub)) criticalFailures += res.failed
  }
  for (const file of VAULT_ASSET_FILES) {
    const srcFile = path.join(currentVaultDir, file)
    if (!fs.existsSync(srcFile)) continue
    try {
      const st = fs.lstatSync(srcFile)
      if (!st.isFile() || st.isSymbolicLink()) continue
      fs.copyFileSync(srcFile, path.join(dest, file))
      copiedFiles++
    } catch {
      warnings.push(`复制配置文件失败：${file}`)
    }
  }

  if (criticalFailures > 0) {
    // 清理本次迁移刚写入的半成品副本，防止用户下次误将其当作有效资料库绑定
    for (const rel of ['baoyi.db', 'baoyi.db-wal', 'baoyi.db-shm', ...VAULT_ASSET_DIRS, ...VAULT_ASSET_FILES]) {
      try {
        fs.rmSync(path.join(dest, rel), { recursive: true, force: true }) // best-effort
      } catch { /* best-effort */ }
    }
    throw new Error(`关键资料资产有 ${criticalFailures} 个文件复制失败，已清理未完成副本并保留原资料库：${warnings.slice(0, 3).join('；')}`)
  }

  let rewrittenPaths = 0
  if (openWritableDb) {
    const cloned = openWritableDb(destDb)
    try {
      const remapped = applyPathRemap(cloned, currentVaultDir, dest)
      rewrittenPaths = remapped.updated
      warnings.push(...remapped.warnings)
    } finally {
      cloned.close?.()
    }
    verifyDb(destDb)
  }

  const prev = readBootstrapConfig(userDataDir)
  writeBootstrapConfig(userDataDir, { ...prev, vaultPath: dest })
  return { vaultDir: dest, copiedFiles, rewrittenPaths, warnings }
}

/**
 * 绑定一个已有的抱一资料库目录（新机一键接管），或绑定空目录作为全新资料库。
 */
export function bindExistingVault(
  targetDir: string,
  currentVaultDir: string,
  userDataDir: string,
  verifyDb: (file: string) => void
): { vaultDir: string; existingDb: boolean } {
  const dest = validateVaultTarget(targetDir, currentVaultDir, userDataDir)
  const dbFile = path.join(dest, 'baoyi.db')
  const existingDb = fs.existsSync(dbFile)
  if (existingDb) {
    verifyDb(dbFile)
  } else {
    const entries = fs.readdirSync(dest).filter(n => !n.startsWith('.'))
    if (entries.length > 0) {
      throw new Error('所选目录中未找到 baoyi.db 且目录不为空；请选择已包含 baoyi.db 的资料库文件夹，或新建一个空文件夹')
    }
  }
  const prev = readBootstrapConfig(userDataDir)
  writeBootstrapConfig(userDataDir, { ...prev, vaultPath: dest })
  return { vaultDir: dest, existingDb }
}

export function resetVaultToDefault(userDataDir: string): string {
  const prev = readBootstrapConfig(userDataDir)
  writeBootstrapConfig(userDataDir, { maxUpgradeSnapshots: prev.maxUpgradeSnapshots ?? DEFAULT_MAX_UPGRADE_SNAPSHOTS })
  return path.resolve(userDataDir)
}

/**
 * 启动期自愈：跨机绑定已有 Vault 后，若库内记录的资产绝对路径指向旧机器不存在的目录，
 * 但同名文件已存在于当前 Vault 的对应资产子目录（posters / covers / icons / save-backups），自动重绑到当前 Vault。
 */
export function healCrossMachineVaultAssetPaths(db: SqlDb, activeVaultDir: string): number {
  const root = path.resolve(activeVaultDir)
  const specs: Array<{ table: string; idCol: string; col: string; subDir: 'posters' | 'covers' | 'icons' | 'save-backups'; expectDir?: boolean }> = [
    { table: 'video_discovery_artwork', idCol: 'url_hash', col: 'path', subDir: 'posters' },
    { table: 'video_meta', idCol: 'resource_id', col: 'poster_path', subDir: 'posters' },
    { table: 'video_meta', idCol: 'resource_id', col: 'thumbnail_path', subDir: 'posters' },
    { table: 'video_meta', idCol: 'resource_id', col: 'fanart_path', subDir: 'posters' },
    { table: 'episode', idCol: 'id', col: 'poster_path', subDir: 'posters' },
    { table: 'episode', idCol: 'id', col: 'thumbnail_path', subDir: 'posters' },
    { table: 'video_watch_history', idCol: 'id', col: 'poster_path', subDir: 'posters' },
    { table: 'resource', idCol: 'id', col: 'icon_path', subDir: 'icons' },
    { table: 'pending_software', idCol: 'id', col: 'icon_path', subDir: 'icons' },
    { table: 'game_meta', idCol: 'resource_id', col: 'cover_path', subDir: 'covers' },
    { table: 'game_meta', idCol: 'resource_id', col: 'background_path', subDir: 'covers' },
    { table: 'save_backups', idCol: 'id', col: 'backup_dir', subDir: 'save-backups', expectDir: true }
  ]

  let healed = 0
  const updates: Array<{ table: string; idCol: string; col: string; id: string; next: string }> = []
  for (const spec of specs) {
    if (!tableExists(db, spec.table) || !columnExists(db, spec.table, spec.col)) continue
    const targetSub = path.join(root, spec.subDir)
    if (!fs.existsSync(targetSub)) continue
    const rows = db.prepare(`SELECT ${spec.idCol} AS id, ${spec.col} AS val FROM ${spec.table} WHERE ${spec.col} IS NOT NULL AND ${spec.col} != ''`).all() as Array<{ id: string; val: string }>
    for (const row of rows) {
      const val = String(row.val || '')
      if (!path.isAbsolute(val) || fs.existsSync(val)) continue
      const normalized = val.replace(/\//g, '\\').toLowerCase()
      const marker = `\\${spec.subDir}\\`
      const idx = normalized.lastIndexOf(marker)
      if (idx < 0) continue
      const rel = val.slice(idx + marker.length)
      if (!rel || rel.includes('..') || path.isAbsolute(rel)) continue
      const candidate = path.join(targetSub, rel)
      if (!fs.existsSync(candidate)) continue
      try {
        const st = fs.lstatSync(candidate)
        if (st.isSymbolicLink()) continue
        if (spec.expectDir ? !st.isDirectory() : !st.isFile()) continue
        updates.push({ table: spec.table, idCol: spec.idCol, col: spec.col, id: row.id, next: candidate })
      } catch { /* ignore */ }
    }
  }
  if (!updates.length) return 0
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const u of updates) {
      db.prepare(`UPDATE ${u.table} SET ${u.col} = ? WHERE ${u.idCol} = ?`).run(u.next, u.id)
      healed++
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return healed
}

/**
 * 滚动清理超出上限的旧升级快照：保留所有手动快照及最近 keepCount 份升级快照。
 * 使用无上限读取（limit = 10000），避免快照总数超过 100 份时最旧升级快照删不到。
 */
export function pruneUpgradeSnapshots(vaultDir: string, keepCount = DEFAULT_MAX_UPGRADE_SNAPSHOTS): SnapshotPruneResult {
  const keep = Math.max(1, Math.min(100, Math.floor(keepCount)))
  const inventory = readSnapshotInventory(vaultDir, 10000)
  const upgrades = inventory.snapshots
    .filter(s => s.reason === 'upgrade')
    .sort((a, b) => b.createdAt - a.createdAt)
  const toRemove = upgrades.slice(keep)
  const snapDir = path.join(path.resolve(vaultDir), 'library-snapshots')
  const warnings: string[] = []
  let removed = 0
  let reclaimedBytes = 0
  for (const item of toRemove) {
    const dataFile = path.join(snapDir, item.file)
    const metaFile = path.join(snapDir, item.id + '.json')
    try {
      if (fs.existsSync(dataFile)) {
        const size = fs.statSync(dataFile).size
        fs.unlinkSync(dataFile)
        reclaimedBytes += size
      }
      if (fs.existsSync(metaFile)) {
        const size = fs.statSync(metaFile).size
        fs.unlinkSync(metaFile)
        reclaimedBytes += size
      }
      removed++
    } catch {
      warnings.push(`未能删除旧快照：${item.id}`)
    }
  }
  return {
    removed,
    kept: Math.max(0, inventory.total - removed),
    reclaimedBytes,
    warnings
  }
}

/* ============================== 盘符 / 根路径批量重映射 ============================== */

function normalizePrefix(raw: string): string {
  const trimmed = String(raw || '').trim()
  if (!trimmed) throw new Error('请输入有效的路径前缀')
  const normalized = trimmed.replace(/\//g, '\\').replace(/\\+$/, '')
  const isDrive = /^[A-Za-z]:(?:\\.*)?$/.test(normalized)
  const isUnc = /^\\\\[^\\]+\\[^\\]+(?:\\.*)?$/.test(normalized)
  if (!isDrive && !isUnc) {
    throw new Error('路径前缀必须是完整盘符路径（如 E: 或 E:\\视频）或网络共享路径（如 \\\\NAS\\Media）')
  }
  return normalized
}

export function remapPathValue(value: string, oldPrefix: string, newPrefix: string): string | null {
  if (!value || typeof value !== 'string') return null
  if (/^(?:https?|remote|baoyi):\/\//i.test(value)) return null
  const unified = value.replace(/\//g, '\\')
  const oldNorm = normalizePrefix(oldPrefix)
  const newNorm = normalizePrefix(newPrefix)
  const lowerVal = unified.toLowerCase()
  const lowerOld = oldNorm.toLowerCase()
  if (lowerVal === lowerOld) return /^[A-Za-z]:$/.test(newNorm) ? newNorm + '\\' : newNorm
  if (lowerVal.startsWith(lowerOld + '\\')) {
    return newNorm + unified.slice(oldNorm.length)
  }
  return null
}

function remapJsonValue(
  raw: string,
  oldPrefix: string,
  newPrefix: string,
  onMatch?: (before: string, after: string) => void
): { changed: boolean; count: number; next: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { changed: false, count: 0, next: raw }
  }
  let count = 0
  const walk = (node: unknown, depth = 0): unknown => {
    if (depth > 40) return node
    if (typeof node === 'string') {
      const next = remapPathValue(node, oldPrefix, newPrefix)
      if (next) {
        count++
        onMatch?.(node, next)
        return next
      }
      return node
    }
    if (!node || typeof node !== 'object') return node
    if (Array.isArray(node)) {
      let dirty = false
      const out = node.map(item => {
        const mapped = walk(item, depth + 1)
        if (mapped !== item) dirty = true
        return mapped
      })
      return dirty ? out : node
    }
    let dirty = false
    const entries = Object.entries(node as Record<string, unknown>).map(([k, v]) => {
      const mapped = walk(v, depth + 1)
      if (mapped !== v) dirty = true
      return [k, mapped] as const
    })
    return dirty ? Object.fromEntries(entries) : node
  }
  const result = walk(parsed)
  if (count === 0) return { changed: false, count: 0, next: raw }
  return { changed: true, count, next: JSON.stringify(result) }
}

const PATH_SETTING_ARRAY_KEYS = ['software_scan_dirs', 'game_scan_dirs', 'video_scan_dirs'] as const
const PATH_SETTING_STRING_KEYS = [
  'organize_root',
  'game_organize_root',
  'video_organize_root',
  'video_download_root',
  'save_backup_root',
  'document_data_dir',
  'music_download_root',
  'video_player_path',
  'image_library_root',
  'image_photo_root',
  'image_misc_root',
  'image_comic_root'
] as const

interface RemapColumnSpec {
  table: string
  idCol: string
  col: string
  label: string
  json?: boolean
}

const REMAP_COLUMNS: RemapColumnSpec[] = [
  // 核心资源表
  { table: 'resource', idCol: 'id', col: 'path', label: '资源主路径' },
  { table: 'resource', idCol: 'id', col: 'source_dir', label: '资源来源目录' },
  { table: 'resource', idCol: 'id', col: 'icon_path', label: '资源图标路径' },
  // 影视与音频
  { table: 'video_directories', idCol: 'resource_id', col: 'directory_path', label: '影视作品目录' },
  { table: 'video_directories', idCol: 'resource_id', col: 'root', label: '影视库根目录' },
  { table: 'video_assets', idCol: 'id', col: 'path', label: '影视媒体文件' },
  { table: 'episode', idCol: 'id', col: 'path', label: '影视分集文件' },
  { table: 'episode', idCol: 'id', col: 'poster_path', label: '影视分集封面' },
  { table: 'episode', idCol: 'id', col: 'thumbnail_path', label: '影视分集缩略图' },
  { table: 'video_meta', idCol: 'resource_id', col: 'poster_path', label: '影视海报' },
  { table: 'video_meta', idCol: 'resource_id', col: 'thumbnail_path', label: '影视预览图' },
  { table: 'video_meta', idCol: 'resource_id', col: 'fanart_path', label: '影视背景图' },
  { table: 'video_meta', idCol: 'resource_id', col: 'parts', label: '影视分段文件', json: true },
  { table: 'video_meta', idCol: 'resource_id', col: 'linked_files', label: '影视附属文件', json: true },
  { table: 'video_meta', idCol: 'resource_id', col: 'subtitle_tracks', label: '影视字幕轨道', json: true },
  { table: 'video_meta', idCol: 'resource_id', col: 'audio_tracks', label: '影视音轨信息', json: true },
  { table: 'video_discovery_artwork', idCol: 'url_hash', col: 'path', label: '找视频封面缓存' },
  { table: 'video_watch_history', idCol: 'id', col: 'poster_path', label: '观看历史封面' },
  { table: 'video_scan_ignores', idCol: 'path', col: 'path', label: '影视忽略路径' },
  { table: 'video_scan_state', idCol: 'path', col: 'path', label: '影视扫描记录' },
  { table: 'video_download_jobs', idCol: 'id', col: 'payload', label: '影视下载任务', json: true },
  // 图片与漫画
  { table: 'image_pages', idCol: 'id', col: 'file', label: '图片与漫画页文件' },
  { table: 'image_groups', idCol: 'id', col: 'directory', label: '图片分组目录' },
  // 游戏与存档
  { table: 'game_meta', idCol: 'resource_id', col: 'cover_path', label: '游戏封面' },
  { table: 'game_meta', idCol: 'resource_id', col: 'background_path', label: '游戏背景图' },
  { table: 'game_meta', idCol: 'resource_id', col: 'save_paths', label: '游戏存档路径', json: true },
  { table: 'game_meta', idCol: 'resource_id', col: 'linked_files', label: '游戏附属文件', json: true },
  { table: 'save_backups', idCol: 'id', col: 'save_path', label: '游戏存档源路径' },
  { table: 'save_backups', idCol: 'id', col: 'backup_dir', label: '游戏存档备份目录' },
  // 软件
  { table: 'software_meta', idCol: 'resource_id', col: 'launchers', label: '软件启动项', json: true },
  { table: 'software_meta', idCol: 'resource_id', col: 'link_target', label: '软件整理目标' },
  { table: 'scan_units', idCol: 'dir', col: 'dir', label: '软件扫描单元' },
  { table: 'scan_units', idCol: 'dir', col: 'root', label: '软件扫描根目录' },
  { table: 'pending_software', idCol: 'id', col: 'exe_path', label: '待确认软件路径' },
  { table: 'pending_software', idCol: 'id', col: 'source_dir', label: '待确认软件目录' },
  { table: 'pending_software', idCol: 'id', col: 'icon_path', label: '待确认软件图标' },
  { table: 'skip_list', idCol: 'exe_path', col: 'exe_path', label: '软件跳过清单' },
  { table: 'skip_list', idCol: 'exe_path', col: 'source_dir', label: '软件跳过目录' },
  // 文库与项目
  { table: 'document_files', idCol: 'id', col: 'path', label: '文库附属文件' },
  { table: 'document_recycle', idCol: 'resource_id', col: 'payload', label: '文库回收站记录', json: true },
  { table: 'project_meta', idCol: 'resource_id', col: 'entries', label: '项目快捷入口', json: true },
  { table: 'project_meta', idCol: 'resource_id', col: 'default_entry', label: '项目默认入口' },
  { table: 'project_launch_profiles', idCol: 'id', col: 'command', label: '项目启动命令' },
  { table: 'project_launch_profiles', idCol: 'id', col: 'cwd', label: '项目启动工作目录' },
  { table: 'resource_links', idCol: 'id', col: 'path', label: '跨模块关联路径' }
]

function tableExists(db: SqlDb, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
}

function columnExists(db: SqlDb, table: string, col: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return cols.some(c => c.name === col)
}

export function previewPathRemap(db: SqlDb, rawOld: string, rawNew: string): PathRemapPreview {
  const oldPrefix = normalizePrefix(rawOld)
  const newPrefix = normalizePrefix(rawNew)
  if (oldPrefix.toLowerCase() === newPrefix.toLowerCase()) throw new Error('新旧路径前缀相同，无需替换')

  const policy = getPrivacyPolicy(db)
  const hiddenResourceIds = new Set<string>()
  if (policy.enabled && tableExists(db, 'resource')) {
    const pred = resourcePrivacySql(policy, 'r')
    const hiddenRows = db.prepare(`SELECT r.id FROM resource r WHERE NOT (${pred.sql})`).all(...pred.params) as Array<{ id: string }>
    for (const row of hiddenRows) hiddenResourceIds.add(String(row.id))
  }
  const canExposeSample = (spec: RemapColumnSpec, rowId: string): boolean => {
    if (!policy.enabled) return true
    if (spec.table === 'video_discovery_artwork' || spec.table === 'video_watch_history') return false
    if (spec.table === 'resource' || spec.idCol === 'resource_id') return !hiddenResourceIds.has(String(rowId))
    return true
  }

  const counts = new Map<string, number>()
  const samples: Array<{ before: string; after: string }> = []
  let totalMatches = 0

  for (const spec of REMAP_COLUMNS) {
    if (!tableExists(db, spec.table) || !columnExists(db, spec.table, spec.col)) continue
    const rows = db.prepare(`SELECT ${spec.idCol} AS id, ${spec.col} AS val FROM ${spec.table} WHERE ${spec.col} IS NOT NULL AND ${spec.col} != ''`).all() as Array<{ id: string; val: string }>
    let matched = 0
    for (const row of rows) {
      const expose = canExposeSample(spec, String(row.id))
      if (spec.json) {
        const res = remapJsonValue(row.val, oldPrefix, newPrefix, (before, after) => {
          if (expose && samples.length < 15) samples.push({ before, after })
        })
        if (res.changed) {
          matched += res.count
          totalMatches += res.count
        }
      } else {
        const next = remapPathValue(row.val, oldPrefix, newPrefix)
        if (!next) continue
        matched++
        totalMatches++
        if (expose && samples.length < 15) samples.push({ before: row.val, after: next })
      }
    }
    if (matched > 0) counts.set(spec.label, (counts.get(spec.label) || 0) + matched)
  }

  let settingMatches = 0
  if (tableExists(db, 'settings')) {
    for (const key of PATH_SETTING_STRING_KEYS) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
      if (!row?.value) continue
      try {
        const parsed = JSON.parse(row.value)
        if (typeof parsed === 'string') {
          const next = remapPathValue(parsed, oldPrefix, newPrefix)
          if (next) {
            settingMatches++
            totalMatches++
            if (samples.length < 15) samples.push({ before: parsed, after: next })
          }
        }
      } catch { /* ignore */ }
    }
    for (const key of PATH_SETTING_ARRAY_KEYS) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
      if (!row?.value) continue
      try {
        const parsed = JSON.parse(row.value)
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item !== 'string') continue
            const next = remapPathValue(item, oldPrefix, newPrefix)
            if (next) {
              settingMatches++
              totalMatches++
              if (samples.length < 15) samples.push({ before: item, after: next })
            }
          }
        }
      } catch { /* ignore */ }
    }
  }
  if (settingMatches > 0) counts.set('扫描与整理设置项', settingMatches)

  return {
    oldPrefix,
    newPrefix,
    totalMatches,
    byTable: [...counts.entries()].map(([label, count]) => ({ label, count })),
    samples
  }
}

export function applyPathRemap(db: SqlDb, rawOld: string, rawNew: string): PathRemapResult {
  const oldPrefix = normalizePrefix(rawOld)
  const newPrefix = normalizePrefix(rawNew)
  if (oldPrefix.toLowerCase() === newPrefix.toLowerCase()) throw new Error('新旧路径前缀相同，无需替换')

  let updated = 0
  const warnings: string[] = []
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const spec of REMAP_COLUMNS) {
      if (!tableExists(db, spec.table) || !columnExists(db, spec.table, spec.col)) continue
      const rows = db.prepare(`SELECT ${spec.idCol} AS id, ${spec.col} AS val FROM ${spec.table} WHERE ${spec.col} IS NOT NULL AND ${spec.col} != ''`).all() as Array<{ id: string; val: string }>
      const stmt = db.prepare(`UPDATE ${spec.table} SET ${spec.col} = ? WHERE ${spec.idCol} = ?`)
      for (const row of rows) {
        if (spec.json) {
          const res = remapJsonValue(row.val, oldPrefix, newPrefix)
          if (!res.changed) continue
          try {
            stmt.run(res.next, row.id)
            updated += res.count
          } catch {
            warnings.push(`跳过冲突记录（${spec.label}）：${row.id}`)
          }
        } else {
          const next = remapPathValue(row.val, oldPrefix, newPrefix)
          if (!next) continue
          try {
            stmt.run(next, row.id)
            updated++
          } catch {
            warnings.push(`跳过冲突路径（${spec.label}）：${next}`)
          }
        }
      }
    }

    if (tableExists(db, 'settings')) {
      const saveSetting = db.prepare('UPDATE settings SET value = ? WHERE key = ?')
      for (const key of PATH_SETTING_STRING_KEYS) {
        const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
        if (!row?.value) continue
        try {
          const parsed = JSON.parse(row.value)
          if (typeof parsed === 'string') {
            const next = remapPathValue(parsed, oldPrefix, newPrefix)
            if (next) {
              saveSetting.run(JSON.stringify(next), key)
              updated++
            }
          }
        } catch { /* ignore */ }
      }
      for (const key of PATH_SETTING_ARRAY_KEYS) {
        const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
        if (!row?.value) continue
        try {
          const parsed = JSON.parse(row.value)
          if (Array.isArray(parsed)) {
            let changed = false
            const mapped = parsed.map(item => {
              if (typeof item !== 'string') return item
              const next = remapPathValue(item, oldPrefix, newPrefix)
              if (next) { changed = true; updated++; return next }
              return item
            })
            if (changed) {
              const seen = new Set<string>()
              const deduped = mapped.filter(item => {
                if (typeof item !== 'string') return true
                const k = item.toLowerCase()
                if (seen.has(k)) return false
                seen.add(k)
                return true
              })
              saveSetting.run(JSON.stringify(deduped), key)
            }
          }
        } catch { /* ignore */ }
      }
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return { updated, warnings }
}
