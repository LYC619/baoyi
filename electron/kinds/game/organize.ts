import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, realpathSync } from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  GameItem,
  GameOrganizePlan,
  GameOrganizePreview,
  GameOrganizePreviewItem,
  GameOrganizeResult,
  GameOrganizeScope,
  GameOrganizeStep,
  GameOrganizeUndoResult,
  GameRemovalBatchResult,
  GameRemovalPreviewItem
} from '../../../src/types/game.ts'
import type { SqlDb } from '../../services/storage/schema.ts'
import { isDriveRoot, samePath } from '../../services/system/fstree.ts'
import { entryExists, moveDir } from '../software/organize/fsops.ts'
import { nestedInside, sameVolume } from '../software/organize/plan.ts'
import { getGame, listGames, updateGame } from './db.ts'

let gameFsActive = false
export const gameOrganizeBusy = (): boolean => gameFsActive
export async function withGameFsMutation<T>(run: () => Promise<T>): Promise<T> {
  if (gameFsActive) throw new Error('游戏目录正在整理或清理中，请稍后再试')
  gameFsActive = true
  try {
    return await run()
  } finally {
    gameFsActive = false
  }
}

const SHARED_LEAF_DIRS = new Set([
  'downloads', 'desktop', 'documents', 'pictures', 'videos', 'music',
  '下载', '桌面', '文档', '图片', '视频', '音乐',
  'program files', 'program files (x86)', 'windows', 'system32', 'users'
])

function windowsCoreSystemRoots(): string[] {
  const env = process.env
  return [
    env.SystemRoot || env.WINDIR || '',
    env.ProgramData || '',
    env.ProgramFiles || '',
    env['ProgramFiles(x86)'] || ''
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && /^[a-zA-Z]:[\\/]/.test(v.trim()))
    .map((v) => path.resolve(v.trim()))
}

function windowsAppDataRoots(): string[] {
  const env = process.env
  return [env.APPDATA || '', env.LOCALAPPDATA || '']
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && /^[a-zA-Z]:[\\/]/.test(v.trim()))
    .map((v) => path.resolve(v.trim()))
}

function isWindowsSystemProtected(candidate: string, coreSysRoots: string[], appDataRoots: string[]): boolean {
  for (const sysDir of coreSysRoots) {
    if (samePath(candidate, sysDir) || inside(sysDir, candidate)) return true
  }
  const tmp = path.resolve(os.tmpdir())
  const tmpReal = (() => { try { return realpathSync(tmp) } catch { return tmp } })()
  if (samePath(candidate, tmp) || samePath(candidate, tmpReal)) return true
  const isInsideTmpSubdir =
    (inside(tmp, candidate) && !samePath(tmp, candidate)) ||
    (inside(tmpReal, candidate) && !samePath(tmpReal, candidate))
  for (const appDir of appDataRoots) {
    if (samePath(candidate, appDir)) return true
    if (inside(appDir, candidate) && !isInsideTmpSubdir) return true
  }
  return false
}

function overlapsWindowsSystemDir(candidate: string, coreSysRoots: string[], appDataRoots: string[]): boolean {
  if (isWindowsSystemProtected(candidate, coreSysRoots, appDataRoots)) return true
  for (const sysDir of [...coreSysRoots, ...appDataRoots]) {
    if (inside(candidate, sysDir)) return true
  }
  return false
}

function isStrictLocalAbsolutePath(raw: string): boolean {
  const val = String(raw || '').trim()
  if (!val || val.length > 4096) return false
  if (val.startsWith('\\\\') || val.startsWith('//')) return false
  if (!/^[a-zA-Z]:[\\/]/.test(val)) return false
  if (val.split(/[\\/]/).includes('..')) return false
  return true
}

function sanitizeSegment(raw: string, fallback = '未分类'): string {
  let clean = (raw || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 80).replace(/[. ]+$/, '')
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean) || clean.startsWith('.')) clean = '_' + clean
  return clean || fallback
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

function rebasePath(value: string, from: string, to: string): string {
  if (!value || !path.isAbsolute(value)) return value
  const resolved = path.resolve(value)
  const resolvedFrom = path.resolve(from)
  if (samePath(resolved, resolvedFrom)) return path.resolve(to)
  if (inside(resolvedFrom, resolved)) {
    return path.join(path.resolve(to), path.relative(resolvedFrom, resolved))
  }
  return value
}

async function resolvePathSet(rawList: string[]): Promise<string[]> {
  const set = new Set<string>()
  for (const item of rawList) {
    if (!item || !item.trim()) continue
    const resolved = path.resolve(item.trim())
    set.add(resolved)
    const real = await fsp.realpath(resolved).catch(() => '')
    if (real) set.add(real)
  }
  return [...set]
}

