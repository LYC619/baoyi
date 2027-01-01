<script setup lang="ts">
import { locale, tr } from "../../i18n/index.ts"

import { errorMessage } from '@/utils'
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import {
  BookOpen,
  Plus,
  FolderSearch,
  List,
  Grid2X2,
  PanelRightClose,
  PanelRightOpen,
  FileText,
  Search,
  SlidersHorizontal,
  ChevronDown,
  FolderPlus,
  Table2,
} from 'lucide-vue-next'
import { useDocumentsStore } from '@/stores/documents'
import { useSettingsStore } from '@/stores/settings'
import { useToast } from '@/composables/useToast'
import { useLibraryView } from '@/composables/useLibraryView'
import LibraryTableView from '@/components/library/LibraryTableView.vue'
import { documentTableColumns } from '@/components/library/library-table-columns'
import { sortTableRows } from '@/components/library/library-table-sort'
import { workspace } from '@/utils/workspace-api'
import {
  type DocumentItem,
  type DocumentScan,
  type DocumentAnnotation,
  type DocumentSubmodule,
  type DocumentCustomGroup,
} from '@/types/workspace'
import DocumentRemove from '@/components/workspace/DocumentRemove.vue'
import DocumentDetails from '@/components/workspace/DocumentDetails.vue'
import DocumentBulk from '@/components/workspace/DocumentBulk.vue'
import DocumentAssistant from '@/components/workspace/DocumentAssistant.vue'
import DocumentGroupCard from '@/components/workspace/DocumentGroupCard.vue'
import DocumentGroupModal from '@/components/workspace/DocumentGroupModal.vue'
import DocumentTagDialog from '@/components/workspace/DocumentTagDialog.vue'
import DocumentRowItem from '@/components/workspace/DocumentRowItem.vue'
import DocumentImportDialog from '@/components/workspace/DocumentImportDialog.vue'
import DocumentExcerptsView from '@/components/workspace/DocumentExcerptsView.vue'
import DocumentSettings from '@/components/workspace/DocumentSettings.vue'
import RecycleBin from '@/components/workspace/RecycleBin.vue'
import BaseDialog from '@/components/ui/BaseDialog.vue'
import PaginationBar from '@/components/ui/PaginationBar.vue'
import CardContextMenu, { type ContextMenuItem } from '@/components/ui/CardContextMenu.vue'
import { useFileDrop } from '@/composables/useFileDrop'
import DropZoneOverlay from '@/components/ui/DropZoneOverlay.vue'
import DocumentSidebar from '@/components/workspace/DocumentSidebar.vue'
import { confirmDialog, promptDialog } from '@/composables/useDialog'
import {
  documentSections,
  tagCounts,
  projectCounts,
} from '@/utils/document-library-view'
import {
  pauseDocumentCovers,
  resumeDocumentCovers,
  invalidateDocumentCovers,
} from '@/composables/useDocumentCovers'
import '@/styles/workspace.css'

const store = useDocumentsStore()
const settingsStore = useSettingsStore()
const router = useRouter()
const toast = useToast()
const { tableDensity, tableHiddenColumns, tableSort } = useLibraryView('document')
const docCols = computed(() => documentTableColumns())
const details = ref(false)
const menu = ref<'' | 'import' | 'display'>('')
const bulk = ref(false)
const checked = ref<string[]>([])
const removing = ref(false)
const busy = ref(false)
const error = ref('')
const main = ref<HTMLElement>()
const searchInput = ref<HTMLInputElement>()

const preview = ref<(DocumentScan & { token: string; categoryId: string }) | null>(null)
const annotations = ref<DocumentAnnotation[]>([])
const backlinks = ref<Awaited<ReturnType<typeof workspace.links.backlinks>>>([])
const insightImportMessage = ref('')
const current = computed(() => store.items.find((i) => i.id === store.selected))
const currentTitle = computed(() => (store.submodule === 'reading' ? tr("阅读") : tr("资料")))

const allSearch = computed(() => store.searchAll && !!store.search.trim())
const moduleRows = computed(() => store.items.filter((i) => allSearch.value || i.submodule === store.submodule))
const sources = computed(() => [...new Set(moduleRows.value.map((i) => i.sourceDir).filter(Boolean))] as string[])
const baseRows = computed(() =>
  moduleRows.value.filter((i) => {
    if (!allSearch.value && store.type && i.type !== store.type) return false
    if (!allSearch.value && store.customGroupId && i.customGroupId !== store.customGroupId) return false
    if (store.favorite && !i.favorite) return false
    if (store.sourceDir && i.sourceDir !== store.sourceDir) return false
    const query = store.search.trim().toLowerCase()
    return !query || [i.name, i.author, i.counterpart, i.notes, ...i.tags].join(' ').toLowerCase().includes(query)
  })
)
const tags = computed(() => tagCounts(baseRows.value))
const rows = computed(() =>
  baseRows.value
    .filter(
      (i) =>
        (!store.tag || i.tags.includes(store.tag)) &&
        (!store.state || (i.submodule === 'reading' && i.readable && i.readState === store.state))
    )
    .sort((a, b) => store.sort === 'name' ? a.name.localeCompare(b.name, 'zh') : store.sort === 'read' ? (b.lastReadAt - a.lastReadAt || b.updatedAt - a.updatedAt) : b.updatedAt - a.updatedAt)
)
const counts = computed(() => projectCounts(store.projectReferences))
const atHome = computed(
  () =>
    !store.type &&
    !store.tag &&
    !store.state &&
    !store.search.trim() &&
    !store.customGroupId &&
    !store.favorite &&
    !store.sourceDir
)
const activeGroupId = ref('')
const creatingGroup = ref(false)
const shelfMode = ref<'all' | 'groups'>('all')
const categoryTagDialog = ref(false)
const showingExcerpts = ref(false)
const organizeDialog = ref(false)
const recycleDialog = ref(false)
const recycleCount = ref(0)
const excerptCount = ref(0)

