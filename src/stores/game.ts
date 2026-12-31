import { tr } from '../i18n/index.ts'
import { defineStore } from 'pinia'
import { computed, reactive, ref } from 'vue'
import type { GameCounts, GameItem, GameQuery, PlayStatus, SaveStatus } from '@/types'
import { useToast } from '@/composables/useToast'
import { createLatestGuard, errorMessage, plain } from '@/utils'

/** 侧边栏一次只选一样东西：分组、平台、分类或标签；游玩状态与存档状态在主区组合筛选 */
export type GameSelection =
  | { kind: 'path'; value: 'unavailable' }
  | { kind: 'platform'; value: 'windows' | 'android' }
  | { kind: 'uncategorized'; value: 'uncategorized' }
  | { kind: 'group'; value: 'all' | 'favorite' | 'recent' }
  | { kind: 'category'; value: string }
  | { kind: 'tag'; value: string }

export const PLAY_STATUS_LABEL: Record<PlayStatus, string> = {
  get unplayed() { return tr('想玩') },
  get playing() { return tr('在玩') },
  get completed() { return tr('通关') },
  get shelved() { return tr('搁置') }
}

/**
 * 「未发现存档」而不是「无存档」：抱一只能说自己没找到，不能替用户断言游戏
 * 真的不存盘。差别落在用户会不会去手动补一条路径上。
 */
export const SAVE_STATUS_LABEL: Record<SaveStatus, string> = {
  get unbacked() { return tr('未备份') },
  get backed() { return tr('已备份') },
  get none() { return tr('未发现存档') }
}

const EMPTY_COUNTS: GameCounts = {
  all: 0,
  archived: 0,
  favorite: 0,
  recent: 0,
  status: { unplayed: 0, playing: 0, completed: 0, shelved: 0 },
  save: { unbacked: 0, backed: 0, none: 0 },
  categories: [],
  tags: []
}

