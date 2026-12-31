import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { SqlDb } from '../../services/storage/schema.ts'
import type { VideoRemovalRequest, VideoRemovalPreview, VideoBulkPatch } from '../../../src/types/video-management.ts'
import { deleteVideo, getVideo, listEpisodes, updateEpisode, updateVideo, syncSeriesStatus } from './db.ts'
import { getVideoWorkLibrary, registerVideoAsset } from './library.ts'
import { persistVideoWorkBundle } from './local-sync.ts'
import { metadataTags } from './local-metadata.ts'
import { episodeSidecarPath } from './bundle.ts'
import { referencedVideoFiles, videoFileKey } from './file-references.ts'
import { videoCompanionFiles, pruneVideoDirectories } from './removal-files.ts'
import { makeRemoteVideoPath, resolveRemoteIdentityForWork, syncVideoStorageState } from './remote-path.ts'

const key = (p: string) => path.resolve(p).normalize('NFC').toLowerCase()
function selected(d: SqlDb, input: VideoRemovalRequest) {
  if (!input || !Array.isArray(input.resourceIds) || !input.resourceIds.length || input.resourceIds.length > 500 || !['remove', 'detach', 'release-local','files-only'].includes(input.action)) throw new Error('请选择要管理的作品或单集')
  if (input.action==='files-only' && !input.deleteLocal) throw new Error('请选择要移入回收站的文件')
  const ids = [...new Set(input.resourceIds)]
  const works = ids.map(id => getVideo(d, id))
  if (works.some(w => !w)) throw new Error('所选作品已变化，请重新选择')
  const libraries = ids.map(id => getVideoWorkLibrary(d, id))
  const partial = new Set(input.episodeId ? ids : [])
  const contents = libraries.flatMap(l => l.contents)
  const selectedEpisodes = new Set<string>()
  if (input.entries) {
    const invalid = () => new Error('所选曲目已变化，请重新选择')
    if (input.action !== 'remove' || input.episodeId || !input.entries.length) throw invalid()
    const owners = new Map(contents.map(e => [e.id, e.resource_id]))
    const selectedWorks = new Set(input.entries.map(e => e.resourceId))
    if (selectedWorks.size !== ids.length || works.some(w => !selectedWorks.has(w!.id) || w!.media_kind !== 'audio')) throw invalid()
    for (const entry of input.entries) {
      if (!entry.episodeId) {
        if (contents.some(e => e.resource_id === entry.resourceId)) throw invalid()
        continue
      }
      if (owners.get(entry.episodeId) !== entry.resourceId) throw invalid()
      selectedEpisodes.add(entry.episodeId)
      partial.add(entry.resourceId)
    }
  }
  const episodes = contents.filter(e => input.entries ? selectedEpisodes.has(e.id) : !input.episodeId || e.id === input.episodeId)
  if (input.episodeId && (ids.length !== 1 || episodes.length !== 1)) throw new Error('单集已变化，请重新选择')
  if (input.action === 'detach' && (!input.episodeId || input.deleteLocal)) throw new Error('移出合集只调整归属，请选择一集并保留文件')
  if (input.action === 'release-local') {
    if (!input.deleteLocal) throw new Error('释放本地空间需要同时删除本地文件')
    const targets = new Set<string>()
    for (const id of ids) {
      const remote = resolveRemoteIdentityForWork(d, id)
      if (!remote) throw new Error('所选作品未关联在线来源，无法退回在线收藏状态；请改用移除记录或删除本地文件')
      const target = makeRemoteVideoPath(remote.sourceId, remote.remoteId)
      if (targets.has(target.toLowerCase()) || d.prepare('SELECT 1 FROM resource WHERE path = ? COLLATE NOCASE AND id != ?').get(target, id)) {
        throw new Error('该在线来源已有对应在线收藏记录，请先核对重复作品再清理')
      }
      targets.add(target.toLowerCase())
    }
  }
  return { ids, works: works.map(w => w!), libraries, episodes, partial }
}
export function previewVideoRemoval(d: SqlDb, input: VideoRemovalRequest): VideoRemovalPreview {
  const { ids, works, libraries, episodes, partial } = selected(d, input)
  const paths = new Map<string, string>()
  const protectedFiles = referencedVideoFiles(d, { omitWorks: ids, omitEpisodes: episodes.map(e => e.id), keepWorks: [...partial] })
  const add = (p?: string) => { if (p && path.isAbsolute(p)) paths.set(key(p), p) }
  for (const e of episodes) if (partial.has(e.resource_id)) { e.assets.forEach(a => add(a.path)); add(e.path); add(e.poster_path); add(e.thumbnail_path) }
  for (const [i, library] of libraries.entries()) {
    if (partial.has(ids[i])) continue
    library.assets.forEach(a => add(a.path))
    works[i].linked_files.forEach(a => add(a.path))
    works[i].parts.forEach(a => add(a.path))
  }
  if (input.action === 'files-only') {
    // Keep the paths, artwork and manifest so missing files can be located or restored.
    paths.clear()
    for (const e of episodes) { add(e.path); e.assets.filter(a=>a.role==='video').forEach(a=>add(a.path)) }
    for (const l of libraries) if (!partial.has(l.resourceId)) l.assets.filter(a=>a.role==='video').forEach(a=>add(a.path))
  } else for (const e of episodes) if (e.path) add(episodeSidecarPath(e.path))
  const preserved=new Map<string,string>(), cleanupDirectories:string[]=[]
  if(input.action==='remove' || input.action==='release-local')for(const [i,library] of libraries.entries()) {
    if (partial.has(ids[i])) continue
    if(!library.directory)continue
    const companions=videoCompanionFiles(library.directory)
    if(companions.length)cleanupDirectories.push(library.directory.path)
    for(const file of companions){add(file.path);if(file.preserveReason)preserved.set(key(file.path),file.preserveReason)}
  }
  const files = [...paths.values()].map(file => {
    let size = 0, present = false
    try { const stat = fs.lstatSync(file); size = stat.size; present = stat.isFile() && !stat.isSymbolicLink() } catch { /* Missing content can still be removed. */ }
    return { path: file, size, present, shared: protectedFiles.has(videoFileKey(file)), ...(preserved.has(key(file))?{preserveReason:preserved.get(key(file))}:{}) }
  }).sort((a,b) => a.path.localeCompare(b.path))
  const request = { resourceIds: ids, episodeId: input.episodeId, entries: input.entries, action: input.action, deleteLocal: !!input.deleteLocal }
  const stamps = files.map(f => { try { const s = fs.lstatSync(f.path); return [f.path,s.ino,s.size,s.mtimeMs] } catch { return [f.path,'missing'] } })
  const fingerprint = createHash('sha256').update(JSON.stringify({ request, works,
    episodes: episodes.map(e => ({ ...e, assets: e.assets.map(({ checked_at: _checked, ...asset }) => asset) })), files, stamps,cleanupDirectories })).digest('hex')
  const titles = works.flatMap(w => partial.has(w.id) ? episodes.filter(e => e.resource_id === w.id).map(e => e.title) : [w.name_zh || w.file_name])
  return { fingerprint, request, titles, episodeCount: input.entries ? titles.length : episodes.length, files,cleanupDirectories }
}

