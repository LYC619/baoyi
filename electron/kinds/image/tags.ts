import { transaction } from '../../workspace/validation.ts'
import type { SqlDb } from '../../services/storage/schema.ts'
import type { ImageType } from '../../../src/types/image.ts'
import { getPrivacyPolicy, imagePrivacySql } from '../../services/privacy/policy.ts'

export interface ImageTagScopeOptions {
  type?: ImageType
  excludeHidden?: boolean
}

/** Include hidden groups when excludeHidden is false; exclude them under privacy mode. */
export function imageTagCounts(db: SqlDb, excludeHidden = false): Array<{ name: string; count: number }> {
  if (excludeHidden) {
    const policy = getPrivacyPolicy(db)
    const vis = imagePrivacySql({ ...policy, enabled: true }, 'm')
    return db.prepare(`SELECT t.value AS name, COUNT(DISTINCT r.id) AS count
      FROM resource r JOIN image_meta m ON m.resource_id=r.id, json_each(r.tags) t
      WHERE r.kind='image' AND (${vis.sql})
      GROUP BY t.value ORDER BY t.value`).all(...vis.params) as Array<{ name: string; count: number }>
  }
  return db.prepare(`SELECT t.value AS name, COUNT(DISTINCT r.id) AS count
    FROM resource r, json_each(r.tags) t WHERE r.kind='image'
    GROUP BY t.value ORDER BY t.value`).all() as Array<{ name: string; count: number }>
}

function scopeClause(options?: ImageTagScopeOptions): { join: string; where: string; params: unknown[] } {
  const needsMeta = Boolean(options?.type || options?.excludeHidden)
  if (!needsMeta) return { join: '', where: '', params: [] }
  const parts: string[] = []
  const params: unknown[] = []
  if (options?.type) {
    parts.push('m.item_type = ?')
    params.push(options.type)
  }
  if (options?.excludeHidden) {
    parts.push('(m.group_id IS NULL OR NOT EXISTS(SELECT 1 FROM image_groups g WHERE g.id=m.group_id AND g.hidden=1))')
  }
  return {
    join: ' JOIN image_meta m ON m.resource_id = r.id',
    where: parts.length ? ' AND ' + parts.join(' AND ') : '',
    params
  }
}

export function renameImageTag(
  db: SqlDb,
  from: string,
  to: string | null,
  options?: ImageTagScopeOptions
): number {
  if (typeof from !== 'string' || !from.trim() || (to !== null && (typeof to !== 'string' || !to.trim() || to.trim().length > 80))) {
    throw new Error('标签名称无效')
  }
  const target = to?.trim() ?? null
  if (target === from) return 0
  const scope = scopeClause(options)
  return transaction(db, () => {
    const rows = db
      .prepare(
        `SELECT r.id, r.tags FROM resource r${scope.join} WHERE r.kind='image' AND EXISTS(SELECT 1 FROM json_each(r.tags) WHERE value=?)${scope.where}`
      )
      .all(from, ...scope.params) as Array<{ id: string; tags: string }>
    const update = db.prepare("UPDATE resource SET tags=?, updated_at=? WHERE id=? AND kind='image'")
    const now = Date.now()
    for (const row of rows) {
      const tags = JSON.parse(row.tags) as string[]
      update.run(
        JSON.stringify([...new Set(tags.flatMap(tag => (tag === from ? (target === null ? [] : [target]) : [tag])))]),
        now,
        row.id
      )
    }
    return rows.length
  })
}

export function removeImageTagsBatch(
  db: SqlDb,
  names: string[],
  options?: ImageTagScopeOptions
): { removedTags: number; affectedWorks: number } {
  const unique = [...new Set(names.filter(n => typeof n === 'string' && n.length > 0))]
  if (!unique.length) return { removedTags: 0, affectedWorks: 0 }
  const removeSet = new Set(unique)
  const scope = scopeClause(options)
  return transaction(db, () => {
    const rows = db
      .prepare(`SELECT r.id, r.tags FROM resource r${scope.join} WHERE r.kind='image' AND r.tags != '[]'${scope.where}`)
      .all(...scope.params) as Array<{ id: string; tags: string }>
    const update = db.prepare("UPDATE resource SET tags=?, updated_at=? WHERE id=? AND kind='image'")
    let affectedWorks = 0
    const actuallyRemoved = new Set<string>()
    const now = Date.now()
    for (const row of rows) {
      let tags: string[]
      try {
        tags = JSON.parse(row.tags)
      } catch {
        continue
      }
      if (!Array.isArray(tags)) continue
      const matched = tags.filter(t => removeSet.has(t))
      if (!matched.length) continue
      for (const m of matched) actuallyRemoved.add(m)
      const next = tags.filter(t => !removeSet.has(t))
      update.run(JSON.stringify(next), now, row.id)
      affectedWorks++
    }
    return { removedTags: actuallyRemoved.size, affectedWorks }
  })
}
