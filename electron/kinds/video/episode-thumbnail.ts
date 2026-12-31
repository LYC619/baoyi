import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { SqlDb } from '../../services/storage/schema.ts'
import type { VideoWorkLibrary } from '../../../src/types/video-workflow.ts'
import { captureThumbnail, frameFfmpeg } from './frame-generator.ts'
import { registerVideoContent } from './registration.ts'
import { getVideoWorkLibrary } from './library.ts'
import { getVideo } from './db.ts'

const pending = new Set<string>()
let tail = Promise.resolve()
const failed = new Map<string, number>()
type ThumbnailSettings = { ffmpeg_path?: string; software_scan_dirs: string[] }
type Candidate = { episodeId: string; duration: number; assetId: string; file: string }

// Download registration already knows the file. Do not recheck the entire series on every completion.
export async function queueDownloadedThumbnail(
  db: SqlDb,
  id: string,
  file: string,
  settings: ThumbnailSettings,
  cache: () => string,
  changed: (id: string) => void,
  ready: () => boolean
) {
  await Promise.resolve()
  try {
    if (!ready()) return
    const rows = db
      .prepare(
        `SELECT e.id AS episodeId, e.duration_sec AS duration, a.id AS assetId, a.path AS file
      FROM video_assets a JOIN video_episode_assets ea ON a.id=ea.asset_id JOIN episode e ON e.id=ea.episode_id
      JOIN video_meta m ON m.resource_id=a.resource_id
      WHERE a.resource_id=? AND a.path=? COLLATE NOCASE AND a.state='present' AND a.role='video'
      AND m.media_kind!='audio' AND e.resource_id=a.resource_id AND e.thumbnail_path='' AND e.poster_path=''`
      )
      .all(id, file) as Candidate[]
    return enqueue(db, id, rows, settings, cache, changed, ready)
  } catch (error) {
    console.warn('未能读取下载视频的封面信息', id, error)
  }
}

export function queueEpisodeThumbnails(
  db: SqlDb,
  library: VideoWorkLibrary,
  settings: ThumbnailSettings,
  cache: () => string,
  changed: (id: string) => void,
  ready: () => boolean = () => true
) {
  const id = library.resourceId
  try {
    if (!ready()) return tail
    const item = getVideo(db, id)
    if (!item || item.media_kind === 'audio') return tail
    const videos = library.assets.filter((a) => a.role === 'video')
    if (
      !library.contents.length &&
      item.video_type === 'movie' &&
      videos.length === 1 &&
      videos[0].state === 'present' &&
      !db.prepare('SELECT 1 FROM episode WHERE resource_id=?').get(id)
    ) {
      const file = videos[0]
      registerVideoContent(db, {
        resourceId: id,
        title: item.name_zh || item.file_name,
        items: [
          {
            title: item.name_zh || item.file_name,
            order: 1,
            durationSec: item.duration_sec,
            files: [{ path: file.path, size: file.file_size, quality: file.quality }],
            watch: {
              status: item.watch_status,
              position: item.position_sec,
              watchedAt: item.last_watched_at
            }
          }
        ]
      })
      library.contents = getVideoWorkLibrary(db, id).contents
    }
    const rows = library.contents.flatMap((ep) => {
      if (ep.poster_path || ep.thumbnail_path) return []
      const asset = ep.assets.find((a) => a.role === 'video' && a.state === 'present')
      return asset
        ? [{ episodeId: ep.id, duration: ep.duration_sec, assetId: asset.id, file: asset.path }]
        : []
    })
    return enqueue(db, id, rows, settings, cache, changed, ready)
  } catch (error) {
    console.warn('未能读取单集封面信息', id, error)
    return tail
  }
}

function enqueue(
  db: SqlDb,
  id: string,
  rows: Candidate[],
  settings: ThumbnailSettings,
  cache: () => string,
  changed: (id: string) => void,
  ready: () => boolean
) {
  for (const { episodeId, duration, assetId, file } of rows) {
    const key = JSON.stringify([episodeId, settings.ffmpeg_path])
    if (pending.has(key) || (failed.get(key) || 0) > Date.now()) continue
    pending.add(key)
    tail = tail
      .then(async () => {
        const match = `id=? AND resource_id=? AND thumbnail_path='' AND poster_path='' AND EXISTS (
        SELECT 1 FROM video_episode_assets ea JOIN video_assets a ON a.id=ea.asset_id
        WHERE ea.episode_id=episode.id AND a.resource_id=episode.resource_id AND a.id=? AND a.path=? AND a.role='video' AND a.state='present')`
        const params = [episodeId, id, assetId, file]
        if (!ready() || !db.prepare('SELECT 1 FROM episode WHERE ' + match).get(...params)) return
        const ffmpeg = await frameFfmpeg(settings.ffmpeg_path || '', settings.software_scan_dirs)
        if (!ffmpeg) throw new Error('未找到 FFmpeg，可在下载与缓存设置中选择')
        const output = path.join(cache(), `episode-${randomUUID()}.jpg`)
        let saved = false
        try {
          const before = await fs.stat(file)
          await captureThumbnail(file, ffmpeg, output, duration)
          const after = await fs.stat(file)
          if (
            !ready() ||
            before.size !== after.size ||
            before.mtimeMs !== after.mtimeMs ||
            before.ino !== after.ino
          )
            return
          saved = !!db
            .prepare('UPDATE episode SET thumbnail_path=? WHERE ' + match)
            .run(output, ...params).changes
          if (saved) changed(id)
        } finally {
          if (!saved)
            await fs.rm(output, { force: true }).catch(() => {
              /* best-effort */
            })
        }
      })
      .catch((error) => {
        if (failed.size > 500) failed.clear()
        failed.set(key, Date.now() + 60000)
        console.warn('未能生成单集封面', episodeId, error instanceof Error ? error.message : error)
      })
      .finally(() => pending.delete(key))
  }
  return tail
}
