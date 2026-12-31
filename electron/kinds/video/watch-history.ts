import { randomUUID } from 'node:crypto'
import type { SqlDb } from '../../services/storage/schema.ts'
import type { VideoWatchHistoryEntry } from '../../../src/types/video.ts'
import { HENTAI_CATEGORY } from './taxonomy.ts'
import { getEpisode, getVideo } from './db.ts'
import { getPrivacyPolicy, isAdultVideoSourcesHidden, isModuleHidden, isResourceVisible } from '../../services/privacy/policy.ts'

const MAX_HISTORY_ROWS = 500
const BUILTIN_ADULT_SOURCES = new Set(['hanime', 'javdb'])

function isAdultSource(d: SqlDb, sourceId: string): boolean {
  const sid = String(sourceId || '').trim()
  if (!sid) return false
  if (BUILTIN_ADULT_SOURCES.has(sid)) return true
  try {
    const row = d.prepare('SELECT content_rating FROM video_source_plugins WHERE id = ?').get(sid) as { content_rating?: string } | undefined
    return row?.content_rating === 'adult'
  } catch {
    return false
  }
}

export interface RecordWatchHistoryInput {
  entryKind: 'library' | 'discover'
  resourceId?: string
  episodeId?: string
  sourceId?: string
  remoteId?: string
  title?: string
  episodeTitle?: string
  coverUrl?: string
  posterPath?: string
  category?: string
  contentRating?: 'general' | 'adult'
  positionSec?: number
  durationSec?: number
  watchedAt?: number
}