async function verifyNoSymlinkChain(targetPath: string): Promise<{ existingAncestor: string; realAncestor: string }> {
  let cur = path.resolve(targetPath)
  while (true) {
    try {
      const stat = await fsp.lstat(cur)
      if (stat.isSymbolicLink()) {
        throw new Error('目标路径或其上级目录包含符号链接，不支持自动整理')
      }
      if (!stat.isDirectory()) {
        throw new Error('目标路径或其上级路径不是有效文件夹')
      }
      const real = await fsp.realpath(cur)
      if (!samePath(real, cur)) {
        throw new Error('目标路径或其上级目录包含符号链接，不支持自动整理')
      }
      return { existingAncestor: cur, realAncestor: real }
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        const parent = path.dirname(cur)
        if (parent === cur) throw new Error('目标目录所在磁盘或路径不可用')
        cur = parent
        continue
      }
      throw err
    }
  }
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function moveSingleFile(from: string, to: string): Promise<{ ok: boolean; note: string }> {
  if (!(await entryExists(from))) return { ok: false, note: `源文件不存在：${from}` }
  if (await entryExists(to)) return { ok: false, note: `目标已存在同名文件，已跳过：${to}` }
  await fsp.mkdir(path.dirname(to), { recursive: true })
  if (sameVolume(from, to)) {
    try {
      await fsp.rename(from, to)
      return { ok: true, note: '' }
    } catch (err: any) {
      if (err?.code !== 'EXDEV') {
        return { ok: false, note: `移动文件失败：${err?.code ?? err?.message ?? '未知错误'}` }
      }
    }
  }
  // 跨盘先写入唯一临时文件并校验，再原子改名；绝不对目标位置原有文件执行 unlink
  const tmp = `${to}.baoyi-tmp-${randomUUID()}`
  try {
    await fsp.copyFile(from, tmp, fsp.constants.COPYFILE_EXCL)
    const [srcStat, tmpStat, srcHash, tmpHash] = await Promise.all([
      fsp.stat(from),
      fsp.stat(tmp),
      sha256File(from),
      sha256File(tmp)
    ])
    if (srcStat.size !== tmpStat.size || srcHash !== tmpHash) {
      await fsp.unlink(tmp).catch(() => { /* best-effort */ })
      return { ok: false, note: '跨盘复制校验不一致，源文件已保留' }
    }
    if (await entryExists(to)) {
      await fsp.unlink(tmp).catch(() => { /* best-effort */ })
      return { ok: false, note: `目标已存在同名文件，已跳过：${to}` }
    }
    await fsp.rename(tmp, to)
  } catch (err: any) {
    await fsp.unlink(tmp).catch(() => { /* best-effort */ })
    if (err?.code === 'EEXIST') return { ok: false, note: `目标已存在同名文件，已跳过：${to}` }
    return { ok: false, note: `复制文件失败：${err?.code ?? err?.message ?? '未知错误'}` }
  }
  try {
    await fsp.unlink(from)
  } catch (err: any) {
    return { ok: true, note: `已复制到目标，但源文件删除失败（${err?.code ?? '被占用'}），请手动清理：${from}` }
  }
  return { ok: true, note: '' }
}

export async function validateGameOrganizeRoot(rootDir: string, internalProtectedDirs: string[] = []): Promise<string> {
  if (!isStrictLocalAbsolutePath(rootDir)) {
    throw new Error('游戏整理目标目录必须是有效的本地绝对路径')
  }
  const resolved = path.resolve(rootDir.trim())
  if (isDriveRoot(resolved)) {
    throw new Error('不能直接将磁盘根目录设为游戏整理目标目录，请选择子文件夹')
  }
  const { existingAncestor, realAncestor } = await verifyNoSymlinkChain(resolved)
  const relTail = path.relative(existingAncestor, resolved)
  const projectedReal = relTail ? path.join(realAncestor, relTail) : realAncestor

  const protectedInternal = await resolvePathSet(internalProtectedDirs)
  for (const dir of protectedInternal) {
    if (
      samePath(resolved, dir) || inside(dir, resolved) || inside(resolved, dir) ||
      samePath(projectedReal, dir) || inside(dir, projectedReal) || inside(projectedReal, dir)
    ) {
      throw new Error('不能将抱一程序或资料库内部目录设为游戏整理目标目录')
    }
  }
  const coreSysRoots = await resolvePathSet(windowsCoreSystemRoots())
  const appDataRoots = await resolvePathSet(windowsAppDataRoots())
  if (
    isWindowsSystemProtected(resolved, coreSysRoots, appDataRoots) ||
    isWindowsSystemProtected(projectedReal, coreSysRoots, appDataRoots)
  ) {
    throw new Error('不能将系统目录设为游戏整理目标目录，请选择数据盘上的文件夹')
  }
  return resolved
}