async function refreshSidebarCounts() {
  try {
    const [recycled, allAnns] = await Promise.all([
      workspace.recycle.list(),
      workspace.documents.allAnnotations(),
    ])
    recycleCount.value = recycled.length
    excerptCount.value = allAnns.length
  } catch {
    // best-effort
  }
}
const docCtx = ref<InstanceType<typeof CardContextMenu>>()
const ctxItem = ref<DocumentItem | null>(null)
const contextGroups = computed(() => {
  const item = ctxItem.value
  return item ? store.customGroups.filter((g) =>
    g.submodule === item.submodule && (!g.categoryId || g.categoryId === item.type)
  ) : []
})
const docCtxItems = computed<ContextMenuItem[]>(() => {
  const item = ctxItem.value
  if (!item) return []
  return [
    ...(item.available ? [{ id: 'open', label: item.submodule === 'reading' ? tr('立即阅读') : tr('查看文件'), onSelect: () => open(item) }] : []),
    { id: 'detail', label: tr('查看详情'), onSelect: () => showDetails(item.id) },
    {
      id: 'favorite',
      label: item.favorite ? tr('取消收藏') : tr('收藏'),
      onSelect: () => void run(async () => {
        await workspace.documents.update(item.id, { favorite: !item.favorite })
        await store.refresh()
      })
    },
    ...(item.available
      ? [
          {
            id: 'external',
            label: tr('用系统程序打开'),
            separatorBefore: true,
            onSelect: () => void run(() => workspace.documents.open(item.id))
          },
          {
            id: 'reveal',
            label: tr('打开所在文件夹'),
            onSelect: () => void run(() => workspace.documents.reveal(item.id))
          }
        ]
      : []),
    ...contextGroups.value.map((g, idx) => ({
      id: `group:${g.id}`,
      label: tr('归入：{p0}', { p0: g.name }),
      checked: item.customGroupId === g.id,
      separatorBefore: idx === 0,
      onSelect: () => void assignItemToGroup(item, g.id)
    })),
    ...(item.customGroupId
      ? [{ id: 'group:none', label: tr('移出当前分组'), onSelect: () => void assignItemToGroup(item, '') }]
      : []),
    {
      id: 'group:new',
      label: tr('新建分组并归入…'),
      separatorBefore: !contextGroups.value.length && !item.customGroupId,
      onSelect: () => void promptCreateGroupForItem(item)
    },
    {
      id: 'remove',
      label: tr('移除资料索引…'),
      danger: true,
      separatorBefore: true,
      onSelect: () => {
        store.selected = item.id
        removing.value = true
      }
    }
  ]
})

watch([activeGroupId, creatingGroup], () => { error.value = '' })

const currentCategoryName = computed(() => store.categories.find((c) => c.id === store.type)?.name || '')
const activeGroup = computed(() => store.customGroups.find((g) => g.id === activeGroupId.value) || null)
const activeGroupItems = computed(() =>
  moduleRows.value.filter((i) => i.customGroupId === activeGroupId.value)
)

function openGroup(groupId: string) {
  activeGroupId.value = groupId
}

function exitGroup() {
  activeGroupId.value = ''
}

function toggleGroupView(groupId: string) {
  activeGroupId.value = activeGroupId.value === groupId ? '' : groupId
}

function openItemContextMenu(event: MouseEvent, item: DocumentItem) {
  if (bulk.value) return
  ctxItem.value = item
  docCtx.value?.openAt(event)
}

async function assignItemToGroup(item: DocumentItem, groupId: string) {
  ctxItem.value = null
  await run(async () => {
    await workspace.documents.update(item.id, { customGroupId: groupId })
    await store.refresh()
    if (groupId) {
      const gName = store.customGroups.find((g) => g.id === groupId)?.name || ''
      toast.success(tr('已归入分组「{p0}」', { p0: gName }))
    } else {
      toast.success(tr('已移出分组'))
    }
  })
}

async function promptCreateGroupForItem(item: DocumentItem) {
  ctxItem.value = null
  const name = await promptDialog({
    title: tr('新建分组并归入'),
    placeholder: tr('请输入新分组名称'),
    confirmText: tr('创建并归入'),
  })
  if (!name || !name.trim()) return
  await run(async () => {
    const created = await store.saveCustomGroup({
      submodule: item.submodule || store.submodule,
      categoryId: allSearch.value ? undefined : store.type || undefined,
      name: name.trim(),
      itemIds: [item.id],
    })
    toast.success(tr('已创建分组「{p0}」', { p0: created.name }))
  })
}

async function addMembersToActiveGroup(itemIds: string[]) {
  if (!activeGroupId.value || !itemIds.length) return false
  const targetGroupId = activeGroupId.value
  return run(async () => {
    await workspace.documents.addGroupMembers(targetGroupId, itemIds)
    await store.refresh()
    toast.success(tr('已加入 {p0} 本到分组', { p0: itemIds.length }))
  })
}

async function createGroupWithMembers(payload: { name: string; itemIds: string[] }) {
  await run(async () => {
    const created = await store.saveCustomGroup({
      submodule: store.submodule,
      categoryId: store.type || undefined,
      name: payload.name.trim(),
      itemIds: payload.itemIds,
    })
    creatingGroup.value = false
    toast.success(tr('已创建分组「{p0}」', { p0: created.name }))
  })
}

async function renameGroup(group: DocumentCustomGroup) {
  const newName = await promptDialog({
    title: tr('重命名分组'),
    defaultValue: group.name,
    placeholder: tr('请输入分组名称'),
    confirmText: tr('保存'),
  })
  if (!newName || !newName.trim() || newName.trim() === group.name) return
  await run(async () => {
    await store.saveCustomGroup({
      id: group.id,
      submodule: group.submodule,
      categoryId: group.categoryId,
      name: newName.trim(),
      sortOrder: group.sortOrder,
    })
    await store.refresh()
  })
}

async function dissolveGroup(group: DocumentCustomGroup) {
  const ok = await confirmDialog({
    title: tr('解散分组「{p0}」', {p0: group.name}),
    message: tr("解散后，组内 {p0} 份资料将保留在原分类中，不会删除本地文件。", {p0: (activeGroupItems.value.length)}),
    confirmText: tr('解散分组'),
    tone: 'danger',
  })
  if (!ok) return
  await run(async () => {
    await store.removeCustomGroup(group.id)
    activeGroupId.value = ''
    await store.refresh()
  })
}

function toggleItemSelection(id: string) {
  checked.value = checked.value.includes(id)
    ? checked.value.filter((x) => x !== id)
    : [...checked.value, id]
}

function toggleGroupSelection(groupItems: DocumentItem[]) {
  const ids = groupItems.map((i) => i.id)
  const allChecked = ids.every((id) => checked.value.includes(id))
  checked.value = allChecked
    ? checked.value.filter((id) => !ids.includes(id))
    : [...new Set([...checked.value, ...ids])]
}

