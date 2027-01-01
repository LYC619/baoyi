
import { tr } from "../i18n/index.ts"
import { computed } from 'vue'
import type { MasteryLevel, SoftwareQuery } from '@/types'
import { useSettingsStore } from '@/stores/settings'
import { useSoftwareStore } from '@/stores/software'
import { MASTERY_META, MASTERY_ORDER } from '@/utils'

export const SORT_OPTIONS: Array<{ value: NonNullable<SoftwareQuery['sort']>; label: string }> = [
  { value: 'recent', get label() { return tr("最近使用") } },
  { value: 'count', get label() { return tr("使用最多") } },
  { value: 'name', get label() { return tr("名称") } },
  { value: 'added', get label() { return tr("最近添加") } }
]

export const MASTERY_OPTIONS = MASTERY_ORDER.map((value) => ({
  value,
  label: MASTERY_META[value].label
}))

export type SoftwareGroupMode = 'none' | 'category' | 'tag'

export function useFilter() {
  const store = useSoftwareStore()
  const settings = useSettingsStore()

  const viewMode = computed(() => settings.settings.view_mode)
  const groupMode = computed<SoftwareGroupMode>(() => {
    const mode = settings.settings.software_group_by
    if (mode === 'none' || mode === 'category' || mode === 'tag') return mode
    return settings.settings.group_by_category ? 'category' : 'none'
  })
  const groupByCategory = computed(() => groupMode.value === 'category')

  function setMastery(value: MasteryLevel | ''): void {
    store.mastery = store.mastery === value ? '' : value
    void store.load()
  }

  function setSort(value: NonNullable<SoftwareQuery['sort']>): void {
    store.sort = value
    void store.load()
  }

  async function setViewMode(value: 'grid' | 'list' | 'table'): Promise<void> {
    await settings.patch({ view_mode: value })
  }

  /** 分组只改排布，不改查询 —— 卡片还是那一批，不用重新 load */
  async function setGroupMode(mode: SoftwareGroupMode): Promise<void> {
    await settings.patch({
      software_group_by: mode,
      group_by_category: mode === 'category'
    })
  }

  async function toggleGroupByCategory(): Promise<void> {
    await setGroupMode(groupMode.value === 'category' ? 'none' : 'category')
  }

  const hasActiveFilter = computed(
    () =>
      Boolean(store.mastery) ||
      Boolean(store.keyword.trim()) ||
      store.portableOnly ||
      store.unusedOnly ||
      store.pendingOnly
  )

  function resetFilters(): void {
    store.mastery = ''
    store.keyword = ''
    store.portableOnly = false
    store.unusedOnly = false
    store.pendingOnly = false
    void store.load()
  }

  return {
    viewMode,
    setViewMode,
    groupMode,
    setGroupMode,
    groupByCategory,
    toggleGroupByCategory,
    setMastery,
    setSort,
    resetFilters,
    hasActiveFilter,
    sortOptions: SORT_OPTIONS,
    masteryOptions: MASTERY_OPTIONS
  }
}
