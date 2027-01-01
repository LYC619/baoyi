import type { SqlDb } from './schema.ts'

type Row = Record<string, any>

export interface FieldLockSnapshot {
  lockedFields: string[]
  type_locked?: number
  edited_fields?: string
  category_locked?: number
  user_edited?: string
}

interface LegacyLockValues {
  type_locked?: number
  edited_fields?: string
  category_locked?: number
  user_edited?: string
}

/** 规范化字段锁列表：去重、去空、排序，便于稳定比较与哈希 */
export function parseLockedFields(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return [...new Set(raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim()))].sort()
  }
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim()))].sort()
  } catch {
    return []
  }
}

function readLegacyLocks(db: SqlDb, id: string, kind: string): { fields: string[]; legacy: LegacyLockValues | null } {
  if (kind === 'document') {
    const row = db.prepare('SELECT type_locked, edited_fields FROM document_meta WHERE resource_id = ?').get(id) as Row | undefined
    if (!row) return { fields: [], legacy: null }
    const edited = parseLockedFields(row.edited_fields)
    const fields = row.type_locked ? [...new Set([...edited, 'type'])] : edited
    return { fields, legacy: { type_locked: Number(row.type_locked) ? 1 : 0, edited_fields: String(row.edited_fields ?? '[]') } }
  }
  if (kind === 'software') {
    const row = db.prepare('SELECT category_locked FROM software_meta WHERE resource_id = ?').get(id) as Row | undefined
    if (!row) return { fields: [], legacy: null }
    return {
      fields: row.category_locked ? ['category'] : [],
      legacy: { category_locked: Number(row.category_locked) ? 1 : 0 }
    }
  }
  if (kind === 'video') {
    const row = db.prepare('SELECT user_edited FROM video_meta WHERE resource_id = ?').get(id) as Row | undefined
    if (!row) return { fields: [], legacy: null }
    return {
      fields: parseLockedFields(row.user_edited),
      legacy: { user_edited: String(row.user_edited ?? '[]') }
    }
  }
  return { fields: [], legacy: null }
}

/** 读取资源的统一受保护字段（合并 resource.locked_fields 与兼容旧列） */
export function readLockedFields(db: SqlDb, id: string, kind?: string): string[] {
  const row = db.prepare('SELECT kind, locked_fields FROM resource WHERE id = ?').get(id) as Row | undefined
  if (!row) return []
  const resolvedKind = kind || String(row.kind || '')
  const unified = parseLockedFields(row.locked_fields)
  const legacy = readLegacyLocks(db, id, resolvedKind).fields
  return [...new Set([...unified, ...legacy])].sort()
}

/** 追加人工编辑过的字段到 resource.locked_fields（去重排序） */
export function addLockedFields(db: SqlDb, id: string, fields: string[]): string[] {
  const incoming = parseLockedFields(fields)
  if (!incoming.length) return readLockedFields(db, id)
  const row = db.prepare('SELECT locked_fields FROM resource WHERE id = ?').get(id) as Row | undefined
  if (!row) return []
  const before = parseLockedFields(row.locked_fields)
  const merged = [...new Set([...before, ...incoming])].sort()
  if (merged.length !== before.length || merged.some((v, i) => v !== before[i])) {
    db.prepare('UPDATE resource SET locked_fields = ? WHERE id = ?').run(JSON.stringify(merged), id)
  }
  return merged
}

/** 从 resource.locked_fields 移除指定字段（传空数组表示清空） */
export function removeLockedFields(db: SqlDb, id: string, fields: string[]): string[] {
  const row = db.prepare('SELECT locked_fields FROM resource WHERE id = ?').get(id) as Row | undefined
  if (!row) return []
  const before = parseLockedFields(row.locked_fields)
  const next = fields.length === 0 ? [] : before.filter((f) => !fields.includes(f))
  if (next.length !== before.length) {
    db.prepare('UPDATE resource SET locked_fields = ? WHERE id = ?').run(JSON.stringify(next), id)
  }
  return next
}

/** 精确覆盖 resource.locked_fields */
export function setLockedFields(db: SqlDb, id: string, fields: string[]): string[] {
  const clean = parseLockedFields(fields)
  db.prepare('UPDATE resource SET locked_fields = ? WHERE id = ?').run(JSON.stringify(clean), id)
  return clean
}

/** 为归档助理快照当前保护状态（统一 lockedFields 与旧列平铺共存，兼顾无损撤销与历史快照格式） */
export function snapshotFieldLocks(db: SqlDb, id: string, kind: string): FieldLockSnapshot {
  const row = db.prepare('SELECT locked_fields FROM resource WHERE id = ?').get(id) as Row | undefined
  const unified = parseLockedFields(row?.locked_fields)
  const { fields: legacyFields, legacy } = readLegacyLocks(db, id, kind)
  return {
    lockedFields: [...new Set([...unified, ...legacyFields])].sort(),
    ...(legacy ?? {})
  }
}