type ShelfEntry =
  | { key: string; isGroup: true; group: DocumentCustomGroup; items: DocumentItem[] }
  | { key: string; isGroup: false; item: DocumentItem }

const hasNarrowFilter = computed(() =>
  Boolean(store.search.trim() || store.tag || store.state || store.favorite || store.sourceDir)
)

function entryActivityAt(entry: ShelfEntry): number {
  if (entry.isGroup) {
    if (!entry.items.length) return entry.group.createdAt || 0
    return Math.max(
      ...entry.items.map((i) =>
        store.sort === 'read' ? (i.lastReadAt || i.updatedAt) : Math.max(i.lastReadAt || 0, i.updatedAt)
      )
    )
  }
  return store.sort === 'read'
    ? (entry.item.lastReadAt || entry.item.updatedAt)
    : Math.max(entry.item.lastReadAt || 0, entry.item.updatedAt)
}

function buildMixedEntries(sourceItems: DocumentItem[]): ShelfEntry[] {
  const entries: ShelfEntry[] = []
  const validGroupIds = new Set(sidebarGroups.value.map((g) => g.id))

  for (const group of sidebarGroups.value) {
    const fullItems = rows.value.filter((i) => i.customGroupId === group.id)
    if (hasNarrowFilter.value && fullItems.length === 0) continue
    entries.push({ key: 'group:' + group.id, isGroup: true, group, items: fullItems })
  }

  for (const item of sourceItems) {
    if (!item.customGroupId || !validGroupIds.has(item.customGroupId)) {
      entries.push({ key: 'item:' + item.id, isGroup: false, item })
    }
  }

  if (store.sort === 'name') {
    entries.sort((a, b) =>
      (a.isGroup ? a.group.name : a.item.name).localeCompare(b.isGroup ? b.group.name : b.item.name, 'zh')
    )
  } else {
    entries.sort((a, b) => entryActivityAt(b) - entryActivityAt(a))
  }
  return entries
}

/** 阅读模式统一平铺书架（单书卡与 2x2 分组卡同层陈列，无旧式折叠分段） */
const readingFlatEntries = computed<ShelfEntry[]>(() =>
  bulk.value
    ? rows.value.map((item) => ({ key: 'item:' + item.id, isGroup: false, item }))
    : buildMixedEntries(rows.value)
)

function getSectionEntries(section: (typeof sections.value)[number]): ShelfEntry[] {
  if (store.groupBy !== 'none') {
    return section.items.map((item) => ({ key: 'item:' + item.id, isGroup: false, item }))
  }
  return buildMixedEntries(section.items)
}

const hiddenDocSubmodules = computed<DocumentSubmodule[]>(() =>
  settingsStore.settings.hide_hentai ? (settingsStore.settings.privacy_rules?.document_submodules ?? []) : []
)
const hiddenDocCategoryIds = computed(() =>
  new Set(settingsStore.settings.hide_hentai ? (settingsStore.settings.privacy_rules?.document_category_ids ?? []) : [])
)
const hiddenDocGroupIds = computed(() =>
  new Set(settingsStore.settings.hide_hentai ? (settingsStore.settings.privacy_rules?.document_group_ids ?? []) : [])
)
const visibleCurrentCategories = computed(() =>
  store.currentCategories.filter((c) => !hiddenDocCategoryIds.value.has(c.id))
)
watch(hiddenDocSubmodules, (hidden) => {
  if (hidden.includes(store.submodule)) {
    const fallback = (['reading', 'archive'] as const).find((s) => !hidden.includes(s))
    if (fallback) store.submodule = fallback
  }
}, { immediate: true })
watch(hiddenDocCategoryIds, (hidden) => {
  if (store.type && hidden.has(store.type)) store.type = ''
})
watch(hiddenDocGroupIds, (hidden) => {
  if (activeGroupId.value && hidden.has(activeGroupId.value)) activeGroupId.value = ''
})

const sidebarGroups = computed(() =>
  store.customGroups.filter((g) => {
    if (hiddenDocGroupIds.value.has(g.id)) return false
    if (g.submodule !== store.submodule) return false
    if (store.type && g.categoryId && g.categoryId !== store.type) return false
    return true
  })
)

const sections = computed(() => {
  const names = new Map(store.customGroups.map((g) => [g.id, g.name]))
  const shelfSections = documentSections(rows.value, store.groupBy, names, '')
  if (!shelfSections.length && store.groupBy === 'none' && !hasNarrowFilter.value && sidebarGroups.value.length) {
    shelfSections.push({ key: 'none:all', title: '', items: [] })
  }
  return shelfSections
})

function sectionKey(key: string) {
  return store.groupBy + ':' + key
}
function dismissMenu(event: MouseEvent) {
  if (!(event.target as Element).closest('.toolbar-menu')) menu.value = ''
}
watch(rows, (value) => {
  const visible = new Set(value.map((i) => i.id))
  checked.value = checked.value.filter((id) => visible.has(id))
})

const page = ref(1)
const pageSize = ref(Number(localStorage.getItem('baoyi.document.pageSize')) || 60)
watch(pageSize, (v) => localStorage.setItem('baoyi.document.pageSize', String(v)))
watch(() => [store.submodule, store.type, store.tag, store.search, store.favorite, store.state, store.sourceDir, store.sort, shelfMode.value, store.view, tableSort.value?.key, tableSort.value?.dir], () => { page.value = 1 })
const sortedTableRows = computed(() => sortTableRows(rows.value, docCols.value, tableSort.value, locale.value))
const activeTotalPages = computed(() =>
  Math.max(1, Math.ceil((store.view === 'table' ? sortedTableRows.value.length : readingFlatEntries.value.length) / Math.max(1, pageSize.value)))
)
watch(activeTotalPages, (max) => { if (page.value > max) page.value = max })
const pagedReadingEntries = computed(() =>
  readingFlatEntries.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value)
)
const pagedTableRows = computed(() =>
  sortedTableRows.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value)
)
function changePage(next: number) {
  page.value = next
  main.value?.scrollTo({ top: 0 })
}

const detailTrigger = ref<HTMLButtonElement>()
const assistant = ref<InstanceType<typeof DocumentAssistant>>()

function showDetails(id?: string) {
  if (id) store.selected = id
  assistant.value?.close(false)
  details.value = true
}

function closeDetails() {
  details.value = false
  detailTrigger.value?.focus()
}

