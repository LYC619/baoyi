<script setup lang="ts">
import { locale, tr } from '../../i18n/index.ts'
import { confirmDialog } from '@/composables/useDialog'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  ChevronRight,
  ClipboardCheck,
  FileBarChart,
  FolderSearch,
  FolderTree,
  Hash,
  LayoutGrid,
  Leaf,
  List,
  ListChecks,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Table2,
  Timer,
  Unlink
} from 'lucide-vue-next'
import CardGrid from '@/components/software/CardGrid.vue'
import LibraryBulkPanel from '@/components/library/LibraryBulkPanel.vue'
import LibraryTableView from '@/components/library/LibraryTableView.vue'
import LibraryToolbarMenu from '@/components/library/LibraryToolbarMenu.vue'
import { softwareTableColumns } from '@/components/library/library-table-columns'
import { sortTableRows } from '@/components/library/library-table-sort'
import { useLibrarySelection } from '@/composables/useLibrarySelection'
import { useLibraryView } from '@/composables/useLibraryView'
import ReportDialog from '@/components/identify/ReportDialog.vue'
import SearchBar from '@/components/software/SearchBar.vue'
import Sidebar from '@/components/software/Sidebar.vue'
import CardContextMenu, { type ContextMenuItem } from '@/components/ui/CardContextMenu.vue'
import PaginationBar from '@/components/ui/PaginationBar.vue'
import type { AIResult, IdentifyReport, SoftwareItem, SoftwareQuery } from '@/types'
import { useAI } from '@/composables/useAI'
import { useFilter, type SoftwareGroupMode } from '@/composables/useFilter'
import { recallScroll, rememberScroll } from '@/composables/useModules'
import { useScan } from '@/composables/useScan'
import { useFileDrop } from '@/composables/useFileDrop'
import DropZoneOverlay from '@/components/ui/DropZoneOverlay.vue'
import { SOFTWARE_EXTENSIONS, isMobilePackage } from '@/utils/software-package'
import { extractTagPrefixes, groupItemsByTag, normalizeTagList } from '@/utils/tags'
import { useToast } from '@/composables/useToast'
import { useCategoriesStore } from '@/stores/categories'
import { useSettingsStore } from '@/stores/settings'
import { useSoftwareStore } from '@/stores/software'
import { displayName, errorMessage } from '@/utils'
import { previewSoftwareCategoryChanges, categoryMoveConfirmation } from '@/utils/softwareCategory'

const router = useRouter()
const store = useSoftwareStore()
const settings = useSettingsStore()
const categories = useCategoriesStore()
const { toast, success, error } = useToast()
const {
  viewMode,
  setViewMode,
  groupMode,
  setGroupMode,
  setMastery,
  setSort,
  masteryOptions,
  sortOptions
} = useFilter()
const { tableDensity, tableHiddenColumns, tableSort } = useLibraryView('software')
const swTableColumns = computed(() => softwareTableColumns(settings.settings.title_lang, store.unavailableIds))
const ai = useAI()
const scan = useScan()
const bulkBusy = ref(false)
const selection = useLibrarySelection(() => store.items, () => bulkBusy.value)
const { selecting, selectedIds } = selection
const bulkTrigger = ref<HTMLButtonElement>()
watch(selecting, async (active) => {
  if (!active) {
    await nextTick()
    bulkTrigger.value?.focus()
  }
})
watch(() => store.activeKey, () => {
  if (content.value) content.value.scrollTop = 0
})