/** 撤销时将统一 locked_fields 与旧兼容列精确还原到修改前状态 */
export function restoreFieldLocks(db: SqlDb, id: string, kind: string, snapshot: FieldLockSnapshot | Row | null | undefined): void {
  if (!snapshot) return
  if (Array.isArray((snapshot as FieldLockSnapshot).lockedFields)) {
    const typed = snapshot as FieldLockSnapshot
    setLockedFields(db, id, typed.lockedFields)
    const legacy = ((typed as Row).legacy ?? typed) as LegacyLockValues
    if (kind === 'document' && legacy.type_locked !== undefined && legacy.edited_fields !== undefined) {
      db.prepare('UPDATE document_meta SET type_locked = ?, edited_fields = ? WHERE resource_id = ?').run(
        legacy.type_locked,
        legacy.edited_fields,
        id
      )
    } else if (kind === 'software' && legacy.category_locked !== undefined) {
      db.prepare('UPDATE software_meta SET category_locked = ? WHERE resource_id = ?').run(legacy.category_locked, id)
    } else if (kind === 'video' && legacy.user_edited !== undefined) {
      db.prepare('UPDATE video_meta SET user_edited = ? WHERE resource_id = ?').run(legacy.user_edited, id)
    }
    return
  }
  // 兼容恢复 v38 及更早版本 archive_actions 中记录的旧格式保护快照
  const raw = snapshot as Row
  if (kind === 'document' && 'type_locked' in raw && 'edited_fields' in raw) {
    db.prepare('UPDATE document_meta SET type_locked = ?, edited_fields = ? WHERE resource_id = ?').run(raw.type_locked, raw.edited_fields, id)
    const fields = parseLockedFields(raw.edited_fields)
    setLockedFields(db, id, raw.type_locked ? [...fields, 'type'] : fields)
  } else if (kind === 'software' && 'category_locked' in raw) {
    db.prepare('UPDATE software_meta SET category_locked = ? WHERE resource_id = ?').run(raw.category_locked, id)
    setLockedFields(db, id, raw.category_locked ? ['category'] : [])
  } else if (kind === 'video' && 'user_edited' in raw) {
    db.prepare('UPDATE video_meta SET user_edited = ? WHERE resource_id = ?').run(raw.user_edited, id)
    setLockedFields(db, id, parseLockedFields(raw.user_edited))
  }
}

/** v38 -> v39 升级及旧备份恢复后，从各品类旧保护列统一回填 resource.locked_fields */
export function backfillLockedFieldsFromLegacy(db: SqlDb): void {
  const updateStmt = db.prepare('UPDATE resource SET locked_fields = ? WHERE id = ?')
  const mergeRow = (id: string, existingRaw: unknown, extra: string[]) => {
    const existing = parseLockedFields(existingRaw)
    const merged = [...new Set([...existing, ...extra])].sort()
    if (merged.length > existing.length || merged.some((v, i) => v !== existing[i])) {
      updateStmt.run(JSON.stringify(merged), id)
    }
  }

  const hasTable = (name: string) =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))

  if (hasTable('software_meta')) {
    const rows = db
      .prepare(`SELECT r.id, r.locked_fields FROM resource r JOIN software_meta m ON m.resource_id = r.id WHERE r.kind = 'software' AND m.category_locked = 1`)
      .all() as Row[]
    for (const r of rows) mergeRow(r.id, r.locked_fields, ['category'])
  }

  if (hasTable('document_meta')) {
    const rows = db
      .prepare(`SELECT r.id, r.locked_fields, m.type_locked, m.edited_fields FROM resource r JOIN document_meta m ON m.resource_id = r.id WHERE r.kind = 'document'`)
      .all() as Row[]
    for (const r of rows) {
      const fields = parseLockedFields(r.edited_fields)
      if (r.type_locked) fields.push('type')
      if (fields.length) mergeRow(r.id, r.locked_fields, fields)
    }
  }

  if (hasTable('video_meta')) {
    const rows = db
      .prepare(`SELECT r.id, r.locked_fields, m.user_edited FROM resource r JOIN video_meta m ON m.resource_id = r.id WHERE r.kind = 'video' AND COALESCE(m.user_edited, '') NOT IN ('', '[]')`)
      .all() as Row[]
    for (const r of rows) {
      const fields = parseLockedFields(r.user_edited)
      if (fields.length) mergeRow(r.id, r.locked_fields, fields)
    }
  }
}