function assistantOpened() {
  menu.value = ''
  details.value = false
}

function switchSubmodule(target: DocumentSubmodule) {
  showingExcerpts.value = false
  checked.value = []
  details.value = false
  menu.value = ''
  ctxItem.value = null
  shelfMode.value = 'all'
  creatingGroup.value = false
  activeGroupId.value = ''
  const currentScroll = main.value?.scrollTop || 0
  store.switchSubmodule(target, currentScroll)
  nextTick(() => {
    if (main.value) main.value.scrollTop = store.getSavedScroll(target)
  })
}

let revision = 0
async function detail() {
  const run = ++revision
  annotations.value = []
  backlinks.value = []
  if (!current.value) return
  try {
    const [a, b] = await Promise.all([
      workspace.documents.annotations(current.value.id),
      workspace.links.backlinks(current.value.id),
    ])
    if (run === revision) {
      annotations.value = a
      backlinks.value = b
    }
  } catch (e) {
    if (run === revision) error.value = errorMessage(e)
  }
}

watch(
  () => current.value?.id,
  () => void detail()
)

const unsubscribe = workspace.onChanged(() => {
  void detail()
  void refreshSidebarCounts()
  invalidateDocumentCovers()
})

function onDocumentSearchEscape() {
  if (store.search) store.search = ''
  searchInput.value?.blur()
}

onMounted(async () => {
  resumeDocumentCovers()
  void refreshSidebarCounts()
  await store.refresh()
  await nextTick()
  if (main.value) main.value.scrollTop = store.getSavedScroll(store.submodule)
})

onBeforeUnmount(() => {
  revision++
  unsubscribe()
  void pauseDocumentCovers()
  if (main.value) store.saveCurrentMemory(main.value.scrollTop)
})

async function run(fn: () => Promise<unknown>) {
  if (busy.value) return false
  busy.value = true
  error.value = ''
  try {
    await fn()
    return true
  } catch (e) {
    error.value = errorMessage(e)
    return false
  } finally {
    busy.value = false
  }
}

async function scan(directory: boolean) {
  await run(async () => {
    menu.value = ''
    preview.value = await workspace.documents.prepareImport(directory, store.type)
  })
}

async function onImported(payload: { insightStatus: string; errors: string[] }) {
  preview.value = null
  await store.refresh()
  if (payload.errors.length) error.value = payload.errors.join('\n')
  insightImportMessage.value = payload.insightStatus
}

async function open(item: DocumentItem) {
  await pauseDocumentCovers()
  await router.push({
    path: '/document/' + item.id,
    query: { from: '/document' },
  })
}

function remove() {
  if (current.value) removing.value = true
}

function removed() {
  store.selected = ''
  void store.refresh()
}

const { dragging: dropActive, dropHandlers } = useFileDrop((paths) => {
  if (busy.value) return
  void run(async () => {
    const result = await workspace.documents.prepareImport(false, store.type, paths)
    if (result) preview.value = result
  })
}, { disabled: () => busy.value || !!preview.value })

function ownerPath(b: (typeof backlinks.value)[number]) {
  return b.ownerType === 'project'
    ? `/project/${b.ownerId}`
    : `/project/${b.projectId}?event=${b.ownerId}`
}
</script>