function queryOptionalPaths(db: SqlDb, sql: string, ...params: unknown[]): string[] {
  try {
    return (db.prepare(sql).all(...params) as Array<{ p?: string | null }>)
      .map((r) => (typeof r.p === 'string' ? r.p.trim() : ''))
      .filter((p) => p && path.isAbsolute(p))
  } catch (err: any) {
    if (typeof err?.message === 'string' && /no such table/i.test(err.message)) return []
    throw err
  }
}

function collectOtherAssetPaths(db: SqlDb, excludeGameId: string): string[] {
  const paths: string[] = []
  const push = (rows: string[]) => { for (const p of rows) paths.push(path.resolve(p)) }
  push(queryOptionalPaths(db, "SELECT backup_dir AS p FROM save_backups WHERE backup_dir IS NOT NULL AND backup_dir != ''"))
  push(queryOptionalPaths(db, "SELECT path AS p FROM document_files WHERE resource_id <> ? AND path IS NOT NULL AND path != ''", excludeGameId))
  push(queryOptionalPaths(db, "SELECT path AS p FROM episode WHERE resource_id <> ? AND path IS NOT NULL AND path != ''", excludeGameId))
  push(queryOptionalPaths(db, "SELECT path AS p FROM video_assets WHERE resource_id <> ? AND path IS NOT NULL AND path != ''", excludeGameId))
  push(queryOptionalPaths(db, "SELECT directory_path AS p FROM video_directories WHERE resource_id <> ? AND directory_path IS NOT NULL AND directory_path != ''", excludeGameId))
  push(queryOptionalPaths(db, "SELECT file AS p FROM image_pages WHERE resource_id <> ? AND file IS NOT NULL AND file != ''", excludeGameId))
  push(queryOptionalPaths(db, "SELECT directory AS p FROM image_groups WHERE directory IS NOT NULL AND directory != ''"))
  push(queryOptionalPaths(db, "SELECT dir AS p FROM scan_units WHERE dir IS NOT NULL AND dir != ''"))
  return paths
}

interface ResolvedTarget {
  ok: true
  scope: GameOrganizeScope
  target: string
}

interface BlockedTarget {
  ok: false
  status: 'missing' | 'blocked'
  reason: string
  target: string
  scope: GameOrganizeScope
}

