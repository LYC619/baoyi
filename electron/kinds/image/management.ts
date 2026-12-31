import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { SqlDb } from '../../services/storage/schema.ts'
import { ImageLibrary } from './library.ts'
import { IMAGE_TYPE_FOLDER, sanitizeImageDirName, validateDownloadRoot, validatePlannedDirectory } from './download-target.ts'
import type { ImageMoveResult, ImageType } from '../../../src/types/image.ts'

type Move = { id: string; source: string; destination: string; groupId?: string; directory?: string }
const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
const inside = (root: string, file: string) => {
  const rel = path.relative(root, file)
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}
const safeName = sanitizeImageDirName
const locks = new Set<string>()
export function assertImageFilesIdle(id: string) {
  if (locks.has(id)) throw new Error('这部作品正在整理，请稍后重试')
}
export function lockImageFiles(id: string) {
  assertImageFilesIdle(id)
  locks.add(id)
  return () => locks.delete(id)
}

function activeJobMatches(
  db: SqlDb,
  id: string,
  statuses: readonly string[]
): boolean {
  const item = new ImageLibrary(db).get(id)
  if (!item) throw new Error('资源不可用')
  const marks = statuses.map(() => '?').join(',')
  for (const row of db.prepare(`SELECT payload FROM image_download_jobs WHERE status IN (${marks})`).all(...statuses) as { payload: string }[]) {
    try {
      const job = JSON.parse(row.payload)
      const matchesPica = item.source === 'pica' && Boolean(item.sourceId) && job.work?.id === item.sourceId
      const matchesProvider = Boolean(item.sourceId) && job.provider === item.source && job.workId === item.sourceId
      if (job.resourceId === id || matchesPica || matchesProvider) return true
    } catch {
      /* ignore malformed payload */
    }
  }
  return false
}

function checkIdle(db: SqlDb, id: string) {
  assertImageFilesIdle(id)
  if (activeJobMatches(db, id, ['queued', 'running', 'paused', 'failed', 'interrupted'])) {
    throw new Error('请先停止并移除这部作品的未完成下载任务，再整理文件')
  }
}

export function assertNoActiveDownload(db: SqlDb, id: string) {
  assertImageFilesIdle(id)
  if (activeJobMatches(db, id, ['queued', 'running'])) {
    throw new Error('这部作品正在下载或排队中，请先暂停或取消任务后再移除')
  }
}

async function resolveProtectedList(protectedPaths: string[]): Promise<string[]> {
  const result = new Set<string>()
  for (const raw of protectedPaths.filter(Boolean)) {
    const resolved = path.resolve(raw)
    result.add(resolved)
    const real = await fs.realpath(resolved).catch(() => '')
    if (real) result.add(real)
  }
  return [...result]
}

export async function imageFileTarget(db: SqlDb, id: string, protectedPaths: string[] = []): Promise<string> {
  const item = new ImageLibrary(db).get(id)
  if (!item) throw new Error('资源不可用')
  if (locks.has(id)) throw new Error('这部作品正在整理，请稍后重试')
  const source = path.resolve(item.path)
  let stat: Awaited<ReturnType<typeof fs.lstat>>
  try {
    stat = await fs.lstat(source)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error('本地文件或文件夹不存在，无法删除原文件；如仅需清理条目可选择「仅删除库内记录」')
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new Error('无权访问该本地文件或文件夹，请检查权限后重试')
    }
    throw cause
  }
  if (stat.isSymbolicLink() || !same(await fs.realpath(source), source)) {
    throw new Error('暂不移动或删除链接目录，请在资源管理器中处理')
  }
  const normalizedProtected = await resolveProtectedList(protectedPaths)
  if (
    same(source, path.parse(source).root) ||
    normalizedProtected.some((root) => same(source, root) || inside(source, root))
  ) {
    throw new Error('不能移动或删除受保护的资料根目录或其上级目录，请选择单部作品目录')
  }
  const others = db.prepare('SELECT id,path,source_dir FROM resource WHERE id<>?').all(id) as {
    id: string
    path: string
    source_dir: string
  }[]
  if (others.some((other) => other.path && (inside(source, other.path) || inside(other.path, source)))) {
    throw new Error('此目录与其他已登记资源共享，不能整体移动或删除')
  }
  if (others.some((other) => other.source_dir && (same(source, other.source_dir) || inside(source, other.source_dir)))) {
    throw new Error('此目录被其他条目用作来源根目录')
  }
  checkIdle(db, id)
  return source
}