<template>
  <main class="ws ws-layout document-home" v-on="dropHandlers" @click="dismissMenu" @keydown.esc="menu = ''">
    <DropZoneOverlay :active="dropActive" :title="$t('松开以导入到{p0}', {p0: currentTitle})" :hint="$t('支持拖入 PDF、EPUB、TXT、Markdown、Word 文档或整个资料文件夹')" />
    <DocumentSidebar
      :submodule="store.submodule"
      :hidden-submodules="hiddenDocSubmodules"
      :favorite="store.favorite"
      :favorite-count="moduleRows.filter((i) => i.favorite).length"
      :showing-excerpts="showingExcerpts"
      :showing-groups-only="shelfMode === 'groups'"
      :excerpt-count="excerptCount"
      :recycle-count="recycleCount"
      :current-categories="visibleCurrentCategories"
      :items="store.items"
      :selected-type="store.type"
      :sidebar-groups="sidebarGroups"
      :active-group-id="activeGroupId"
      :current-category-name="currentCategoryName"
      :base-rows-count="baseRows.length"
      :tags="tags"
      :selected-tag="store.tag"
      :selected-state="store.state"
      @switch-submodule="switchSubmodule"
      @toggle-favorite="showingExcerpts = false; shelfMode = 'all'; store.favorite = !store.favorite"
      @open-excerpts="showingExcerpts = !showingExcerpts"
      @toggle-groups-view="showingExcerpts = false; shelfMode = shelfMode === 'groups' ? 'all' : 'groups'"
      @create-group="showingExcerpts = false; creatingGroup = true"
      @open-organize="organizeDialog = true"
      @open-recycle="recycleDialog = true"
      @select-category="(id) => { showingExcerpts = false; shelfMode = 'all'; store.favorite = false; store.type = id; store.customGroupId = ''; activeGroupId = '' }"
      @toggle-group="(id) => { showingExcerpts = false; toggleGroupView(id) }"
      @manage-tags="categoryTagDialog = true"
      @clear-tag="showingExcerpts = false; shelfMode = 'all'; store.tag = ''; store.state = ''"
      @toggle-tag="(t) => { showingExcerpts = false; shelfMode = 'all'; store.tag = store.tag === t ? '' : t }"
    />

    <section ref="main" class="ws-main">
      <DocumentExcerptsView
        v-if="showingExcerpts"
        @close="showingExcerpts = false"
        @count="excerptCount = $event"
      />
      <template v-else>
      <header class="document-compact-header">
        <div class="header-left">
          <h1>
            {{ currentTitle }}
          </h1>
        </div>

        <div class="header-search">
          <Search :size="16" class="search-icon" />
          <input
            ref="searchInput"
            v-model="store.search"
            type="search"
            :aria-label="$t('搜索资料')"
            :placeholder="store.searchAll ? $t('搜索全库标题、作者或标签…') : $t('搜索当前{p0}…', {p0: currentTitle})"
            @keydown.esc.prevent="onDocumentSearchEscape"
          />
          <kbd v-if="!store.search" class="header-search__kbd">Ctrl K</kbd>
          <button
            type="button"
            class="scope-toggle"
            :class="{ active: store.searchAll }"
            :title="store.searchAll ? $t('当前：全库搜索（点击仅搜{p0}）', {p0: currentTitle}) : $t('当前：仅搜{p0}（点击切换全库）', {p0: currentTitle})"
            @click="store.searchAll = !store.searchAll"
          >
            {{ store.searchAll ? $t('全库') : $t('当前') }}
          </button>
        </div>

        <p v-if="insightImportMessage" class="ws-muted" role="status">{{ insightImportMessage }}</p>
        <div class="header-controls">
          <div class="ws-tabs view-switcher">
            <button type="button" :class="{ active: store.view === 'list' }" :aria-label="$t('列表视图')" @click="store.view = 'list'">
              <List :size="16" />
            </button>
            <button type="button" :class="{ active: store.view === 'grid' }" :aria-label="$t('网格视图')" @click="store.view = 'grid'">
              <Grid2X2 :size="16" />
            </button>
            <button type="button" :class="{ active: store.view === 'table' }" :aria-label="$t('表格视图')" @click="store.view = 'table'">
              <Table2 :size="16" />
            </button>
          </div>

          <div class="toolbar-menu" @keydown.esc.stop="menu = ''">
            <button
              type="button"
              class="ws-icon"
              :aria-label="$t('显示选项')"
              :aria-expanded="menu === 'display'"
              @click="menu = menu === 'display' ? '' : 'display'"
            >
              <SlidersHorizontal :size="17" />
            </button>
            <div v-if="menu === 'display'" class="toolbar-popover">
              <label>{{ $t("来源目录") }}<select v-model="store.sourceDir" :aria-label="$t('筛选来源目录')">
                  <option value="">{{ $t("全部来源") }}</option>
                  <option v-for="source in sources" :key="source" :value="source">{{ source }}</option>
                </select>
              </label>
              <label>{{ $t("排序") }}<select v-model="store.sort" :aria-label="$t('资料排序')">
                  <option value="updated">{{ $t("最近更新") }}</option>
                  <option value="read">{{ $t("最近阅读") }}</option>
                  <option value="name">{{ $t("按名称") }}</option>
                </select>
              </label>
              <label v-if="store.submodule !== 'reading'">{{ $t("分组") }}<select v-model="store.groupBy" :aria-label="$t('资料分组')">
                  <option value="none">{{ $t("不分组") }}</option>
                  <option value="category">{{ $t("按分类") }}</option>
                  <option value="source">{{ $t("按来源目录") }}</option>
                  <option value="custom">{{ $t("按自定义分组") }}</option>
                  <option value="tag">{{ $t("按标签") }}</option>
                </select>
              </label>
              <label>{{ $t("卡片大小") }}<input v-model.number="store.cardSize" :aria-label="$t('卡片大小')" type="range" min="150" max="260" step="10" />
              </label>
            </div>
          </div>

          <div class="toolbar-menu" @keydown.esc.stop="menu = ''">
            <button
              type="button"
              class="ws-button primary"
              :aria-label="$t('导入资料')"
              :aria-expanded="menu === 'import'"
              :disabled="busy"
              @click="assistant?.close(false); menu = menu === 'import' ? '' : 'import'"
            >
              <Plus :size="15" />{{ $t("导入") }}<ChevronDown :size="13" />
            </button>
            <div v-if="menu === 'import'" class="toolbar-popover import-options">
              <button type="button" class="ws-button" @click="scan(false)"><Plus :size="15" />{{ $t("选择文件") }}</button>
              <button type="button" class="ws-button" @click="scan(true)"><FolderSearch :size="15" />{{ $t("扫描文件夹") }}</button>
            </div>
          </div>

          <button type="button" class="ws-button" :class="{ active: bulk }" @click="bulk = !bulk; checked = []; menu = ''">
            {{ bulk ? $t('完成') : $t('批量管理') }}
          </button>

          <DocumentAssistant
            ref="assistant"
            :context="{ documentIds: store.selected ? [store.selected] : [] }"
            @opened="assistantOpened"
          />

          <button
            ref="detailTrigger"
            type="button"
            class="ws-icon"
            :aria-label="details ? $t('收起资料详情') : $t('展开资料详情')"
            :aria-expanded="details"
            @click="details ? closeDetails() : showDetails()"
          >
            <PanelRightClose v-if="details" :size="20" />
            <PanelRightOpen v-else :size="20" />
          </button>
        </div>
      </header>

      <div v-if="store.type || store.favorite || store.sourceDir || store.tag || store.search.trim() || shelfMode === 'groups'" class="active-filter-strip">
        <span v-if="shelfMode === 'groups'" class="ws-badge">{{ $t('仅看分组') }}</span>
        <span v-if="store.type" class="ws-badge">{{ currentCategoryName }}</span>
        <span v-if="store.favorite" class="ws-badge">{{ $t("仅看收藏") }}</span>
        <span v-if="store.tag" class="ws-badge">{{ $t("标签：{p0}", {p0: (store.tag)}) }}</span>
        <span v-if="store.sourceDir" class="ws-badge">{{ $t("目录筛选") }}</span>
        <span class="ws-muted filter-count">{{ $t('共 {p0} 项', { p0: shelfMode === 'groups' ? sidebarGroups.length : rows.length }) }}</span>
        <button type="button" class="ws-button ghost small" @click="store.resetFilters(); shelfMode = 'all'; activeGroupId = ''">{{ $t("显示全部{p0}", {p0: (currentTitle)}) }}</button>
      </div>
      <p v-if="error || store.error" class="ws-error" role="alert">
        {{ error || store.error }}
      </p>

      <div v-if="bulk" class="ws-toolbar bulk-selection">
        <label>
          <input
            type="checkbox"
            :aria-label="$t('全选当前资料')"
            :checked="rows.length > 0 && rows.every((i) => checked.includes(i.id))"
            @change="checked = ($event.target as HTMLInputElement).checked ? rows.map((i) => i.id) : []"
          />{{ $t("全选当前结果") }}</label>
        <span>{{ $t("已选 {p0} 份", {p0: (checked.length)}) }}</span>
      </div>
      <DocumentBulk
        v-if="bulk && checked.length"
        :items="store.items.filter((i) => checked.includes(i.id))"
        :categories="store.categories"
        :groups="store.customGroups"
        :available-tags="tags.map((t) => t.name)"
        @failure="error = $event"
        @updated="store.refresh"
        @removed="checked = []; store.refresh()"
      />

      <!-- 专属「分组」页签视图 -->
      <template v-if="shelfMode === 'groups'">
        <div v-if="sidebarGroups.length" class="document-section">
          <div
            class="document-list"
            :class="{ 'document-grid': store.view === 'grid' }"
            :style="{ '--card-size': store.cardSize + 'px' }"
          >
            <DocumentGroupCard
              v-for="group in sidebarGroups"
              :key="group.id"
              :group="group"
              :items="rows.filter((i) => i.customGroupId === group.id)"
              :view="store.view === 'grid' ? 'grid' : 'list'"
              :category-name="store.categories.find((c) => c.id === group.categoryId)?.name"
              :submodule="store.submodule"
              :bulk="bulk"
              :checked="rows.filter((i) => i.customGroupId === group.id).length > 0 && rows.filter((i) => i.customGroupId === group.id).every((i) => checked.includes(i.id))"
              @open="openGroup(group.id)"
              @open-item="open"
              @toggle-check="toggleGroupSelection(rows.filter((i) => i.customGroupId === group.id))"
            />
          </div>
        </div>
        <div v-else class="ws-empty">
          <FolderPlus :size="36" />
          <h2>{{ store.submodule === 'reading' ? $t('还没有创建书架分组') : $t('还没有创建资料分组') }}</h2>
          <p>{{ store.submodule === 'reading' ? $t('把同一作者、同一题材或正在追读的小说收进一个分组，书架更清爽。') : $t('把同一主题、同一年度或关联项目的资料收进一个分组，查找更省心。') }}</p>
          <button type="button" class="ws-button primary" @click="creatingGroup = true">
            {{ $t('新建第一个分组') }}
          </button>
        </div>
      </template>

      <template v-else>
        <div v-if="!rows.length && !( !hasNarrowFilter && sidebarGroups.length )" class="ws-empty">
          <BookOpen v-if="store.submodule === 'reading'" :size="36" />
          <FileText v-else :size="36" />
          <h2>
            {{
              !atHome && moduleRows.length
                ? $t('没有匹配的内容')
                : store.submodule === 'reading'
                  ? $t('从一本好书开始')
                  : $t('留存一份重要资料')
            }}
          </h2>
          <p>
            {{
              !atHome && moduleRows.length
                ? (store.submodule === 'reading' ? $t('尝试调整搜索词或筛选条件，查看书架中的其他藏书。') : $t('尝试调整搜索词或筛选条件，查看其他资料记录。'))
                : store.submodule === 'reading'
                  ? $t('导入小说、书籍或论文。断网也能随时翻阅，书签与笔记永久留存。')
                  : $t('导入证书、证件或档案文件。快速检索、预览与关联项目记录。')
            }}
          </p>
          <button
            v-if="!atHome && moduleRows.length"
            type="button"
            class="ws-button primary"
            @click="store.resetFilters(); activeGroupId = ''"
          >{{ $t('清空筛选') }}</button>
          <button v-else type="button" class="ws-button primary" :disabled="busy" @click="scan(false)">{{ $t("选择导入文件") }}</button>
        </div>

        <template v-if="store.view === 'table' && rows.length">
          <LibraryTableView
            v-model:density="tableDensity"
            v-model:hidden-columns="tableHiddenColumns"
            v-model:sort="tableSort"
            :items="pagedTableRows"
            :total-count="sortedTableRows.length"
            external-sort
            :columns="docCols"
            :selecting="bulk"
            :selected-ids="checked"
            :disabled="busy"
            :caption="$t('资料表格视图')"
            has-actions
            @row-click="(row) => showDetails(row.id)"
            @row-contextmenu="(row, ev) => openItemContextMenu(ev, row)"
            @toggle-select="toggleItemSelection"
            @toggle-select-all="checked = rows.every((i) => checked.includes(i.id)) ? [] : rows.map((i) => i.id)"
          >
            <template #actions="{ row }">
              <button
                type="button"
                class="ws-icon"
                :disabled="!row.available"
                :title="row.submodule === 'reading' ? $t('立即阅读') : $t('查看文件')"
                :aria-label="row.submodule === 'reading' ? $t('立即阅读') : $t('查看文件')"
                @click.stop="open(row)"
              >
                <BookOpen v-if="row.submodule === 'reading'" :size="15" />
                <FileText v-else :size="15" />
              </button>
            </template>
          </LibraryTableView>
          <PaginationBar
            :total="rows.length"
            :page="page"
            :page-size="pageSize"
            @update:page="changePage"
            @update:page-size="pageSize = $event"
          />
        </template>

        <!-- 阅读模式：纯正番茄小说单层平铺书架（不再保留旧式折叠分段与独立最近在读外框） -->
        <template v-else-if="store.submodule === 'reading' && readingFlatEntries.length">
        <div
          class="document-list document-section"
          :class="{ 'document-grid': store.view === 'grid' }"
          :style="{ '--card-size': store.cardSize + 'px' }"
        >
          <template v-for="entry in pagedReadingEntries" :key="entry.key">
            <DocumentGroupCard
              v-if="entry.isGroup"
              :group="entry.group"
              :items="entry.items"
              :view="store.view === 'grid' ? 'grid' : 'list'"
              :category-name="store.categories.find((c) => c.id === entry.group.categoryId)?.name"
              :submodule="store.submodule"
              :bulk="bulk"
              :checked="entry.items.length > 0 && entry.items.every((i) => checked.includes(i.id))"
              @open="openGroup(entry.group.id)"
              @open-item="open"
              @toggle-check="toggleGroupSelection(entry.items)"
            />
            <DocumentRowItem
              v-else
              :item="entry.item"
              :selected="store.selected === entry.item.id"
              :view="store.view === 'grid' ? 'grid' : 'list'"
              :bulk="bulk"
              :checked="checked.includes(entry.item.id)"
              :all-search="allSearch"
              :project-count="counts.get(entry.item.id)"
              :custom-groups="store.customGroups"
              show-group-badge
              @toggle-check="toggleItemSelection(entry.item.id)"
              @select="showDetails"
              @open="open"
              @context-menu="openItemContextMenu"
            />
          </template>
        </div>
        <PaginationBar :total="readingFlatEntries.length" :page="page" :page-size="pageSize" @update:page="changePage" @update:page-size="pageSize = $event" />
        </template>

        <!-- 资料档案模式：保留可选分类分段 -->
        <template v-else-if="store.submodule !== 'reading'">
          <section
            v-for="section in sections"
            :key="section.key"
            class="document-section"
          >
            <button
              v-if="section.title"
              type="button"
              class="document-section-heading"
              :aria-expanded="!store.collapsed.includes(sectionKey(section.key))"
              @click="store.toggleSection(sectionKey(section.key))"
            >
              <ChevronDown :size="15" :class="{ collapsed: store.collapsed.includes(sectionKey(section.key)) }" />
              {{ section.title }}
              <small>{{ section.items.length }}</small>
            </button>
            <div
              v-show="!section.title || !store.collapsed.includes(sectionKey(section.key))"
              class="document-list"
              :class="{ 'document-grid': store.view === 'grid' }"
              :style="{ '--card-size': store.cardSize + 'px' }"
            >
              <template v-for="entry in (store.groupBy === 'none' ? getSectionEntries(section).slice((page - 1) * pageSize, page * pageSize) : getSectionEntries(section))" :key="entry.key">
                <DocumentGroupCard
                  v-if="entry.isGroup"
                  :group="entry.group"
                  :items="entry.items"
                  :view="store.view === 'grid' ? 'grid' : 'list'"
                  :category-name="store.categories.find((c) => c.id === entry.group.categoryId)?.name"
                  :submodule="store.submodule"
                  :bulk="bulk"
                  :checked="entry.items.length > 0 && entry.items.every((i) => checked.includes(i.id))"
                  @open="openGroup(entry.group.id)"
                  @open-item="open"
                  @toggle-check="toggleGroupSelection(entry.items)"
                />
                <DocumentRowItem
                  v-else
                  :item="entry.item"
                  :selected="store.selected === entry.item.id"
                  :view="store.view === 'grid' ? 'grid' : 'list'"
                  :bulk="bulk"
                  :checked="checked.includes(entry.item.id)"
                  :all-search="allSearch"
                  :project-count="counts.get(entry.item.id)"
                  :custom-groups="store.customGroups"
                  show-group-badge
                  @toggle-check="toggleItemSelection(entry.item.id)"
                  @select="showDetails"
                  @open="open"
                  @context-menu="openItemContextMenu"
                />
              </template>
            </div>
          </section>
          <PaginationBar
            v-if="store.groupBy === 'none' && sections.length === 1 && getSectionEntries(sections[0]).length > pageSize"
            :total="getSectionEntries(sections[0]).length"
            :page="page"
            :page-size="pageSize"
            @update:page="changePage"
            @update:page-size="pageSize = $event"
          />
        </template>
      </template>
      </template>
    </section>

    <aside
      v-if="details"
      class="document-inspector"
      :aria-label="$t('资料详情')"
      @keydown.esc.stop="closeDetails"
    >
      <button type="button" class="ws-icon inspector-close" :aria-label="$t('关闭资料详情')" @click="closeDetails">
        ×
      </button>

      <template v-if="current">
        <DocumentDetails
          :key="current.id"
          :item="current"
          :categories="store.categories"
          :groups="store.customGroups"
          :available-tags="tags.map((t) => t.name)"
          @open="open(current)"
          @updated="store.refresh"
        />
        <p v-if="counts.get(current.id)" class="ws-muted">{{ $t("被 {p0} 个项目引用 · 书签 {p1} 个 · 摘录 {p2} 条", {p0: (counts.get(current.id)), p1: (annotations.filter((a) => a.kind === 'bookmark').length), p2: (annotations.filter((a) => a.kind === 'excerpt').length)}) }}</p>

        <section class="ws-links">
          <h3>{{ $t("用于这些事") }}</h3>
          <p v-if="!backlinks.length" class="ws-muted">{{ $t("尚未被项目或个人记录引用。") }}</p>
          <button
            v-for="b in backlinks"
            :key="b.ownerType + b.ownerId"
            type="button"
            class="document-backlink"
            @click="router.push(ownerPath(b))"
          >
            {{ b.name }}
            <span class="ws-muted">
              {{ b.ownerType === 'project' ? $t('项目') : b.ownerType === 'event' ? $t('项目记录') : $t('个人记录') }}
            </span>
          </button>
        </section>

        <button type="button" class="ws-button danger" :disabled="busy" @click="remove">{{ $t("移除资料索引") }}</button>
      </template>

      <div v-else class="ws-empty">
        <FileText :size="28" />
        <p>{{ $t("选择一份资料，查看详情与关联。") }}</p>
      </div>
    </aside>

    <!-- 番茄小说风格居中三列分组弹窗（查看 / 添加书籍 / 新建分组） -->
    <DocumentGroupModal
      v-if="(activeGroupId && activeGroup) || creatingGroup"
      :key="creatingGroup ? '__create__' : activeGroupId"
      :group="creatingGroup ? null : activeGroup"
      :submodule="store.submodule"
      :default-category-id="store.type"
      :group-items="creatingGroup ? [] : activeGroupItems"
      :candidate-items="moduleRows"
      :all-groups="sidebarGroups"
      :busy="busy"
      :error="error"
      :add-members="addMembersToActiveGroup"
      @close="creatingGroup ? (creatingGroup = false) : exitGroup()"
      @open-item="exitGroup(); open($event)"
      @inspect-item="exitGroup(); showDetails($event)"
      @remove-from-group="assignItemToGroup($event, '')"
      @create-with-members="createGroupWithMembers"
      @rename-group="renameGroup"
      @dissolve-group="dissolveGroup"
    />

    <!-- 右键书卡快捷菜单：统一复用 CardContextMenu -->
    <CardContextMenu ref="docCtx" :label="ctxItem?.name || $t('资料操作')" :items="docCtxItems" />

    <DocumentRemove v-if="removing && current" :id="current.id" @close="removing = false" @removed="removed" />

    <DocumentImportDialog
      v-if="preview"
      :key="preview.token"
      :preview="preview"
      :categories="store.categories"
      :default-category="store.type"
      :submodule="store.submodule"
      @close="preview = null"
      @imported="onImported"
    />

    <DocumentTagDialog
      v-if="categoryTagDialog"
      :available-tags="tags.map((t) => t.name)"
      :category-id="store.type"
      :category-name="currentCategoryName"
      @close="categoryTagDialog = false"
      @updated="store.refresh"
    />

    <BaseDialog
      v-if="organizeDialog"
      :title="$t('文库归档整理')"
      wide
      @close="organizeDialog = false"
    >
      <DocumentSettings section="organize" hide-recycle />
    </BaseDialog>

    <BaseDialog
      v-if="recycleDialog"
      :title="$t('文库回收站')"
      wide
      @close="recycleDialog = false"
    >
      <RecycleBin />
    </BaseDialog>
  </main>