async function resolveGameTarget(
  db: SqlDb,
  game: GameItem,
  protectedList: string[],
  internalProtectedList: string[],
  isRunning?: (id: string) => boolean
): Promise<ResolvedTarget | BlockedTarget> {
  const isApk = /\.apk$/i.test(game.path)
  if (!isStrictLocalAbsolutePath(game.path)) {
    return { ok: false, status: 'blocked', reason: '游戏入口路径不是有效的本地路径，已跳过自动处理', target: game.path, scope: isApk ? 'file' : 'directory' }
  }
  const gameFile = path.resolve(game.path)
  const gameDir = path.resolve(game.source_dir || path.dirname(gameFile))

  if (isRunning?.(game.id)) {
    return { ok: false, status: 'blocked', reason: '游戏正在运行中，请先关闭后再操作', target: isApk ? gameFile : gameDir, scope: isApk ? 'file' : 'directory' }
  }

  let fileStat: Awaited<ReturnType<typeof fsp.lstat>>
  try {
    fileStat = await fsp.lstat(gameFile)
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: false, status: 'missing', reason: '本地游戏入口文件不存在或所在磁盘未连接', target: isApk ? gameFile : gameDir, scope: isApk ? 'file' : 'directory' }
    }
    return { ok: false, status: 'blocked', reason: '无法访问游戏入口文件（权限不足或磁盘异常）', target: isApk ? gameFile : gameDir, scope: isApk ? 'file' : 'directory' }
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    return { ok: false, status: 'blocked', reason: '游戏入口是符号链接或非常规文件，已跳过自动处理', target: gameFile, scope: isApk ? 'file' : 'directory' }
  }

  const others = db
    .prepare('SELECT id, path, source_dir FROM resource WHERE id <> ?')
    .all(game.id) as Array<{ id: string; path: string; source_dir: string }>
  const otherAssets = collectOtherAssetPaths(db, game.id)
  const coreSysRoots = await resolvePathSet(windowsCoreSystemRoots())
  const appDataRoots = await resolvePathSet(windowsAppDataRoots())

  // 安卓安装包（.apk）永远不拥有所在父目录，只按单文件处理，杜绝误动同目录其它文件
  if (isApk) {
    const realFile = await fsp.realpath(gameFile).catch(() => '')
    if (!realFile || !samePath(realFile, gameFile)) {
      return { ok: false, status: 'blocked', reason: '安装包路径包含符号链接，请在资源管理器中手动处理', target: gameFile, scope: 'file' }
    }
    if (internalProtectedList.some((p) => samePath(gameFile, p) || inside(p, gameFile))) {
      return { ok: false, status: 'blocked', reason: '安装包位于抱一内部目录中，已自动保护', target: gameFile, scope: 'file' }
    }
    if (isWindowsSystemProtected(gameFile, coreSysRoots, appDataRoots)) {
      return { ok: false, status: 'blocked', reason: '安装包位于系统目录中，已自动保护', target: gameFile, scope: 'file' }
    }
    if (
      others.some((other) => other.path && samePath(other.path, gameFile)) ||
      otherAssets.some((p) => samePath(p, gameFile))
    ) {
      return { ok: false, status: 'blocked', reason: '此安装包文件与其他已登记资源共用，已自动保护', target: gameFile, scope: 'file' }
    }
    return { ok: true, scope: 'file', target: gameFile }
  }

  // Windows 游戏按独立目录校验
  let dirStat: Awaited<ReturnType<typeof fsp.lstat>>
  try {
    dirStat = await fsp.lstat(gameDir)
  } catch {
    return { ok: false, status: 'blocked', reason: '游戏所在目录不存在或不可访问', target: gameDir, scope: 'directory' }
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return { ok: false, status: 'blocked', reason: '游戏目录是符号链接或非常规目录，暂不支持自动移动或删除', target: gameDir, scope: 'directory' }
  }
  const realDir = await fsp.realpath(gameDir).catch(() => '')
  if (!realDir || !samePath(realDir, gameDir)) {
    return { ok: false, status: 'blocked', reason: '游戏目录路径包含符号链接，请在资源管理器中手动处理', target: gameDir, scope: 'directory' }
  }
  if (!inside(gameDir, gameFile)) {
    return { ok: false, status: 'blocked', reason: '游戏启动文件不在记录的所在目录内，请先重新定位游戏目录', target: gameDir, scope: 'directory' }
  }
  if (isDriveRoot(gameDir)) {
    return { ok: false, status: 'blocked', reason: '游戏位于磁盘根目录，不能整体移动或删除', target: gameDir, scope: 'directory' }
  }
  const leaf = path.basename(gameDir.replace(/[\\/]+$/, '')).toLowerCase()
  if (SHARED_LEAF_DIRS.has(leaf)) {
    return { ok: false, status: 'blocked', reason: '游戏位于系统或个人共用目录，不能整体移动或删除', target: gameDir, scope: 'directory' }
  }
  if (overlapsWindowsSystemDir(gameDir, coreSysRoots, appDataRoots)) {
    return { ok: false, status: 'blocked', reason: '游戏位于系统受保护目录中，不能整体移动或删除', target: gameDir, scope: 'directory' }
  }
  if (internalProtectedList.some((p) => samePath(gameDir, p) || inside(p, gameDir) || inside(gameDir, p))) {
    return { ok: false, status: 'blocked', reason: '游戏位于抱一内部受保护目录中，不能整体移动或删除', target: gameDir, scope: 'directory' }
  }
  if (protectedList.some((p) => samePath(gameDir, p) || inside(gameDir, p))) {
    return { ok: false, status: 'blocked', reason: '游戏所在目录为受保护目录或扫描根目录，不能整体移动或删除', target: gameDir, scope: 'directory' }
  }
  if (
    others.some(
      (other) =>
        (other.path && (inside(gameDir, other.path) || inside(other.path, gameDir))) ||
        (other.source_dir && (samePath(gameDir, other.source_dir) || inside(gameDir, other.source_dir)))
    ) ||
    otherAssets.some((p) => samePath(gameDir, p) || inside(gameDir, p))
  ) {
    return { ok: false, status: 'blocked', reason: '此目录与其他已登记资源或存档备份共用，为防止误操作已自动保护', target: gameDir, scope: 'directory' }
  }

  return { ok: true, scope: 'directory', target: gameDir }
}

function expectedNextEntryPath(game: GameItem, scope: GameOrganizeScope, from: string, to: string): string {
  return scope === 'file' ? path.resolve(to) : rebasePath(game.path, from, to)
}

function hasResourcePathConflict(db: SqlDb, excludeId: string, candidatePath: string): boolean {
  const row = db
    .prepare('SELECT id FROM resource WHERE path = ? COLLATE NOCASE AND id <> ? LIMIT 1')
    .get(path.resolve(candidatePath), excludeId) as { id: string } | undefined
  return Boolean(row)
}

