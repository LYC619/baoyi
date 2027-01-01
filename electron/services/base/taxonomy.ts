import type { SqlDb } from '../storage/schema.ts'
import type { ActivePrivacyPolicy } from '../privacy/policy.ts'
import { resourcePrivacySql } from '../privacy/policy.ts'
import { ALL_APP_MODULES, getEnabledModules } from '../storage/settings-store.ts'
import type { BaseResourceKind, BaseTaxonomyItem, BaseTaxonomyResult } from '../../../src/types/base.ts'

type Row = Record<string, any>

const RECYCLE_FREE = `NOT EXISTS (SELECT 1 FROM document_recycle x WHERE x.resource_id = r.id AND x.state != 'restored')`
const IMAGE_TYPE_LABELS: Record<string, string> = { photo: '照片', misc: '杂图', comic: '漫画' }

/**
 * 跨 6 大资源模块的统一分类与分组字典读取。
 * 统一收敛 categories、document_categories、document_custom_groups、image_groups，
 * 并自动遵循 enabled_modules 与隐私策略。
 */
export function listUnifiedTaxonomy(
  db: SqlDb,
  policy: ActivePrivacyPolicy,
  filterKind?: BaseResourceKind
): BaseTaxonomyResult {
  const enabled = new Set<BaseResourceKind>(getEnabledModules(db))
  const hiddenModules = new Set<string>(policy.enabled ? policy.rules.hidden_modules : [])
  const activeKinds = (filterKind ? [filterKind] : [...ALL_APP_MODULES]).filter(
    (k) => enabled.has(k) && !hiddenModules.has(k)
  )

  const counts: Record<BaseResourceKind, number> = {
    project: 0,
    software: 0,
    game: 0,
    video: 0,
    image: 0,
    document: 0
  }

  const vis = resourcePrivacySql(policy, 'r')
  if (activeKinds.length > 0) {
    const placeholders = activeKinds.map(() => '?').join(', ')
    const rows = db
      .prepare(
        `SELECT r.kind, COUNT(*) AS n
         FROM resource r
         WHERE r.kind IN (${placeholders}) AND r.is_archived = 0 AND ${RECYCLE_FREE} AND (${vis.sql})
         GROUP BY r.kind`
      )
      .all(...activeKinds, ...vis.params) as Row[]
    for (const row of rows) {
      if (row.kind in counts) counts[row.kind as BaseResourceKind] = Number(row.n) || 0
    }
  }

  const categories: BaseTaxonomyItem[] = []
  const groups: BaseTaxonomyItem[] = []

  // 1. categories 表（software / game / video / project）
  const flatKinds = activeKinds.filter((k) => k === 'software' || k === 'game' || k === 'video' || k === 'project')
  if (flatKinds.length > 0) {
    const placeholders = flatKinds.map(() => '?').join(', ')
    const catCountRows = db
      .prepare(
        `SELECT r.kind, COALESCE(r.category, '') AS name, COUNT(*) AS n
         FROM resource r
         WHERE r.kind IN (${placeholders}) AND r.is_archived = 0 AND (${vis.sql})
         GROUP BY r.kind, COALESCE(r.category, '')`
      )
      .all(...flatKinds, ...vis.params) as Row[]
    const countMap = new Map(catCountRows.map((r) => [`${r.kind}:${r.name}`, Number(r.n) || 0]))

    const defs = db
      .prepare(`SELECT id, kind, name, icon, sort_order FROM categories WHERE kind IN (${placeholders}) ORDER BY kind, sort_order, name`)
      .all(...flatKinds) as Row[]
    for (const row of defs) {
      const kind = row.kind as BaseResourceKind
      if (policy.enabled) {
        if (kind === 'video' && policy.rules.video_categories.includes(row.name)) continue
        if (kind === 'game' && policy.rules.game_categories.includes(row.name)) continue
        if (kind === 'software' && policy.rules.software_categories.includes(row.name)) continue
      }
      categories.push({
        id: row.id,
        kind,
        role: 'category',
        scope: kind,
        name: row.name,
        icon: row.icon || '',
        sortOrder: Number(row.sort_order) || 0,
        count: countMap.get(`${kind}:${row.name}`) ?? 0
      })
    }

    if (flatKinds.includes('project')) {
      const projGroups = db
        .prepare(
          `SELECT pm.group_name AS name, COUNT(*) AS n
           FROM resource r JOIN project_meta pm ON pm.resource_id = r.id
           WHERE r.kind = 'project' AND TRIM(COALESCE(pm.group_name, '')) != '' AND (${vis.sql})
           GROUP BY pm.group_name ORDER BY pm.group_name`
        )
        .all(...vis.params) as Row[]
      projGroups.forEach((row, idx) => {
        groups.push({
          id: `project-group:${row.name}`,
          kind: 'project',
          role: 'group',
          scope: 'project',
          name: row.name,
          sortOrder: idx,
          count: Number(row.n) || 0
        })
      })
    }

    if (flatKinds.includes('video')) {
      const videoCols = db
        .prepare(
          `SELECT vm.collection_name AS name, COUNT(*) AS n
           FROM resource r JOIN video_meta vm ON vm.resource_id = r.id
           WHERE r.kind = 'video' AND r.is_archived = 0 AND TRIM(COALESCE(vm.collection_name, '')) != '' AND (${vis.sql})
           GROUP BY vm.collection_name ORDER BY vm.collection_name`
        )
        .all(...vis.params) as Row[]
      videoCols.forEach((row, idx) => {
        if (policy.enabled && policy.rules.video_collections.includes(row.name)) return
        groups.push({
          id: `video-collection:${row.name}`,
          kind: 'video',
          role: 'group',
          scope: 'video',
          name: row.name,
          sortOrder: idx,
          count: Number(row.n) || 0
        })
      })
    }
  }

  // 2. 文库分类与自定义分组（document_categories / document_custom_groups）
  if (activeKinds.includes('document')) {
    const docCatCounts = db
      .prepare(
        `SELECT COALESCE(m.category_id, m.document_type, '') AS cid, COUNT(*) AS n
         FROM resource r JOIN document_meta m ON m.resource_id = r.id
         WHERE r.kind = 'document' AND ${RECYCLE_FREE} AND (${vis.sql})
         GROUP BY COALESCE(m.category_id, m.document_type, '')`
      )
      .all(...vis.params) as Row[]
    const docCatMap = new Map(docCatCounts.map((r) => [String(r.cid), Number(r.n) || 0]))

    const docCats = db
      .prepare('SELECT id, submodule, name, sort_order FROM document_categories ORDER BY submodule, sort_order, name')
      .all() as Row[]
    for (const row of docCats) {
      if (policy.enabled) {
        if (policy.rules.document_submodules.includes(row.submodule)) continue
        if (policy.rules.document_category_ids.includes(row.id)) continue
      }
      categories.push({
        id: row.id,
        kind: 'document',
        role: 'category',
        scope: row.submodule,
        name: row.name,
        sortOrder: Number(row.sort_order) || 0,
        count: docCatMap.get(row.id) ?? 0
      })
    }

    const docGroupCounts = db
      .prepare(
        `SELECT m.custom_group_id AS gid, COUNT(*) AS n
         FROM resource r JOIN document_meta m ON m.resource_id = r.id
         WHERE r.kind = 'document' AND m.custom_group_id IS NOT NULL AND ${RECYCLE_FREE} AND (${vis.sql})
         GROUP BY m.custom_group_id`
      )
      .all(...vis.params) as Row[]
    const docGroupMap = new Map(docGroupCounts.map((r) => [String(r.gid), Number(r.n) || 0]))

    const docGroups = db
      .prepare('SELECT id, submodule, category_id, name, sort_order FROM document_custom_groups ORDER BY submodule, sort_order, name')
      .all() as Row[]
    for (const row of docGroups) {
      if (policy.enabled) {
        if (policy.rules.document_submodules.includes(row.submodule)) continue
        if (policy.rules.document_group_ids.includes(row.id)) continue
        if (row.category_id && policy.rules.document_category_ids.includes(row.category_id)) continue
      }
      groups.push({
        id: row.id,
        kind: 'document',
        role: 'group',
        scope: row.submodule,
        parentId: row.category_id || undefined,
        name: row.name,
        sortOrder: Number(row.sort_order) || 0,
        count: docGroupMap.get(row.id) ?? 0
      })
    }
  }

  // 3. 图片类型与分组（image_meta.item_type / image_groups）
  if (activeKinds.includes('image')) {
    const typeCounts = db
      .prepare(
        `SELECT m.item_type AS t, COUNT(*) AS n
         FROM resource r JOIN image_meta m ON m.resource_id = r.id
         WHERE r.kind = 'image' AND (${vis.sql})
         GROUP BY m.item_type`
      )
      .all(...vis.params) as Row[]
    const typeMap = new Map(typeCounts.map((r) => [String(r.t), Number(r.n) || 0]))
    for (const [idx, t] of (['photo', 'misc', 'comic'] as const).entries()) {
      if (policy.enabled && policy.rules.image_types.includes(t)) continue
      categories.push({
        id: `image-type:${t}`,
        kind: 'image',
        role: 'category',
        scope: t,
        name: IMAGE_TYPE_LABELS[t],
        sortOrder: idx,
        count: typeMap.get(t) ?? 0
      })
    }

    const groupCounts = db
      .prepare(
        `SELECT m.group_id AS gid, COUNT(*) AS n
         FROM resource r JOIN image_meta m ON m.resource_id = r.id
         WHERE r.kind = 'image' AND m.group_id IS NOT NULL AND (${vis.sql})
         GROUP BY m.group_id`
      )
      .all(...vis.params) as Row[]
    const groupMap = new Map(groupCounts.map((r) => [String(r.gid), Number(r.n) || 0]))

    const imgGroups = db
      .prepare('SELECT id, item_type, name, sort_order FROM image_groups WHERE hidden = 0 ORDER BY item_type, sort_order, name')
      .all() as Row[]
    for (const row of imgGroups) {
      if (policy.enabled) {
        if (policy.rules.image_types.includes(row.item_type)) continue
        if (policy.rules.image_group_ids.includes(row.id)) continue
      }
      groups.push({
        id: row.id,
        kind: 'image',
        role: 'group',
        scope: row.item_type,
        name: row.name,
        sortOrder: Number(row.sort_order) || 0,
        count: groupMap.get(row.id) ?? 0
      })
    }
  }

  const total = Object.values(counts).reduce((sum, n) => sum + n, 0)
  return { categories, groups, counts, total }
}
