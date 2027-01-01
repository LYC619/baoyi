import type { SqlDb } from '../storage/schema.ts'
import type { ActivePrivacyPolicy } from '../privacy/policy.ts'
import { resourcePrivacySql } from '../privacy/policy.ts'
import { getEnabledModules } from '../storage/settings-store.ts'
import { parseLockedFields } from '../storage/field-locks.ts'
import { isWebProjectPath } from '../../kinds/project/library.ts'
import { zhSearchKey } from '../../../src/utils/zh.ts'
import type {
  BaseQueryOptions,
  BaseQueryResult,
  BaseResourceKind,
  BaseResourceRecord
} from '../../../src/types/base.ts'

type Row = Record<string, any>

const RECYCLE_FREE = `NOT EXISTS (SELECT 1 FROM document_recycle x WHERE x.resource_id = r.id AND x.state != 'restored')`
const IMAGE_TYPE_LABELS: Record<string, string> = { photo: '照片', misc: '杂图', comic: '漫画' }

function safeTags(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : []
  } catch {
    return []
  }
}

function rowToRecord(r: Row): BaseResourceRecord {
  const kind = r.kind as BaseResourceKind
  const tags = safeTags(r.tags)
  const locked = new Set<string>(parseLockedFields(r.locked_fields))
  if (kind === 'software' && r.sw_cat_locked) locked.add('category')
  if (kind === 'document') {
    for (const f of parseLockedFields(r.doc_edited)) locked.add(f)
    if (r.doc_type_locked) locked.add('type')
  }
  if (kind === 'video') {
    for (const f of parseLockedFields(r.vid_edited)) locked.add(f)
  }

  let category = String(r.category || '')
  let group = ''
  let favorite = false
  let rating = 0
  let status = ''
  let lastActiveAt = Math.max(Number(r.last_used_at) || 0, Number(r.external_active_at) || 0)
  const meta: Record<string, string | number | boolean> = {}

  if (kind === 'software') {
    favorite = Boolean(r.sw_favorite)
    status = r.mastery_level || 'new'
    meta.portable = r.sw_portable === 1
    meta.useCount = Number(r.use_count) || 0
    meta.version = r.sw_version || ''
  } else if (kind === 'game') {
    favorite = Boolean(r.gm_favorite)
    rating = Number(r.gm_rating) || 0
    status = r.gm_play_status || 'unplayed'
    lastActiveAt = Math.max(lastActiveAt, Number(r.gm_last_played) || 0)
    meta.playtimeSec = Number(r.gm_playtime) || 0
  } else if (kind === 'video') {
    group = String(r.vid_collection || '')
    rating = Number(r.vid_rating) || 0
    status = r.vid_watch_status || 'unwatched'
    lastActiveAt = Math.max(lastActiveAt, Number(r.vid_last_watched) || 0)
    meta.videoType = r.vid_type || 'movie'
    meta.mediaKind = r.vid_media_kind || 'video'
    meta.storageState = r.vid_storage || 'local'
    meta.year = Number(r.vid_year) || 0
  } else if (kind === 'image') {
    category = IMAGE_TYPE_LABELS[String(r.img_type || '')] || category || '图片'
    group = String(r.img_group_name || '')
    favorite = Boolean(r.img_favorite)
    status = r.img_read ? 'read' : 'unread'
    meta.imageType = r.img_type || 'photo'
    meta.publication = r.img_pub || 'unknown'
  } else if (kind === 'document') {
    category = String(r.doc_cat_name || r.doc_type || '其他')
    group = String(r.doc_group_name || '')
    favorite = Boolean(r.doc_favorite)
    status = r.doc_read_state || 'unread'
    meta.format = r.doc_format || ''
    meta.submodule = r.doc_submodule || 'reading'
    meta.author = r.doc_author || ''
  } else if (kind === 'project') {
    group = String(r.pj_group || '')
    favorite = Boolean(r.pj_pinned)
    status = r.pj_status || 'active'
    const isWeb = isWebProjectPath(String(r.path || ''))
    meta.isWebOnly = isWeb
    meta.source = r.pj_origin || 'unknown'
  }

  const isWebProject = kind === 'project' && isWebProjectPath(String(r.path || ''))
  return {
    id: String(r.id),
    kind,
    name: String(r.name_zh || r.name_en || r.file_name || ''),
    nameEn: String(r.name_en || ''),
    summary: String(r.summary || r.description || '').slice(0, 300),
    category,
    group,
    tags,
    path: isWebProject ? '' : String(r.path || ''),
    officialUrl: String(r.official_url || (isWebProject ? r.path : '') || ''),
    favorite,
    rating,
    status,
    size: Number(r.file_size) || 0,
    createdAt: Number(r.created_at) || 0,
    updatedAt: Number(r.updated_at) || 0,
    lastActiveAt,
    lockedFields: [...locked].sort(),
    meta
  }
}

/**
 * 统一跨库 / 单库资源查询引擎。
 * 统一封装 enabled_modules、隐私谓词、回收站过滤、繁简关键词搜索、排序、分页与统计分面。
 */