export async function applyVideoRemoval(
  d: SqlDb,
  preview: Pick<VideoRemovalPreview, 'request' | 'fingerprint'>,
  trash?: (file: string) => Promise<void>,
  protectedRoots: string[] = []
) {
  const current = previewVideoRemoval(d, preview.request)
  if (current.fingerprint !== preview.fingerprint) throw new Error('文件或资料已变化，请重新查看操作范围')
  const { ids, works, episodes, partial } = selected(d, current.request)
  const { episodeId, deleteLocal, action } = current.request
  const trashedKeys = new Set<string>()
  const normalizedProtected = protectedRoots
    .filter((p) => p && path.isAbsolute(p))
    .map((p) => key(p).replace(/[\\/]+$/, ''))
  const isProtectedFile = (filePath: string): boolean => {
    const target = key(filePath).replace(/[\\/]+$/, '')
    return normalizedProtected.some((root) => target === root || target.startsWith(root + path.sep))
  }
  const recoveryError = (error: unknown) => trashedKeys.size
    ? new Error(`操作未完成，库内记录已保留。请从回收站还原已移入的 ${trashedKeys.size} 个文件，再重新检查。${error instanceof Error ? error.message : ''}`)
    : error
  if (deleteLocal) {
    if (!trash) throw new Error('当前环境无法移入回收站')
    // Keep the authoritative manifest until companions succeed, so a partial failure can be retried.
    const removing=current.files.filter(f => f.present && !f.shared && !f.preserveReason)
      .sort((a,b)=>Number(path.basename(a.path)==='baoyi.json')-Number(path.basename(b.path)==='baoyi.json'))
    try {
      for (const file of removing) {
        if (isProtectedFile(file.path)) throw new Error('已拦截针对受保护程序或资料库目录的文件删除')
        const st = fs.lstatSync(file.path)
        if (!st.isFile() || st.isSymbolicLink()) throw new Error('目标文件类型异常或为符号链接，已停止删除')
        await trash(file.path)
        trashedKeys.add(key(file.path))
      }
      pruneVideoDirectories(current.cleanupDirectories||[],current.files.map(f=>f.path))
    } catch (error) { throw recoveryError(error) }
  }
  let detachedId = ''
  if (action === 'files-only') {
    for (const id of ids) getVideoWorkLibrary(d,id)
    return { detachedId, warnings: [] as string[] }
  }
  d.exec('SAVEPOINT video_removal')
  try {
    if (action === 'detach') {
      const episode = episodes[0], work = works[0]
      const files = episode.assets.filter(a => a.role === 'video')
      const first = files[0]?.path || episode.path
      if (!first) throw new Error('无本地文件的待补集请直接移除记录')
      const occupied = d.prepare('SELECT id,is_archived FROM resource WHERE path = ? COLLATE NOCASE').get(first) as { id: string; is_archived: number } | undefined
      if (occupied && !occupied.is_archived) throw new Error('该文件已属于独立作品，不能重复移出')
      detachedId = occupied?.id || randomUUID()
      if (occupied && listEpisodes(d, detachedId).length) throw new Error('原独立条目仍有内容，请先核对归属')
      const resource = { ...(d.prepare('SELECT * FROM resource WHERE id = ?').get(work.id) as Record<string, unknown>), id: detachedId,
        path: first, file_name: path.basename(first), source_dir: path.dirname(first), is_archived: 0, created_at: Date.now(), updated_at: Date.now(),
        name_zh: episode.title, name_en: episode.original_title || '', summary: episode.description || '', description: episode.description || '',
        tags: JSON.stringify(episode.tags || []), file_size: files.reduce((n,f) => n + f.file_size, 0) }
      const meta = { ...(d.prepare('SELECT * FROM video_meta WHERE resource_id = ?').get(work.id) as Record<string, unknown>), resource_id: detachedId,
        video_type: 'movie', hanime_tags: JSON.stringify(episode.tags || []), hanime_id: episode.sources.find(s => s.provider === 'hanime')?.externalId || '',
        poster_path: episode.poster_path || '', poster_source: episode.poster_source || '', thumbnail_path: episode.thumbnail_path || '', thumbnail_source: episode.thumbnail_source || '',
        parts: JSON.stringify(files.map(f => ({ path: f.path, file_size: f.file_size, duration_sec: 0, label: f.quality }))),
        watch_status: episode.watch_status, position_sec: episode.position_sec, linked_files: '[]' }
      for (const [table, row, primary] of [['resource', resource, 'id'], ['video_meta', meta, 'resource_id']] as const) {
        const entries = Object.entries(row)
        d.prepare(`INSERT INTO ${table} (${entries.map(([k]) => k).join(',')}) VALUES (${entries.map(() => '?').join(',')}) ON CONFLICT(${primary}) DO UPDATE SET ${entries.filter(([k]) => k !== primary).map(([k]) => `${k}=excluded.${k}`).join(',')}`).run(...entries.map(([,v]) => v))
      }
      d.prepare('INSERT OR REPLACE INTO video_detached_owners(resource_id) VALUES (?)').run(detachedId)
      d.prepare('UPDATE episode SET resource_id = ? WHERE id = ?').run(detachedId, episode.id)
      d.prepare('UPDATE video_sources SET resource_id = ? WHERE episode_id = ?').run(detachedId, episode.id)
      for (const asset of episode.assets) {
        const others = d.prepare('SELECT episode_id FROM video_episode_assets WHERE asset_id = ? AND episode_id != ?').all(asset.id, episode.id)
        if (others.length) {
          d.prepare('DELETE FROM video_episode_assets WHERE asset_id = ? AND episode_id = ?').run(asset.id, episode.id)
          registerVideoAsset(d, { resourceId: detachedId, episodeId: episode.id, path: asset.path, role: asset.role, quality: asset.quality, size: asset.file_size })
        } else d.prepare('UPDATE video_assets SET resource_id = ? WHERE id = ?').run(detachedId, asset.id)
      }
    }
    if (action === 'release-local') {
      const now = Date.now()
      if (episodeId) {
        const ep = episodes[0]
        const work = works[0]
        const removedPaths = new Set(ep.assets.filter(a => a.role === 'video').map(a => key(a.path)))
        if (ep.path) removedPaths.add(key(ep.path))
        // 保留 episode 行、观看状态/进度与 video_sources，仅清理本地路径与资产绑定
        d.prepare("UPDATE episode SET path = '', file_size = 0 WHERE id = ?").run(episodeId)
        if (ep.poster_path && trashedKeys.has(key(ep.poster_path))) d.prepare("UPDATE episode SET poster_path='' WHERE id=?").run(episodeId)
        if (ep.thumbnail_path && trashedKeys.has(key(ep.thumbnail_path))) d.prepare("UPDATE episode SET thumbnail_path='' WHERE id=?").run(episodeId)
        for (const asset of ep.assets) {
          d.prepare('DELETE FROM video_episode_assets WHERE episode_id = ? AND asset_id = ?').run(episodeId, asset.id)
          if (!d.prepare('SELECT asset_id FROM video_episode_assets WHERE asset_id = ?').get(asset.id)) {
            d.prepare('DELETE FROM video_assets WHERE id = ?').run(asset.id)
          }
          d.prepare('DELETE FROM video_scan_state WHERE path = ?').run(path.resolve(asset.path))
        }
        const remainingParts = work.parts.filter(p => !removedPaths.has(key(p.path)))
        d.prepare('UPDATE video_meta SET parts = ? WHERE resource_id = ?').run(JSON.stringify(remainingParts), work.id)
        const anyRemainingLocal = d.prepare("SELECT 1 FROM episode WHERE resource_id = ? AND path != '' LIMIT 1").get(work.id)
          || d.prepare("SELECT 1 FROM video_assets WHERE resource_id = ? AND role = 'video' LIMIT 1").get(work.id)
        if (!anyRemainingLocal) {
          const remote = resolveRemoteIdentityForWork(d, work.id)!
          const virtualPath = makeRemoteVideoPath(remote.sourceId, remote.remoteId)
          d.prepare('DELETE FROM video_directories WHERE resource_id = ?').run(work.id)
          d.prepare("UPDATE resource SET path = ?, source_dir = '', file_name = ?, file_size = 0, updated_at = ? WHERE id = ?").run(
            virtualPath, work.name_zh || work.name_en || work.file_name, now, work.id
          )
          d.prepare('UPDATE video_meta SET remote_source_id = ?, remote_id = ? WHERE resource_id = ?').run(remote.sourceId, remote.remoteId, work.id)
        } else {
          d.prepare('UPDATE resource SET updated_at = ? WHERE id = ?').run(now, work.id)
        }
        syncVideoStorageState(d, work.id)
      } else {
        for (const work of works) {
          const remote = resolveRemoteIdentityForWork(d, work.id)!
          const virtualPath = makeRemoteVideoPath(remote.sourceId, remote.remoteId)
          const otherVirtual = d.prepare('SELECT id FROM resource WHERE path = ? COLLATE NOCASE AND id != ?').get(virtualPath, work.id) as { id: string } | undefined
          if (otherVirtual) throw new Error('该在线来源已有对应在线收藏记录，无法直接退回')
          for (const asset of d.prepare('SELECT path FROM video_assets WHERE resource_id = ?').all(work.id) as Array<{ path: string }>) {
            d.prepare('DELETE FROM video_scan_state WHERE path = ?').run(path.resolve(asset.path))
          }
          d.prepare('DELETE FROM video_episode_assets WHERE episode_id IN (SELECT id FROM episode WHERE resource_id = ?)').run(work.id)
          d.prepare('DELETE FROM video_assets WHERE resource_id = ?').run(work.id)
          d.prepare('DELETE FROM video_directories WHERE resource_id = ?').run(work.id)
          // 保留 episode 行、观看状态/进度与 video_sources，清空本地路径
          d.prepare("UPDATE episode SET path = '', file_size = 0 WHERE resource_id = ?").run(work.id)
          for (const ep of listEpisodes(d, work.id)) {
            if (ep.poster_path && trashedKeys.has(key(ep.poster_path))) d.prepare("UPDATE episode SET poster_path = '' WHERE id = ?").run(ep.id)
            if (ep.thumbnail_path && trashedKeys.has(key(ep.thumbnail_path))) d.prepare("UPDATE episode SET thumbnail_path = '' WHERE id = ?").run(ep.id)
          }
          const clearPoster = work.poster_path && trashedKeys.has(key(work.poster_path))
          const clearThumb = work.thumbnail_path && trashedKeys.has(key(work.thumbnail_path))
          const clearFanart = work.fanart_path && trashedKeys.has(key(work.fanart_path))
          d.prepare(
            `UPDATE video_meta
             SET parts = '[]', linked_files = '[]',
                 poster_path = CASE WHEN ? = 1 THEN '' ELSE poster_path END,
                 thumbnail_path = CASE WHEN ? = 1 THEN '' ELSE thumbnail_path END,
                 fanart_path = CASE WHEN ? = 1 THEN '' ELSE fanart_path END,
                 remote_source_id = ?, remote_id = ?,
                 remote_cover_url = CASE WHEN remote_cover_url = '' THEN poster_source ELSE remote_cover_url END,
                 storage_state = 'remote'
             WHERE resource_id = ?`
          ).run(clearPoster ? 1 : 0, clearThumb ? 1 : 0, clearFanart ? 1 : 0, remote.sourceId, remote.remoteId, work.id)
          d.prepare("UPDATE resource SET path = ?, source_dir = '', file_name = ?, file_size = 0, updated_at = ? WHERE id = ?").run(
            virtualPath, work.name_zh || work.name_en || work.file_name, now, work.id
          )
          syncVideoStorageState(d, work.id)
        }
      }
    } else {
      for (const episode of episodes) {
        const videoPaths = episode.assets.filter(a => a.role === 'video').map(a => a.path)
        for (const file of videoPaths) {
          d.prepare('INSERT OR REPLACE INTO video_scan_ignores(path,resource_id,source_key,created_at) VALUES (?,?,?,?)').run(path.resolve(file), episode.resource_id, action === 'detach' ? 'detached:' + detachedId : '', Date.now())
          if (action === 'detach') d.prepare('UPDATE video_scan_state SET resource_id=? WHERE path=?').run(detachedId, path.resolve(file))
          else d.prepare('DELETE FROM video_scan_state WHERE path = ?').run(path.resolve(file))
        }
        for (const s of episode.sources) d.prepare('INSERT OR REPLACE INTO video_scan_ignores(path,resource_id,source_key,created_at) VALUES (?,?,?,?)').run('source:' + episode.resource_id + ':' + s.provider + ':' + s.externalId, episode.resource_id, s.provider + ':' + s.externalId, Date.now())
      }
      const whole = ids.find(id => !partial.has(id))
      if (whole) for (const file of current.files) d.prepare('INSERT OR REPLACE INTO video_scan_ignores(path,resource_id,source_key,created_at) VALUES (?,?,?,?)').run(path.resolve(file.path), whole, '', Date.now())
      for (const work of works) {
        if (!partial.has(work.id)) {
          if (action === 'remove') deleteVideo(d, work.id)
          continue
        }
        const removedPaths = new Set<string>()
        for (const ep of episodes.filter(e => e.resource_id === work.id)) {
          if (ep.path) removedPaths.add(key(ep.path))
          if (action === 'remove') d.prepare('DELETE FROM episode WHERE id = ?').run(ep.id)
          for (const asset of ep.assets) {
            if (asset.role === 'video') removedPaths.add(key(asset.path))
            if (action === 'remove' && !d.prepare('SELECT asset_id FROM video_episode_assets WHERE asset_id = ?').get(asset.id)) d.prepare('DELETE FROM video_assets WHERE id = ?').run(asset.id)
          }
        }
        const parts = work.parts.filter(p => !removedPaths.has(key(p.path)))
        const remaining = d.prepare("SELECT external_id FROM video_sources WHERE resource_id = ? AND provider = 'hanime' AND episode_id IS NOT NULL LIMIT 1").get(work.id) as { external_id: string } | undefined
        d.prepare('UPDATE video_meta SET parts = ?, hanime_id = ? WHERE resource_id = ?').run(JSON.stringify(parts), remaining?.external_id || '', work.id)
        if (action === 'remove' && !listEpisodes(d, work.id).length && work.video_type === 'movie' && !d.prepare('SELECT resource_id FROM video_directories WHERE resource_id=?').get(work.id)) deleteVideo(d, work.id)
        else syncVideoStorageState(d, work.id)
      }
    }
    d.exec('RELEASE SAVEPOINT video_removal')
  } catch (error) { d.exec('ROLLBACK TO SAVEPOINT video_removal'); d.exec('RELEASE SAVEPOINT video_removal'); throw recoveryError(error) }
  const warnings: string[] = []
  for (const id of partial) {
    if (!getVideo(d,id)) continue
    syncSeriesStatus(d, id)
    if (d.prepare('SELECT resource_id FROM video_directories WHERE resource_id = ?').get(id)) {
      try { warnings.push(...persistVideoWorkBundle(d,id).warnings) } catch (e) { warnings.push('库内操作已完成，本地清单待保存：' + String(e)) }
    }
  }
  return { detachedId, warnings }
}

