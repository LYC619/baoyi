import type { BaseColumnDef } from '../../types/base.ts'
import type { LibraryTableSort } from '../../composables/useLibraryView.ts'

function readCellValue<T extends Record<string, any>>(col: BaseColumnDef<T>, row: T): unknown {
  return col.value ? col.value(row) : row[col.key]
}

/**
 * 按当前表格列定义对完整筛选结果排序，再交由页面分页切片，避免跨页顺序错乱。
 * 当 `sort` 为空或列不存在时返回原数组引用，保持各库原有默认顺序。
 */
export function sortTableRows<T extends Record<string, any>>(
  items: readonly T[],
  columns: readonly BaseColumnDef<T>[],
  sort: LibraryTableSort | null | undefined,
  collatorLocale = 'zh-CN'
): T[] {
  if (!sort?.key) return items as T[]
  const col = columns.find((c) => c.key === sort.key)
  if (!col || !col.sortable) return items as T[]
  const factor = sort.dir === 'asc' ? 1 : -1
  return [...items].sort((a, b) => {
    const va = col.sortValue ? col.sortValue(a) : readCellValue(col, a)
    const vb = col.sortValue ? col.sortValue(b) : readCellValue(col, b)
    if (typeof va === 'number' && typeof vb === 'number') {
      const na = Number.isFinite(va) ? va : 0
      const nb = Number.isFinite(vb) ? vb : 0
      return (na - nb) * factor
    }
    return String(va ?? '').localeCompare(String(vb ?? ''), collatorLocale, { numeric: true }) * factor
  })
}
