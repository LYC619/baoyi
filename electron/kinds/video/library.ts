import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { SqlDb } from '../../services/storage/schema.ts'
import type { VideoAsset, VideoDirectory } from '../../../src/types/video-library.ts'
import type { VideoWorkLibrary } from '../../../src/types/video-workflow.ts'
import { getVideo, listEpisodes } from './db.ts'
import { resolveVideoOrganizeOwner } from './organize-owner.ts'
import { isDirectory, linkLegacyEpisode } from './episode-details.ts'
import { isRemoteVideoPath } from './remote-path.ts'

/** missing 列是 JSON 数组；坏值当空 */
export function parseMissing(raw: unknown): string[] {
  try { const value = JSON.parse(String(raw ?? '[]')); return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [] } catch { return [] }
}

export function upsertVideoDirectory(d: SqlDb, input: { resourceId: string; root?: string; directory: string; bundleId?: string; metadataState?: string; missing?: string[] }): VideoDirectory {
  const directory = path.resolve(input.directory)
  const root = input.root ? path.resolve(input.root) : path.dirname(directory)
  const relativePath = path.relative(root, directory)
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) throw new Error('作品目录必须位于影视库根目录内')
  const old = d.prepare('SELECT bundle_id, directory_path FROM video_directories WHERE resource_id = ?').get(input.resourceId) as { bundle_id: string; directory_path: string } | undefined
  if (old && old.directory_path.toLowerCase() !== directory.toLowerCase()) throw new Error('作品已绑定另一目录，请使用重新定位或整理操作')
  const bundleId = old?.bundle_id || input.bundleId || randomUUID()
  const conflict = d.prepare('SELECT resource_id FROM video_directories WHERE bundle_id = ? OR directory_path = ? COLLATE NOCASE').get(bundleId, directory) as { resource_id: string } | undefined
  if (conflict && conflict.resource_id !== input.resourceId) throw new Error('目录或资源清单已绑定其他作品')
  const now = Date.now()
  const missing = input.missing ?? (input.metadataState === 'complete' ? [] : undefined)
  d.prepare(`INSERT INTO video_directories (resource_id, bundle_id, root, relative_path, directory_path, metadata_state, missing, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(resource_id) DO UPDATE SET bundle_id = excluded.bundle_id, root = excluded.root,
      relative_path = excluded.relative_path, directory_path = excluded.directory_path,
      metadata_state = excluded.metadata_state, missing = COALESCE(?, video_directories.missing), updated_at = excluded.updated_at`).run(
    input.resourceId, bundleId, root, relativePath, directory, input.metadataState || 'pending', JSON.stringify(missing ?? []), now, now,
    missing ? JSON.stringify(missing) : null
  )
  return { resourceId: input.resourceId, bundleId, root, relativePath, path: directory, metadataState: input.metadataState || 'pending', missing: missing ?? [] }
}

function rowToAsset(row: Record<string, unknown>): VideoAsset {
  return { id: String(row.id), resource_id: String(row.resource_id), path: String(row.path), role: row.role as VideoAsset['role'], quality: String(row.quality ?? ''), file_size: Number(row.file_size) || 0, state: row.state as VideoAsset['state'], checked_at: Number(row.checked_at) || 0, created_at: Number(row.created_at) || 0 }
}