export function rememberedImageDirectory(db: SqlDb, groupId: string | null): string {
  if (!groupId) return ''
  const library = new ImageLibrary(db)
  const group = library.groups().find((g) => g.id === groupId)
  if (!group) return ''
  if (group.directory) return group.directory
  // Only infer a legacy category folder when all matching parent paths agree.
  const candidates = [
    ...new Set(
      library
        .list({ groupId, type: group.type })
        .map((item) => path.dirname(item.path))
        .filter((parent) => path.basename(parent) === safeName(group.name))
    )
  ]
  return candidates.length === 1 ? candidates[0] : ''
}

async function checkDestinationParent(parent: string) {
  let ancestor = parent
  while (
    !(await fs.lstat(ancestor).catch((cause) => {
      if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') return null
      throw cause
    }))
  ) {
    const next = path.dirname(ancestor)
    if (next === ancestor) throw new Error('目标目录不可用')
    ancestor = next
  }
  if (!same(await fs.realpath(ancestor), ancestor) || !(await fs.stat(ancestor)).isDirectory()) {
    throw new Error('目标目录包含链接或不是目录')
  }
}

export async function planImageMove(
  db: SqlDb,
  ids: string[],
  root: string,
  byCategory = false,
  protectedPaths: string[] = [],
  configuredRoots?: Partial<Record<ImageType, string>>,
  internalProtectedDirs: string[] = [],
  libraryRoot = ''
): Promise<Move[]> {
  if (!Array.isArray(ids) || !ids.length || ids.length > 5000) throw new Error('请选择需要整理的作品')
  const target = root ? await validateDownloadRoot(root, internalProtectedDirs, '整理目标目录') : ''
  let validatedLibraryRoot = ''
  const trimmedLibraryRoot = libraryRoot.trim()
  const library = new ImageLibrary(db)
  const groups = library.groups()
  const resolvedConfiguredRoots: Partial<Record<ImageType, string>> = {}
  const validatedRemembered = new Map<string, string>()
  const plan: Move[] = []
  for (const id of new Set(ids)) {
    const item = library.get(id)
    const label = item?.name ? `「${item.name}」` : ''
    let source: string
    try {
      source = await imageFileTarget(db, id, protectedPaths)
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause)
      throw new Error(label ? `${label}无法整理：${msg}` : msg)
    }
    const group = groups.find((g) => g.id === item!.groupId)
    let typeRoot = resolvedConfiguredRoots[item!.type] || ''
    if (!target && byCategory && !typeRoot) {
      if (configuredRoots?.[item!.type]?.trim()) {
        typeRoot = await validateDownloadRoot(configuredRoots[item!.type]!.trim(), internalProtectedDirs, '图库根目录')
        resolvedConfiguredRoots[item!.type] = typeRoot
      } else if (trimmedLibraryRoot) {
        if (!validatedLibraryRoot) {
          validatedLibraryRoot = await validateDownloadRoot(trimmedLibraryRoot, internalProtectedDirs, '图库总根目录')
        }
        typeRoot = await validatePlannedDirectory(
          path.join(validatedLibraryRoot, IMAGE_TYPE_FOLDER[item!.type]),
          internalProtectedDirs,
          '图库分类根目录'
        )
        resolvedConfiguredRoots[item!.type] = typeRoot
      }
    }
    let parent = ''
    if (target) {
      parent = byCategory ? path.join(target, safeName(group?.name || '未分类')) : target
    } else if (byCategory) {
      if (typeRoot) {
        parent = path.join(typeRoot, safeName(group?.name || '未分类'))
      } else {
        const rawRemembered = rememberedImageDirectory(db, item!.groupId)
        if (rawRemembered) {
          let checked = validatedRemembered.get(rawRemembered)
          if (!checked) {
            checked = await validatePlannedDirectory(rawRemembered, internalProtectedDirs, '分类存放目录')
            validatedRemembered.set(rawRemembered, checked)
          }
          parent = checked
        }
      }
    }
    if (!parent) throw new Error(`${label}尚未设置图库根目录或分类存放目录，请先设置根目录或选择目标目录`)
    await checkDestinationParent(parent)
    if (same(source, parent)) continue
    const destination = path.join(parent, path.basename(source))
    if (same(source, destination)) continue
    if (inside(source, destination)) throw new Error(`${label}不能移动到自己的子目录`)
    if (
      (await fs.lstat(destination).catch((cause) => {
        if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') return null
        throw cause
      })) ||
      plan.some((row) => same(row.destination, destination))
    ) {
      throw new Error(`${label}目标存在同名文件或目录：` + destination)
    }
    plan.push({ id, source, destination, ...(byCategory && group ? { groupId: group.id, directory: parent } : {}) })
  }
  return plan
}

