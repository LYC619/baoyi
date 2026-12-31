/**
 * Unified runtime input validation and structured error helpers for Electron IPC boundaries.
 *
 * Per project conventions, validation happens once at the IPC boundary so internal
 * service functions can trust TypeScript types without redundant defensive checks.
 */

import type { Episode, VideoItem, VideoQuery } from '../../src/types/video'
import type { GameItem, GameQuery } from '../../src/types/game'
import type { SoftwareItem, SoftwareQuery } from '../../src/types/software'
export function videoQuery(raw: unknown): VideoQuery {
  const value = optRecord(raw,'query') || {}
  return {
    type: optEnum(value.type,['movie','series','other','audio','hentai'] as const,'type'),
    group: optEnum(value.group,['all','archived'] as const,'group'),
    storage: optEnum(value.storage,['all','local','remote'] as const,'storage'),
    status: optEnum(value.status,['unwatched','watching','watched','dropped'] as const,'status'),
    local: optEnum(value.local,['available','missing','none'] as const,'local'),
    sort: optEnum(value.sort,['name','year','added','rating','updated','published','published-asc'] as const,'sort'),
    category:optString(value.category,'category',{max:80}),collection:optString(value.collection,'collection',{max:80,allowEmpty:true}),tag:optString(value.tag,'tag',{max:80}),
    keyword:optString(value.keyword,'keyword',{max:1000}),publishedFrom:optString(value.publishedFrom,'publishedFrom',{max:10}),publishedTo:optString(value.publishedTo,'publishedTo',{max:10}),
    issue:optEnum(value.issue,['any','poster','files','metadata','metadata:description','metadata:poster','metadata:review'] as const,'issue')
  }
}

export type IpcErrorCode =
  | 'INVALID_ARGUMENT'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'UNAVAILABLE'
  | 'INTERNAL'

export interface StructuredIpcError {
  ok: false
  code: IpcErrorCode
  message: string
  field?: string
}

export class IpcError extends Error {
  readonly code: IpcErrorCode
  readonly field?: string

  constructor(code: IpcErrorCode, message: string, field?: string) {
    super(message)
    this.name = 'IpcError'
    this.code = code
    if (field !== undefined) this.field = field
  }

  toJSON(): StructuredIpcError {
    return this.field !== undefined
      ? { ok: false, code: this.code, message: this.message, field: this.field }
      : { ok: false, code: this.code, message: this.message }
  }
}

export function invalidArg(field: string, reason: string): never {
  // Keep the raw Chinese contract for main-process classification; translate at the UI boundary.
  throw new IpcError('INVALID_ARGUMENT', `参数 ${field} 无效：${reason}`, field)
}

export function toStructuredIpcError(err: unknown): StructuredIpcError {
  if (err instanceof IpcError) return err.toJSON()
  const message = err instanceof Error ? err.message : String(err || '未知错误')
  const rawCode = (err && typeof err === 'object' && 'code' in err) ? String((err as { code?: unknown }).code || '') : ''
  if (rawCode.startsWith('SQLITE_CONSTRAINT')) return { ok: false, code: 'CONFLICT', message }
  if (/只允许主窗口|隐私内容|权限|禁止|越界|拒绝/.test(message)) return { ok: false, code: 'FORBIDDEN', message }
  if (/不存在|未找到|找不到/.test(message)) return { ok: false, code: 'NOT_FOUND', message }
  if (/正在退出|正在恢复|未就绪|还有操作正在进行/.test(message)) return { ok: false, code: 'UNAVAILABLE', message }
  if (/参数|无效|不能为空|格式/.test(message)) return { ok: false, code: 'INVALID_ARGUMENT', message }
  if (/冲突|同名|已存在|版本/.test(message)) return { ok: false, code: 'CONFLICT', message }
  return { ok: false, code: 'INTERNAL', message }
}

const MAX_IPC_ARGS = 12
const MAX_PAYLOAD_DEPTH = 16
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isBinary(value: unknown): boolean {
  return value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || isBinary(value) || value instanceof Date) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype || Object.getPrototypeOf(proto) === null
}

