import type { IpcMain } from 'electron'
import { getDb } from '../services/storage/database.ts'
import { getPrivacyPolicy } from '../services/privacy/policy.ts'
import { listUnifiedTaxonomy } from '../services/base/taxonomy.ts'
import { queryBaseResources } from '../services/base/query.ts'
import type { BaseQueryOptions, BaseResourceKind } from '../../src/types/base.ts'
import { optBool, optEnum, optNumber, optRecord, optString, optStringArray } from './validate.ts'

const BASE_KINDS = ['project', 'software', 'game', 'video', 'image', 'document'] as const
const BASE_SORTS = ['updated', 'created', 'name', 'recent', 'size', 'rating'] as const

function parseBaseQuery(raw: unknown): BaseQueryOptions {
  const obj = optRecord(raw, 'query') || {}
  const rawKinds = optStringArray(obj.kinds, 'kinds', { max: 10, itemMax: 32 })
  const kinds = rawKinds?.filter((k): k is BaseResourceKind => (BASE_KINDS as readonly string[]).includes(k))
  return {
    kinds: kinds?.length ? kinds : undefined,
    category: optString(obj.category, 'category', { max: 120, allowEmpty: true }),
    group: optString(obj.group, 'group', { max: 120, allowEmpty: true }),
    tag: optString(obj.tag, 'tag', { max: 120, allowEmpty: true }),
    favoriteOnly: optBool(obj.favoriteOnly, 'favoriteOnly'),
    keyword: optString(obj.keyword, 'keyword', { max: 500, allowEmpty: true }),
    sort: optEnum(obj.sort, BASE_SORTS, 'sort'),
    sortDir: optEnum(obj.sortDir, ['asc', 'desc'] as const, 'sortDir'),
    offset: optNumber(obj.offset, 'offset', { min: 0, max: 1_000_000, integer: true }),
    limit: optNumber(obj.limit, 'limit', { min: 1, max: 500, integer: true })
  }
}

export function registerBaseIpc(ipc: Pick<IpcMain, 'handle'>): void {
  ipc.handle('base:query', (_event, raw) => {
    const db = getDb()
    return queryBaseResources(db, getPrivacyPolicy(db), parseBaseQuery(raw))
  })

  ipc.handle('base:taxonomy', (_event, rawKind) => {
    const db = getDb()
    const kind = optEnum(rawKind, BASE_KINDS, 'kind')
    return listUnifiedTaxonomy(db, getPrivacyPolicy(db), kind)
  })
}