async function digest(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function fingerprint(file: string): Promise<string[]> {
  const result: string[] = []
  async function visit(current: string) {
    const stat = await fs.lstat(current)
    if (stat.isSymbolicLink()) throw new Error('作品中含链接，跨盘移动前请先处理链接')
    const relative = path.relative(file, current)
    if (stat.isDirectory()) {
      result.push(relative + '/')
      for (const name of (await fs.readdir(current)).sort()) await visit(path.join(current, name))
    } else if (stat.isFile()) result.push(relative + ':' + stat.size + ':' + (await digest(current)))
    else throw new Error('作品中存在不支持的文件类型')
  }
  await visit(file)
  return result
}

function collectDownloadJobRoots(db: SqlDb): string[] {
  const roots: string[] = []
  for (const row of db.prepare("SELECT payload FROM image_download_jobs WHERE status IN ('queued','running','paused','failed','interrupted')").all() as { payload: string }[]) {
    try {
      const job = JSON.parse(row.payload)
      if (typeof job.root === 'string' && job.root) roots.push(path.resolve(job.root))
    } catch {
      /* ignore */
    }
  }
  return roots
}

export async function moveImageItems(
  db: SqlDb,
  plan: Move[],
  trash: (file: string) => Promise<void>,
  protectedPaths: string[] = []
): Promise<ImageMoveResult> {
  for (const row of plan) {
    if (!same(await imageFileTarget(db, row.id, protectedPaths), row.source)) throw new Error('作品位置已改变，请重新预览')
    if (
      await fs.lstat(row.destination).catch((cause) => {
        if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') return null
        throw cause
      })
    ) {
      throw new Error('目标已经存在，请重新预览')
    }
  }
  for (const row of plan) checkIdle(db, row.id)
  // Snapshot group directories BEFORE the transaction updates image_groups.directory
  const priorGroups = db.prepare('SELECT id, directory, hidden FROM image_groups').all() as Array<{
    id: string
    directory: string
    hidden: number
  }>
  for (const row of plan) locks.add(row.id)
  const completed: Array<Move & { copied: boolean }> = []
  const warnings: string[] = []
  try {
    for (const row of plan) {
      await checkDestinationParent(path.dirname(row.destination))
      if (
        await fs.lstat(row.destination).catch((cause) => {
          if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') return null
          throw cause
        })
      ) {
        throw new Error('目标已经存在，请重新预览')
      }
      await fs.mkdir(path.dirname(row.destination), { recursive: true })
      let copied = false
      try {
        await fs.rename(row.source, row.destination)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        const before = await fingerprint(row.source)
        const stage = row.destination + '.baoyi-moving-' + randomUUID()
        try {
          await fs.cp(row.source, stage, { recursive: true, errorOnExist: true, force: false })
          const after = await fingerprint(stage)
          if (before.length !== after.length || before.some((entry, index) => entry !== after[index])) {
            throw new Error('跨盘复制校验不一致，原目录保持不变')
          }
          await fs.rename(stage, row.destination)
          copied = true
        } catch (cause) {
          await fs.rm(stage, { recursive: true, force: true }).catch(() => {
            /* best-effort */
          })
          throw cause
        }
      }
      completed.push({ ...row, copied })
    }
    db.exec('SAVEPOINT image_move')
    try {
      for (const row of completed) {
        const pages = db.prepare('SELECT id,file FROM image_pages WHERE resource_id=?').all(row.id) as {
          id: string
          file: string
        }[]
        for (const page of pages) {
          if (!inside(row.source, page.file)) throw new Error('登记页面位于作品目录之外')
          db.prepare('UPDATE image_pages SET file=? WHERE id=?').run(
            path.join(row.destination, path.relative(row.source, page.file)),
            page.id
          )
        }
        db.prepare('UPDATE resource SET path=?,source_dir=?,file_name=?,updated_at=? WHERE id=?').run(
          row.destination,
          path.dirname(row.destination),
          path.basename(row.destination),
          Date.now(),
          row.id
        )
        if (row.groupId && row.directory) {
          db.prepare('UPDATE image_groups SET directory=? WHERE id=?').run(row.directory, row.groupId)
        }
      }
      db.exec('RELEASE image_move')
    } catch (error) {
      db.exec('ROLLBACK TO image_move; RELEASE image_move')
      throw error
    }
  } catch (error) {
    for (const row of completed.reverse()) {
      try {
        if (row.copied) await fs.rm(row.destination, { recursive: true, force: true })
        else await fs.rename(row.destination, row.source)
      } catch (cause) {
        warnings.push(`回退失败，文件保留在 ${row.destination}：${String(cause)}`)
      }
    }
    throw new Error(String((error as Error).message) + (warnings.length ? '\n' + warnings.join('\n') : ''))
  } finally {
    for (const row of plan) locks.delete(row.id)
  }
  for (const row of completed.filter((row) => row.copied)) {
    try {
      await trash(row.source)
    } catch {
      warnings.push('新位置已生效；原目录未能送回收站，请手动清理：' + row.source)
    }
  }
  // 仅清理移动前属于可见受管分类的空目录（严格排除符号链接、隐藏分组、活跃下载根目录、盘符根、受保护目录及仍被资源引用的目录）
  const movedParents = [...new Set(completed.map((row) => path.dirname(row.source)).filter(Boolean))]
  const normalizedProtected = await resolveProtectedList(protectedPaths)
  const activeResPaths = db.prepare('SELECT path, source_dir FROM resource').all() as Array<{ path: string; source_dir: string }>
  const currentGroups = db.prepare('SELECT id, directory, hidden FROM image_groups').all() as Array<{
    id: string
    directory: string
    hidden: number
  }>
  const downloadRoots = collectDownloadJobRoots(db)
  for (const parent of movedParents) {
    try {
      const resolved = path.resolve(parent)
      const matchedVisiblePrior = priorGroups.filter((g) => !g.hidden && g.directory && same(g.directory, resolved))
      if (!matchedVisiblePrior.length) continue
      if (priorGroups.some((g) => g.hidden && g.directory && same(g.directory, resolved))) continue
      if (currentGroups.some((g) => g.hidden && g.directory && same(g.directory, resolved))) continue
      if (downloadRoots.some((r) => same(r, resolved) || inside(resolved, r))) continue
      if (same(resolved, path.parse(resolved).root)) continue
      if (normalizedProtected.some((p) => same(resolved, p) || inside(resolved, p))) continue
      if (
        activeResPaths.some(
          (r) => (r.path && (same(r.path, resolved) || inside(resolved, r.path))) || (r.source_dir && same(r.source_dir, resolved))
        )
      ) {
        continue
      }
      const st = await fs.lstat(resolved)
      if (!st.isDirectory() || st.isSymbolicLink() || !same(await fs.realpath(resolved), resolved)) continue
      const entries = await fs.readdir(resolved)
      if (entries.length) continue
      await fs.rmdir(resolved)
      for (const g of currentGroups) {
        if (!g.hidden && g.directory && same(g.directory, resolved)) {
          db.prepare("UPDATE image_groups SET directory='' WHERE id=?").run(g.id)
        }
      }
    } catch {
      /* best-effort */
    }
  }
  return { moved: completed.length, paths: completed.map((row) => row.destination), warnings }
}

export interface ImageRemovalPreviewItem {
  id: string
  name: string
  path: string
  pageCount: number
  isArchive: boolean
  canDeleteFiles: boolean
  blockedReason: string
}
export interface ImageRemovalPreview {
  token?: string
  items: ImageRemovalPreviewItem[]
  canDeleteAnyFiles: boolean
}
export async function previewImageRemoval(
  db: SqlDb,
  ids: string[],
  protectedPaths: string[] = []
): Promise<ImageRemovalPreview & { resolvedTargets: Map<string, string> }> {
  const lib = new ImageLibrary(db)
  const items: ImageRemovalPreviewItem[] = []
  const resolvedTargets = new Map<string, string>()
  for (const id of [...new Set(ids)]) {
    const item = lib.get(id)
    if (!item) continue
    let canDeleteFiles = false
    let blockedReason = ''
    try {
      const target = await imageFileTarget(db, id, protectedPaths)
      resolvedTargets.set(item.id, target)
      canDeleteFiles = true
    } catch (err) {
      blockedReason = err instanceof Error ? err.message : String(err)
    }
    items.push({
      id: item.id,
      name: item.name,
      path: item.path,
      pageCount: item.pageCount,
      isArchive: /\.(zip|cbz)$/i.test(item.path),
      canDeleteFiles,
      blockedReason
    })
  }
  return { items, canDeleteAnyFiles: items.some((i) => i.canDeleteFiles), resolvedTargets }
}

export async function removeImageFiles(
  db: SqlDb,
  id: string,
  trash: (file: string) => Promise<void>,
  protectedPaths: string[] = [],
  expectedTarget?: string
): Promise<void> {
  const target = await imageFileTarget(db, id, protectedPaths)
  if (expectedTarget && !same(target, expectedTarget)) {
    throw new Error('作品目录位置在预览后发生变化，已取消删除，请重新预览确认')
  }
  checkIdle(db, id)
  locks.add(id)
  try {
    await trash(target)
    new ImageLibrary(db).remove(id)
  } finally {
    locks.delete(id)
  }
}

export async function removeImageItemsBatch(
  db: SqlDb,
  ids: string[],
  deleteFiles: boolean,
  trash: (file: string) => Promise<void>,
  protectedPaths: string[] = [],
  expectedTargets?: Map<string, string>
): Promise<{ removed: number; trashed: number; warnings: string[] }> {
  const lib = new ImageLibrary(db)
  let removed = 0
  let trashed = 0
  const warnings: string[] = []
  for (const id of [...new Set(ids)]) {
    const item = lib.get(id)
    if (!item) continue
    if (deleteFiles) {
      try {
        const expected = expectedTargets?.get(id)
        if (expectedTargets && !expected) {
          throw new Error('预览时判定受保护或不可删除本地文件，已跳过')
        }
        await removeImageFiles(db, id, trash, protectedPaths, expected)
        removed++
        trashed++
      } catch (err) {
        warnings.push(`${item.name}：${err instanceof Error ? err.message : String(err)}`)
      }
    } else {
      try {
        assertNoActiveDownload(db, id)
        lib.remove(id)
        removed++
      } catch (err) {
        warnings.push(`${item.name}：${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  return { removed, trashed, warnings }
}