function inspectPayload(value: unknown, channel: string, depth: number, seen: WeakSet<object>): void {
  if (value === null || value === undefined) return
  if (typeof value === 'string') {
    if (value.includes('\0')) invalidArg(channel, '包含不支持的控制字符')
    return
  }
  if (typeof value !== 'object' || isBinary(value) || value instanceof Date) return
  if (depth > MAX_PAYLOAD_DEPTH) invalidArg(channel, '嵌套层级过深')
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) inspectPayload(value[i], channel, depth + 1, seen)
    return
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) invalidArg(channel, `包含不支持的字段名 ${key}`)
    inspectPayload((value as Record<string, unknown>)[key], channel, depth + 1, seen)
  }
}

/** Universal IPC boundary guard against prototype pollution, NUL bytes, and excessive payload nesting. */
export function assertSafeIpcArgs(channel: string, args: unknown[]): void {
  if (args.length > MAX_IPC_ARGS) invalidArg(channel, `参数数量超过上限 (${MAX_IPC_ARGS})`)
  const seen = new WeakSet<object>()
  for (let i = 0; i < args.length; i++) inspectPayload(args[i], channel, 0, seen)
}

export interface StringOptions {
  max?: number
  min?: number
  allowEmpty?: boolean
  trim?: boolean
}

export function reqString(value: unknown, field: string, opts: StringOptions = {}): string {
  if (typeof value !== 'string') invalidArg(field, '文本格式不正确')
  if (value.includes('\0')) invalidArg(field, '包含不支持的控制字符')
  const out = opts.trim ? value.trim() : value
  const max = opts.max ?? 10_000
  const min = opts.min ?? (opts.allowEmpty ? 0 : 1)
  if (out.length < min) invalidArg(field, min === 1 ? '不能为空' : `长度不能小于 ${min}`)
  if (out.length > max) invalidArg(field, `长度不能超过 ${max}`)
  return out
}

export function optString(value: unknown, field: string, opts: StringOptions = {}): string | undefined {
  if (value === undefined || value === null) return undefined
  return reqString(value, field, { allowEmpty: true, ...opts })
}

export function reqId(value: unknown, field = 'id'): string {
  return reqString(value, field, { max: 256, trim: true })
}

export function optId(value: unknown, field = 'id'): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return reqId(value, field)
}

export function videoSourceBinding(value: unknown) {
  const input = reqRecord(value, 'input')
  return {sourceId:reqString(input.sourceId,'sourceId',{max:120}),remoteId:reqString(input.remoteId,'remoteId',{max:300})}
}

export function videoRemovalRequest(value: unknown): import('../../src/types/video-management.ts').VideoRemovalRequest {
  const input = reqRecord(value, 'input')
  return {
    resourceIds: reqStringArray(input.resourceIds, 'resourceIds', { min: 1, max: 500, itemMax: 256 }),
    episodeId: optId(input.episodeId, 'episodeId'),
    entries: optArray(input.entries, 'entries', { min: 1, max: 5000 })?.map(value => {
      const entry = reqRecord(value, 'entry')
      return { resourceId: reqId(entry.resourceId), episodeId: optId(entry.episodeId, 'episodeId') }
    }),
    action: reqEnum(input.action, ['remove', 'detach', 'release-local', 'files-only'] as const, 'action'),
    deleteLocal: reqBool(input.deleteLocal, 'deleteLocal')
  }
}

export function reqRecord<T extends Record<string, unknown> = Record<string, unknown>>(value: unknown, field: string): T {
  if (!isPlainObject(value)) invalidArg(field, '数据格式不正确')
  return value as T
}

export function optRecord<T extends Record<string, unknown> = Record<string, unknown>>(value: unknown, field: string): T | undefined {
  if (value === undefined || value === null) return undefined
  return reqRecord<T>(value, field)
}

export function reqArray<T = unknown>(value: unknown, field: string, opts: { min?: number; max?: number } = {}): T[] {
  if (!Array.isArray(value)) invalidArg(field, '列表格式不正确')
  if (opts.min !== undefined && value.length < opts.min) invalidArg(field, `长度不能小于 ${opts.min}`)
  if (opts.max !== undefined && value.length > opts.max) invalidArg(field, `长度不能超过 ${opts.max}`)
  return value as T[]
}

export function optArray<T = unknown>(value: unknown, field: string, opts: { min?: number; max?: number } = {}): T[] | undefined {
  if (value === undefined || value === null) return undefined
  return reqArray<T>(value, field, opts)
}