export function bulkUpdateVideos(d: SqlDb, resourceIds: string[], patch: VideoBulkPatch) {
  if (!Array.isArray(resourceIds) || !resourceIds.length || resourceIds.length > 500 || !patch || typeof patch !== 'object') throw new Error('批量操作参数无效')
  const add = metadataTags(patch.addTags), remove = new Set(metadataTags(patch.removeTags))
  d.exec('SAVEPOINT video_bulk')
  try {
    for (const id of [...new Set(resourceIds)]) {
      const item = getVideo(d, id); if (!item) throw new Error('所选作品已变化，请重新选择')
      updateVideo(d, id, { ...(patch.collection !== undefined ? { collection_name: String(patch.collection).trim().slice(0,80) } : {}),
        ...(patch.category !== undefined ? { category: patch.category } : {}),
        ...(patch.addTags || patch.removeTags ? { tags: metadataTags([...item.tags, ...add]).filter(t => !remove.has(t)) } : {}),
        ...(patch.removeTags ? { hanime_tags: item.hanime_tags.filter(t => !remove.has(t)) } : {}) })
      if (patch.removeTags) for (const episode of listEpisodes(d, id)) {
        updateEpisode(d, episode.id, { tags: (episode.tags || []).filter(tag => !remove.has(tag)) })
      }
    }
    d.exec('RELEASE SAVEPOINT video_bulk')
  } catch (e) { d.exec('ROLLBACK TO SAVEPOINT video_bulk'); d.exec('RELEASE SAVEPOINT video_bulk'); throw e }
  return resourceIds.length
}