export function recordVideoWatchHistory(d: SqlDb, input: RecordWatchHistoryInput): VideoWatchHistoryEntry | null {
  const now = Math.max(1, Math.round(input.watchedAt || Date.now()))
  let resourceId = String(input.resourceId || '').trim()
  let episodeId = String(input.episodeId || '').trim()
  let sourceId = String(input.sourceId || '').trim()
  let remoteId = String(input.remoteId || '').trim()
  let title = String(input.title || '').trim()
  let episodeTitle = String(input.episodeTitle || '').trim()
  let coverUrl = String(input.coverUrl || '').trim()
  let posterPath = String(input.posterPath || '').trim()
  let category = String(input.category || '').trim()
  let contentRating: 'general' | 'adult' = input.contentRating === 'adult' ? 'adult' : 'general'
  let positionSec = Math.max(0, Math.round(Number(input.positionSec) || 0))
  let durationSec = Math.max(0, Math.round(Number(input.durationSec) || 0))

  if (input.entryKind === 'library') {
    if (!resourceId) return null
    const work = getVideo(d, resourceId)
    if (!work) return null
    if (work.media_kind === 'audio') return null
    title = title || work.name_zh || work.name_en || work.file_name
    posterPath = posterPath || work.poster_path || ''
    coverUrl = coverUrl || work.remote_cover_url || work.poster_source || ''
    category = category || work.category || ''
    sourceId = sourceId || work.remote_source_id || (work.hanime_id ? 'hanime' : '')
    remoteId = remoteId || work.remote_id || work.hanime_id || ''
    if (category === HENTAI_CATEGORY || work.hanime_id || isAdultSource(d, sourceId)) contentRating = 'adult'
    if (episodeId) {
      const ep = getEpisode(d, episodeId)
      if (ep && ep.resource_id === resourceId) {
        episodeTitle = episodeTitle || ep.title || ep.display_label || (ep.episode ? `第 ${ep.episode} 集` : '')
        if (!positionSec && ep.position_sec) positionSec = ep.position_sec
        if (!durationSec && ep.duration_sec) durationSec = ep.duration_sec
      }
    } else {
      if (!positionSec && work.position_sec) positionSec = work.position_sec
      if (!durationSec && work.duration_sec) durationSec = work.duration_sec
    }
  } else {
    if (!sourceId || !remoteId) return null
    // 若该在线作品已入库，则自动归入库内历史，避免重复两条
    const linked = d
      .prepare('SELECT resource_id FROM video_meta WHERE remote_source_id = ? AND remote_id = ? LIMIT 1')
      .get(sourceId, remoteId) as { resource_id: string } | undefined
    if (linked?.resource_id) {
      return recordVideoWatchHistory(d, { ...input, entryKind: 'library', resourceId: linked.resource_id })
    }
    if (!title) title = remoteId
    if (category === HENTAI_CATEGORY || isAdultSource(d, sourceId)) {
      contentRating = 'adult'
    }
  }

  const existing =
    input.entryKind === 'library'
      ? (d
          .prepare("SELECT id, position_sec, duration_sec FROM video_watch_history WHERE entry_kind = 'library' AND resource_id = ? LIMIT 1")
          .get(resourceId) as { id: string; position_sec: number; duration_sec: number } | undefined)
      : (d
          .prepare("SELECT id, position_sec, duration_sec FROM video_watch_history WHERE entry_kind = 'discover' AND source_id = ? AND remote_id = ? LIMIT 1")
          .get(sourceId, remoteId) as { id: string; position_sec: number; duration_sec: number } | undefined)

  const id = existing?.id || randomUUID()
  const finalPosition = positionSec || (input.positionSec === 0 ? 0 : existing?.position_sec || 0)
  const finalDuration = durationSec || existing?.duration_sec || 0

  d.prepare(
    `INSERT INTO video_watch_history (
      id, entry_kind, resource_id, episode_id, source_id, remote_id,
      title, episode_title, cover_url, poster_path, category, content_rating,
      position_sec, duration_sec, watched_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      episode_id = excluded.episode_id,
      source_id = excluded.source_id,
      remote_id = excluded.remote_id,
      title = excluded.title,
      episode_title = excluded.episode_title,
      cover_url = excluded.cover_url,
      poster_path = excluded.poster_path,
      category = excluded.category,
      content_rating = CASE WHEN video_watch_history.content_rating = 'adult' OR excluded.content_rating = 'adult' THEN 'adult' ELSE 'general' END,
      position_sec = excluded.position_sec,
      duration_sec = excluded.duration_sec,
      watched_at = excluded.watched_at`
  ).run(
    id,
    input.entryKind,
    resourceId,
    episodeId,
    sourceId,
    remoteId,
    title.slice(0, 300),
    episodeTitle.slice(0, 200),
    coverUrl.slice(0, 2000),
    posterPath.slice(0, 4000),
    category.slice(0, 80),
    contentRating,
    finalPosition,
    finalDuration,
    now
  )

  // 裁剪最旧记录，控制上限
  d.prepare(
    `DELETE FROM video_watch_history WHERE id IN (
      SELECT id FROM video_watch_history ORDER BY watched_at DESC LIMIT -1 OFFSET ?
    )`
  ).run(MAX_HISTORY_ROWS)

  return {
    id,
    entry_kind: input.entryKind,
    resource_id: resourceId,
    episode_id: episodeId,
    source_id: sourceId,
    remote_id: remoteId,
    title,
    episode_title: episodeTitle,
    cover_url: coverUrl,
    poster_path: posterPath,
    category,
    content_rating: contentRating,
    position_sec: finalPosition,
    duration_sec: finalDuration,
    watched_at: now
  }
}