const ctxMenu = ref<InstanceType<typeof CardContextMenu>>()
const ctxItem = ref<SoftwareItem | null>(null)
const ctxMenuItems = computed<ContextMenuItem[]>(() => {
  const s = ctxItem.value
  if (!s) return []
  const sName = displayName(s, settings.settings.title_lang)
  const isMissing = store.unavailableIds.has(s.id)
  const catChoices = bulkCategories.value.slice(0, 7)
  return [
    ...(isMissing
      ? [
          {
            id: 'relocate',
            label: tr('重新定位路径'),
            onSelect: async () => {
              try {
                const updated = await window.baoyi.software.relocate(s.id, 'directory')
                if (updated) {
                  await store.reload()
                  success(tr('软件路径已更新'))
                }
              } catch (e) {
                error(errorMessage(e))
              }
            }
          }
        ]
      : [
          {
            id: 'launch',
            label: isMobilePackage(s.exe_path) ? tr('定位安装包') : tr('启动'),
            onSelect: () => launch(s.id)
          },
          {
            id: 'reveal',
            label: tr('打开所在文件夹'),
            onSelect: async () => {
              try {
                await window.baoyi.software.revealInFolder(s.id)
              } catch (e) {
                error(errorMessage(e))
              }
            }
          }
        ]),
    {
      id: 'detail',
      label: tr('查看详情'),
      onSelect: () => open(s.id)
    },
    {
      id: 'favorite',
      label: s.favorite ? tr('取消收藏') : tr('加入收藏'),
      separatorBefore: true,
      onSelect: async () => {
        try {
          await store.update(s.id, { favorite: !s.favorite })
          toast(s.favorite ? tr('已取消收藏') : tr('已加入收藏'))
        } catch (e) {
          error(errorMessage(e))
        }
      }
    },
    ...catChoices.map((cat, idx) => ({
      id: `cat:${cat}`,
      label: tr('分类：{p0}', { p0: cat }),
      checked: s.category === cat,
      separatorBefore: idx === 0,
      onSelect: async () => {
        if (s.category === cat) return
        try {
          const moves = await previewSoftwareCategoryChanges([s.id], cat)
          if (moves.length) {
            const ok = await confirmDialog({
              title: tr('同步整理目录分类'),
              message: categoryMoveConfirmation(moves),
              confirmText: tr('确认迁移')
            })
            if (!ok) return
            const p = moves[0].preview
            const res = await window.baoyi.organize.relocate(s.id, p.category, p.folder, p.from)
            if (!res.ok) throw new Error(res.message)
          } else {
            await store.update(s.id, { category: cat })
          }
          await store.reload()
          success(tr('已归入「{p0}」', { p0: cat }))
        } catch (e) {
          error(errorMessage(e))
        }
      }
    })),
    {
      id: 'remove',
      label: tr('从库里移除'),
      danger: true,
      separatorBefore: true,
      onSelect: async () => {
        const ok = await confirmDialog({
          title: tr('从软件库移除「{p0}」？', { p0: sName }),
          message: s.link_target
            ? tr('整理目录中的链接会一并清理，真实软件文件保留不动。')
            : tr('仅移除抱一中的库记录，不会删除本地软件文件。'),
          confirmText: tr('移除记录'),
          tone: 'danger'
        })
        if (!ok) return
        try {
          const res = await store.remove(s.id)
          if (!res.ok) error(res.message)
          else success(res.message)
        } catch (e) {
          error(errorMessage(e))
        }
      }
    }
  ]
})
function openCardContext(s: SoftwareItem, event: MouseEvent): void {
  ctxItem.value = s
  void nextTick(() => ctxMenu.value?.openAt(event))
}
const bulkItems = computed(() => store.items.map((item) => ({ id: item.id, name: item.name_zh || item.name_en || item.file_name })))
const bulkCategories = computed(() =>
  [...new Set([...categories.list.map((item) => item.name), ...store.items.map((item) => item.category)])].filter(Boolean)
)
const tagPoolNames = ref<string[]>([])
const bulkExistingTags = computed(() =>
  normalizeTagList([
    ...tagPoolNames.value,
    ...store.counts.tags.map((t) => t.name),
    ...store.items.flatMap((item) => item.tags)
  ])
)
const bulkSelectedTags = computed(() =>
  normalizeTagList(store.items.filter((item) => selectedIds.value.has(item.id)).flatMap((item) => item.tags))
)
async function loadTagPool(): Promise<void> {
  try {
    const list = await window.baoyi.tags.list('software')
    tagPoolNames.value = list.map((t) => t.name)
  } catch {
    /* ignore */
  }
}
const hasExtraFilters = computed(() => !!store.mastery || store.portableOnly || store.unusedOnly || store.pendingOnly)
const filtered = computed(
  () =>
    !!store.keyword.trim() ||
    hasExtraFilters.value ||
    store.selection.kind !== 'group' ||
    store.selection.value !== 'all'
)
function clearFilters() {
  store.keyword = ''
  store.mastery = ''
  store.portableOnly = false
  store.unusedOnly = false
  store.pendingOnly = false
  store.select({ kind: 'group', value: 'all' })
}
async function bulkCompleted(failedIds: string[]) {
  selectedIds.value = new Set(failedIds)
  await Promise.all([store.reload(), loadTagPool()])
}

const addMenuOpen = ref(false)
const addMenuRoot = ref<HTMLElement | null>(null)
const content = ref<HTMLElement | null>(null)
const report = ref<IdentifyReport | null>(null)
const reportOpen = ref(false)

const busy = computed(() => scan.running.value || ai.running.value || bulkBusy.value)
const busyText = computed(() => {
  if (scan.running.value) return scan.phaseLabel.value
  if (ai.running.value) {
    const p = ai.progress.value
    const base = p ? tr('AI 正在识别 {p0}/{p1}', { p0: p.processed, p1: p.total }) : tr('AI 正在识别')
    return ai.activity.value ? `${base} · ${ai.activity.value}` : base
  }
  return ''
})
const busyPercent = computed(() => (scan.running.value ? scan.percent.value : ai.percent.value))

onMounted(() => {
  void restoreList()
  void categories.load('software')
  void loadTagPool()
  document.addEventListener('pointerdown', onAddMenuOutside)
})
onBeforeUnmount(() => {
  if (content.value) rememberScroll('software', content.value.scrollTop)
  document.removeEventListener('pointerdown', onAddMenuOutside)
})

async function restoreList(): Promise<void> {
  await store.reload()
  await nextTick()
  if (content.value) content.value.scrollTop = recallScroll('software')
}

function onAddMenuOutside(event: PointerEvent): void {
  if (addMenuOpen.value && !addMenuRoot.value?.contains(event.target as Node)) {
    addMenuOpen.value = false
  }
}
function onAddMenuFocusOut(event: FocusEvent): void {
  if (addMenuOpen.value && event.relatedTarget && !addMenuRoot.value?.contains(event.relatedTarget as Node)) {
    addMenuOpen.value = false
  }
}
function onAddMenuKeydown(event: KeyboardEvent): void {
  if (addMenuOpen.value && event.key === 'Escape') {
    event.stopPropagation()
    event.preventDefault()
    addMenuOpen.value = false
    addMenuRoot.value?.querySelector<HTMLButtonElement>('button')?.focus()
  }
}

