<script setup lang="ts" generic="T extends Record<string, any>">
import { locale } from '../../i18n/index.ts'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ArrowDown, ArrowUp, ArrowUpDown, Columns3, RotateCcw, Star } from 'lucide-vue-next'
import type { BaseColumnDef } from '@/types/base'
import type { LibraryTableDensity, LibraryTableSort } from '@/composables/useLibraryView'
import { sortTableRows } from './library-table-sort'

const props = withDefaults(
  defineProps<{
    items: T[]
    columns: BaseColumnDef<T>[]
    rowKey?: (row: T) => string
    selecting?: boolean
    selectedIds?: Set<string> | string[]
    disabled?: boolean
    caption?: string
    emptyText?: string
    density?: LibraryTableDensity
    hiddenColumns?: string[] | null
    sort?: LibraryTableSort | null
    sortKey?: string
    sortDir?: 'asc' | 'desc'
    hasActions?: boolean
    /** 由父页面对完整筛选结果完成排序并分页后再传入本页条目，组件不再做局部重排 */
    externalSort?: boolean
    /** 分页场景下的筛选总条目数（展示在表格顶栏） */
    totalCount?: number
  }>(),
  {
    selecting: false,
    disabled: false,
    density: 'comfortable',
    hasActions: false,
    externalSort: false
  }
)

const emit = defineEmits<{
  rowClick: [row: T]
  rowContextmenu: [row: T, event: MouseEvent]
  toggleSelect: [id: string]
  toggleSelectAll: []
  'update:density': [value: LibraryTableDensity]
  'update:hiddenColumns': [keys: string[] | null]
  'update:sort': [value: LibraryTableSort | null]
  'update:sortKey': [key: string]
  'update:sortDir': [dir: 'asc' | 'desc']
}>()

const defaultHiddenKeys = computed(() => props.columns.filter((c) => c.defaultHidden).map((c) => c.key))
const internalDensity = ref<LibraryTableDensity>(props.density)
const internalHidden = ref<string[] | null>(props.hiddenColumns !== undefined ? props.hiddenColumns : null)
const internalSortKey = ref(props.sort?.key || props.sortKey || '')
const internalSortDir = ref<'asc' | 'desc'>(props.sort?.dir || props.sortDir || 'desc')

const activeDensity = computed<LibraryTableDensity>(() => props.density ?? internalDensity.value)
const activeHidden = computed<string[]>(() => {
  if (props.hiddenColumns !== undefined) return props.hiddenColumns ?? defaultHiddenKeys.value
  return internalHidden.value ?? defaultHiddenKeys.value
})
const activeSortKey = computed(() => {
  if (props.sort !== undefined) return props.sort?.key || ''
  return props.sortKey !== undefined ? props.sortKey : internalSortKey.value
})
const activeSortDir = computed<'asc' | 'desc'>(() => {
  if (props.sort !== undefined) return props.sort?.dir || 'desc'
  return props.sortDir !== undefined ? props.sortDir : internalSortDir.value
})

const colMenuOpen = ref(false)
const colMenuRef = ref<HTMLElement>()

function closeMenu(event: PointerEvent) {
  if (colMenuOpen.value && !colMenuRef.value?.contains(event.target as Node)) {
    colMenuOpen.value = false
  }
}
function onDocKeydown(event: KeyboardEvent) {
  if (colMenuOpen.value && event.key === 'Escape') colMenuOpen.value = false
}
onMounted(() => {
  document.addEventListener('pointerdown', closeMenu)
  document.addEventListener('keydown', onDocKeydown)
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', closeMenu)
  document.removeEventListener('keydown', onDocKeydown)
})

const getKey = (row: T) => (props.rowKey ? props.rowKey(row) : String(row.id ?? ''))

const selectedSet = computed(() => {
  if (!props.selectedIds) return new Set<string>()
  return props.selectedIds instanceof Set ? props.selectedIds : new Set(props.selectedIds)
})

const allSelected = computed(
  () => props.items.length > 0 && props.items.every((row) => selectedSet.value.has(getKey(row)))
)

