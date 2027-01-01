import { createHash } from 'node:crypto'
import type { SqlDb } from '../storage/schema.ts'
import type { PrivacyModuleKey, PrivacyRules } from '../../../src/types/api.ts'
import { HENTAI_CATEGORY } from '../../kinds/video/taxonomy.ts'

export const PRIVACY_MODULES: readonly PrivacyModuleKey[] = ['software', 'game', 'video', 'image', 'document'] as const
export const PRIVACY_IMAGE_TYPES = ['photo', 'misc', 'comic'] as const
export const PRIVACY_DOC_SUBMODULES = ['reading', 'archive'] as const

export const DEFAULT_PRIVACY_RULES: PrivacyRules = {
  show_titlebar_toggle: false,
  hidden_modules: [],
  video_categories: [HENTAI_CATEGORY],
  video_collections: [],
  hide_adult_video_sources: true,
  image_types: [],
  image_group_ids: [],
  hide_online_comics: true,
  game_categories: [],
  software_categories: [],
  document_submodules: [],
  document_category_ids: [],
  document_group_ids: []
}

export interface ActivePrivacyPolicy {
  enabled: boolean
  rules: PrivacyRules
  fingerprint: string
  hasPluginTable: boolean
}

export interface SqlPredicate {
  sql: string
  params: unknown[]
}

function cleanStringList(value: unknown, maxItems = 200, maxLen = 128): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim().slice(0, maxLen)
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= maxItems) break
  }
  return out
}

function cleanEnumList<T extends string>(value: unknown, allowed: readonly T[], maxCount = allowed.length): T[] {
  if (!Array.isArray(value)) return []
  const allowSet = new Set<string>(allowed)
  const seen = new Set<T>()
  const out: T[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !allowSet.has(item)) continue
    const typed = item as T
    if (seen.has(typed)) continue
    seen.add(typed)
    out.push(typed)
    if (out.length >= maxCount) break
  }
  return out
}

export function cloneDefaultPrivacyRules(): PrivacyRules {
  return {
    show_titlebar_toggle: DEFAULT_PRIVACY_RULES.show_titlebar_toggle,
    hidden_modules: [...DEFAULT_PRIVACY_RULES.hidden_modules],
    video_categories: [...DEFAULT_PRIVACY_RULES.video_categories],
    video_collections: [...DEFAULT_PRIVACY_RULES.video_collections],
    hide_adult_video_sources: DEFAULT_PRIVACY_RULES.hide_adult_video_sources,
    image_types: [...DEFAULT_PRIVACY_RULES.image_types],
    image_group_ids: [...DEFAULT_PRIVACY_RULES.image_group_ids],
    hide_online_comics: DEFAULT_PRIVACY_RULES.hide_online_comics,
    game_categories: [...DEFAULT_PRIVACY_RULES.game_categories],
    software_categories: [...DEFAULT_PRIVACY_RULES.software_categories],
    document_submodules: [...DEFAULT_PRIVACY_RULES.document_submodules],
    document_category_ids: [...DEFAULT_PRIVACY_RULES.document_category_ids],
    document_group_ids: [...DEFAULT_PRIVACY_RULES.document_group_ids]
  }
}

export function sanitizePrivacyRules(raw: unknown): PrivacyRules {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return cloneDefaultPrivacyRules()
  }
  const src = raw as Record<string, unknown>
  return {
    show_titlebar_toggle: src.show_titlebar_toggle === true,
    // 最多允许隐藏 4 个资源模块，永远至少保留 1 个可见模块防锁死
    hidden_modules: cleanEnumList(src.hidden_modules, PRIVACY_MODULES, PRIVACY_MODULES.length - 1),
    video_categories: src.video_categories === undefined ? [...DEFAULT_PRIVACY_RULES.video_categories] : cleanStringList(src.video_categories),
    video_collections: cleanStringList(src.video_collections),
    hide_adult_video_sources: src.hide_adult_video_sources !== false,
    image_types: cleanEnumList(src.image_types, PRIVACY_IMAGE_TYPES),
    image_group_ids: cleanStringList(src.image_group_ids),
    hide_online_comics: src.hide_online_comics !== false,
    game_categories: cleanStringList(src.game_categories),
    software_categories: cleanStringList(src.software_categories),
    document_submodules: cleanEnumList(src.document_submodules, PRIVACY_DOC_SUBMODULES),
    document_category_ids: cleanStringList(src.document_category_ids),
    document_group_ids: cleanStringList(src.document_group_ids)
  }
}