const page = ref(1)
const pageSize = ref(Number(localStorage.getItem('baoyi.software.pageSize')) || 60)
const tagGroupPrefix = ref('')
watch(pageSize, (v) => localStorage.setItem('baoyi.software.pageSize', String(v)))
watch(
  () => [
    store.activeKey,
    store.keyword,
    store.mastery,
    store.portableOnly,
    store.unusedOnly,
    store.pendingOnly,
    store.sort,
    groupMode.value,
    tagGroupPrefix.value,
    viewMode.value,
    tableSort.value?.key,
    tableSort.value?.dir
  ],
  () => {
    page.value = 1
  }
)
const sortedTableItems = computed(() => sortTableRows(store.items, swTableColumns.value, tableSort.value, locale.value))
const totalPages = computed(() => Math.max(1, Math.ceil(store.items.length / Math.max(1, pageSize.value))))
watch(totalPages, (max) => {
  if (page.value > max) page.value = max
})
const pagedItems = computed(() => store.items.slice((page.value - 1) * pageSize.value, page.value * pageSize.value))
const pagedTableItems = computed(() => sortedTableItems.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value))
function changePage(next: number) {
  page.value = next
  content.value?.scrollTo({ top: 0 })
}

const categoryBlocks = computed(() => {
  const byName = new Map<string, typeof store.items>()
  for (const item of store.items) {
    const key = item.category || '其他'
    if (!byName.has(key)) byName.set(key, [])
    byName.get(key)!.push(item)
  }

  const blocks: Array<{ name: string; items: typeof store.items }> = []
  for (const c of categories.list) {
    const items = byName.get(c.name)
    if (!items?.length) continue
    blocks.push({ name: c.name, items })
    byName.delete(c.name)
  }
  for (const [name, items] of byName) blocks.push({ name, items })
  return blocks
})

const availableTagPrefixes = computed(() => extractTagPrefixes(store.items.flatMap((item) => item.tags)))
watch(availableTagPrefixes, (prefixes) => {
  if (tagGroupPrefix.value && !prefixes.includes(tagGroupPrefix.value)) {
    tagGroupPrefix.value = ''
  }
})
const tagBlocks = computed(() => groupItemsByTag(store.items, tagGroupPrefix.value))

const refreshingStatus = ref(false)
async function refreshStatus(): Promise<void> {
  if (refreshingStatus.value) return
  refreshingStatus.value = true
  try {
    const [missing, activity] = await Promise.all([store.checkAvailability(), store.refreshActivity(true)])
    const parts: string[] = []
    if (activity.updated > 0) parts.push(tr('更新了 {p0} 个软件的外部使用时间', { p0: activity.updated }))
    if (missing.length > 0) parts.push(tr('发现 {p0} 个软件路径已失效', { p0: missing.length }))
    if (parts.length > 0) success(parts.join('，'))
    else toast(tr('检查完成：路径均正常，暂无新的外部启动记录'))
  } catch (err) {
    error(errorMessage(err))
  } finally {
    refreshingStatus.value = false
  }
}

function onGroupModeChange(mode: SoftwareGroupMode): void {
  void setGroupMode(mode)
}

function open(id: string): void {
  void router.push({ name: 'detail', params: { id } })
}

async function launch(id: string): Promise<void> {
  try {
    const ok = await store.launch(id)
    if (!ok) error(tr('启动失败，文件可能已被移动或删除'))
  } catch (err) {
    error(tr('启动失败：{p0}', { p0: errorMessage(err) }))
  }
}

async function rescan(): Promise<void> {
  const dirs = settings.settings.software_scan_dirs
  if (dirs.length === 0) {
    toast(tr('还没有配置扫描目录，先去设置里添加'))
    void router.push({ name: 'settings', query: { tab: 'scan' } })
    return
  }

  const result = await scan.run(dirs)
  await store.reload()

  if (result.pending === 0) {
    toast(tr('未发现新软件（共扫描到 {p0} 个程序，目录都已处理过）', { p0: result.found }))
    return
  }

  const ok = await confirmDialog({
    title: result.added > 0 ? tr('发现 {p0} 个新目录', { p0: result.added }) : tr('仍有待识别目录'),
    message: tr('当前共 {p0} 个目录等待识别，是否现在开始识别？', { p0: result.pending }),
    confirmText: tr('开始识别')
  })
  if (!ok) {
    toast(tr('已记录 {p0} 个待识别目录，随时可到设置里处理', { p0: result.pending }))
    return
  }
  await completeAi()
}

