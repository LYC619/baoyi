import type { AppModuleKey } from './api'

export type BaseResourceKind = AppModuleKey

export interface BaseTaxonomyItem {
  id: string
  kind: BaseResourceKind
  role: 'category' | 'group'
  scope: string
  name: string
  parentId?: string
  icon?: string
  sortOrder: number
  count: number
}

export interface BaseTaxonomyResult {
  categories: BaseTaxonomyItem[]
  groups: BaseTaxonomyItem[]
  counts: Record<BaseResourceKind, number>
  total: number
}

export type BaseQuerySort = 'updated' | 'created' | 'name' | 'recent' | 'size' | 'rating'

export interface BaseQueryOptions {
  kinds?: BaseResourceKind[]
  category?: string
  group?: string
  tag?: string
  favoriteOnly?: boolean
  keyword?: string
  sort?: BaseQuerySort
  sortDir?: 'asc' | 'desc'
  offset?: number
  limit?: number
}

export interface BaseResourceRecord {
  id: string
  kind: BaseResourceKind
  name: string
  nameEn: string
  summary: string
  category: string
  group: string
  tags: string[]
  path: string
  officialUrl: string
  favorite: boolean
  rating: number
  status: string
  size: number
  createdAt: number
  updatedAt: number
  lastActiveAt: number
  lockedFields: string[]
  meta: Record<string, string | number | boolean>
}

export interface BaseQueryResult {
  items: BaseResourceRecord[]
  total: number
  next: number | null
  facets: {
    kinds: Array<{ kind: BaseResourceKind; count: number }>
    categories: Array<{ name: string; count: number }>
    tags: Array<{ name: string; count: number }>
  }
}

export interface BaseApi {
  query(options?: BaseQueryOptions): Promise<BaseQueryResult>
  taxonomy(kind?: BaseResourceKind): Promise<BaseTaxonomyResult>
}

export type BaseColumnAlign = 'left' | 'right' | 'center'
export type BaseColumnTone = 'default' | 'accent' | 'success' | 'warning' | 'danger' | 'muted'
export type BaseColumnKind = 'title' | 'badge' | 'tags' | 'rating' | 'date' | 'size' | 'path' | 'text' | 'favorite' | 'actions'

export interface BaseColumnDef<T> {
  key: string
  label: string
  width?: string
  minWidth?: string
  align?: BaseColumnAlign
  sortable?: boolean
  defaultHidden?: boolean
  hideOnNarrow?: boolean
  kind?: BaseColumnKind
  sortValue?: (row: T) => string | number
  value?: (row: T) => unknown
  secondary?: (row: T) => string
  tone?: (row: T) => BaseColumnTone
}