const visibleColumns = computed(() => {
  const hidden = new Set(activeHidden.value)
  return props.columns.filter((col, idx) => idx === 0 || !hidden.has(col.key))
})

const configurableColumns = computed(() => props.columns.slice(1))

function setDensity(value: LibraryTableDensity) {
  internalDensity.value = value
  emit('update:density', value)
}

function toggleColumn(key: string) {
  const next = new Set(activeHidden.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  const list = [...next]
  internalHidden.value = list
  emit('update:hiddenColumns', list)
}

function resetColumns() {
  internalHidden.value = null
  emit('update:hiddenColumns', null)
}

function toggleSort(col: BaseColumnDef<T>) {
  if (!col.sortable) return
  if (activeSortKey.value !== col.key) {
    const dir: 'asc' | 'desc' = col.kind === 'title' || col.kind === 'text' || col.kind === 'badge' ? 'asc' : 'desc'
    internalSortKey.value = col.key
    internalSortDir.value = dir
    emit('update:sort', { key: col.key, dir })
    emit('update:sortKey', col.key)
    emit('update:sortDir', dir)
  } else if (activeSortDir.value === 'asc') {
    internalSortDir.value = 'desc'
    emit('update:sort', { key: col.key, dir: 'desc' })
    emit('update:sortDir', 'desc')
  } else {
    internalSortKey.value = ''
    emit('update:sort', null)
    emit('update:sortKey', '')
  }
}

function clearSort() {
  internalSortKey.value = ''
  emit('update:sort', null)
  emit('update:sortKey', '')
}

const activeSortLabel = computed(() => props.columns.find((c) => c.key === activeSortKey.value)?.label || '')

function cellValue(col: BaseColumnDef<T>, row: T): unknown {
  return col.value ? col.value(row) : row[col.key]
}

const sortedItems = computed(() => {
  if (props.externalSort) return props.items
  const key = activeSortKey.value
  if (!key) return props.items
  return sortTableRows(props.items, props.columns, { key, dir: activeSortDir.value }, locale.value)
})

function formatDate(raw: unknown): string {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return '—'
  const d = new Date(n)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function formatSize(raw: unknown): string {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatTags(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : []
}

function onRowClick(row: T, event: MouseEvent) {
  if (props.disabled) return
  const target = event.target as HTMLElement | null
  if (target?.closest('button, input, select, a, label')) return
  if (props.selecting) emit('toggleSelect', getKey(row))
  else emit('rowClick', row)
}

function onRowKeydown(row: T, event: KeyboardEvent) {
  if (props.disabled) return
  if (event.key === 'Enter' || event.key === ' ') {
    const target = event.target as HTMLElement | null
    if (target?.closest('button, input, select, a')) return
    event.preventDefault()
    if (props.selecting) emit('toggleSelect', getKey(row))
    else emit('rowClick', row)
  }
}
</script>

<template>
  <div class="ltv" :class="{ 'ltv--compact': activeDensity === 'compact' }">
    <div class="ltv-bar">
      <div class="ltv-bar-left">
        <span class="ltv-count">{{ $t('表格视图 · 共 {p0} 项', { p0: totalCount ?? items.length }) }}</span>
        <button v-if="activeSortKey" type="button" class="ltv-chip" @click="clearSort">
          {{ $t('排序：{p0} ({p1})', { p0: activeSortLabel, p1: activeSortDir === 'asc' ? $t('升序') : $t('降序') }) }} ×
        </button>
      </div>
      <div class="ltv-bar-right">
        <div class="ltv-density" role="group" :aria-label="$t('表格行距')">
          <button type="button" :aria-pressed="activeDensity === 'comfortable'" @click="setDensity('comfortable')">
            {{ $t('舒适') }}
          </button>
          <button type="button" :aria-pressed="activeDensity === 'compact'" @click="setDensity('compact')">
            {{ $t('紧凑') }}
          </button>
        </div>
        <div v-if="configurableColumns.length" ref="colMenuRef" class="ltv-col-wrap">
          <button
            type="button"
            class="ltv-btn"
            :aria-expanded="colMenuOpen"
            :aria-label="$t('自定义表格列')"
            @click="colMenuOpen = !colMenuOpen"
          >
            <Columns3 :size="14" />{{ $t('显示列') }}
          </button>
          <div v-if="colMenuOpen" class="ltv-col-menu" role="menu">
            <div class="ltv-col-menu__head">
              <span>{{ $t('选择要显示的列') }}</span>
              <button type="button" class="ltv-reset" @click="resetColumns">
                <RotateCcw :size="12" />{{ $t('恢复默认') }}
              </button>
            </div>
            <label v-for="col in configurableColumns" :key="col.key" class="ltv-col-option">
              <input
                type="checkbox"
                :checked="!activeHidden.includes(col.key)"
                @change="toggleColumn(col.key)"
              />
              <span>{{ col.label }}</span>
            </label>
          </div>
        </div>
      </div>
    </div>

    <div class="ltv-scroll">
      <table class="ltv-table" :aria-label="caption || $t('资源表格视图')">
        <thead>
          <tr>
            <th v-if="selecting" class="ltv-col-check">
              <input
                type="checkbox"
                :checked="allSelected"
                :disabled="disabled || !items.length"
                :aria-label="$t('全选当前表格')"
                @change="emit('toggleSelectAll')"
              />
            </th>
            <th
              v-for="col in visibleColumns"
              :key="col.key"
              :style="{ width: col.width, minWidth: col.minWidth }"
              :class="[
                `ltv-align-${col.align || 'left'}`,
                { 'ltv-hide-narrow': col.hideOnNarrow, 'ltv-sortable': col.sortable }
              ]"
              :aria-sort="
                activeSortKey === col.key ? (activeSortDir === 'asc' ? 'ascending' : 'descending') : 'none'
              "
            >
              <button v-if="col.sortable" type="button" class="ltv-th-btn" @click="toggleSort(col)">
                <span>{{ col.label }}</span>
                <ArrowUp v-if="activeSortKey === col.key && activeSortDir === 'asc'" :size="12" class="ltv-sort-active" />
                <ArrowDown v-else-if="activeSortKey === col.key && activeSortDir === 'desc'" :size="12" class="ltv-sort-active" />
                <ArrowUpDown v-else :size="12" class="ltv-sort-idle" />
              </button>
              <span v-else>{{ col.label }}</span>
            </th>
            <th v-if="hasActions" class="ltv-col-actions">{{ $t('操作') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!sortedItems.length">
            <td :colspan="visibleColumns.length + (selecting ? 1 : 0) + (hasActions ? 1 : 0)" class="ltv-empty">
              {{ emptyText || $t('没有可展示的条目') }}
            </td>
          </tr>
          <tr
            v-for="row in sortedItems"
            :key="getKey(row)"
            class="ltv-row"
            :class="{ 'ltv-row--selected': selectedSet.has(getKey(row)) }"
            tabindex="0"
            @click="onRowClick(row, $event)"
            @keydown="onRowKeydown(row, $event)"
            @contextmenu.prevent="emit('rowContextmenu', row, $event)"
          >
            <td v-if="selecting" class="ltv-col-check">
              <input
                type="checkbox"
                :checked="selectedSet.has(getKey(row))"
                :disabled="disabled"
                :aria-label="$t('选择此行')"
                @change="emit('toggleSelect', getKey(row))"
              />
            </td>
            <td
              v-for="col in visibleColumns"
              :key="col.key"
              :class="[`ltv-align-${col.align || 'left'}`, { 'ltv-hide-narrow': col.hideOnNarrow }]"
            >
              <slot :name="`cell-${col.key}`" :row="row" :value="cellValue(col, row)">
                <template v-if="col.kind === 'title'">
                  <div class="ltv-title-cell">
                    <strong class="ltv-title-main">{{ cellValue(col, row) || '—' }}</strong>
                    <small v-if="col.secondary && col.secondary(row)" class="ltv-title-sub">
                      {{ col.secondary(row) }}
                    </small>
                  </div>
                </template>
                <template v-else-if="col.kind === 'badge'">
                  <span
                    v-if="cellValue(col, row)"
                    class="ltv-badge"
                    :class="`ltv-tone-${col.tone ? col.tone(row) : 'default'}`"
                  >
                    {{ cellValue(col, row) }}
                  </span>
                  <span v-else class="ltv-muted">—</span>
                </template>
                <template v-else-if="col.kind === 'tags'">
                  <div v-if="formatTags(cellValue(col, row)).length" class="ltv-tags">
                    <span v-for="t in formatTags(cellValue(col, row)).slice(0, 3)" :key="t" class="ltv-tag">#{{ t }}</span>
                    <span v-if="formatTags(cellValue(col, row)).length > 3" class="ltv-tag ltv-tag--more">
                      +{{ formatTags(cellValue(col, row)).length - 3 }}
                    </span>
                  </div>
                  <span v-else class="ltv-muted">—</span>
                </template>
                <template v-else-if="col.kind === 'rating'">
                  <span v-if="Number(cellValue(col, row)) > 0" class="ltv-rating">
                    <Star :size="12" class="ltv-rating-star" />
                    {{ Number(cellValue(col, row)).toFixed(1) }}
                  </span>
                  <span v-else class="ltv-muted">—</span>
                </template>
                <template v-else-if="col.kind === 'date'">
                  <span class="ltv-num">{{ formatDate(cellValue(col, row)) }}</span>
                </template>
                <template v-else-if="col.kind === 'size'">
                  <span class="ltv-num">{{ formatSize(cellValue(col, row)) }}</span>
                </template>
                <template v-else-if="col.kind === 'path'">
                  <span class="ltv-path" :title="String(cellValue(col, row) || '')">
                    {{ cellValue(col, row) || '—' }}
                  </span>
                </template>
                <template v-else-if="col.kind === 'favorite'">
                  <Star v-if="cellValue(col, row)" :size="14" class="ltv-fav-on" />
                  <span v-else class="ltv-muted">—</span>
                </template>
                <template v-else>
                  <span class="ltv-text">{{ cellValue(col, row) ?? '—' }}</span>
                </template>
              </slot>
            </td>
            <td v-if="hasActions" class="ltv-col-actions">
              <div class="ltv-actions-cell">
                <slot name="actions" :row="row" />
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.ltv {
  border: 1px solid var(--divider);
  border-radius: var(--radius-card);
  background: var(--bg-card);
  overflow: visible;
  min-width: 0;
}
.ltv-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 14px;
  border-bottom: 1px solid var(--divider);
  background: color-mix(in srgb, var(--bg-side) 55%, var(--bg-card));
  border-radius: var(--radius-card) var(--radius-card) 0 0;
}
.ltv-bar-left, .ltv-bar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ltv-count {
  font-size: 12px;
  color: var(--text-sub);
}
.ltv-chip {
  font-size: 11.5px;
  padding: 3px 9px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--divider));
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
}
.ltv-density {
  display: inline-flex;
  border: 1px solid var(--divider);
  border-radius: var(--radius-btn);
  overflow: hidden;
  background: var(--bg-main);
}
.ltv-density button {
  padding: 4px 9px;
  font-size: 11.5px;
  color: var(--text-sub);
  background: transparent;
  border: 0;
}
.ltv-density button[aria-pressed='true'] {
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
  font-weight: 500;
}
.ltv-col-wrap {
  position: relative;
}
.ltv-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border: 1px solid var(--divider);
  border-radius: var(--radius-btn);
  background: var(--bg-card);
  color: var(--text-main);
  font-size: 12px;
}
.ltv-btn:hover {
  background: var(--hover-surface);
}
.ltv-col-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 45;
  min-width: 196px;
  padding: 10px;
  border: 1px solid var(--divider);
  border-radius: 9px;
  background: var(--bg-elevated);
  box-shadow: var(--shadow-pop);
  display: grid;
  gap: 6px;
}
.ltv-col-menu__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--divider);
  font-size: 11.5px;
  color: var(--text-sub);
}
.ltv-reset {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--accent-ink, var(--accent));
  padding: 2px 4px;
}
.ltv-col-option {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text-main);
  cursor: pointer;
  padding: 3px 4px;
  border-radius: 5px;
}
.ltv-col-option:hover {
  background: var(--hover-surface);
}
.ltv-col-option input {
  accent-color: var(--accent);
}