const softwareExtSet = new Set(SOFTWARE_EXTENSIONS.map((ext) => ext.toLowerCase()))
const { dragging: dropActive, dropHandlers } = useFileDrop(
  async (paths) => {
    if (busy.value) return
    try {
      const stats = await window.baoyi.app.statPaths(paths)
      const exeFiles: string[] = []
      const folders: string[] = []
      const unsupported: string[] = []
      for (const entry of stats) {
        if (entry.kind === 'directory') {
          folders.push(entry.path)
        } else if (entry.kind === 'file') {
          const m = /\.([a-z0-9]+)$/i.exec(entry.path)
          if (m && softwareExtSet.has(m[1].toLowerCase())) exeFiles.push(entry.path)
          else unsupported.push(entry.path.split(/[\\/]/).pop() || entry.path)
        } else if (entry.kind === 'symlink') {
          unsupported.push((entry.path.split(/[\\/]/).pop() || entry.path) + tr('（链接）'))
        }
      }
      if (unsupported.length > 0 && exeFiles.length === 0 && folders.length === 0) {
        toast(tr('软件库支持拖入可执行程序、安装包或解压后的软件文件夹'))
        return
      }
      if (exeFiles.length > 0) {
        const added = await store.addManual(exeFiles)
        if (added.length > 0) {
          success(tr('已添加 {p0} 个程序', { p0: added.length }))
          await completeAi(added.map((a) => a.id))
        }
      }
      if (folders.length > 0) {
        const result = await scan.run(folders, true)
        await store.reload()
        if (result.pending > 0) {
          const ok = await confirmDialog({
            title: result.added > 0 ? tr('发现 {p0} 个新目录', { p0: result.added }) : tr('仍有待识别目录'),
            message: tr('当前共 {p0} 个目录等待识别，是否现在开始识别？', { p0: result.pending }),
            confirmText: tr('开始识别')
          })
          if (ok) await completeAi()
        } else if (result.found === 0) {
          toast(tr('未在拖入的文件夹中发现可执行程序'))
        } else {
          toast(tr('已完成目录扫描（共检查 {p0} 个程序，此前均已收录）', { p0: result.found }))
        }
      }
    } catch (err) {
      error(errorMessage(err))
    }
  },
  { disabled: () => busy.value }
)

async function addManual(): Promise<void> {
  const added = await store.addManual()
  if (added.length === 0) return
  success(tr('已添加 {p0} 个程序', { p0: added.length }))
  await completeAi(added.map((a) => a.id))
}

async function completeAi(ids?: string[]): Promise<void> {
  if (!settings.settings.ai.enabled || !settings.settings.ai.api_key) {
    toast(tr('未配置 AI，可在设置里填写 API Key 后手动识别'))
    return
  }
  let result: AIResult
  try {
    result = await ai.complete(ids)
  } catch (err) {
    error(tr('识别没能跑起来：{p0}', { p0: errorMessage(err) }))
    return
  }
  await Promise.all([store.reload(), loadReport(result.report_id)])

  if (result.failed > 0) {
    error(tr('识别完成：{p0} 个成功，{p1} 个失败（可看报告）', { p0: result.registered, p1: result.failed }))
    return
  }
  if (result.registered === 0) return

  if (ids) {
    success(tr('已识别并更新 {p0} 个软件', { p0: result.registered }))
  } else {
    success(tr('识别出 {p0} 个软件，去确认面板过目后收录', { p0: result.registered }))
  }
}

async function loadReport(id: string): Promise<void> {
  report.value = id ? (await window.baoyi.logs.reports()).find((r) => r.id === id) ?? null : null
}

function onSortChange(e: Event): void {
  setSort((e.target as HTMLSelectElement).value as NonNullable<SoftwareQuery['sort']>)
}

const showGlobalSubbarCounts = computed(
  () => store.selection.kind === 'group' && store.selection.value === 'all' && !store.keyword.trim() && !store.mastery
)

const emptyHint = computed(() => {
  if (store.keyword.trim()) return { title: tr('没有匹配的结果'), desc: tr('换个关键词，或清空搜索') }
  if (hasExtraFilters.value) return { title: tr('当前筛选条件下暂无软件'), desc: tr('可放宽熟练度或属性筛选条件') }
  if (store.selection.kind === 'group' && store.selection.value === 'favorite') {
    return { title: tr('还没有收藏的软件'), desc: tr('在软件详情页顶栏或右键菜单中可以加入收藏') }
  }
  if (store.selection.kind === 'group' && store.selection.value === 'recent') {
    return { title: tr('暂无最近使用记录'), desc: tr('通过抱一启动软件或检测到外部使用后，这里会按时间顺序记录') }
  }
  if (store.selection.kind === 'group' && store.selection.value === 'unavailable') {
    return { title: tr('没有路径失效的软件'), desc: tr('当前收录的软件程序文件都找得到') }
  }
  if (store.counts.all === 0) {
    return { title: tr('还没有收录任何软件'), desc: tr('扫描一个目录，开始抱住那个「一」') }
  }
  return { title: tr('这里还没有内容'), desc: tr('换个分类看看') }
})
</script>