</template>

<style scoped>
.active-filter-strip { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.filter-count { font-size: 12px; font-variant-numeric: tabular-nums; }
.document-home {
  position: relative;
}
.bulk-selection label {
  display: flex;
  align-items: center;
  gap: 5px;
}
.document-group-view {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.group-view-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  background: var(--bg-card);
  border: 1px solid var(--divider);
  border-radius: var(--radius-card);
}
.group-back-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 13px;
  font-weight: 500;
  padding: 5px 8px;
}
.group-view-title-block {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
}
.group-view-title-block h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.group-view-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.group-view-actions .small {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  padding: 4px 10px;
}
.document-compact-header {
  display: flex;
  align-items: center;
  gap: 14px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--divider);
  flex-wrap: wrap;
}
.header-left h1 {
  font-size: 18px;
  margin: 0;
  display: flex;
  align-items: baseline;
  gap: 8px;
  white-space: nowrap;
}
.header-search {
  flex: 1;
  min-width: 180px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 6px 0 10px;
  height: 32px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--divider);
  background: var(--bg-card);
  transition: border-color var(--t-fast) ease;
}
.header-search:focus-within {
  border-color: var(--accent);
}
.header-search .search-icon {
  flex: none;
  color: var(--text-faint);
  pointer-events: none;
}
.header-search input {
  flex: 1;
  min-width: 0;
  width: auto;
  padding: 0;
  border: none;
  outline: none;
  font-size: 13px;
  background: transparent;
  color: var(--text-main);
}
.header-search input:focus {
  outline: none;
  border: none;
}
.header-search__kbd {
  flex: none;
  white-space: nowrap;
  font: 10px var(--font-mono);
  color: var(--text-faint);
  border: 1px solid var(--divider);
  border-radius: 4px;
  padding: 1px 4px;
  pointer-events: none;
}
.scope-toggle {
  flex: none;
  white-space: nowrap;
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid var(--divider);
  background: var(--hover-surface);
  color: var(--text-sub);
  cursor: pointer;
}
.scope-toggle.active {
  background: var(--accent);
  color: #fff;
  border-color: var(--accent);
}
.header-controls {
  flex-wrap: wrap;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}