export function queryBaseResources(
  db: SqlDb,
  policy: ActivePrivacyPolicy,
  options: BaseQueryOptions = {}
): BaseQueryResult {
  const enabled = getEnabledModules(db)
  const targetKinds = options.kinds?.length
    ? options.kinds.filter((k) => enabled.includes(k))
    : enabled

  if (!targetKinds.length) {
    return { items: [], total: 0, next: null, facets: { kinds: [], categories: [], tags: [] } }
  }

  const vis = resourcePrivacySql(policy, 'r')
  const placeholders = targetKinds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT r.id, r.kind, r.created_at, r.updated_at, r.path, r.file_name, r.file_size,
              r.name_zh, r.name_en, r.summary, r.description, r.category, r.tags, r.official_url,
              r.notes, r.mastery_level, r.last_used_at, r.use_count, r.external_active_at, r.locked_fields,
              sw.favorite AS sw_favorite, sw.is_portable AS sw_portable, sw.version AS sw_version, sw.category_locked AS sw_cat_locked,
              gm.favorite AS gm_favorite, gm.rating AS gm_rating, gm.play_status AS gm_play_status, gm.last_played_at AS gm_last_played, gm.total_playtime_sec AS gm_playtime,
              vm.collection_name AS vid_collection, vm.rating AS vid_rating, vm.watch_status AS vid_watch_status,
              vm.last_watched_at AS vid_last_watched, vm.video_type AS vid_type, vm.media_kind AS vid_media_kind,
              vm.storage_state AS vid_storage, vm.year AS vid_year, vm.user_edited AS vid_edited,
              im.item_type AS img_type, im.favorite AS img_favorite, im.publication AS img_pub,
              ig.name AS img_group_name, irs.is_read AS img_read,
              dm.document_type AS doc_type, dm.submodule AS doc_submodule, dm.favorite AS doc_favorite,
              dm.read_state AS doc_read_state, dm.format AS doc_format, dm.author AS doc_author,
              dm.type_locked AS doc_type_locked, dm.edited_fields AS doc_edited,
              dc.name AS doc_cat_name, dcg.name AS doc_group_name,
              pm.group_name AS pj_group, pm.pinned AS pj_pinned, pm.status AS pj_status, pm.origin AS pj_origin
       FROM resource r
       LEFT JOIN software_meta sw ON r.kind = 'software' AND sw.resource_id = r.id
       LEFT JOIN game_meta gm ON r.kind = 'game' AND gm.resource_id = r.id
       LEFT JOIN video_meta vm ON r.kind = 'video' AND vm.resource_id = r.id
       LEFT JOIN image_meta im ON r.kind = 'image' AND im.resource_id = r.id
       LEFT JOIN image_groups ig ON im.group_id = ig.id
       LEFT JOIN image_reader_state irs ON r.kind = 'image' AND irs.resource_id = r.id
       LEFT JOIN document_meta dm ON r.kind = 'document' AND dm.resource_id = r.id
       LEFT JOIN document_categories dc ON dc.id = COALESCE(dm.category_id, dm.document_type)
       LEFT JOIN document_custom_groups dcg ON dcg.id = dm.custom_group_id
       LEFT JOIN project_meta pm ON r.kind = 'project' AND pm.resource_id = r.id
       WHERE r.kind IN (${placeholders})
         AND r.is_archived = 0
         AND ${RECYCLE_FREE}
         AND (${vis.sql})`
    )
    .all(...targetKinds, ...vis.params) as Row[]

  const tokens = zhSearchKey(options.keyword || '')
    .split(/\s+/)
    .filter(Boolean)
  const categoryFilter = (options.category || '').trim()
  const groupFilter = (options.group || '').trim()
  const tagFilter = (options.tag || '').trim()

  const records: BaseResourceRecord[] = []
  for (const row of rows) {
    const rec = rowToRecord(row)
    if (options.favoriteOnly && !rec.favorite) continue
    if (categoryFilter && rec.category !== categoryFilter) continue
    if (groupFilter && rec.group !== groupFilter) continue
    if (tagFilter && !rec.tags.includes(tagFilter)) continue
    if (tokens.length > 0) {
      const hay = zhSearchKey(
        [
          rec.name,
          rec.nameEn,
          rec.summary,
          rec.category,
          rec.group,
          rec.path,
          rec.officialUrl,
          String(row.notes || ''),
          String(row.doc_author || ''),
          ...rec.tags
        ].join(' ')
      )
      if (!tokens.every((t) => hay.includes(t))) continue
    }
    records.push(rec)
  }

  const kindMap = new Map<BaseResourceKind, number>()
  const catMap = new Map<string, number>()
  const tagMap = new Map<string, number>()
  for (const rec of records) {
    kindMap.set(rec.kind, (kindMap.get(rec.kind) ?? 0) + 1)
    if (rec.category) catMap.set(rec.category, (catMap.get(rec.category) ?? 0) + 1)
    for (const tag of rec.tags) tagMap.set(tag, (tagMap.get(tag) ?? 0) + 1)
  }

  const sort = options.sort || 'updated'
  const dir = options.sortDir === 'asc' ? 1 : -1
  records.sort((a, b) => {
    let cmp = 0
    if (sort === 'name') cmp = a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
    else if (sort === 'created') cmp = a.createdAt - b.createdAt
    else if (sort === 'recent') cmp = a.lastActiveAt - b.lastActiveAt || a.updatedAt - b.updatedAt
    else if (sort === 'size') cmp = a.size - b.size
    else if (sort === 'rating') cmp = a.rating - b.rating || a.updatedAt - b.updatedAt
    else cmp = a.updatedAt - b.updatedAt
    return cmp * dir || a.id.localeCompare(b.id)
  })

  const offset = Math.max(0, Math.floor(options.offset ?? 0))
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 100)))
  const items = records.slice(offset, offset + limit)
  const total = records.length

  return {
    items,
    total,
    next: offset + items.length < total ? offset + items.length : null,
    facets: {
      kinds: [...kindMap.entries()].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count),
      categories: [...catMap.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
      tags: [...tagMap.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 30)
    }
  }
}