export const useGameStore = defineStore('game', () => {
  const items = ref<GameItem[]>([])
  const unavailableCount = ref(0)
  const androidCount = ref(0)
  const windowsCount = ref(0)
  const counts = ref<GameCounts>({ ...EMPTY_COUNTS })
  const loading = ref(false)
  const loadedQuery = ref('')
  const queryPending = computed(() => loading.value || loadedQuery.value !== queryKey())

  const loadRounds = createLatestGuard()
  const countsRounds = createLatestGuard()
  const { error: toastError } = useToast()

  const keyword = ref('')
  const sort = ref<NonNullable<GameQuery['sort']>>('played')
  let sortBeforeRecent: NonNullable<GameQuery['sort']> | null = null
  const statusFilter = ref<PlayStatus | ''>('')
  const saveFilter = ref<SaveStatus | ''>('')
  const selection = reactive<GameSelection>({ kind: 'group', value: 'all' })

  const activeKey = computed(() => `${selection.kind}:${selection.value}`)

  const heading = computed(() => {
    if (selection.kind === 'path') return tr('路径不可用')
    if (selection.kind === 'platform') return selection.value === 'android' ? tr('安卓游戏') : tr('电脑游戏')
    if (selection.kind === 'uncategorized') return tr('未分类')
    if (selection.kind === 'category') return selection.value
    if (selection.kind === 'tag') return `# ${selection.value}`
    if (selection.value === 'favorite') return tr('已收藏')
    if (selection.value === 'recent') return tr('最近游玩')
    return tr('全部游戏')
  })

  function buildQuery(): GameQuery {
    const q: GameQuery = {
      keyword: keyword.value.trim() || undefined,
      sort: sort.value,
      status: statusFilter.value || undefined,
      save: saveFilter.value || undefined
    }
    if (selection.kind === 'uncategorized') q.uncategorized = true
    if (selection.kind === 'group') {
      q.group = 'all'
      if (selection.value === 'favorite') q.favorite = true
      if (selection.value === 'recent') q.recent = true
    }
    if (selection.kind === 'category') q.category = selection.value
    if (selection.kind === 'tag') q.tag = selection.value
    return q
  }

  const queryKey = () => JSON.stringify([buildQuery(), selection.kind, selection.value])

  async function load(): Promise<void> {
    const round = loadRounds.begin()
    loading.value = true
    const query = buildQuery()
    const selected = { ...selection }
    const key = queryKey()
    try {
      const next = await window.baoyi.game.list(query)
      if (loadRounds.isCurrent(round)) {
        items.value =
          selected.kind === 'path'
            ? next.filter((item) => item.path_state && item.path_state !== 'present')
            : selected.kind === 'platform'
              ? next.filter((item) => (selected.value === 'android' ? /\.apk$/i.test(item.path) : !/\.apk$/i.test(item.path)))
              : next
        loadedQuery.value = key
      }
    } catch (err) {
      if (loadRounds.isCurrent(round)) toastError(tr('读取游戏列表失败：{p0}', { p0: errorMessage(err) }))
    } finally {
      if (loadRounds.isCurrent(round)) loading.value = false
    }
  }

  async function refreshCounts(): Promise<void> {
    const round = countsRounds.begin()
    try {
      const [next, all] = await Promise.all([window.baoyi.game.counts(), window.baoyi.game.list({ group: 'all' })])
      if (countsRounds.isCurrent(round)) {
        unavailableCount.value = all.filter((item) => item.path_state && item.path_state !== 'present').length
        androidCount.value = all.filter((item) => /\.apk$/i.test(item.path)).length
        windowsCount.value = all.length - androidCount.value
        counts.value = next
      }
    } catch (err) {
      if (countsRounds.isCurrent(round)) toastError(tr('读取统计失败：{p0}', { p0: errorMessage(err) }))
    }
  }

  const staleSaves = ref(new Map<string, string[]>())
  const staleCount = computed(() => staleSaves.value.size)
  const staleChecked = ref(false)

  async function checkSavePaths(): Promise<void> {
    try {
      const alerts = await window.baoyi.game.checkSavePaths()
      staleSaves.value = new Map(alerts.map((a) => [a.id, a.missing]))
      staleChecked.value = true
    } catch (err) {
      console.warn(tr('存档路径检查失败'), errorMessage(err))
    }
  }

  function clearStale(id: string): void {
    if (!staleSaves.value.has(id)) return
    const next = new Map(staleSaves.value)
    next.delete(id)
    staleSaves.value = next
  }

  async function reload(): Promise<void> {
    await Promise.all([load(), refreshCounts(), checkSavePaths()])
  }

  function select(next: GameSelection): void {
    const wasRecent = selection.kind === 'group' && selection.value === 'recent'
    const isRecent = next.kind === 'group' && next.value === 'recent'
    if (isRecent && !wasRecent) {
      if (sort.value !== 'played') {
        sortBeforeRecent = sort.value
        sort.value = 'played'
      } else {
        sortBeforeRecent = null
      }
    } else if (!isRecent && wasRecent && sortBeforeRecent) {
      if (sort.value === 'played') sort.value = sortBeforeRecent
      sortBeforeRecent = null
    }
    Object.assign(selection, next)
    void load()
  }

  function setStatusFilter(next: PlayStatus | ''): void {
    if (next === '' && statusFilter.value === '') return
    statusFilter.value = statusFilter.value === next ? '' : next
    void load()
  }

  function setSaveFilter(next: SaveStatus | ''): void {
    if (next === '' && saveFilter.value === '') return
    saveFilter.value = saveFilter.value === next ? '' : next
    void load()
  }

  function clearExtraFilters(): void {
    statusFilter.value = ''
    saveFilter.value = ''
    void load()
  }

  async function update(id: string, patch: Partial<GameItem>): Promise<GameItem | null> {
    const updated = await window.baoyi.game.update(id, plain(patch))
    if (updated) {
      const i = items.value.findIndex((x) => x.id === id)
      if (i >= 0) items.value[i] = updated
    }
    void refreshCounts()
    if (selection.kind === 'group' && selection.value === 'favorite' && patch.favorite === false) {
      items.value = items.value.filter((x) => x.id !== id)
    }
    return updated
  }

  async function remove(id: string): Promise<void> {
    await window.baoyi.game.remove(id)
    items.value = items.value.filter((x) => x.id !== id)
    void refreshCounts()
  }

  return {
    unavailableCount,
    androidCount,
    windowsCount,
    items,
    counts,
    loading,
    queryPending,
    keyword,
    sort,
    statusFilter,
    saveFilter,
    selection,
    activeKey,
    heading,
    staleSaves,
    staleCount,
    staleChecked,
    load,
    reload,
    refreshCounts,
    checkSavePaths,
    clearStale,
    select,
    setStatusFilter,
    setSaveFilter,
    clearExtraFilters,
    update,
    remove
  }
})