export function reqStringArray(
  value: unknown,
  field: string,
  opts: { min?: number; max?: number; itemMax?: number; allowEmpty?: boolean } = {}
): string[] {
  const arr = reqArray(value, field, { min: opts.min, max: opts.max ?? 10_000 })
  return arr.map((item, i) => reqString(item, `${field}[${i}]`, { max: opts.itemMax ?? 4096, allowEmpty: opts.allowEmpty ?? false }))
}

export function optStringArray(
  value: unknown,
  field: string,
  opts: { min?: number; max?: number; itemMax?: number; allowEmpty?: boolean } = {}
): string[] | undefined {
  if (value === undefined || value === null) return undefined
  return reqStringArray(value, field, opts)
}

export function reqBool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') invalidArg(field, '开关状态不正确')
  return value
}

export function optBool(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined
  return reqBool(value, field)
}

export function reqNumber(
  value: unknown,
  field: string,
  opts: { min?: number; max?: number; integer?: boolean } = {}
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalidArg(field, '需填写有效数字')
  if (opts.integer && !Number.isInteger(value)) invalidArg(field, '请填写整数')
  if (opts.min !== undefined && value < opts.min) invalidArg(field, `不能小于 ${opts.min}`)
  if (opts.max !== undefined && value > opts.max) invalidArg(field, `不能大于 ${opts.max}`)
  return value
}

export function optNumber(
  value: unknown,
  field: string,
  opts: { min?: number; max?: number; integer?: boolean } = {}
): number | undefined {
  if (value === undefined || value === null) return undefined
  return reqNumber(value, field, opts)
}

export function reqEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    invalidArg(field, `只允许 ${allowed.join(' / ')}`)
  }
  return value as T
}

export function optEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined || value === null) return undefined
  return reqEnum(value, allowed, field)
}

export function validateLanguageSetting(value: unknown): 'system' | 'zh-CN' | 'en' {
  return reqEnum(value, ['system', 'zh-CN', 'en'] as const, 'language')
}

export function validateDocumentGroup(value: unknown) {
  const input = reqRecord(value, 'input')
  return {
    id: optId(input.id), name: reqString(input.name, 'name', { trim: true }),
    submodule: reqEnum(input.submodule, ['reading', 'archive'] as const, 'submodule'),
    categoryId: optId(input.categoryId), sortOrder: optNumber(input.sortOrder, 'sortOrder', { min: 0, max: 10000 }),
    itemIds: optStringArray(input.itemIds, 'itemIds', { itemMax: 256 })
  }
}

export function reqUrl(value: unknown, field: string, protocols: readonly string[] = ['http:', 'https:']): string {
  const raw = reqString(value, field, { max: 8192, trim: true })
  let parsed: URL
  try { parsed = new URL(raw) } catch { invalidArg(field, '不是合法链接') }
  if (!protocols.includes(parsed.protocol)) invalidArg(field, `仅支持 ${protocols.join(' / ')} 协议`)
  return parsed.href
}

export function optUrl(value: unknown, field: string, protocols: readonly string[] = ['http:', 'https:']): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return reqUrl(value, field, protocols)
}

export function reqBytes(value: unknown, field: string, maxBytes = 64 * 1024 * 1024): Uint8Array {
  if (value instanceof Uint8Array) {
    if (value.byteLength === 0 || value.byteLength > maxBytes) invalidArg(field, '文件或数据大小超出限制')
    return value
  }
  if (value instanceof ArrayBuffer) {
    if (value.byteLength === 0 || value.byteLength > maxBytes) invalidArg(field, '文件或数据大小超出限制')
    return new Uint8Array(value)
  }
  invalidArg(field, '数据格式不正确')
}

export function gameQuery(raw: unknown): GameQuery {
  const value = optRecord(raw, 'query') || {}
  return {
    uncategorized: optBool(value.uncategorized, 'uncategorized'),
    keyword: optString(value.keyword, 'keyword', { max: 1000 }),
    category: optString(value.category, 'category', { max: 120 }),
    tag: optString(value.tag, 'tag', { max: 120 }),
    status: optEnum(value.status, ['unplayed', 'playing', 'completed', 'shelved'] as const, 'status'),
    save: optEnum(value.save, ['none', 'unbacked', 'backed'] as const, 'save'),
    favorite: optBool(value.favorite, 'favorite'),
    recent: optBool(value.recent, 'recent'),
    group: optEnum(value.group, ['all', 'archived'] as const, 'group'),
    sort: optEnum(value.sort, ['played', 'name', 'playtime', 'added', 'rating'] as const, 'sort')
  }
}

