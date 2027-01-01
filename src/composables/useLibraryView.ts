import { errorMessage } from '@/utils'
import { useToast } from '@/composables/useToast'
import { ref, watch } from 'vue'
import type { LibraryGrouping } from '@/utils/library-grouping'

export type LibraryLayoutMode = 'grid' | 'list' | 'table'
export type LibraryTableDensity = 'comfortable' | 'compact'

export interface LibraryTableSort {
  key: string
  dir: 'asc' | 'desc'
}

export function useLibraryView(kind: string, defaultGrouping: LibraryGrouping = 'category') {
  const storageKey = 'library-view-' + kind
  let saved: Record<string, any> = {}
  try {
    if (typeof localStorage !== 'undefined') {
      const value = JSON.parse(localStorage.getItem(storageKey) || '{}')
      if (value && typeof value === 'object' && !Array.isArray(value)) saved = value
    }
  } catch {
    /* 偏好缺失或无法解析时使用当前默认视图。 */
  }

  const grouping = ref<LibraryGrouping>(
    ['none', 'category', 'directory'].includes(saved.grouping) ? saved.grouping : defaultGrouping
  )
  const cardSize = ref(Math.min(260, Math.max(110, Number(saved.cardSize) || 150)))
  const layout = ref<LibraryLayoutMode>(
    saved.layout === 'list' || saved.layout === 'table' ? saved.layout : 'grid'
  )
  const coverShape = ref<'portrait' | 'landscape'>(saved.coverShape === 'landscape' ? 'landscape' : 'portrait')
  const tableDensity = ref<LibraryTableDensity>(saved.tableDensity === 'compact' ? 'compact' : 'comfortable')
  const tableHiddenColumns = ref<string[] | null>(
    Array.isArray(saved.tableHiddenColumns)
      ? saved.tableHiddenColumns.filter((v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64)
      : null
  )
  const tableSort = ref<LibraryTableSort | null>(
    saved.tableSort &&
      typeof saved.tableSort.key === 'string' &&
      saved.tableSort.key &&
      (saved.tableSort.dir === 'asc' || saved.tableSort.dir === 'desc')
      ? { key: saved.tableSort.key, dir: saved.tableSort.dir }
      : null
  )

  watch(
    [grouping, cardSize, layout, coverShape, tableDensity, tableHiddenColumns, tableSort],
    () => {
      if (typeof localStorage === 'undefined') return
      try {
        localStorage.setItem(
          storageKey,
          JSON.stringify({
            grouping: grouping.value,
            cardSize: cardSize.value,
            layout: layout.value,
            coverShape: coverShape.value,
            tableDensity: tableDensity.value,
            tableHiddenColumns: tableHiddenColumns.value,
            tableSort: tableSort.value
          })
        )
      } catch (cause) {
        useToast().error(errorMessage(cause))
      }
    },
    { deep: true }
  )

  return {
    grouping,
    cardSize,
    layout,
    coverShape,
    tableDensity,
    tableHiddenColumns,
    tableSort
  }
}