<template>
  <div class="home" v-on="dropHandlers" @keydown="selection.key">
    <DropZoneOverlay
      :active="dropActive"
      :title="$t('松开以加入软件库')"
      :hint="$t('支持直接拖入程序安装包（.exe / .msi / .apk 等）或软件文件夹')"
    />
    <Sidebar />

    <main class="home__main">
      <header class="toolbar">
        <div class="toolbar__title">
          <h1>{{ store.heading }}</h1>
          <span class="toolbar__count">{{ store.items.length }}</span>
        </div>

        <SearchBar class="toolbar__search" />

        <div class="toolbar__actions">
          <select class="select" :value="store.sort" :aria-label="$t('软件排序')" @change="onSortChange">
            <option v-for="o in sortOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>

          <LibraryToolbarMenu :label="$t('视图')">
            <div class="view-section">
              <span>{{ $t('展示样式') }}</span>
              <div class="view-seg">
                <button type="button" :aria-pressed="viewMode === 'grid'" @click="setViewMode('grid')">
                  <LayoutGrid :size="13" />{{ $t('网格') }}
                </button>
                <button type="button" :aria-pressed="viewMode === 'list'" @click="setViewMode('list')">
                  <List :size="13" />{{ $t('列表') }}
                </button>
                <button type="button" :aria-pressed="viewMode === 'table'" @click="setViewMode('table')">
                  <Table2 :size="13" />{{ $t('表格') }}
                </button>
              </div>
            </div>
            <div class="view-section">
              <span>{{ $t('分组方式') }}</span>
              <div class="view-seg">
                <button type="button" :aria-pressed="groupMode === 'none'" @click="onGroupModeChange('none')">
                  {{ $t('平铺') }}
                </button>
                <button type="button" :aria-pressed="groupMode === 'category'" @click="onGroupModeChange('category')">
                  {{ $t('按分类') }}
                </button>
                <button type="button" :aria-pressed="groupMode === 'tag'" @click="onGroupModeChange('tag')">
                  {{ $t('按标签') }}
                </button>
              </div>
            </div>
          </LibraryToolbarMenu>

          <button
            ref="bulkTrigger"
            v-if="!selecting"
            class="btn btn--ghost"
            :disabled="busy || !store.items.length || store.loading"
            @click="selection.toggleMode"
          >
            <ListChecks :size="15" />{{ $t('批量管理') }}
          </button>

          <button
            class="btn btn--ghost"
            :disabled="busy"
            :title="$t('按分类把软件归置到整理目录下，并支持查看整理历史与撤销')"
            @click="router.push({ name: 'organize' })"
          >
            <FolderTree :size="15" />{{ $t('目录整理') }}
          </button>

          <div ref="addMenuRoot" class="add" @focusout="onAddMenuFocusOut" @keydown="onAddMenuKeydown">
            <button
              type="button"
              class="btn btn--primary"
              :disabled="busy"
              :aria-expanded="addMenuOpen"
              aria-haspopup="menu"
              @click="addMenuOpen = !addMenuOpen"
            >
              <Plus :size="15" />{{ $t('新增') }}
            </button>
            <Transition name="fade">
              <div v-if="addMenuOpen" class="menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  :title="$t('扫描已配置的目录，发现新增软件后可进行 AI 识别')"
                  @click="addMenuOpen = false; rescan()"
                >
                  <FolderSearch :size="15" />{{ $t('重新扫描目录') }}
                </button>
                <button type="button" role="menuitem" @click="addMenuOpen = false; addManual()">
                  <Plus :size="15" />{{ $t('手动添加路径') }}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  :title="$t('检查失效程序路径，并从系统启动记录与运行进程刷新外部使用时间')"
                  :disabled="refreshingStatus"
                  @click="addMenuOpen = false; refreshStatus()"
                >
                  <RefreshCw :size="15" :class="{ spin: refreshingStatus }" />{{ $t('刷新运行状态与路径') }}
                </button>
              </div>
            </Transition>
          </div>
        </div>
      </header>

      <div class="subbar" role="region" :aria-label="$t('软件熟练度与状态筛选')">
        <div class="chips">
          <button
            v-for="opt in masteryOptions"
            :key="opt.value"
            type="button"
            class="chip"
            :class="{ on: store.mastery === opt.value }"
            :aria-pressed="store.mastery === opt.value"
            @click="setMastery(opt.value)"
          >
            {{ opt.label }}
          </button>
        </div>

        <span
          v-if="store.counts.portable > 0 || store.counts.unused > 0 || store.counts.pending > 0 || store.portableOnly || store.unusedOnly || store.pendingOnly"
          class="subbar__sep"
          aria-hidden="true"
        />

        <div class="chips">
          <button
            v-if="store.counts.portable > 0 || store.portableOnly"
            type="button"
            class="chip"
            :class="{ on: store.portableOnly }"
            :aria-pressed="store.portableOnly"
            @click="store.togglePortable()"
          >
            <Leaf :size="12" />{{ $t('绿色软件') }}<small v-if="showGlobalSubbarCounts && !store.unusedOnly && !store.pendingOnly">{{ store.counts.portable }}</small>
          </button>
          <button
            v-if="store.counts.unused > 0 || store.unusedOnly"
            type="button"
            class="chip"
            :class="{ on: store.unusedOnly, 'chip--warn': store.counts.unused > 0 && !store.unusedOnly }"
            :aria-pressed="store.unusedOnly"
            @click="store.toggleUnused()"
          >
            <Timer :size="12" />{{ $t('长期未用') }}<small v-if="showGlobalSubbarCounts && !store.portableOnly && !store.pendingOnly">{{ store.counts.unused }}</small>
          </button>
          <button
            v-if="store.counts.pending > 0 || store.pendingOnly"
            type="button"
            class="chip"
            :class="{ on: store.pendingOnly }"
            :aria-pressed="store.pendingOnly"
            @click="store.togglePending()"
          >
            <Sparkles :size="12" />{{ $t('待识别') }}<small v-if="showGlobalSubbarCounts && !store.portableOnly && !store.unusedOnly">{{ store.counts.pending }}</small>
          </button>
        </div>

        <div class="subbar__right">
          <button v-if="hasExtraFilters" type="button" class="filter-clear" @click="store.clearExtraFilters()">
            {{ $t('重置筛选') }}
          </button>
          <button v-if="store.todo > 0" class="btn btn--ghost" :disabled="busy" @click="completeAi()">
            <Sparkles :size="14" />{{ $t('识别 {p0} 项', { p0: store.todo }) }}
          </button>
          <button
            class="btn btn--subtle btn--toggle"
            :disabled="refreshingStatus"
            :title="$t('刷新外部启动时间与失效路径检查')"
            :aria-label="$t('刷新外部启动时间与失效路径检查')"
            @click="refreshStatus"
          >
            <RefreshCw :size="14" :class="{ spin: refreshingStatus }" />
          </button>
        </div>
      </div>

      <div v-if="groupMode === 'tag' && availableTagPrefixes.length > 0" class="tag-dimbar">
        <span class="tag-dimbar__label">{{ $t('分组维度') }}</span>
        <button type="button" class="chip" :class="{ on: tagGroupPrefix === '' }" @click="tagGroupPrefix = ''">
          {{ $t('全部标签') }}
        </button>
        <button
          v-for="prefix in availableTagPrefixes"
          :key="prefix"
          type="button"
          class="chip"
          :class="{ on: tagGroupPrefix === prefix }"
          @click="tagGroupPrefix = prefix"
        >
          {{ prefix }}/
        </button>
      </div>

      <LibraryBulkPanel
        v-if="selecting"
        kind="software"
        :pending="store.queryPending"
        :items="bulkItems"
        :ids="[...selectedIds]"
        :categories="bulkCategories"
        :existing-tags="bulkExistingTags"
        :selected-tags="bulkSelectedTags"
        @all="selection.selectAll"
        @clear="selection.clear"
        @close="selection.toggleMode"
        @busy="bulkBusy = $event"
        @completed="bulkCompleted"
        @refresh="store.reload"
      />

      <Transition name="fade">
        <div v-if="scan.running.value || ai.running.value" class="progress">
          <div class="progress__bar"><i :style="{ width: `${busyPercent}%` }" /></div>
          <span class="progress__text truncate">{{ busyText }}</span>
          <button type="button" class="btn btn--subtle" @click="scan.running.value ? scan.cancel() : ai.cancel()">
            {{ $t('停止') }}
          </button>
        </div>
      </Transition>

      <button
        v-if="store.counts.pending_confirm > 0"
        class="notice notice--action"
        @click="router.push({ name: 'confirm' })"
      >
        <ClipboardCheck :size="15" />
        <span>{{ $t('有 {p0} 个新识别的软件待确认，点这里过目后收录。', { p0: store.counts.pending_confirm }) }}</span>
        <ChevronRight :size="15" class="notice__go" />
      </button>

      <button v-if="report" class="notice notice--action" @click="reportOpen = true">
        <FileBarChart :size="15" />
        <span>{{
          $t('本轮识别报告：处理 {p0} 个目录，成功 {p1}、 跳过 {p2}、失败 {p3}。点这里看详情。', {
            p0: report.processed,
            p1: report.registered,
            p2: report.skipped,
            p3: report.failed
          })
        }}</span>
        <ChevronRight :size="15" class="notice__go" />
      </button>

      <button
        v-if="store.unavailableCount > 0 && !(store.selection.kind === 'group' && store.selection.value === 'unavailable')"
        class="notice notice--warn-action"
        @click="store.select({ kind: 'group', value: 'unavailable' })"
      >
        <Unlink :size="15" />
        <span>{{ $t('检测到 {p0} 个软件的程序路径已失效（可能已卸载或移动），点击查看并确认。', { p0: store.unavailableCount }) }}</span>
        <ChevronRight :size="15" class="notice__go" />
      </button>

      <div v-if="store.selection.kind === 'group' && store.selection.value === 'unavailable' && store.items.length > 0" class="notice notice--with-btn">
        <Unlink :size="15" />
        <span>{{
          $t('以下 {p0} 个软件找不到主程序文件，可能已经卸载、改名或移动到其他位置。可右键重新定位、移除，或点击批量管理统一清理。', {
            p0: store.items.length
          })
        }}</span>
        <button type="button" class="btn btn--subtle" :disabled="refreshingStatus" @click="refreshStatus">
          {{ $t('重新检查') }}
        </button>
      </div>

      <div v-if="store.unusedOnly && store.items.length > 0" class="notice">
        <Timer :size="15" />
        <span>{{
          $t('以下 {p0} 个软件超过 {p1} 天没有动静了 —— 抱一没记到启动，它们目录里的配置文件也没被改过。留不留，值得再看一眼。', {
            p0: store.items.length,
            p1: settings.settings.unused_days
          })
        }}</span>
      </div>

      <div
        v-if="store.keyword.trim() && (store.selection.kind !== 'group' || store.selection.value !== 'all')"
        class="kw-hint"
        role="status"
      >
        <span>{{ $t('当前同时按关键词「{p0}」过滤', { p0: store.keyword.trim() }) }}</span>
        <button type="button" class="btn btn--subtle" @click="store.keyword = ''; store.load()">
          {{ $t('清空关键词') }}
        </button>
      </div>

      <section ref="content" class="home__content">
        <template v-if="store.items.length > 0">
          <template v-if="viewMode === 'table'">
            <LibraryTableView
              v-model:density="tableDensity"
              v-model:hidden-columns="tableHiddenColumns"
              v-model:sort="tableSort"
              :items="pagedTableItems"
              :total-count="sortedTableItems.length"
              external-sort
              :columns="swTableColumns"
              :selecting="selecting"
              :selected-ids="selectedIds"
              :disabled="bulkBusy || store.queryPending"
              :caption="$t('软件表格视图')"
              has-actions
              @row-click="(row) => open(row.id)"
              @row-contextmenu="openCardContext"
              @toggle-select="selection.toggle"
              @toggle-select-all="selectedIds.size === store.items.length ? selection.clear() : selection.selectAll()"
            >
              <template #actions="{ row }">
                <button
                  type="button"
                  class="btn btn--subtle"
                  :disabled="store.unavailableIds.has(row.id)"
                  :title="$t('启动软件')"
                  :aria-label="$t('启动软件')"
                  @click.stop="launch(row.id)"
                >
                  <Play :size="13" />
                </button>
              </template>
            </LibraryTableView>
            <PaginationBar
              :total="store.items.length"
              :page="page"
              :page-size="pageSize"
              @update:page="changePage"
              @update:page-size="pageSize = $event"
            />
          </template>
          <template v-else-if="groupMode === 'category'">
            <section v-for="block in categoryBlocks" :key="block.name" class="block">
              <h2 class="block__head">
                <component :is="categories.iconComponent(block.name)" :size="15" />
                <span>{{ block.name }}</span>
                <span class="block__n">{{ block.items.length }}</span>
              </h2>
              <CardGrid
                :items="block.items"
                :view="viewMode === 'list' ? 'list' : 'grid'"
                :unused-days="settings.settings.unused_days"
                :selectable="selecting"
                :selected-ids="selectedIds"
                :unavailable-ids="store.unavailableIds"
                :locked="bulkBusy || store.queryPending"
                @select="selection.toggle"
                @open="open"
                @launch="launch"
                @context="openCardContext"
              />
            </section>
          </template>

          <template v-else-if="groupMode === 'tag'">
            <section v-for="block in tagBlocks" :key="block.key" class="block">
              <h2 class="block__head">
                <Hash :size="15" />
                <span v-if="block.ungrouped">
                  {{ tagGroupPrefix ? $t('未设「{p0}」标签', { p0: tagGroupPrefix }) : $t('未加标签') }}
                </span>
                <span v-else-if="block.parent && !tagGroupPrefix" class="block__nested">
                  <span class="block__parent">{{ block.parent }}</span>
                  <span class="block__sep">/</span>
                  <span>{{ block.child }}</span>
                </span>
                <span v-else>{{ block.label }}</span>
                <span class="block__n">{{ block.items.length }}</span>
              </h2>
              <CardGrid
                :items="block.items"
                :view="viewMode === 'list' ? 'list' : 'grid'"
                :unused-days="settings.settings.unused_days"
                :selectable="selecting"
                :selected-ids="selectedIds"
                :unavailable-ids="store.unavailableIds"
                :locked="bulkBusy || store.queryPending"
                @select="selection.toggle"
                @open="open"
                @launch="launch"
                @context="openCardContext"
              />
            </section>
          </template>

          <CardGrid
            v-else
            :items="pagedItems"
            :view="viewMode === 'list' ? 'list' : 'grid'"
            :unused-days="settings.settings.unused_days"
            :selectable="selecting"
            :selected-ids="selectedIds"
            :unavailable-ids="store.unavailableIds"
            :locked="bulkBusy || store.queryPending"
            @select="selection.toggle"
            @open="open"
            @launch="launch"
            @context="openCardContext"
          />
          <PaginationBar
            v-if="viewMode !== 'table' && groupMode === 'none'"
            :total="store.items.length"
            :page="page"
            :page-size="pageSize"
            @update:page="changePage"
            @update:page-size="pageSize = $event"
          />
        </template>
        <div v-else-if="!store.loading" class="empty">
          <h2>{{ emptyHint.title }}</h2>
          <p>{{ emptyHint.desc }}</p>
          <button v-if="filtered" class="btn btn--ghost" @click="clearFilters">{{ $t('清空筛选') }}</button>
        </div>
      </section>
    </main>

    <CardContextMenu ref="ctxMenu" :label="$t('软件卡片操作')" :items="ctxMenuItems" />
    <ReportDialog v-if="report && reportOpen" :report="report" @close="reportOpen = false" />
  </div>