export function registerVideoAsset(d: SqlDb, input: { resourceId: string; episodeId?: string; path: string; role?: VideoAsset['role']; quality?: string; size?: number }): VideoAsset {
  const assetPath = path.resolve(input.path)
  if (isDirectory(assetPath)) throw new Error('文件夹不能作为视频文件登记')
  const role = input.role || 'video'
  const existing = d.prepare('SELECT * FROM video_assets WHERE resource_id = ? AND path = ? COLLATE NOCASE AND role = ?').get(input.resourceId, assetPath, role) as Record<string, unknown> | undefined
  const now = Date.now()
  const size = Number(input.size) || (() => { try { return fs.statSync(assetPath).size } catch { return 0 } })()
  let id = String(existing?.id || randomUUID())
  d.prepare(`INSERT INTO video_assets (id, resource_id, path, role, quality, file_size, state, checked_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(resource_id, path, role) DO UPDATE SET quality = excluded.quality, file_size = excluded.file_size,
      state = excluded.state, checked_at = excluded.checked_at`).run(id, input.resourceId, String(existing?.path || assetPath), role, String(input.quality ?? existing?.quality ?? ''), size, fs.existsSync(assetPath) ? 'present' : 'missing', now, Number(existing?.created_at) || now)
  const row = d.prepare('SELECT * FROM video_assets WHERE resource_id = ? AND path = ? COLLATE NOCASE AND role = ?').get(input.resourceId, assetPath, role) as Record<string, unknown>
  id = String(row.id)
  if (input.episodeId) d.prepare('INSERT INTO video_episode_assets (episode_id, asset_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(input.episodeId, id)
  return rowToAsset(row)
}

export function listVideoAssets(d: SqlDb, resourceId: string, episodeId?: string): VideoAsset[] {
  const sql = episodeId
    ? `SELECT a.* FROM video_assets a JOIN video_episode_assets ea ON ea.asset_id = a.id WHERE a.resource_id = ? AND ea.episode_id = ? ORDER BY a.created_at`
    : 'SELECT * FROM video_assets WHERE resource_id = ? ORDER BY created_at'
  return (d.prepare(sql).all(...(episodeId ? [resourceId, episodeId] : [resourceId])) as Array<Record<string, unknown>>).map(rowToAsset)
}

export function checkVideoAssets(d: SqlDb, resourceId: string, allowOffline = false): number {
  const assets = listVideoAssets(d, resourceId)
  const now = Date.now()
  const update = d.prepare('UPDATE video_assets SET state = ?, checked_at = ? WHERE id = ?')
  let changed = 0
  for (const asset of assets) {
    let state: VideoAsset['state'] = 'missing'
    try { state = fs.statSync(asset.path).isFile() ? 'present' : 'missing' } catch { state = allowOffline || !fs.existsSync(path.parse(asset.path).root) ? 'offline' : 'missing' }
    if (state !== asset.state) changed++
    update.run(state, now, asset.id)
  }
  return changed
}

/** Legacy records are projected into assets without moving or deleting files. */
export function getVideoWorkLibrary(d: SqlDb, resourceId: string): VideoWorkLibrary {
  resourceId = resolveVideoOrganizeOwner(d, resourceId)
  const item = getVideo(d, resourceId)
  if (!item) throw new Error('作品不存在')
  // Earlier releases registered a movie's containing folder alongside its real parts.
  // Only remove proven directories; an unavailable video must retain its missing state.
  for (const asset of listVideoAssets(d, resourceId)) if (isDirectory(asset.path)) d.prepare('DELETE FROM video_assets WHERE id = ?').run(asset.id)
  linkLegacyEpisode(d, resourceId)
  const episodes = listEpisodes(d, resourceId)
  for (const episode of episodes) if (episode.path && !isRemoteVideoPath(episode.path) && !isDirectory(episode.path)) registerVideoAsset(d, { resourceId, episodeId: episode.id, path: episode.path, size: episode.file_size })
  if (item.video_type === 'movie') {
    if (item.path && !isRemoteVideoPath(item.path) && !isDirectory(item.path) && /\.[a-z0-9]{2,5}$/i.test(item.path)) registerVideoAsset(d, { resourceId, path: item.path })
    for (const part of item.parts) if (part.path && !isRemoteVideoPath(part.path) && !isDirectory(part.path)) registerVideoAsset(d, { resourceId, path: part.path })
  }
  checkVideoAssets(d, resourceId)
  const assets = listVideoAssets(d, resourceId)
  const row = d.prepare(`SELECT resource_id AS resourceId, bundle_id AS bundleId, root, relative_path AS relativePath,
    directory_path AS path, metadata_state AS metadataState, missing FROM video_directories WHERE resource_id = ?`).get(resourceId) as (Omit<VideoDirectory, 'missing'> & { missing: string }) | undefined
  const directory: VideoDirectory | null = row ? { ...row, missing: parseMissing(row.missing) } : null
  const sources = d.prepare(`SELECT provider, external_id AS externalId, scope, page_url AS pageUrl, evidence
    FROM video_sources WHERE resource_id = ? ORDER BY scope = 'work' DESC, confirmed DESC, created_at`).all(resourceId) as VideoWorkLibrary['sources']
  return { resourceId, directory, assets, sources, contents: episodes.map(ep => ({ ...ep, assets: listVideoAssets(d, resourceId, ep.id),
    sources: d.prepare('SELECT provider, external_id AS externalId, scope, page_url AS pageUrl, evidence FROM video_sources WHERE episode_id = ?').all(ep.id) as VideoWorkLibrary['contents'][number]['sources'] })) }
}

export function setDefaultVideoAsset(d: SqlDb, episodeId: string, assetId: string): boolean {
  const row = d.prepare(`SELECT a.path, a.file_size FROM video_assets a JOIN video_episode_assets ea ON ea.asset_id = a.id WHERE ea.episode_id = ? AND a.id = ?`).get(episodeId, assetId) as { path: string; file_size: number } | undefined
  if (!row) return false
  d.prepare('UPDATE episode SET path = ?, file_size = ? WHERE id = ?').run(row.path, row.file_size, episodeId)
  return true
}

export function relocateVideoAsset(d: SqlDb, assetId: string, target: string): boolean {
  if (!path.isAbsolute(target) || !fs.statSync(target).isFile()) throw new Error('请选择实际媒体文件')
  target = path.resolve(target)
  const asset = d.prepare('SELECT * FROM video_assets WHERE id = ?').get(assetId) as { path: string; resource_id: string } | undefined
  if (!asset) return false
  const otherAsset = d.prepare('SELECT resource_id FROM video_assets WHERE path = ? COLLATE NOCASE AND id != ?').get(target, assetId) as { resource_id: string } | undefined
  if (otherAsset && otherAsset.resource_id !== asset.resource_id) throw new Error('该文件已登记在其他条目下，请先处理重复项')
  const otherResource = d.prepare('SELECT id FROM resource WHERE path = ? COLLATE NOCASE AND id != ?').get(target, asset.resource_id) as { id: string } | undefined
  if (otherResource) throw new Error('该文件已登记在其他条目下，请先处理重复项')
  d.exec('SAVEPOINT relocate_video_asset')
  try {
    const size = fs.statSync(target).size
    const now = Date.now()
    if (otherAsset && otherAsset.resource_id === asset.resource_id) {
      d.prepare('DELETE FROM video_assets WHERE path = ? COLLATE NOCASE AND id != ?').run(target, assetId)
    }
    d.prepare("UPDATE video_assets SET path = ?, state = 'present', checked_at = ?, file_size = ? WHERE id = ?").run(target, now, size, assetId)
    d.prepare('UPDATE episode SET path = ?, file_size = ? WHERE resource_id = ? AND path = ? COLLATE NOCASE').run(target, size, asset.resource_id, asset.path)
    const meta = d.prepare('SELECT parts FROM video_meta WHERE resource_id = ?').get(asset.resource_id) as { parts?: string } | undefined
    let updatedSinglePart = false
    if (meta?.parts) {
      try {
        const parts = JSON.parse(meta.parts) as Array<{ path: string; label?: string; file_size?: number; duration_sec?: number }>
        if (Array.isArray(parts)) {
          let changed = false
          const nextParts = parts.map((p) => {
            if (String(p.path || '').toLowerCase() === asset.path.toLowerCase()) {
              changed = true
              return { ...p, path: target, file_size: size }
            }
            return p
          })
          if (changed) {
            d.prepare('UPDATE video_meta SET parts = ? WHERE resource_id = ?').run(JSON.stringify(nextParts), asset.resource_id)
            updatedSinglePart = nextParts.length === 1
          }
        }
      } catch { /* keep unparsed parts intact */ }
    }
    const resRow = d.prepare('SELECT path FROM resource WHERE id = ?').get(asset.resource_id) as { path: string } | undefined
    if (resRow && (resRow.path.toLowerCase() === asset.path.toLowerCase() || (updatedSinglePart && !fs.existsSync(resRow.path)))) {
      d.prepare('UPDATE resource SET path = ?, file_name = ?, file_size = ?, source_dir = ?, updated_at = ? WHERE id = ?').run(
        target,
        path.basename(target),
        size,
        path.dirname(target),
        now,
        asset.resource_id
      )
    } else {
      d.prepare('UPDATE resource SET updated_at = ? WHERE id = ?').run(now, asset.resource_id)
    }
    d.exec('RELEASE SAVEPOINT relocate_video_asset'); return true
  } catch (error) { d.exec('ROLLBACK TO SAVEPOINT relocate_video_asset'); d.exec('RELEASE SAVEPOINT relocate_video_asset'); throw error }
}

/** 根据当前库内简介与海报实际状态重算 video_directories.missing / metadata_state（避免历史缺项标记永久残留）。 */
export function reconcileVideoDirectoryMissing(d: SqlDb, resourceId: string): void {
  const binding = d
    .prepare('SELECT metadata_state, missing FROM video_directories WHERE resource_id = ?')
    .get(resourceId) as { metadata_state: string; missing: string } | undefined
  if (!binding) return
  const current = parseMissing(binding.missing)
  if (!current.length && binding.metadata_state === 'complete') return
  const work = getVideo(d, resourceId)
  if (!work) return
  const hasDescription =
    Boolean((work.description || work.summary || '').trim()) ||
    Boolean(
      d
        .prepare("SELECT 1 FROM episode WHERE resource_id = ? AND LENGTH(TRIM(COALESCE(description, ''))) > 0 LIMIT 1")
        .get(resourceId)
    )
  const hasPoster =
    (Boolean(work.poster_path) && path.isAbsolute(work.poster_path) && fs.existsSync(work.poster_path)) ||
    Boolean(work.storage_state === 'remote' && (work.remote_cover_url || work.poster_source))
  const next = current.filter((item) => {
    if (item === 'description' && hasDescription) return false
    if (item === 'poster' && hasPoster) return false
    return true
  })
  const nextState = next.length ? 'pending' : 'complete'
  if (nextState !== binding.metadata_state || JSON.stringify(next) !== JSON.stringify(current)) {
    d.prepare('UPDATE video_directories SET metadata_state = ?, missing = ?, updated_at = ? WHERE resource_id = ?').run(
      nextState,
      JSON.stringify(next),
      Date.now(),
      resourceId
    )
  }
}