export function listVideoWatchHistory(
  d: SqlDb,
  options: { scope?: 'all' | 'library' | 'discover'; hideHentai: boolean; limit?: number }
): VideoWatchHistoryEntry[] {
  const scope = options.scope || 'all'
  const limit = Math.max(1, Math.min(500, Math.round(options.limit || 200)))
  const basePolicy = getPrivacyPolicy(d)
  const policy = { ...basePolicy, enabled: options.hideHentai }
  if (isModuleHidden(policy, 'video')) return []
  const hideAdultSources = isAdultVideoSourcesHidden(policy)
  const hiddenCategories = policy.enabled ? policy.rules.video_categories : []
  const clauses: string[] = []
  const params: unknown[] = []
  if (scope === 'library' || scope === 'discover') {
    clauses.push('h.entry_kind = ?')
    params.push(scope)
  }
  if (hideAdultSources) {
    clauses.push(
      `h.content_rating != ? AND h.source_id NOT IN ('hanime', 'javdb') AND h.source_id NOT IN (SELECT id FROM video_source_plugins WHERE content_rating = 'adult')`
    )
    params.push('adult')
  }
  if (hiddenCategories.length > 0) {
    clauses.push(`COALESCE(h.category, '') NOT IN (${hiddenCategories.map(() => '?').join(', ')})`)
    params.push(...hiddenCategories)
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const rows = d
    .prepare(
      `SELECT h.*, r.name_zh AS live_title, r.category AS live_category, m.poster_path AS live_poster_path, m.remote_cover_url AS live_cover_url
       FROM video_watch_history h
       LEFT JOIN resource r ON h.entry_kind = 'library' AND r.id = h.resource_id
       LEFT JOIN video_meta m ON h.entry_kind = 'library' AND m.resource_id = h.resource_id
       ${where}
       ORDER BY h.watched_at DESC
       LIMIT ?`
    )
    .all(...params, limit) as Array<Record<string, any>>

  const out: VideoWatchHistoryEntry[] = []
  for (const row of rows) {
    const liveCategory = String(row.live_category || row.category || '')
    if (policy.enabled) {
      if (hideAdultSources && row.content_rating === 'adult') continue
      if (hiddenCategories.includes(liveCategory)) continue
      if (row.entry_kind === 'library' && row.resource_id && !isResourceVisible(d, policy, String(row.resource_id))) {
        continue
      }
    }
    // 库内作品若已删除则自动跳过
    if (row.entry_kind === 'library' && row.resource_id && !row.live_title && !getVideo(d, String(row.resource_id))) {
      continue
    }
    out.push({
      id: String(row.id),
      entry_kind: row.entry_kind === 'discover' ? 'discover' : 'library',
      resource_id: String(row.resource_id || ''),
      episode_id: String(row.episode_id || ''),
      source_id: String(row.source_id || ''),
      remote_id: String(row.remote_id || ''),
      title: String(row.live_title || row.title || ''),
      episode_title: String(row.episode_title || ''),
      cover_url: String(row.live_cover_url || row.cover_url || ''),
      poster_path: String(row.live_poster_path || row.poster_path || ''),
      category: liveCategory,
      content_rating: row.content_rating === 'adult' ? 'adult' : 'general',
      position_sec: Number(row.position_sec) || 0,
      duration_sec: Number(row.duration_sec) || 0,
      watched_at: Number(row.watched_at) || 0
    })
  }
  return out
}

export function removeVideoWatchHistory(d: SqlDb, id: string): boolean {
  const res = d.prepare('DELETE FROM video_watch_history WHERE id = ?').run(id)
  return Number(res.changes) > 0
}

export function removeVideoWatchHistoryByResource(d: SqlDb, resourceId: string): number {
  const res = d.prepare("DELETE FROM video_watch_history WHERE entry_kind = 'library' AND resource_id = ?").run(resourceId)
  return Number(res.changes)
}

export function clearVideoWatchHistory(
  d: SqlDb,
  options: { scope?: 'all' | 'library' | 'discover'; hideHentai: boolean }
): number {
  const basePolicy = getPrivacyPolicy(d)
  const policy = { ...basePolicy, enabled: options.hideHentai }
  if (isModuleHidden(policy, 'video')) return 0
  const hideAdultSources = isAdultVideoSourcesHidden(policy)
  const hiddenCategories = policy.enabled ? policy.rules.video_categories : []
  const hiddenCollections = policy.enabled ? policy.rules.video_collections : []
  const clauses: string[] = []
  const params: unknown[] = []
  if (options.scope === 'library' || options.scope === 'discover') {
    clauses.push('entry_kind = ?')
    params.push(options.scope)
  }
  if (hideAdultSources) {
    clauses.push(
      `content_rating != ? AND source_id NOT IN ('hanime', 'javdb') AND source_id NOT IN (SELECT id FROM video_source_plugins WHERE content_rating = 'adult')`
    )
    params.push('adult')
  }
  if (hiddenCategories.length > 0) {
    const ph = hiddenCategories.map(() => '?').join(', ')
    clauses.push(`COALESCE(category, '') NOT IN (${ph}) AND NOT (entry_kind = 'library' AND resource_id IN (SELECT id FROM resource WHERE category IN (${ph})))`)
    params.push(...hiddenCategories, ...hiddenCategories)
  }
  if (hiddenCollections.length > 0) {
    const ph = hiddenCollections.map(() => '?').join(', ')
    clauses.push(`NOT (entry_kind = 'library' AND resource_id IN (SELECT resource_id FROM video_meta WHERE collection_name IN (${ph})))`)
    params.push(...hiddenCollections)
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const res = d.prepare(`DELETE FROM video_watch_history ${where}`).run(...params)
  return Number(res.changes)
}