.ltv-scroll {
  width: 100%;
  overflow-x: auto;
  border-radius: 0 0 var(--radius-card) var(--radius-card);
}
.ltv-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  color: var(--text-main);
  table-layout: auto;
}
.ltv-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--bg-side);
  border-bottom: 1px solid var(--divider);
  padding: 9px 12px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-sub);
  white-space: nowrap;
  text-align: left;
}
.ltv-th-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 0;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.ltv-th-btn:hover {
  color: var(--text-main);
}
.ltv-sort-idle {
  opacity: 0.4;
}
.ltv-sort-active {
  color: var(--accent-ink, var(--accent));
}
.ltv-table tbody td {
  padding: 10px 12px;
  border-bottom: 1px solid var(--divider);
  vertical-align: middle;
}
.ltv--compact .ltv-table tbody td {
  padding: 6px 12px;
  font-size: 12.5px;
}
.ltv-table tbody tr:last-child td {
  border-bottom: 0;
}
.ltv-row {
  cursor: pointer;
  transition: background var(--t-fast) ease;
}
.ltv-row:hover {
  background: var(--hover-surface);
}
.ltv-row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.ltv-row--selected {
  background: var(--active-surface);
}
.ltv-col-check {
  width: 38px;
  text-align: center !important;
}
.ltv-col-check input {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
}
.ltv-col-actions {
  width: 1%;
  white-space: nowrap;
  text-align: right !important;
}
.ltv-actions-cell {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  justify-content: flex-end;
}
.ltv-align-right {
  text-align: right !important;
}
.ltv-align-center {
  text-align: center !important;
}
.ltv-title-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  max-width: 340px;
}
.ltv-title-main {
  font-weight: 500;
  color: var(--text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ltv-title-sub {
  font-size: 11px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ltv--compact .ltv-title-sub {
  display: none;
}
.ltv-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 10px;
  font-size: 11px;
  white-space: nowrap;
  background: var(--hover-surface);
  color: var(--text-sub);
}
.ltv-tone-accent {
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
}
.ltv-tone-success {
  background: var(--success-bg);
  color: var(--success);
}
.ltv-tone-warning {
  background: color-mix(in srgb, var(--warning) 15%, transparent);
  color: var(--warning-ink, var(--warning));
}
.ltv-tone-danger {
  background: color-mix(in srgb, var(--danger) 15%, transparent);
  color: var(--danger);
}
.ltv-tone-muted {
  color: var(--text-faint);
}
.ltv-tags {
  display: flex;
  gap: 4px;
  flex-wrap: nowrap;
  overflow: hidden;
  max-width: 220px;
}
.ltv-tag {
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--hover-surface);
  color: var(--text-sub);
  white-space: nowrap;
}
.ltv-tag--more {
  color: var(--text-faint);
}
.ltv-rating {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-variant-numeric: tabular-nums;
  font-size: 12px;
  color: var(--text-main);
}
.ltv-rating-star, .ltv-fav-on {
  color: var(--warning-ink, var(--warning));
  fill: currentColor;
}
.ltv-num {
  font-variant-numeric: tabular-nums;
  font-size: 12px;
  color: var(--text-sub);
  white-space: nowrap;
}
.ltv-path {
  display: block;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  color: var(--text-faint);
}
.ltv-text {
  font-size: 12.5px;
  color: var(--text-sub);
  white-space: nowrap;
}
.ltv-muted {
  color: var(--text-faint);
}
.ltv-empty {
  text-align: center;
  padding: 40px 16px !important;
  color: var(--text-faint);
}

@media (max-width: 1080px) {
  .ltv-hide-narrow {
    display: none;
  }
  .ltv-title-cell {
    max-width: 220px;
  }
  .ltv-table thead th,
  .ltv-table tbody td {
    padding-left: 9px;
    padding-right: 9px;
  }
}
</style>
