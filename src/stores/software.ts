import { tr } from '../i18n/index.ts'
import { defineStore } from 'pinia'
import { computed, reactive, ref } from 'vue'
import type {
  MasteryLevel,
  RemoveSoftwareResult,
  SidebarCounts,
  SoftwareItem,
  SoftwareQuery,
  VirtualGroup
} from '@/types'
import { useToast } from '@/composables/useToast'
import { createLatestGuard, errorMessage, plain } from '@/utils'
import { useSettingsStore } from './settings'
import { isMobilePackage } from '@/utils/software-package'

export type Selection = { kind: 'group' | 'category' | 'tag'; value: string }

const EMPTY_COUNTS: SidebarCounts = {
  all: 0,
  archived: 0,
  favorite: 0,
  recent: 0,
  unused: 0,
  pending: 0,
  pending_units: 0,
  pending_confirm: 0,
  portable: 0,
  categories: [],
  tags: []
}

export const useSoftwareStore = defineStore('software', () => {
  const items = ref<SoftwareItem[]>([])
  const counts = ref<SidebarCounts>({ ...EMPTY_COUNTS })
  const unavailableIds = ref<Set<string>>(new Set())
  const unavailableCount = computed(() => unavailableIds.value.size)
  const checkingAvailability = ref(false)
  const refreshingActivity = ref(false)
  const loading = ref(false)
  const loadedQuery = ref('')
  const queryKey = () => JSON.stringify([buildQuery(), selection.kind, selection.value])
  const queryPending = computed(() => loading.value || loadedQuery.value !== queryKey())

  const loadRounds = createLatestGuard()
  const countsRounds = createLatestGuard()
  const availabilityRounds = createLatestGuard()
  const { error: toastError } = useToast()

  const keyword = ref('')
  const mastery = ref<MasteryLevel | ''>('')
  const portableOnly = ref(false)
  const unusedOnly = ref(false)
  const pendingOnly = ref(false)
  const sort = ref<NonNullable<SoftwareQuery['sort']>>('recent')
  let sortBeforeRecent: NonNullable<SoftwareQuery['sort']> | null = null
  const selection = reactive<Selection>({ kind: 'group', value: 'all' })

  const activeKey = computed(() => `${selection.kind}:${selection.value}`)

  /** 还需要 AI 跑一遍的总量：待识别目录 + 待补全条目 */
  const todo = computed(() => counts.value.pending_units + counts.value.pending)

  const heading = computed(() => {
    if (selection.kind === 'category') return selection.value
    if (selection.kind === 'tag') return `# ${selection.value}`
    return (
      {
        all: tr('全部软件'),
        favorite: tr('已收藏'),
        recent: tr('最近使用'),
        unavailable: tr('路径已失效')
      }[selection.value as 'all' | 'favorite' | 'recent' | 'unavailable'] ?? tr('全部软件')
    )
  })

  function buildQuery(): SoftwareQuery {
    const settings = useSettingsStore()
    const q: SoftwareQuery = {
      keyword: keyword.value.trim() || undefined,
      mastery: mastery.value || undefined,
      portable: portableOnly.value || undefined,
      unused: unusedOnly.value || undefined,
      pending: pendingOnly.value || undefined,
      sort: sort.value,
      unused_days: settings.settings.unused_days
    }
    if (selection.kind === 'group') {
      if (selection.value === 'favorite') {
        q.group = 'all'
        q.favorite = true
      } else if (selection.value === 'recent') {
        q.group = 'all'
        q.recent = true
      } else {
        q.group = selection.value === 'unavailable' ? 'all' : (selection.value as VirtualGroup)
      }
    }
    if (selection.kind === 'category') q.category = selection.value
    if (selection.kind === 'tag') q.tag = selection.value
    return q
  }

  async function load(): Promise<void> {
    const round = loadRounds.begin()
    loading.value = true
    const query = buildQuery()
    const key = queryKey()
    const wantsUnavailable = selection.kind === 'group' && selection.value === 'unavailable'
    try {
      const next = await window.baoyi.software.list(query)
      if (loadRounds.isCurrent(round)) {
        items.value = wantsUnavailable ? next.filter((it) => unavailableIds.value.has(it.id)) : next
        loadedQuery.value = key
      }
    } catch (err) {
      if (loadRounds.isCurrent(round)) toastError(tr('读取列表失败：{p0}', { p0: errorMessage(err) }))
    } finally {
      if (loadRounds.isCurrent(round)) loading.value = false
    }
  }

  async function refreshCounts(): Promise<void> {
    const round = countsRounds.begin()
    try {
      const next = await window.baoyi.software.counts(useSettingsStore().settings.unused_days)
      if (countsRounds.isCurrent(round)) counts.value = next
    } catch (err) {
      if (countsRounds.isCurrent(round)) toastError(tr('读取统计失败：{p0}', { p0: errorMessage(err) }))
    }
  }

  async function checkAvailability(): Promise<string[]> {
    const round = availabilityRounds.begin()
    checkingAvailability.value = true
    try {
      const ids = await window.baoyi.software.checkAvailability()
      if (availabilityRounds.isCurrent(round)) {
        unavailableIds.value = new Set(ids)
        if (selection.kind === 'group' && selection.value === 'unavailable') {
          await load()
        }
      }
      return ids
    } catch {
      return []
    } finally {
      if (availabilityRounds.isCurrent(round)) checkingAvailability.value = false
    }
  }

  async function refreshActivity(force = false): Promise<{ updated: number; checked: number }> {
    if (refreshingActivity.value && !force) return { updated: 0, checked: 0 }
    refreshingActivity.value = true
    try {
      const result = await window.baoyi.software.refreshActivity(force)
      if (result.updated > 0) {
        await Promise.all([load(), refreshCounts()])
      }
      return result
    } catch {
      return { updated: 0, checked: 0 }
    } finally {
      refreshingActivity.value = false
    }
  }

  async function reload(): Promise<void> {
    await Promise.all([load(), refreshCounts()])
    void checkAvailability()
    void refreshActivity(false)
  }

  function select(next: Selection): void {
    const wasRecent = selection.kind === 'group' && selection.value === 'recent'
    const isRecent = next.kind === 'group' && next.value === 'recent'
    if (isRecent && !wasRecent) {
      if (sort.value !== 'recent') {
        sortBeforeRecent = sort.value
        sort.value = 'recent'
      } else {
        sortBeforeRecent = null
      }
    } else if (!isRecent && wasRecent && sortBeforeRecent) {
      if (sort.value === 'recent') sort.value = sortBeforeRecent
      sortBeforeRecent = null
    }
    Object.assign(selection, next)
    void load()
  }

  function togglePortable(): void {
    portableOnly.value = !portableOnly.value
    void load()
  }

  function toggleUnused(): void {
    unusedOnly.value = !unusedOnly.value
    void load()
  }

  function togglePending(): void {
    pendingOnly.value = !pendingOnly.value
    void load()
  }

  function clearExtraFilters(): void {
    mastery.value = ''
    portableOnly.value = false
    unusedOnly.value = false
    pendingOnly.value = false
    void load()
  }

  async function update(id: string, patch: Partial<SoftwareItem>): Promise<SoftwareItem | null> {
    const updated = await window.baoyi.software.update(id, plain(patch))
    if (updated) {
      const i = items.value.findIndex((x) => x.id === id)
      if (i >= 0) items.value[i] = updated
    }
    void refreshCounts()
    if (selection.kind === 'group' && selection.value === 'favorite' && patch.favorite === false) {
      items.value = items.value.filter((x) => x.id !== id)
    }
    if (patch.exe_path !== undefined) {
      void checkAvailability()
    }
    return updated
  }

  async function remove(id: string): Promise<RemoveSoftwareResult> {
    const result = await window.baoyi.software.remove(id)
    if (result.ok) {
      items.value = items.value.filter((x) => x.id !== id)
      if (unavailableIds.value.has(id)) {
        const next = new Set(unavailableIds.value)
        next.delete(id)
        unavailableIds.value = next
      }
    }
    void refreshCounts()
    return result
  }

  async function launch(id: string, launcherPath?: string): Promise<boolean> {
    const ok = await window.baoyi.software.launch(id, launcherPath)
    if (ok) {
      const item = items.value.find((x) => x.id === id)
      const activeUsage = Boolean(item && !isMobilePackage(launcherPath ?? item.exe_path))
      if (activeUsage && item) {
        item.last_used_at = Date.now()
        item.use_count += 1
      }
      void refreshCounts()
      if (
        activeUsage &&
        (unusedOnly.value ||
          (selection.kind === 'group' && selection.value === 'recent') ||
          sort.value === 'recent' ||
          sort.value === 'count')
      ) {
        void load()
      }
    } else {
      void checkAvailability()
    }
    return ok
  }

  async function addManual(files?: string[]): Promise<SoftwareItem[]> {
    const added = await window.baoyi.software.addManual(files)
    if (added.length > 0) await reload()
    return added
  }

  return {
    items,
    counts,
    unavailableIds,
    unavailableCount,
    checkingAvailability,
    refreshingActivity,
    loading,
    queryPending,
    keyword,
    mastery,
    portableOnly,
    unusedOnly,
    pendingOnly,
    sort,
    selection,
    activeKey,
    heading,
    todo,
    load,
    reload,
    refreshCounts,
    checkAvailability,
    refreshActivity,
    select,
    togglePortable,
    toggleUnused,
    togglePending,
    clearExtraFilters,
    update,
    remove,
    launch,
    addManual
  }
})
