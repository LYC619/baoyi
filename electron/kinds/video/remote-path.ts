import type { SqlDb } from '../../services/storage/schema.ts'
import type { VideoStorageState } from '../../../src/types/video.ts'

export const REMOTE_VIDEO_PREFIX = 'remote://'

export function isRemoteVideoPath(value?: string | null): boolean {
  return typeof value === 'string' && value.startsWith(REMOTE_VIDEO_PREFIX)
}

export function makeRemoteVideoPath(sourceId: string, remoteId: string): string {
  const s = String(sourceId ?? '').trim().toLowerCase()
  const r = String(remoteId ?? '').trim()
  if (!s || !r) throw new Error('在线来源标识与作品编号不能为空')
  return `${REMOTE_VIDEO_PREFIX}${encodeURIComponent(s)}/${encodeURIComponent(r)}`
}

export function parseRemoteVideoPath(value?: string | null): { sourceId: string; remoteId: string } | null {
  if (!isRemoteVideoPath(value)) return null
  const body = value!.slice(REMOTE_VIDEO_PREFIX.length)
  const slash = body.indexOf('/')
  if (slash <= 0 || slash === body.length - 1) return null
  try {
    const sourceId = decodeURIComponent(body.slice(0, slash)).trim().toLowerCase()
    const remoteId = decodeURIComponent(body.slice(slash + 1)).trim()
    if (!sourceId || !remoteId) return null
    return { sourceId, remoteId }
  } catch {
    return null
  }
}

export function resolveRemoteIdentityForWork(
  d: SqlDb,
  resourceId: string
): { sourceId: string; remoteId: string } | null {
  const meta = d
    .prepare(
      `SELECT r.path, m.remote_source_id, m.remote_id, m.hanime_id
       FROM resource r
       LEFT JOIN video_meta m ON m.resource_id = r.id
       WHERE r.id = ? AND r.kind = 'video'`
    )
    .get(resourceId) as
    | { path?: string; remote_source_id?: string; remote_id?: string; hanime_id?: string }
    | undefined
  if (!meta) return null

  const metaSource = String(meta.remote_source_id ?? '').trim().toLowerCase()
  const metaRemote = String(meta.remote_id ?? '').trim()
  if (metaSource && metaRemote) return { sourceId: metaSource, remoteId: metaRemote }

  const fromPath = parseRemoteVideoPath(meta.path)
  if (fromPath) return fromPath

  const src = d
    .prepare(
      `SELECT provider, external_id FROM video_sources
       WHERE resource_id = ? AND (scope = 'work' OR provider = 'hanime' COLLATE NOCASE)
       ORDER BY CASE WHEN scope = 'work' THEN 0 ELSE 1 END, confirmed DESC, created_at ASC
       LIMIT 1`
    )
    .get(resourceId) as { provider?: string; external_id?: string } | undefined
  if (src?.provider && src?.external_id) {
    return { sourceId: String(src.provider).trim().toLowerCase(), remoteId: String(src.external_id).trim() }
  }

  const hanimeId = String(meta.hanime_id ?? '').trim()
  if (hanimeId) return { sourceId: 'hanime', remoteId: hanimeId }

  return null
}

/**
 * 推导作品在库中的存储态（local / partial / remote）。
 * - remote：虚拟路径 remote:// 且没有任何已存本地集或本地视频资产
 * - partial：多集作品中既有已存本地集、也有未保存到本地集
 * - local：其余已拥有本地路径/资产的作品（文件失联由 list-state 报告，不冒充 remote）
 */
export function deriveVideoStorageState(d: SqlDb, resourceId: string): VideoStorageState {
  const res = d
    .prepare(`SELECT path FROM resource WHERE id = ? AND kind = 'video'`)
    .get(resourceId) as { path?: string } | undefined
  if (!res) return 'local'

  const episodes = d
    .prepare(
      `SELECT e.id, e.path,
              EXISTS(
                SELECT 1 FROM video_episode_assets ea
                JOIN video_assets a ON a.id = ea.asset_id
                WHERE ea.episode_id = e.id AND a.role = 'video' AND a.path != '' AND a.path NOT LIKE 'remote://%'
              ) AS has_asset
       FROM episode e
       WHERE e.resource_id = ?`
    )
    .all(resourceId) as Array<{ id: string; path: string; has_asset: number }>

  if (episodes.length > 0) {
    let localCount = 0
    for (const ep of episodes) {
      if ((ep.path && !isRemoteVideoPath(ep.path)) || Number(ep.has_asset) > 0) {
        localCount++
      }
    }
    if (localCount === 0) {
      return isRemoteVideoPath(res.path) ? 'remote' : 'local'
    }
    if (localCount < episodes.length) return 'partial'
    return 'local'
  }

  if (isRemoteVideoPath(res.path)) {
    const hasLocalAsset = d
      .prepare(
        `SELECT 1 FROM video_assets
         WHERE resource_id = ? AND role = 'video' AND path != '' AND path NOT LIKE 'remote://%'
         LIMIT 1`
      )
      .get(resourceId)
    return hasLocalAsset ? 'local' : 'remote'
  }

  return 'local'
}

export function syncVideoStorageState(d: SqlDb, resourceId: string): VideoStorageState {
  const next = deriveVideoStorageState(d, resourceId)
  d.prepare('INSERT OR IGNORE INTO video_meta (resource_id) VALUES (?)').run(resourceId)
  d.prepare('UPDATE video_meta SET storage_state = ? WHERE resource_id = ?').run(next, resourceId)
  return next
}