export function policyFingerprint(enabled: boolean, rules: PrivacyRules): string {
  if (!enabled) return 'all'
  const canonical = JSON.stringify({
    hidden_modules: [...rules.hidden_modules].sort(),
    video_categories: [...rules.video_categories].sort(),
    video_collections: [...rules.video_collections].sort(),
    hide_adult_video_sources: rules.hide_adult_video_sources,
    image_types: [...rules.image_types].sort(),
    image_group_ids: [...rules.image_group_ids].sort(),
    hide_online_comics: rules.hide_online_comics,
    game_categories: [...rules.game_categories].sort(),
    software_categories: [...rules.software_categories].sort(),
    document_submodules: [...rules.document_submodules].sort(),
    document_category_ids: [...rules.document_category_ids].sort(),
    document_group_ids: [...rules.document_group_ids].sort()
  })
  return 'p_' + createHash('sha256').update(canonical).digest('hex').slice(0, 12)
}

function hasTable(db: SqlDb, table: string): boolean {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table))
  } catch {
    return false
  }
}

export function buildPrivacyPolicy(enabled: boolean, rawRules: unknown, hasPluginTable = false): ActivePrivacyPolicy {
  const rules = sanitizePrivacyRules(rawRules)
  return {
    enabled: enabled === true,
    rules,
    fingerprint: policyFingerprint(enabled === true, rules),
    hasPluginTable
  }
}

export function getPrivacyPolicy(db: SqlDb, overrideEnabled?: boolean): ActivePrivacyPolicy {
  let enabled = false
  let rawRules: unknown = undefined
  try {
    const rows = db
      .prepare("SELECT key, value FROM settings WHERE key IN ('hide_hentai', 'privacy_rules')")
      .all() as Array<{ key: string; value: string }>
    for (const row of rows) {
      let parsed: unknown
      try { parsed = JSON.parse(row.value) } catch { parsed = row.value }
      if (row.key === 'hide_hentai') enabled = parsed === true
      if (row.key === 'privacy_rules') rawRules = parsed
    }
  } catch {
    // 最小化单测库可能无 settings 表
  }
  const effectiveEnabled = overrideEnabled !== undefined ? overrideEnabled === true : enabled
  const rules = sanitizePrivacyRules(rawRules)
  return {
    enabled: effectiveEnabled,
    rules,
    fingerprint: policyFingerprint(effectiveEnabled, rules),
    hasPluginTable: effectiveEnabled && rules.hide_adult_video_sources ? hasTable(db, 'video_source_plugins') : false
  }
}

export function legacyPrivacyPolicy(hideHentai: boolean): ActivePrivacyPolicy {
  const rules = cloneDefaultPrivacyRules()
  return {
    enabled: hideHentai,
    rules,
    fingerprint: policyFingerprint(hideHentai, rules),
    hasPluginTable: false
  }
}

export function isModuleHidden(policy: ActivePrivacyPolicy, mod: PrivacyModuleKey): boolean {
  return policy.enabled && policy.rules.hidden_modules.includes(mod)
}

export function isAdultVideoSourcesHidden(policy: ActivePrivacyPolicy): boolean {
  return policy.enabled && (policy.rules.hidden_modules.includes('video') || policy.rules.hide_adult_video_sources)
}

export function isOnlineComicsHidden(policy: ActivePrivacyPolicy): boolean {
  return policy.enabled && (
    policy.rules.hidden_modules.includes('image') ||
    policy.rules.image_types.includes('comic') ||
    policy.rules.hide_online_comics
  )
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ')
}

function adultVideoCondition(alias: string, hasPluginTable: boolean): string {
  const base = `COALESCE(${alias}.hanime_id, '') != '' OR LOWER(COALESCE(${alias}.remote_source_id, '')) IN ('hanime', 'javdb')`
  if (!hasPluginTable) return `(${base})`
  return `(${base} OR EXISTS (SELECT 1 FROM video_source_plugins vp WHERE vp.id = ${alias}.remote_source_id AND vp.content_rating = 'adult'))`
}

export function videoPrivacySql(policy: ActivePrivacyPolicy, alias = 'video'): SqlPredicate {
  if (!policy.enabled) return { sql: '1 = 1', params: [] }
  if (policy.rules.hidden_modules.includes('video')) return { sql: '0 = 1', params: [] }
  const clauses: string[] = []
  const params: unknown[] = []
  if (policy.rules.video_categories.length > 0) {
    clauses.push(`COALESCE(${alias}.category, '') NOT IN (${placeholders(policy.rules.video_categories.length)})`)
    params.push(...policy.rules.video_categories)
  }
  if (policy.rules.video_collections.length > 0) {
    clauses.push(`COALESCE(${alias}.collection_name, '') NOT IN (${placeholders(policy.rules.video_collections.length)})`)
    params.push(...policy.rules.video_collections)
  }
  if (policy.rules.hide_adult_video_sources) {
    clauses.push(`NOT (${adultVideoCondition(alias, policy.hasPluginTable)})`)
  }
  return clauses.length ? { sql: clauses.join(' AND '), params } : { sql: '1 = 1', params: [] }
}