.view-switcher {
  display: flex;
}
.document-section {
  margin-top: 22px;
}
.document-section--recent {
  padding: 14px 16px 16px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--bg-card) 65%, var(--ws-tint));
  border: 1px solid var(--divider);
}
.document-list {
  border-top: 1px solid var(--divider);
}
.document-desk-grid {
  border: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 268px), 1fr));
  gap: 14px;
}
.shelf-mode-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 14px 0 6px;
  flex-wrap: wrap;
}
.shelf-mode-pills {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 8px;
  background: var(--hover-surface);
  border: 1px solid var(--divider);
}
.shelf-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 14px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-sub);
  border-radius: 6px;
  background: transparent;
  border: 0;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}
.shelf-pill small {
  font-size: 11px;
  opacity: 0.78;
}
.shelf-pill.active {
  background: var(--bg-card);
  color: var(--text-main);
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.1);
}
.shelf-new-group-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12.5px;
  padding: 5px 11px;
}
.doc-context-menu {
  position: fixed;
  z-index: 90;
  width: 206px;
  max-height: 340px;
  overflow-y: auto;
  padding: 6px;
  border-radius: 10px;
  background: var(--bg-card);
  border: 1px solid var(--divider);
  box-shadow: var(--shadow-pop);
}
.ctx-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-main);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.ctx-item:hover {
  background: var(--hover-surface);
}
.ctx-item.active {
  color: var(--accent-ink, var(--accent));
  font-weight: 500;
}
.ctx-item--muted {
  color: var(--text-sub);
}
.ctx-item--accent {
  justify-content: flex-start;
  color: var(--accent-ink, var(--accent));
  margin-top: 2px;
}
.ctx-divider {
  border: 0;
  border-top: 1px solid var(--divider);
  margin: 5px 4px;
}
.ctx-label {
  padding: 4px 10px 3px;
  font-size: 11px;
  color: var(--text-faint);
}
.document-grid {
  --shelf-col: clamp(160px, var(--card-size, 185px), 240px);
  border: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, var(--shelf-col)), 1fr));
  gap: 16px;
  padding: 6px 0 16px;
}
.document-inspector {
  position: relative;
  flex: 0 0 290px;
  padding: 30px 24px;
  overflow: auto;
  border-left: 1px solid var(--divider);
}
.inspector-close {
  position: absolute;
  right: 4px;
  top: 4px;
}
.document-backlink {
  display: block;
  text-align: left;
  padding: 10px 0;
  width: 100%;
  border-bottom: 1px solid var(--divider);
  color: var(--text-main);
}
.document-inspector > .danger {
  margin-top: 24px;
  font-size: 12px;
}
.toolbar-menu {
  position: relative;
}
.toolbar-popover {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: 40;
  width: 220px;
  padding: 14px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--bg-card);
  box-shadow: var(--shadow-pop);
}
.toolbar-popover label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 10px;
}
.toolbar-popover select {
  width: 100%;
}
.import-options {
  width: 160px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.document-section-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  text-align: left;
  margin-bottom: 12px;
  color: var(--text-main);
  font-weight: 600;
  font-size: 15px;
}
.document-section-heading small {
  color: var(--text-sub);
  font-weight: 400;
}
.document-section-heading .collapsed {
  transform: rotate(-90deg);
}
@media (max-width: 1100px) {
  .document-home .ws-main {
    padding: 22px 18px;
  }
  .document-inspector {
    position: absolute;
    z-index: 30;
    right: 0;
    top: 96px;
    bottom: 0;
    width: min(320px, 70%);
    padding: 25px 16px;
    background: var(--bg-main);
    box-shadow: -8px 0 24px rgb(0 0 0 / 0.12);
  }
}
@media (max-width: 860px) {
  .document-compact-header {
    position: sticky;
    top: -20px;
    z-index: 25;
    background: var(--bg-main);
    gap: 10px;
  }
  .document-home .document-inspector {
    top: 90px;
  }
  .document-home :deep(.document-assistant-panel) {
    top: 90px;
  }
  .header-search {
    flex-basis: 180px;
  }
  .header-controls {
    gap: 6px;
  }
}
</style>