</template>

<style scoped>
.kw-hint {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 0 24px 10px;
  padding: 6px 12px;
  border-radius: var(--radius-input);
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
  font-size: 12px;
}
.home {
  display: flex;
  height: 100%;
  min-height: 0;
}
.home__main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.toolbar {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 14px;
  padding: 16px 24px 10px;
}
.toolbar__title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 90px;
}
.toolbar__title h1 {
  font-size: var(--fs-title);
  font-weight: 500;
  white-space: nowrap;
}
.toolbar__count {
  font-size: var(--fs-tag);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.toolbar__search {
  flex: 1 1 200px;
  min-width: 180px;
  max-width: 420px;
}
.toolbar__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
.view-section {
  padding: 8px;
  display: grid;
  gap: 8px;
  font-size: 11px;
  color: var(--text-faint);
}
.view-seg {
  display: flex;
  background: var(--hover-surface);
  padding: 2px;
  border-radius: 7px;
  gap: 2px;
}
.view-seg button {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 5px 8px;
  border-radius: 5px;
  color: var(--text-sub);
  white-space: nowrap;
}
.view-seg [aria-pressed='true'] {
  background: var(--bg-card);
  color: var(--text-main);
  box-shadow: var(--shadow-card);
}
.add {
  position: relative;
}
.menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 20;
  min-width: 168px;
  padding: 4px;
  border-radius: var(--radius-input);
  background: var(--bg-elevated);
  border: 1px solid var(--divider);
  box-shadow: var(--shadow-pop);
}
.menu button {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border-radius: 6px;
  color: var(--text-sub);
  white-space: nowrap;
}
.menu button:hover {
  background: var(--hover-surface);
  color: var(--text-main);
}
.subbar {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 10px;
  padding: 2px 24px 12px;
}
.subbar__sep {
  width: 1px;
  height: 16px;
  background: var(--divider);
}
.chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 25px;
  padding: 0 9px;
  border-radius: 999px;
  font-size: 11.5px;
  color: var(--text-sub);
  background: var(--bg-card);
  border: 1px solid var(--divider);
  transition: background var(--t-fast) ease, color var(--t-fast) ease, border-color var(--t-fast) ease;
}
.chip:hover {
  color: var(--text-main);
  background: var(--hover-surface);
}
.chip.on {
  background: var(--active-surface);
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  color: var(--accent-ink, var(--accent));
}
.chip--warn {
  color: var(--warning-ink, var(--warning));
}
.chip small {
  font-size: 10px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.chip.on small {
  color: var(--accent-ink, var(--accent));
}
.subbar__right {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
.filter-clear {
  font-size: 11.5px;
  color: var(--text-sub);
  padding: 2px 6px;
  border-radius: 4px;
}
.filter-clear:hover {
  color: var(--text-main);
  background: var(--hover-surface);
}
.select {
  height: 28px;
  padding: 0 6px;
  border-radius: var(--radius-tag);
  background: var(--bg-card);
  color: var(--text-sub);
  border: 1px solid var(--divider);
  font-size: var(--fs-tag);
  outline: none;
}
.btn--toggle {
  width: 28px;
  height: 26px;
  padding: 0;
}
.tag-dimbar {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0 24px 10px;
}
.tag-dimbar__label {
  font-size: var(--fs-tag);
  color: var(--text-faint);
  margin-right: 2px;
}
.block__nested {
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
}
.block__parent {
  color: var(--text-faint);
  font-weight: 400;
}
.block__sep {
  color: var(--text-faint);
  opacity: 0.6;
}
.spin {
  animation: spin 900ms linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.block {
  margin-bottom: 22px;
}
.block__head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  padding-bottom: 7px;
  border-bottom: 1px solid var(--divider);
  font-size: var(--fs-body);
  font-weight: 500;
  color: var(--text-sub);
}
.block__n {
  font-size: var(--fs-tag);
  font-weight: 400;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.progress {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 0 24px 12px;
  padding: 10px 14px;
  border-radius: var(--radius-input);
  background: var(--bg-card);
  border: 1px solid var(--card-border);
}
.progress__bar {
  flex: 1;
  height: 4px;
  border-radius: 2px;
  background: var(--hover-surface);
  overflow: hidden;
}
.progress__bar i {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 200ms ease;
}
.progress__text {
  flex: none;
  max-width: 46%;
  font-size: var(--fs-tag);
  color: var(--text-sub);
}
.notice {
  flex: none;
  display: flex;
  align-items: center;
  gap: 9px;
  margin: 0 24px 12px;
  padding: 10px 14px;
  border-radius: var(--radius-input);
  background: var(--warning-bg);
  color: var(--warning-ink, var(--warning));
  font-size: var(--fs-body);
}
.notice--action {
  width: calc(100% - 48px);
  text-align: left;
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
  transition: filter var(--t-fast) ease;
}
.notice--action:hover {
  filter: brightness(1.2);
}
.notice--warn-action {
  width: calc(100% - 48px);
  text-align: left;
  background: var(--warning-bg);
  color: var(--warning-ink, var(--warning));
  transition: filter var(--t-fast) ease;
}
.notice--warn-action:hover {
  filter: brightness(1.12);
}
.notice--with-btn span,
.notice--warn-action span,
.notice--action span {
  flex: 1;
  min-width: 0;
}
.notice__go {
  flex: none;
}
.home__content {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 24px 28px;
}
.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 100%;
  min-height: 280px;
  text-align: center;
}
.empty h2 {
  font-family: var(--font-display);
  font-size: 17px;
  font-weight: 400;
  color: var(--text-sub);
}
.empty p {
  font-size: var(--fs-body);
  color: var(--text-faint);
}
</style>