export function gamePatch(raw: unknown): Partial<GameItem> {
  const input = reqRecord(raw, 'patch')
  const out: Partial<GameItem> = {}
  const setStr = <K extends keyof GameItem>(key: K, max = 500) => {
    if (input[key as string] !== undefined) out[key] = reqString(input[key as string], key as string, { allowEmpty: true, max }) as GameItem[K]
  }
  setStr('name_zh', 500)
  setStr('name_en', 500)
  setStr('summary', 2000)
  setStr('description', 20_000)
  setStr('category', 120)
  setStr('official_url', 4096)
  setStr('notes', 50_000)
  setStr('cover_focus', 32)
  setStr('cover_path', 4096)
  setStr('background_path', 4096)
  setStr('cover_source_url', 4096)
  setStr('cover_detail', 2000)
  setStr('identity_name', 500)
  setStr('identity_query', 500)
  setStr('review', 2000)
  if (input.cover_source !== undefined) out.cover_source = reqEnum(input.cover_source, ['manual', 'local', 'steam', 'search', 'official', ''] as const, 'cover_source')
  if (input.cover_status !== undefined) out.cover_status = reqEnum(input.cover_status, ['ready', 'missing', 'failed'] as const, 'cover_status')
  if (input.play_status !== undefined) out.play_status = reqEnum(input.play_status, ['unplayed', 'playing', 'completed', 'shelved'] as const, 'play_status')
  if (input.total_playtime_sec !== undefined) out.total_playtime_sec = reqNumber(input.total_playtime_sec, 'total_playtime_sec', { min: 0, integer: true })
  if (input.last_played_at !== undefined) out.last_played_at = reqNumber(input.last_played_at, 'last_played_at', { min: 0, integer: true })
  if (input.rating !== undefined) out.rating = reqNumber(input.rating, 'rating', { min: 0, max: 5 })
  if (input.favorite !== undefined) out.favorite = reqBool(input.favorite, 'favorite')
  if (input.is_archived !== undefined) out.is_archived = reqBool(input.is_archived, 'is_archived')
  if (input.identity_confirmed !== undefined) out.identity_confirmed = reqBool(input.identity_confirmed, 'identity_confirmed')
  if (input.tags !== undefined) out.tags = reqStringArray(input.tags, 'tags', { max: 200, itemMax: 120, allowEmpty: true })
  if (input.save_paths !== undefined) {
    out.save_paths = reqArray(input.save_paths, 'save_paths', { max: 200 }).map((item, i) => {
      const rec = reqRecord(item, `save_paths[${i}]`)
      return {
        path: reqString(rec.path, `save_paths[${i}].path`, { max: 4096 }),
        verified_at: optNumber(rec.verified_at, `save_paths[${i}].verified_at`, { min: 0, integer: true }) ?? 0
      }
    })
  }
  if (input.linked_files !== undefined) {
    out.linked_files = reqArray(input.linked_files, 'linked_files', { max: 500 }).map((item, i) => {
      const rec = reqRecord(item, `linked_files[${i}]`)
      reqString(rec.path, `linked_files[${i}].path`, { max: 4096 })
      optString(rec.label, `linked_files[${i}].label`, { max: 500 })
      return rec as unknown as GameItem['linked_files'][number]
    })
  }
  return out
}

export function softwareQuery(raw: unknown): SoftwareQuery {
  const value = optRecord(raw, 'query') || {}
  return {
    keyword: optString(value.keyword, 'keyword', { max: 1000 }),
    category: optString(value.category, 'category', { max: 120 }),
    tag: optString(value.tag, 'tag', { max: 120 }),
    mastery: optEnum(value.mastery, ['proficient', 'familiar', 'learning', 'new'] as const, 'mastery'),
    group: optEnum(value.group, ['all', 'favorite', 'recent', 'archived', 'unused', 'pending', 'portable', 'unavailable'] as const, 'group'),
    favorite: optBool(value.favorite, 'favorite'),
    recent: optBool(value.recent, 'recent'),
    portable: optBool(value.portable, 'portable'),
    unused: optBool(value.unused, 'unused'),
    pending: optBool(value.pending, 'pending'),
    unused_days: optNumber(value.unused_days, 'unused_days', { min: 0, max: 36500, integer: true }),
    sort: optEnum(value.sort, ['recent', 'name', 'count', 'added'] as const, 'sort')
  }
}

