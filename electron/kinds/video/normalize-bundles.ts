import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import type { SqlDb } from '../../services/storage/schema.ts'
import { getSettings } from '../../services/storage/settings-store.ts'
import { getVideo, listEpisodes, updateVideo } from './db.ts'
import { ensureHiddenInternalDir, readVideoBundle } from './bundle.ts'
import { getVideoWorkLibrary } from './library.ts'
import { persistVideoWorkBundle } from './local-sync.ts'
import { videoPathKey } from './local-files.ts'
import { frameFfmpeg } from './frame-generator.ts'
import { HENTAI_CATEGORY } from './taxonomy.ts'
import { verifyDecodableImageFile } from '../../services/media/artwork-files.ts'

const inside = (root: string, target: string) => {
  const rel = path.relative(root, target)
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

const samePath = (a: string, b: string) => videoPathKey(a) === videoPathKey(b)

export interface VideoBundleNormalizeEntry {
  resourceId: string
  title: string
  directory: string
  legacyFiles: string[]
  migrateWorkPoster: boolean
  migrateEpisodePosters: number
}

export interface VideoBundleNormalizePreview {
  totalWorks: number
  needsWork: number
  entries: VideoBundleNormalizeEntry[]
}

export interface VideoBundleNormalizeResult {
  processed: number
  legacyCleaned: number
  postersMigrated: number
  warnings: string[]
}

function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function configuredRootKeys(d: SqlDb): Set<string> {
  const s = getSettings(d)
  const raw = [
    ...(s.video_scan_dirs || []),
    s.video_organize_root || '',
    s.video_download_root || '',
    s.music_download_root || ''
  ].filter(Boolean)
  return new Set(raw.map(r => videoPathKey(path.resolve(r))))
}

function isExclusiveWorkDirectory(d: SqlDb, resourceId: string, directory: string, protectedRoots: Set<string>): boolean {
  let resolved = ''
  try {
    resolved = path.resolve(directory)
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return false
  } catch {
    return false
  }
  const key = videoPathKey(resolved)
  if (samePath(resolved, path.parse(resolved).root) || protectedRoots.has(key)) return false
  for (const rootKey of protectedRoots) {
    // 禁止把包含某个配置根目录的上级目录当作作品专属目录
    if (key.length < rootKey.length && rootKey.startsWith(key.endsWith(path.sep) ? key : key + path.sep)) return false
  }
  const otherDir = d.prepare('SELECT resource_id, directory_path FROM video_directories WHERE resource_id != ?').all(resourceId) as Array<{ resource_id: string; directory_path: string }>
  if (otherDir.some(r => r.directory_path && (samePath(r.directory_path, resolved) || inside(resolved, r.directory_path) || inside(r.directory_path, resolved)))) return false
  const otherRes = d.prepare("SELECT id, path FROM resource WHERE kind = 'video' AND id != ?").all(resourceId) as Array<{ id: string; path: string }>
  if (otherRes.some(r => r.path && !r.path.startsWith('remote://') && (samePath(r.path, resolved) || inside(resolved, r.path)))) return false
  const otherEp = d.prepare('SELECT resource_id, path FROM episode WHERE resource_id != ?').all(resourceId) as Array<{ resource_id: string; path: string }>
  if (otherEp.some(r => r.path && !r.path.startsWith('remote://') && (samePath(r.path, resolved) || inside(resolved, r.path)))) return false
  const otherAsset = d.prepare('SELECT resource_id, path FROM video_assets WHERE resource_id != ?').all(resourceId) as Array<{ resource_id: string; path: string }>
  if (otherAsset.some(r => r.path && !r.path.startsWith('remote://') && (samePath(r.path, resolved) || inside(resolved, r.path)))) return false
  return true
}

function findWorkDirectory(d: SqlDb, resourceId: string, protectedRoots: Set<string>): { directory: string; bundleId: string } {
  const binding = d.prepare('SELECT directory_path, bundle_id FROM video_directories WHERE resource_id = ?').get(resourceId) as { directory_path?: string; bundle_id?: string } | undefined
  if (binding?.directory_path) {
    try {
      const resolved = path.resolve(binding.directory_path)
      if (isExclusiveWorkDirectory(d, resourceId, resolved, protectedRoots)) {
        return { directory: resolved, bundleId: String(binding.bundle_id || '') }
      }
    } catch { /* ignore */ }
  }
  const item = getVideo(d, resourceId)
  if (!item || !item.path || item.path.startsWith('remote://')) return { directory: '', bundleId: '' }
  try {
    const resolved = path.resolve(item.path)
    if (isExclusiveWorkDirectory(d, resourceId, resolved, protectedRoots)) {
      return { directory: resolved, bundleId: String(binding?.bundle_id || '') }
    }
  } catch { /* ignore */ }
  return { directory: '', bundleId: '' }
}

function listSafeLegacyRootFiles(directory: string, expectedBundleId: string): string[] {
  const found: string[] = []
  let bundle: ReturnType<typeof readVideoBundle> = null
  try {
    bundle = readVideoBundle(directory)
  } catch {
    bundle = null
  }
  const activeBundleId = (expectedBundleId || bundle?.bundle_id || '').toLowerCase()
  const managed = bundle?.managed_files || {}
  try {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const low = entry.name.toLowerCase()
      if (low === '.baoyi-owner.json' || low === 'baoyi.json.bak') {
        found.push(entry.name)
      } else if (low === '简介.md') {
        // 仅清理抱一曾写入且未被用户修改过的自动生成简介，绝不误删用户自建笔记/说明
        const recordedHash = managed['简介.md']
        if (recordedHash) {
          try {
            if (sha256File(path.join(directory, entry.name)) === recordedHash) {
              found.push(entry.name)
            }
          } catch { /* ignore */ }
        }
      } else if (low.endsWith('.baoyi.json') && low !== 'baoyi.json') {
        // 仅清理归属当前作品的旧单集 sidecar，避免误删其他工具或他人作品配置
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(directory, entry.name), 'utf8')) as { bundle_id?: string; id?: string }
          const fileBundleId = String(parsed?.bundle_id || '').toLowerCase()
          if (activeBundleId && fileBundleId === activeBundleId) {
            found.push(entry.name)
          }
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return found
}

function isExternalExistingFile(file: string | undefined, directory: string): file is string {
  if (!file || !path.isAbsolute(file)) return false
  if (inside(directory, file)) return false
  try {
    const st = fs.statSync(file)
    return st.isFile() && st.size > 0
  } catch {
    return false
  }
}

function assertPrivacyAllowsIds(d: SqlDb, ids?: string[]): void {
  if (!ids?.length || !getSettings(d).hide_hentai) return
  for (const id of ids) {
    const item = getVideo(d, id)
    if (item && item.category === HENTAI_CATEGORY) {
      throw new Error('所选类型已隐藏，请重新选择')
    }
  }
}

export function previewVideoBundleNormalization(d: SqlDb, ids?: string[]): VideoBundleNormalizePreview {
  assertPrivacyAllowsIds(d, ids)
  const hideHentai = getSettings(d).hide_hentai === true
  const protectedRoots = configuredRootKeys(d)
  const targetIds = ids?.length
    ? [...new Set(ids)]
    : (d.prepare("SELECT id FROM resource WHERE kind = 'video' AND is_archived = 0").all() as Array<{ id: string }>).map(r => r.id)
  const entries: VideoBundleNormalizeEntry[] = []
  for (const id of targetIds) {
    const item = getVideo(d, id)
    if (!item || item.media_kind === 'audio' || item.storage_state === 'remote') continue
    if (hideHentai && item.category === HENTAI_CATEGORY) continue
    const { directory, bundleId } = findWorkDirectory(d, id, protectedRoots)
    if (!directory) continue
    const legacyFiles = listSafeLegacyRootFiles(directory, bundleId)
    const migrateWorkPoster = isExternalExistingFile(item.poster_path, directory)
    const episodes = listEpisodes(d, id)
    const externalEpPaths = new Set<string>()
    for (const ep of episodes) {
      if (isExternalExistingFile(ep.poster_path, directory)) externalEpPaths.add(videoPathKey(ep.poster_path))
      if (isExternalExistingFile(ep.thumbnail_path, directory)) externalEpPaths.add(videoPathKey(ep.thumbnail_path))
    }
    const migrateEpisodePosters = externalEpPaths.size
    if (!legacyFiles.length && !migrateWorkPoster && !migrateEpisodePosters) continue
    entries.push({
      resourceId: id,
      title: item.name_zh || item.name_en || item.file_name,
      directory,
      legacyFiles,
      migrateWorkPoster,
      migrateEpisodePosters
    })
  }
  return { totalWorks: targetIds.length, needsWork: entries.length, entries }
}

async function copyArtworkInto(source: string, destDir: string, preferredName?: string): Promise<string> {
  const bytes = fs.readFileSync(source)
  const srcHash = createHash('sha256').update(bytes).digest('hex')
  const ext = (path.extname(source).toLowerCase() || '.png').replace(/[^.a-z0-9]/g, '') || '.png'
  const fileName = preferredName ? `${preferredName}${ext}` : `${srcHash.slice(0, 24)}${ext}`
  fs.mkdirSync(destDir, { recursive: true })
  const dest = path.join(destDir, fileName)
  if (fs.existsSync(dest)) {
    try {
      if (sha256File(dest) === srcHash) return dest
      const existingCheck = await verifyDecodableImageFile(dest)
      if (existingCheck.ok && preferredName) {
        // 目标已有完好海报图且与源不同：先备份旧图进 .baoyi 再原子替换，避免丢失用户原图
        const backupName = `${preferredName}.prev-${Date.now()}${ext}`
        const backupDir = path.join(destDir, '.baoyi', 'artwork')
        fs.mkdirSync(backupDir, { recursive: true })
        fs.copyFileSync(dest, path.join(backupDir, backupName))
      }
    } catch { /* 现有文件损坏则直接原子替换 */ }
  }
  const tmp = path.join(destDir, `.${fileName}.${randomUUID().slice(0, 8)}.tmp`)
  try {
    fs.writeFileSync(tmp, bytes)
    fs.renameSync(tmp, dest)
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { /* best-effort */ }
  }
  return dest
}

export async function applyVideoBundleNormalization(d: SqlDb, ids?: string[]): Promise<VideoBundleNormalizeResult> {
  const preview = previewVideoBundleNormalization(d, ids)
  let processed = 0
  let legacyCleaned = 0
  let postersMigrated = 0
  const warnings: string[] = []

  for (const entry of preview.entries) {
    const item = getVideo(d, entry.resourceId)
    if (!item || !fs.existsSync(entry.directory)) continue
    try {
      ensureHiddenInternalDir(entry.directory)
      const internalDir = path.join(entry.directory, '.baoyi')
      const artworkDir = path.join(internalDir, 'artwork')

      // 1. 归位散落在外部目录的作品主海报到 <作品目录>/poster.<ext>
      if (entry.migrateWorkPoster && isExternalExistingFile(item.poster_path, entry.directory)) {
        const check = await verifyDecodableImageFile(item.poster_path)
        if (check.ok) {
          const dest = await copyArtworkInto(item.poster_path, entry.directory, 'poster')
          updateVideo(d, entry.resourceId, { poster_path: dest })
          postersMigrated++
        }
      }

      // 2. 归位散落在外部目录的单集海报与缩略图到 <作品目录>/.baoyi/artwork/
      const episodes = listEpisodes(d, entry.resourceId)
      const migratedEpSources = new Set<string>()
      for (const ep of episodes) {
        if (isExternalExistingFile(ep.poster_path, entry.directory)) {
          const check = await verifyDecodableImageFile(ep.poster_path)
          if (check.ok) {
            const dest = await copyArtworkInto(ep.poster_path, artworkDir)
            d.prepare('UPDATE episode SET poster_path = ? WHERE id = ?').run(dest, ep.id)
            migratedEpSources.add(videoPathKey(ep.poster_path))
          }
        }
        if (isExternalExistingFile(ep.thumbnail_path, entry.directory)) {
          const check = await verifyDecodableImageFile(ep.thumbnail_path)
          if (check.ok) {
            const dest = await copyArtworkInto(ep.thumbnail_path, artworkDir)
            d.prepare('UPDATE episode SET thumbnail_path = ? WHERE id = ?').run(dest, ep.id)
            migratedEpSources.add(videoPathKey(ep.thumbnail_path))
          }
        }
      }
      postersMigrated += migratedEpSources.size

      // 3. 先成功补写新版精简 baoyi.json 与 .nfo，确认落盘无误后再清理旧杂项，避免写失败导致旧资料丢失
      const persisted = persistVideoWorkBundle(d, entry.resourceId, entry.directory)
      if (persisted.warnings.length) warnings.push(`${entry.title}：${persisted.warnings[0]}`)

      // 4. 收拢已校验的旧版根目录杂项进隐藏 .baoyi/ 或移除已并入 baoyi.json 的冗余文件
      for (const fileName of entry.legacyFiles) {
        const src = path.join(entry.directory, fileName)
        if (!fs.existsSync(src)) continue
        const low = fileName.toLowerCase()
        if (low === '.baoyi-owner.json') {
          const dst = path.join(internalDir, 'owner.json')
          if (!fs.existsSync(dst)) fs.copyFileSync(src, dst)
          fs.unlinkSync(src)
          legacyCleaned++
        } else if (low === 'baoyi.json.bak') {
          const dst = path.join(internalDir, 'baoyi.json.bak')
          if (!fs.existsSync(dst)) fs.copyFileSync(src, dst)
          fs.unlinkSync(src)
          legacyCleaned++
        } else if (low === '简介.md' || low.endsWith('.baoyi.json')) {
          fs.unlinkSync(src)
          legacyCleaned++
        }
      }

      processed++
    } catch (err) {
      warnings.push(`${entry.title}：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { processed, legacyCleaned, postersMigrated, warnings }
}

function runFfmpegCapture(ffmpeg: string, videoFile: string, outFile: string, seekSec: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      '-nostdin',
      '-hide_banner',
      '-loglevel', 'error',
      '-y',
      '-ss', String(Math.max(0, seekSec)),
      '-protocol_whitelist', 'file,crypto,data',
      '-i', videoFile,
      '-frames:v', '1',
      '-an', '-sn', '-dn',
      '-vf', "scale='min(960,iw)':-2",
      '-pix_fmt', 'yuvj420p',
      '-q:v', '3',
      outFile
    ]
    execFile(ffmpeg, args, { windowsHide: true, timeout: 25_000 }, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

/**
 * 为纯本地无封面视频（录屏、课程、自制合集等）从视频画面自动截取一帧作为封面。
 */
export async function captureLocalVideoCovers(
  d: SqlDb,
  ids: string[],
  ffmpegSettings: { file: string; roots: string[] },
  fallbackPostersDir: string
): Promise<{ captured: number; failed: number; errors: string[] }> {
  assertPrivacyAllowsIds(d, ids)
  const hideHentai = getSettings(d).hide_hentai === true
  const protectedRoots = configuredRootKeys(d)
  const ffmpeg = await frameFfmpeg(ffmpegSettings.file, ffmpegSettings.roots)
  if (!ffmpeg) {
    throw new Error('未找到 FFmpeg；请先在「设置 → 影视 → 下载与缓存」中指定 ffmpeg.exe 路径')
  }
  let captured = 0
  let failed = 0
  const errors: string[] = []
  for (const id of [...new Set(ids)]) {
    const item = getVideo(d, id)
    if (!item || item.media_kind === 'audio' || item.storage_state === 'remote') continue
    if (hideHentai && item.category === HENTAI_CATEGORY) continue
    const library = getVideoWorkLibrary(d, id)
    const videoAsset = library.assets.find(a => a.role === 'video' && a.state === 'present' && fs.existsSync(a.path))
    let videoFile = videoAsset?.path || ''
    if (!videoFile && item.path) {
      try {
        if (fs.existsSync(item.path) && fs.statSync(item.path).isFile()) videoFile = item.path
      } catch { /* ignore */ }
    }
    if (!videoFile) { failed++; continue }
    const { directory: exclusiveDir } = findWorkDirectory(d, id, protectedRoots)
    const outDir = exclusiveDir || fallbackPostersDir
    fs.mkdirSync(outDir, { recursive: true })
    const outFile = exclusiveDir ? path.join(exclusiveDir, 'poster.jpg') : path.join(outDir, `${id}.jpg`)
    const tmpFile = path.join(outDir, `.poster.${id.slice(0, 8)}.${randomUUID().slice(0, 8)}.tmp.jpg`)
    const duration = item.duration_sec || library.contents[0]?.duration_sec || 0
    const seekSec = duration > 20 ? Math.min(Math.round(duration * 0.15), 180) : duration > 3 ? 2 : 0
    try {
      await runFfmpegCapture(ffmpeg, videoFile, tmpFile, seekSec)
      const check = await verifyDecodableImageFile(tmpFile)
      if (!check.ok) {
        await runFfmpegCapture(ffmpeg, videoFile, tmpFile, 0)
      }
      const check2 = await verifyDecodableImageFile(tmpFile)
      if (!check2.ok) throw new Error('截帧结果无效')
      fs.renameSync(tmpFile, outFile)
      updateVideo(d, id, { poster_path: outFile, poster_source: 'local-capture' })
      if (exclusiveDir) {
        try { persistVideoWorkBundle(d, id, exclusiveDir) } catch { /* best-effort */ }
      }
      captured++
    } catch (err) {
      failed++
      errors.push(`${item.name_zh || item.file_name}：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile) } catch { /* best-effort */ }
    }
  }
  return { captured, failed, errors }
}