export function imagePrivacySql(policy: ActivePrivacyPolicy, metaAlias = 'm'): SqlPredicate {
  const clauses: string[] = [
    `(${metaAlias}.group_id IS NULL OR NOT EXISTS (SELECT 1 FROM image_groups g WHERE g.id = ${metaAlias}.group_id AND g.hidden = 1))`
  ]
  const params: unknown[] = []
  if (!policy.enabled) return { sql: clauses.join(' AND '), params }
  if (policy.rules.hidden_modules.includes('image')) return { sql: '0 = 1', params: [] }
  if (policy.rules.image_types.length > 0) {
    clauses.push(`COALESCE(${metaAlias}.item_type, '') NOT IN (${placeholders(policy.rules.image_types.length)})`)
    params.push(...policy.rules.image_types)
  }
  if (policy.rules.image_group_ids.length > 0) {
    clauses.push(`(${metaAlias}.group_id IS NULL OR ${metaAlias}.group_id NOT IN (${placeholders(policy.rules.image_group_ids.length)}))`)
    params.push(...policy.rules.image_group_ids)
  }
  return { sql: clauses.join(' AND '), params }
}

export function gamePrivacySql(policy: ActivePrivacyPolicy, alias = 'game'): SqlPredicate {
  if (!policy.enabled) return { sql: '1 = 1', params: [] }
  if (policy.rules.hidden_modules.includes('game')) return { sql: '0 = 1', params: [] }
  if (policy.rules.game_categories.length > 0) {
    return {
      sql: `COALESCE(${alias}.category, '') NOT IN (${placeholders(policy.rules.game_categories.length)})`,
      params: [...policy.rules.game_categories]
    }
  }
  return { sql: '1 = 1', params: [] }
}

export function softwarePrivacySql(policy: ActivePrivacyPolicy, alias = 'software'): SqlPredicate {
  if (!policy.enabled) return { sql: '1 = 1', params: [] }
  if (policy.rules.hidden_modules.includes('software')) return { sql: '0 = 1', params: [] }
  if (policy.rules.software_categories.length > 0) {
    return {
      sql: `COALESCE(${alias}.category, '') NOT IN (${placeholders(policy.rules.software_categories.length)})`,
      params: [...policy.rules.software_categories]
    }
  }
  return { sql: '1 = 1', params: [] }
}

export function documentPrivacySql(policy: ActivePrivacyPolicy, metaAlias = 'm'): SqlPredicate {
  if (!policy.enabled) return { sql: '1 = 1', params: [] }
  if (policy.rules.hidden_modules.includes('document')) return { sql: '0 = 1', params: [] }
  const clauses: string[] = []
  const params: unknown[] = []
  if (policy.rules.document_submodules.length > 0) {
    clauses.push(`COALESCE(${metaAlias}.submodule, 'reading') NOT IN (${placeholders(policy.rules.document_submodules.length)})`)
    params.push(...policy.rules.document_submodules)
  }
  if (policy.rules.document_category_ids.length > 0) {
    clauses.push(`COALESCE(${metaAlias}.category_id, ${metaAlias}.document_type, '') NOT IN (${placeholders(policy.rules.document_category_ids.length)})`)
    params.push(...policy.rules.document_category_ids)
  }
  if (policy.rules.document_group_ids.length > 0) {
    clauses.push(`(${metaAlias}.custom_group_id IS NULL OR ${metaAlias}.custom_group_id NOT IN (${placeholders(policy.rules.document_group_ids.length)}))`)
    params.push(...policy.rules.document_group_ids)
  }
  return clauses.length ? { sql: clauses.join(' AND '), params } : { sql: '1 = 1', params: [] }
}

/**
 * 面向 `resource r` 的统一隐私 SQL 谓词，覆盖全部 5 大资源模块及 `image_groups.hidden`。
 */