function updateGamePathsInDb(db: SqlDb, game: GameItem, scope: GameOrganizeScope, from: string, to: string): void {
  const nextPath = expectedNextEntryPath(game, scope, from, to)
  const nextSourceDir = scope === 'file' ? path.dirname(path.resolve(to)) : path.resolve(to)
  const nextSavePaths = game.save_paths.map((sp) => {
    const next = scope === 'directory' ? rebasePath(sp.path, from, to) : sp.path
    return next !== sp.path ? { ...sp, path: next, verified_at: 0 } : sp
  })
  const nextLinkedFiles = game.linked_files.map((lf) => ({
    ...lf,
    path: scope === 'directory' ? rebasePath(lf.path, from, to) : lf.path
  }))
  const nextCover = scope === 'directory' ? rebasePath(game.cover_path, from, to) : game.cover_path
  const nextBg = scope === 'directory' ? rebasePath(game.background_path, from, to) : game.background_path

  db.exec('SAVEPOINT organize_game_path')
  try {
    db.prepare(
      `UPDATE resource SET path = ?, source_dir = ?, file_name = ?, updated_at = ? WHERE id = ? AND kind = 'game'`
    ).run(nextPath, nextSourceDir, path.basename(nextPath), Date.now(), game.id)
    updateGame(db, game.id, {
      save_paths: nextSavePaths,
      linked_files: nextLinkedFiles,
      cover_path: nextCover,
      background_path: nextBg
    })
    if (scope === 'directory') {
      const backups = db
        .prepare('SELECT id, save_path FROM save_backups WHERE resource_id = ?')
        .all(game.id) as Array<{ id: string; save_path: string }>
      for (const b of backups) {
        const rebased = rebasePath(b.save_path, from, to)
        if (rebased !== b.save_path) {
          db.prepare('UPDATE save_backups SET save_path = ? WHERE id = ?').run(rebased, b.id)
        }
      }
    }
    db.exec('RELEASE SAVEPOINT organize_game_path')
  } catch (err) {
    db.exec('ROLLBACK TO SAVEPOINT organize_game_path')
    db.exec('RELEASE SAVEPOINT organize_game_path')
    throw err
  }
}

export function readGameOrganizePlans(historyFile: string): GameOrganizePlan[] {
  if (!existsSync(historyFile)) return []
  try {
    const raw = JSON.parse(readFileSync(historyFile, 'utf8'))
    return Array.isArray(raw) ? raw : []
  } catch {
    return []
  }
}