export function softwarePatch(raw: unknown): Partial<SoftwareItem> {
  const input = reqRecord(raw, 'patch')
  const out: Partial<SoftwareItem> = {}
  const setStr = <K extends keyof SoftwareItem>(key: K, max = 500) => {
    if (input[key as string] !== undefined) out[key] = reqString(input[key as string], key as string, { allowEmpty: true, max }) as SoftwareItem[K]
  }
  setStr('exe_path', 4096)
  setStr('icon_path', 4096)
  setStr('file_name', 500)
  setStr('file_description', 1000)
  setStr('company', 500)
  setStr('version', 120)
  setStr('source_dir', 4096)
  setStr('name_zh', 500)
  setStr('name_en', 500)
  setStr('summary', 2000)
  setStr('description', 20_000)
  setStr('category', 120)
  setStr('official_url', 4096)
  setStr('why_choose', 10_000)
  setStr('use_cases', 10_000)
  setStr('notes', 50_000)
  setStr('link_target', 4096)
  if (input.file_size !== undefined) out.file_size = reqNumber(input.file_size, 'file_size', { min: 0, integer: true })
  if (input.last_used_at !== undefined) out.last_used_at = reqNumber(input.last_used_at, 'last_used_at', { min: 0, integer: true })
  if (input.use_count !== undefined) out.use_count = reqNumber(input.use_count, 'use_count', { min: 0, integer: true })
  if (input.external_active_at !== undefined) out.external_active_at = reqNumber(input.external_active_at, 'external_active_at', { min: 0, integer: true })
  if (input.ai_status !== undefined) out.ai_status = reqEnum(input.ai_status, ['pending', 'done', 'failed'] as const, 'ai_status')
  if (input.mastery_level !== undefined) out.mastery_level = reqEnum(input.mastery_level, ['proficient', 'familiar', 'learning', 'new'] as const, 'mastery_level')
  if (input.move_risk !== undefined) out.move_risk = reqEnum(input.move_risk, ['safe', 'risky', 'unknown'] as const, 'move_risk')
  if (input.is_archived !== undefined) out.is_archived = reqBool(input.is_archived, 'is_archived')
  if (input.favorite !== undefined) out.favorite = reqBool(input.favorite, 'favorite')
  if (input.is_portable !== undefined) out.is_portable = input.is_portable === null ? null : reqBool(input.is_portable, 'is_portable')
  if (input.tags !== undefined) out.tags = reqStringArray(input.tags, 'tags', { max: 200, itemMax: 120, allowEmpty: true })
  if (input.alternatives !== undefined) out.alternatives = reqStringArray(input.alternatives, 'alternatives', { max: 200, itemMax: 200, allowEmpty: true })
  if (input.launchers !== undefined) {
    out.launchers = reqArray(input.launchers, 'launchers', { max: 100 }).map((item, i) => {
      const rec = reqRecord(item, `launchers[${i}]`)
      return {
        path: reqString(rec.path, `launchers[${i}].path`, { max: 4096 }),
        label: optString(rec.label, `launchers[${i}].label`, { max: 80 }) ?? '',
        kind: optEnum(rec.kind, ['main', 'extra'] as const, `launchers[${i}].kind`) ?? 'main',
        is_default: optBool(rec.is_default, `launchers[${i}].is_default`) ?? false
      }
    })
  }
  return out
}