export function resourcePrivacySql(policy: ActivePrivacyPolicy, alias = 'r'): SqlPredicate {
  const clauses: string[] = [
    `NOT EXISTS (SELECT 1 FROM image_meta im JOIN image_groups ig ON ig.id = im.group_id WHERE im.resource_id = ${alias}.id AND ig.hidden = 1)`
  ]
  const params: unknown[] = []
  if (!policy.enabled) return { sql: clauses.join(' AND '), params }

  if (policy.rules.hidden_modules.length > 0) {
    clauses.push(`${alias}.kind NOT IN (${placeholders(policy.rules.hidden_modules.length)})`)
    params.push(...policy.rules.hidden_modules)
  }
  if (policy.rules.video_categories.length > 0) {
    clauses.push(`NOT (${alias}.kind = 'video' AND COALESCE(${alias}.category, '') IN (${placeholders(policy.rules.video_categories.length)}))`)
    params.push(...policy.rules.video_categories)
  }
  if (policy.rules.video_collections.length > 0) {
    clauses.push(`NOT (${alias}.kind = 'video' AND EXISTS (SELECT 1 FROM video_meta vm WHERE vm.resource_id = ${alias}.id AND COALESCE(vm.collection_name, '') IN (${placeholders(policy.rules.video_collections.length)})))`)
    params.push(...policy.rules.video_collections)
  }
  if (policy.rules.hide_adult_video_sources) {
    clauses.push(`NOT (${alias}.kind = 'video' AND EXISTS (SELECT 1 FROM video_meta vm WHERE vm.resource_id = ${alias}.id AND ${adultVideoCondition('vm', policy.hasPluginTable)}))`)
  }
  if (policy.rules.image_types.length > 0) {
    clauses.push(`NOT (${alias}.kind = 'image' AND EXISTS (SELECT 1 FROM image_meta im WHERE im.resource_id = ${alias}.id AND COALESCE(im.item_type, '') IN (${placeholders(policy.rules.image_types.length)})))`)
    params.push(...policy.rules.image_types)
  }
  if (policy.rules.image_group_ids.length > 0) {
    clauses.push(`NOT (${alias}.kind = 'image' AND EXISTS (SELECT 1 FROM image_meta im WHERE im.resource_id = ${alias}.id AND im.group_id IN (${placeholders(policy.rules.image_group_ids.length)})))`)
    params.push(...policy.rules.image_group_ids)
  }
  if (policy.rules.game_categories.length > 0) {
    clauses.push(`NOT (${alias}.kind = 'game' AND COALESCE(${alias}.category, '') IN (${placeholders(policy.rules.game_categories.length)}))`)
    params.push(...policy.rules.game_categories)
  }
  if (policy.rules.software_categories.length > 0) {
    clauses.push(`NOT (${alias}.kind = 'software' AND COALESCE(${alias}.category, '') IN (${placeholders(policy.rules.software_categories.length)}))`)
    params.push(...policy.rules.software_categories)
  }
  if (policy.rules.document_submodules.length > 0) {
    clauses.push(`NOT (${alias}.kind = 'document' AND EXISTS (SELECT 1 FROM document_meta dm WHERE dm.resource_id = ${alias}.id AND COALESCE(dm.submodule, 'reading') IN (${placeholders(policy.rules.document_submodules.length)})))`)
    params.push(...policy.rules.document_submodules)
  }
  if (policy.rules.document_category_ids.length > 0) {
    clauses.push(`NOT (${alias}.kind = 'document' AND EXISTS (SELECT 1 FROM document_meta dm WHERE dm.resource_id = ${alias}.id AND COALESCE(dm.category_id, dm.document_type, '') IN (${placeholders(policy.rules.document_category_ids.length)})))`)
    params.push(...policy.rules.document_category_ids)
  }
  if (policy.rules.document_group_ids.length > 0) {
    clauses.push(`NOT (${alias}.kind = 'document' AND EXISTS (SELECT 1 FROM document_meta dm WHERE dm.resource_id = ${alias}.id AND dm.custom_group_id IN (${placeholders(policy.rules.document_group_ids.length)})))`)
    params.push(...policy.rules.document_group_ids)
  }
  return { sql: clauses.join(' AND '), params }
}

export function isResourceVisible(db: SqlDb, policy: ActivePrivacyPolicy, resourceId: string): boolean {
  const pred = resourcePrivacySql(policy, 'r')
  const row = db
    .prepare(`SELECT 1 FROM resource r WHERE r.id = ? AND ${pred.sql} LIMIT 1`)
    .get(resourceId, ...pred.params)
  return Boolean(row)
}

export function assertResourceVisible(db: SqlDb, policy: ActivePrivacyPolicy, resourceId: string): void {
  if (!isResourceVisible(db, policy, resourceId)) {
    throw new Error('该条目当前处于隐私隐藏范围内，请先关闭隐私保护后再查看')
  }
}