async function writeGameOrganizePlans(historyFile: string, plans: GameOrganizePlan[]): Promise<void> {
  await fsp.mkdir(path.dirname(historyFile), { recursive: true })
  const tmp = `${historyFile}.${randomUUID()}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(plans.slice(0, 100), null, 2) + '\n', 'utf8')
  await fsp.rename(tmp, historyFile)
}

export async function previewGameOrganize(
  db: SqlDb,
  rootDir: string,
  options: {
    ids?: string[]
    protectedPaths?: string[]
    internalProtectedDirs?: string[]
    isRunning?: (id: string) => boolean
  } = {}
): Promise<GameOrganizePreview> {
  const root = await validateGameOrganizeRoot(rootDir, options.internalProtectedDirs)
  const protectedList = await resolvePathSet(options.protectedPaths || [])
  const internalProtectedList = await resolvePathSet(options.internalProtectedDirs || [])
  const uniqueIds = options.ids?.length ? [...new Set(options.ids)] : null
  const games = uniqueIds
    ? uniqueIds.map((id) => getGame(db, id)).filter((g): g is GameItem => Boolean(g))
    : listGames(db, { group: 'all' })

  const items: GameOrganizePreviewItem[] = []
  const claimedTargets = new Set<string>()
  let ready = 0
  let already = 0
  let conflict = 0
  let missing = 0
  let blocked = 0

  for (const game of games) {
    const name = game.name_zh || game.name_en || game.file_name || game.id
    const category = game.category?.trim() || '未分类'
    const catDir = path.join(root, sanitizeSegment(category, '未分类'))
    const resolved = await resolveGameTarget(db, game, protectedList, internalProtectedList, options.isRunning)

    if (!resolved.ok) {
      const dest = path.join(catDir, path.basename(resolved.target))
      if (resolved.status === 'missing') missing++
      else blocked++
      items.push({
        id: game.id,
        name,
        category,
        scope: resolved.scope,
        from: resolved.target,
        to: dest,
        sameVolume: sameVolume(resolved.target, dest),
        status: resolved.status,
        reason: resolved.reason
      })
      continue
    }

    const from = resolved.target
    const to = path.join(catDir, path.basename(from))
    const sv = sameVolume(from, to)

    if (samePath(from, to)) {
      already++
      items.push({ id: game.id, name, category, scope: resolved.scope, from, to, sameVolume: sv, status: 'already', reason: '已在目标分类目录下' })
      continue
    }
    if (resolved.scope === 'directory' && nestedInside(from, to)) {
      blocked++
      items.push({ id: game.id, name, category, scope: resolved.scope, from, to, sameVolume: sv, status: 'blocked', reason: '目标路径位于当前游戏目录内部，无法嵌套移动' })
      continue
    }
    const normTo = path.resolve(to).toLowerCase()
    if ((await entryExists(to)) || claimedTargets.has(normTo)) {
      conflict++
      items.push({ id: game.id, name, category, scope: resolved.scope, from, to, sameVolume: sv, status: 'conflict', reason: '目标位置已存在同名文件或目录' })
      continue
    }
    const nextEntry = expectedNextEntryPath(game, resolved.scope, from, to)
    if (hasResourcePathConflict(db, game.id, nextEntry)) {
      conflict++
      items.push({ id: game.id, name, category, scope: resolved.scope, from, to, sameVolume: sv, status: 'conflict', reason: '目标路径已被资料库中的另一条记录占用' })
      continue
    }

    claimedTargets.add(normTo)
    ready++
    items.push({ id: game.id, name, category, scope: resolved.scope, from, to, sameVolume: sv, status: 'ready', reason: '' })
  }

  return {
    root,
    total: items.length,
    ready,
    already,
    conflict,
    missing,
    blocked,
    items
  }
}

export async function applyGameOrganize(
  db: SqlDb,
  ids: string[],
  rootDir: string,
  historyFile: string,
  options: {
    protectedPaths?: string[]
    internalProtectedDirs?: string[]
    isRunning?: (id: string) => boolean
  } = {}
): Promise<GameOrganizeResult> {
  const uniqueIds = [...new Set(ids)]
  if (!uniqueIds.length) throw new Error('请选择要整理的游戏')
  const preview = await previewGameOrganize(db, rootDir, { ...options, ids: uniqueIds })
  const protectedList = await resolvePathSet(options.protectedPaths || [])
  const internalProtectedList = await resolvePathSet(options.internalProtectedDirs || [])
  const planId = randomUUID()
  const steps: GameOrganizeStep[] = []
  let moved = 0
  let skipped = 0
  let failed = 0

  for (const item of preview.items) {
    if (item.status === 'already') {
      skipped++
      continue
    }
    if (item.status !== 'ready') {
      failed++
      steps.push({ gameId: item.id, name: item.name, scope: item.scope, from: item.from, to: item.to, ok: false, note: item.reason })
      continue
    }
    const latest = getGame(db, item.id)
    if (!latest) {
      failed++
      steps.push({ gameId: item.id, name: item.name, scope: item.scope, from: item.from, to: item.to, ok: false, note: '游戏记录已不存在' })
      continue
    }
    // 移动前即时复查运行态、安全边界与分类目录非符号链接
    const rechecked = await resolveGameTarget(db, latest, protectedList, internalProtectedList, options.isRunning)
    if (!rechecked.ok || !samePath(rechecked.target, item.from) || rechecked.scope !== item.scope) {
      failed++
      steps.push({
        gameId: item.id,
        name: item.name,
        scope: item.scope,
        from: item.from,
        to: item.to,
        ok: false,
        note: rechecked.ok ? '游戏路径在移动前发生变化，请重新预览' : rechecked.reason
      })
      continue
    }
    const catDir = path.dirname(item.to)
    try {
      const { existingAncestor, realAncestor } = await verifyNoSymlinkChain(catDir)
      const tail = path.relative(existingAncestor, catDir)
      const projectedCat = tail ? path.join(realAncestor, tail) : realAncestor
      const realRoot = await fsp.realpath(preview.root).catch(() => preview.root)
      if (!inside(realRoot, projectedCat)) {
        throw new Error('目标分类目录指向整理根目录之外，已阻止移动')
      }
    } catch (err: any) {
      failed++
      steps.push({ gameId: item.id, name: item.name, scope: item.scope, from: item.from, to: item.to, ok: false, note: err?.message ?? '目标分类目录校验失败' })
      continue
    }
    const nextEntry = expectedNextEntryPath(latest, item.scope, item.from, item.to)
    if (hasResourcePathConflict(db, latest.id, nextEntry)) {
      failed++
      steps.push({ gameId: item.id, name: item.name, scope: item.scope, from: item.from, to: item.to, ok: false, note: '目标路径已被资料库中的另一条记录占用' })
      continue
    }

    const outcome = item.scope === 'directory' ? await moveDir(item.from, item.to) : await moveSingleFile(item.from, item.to)
    if (!outcome.ok) {
      failed++
      steps.push({ gameId: item.id, name: item.name, scope: item.scope, from: item.from, to: item.to, ok: false, note: outcome.note })
      continue
    }
    try {
      updateGamePathsInDb(db, latest, item.scope, item.from, item.to)
      moved++
      steps.push({ gameId: item.id, name: item.name, scope: item.scope, from: item.from, to: item.to, ok: true, note: outcome.note })
    } catch (err: any) {
      let rollbackNote = ''
      if (outcome.note) {
        rollbackNote = `文件已复制到 ${item.to} 且原位置仍有残留，未自动覆盖原目录`
      } else {
        const rb = item.scope === 'directory' ? await moveDir(item.to, item.from) : await moveSingleFile(item.to, item.from)
        if (!rb.ok) {
          rollbackNote = `文件已移至 ${item.to} 且自动回退失败（${rb.note}），请手动核对或重新定位`
        }
      }
      failed++
      const baseErr = `更新资料库路径失败：${err?.message ?? String(err)}`
      steps.push({
        gameId: item.id,
        name: item.name,
        scope: item.scope,
        from: item.from,
        to: item.to,
        ok: false,
        note: rollbackNote ? `${baseErr}；${rollbackNote}` : baseErr
      })
    }
  }

  if (moved > 0 || steps.length > 0) {
    const existing = readGameOrganizePlans(historyFile)
    const plan: GameOrganizePlan = {
      id: planId,
      created_at: Date.now(),
      root: preview.root,
      undone_at: 0,
      steps
    }
    await writeGameOrganizePlans(historyFile, [plan, ...existing])
  }

  return { planId, root: preview.root, moved, skipped, failed, steps }
}

export async function undoGameOrganize(
  db: SqlDb,
  planId: string,
  historyFile: string,
  isRunning?: (id: string) => boolean
): Promise<GameOrganizeUndoResult> {
  const initialPlans = readGameOrganizePlans(historyFile)
  const initialPlan = initialPlans.find((p) => p.id === planId)
  if (!initialPlan) throw new Error('找不到对应的游戏整理记录')
  if (initialPlan.undone_at > 0) throw new Error('这次整理已经撤销过了')

  const pendingIndices: number[] = []
  for (let i = initialPlan.steps.length - 1; i >= 0; i--) {
    const s = initialPlan.steps[i]
    if (s.ok && !s.undone) pendingIndices.push(i)
  }

  let restored = 0
  let failed = 0
  const notes: string[] = []
  const newlyUndone = new Set<number>()

  for (const idx of pendingIndices) {
    const step = initialPlan.steps[idx]
    if (isRunning?.(step.gameId)) {
      failed++
      notes.push(`${step.name}：游戏正在运行中，请关闭后再撤销`)
      continue
    }
    const game = getGame(db, step.gameId)
    if (game) {
      const currentTarget = step.scope === 'file' ? path.resolve(game.path) : path.resolve(game.source_dir || path.dirname(game.path))
      if (!samePath(currentTarget, step.to)) {
        failed++
        notes.push(`${step.name}：游戏当前位置已变更，为防误移其他目录已跳过撤回`)
        continue
      }
    }
    let toStat: Awaited<ReturnType<typeof fsp.lstat>> | null = null
    try {
      toStat = await fsp.lstat(step.to)
    } catch (err: any) {
      if (err?.code === 'ENOENT') toStat = null
      else {
        failed++
        notes.push(`${step.name}：无法访问目标位置，撤回跳过`)
        continue
      }
    }
    if (!toStat) {
      failed++
      notes.push(`${step.name}：目标位置已不存在，无法原路撤回`)
      continue
    }
    if (toStat.isSymbolicLink()) {
      failed++
      notes.push(`${step.name}：目标位置已变为符号链接，已跳过自动撤回`)
      continue
    }
    if (await entryExists(step.from)) {
      failed++
      notes.push(`${step.name}：原位置已存在同名文件或目录，已跳过`)
      continue
    }
    const outcome = step.scope === 'directory' ? await moveDir(step.to, step.from) : await moveSingleFile(step.to, step.from)
    if (!outcome.ok) {
      failed++
      notes.push(`${step.name}：${outcome.note}`)
      continue
    }
    if (game) {
      try {
        updateGamePathsInDb(db, game, step.scope, step.to, step.from)
      } catch (err: any) {
        const rb = step.scope === 'directory' ? await moveDir(step.from, step.to) : await moveSingleFile(step.from, step.to)
        failed++
        notes.push(
          `${step.name}：更新数据库路径失败（${err?.message ?? String(err)}）${rb.ok ? '，已保持原状' : `，且文件停留在 ${step.from}`}`
        )
        continue
      }
    }
    const catDir = path.dirname(step.to)
    if (inside(initialPlan.root, catDir) && !samePath(initialPlan.root, catDir)) {
      await fsp.rmdir(catDir).catch(() => { /* best-effort */ })
    }
    newlyUndone.add(idx)
    restored++
  }

  // 重新读取最新历史后再落盘，确保已撤回步骤不丢失、绝不发生部分撤销永久死锁
  if (newlyUndone.size > 0 || pendingIndices.length === 0) {
    const freshPlans = readGameOrganizePlans(historyFile)
    const freshPlan = freshPlans.find((p) => p.id === planId)
    if (freshPlan) {
      for (const idx of newlyUndone) {
        if (freshPlan.steps[idx]) freshPlan.steps[idx].undone = true
      }
      if (freshPlan.steps.filter((s) => s.ok).every((s) => s.undone)) {
        freshPlan.undone_at = Date.now()
      }
      await writeGameOrganizePlans(historyFile, freshPlans)
    }
  }

  return { planId, restored, failed, notes }
}

export async function previewGameRemoval(
  db: SqlDb,
  ids: string[],
  options: {
    protectedPaths?: string[]
    internalProtectedDirs?: string[]
    isRunning?: (id: string) => boolean
  } = {}
): Promise<{ items: GameRemovalPreviewItem[]; targets: Map<string, { path: string; scope: GameOrganizeScope }>; canDeleteAnyFiles: boolean }> {
  const protectedList = await resolvePathSet(options.protectedPaths || [])
  const internalProtectedList = await resolvePathSet(options.internalProtectedDirs || [])
  const items: GameRemovalPreviewItem[] = []
  const targets = new Map<string, { path: string; scope: GameOrganizeScope }>()

  for (const id of new Set(ids)) {
    const game = getGame(db, id)
    if (!game) continue
    const name = game.name_zh || game.name_en || game.file_name || game.id
    const backupCount = Number(
      (db.prepare('SELECT COUNT(*) AS n FROM save_backups WHERE resource_id = ?').get(game.id) as { n?: number } | undefined)?.n || 0
    )
    const resolved = await resolveGameTarget(db, game, protectedList, internalProtectedList, options.isRunning)
    if (resolved.ok) {
      targets.set(game.id, { path: resolved.target, scope: resolved.scope })
      items.push({
        id: game.id,
        name,
        path: game.path,
        targetPath: resolved.target,
        targetType: resolved.scope,
        canDeleteFiles: true,
        reason: '',
        backupCount
      })
    } else {
      items.push({
        id: game.id,
        name,
        path: game.path,
        targetPath: resolved.target,
        targetType: 'none',
        canDeleteFiles: false,
        reason: resolved.reason,
        backupCount
      })
    }
  }

  return {
    items,
    targets,
    canDeleteAnyFiles: targets.size > 0
  }
}

export async function applyGameRemovalBatch(
  db: SqlDb,
  ids: string[],
  deleteFiles: boolean,
  options: {
    expectedTargets?: Map<string, { path: string; scope: GameOrganizeScope }>
    protectedPaths?: string[]
    internalProtectedDirs?: string[]
    isRunning?: (id: string) => boolean
    trash: (target: string) => Promise<void>
    removeRecord: (id: string) => void
  }
): Promise<GameRemovalBatchResult> {
  if (deleteFiles && !options.expectedTargets) {
    throw new Error('删除本地文件前必须先完成安全预览')
  }
  const protectedList = await resolvePathSet(options.protectedPaths || [])
  const internalProtectedList = await resolvePathSet(options.internalProtectedDirs || [])
  const trashedPathSet = new Set<string>()
  let removed = 0
  let trashed = 0
  const failed: Array<{ id: string; name: string; error: string }> = []

  for (const id of new Set(ids)) {
    const game = getGame(db, id)
    if (!game) continue
    const name = game.name_zh || game.name_en || game.file_name || game.id

    if (options.isRunning?.(game.id)) {
      failed.push({ id: game.id, name, error: '游戏正在运行中，请先关闭后再删除' })
      continue
    }

    if (deleteFiles) {
      const expected = options.expectedTargets!.get(game.id)
      if (expected) {
        const rechecked = await resolveGameTarget(db, game, protectedList, internalProtectedList, options.isRunning)
        if (!rechecked.ok || !samePath(rechecked.target, expected.path) || rechecked.scope !== expected.scope) {
          failed.push({ id: game.id, name, error: rechecked.ok ? '本地文件位置在预览后发生变化，请重新预览' : rechecked.reason })
          continue
        }
        const normTarget = path.resolve(rechecked.target).toLowerCase()
        if (!trashedPathSet.has(normTarget)) {
          try {
            await options.trash(rechecked.target)
            trashedPathSet.add(normTarget)
            trashed++
          } catch (err: any) {
            failed.push({ id: game.id, name, error: `移入回收站失败（文件可能被占用）：${err?.message ?? String(err)}` })
            continue
          }
        }
      }
    }

    try {
      options.removeRecord(game.id)
      removed++
    } catch (err: any) {
      failed.push({ id: game.id, name, error: err?.message ?? String(err) })
    }
  }

  return { removed, trashed, failed }
}