/** 影视/音频资料更新白名单：严禁渲染层直接篡改内部路径字段（poster_path / thumbnail_path / fanart_path / parts / linked_files）。 */
export function videoPatch(raw: unknown): Partial<VideoItem> {
  const input = reqRecord(raw, 'patch')
  const out: Partial<VideoItem> = {}
  const setStr = <K extends keyof VideoItem>(key: K, max = 500) => {
    if (input[key as string] !== undefined) out[key] = reqString(input[key as string], key as string, { allowEmpty: true, max }) as VideoItem[K]
  }
  setStr('name_zh', 500)
  setStr('name_en', 500)
  setStr('summary', 4000)
  setStr('description', 50_000)
  setStr('original_description', 50_000)
  setStr('category', 80)
  setStr('collection_name', 80)
  setStr('official_url', 4096)
  setStr('notes', 50_000)
  setStr('tmdb_id', 64)
  setStr('imdb_id', 64)
  setStr('douban_id', 64)
  setStr('hanime_id', 64)
  setStr('resolution', 64)
  setStr('video_codec', 64)
  setStr('source', 64)
  setStr('release_group', 120)
  if (input.year !== undefined) out.year = reqNumber(input.year, 'year', { min: 0, max: 3000, integer: true })
  if (input.end_year !== undefined) out.end_year = reqNumber(input.end_year, 'end_year', { min: 0, max: 3000, integer: true })
  if (input.rating !== undefined) out.rating = reqNumber(input.rating, 'rating', { min: 0, max: 10 })
  if (input.douban_rating !== undefined) out.douban_rating = reqNumber(input.douban_rating, 'douban_rating', { min: 0, max: 10 })
  if (input.position_sec !== undefined) out.position_sec = reqNumber(input.position_sec, 'position_sec', { min: 0 })
  if (input.duration_sec !== undefined) out.duration_sec = reqNumber(input.duration_sec, 'duration_sec', { min: 0 })
  if (input.last_watched_at !== undefined) out.last_watched_at = reqNumber(input.last_watched_at, 'last_watched_at', { min: 0, integer: true })
  if (input.is_archived !== undefined) out.is_archived = reqBool(input.is_archived, 'is_archived')
  if (input.watch_status !== undefined) out.watch_status = reqEnum(input.watch_status, ['unwatched', 'watching', 'watched', 'dropped'] as const, 'watch_status')
  if (input.video_type !== undefined) out.video_type = reqEnum(input.video_type, ['movie', 'series'] as const, 'video_type')
  if (input.media_kind !== undefined) out.media_kind = reqEnum(input.media_kind, ['video', 'audio', 'other'] as const, 'media_kind')
  if (input.tags !== undefined) out.tags = reqStringArray(input.tags, 'tags', { max: 100, itemMax: 80, allowEmpty: true })
  if (input.hanime_tags !== undefined) out.hanime_tags = reqStringArray(input.hanime_tags, 'hanime_tags', { max: 200, itemMax: 80, allowEmpty: true })
  return out
}

/** 影视分集更新白名单：禁止渲染层直接写入本地图片路径。 */
export function videoEpisodePatch(raw: unknown): Partial<Episode> {
  const input = reqRecord(raw, 'patch')
  const out: Partial<Episode> = {}
  const setStr = <K extends keyof Episode>(key: K, max = 500) => {
    if (input[key as string] !== undefined) out[key] = reqString(input[key as string], key as string, { allowEmpty: true, max }) as Episode[K]
  }
  setStr('title', 500)
  setStr('display_label', 200)
  setStr('original_title', 500)
  setStr('description', 50_000)
  setStr('original_description', 50_000)
  setStr('studio', 200)
  setStr('notes', 50_000)
  setStr('source_url', 4096)
  if (input.watch_status !== undefined) out.watch_status = reqEnum(input.watch_status, ['unwatched', 'watching', 'watched', 'dropped'] as const, 'watch_status')
  if (input.position_sec !== undefined) out.position_sec = reqNumber(input.position_sec, 'position_sec', { min: 0 })
  if (input.duration_sec !== undefined) out.duration_sec = reqNumber(input.duration_sec, 'duration_sec', { min: 0 })
  if (input.watched_at !== undefined) out.watched_at = reqNumber(input.watched_at, 'watched_at', { min: 0, integer: true })
  if (input.air_date !== undefined) out.air_date = reqNumber(input.air_date, 'air_date', { min: 0, integer: true })
  if (input.published_at !== undefined) out.published_at = reqNumber(input.published_at, 'published_at', { min: 0, integer: true })
  if (input.tags !== undefined) out.tags = reqStringArray(input.tags, 'tags', { max: 100, itemMax: 80, allowEmpty: true })
  return out
}
