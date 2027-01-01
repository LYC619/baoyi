<script setup lang="ts">
import { locale, tr } from "../../i18n/index.ts"

import LibraryToolbarMenu from '@/components/library/LibraryToolbarMenu.vue'
import LibraryTableView from '@/components/library/LibraryTableView.vue'
import { videoTableColumns } from '@/components/library/library-table-columns'
import { sortTableRows } from '@/components/library/library-table-sort'
import { useLibraryView } from '@/composables/useLibraryView'
/**
 * 影视库首页：海报墙 + 侧边栏。
 *
 * 海报与紧凑列表共用筛选范围，整理选择也只作用于当前可见作品。
 *
 * 多一个「补海报」的按钮，游戏那边没有。原因是海报的来路和封面不同：扫描
 * 只把 TMDB 的相对路径记下来，真正下载留到用户看得见海报墙的时候。做成按钮
 * 而不是进页面自动跑，是因为那是一串没人按过的网络请求 —— 用户配的反代、
 * 按流量计费的网络，都不该由一次「打开影视库」来花。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, toRefs, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { AlertCircle, CheckSquare, List, RectangleHorizontal, RefreshCw, Search, Sparkles, Table2, Tags, X } from 'lucide-vue-next'
import { confirmDialog } from '@/composables/useDialog'
import MobileWatchDialog from '@/components/video/MobileWatchDialog.vue'
import AudioLibrary from '@/components/video/AudioLibrary.vue'
import VideoHistoryView from '@/components/video/VideoHistoryView.vue'
import VideoToolsDialog, { type VideoToolsTab } from '@/components/video/VideoToolsDialog.vue'
import HentaiTagFilter from '@/components/video/HentaiTagFilter.vue'
import PaginationBar from '@/components/ui/PaginationBar.vue'
import { HANIME_TAG_GROUPS, itemMatchesHanimeTag } from '@/utils/hanime-tag-groups'
import {useMusic} from '@/composables/useMusic'
import {useVideoUpdates} from '@/composables/useVideoUpdates'
import Sidebar from '@/components/video/Sidebar.vue'
import VideoBulkPanel from '@/components/video/VideoBulkPanel.vue'
import VideoRemovalDialog from '@/components/video/VideoRemovalDialog.vue'
import VideoLayoutDialog from '@/components/video/VideoLayoutDialog.vue'
import type { VideoWorkContent } from '@/types/video-workflow'
import VideoCard from '@/components/video/VideoCard.vue'
import DownloadPanel from '@/components/video/DownloadPanel.vue'
import OrganizePanel from '@/components/video/OrganizePanel.vue'
import VideoFilters from '@/components/video/VideoFilters.vue'
import type {AudioTrack} from '@/utils/audio'
import type { VideoItem, VideoQuery } from '@/types'
import { recallScroll, rememberScroll } from '@/composables/useModules'
import { useToast } from '@/composables/useToast'
import { reidentifyVideo, useMediaScan } from '@/composables/useMediaScan'
import { useVideoImport } from '@/composables/useVideoImport'
import { useFileDrop } from '@/composables/useFileDrop'
import DropZoneOverlay from '@/components/ui/DropZoneOverlay.vue'
import { useVideoAgentOrganize } from '@/composables/useVideoAgentOrganize'
import { rangeSelection } from '@/utils/range-selection'
import { useVideoWorkflow, videoLibraryView, videoJobRetryStages } from '@/composables/useVideoWorkflow'
import { WATCH_STATUS_LABEL, useVideoStore } from '@/stores/video'
import { useSettingsStore } from '@/stores/settings'
import { debounce, errorMessage, shortenPath } from '@/utils'
import { zhSearchKey } from '@/utils/zh'

const route = useRoute()
const router = useRouter()
const videoUpdates=useVideoUpdates()
const music=useMusic()
const audioView=ref<'cards'|'list'>(localStorage.getItem('baoyi.audio.view')==='cards'?'cards':'list')
watch(audioView,value=>localStorage.setItem('baoyi.audio.view',value))
const store = useVideoStore()
const settings = useSettingsStore()
const { layout: videoLayout, tableDensity, tableHiddenColumns, tableSort } = useLibraryView('video')
const videoCols = computed(() => videoTableColumns(WATCH_STATUS_LABEL))
// 海报墙格子宽度：拖的时候只改本地值（即时生效），松手才写设置
const cardSize = ref(settings.settings.video_card_size || 150)
watch(() => settings.settings.video_card_size, size => { if (size) cardSize.value = size })
const { toast, success, error } = useToast()

const content = ref<HTMLElement | null>(null)
const searchInput = ref<HTMLInputElement | null>(null)
function onSearchEscape(): void {
  if (store.keyword) clearKeyword()
  searchInput.value?.blur()
}

const operation = useMediaScan('video')
const videoImport = useVideoImport()
const videoAgent = useVideoAgentOrganize()
const preparing = ref(false)
const scanning = computed(() => preparing.value || operation.running.value)
const progress = operation.progress
let pageDisposed = false
const { compact, pendingOnly, issue, page, pageSize, historyActive } = toRefs(videoLibraryView)
const toolsModal = ref<VideoToolsTab | null>(null)
const landscapeScopeKey = computed(() => {
  const sel = store.selection
  if (sel.kind === 'category') return `cat:${sel.value}`
  if ('category' in sel && sel.category) return `cat:${sel.category}`
  if (store.inHentaiScope) return 'cat:里番'
  if (sel.kind === 'type') return `type:${sel.value}`
  return 'all'
})
const landscapeMode = ref(false)
watch(landscapeScopeKey, (key) => {
  try { landscapeMode.value = localStorage.getItem('baoyi.video.landscape.' + key) === '1' } catch { landscapeMode.value = false }
}, { immediate: true })
function toggleLandscapeMode() {
  landscapeMode.value = !landscapeMode.value
  try { localStorage.setItem('baoyi.video.landscape.' + landscapeScopeKey.value, landscapeMode.value ? '1' : '0') } catch { /* best-effort */ }
}
watch(compact,value=>localStorage.setItem('baoyi.video.compact',value?'1':'0'))
watch(pageSize,value=>localStorage.setItem('baoyi.video.pageSize',String(value)))
watch(() => route.query.view, value => { if (value === 'history') historyActive.value = true }, { immediate: true })
function enterHistory() {
  historyActive.value = true
  selecting.value = false
  if (route.query.view !== 'history') void router.replace({ query: { ...route.query, view: 'history' } })
}
function exitHistory() {
  if (!historyActive.value) return
  historyActive.value = false
  if (route.query.view === 'history') {
    const next = { ...route.query }
    delete next.view
    void router.replace({ query: next })
  }
}
const workflow = useVideoWorkflow()
const privateHidden = computed(() => !workflow.privacyReady.value || workflow.hideHentai.value)
const visibleItems = computed(() => store.currentItems.filter(item => !privateHidden.value || item.category !== '里番'))
const issueLabels: Record<string, string> = { get poster() { return tr('待补海报') }, get files() { return tr('文件失联') }, get metadata() { return tr('资料待补齐') }, get 'metadata:description'() { return tr('缺简介') }, get download() { return tr('下载待处理') }, get '*'() { return tr('全部提示') } }
const ignoreLocalMissingDesc = computed(() => settings.settings.video_ignore_local_missing_desc !== false)
const ignoredIssuesMap = computed<Record<string, string[]>>(() => settings.settings.video_ignored_issues ?? {})
function normalizeIssueKey(key: string): string {
  return key === 'metadata:poster' ? 'poster' : key
}
function isReasonIgnored(ignored: string[], key: string): boolean {
  const norm = normalizeIssueKey(key)
  return ignored.includes('*') || ignored.some(item => normalizeIssueKey(item) === norm)
}
function canFetchOnlinePoster(item: VideoItem): boolean {
  return Boolean(item.remote_source_id || item.hanime_id || item.tmdb_id || item.official_url || (item.poster_source && item.poster_source !== 'local-capture'))
}
function isPureLocalVideo(item: VideoItem): boolean {
  return !canFetchOnlinePoster(item) && item.storage_state !== 'remote'
}
function pendingReasons(item: VideoItem): string[] {
  // 先剔除未识别（metadata:review）、纯本地无来源的缺封面/已配置忽略的缺简介，并将 metadata:poster 归一化为 poster 避免重复角标
  const canOnline = canFetchOnlinePoster(item)
  const ignored = ignoredIssuesMap.value[item.id] ?? []
  if (ignored.includes('*')) return []
  const skipLocalDesc = ignoreLocalMissingDesc.value && isPureLocalVideo(item)
  const filtered = (item.pending_reasons ?? [])
    .filter(r => r !== 'metadata:review')
    .map(normalizeIssueKey)
    .filter(r => r !== 'poster' || canOnline)
    .filter(r => !(skipLocalDesc && r === 'metadata:description'))
    .filter(r => !isReasonIgnored(ignored, r))
  const reasons = filtered.filter(r => r !== 'metadata' || filtered.some(other => other.startsWith('metadata:')))
  if (store.missingPosters?.includes(item.id) && canOnline && !isReasonIgnored(ignored, 'poster') && !reasons.includes('poster')) reasons.push('poster')
  if ((item.missing_files ?? 0) > 0 && !isReasonIgnored(ignored, 'files') && !reasons.includes('files')) reasons.push('files')
  if (workflow.jobs.value.some(job => job.resourceId === item.id && videoJobRetryStages(job).length) && !isReasonIgnored(ignored, 'download')) reasons.unshift('download')
  return [...new Set(reasons)]
}
function specificPendingReasons(item: VideoItem): string[] {
  const reasons = pendingReasons(item)
  return reasons.filter(reason => reason !== 'metadata' || !reasons.some(other => other.startsWith('metadata:')))
}
const issueItems = computed(() =>
  pendingItems.value.map(item => ({
    id: item.id,
    title: item.name_zh || item.file_name || item.id,
    reasons: specificPendingReasons(item).map(key => ({ key, label: issueLabels[key] || key }))
  })).filter(entry => entry.reasons.length > 0)
)
const ignoredItems = computed(() => {
  const byId = new Map(store.currentItems.map(item => [item.id, item]))
  return Object.entries(ignoredIssuesMap.value)
    .map(([id, list]) => {
      const found = byId.get(id)
      if (!found || (privateHidden.value && found.category === '里番')) return null
      const activeRaw = new Set((found.pending_reasons || []).map(normalizeIssueKey))
      const uniqueKeys = [...new Set(list.map(normalizeIssueKey))].filter(key => key === '*' || activeRaw.has(key))
      if (!uniqueKeys.length) return null
      return {
        id,
        title: found.name_zh || found.file_name || id,
        reasons: uniqueKeys.map(key => ({ key, label: issueLabels[key] || key }))
      }
    })
    .filter((entry): entry is { id: string; title: string; reasons: Array<{ key: string; label: string }> } => !!entry)
})
let ignoreWriteQueue = Promise.resolve()
function enqueueIgnoredIssuesUpdate(
  mutate: (current: Record<string, string[]>) => Record<string, string[]> | null,
  feedback?: string
): Promise<void> {
  const task = ignoreWriteQueue
    .catch(() => { /* 上一次失败已提示 */ })
    .then(async () => {
      const current: Record<string, string[]> = {}
      const raw = settings.settings.video_ignored_issues || {}
      for (const [k, v] of Object.entries(raw)) {
        if (Array.isArray(v) && v.length) current[k] = [...new Set(v.map(normalizeIssueKey))]
      }
      const next = mutate(current)
      if (!next) return
      try {
        await settings.patch({ video_ignored_issues: next })
        if (feedback) success(feedback)
      } catch (cause) {
        error(errorMessage(cause))
      }
    })
  ignoreWriteQueue = task
  return task
}
async function ignoreWorkIssue(resourceId: string, reasonKey: string) {
  const norm = normalizeIssueKey(reasonKey)
  await enqueueIgnoredIssuesUpdate((next) => {
    const cur = new Set(next[resourceId] ?? [])
    cur.add(norm)
    next[resourceId] = [...cur]
    return next
  }, tr('已忽略该项问题提示'))
}
async function ignoreWorkAllIssues(resourceId: string) {
  const found = visibleItems.value.find(item => item.id === resourceId)
  const keys = found ? specificPendingReasons(found) : []
  if (!keys.length) return
  await enqueueIgnoredIssuesUpdate((next) => {
    const cur = new Set(next[resourceId] ?? [])
    for (const key of keys) cur.add(normalizeIssueKey(key))
    next[resourceId] = [...cur]
    return next
  }, tr('已忽略该作品的当前问题提示'))
}
async function ignoreAllByReason(reasonKey: string) {
  const norm = normalizeIssueKey(reasonKey)
  const targets = visibleItems.value.filter(item => specificPendingReasons(item).includes(norm))
  if (!targets.length) return
  await enqueueIgnoredIssuesUpdate((next) => {
    for (const item of targets) {
      const cur = new Set(next[item.id] ?? [])
      cur.add(norm)
      next[item.id] = [...cur]
    }
    return next
  }, tr('已忽略 {p0} 部作品的「{p1}」提示', { p0: targets.length, p1: issueLabels[norm] || norm }))
}
async function restoreIgnoredIssue(resourceId: string, reasonKey?: string) {
  const norm = reasonKey ? normalizeIssueKey(reasonKey) : ''
  await enqueueIgnoredIssuesUpdate((next) => {
    if (!norm) delete next[resourceId]
    else {
      const rest = (next[resourceId] ?? []).filter(k => k !== norm)
      if (rest.length) next[resourceId] = rest
      else delete next[resourceId]
    }
    return next
  }, tr('已恢复问题提醒'))
}
async function restoreAllIgnored() {
  const scopeIds = new Set(ignoredItems.value.map(i => i.id))
  await enqueueIgnoredIssuesUpdate((next) => {
    for (const id of scopeIds) delete next[id]
    return next
  }, tr('已恢复当前范围全部被忽略的问题提醒'))
}
async function toggleIgnoreLocalDesc(value: boolean) {
  try {
    await settings.patch({ video_ignore_local_missing_desc: value })
  } catch (cause) {
    error(errorMessage(cause))
  }
}
const hentaiTagFilterOpen = ref(false)
const hentaiFilterKeys = ref<string[]>([])
const hentaiTagByKey = new Map(HANIME_TAG_GROUPS.flatMap((g) => g.tags.map((t) => [t.searchKey, t])))
watch(() => store.inHentaiScope, (inScope) => { if (!inScope) { hentaiFilterKeys.value = []; hentaiTagFilterOpen.value = false } })
const pendingItems = computed(() => visibleItems.value.filter(item => pendingReasons(item).length))
watch(
  () => pendingItems.value.length,
  (count, prev) => {
    if (pendingOnly.value && count === 0 && (prev ?? 0) > 0) {
      pendingOnly.value = false
      issue.value = 'any'
      toast(tr('当前范围待处理项已全部清零，已切回全部作品'))
    }
  }
)
const shownItems = computed(() => {
  const base = pendingOnly.value ? pendingItems.value.filter(item => issue.value === 'any' || pendingReasons(item).includes(issue.value)) : visibleItems.value
  if (!store.inHentaiScope || !hentaiFilterKeys.value.length) return base
  const activeDefs = hentaiFilterKeys.value.map((k) => hentaiTagByKey.get(k)).filter((t): t is NonNullable<typeof t> => !!t)
  if (!activeDefs.length) return base
  return base.filter((item) => {
    const combined = [...(item.hanime_tags || []), ...(item.tags || [])]
    return activeDefs.every((def) => itemMatchesHanimeTag(combined, def))
  })
})
const sortedTableItems = computed(() => sortTableRows(shownItems.value, videoCols.value, tableSort.value, locale.value))
const totalPages = computed(() => Math.max(1, Math.ceil(shownItems.value.length / Math.max(1, pageSize.value))))
watch(() => [store.activeKey, store.keyword, store.tag, pendingOnly.value, issue.value, store.sort, JSON.stringify(store.filters), hentaiFilterKeys.value.join(','), videoLayout.value, tableSort.value?.key, tableSort.value?.dir], () => { page.value = 1 })
watch(totalPages, (max) => { if (!store.queryPending && page.value > max) page.value = max })
const pagedItems = computed(() => {
  const start = (page.value - 1) * pageSize.value
  return shownItems.value.slice(start, start + pageSize.value)
})
const pagedTableItems = computed(() => {
  const start = (page.value - 1) * pageSize.value
  return sortedTableItems.value.slice(start, start + pageSize.value)
})
function changePage(next: number) {
  page.value = next
  content.value?.scrollTo({ top: 0 })
}
function selectPage() {
  if (store.queryPending || bulkBusy.value) return
  const pageRows = videoLayout.value === 'table' ? pagedTableItems.value : pagedItems.value
  selectedIds.value = [...new Set([...selectedIds.value, ...pageRows.map(item => item.id)])]
}
const missingPosterIds = computed(() => store.missingPosters.filter(id => visibleItems.value.some(item => item.id === id)))
const onlineMissingPosterIds = computed(() =>
  missingPosterIds.value.filter(id => {
    const found = visibleItems.value.find(item => item.id === id)
    const ignored = ignoredIssuesMap.value[id] ?? []
    return !!found && canFetchOnlinePoster(found) && !isReasonIgnored(ignored, 'poster')
  })
)
const localMissingCoverIds = computed(() =>
  missingPosterIds.value.filter(id => {
    const found = visibleItems.value.find(item => item.id === id)
    return !!found && !canFetchOnlinePoster(found) && found.storage_state !== 'remote' && (found.available_files ?? 0) > 0
  })
)
const missingFileCount = computed(() => visibleItems.value.filter(item => pendingReasons(item).includes('files')).length)
const missingDescCount = computed(() => visibleItems.value.filter(item => pendingReasons(item).includes('metadata:description')).length)
const audioScope = computed(() => store.inAudioScope)
const seriesScope = computed(() => !audioScope.value && (store.inHentaiScope || (store.selection.kind === 'group' && store.selection.value === 'all') || (store.selection.kind === 'type' && store.selection.value === 'series') || (store.selection.kind === 'category' && ['剧集','里番'].includes(store.selection.value))))
function showUpdateResults(){if(store.queryPending)return;videoUpdates.show(shownItems.value.map(item=>item.id))}
watch(()=>store.activeKey,()=>{videoUpdates.open.value=false})
onBeforeUnmount(()=>{videoUpdates.open.value=false})
const selecting = ref(false)
const selectedIds = ref<string[]>([])
const audioTracks = ref<AudioTrack[]>([]),selectedTracks=ref<AudioTrack[]>([])
const audioWorkIds = ref<string[]>([])
const trackMode = computed(() => audioScope.value && audioView.value === 'list')
const selectableIds = computed(() => audioScope.value ? audioWorkIds.value : shownItems.value.map(item => item.id))
function selectTrack(track: AudioTrack, event?: MouseEvent) {
  if (!trackMode.value || store.queryPending || bulkBusy.value) return
  const ids = rangeSelection(audioTracks.value.map(row => row.id), selectedTracks.value.map(row => row.id), track.id, selectionAnchor.value, event?.shiftKey)
  selectedTracks.value = audioTracks.value.filter(row => ids.includes(row.id))
  if (!event?.shiftKey || !selectionAnchor.value) selectionAnchor.value = track.id
}
function removeTracks() {
  if (trackMode.value && !store.queryPending && !bulkBusy.value && selectedTracks.value.length) removing.value = true
}
const bulkOpen = ref(false)
const bulkBusy = ref(false)
const removing = ref(false)
const mobileWatchOpen = ref(false)
const importing = computed(() => !!videoImport.busy.value)
// 手动展开和搜索自动展开分开记：自动展开只在有搜索 / 标签条件时存在，条件一清就整组收回；
// 之前混在一个集合里，清空搜索后 expanded[id] 仍是 true，watcher 再跑一遍等于永远收不回（B2）
const userExpanded = ref<Record<string, boolean>>({}), autoExpanded = ref<Record<string, boolean>>({})
const expandedEpisodes = ref<Record<string, VideoWorkContent[]>>({})
const expanded = computed<Record<string, boolean>>(() => ({ ...autoExpanded.value, ...userExpanded.value }))
async function loadEpisodes(id: string, run?: number): Promise<VideoWorkContent[]> {
  try {
    const contents = (await window.baoyi.video.library(id)).contents
    if (run === undefined || true) expandedEpisodes.value[id] = contents
    return contents
  } catch (e) {
    if (run === undefined || true) error(errorMessage(e))
    return []
  }
}
async function toggleCollection(id: string) {
  const next = !expanded.value[id]
  userExpanded.value[id] = next
  if (!next) delete autoExpanded.value[id]
  if (next && !expandedEpisodes.value[id]) await loadEpisodes(id)
}
function matchingEpisodes(id: string, episodes = expandedEpisodes.value[id] || []): VideoWorkContent[] {
  const tag = store.tag || (store.selection.kind === 'tag' ? store.selection.value : '')
  const keyword = zhSearchKey(store.keyword.trim())
  return episodes.filter(e => (!tag || e.tags?.includes(tag)) && (!keyword || zhSearchKey([e.title,e.original_title,e.path,...e.tags || []].join(' ')).includes(keyword)))
}
const wallEl = ref<HTMLElement | null>(null)
const wallCols = ref(6)
let wallObserver: ResizeObserver | undefined
function measureWallCols(): void {
  const el = wallEl.value
  if (!el || compact.value) return
  const tracks = getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length
  if (tracks > 0) wallCols.value = tracks
}
watch(wallEl, (el) => {
  wallObserver?.disconnect()
  if (el) {
    wallObserver = new ResizeObserver(measureWallCols)
    wallObserver.observe(el)
    void nextTick(measureWallCols)
  }
})
watch([cardSize, compact, () => shownItems.value.length], () => { void nextTick(measureWallCols) })
onBeforeUnmount(() => wallObserver?.disconnect())
function groupSpan(item: VideoItem): number {
  const count = matchingEpisodes(item.id).length
  return Math.min(wallCols.value, Math.max(2, 1 + count))
}

watch(() => [store.querySignature, store.queryPending], () => { autoExpanded.value = {}; userExpanded.value = {}; expandedEpisodes.value = {} })
watch(audioScope, value => { if(value) {pendingOnly.value=false;issue.value='any'} })
const selectedWorks = computed(() => selectedIds.value.map(id => shownItems.value.find(item => item.id === id)).filter((item): item is VideoItem => !!item))
const organizeMode = ref<'organize' | ''>('')
// 统一移动：选择态就只动选中的，否则动当前范围里的全部作品
const layoutIds = ref<string[] | null>(null)
const organizeWorks = ref<VideoItem[]>([])
const organizeTrigger = ref<HTMLElement | null>(null)
const organizeReturnFocus = ref<HTMLElement | null>(null)
watch(selectableIds, ids => { selectedIds.value = selectedIds.value.filter(id => ids.includes(id)) }, { flush: 'sync' })
watch(audioTracks, tracks => {
  const ids = new Set(selectedTracks.value.map(track => track.id))
  selectedTracks.value = tracks.filter(track => ids.has(track.id))
  if (!bulkBusy.value && trackMode.value && !selectedTracks.value.length) removing.value = false
}, { flush: 'sync' })
watch(privateHidden, hidden => {
  if (hidden) organizeWorks.value = organizeWorks.value.filter(item => item.category !== '里番')
}, { flush: 'sync' })
const selectionAnchor = ref('')
function clearSelection() {
  selectedIds.value = []
  selectedTracks.value = []
  selectionAnchor.value = ''
}
watch(() => [store.querySignature, pendingOnly.value, issue.value, privateHidden.value, audioView.value, audioScope.value], () => {
  clearSelection()
  if (!bulkBusy.value) { removing.value = false; layoutIds.value = null; organizeMode.value = '' }
}, { flush: 'sync' })
function selectAll(): void {
  if (store.queryPending || bulkBusy.value) return
  if (trackMode.value) selectedTracks.value = [...audioTracks.value]
  else selectedIds.value = [...selectableIds.value]
}
function requestRemoval(): void {
  if (!store.queryPending && !bulkBusy.value && selectedWorks.value.length) removing.value = true
}
function requestLayout(): void {
  if (store.queryPending || bulkBusy.value || scanning.value) return
  const works = selecting.value ? selectedWorks.value : shownItems.value
  if (works.length) layoutIds.value = works.map(item => item.id)
}
function requestAgent(): void {
  if (store.queryPending || bulkBusy.value) return
  const works = selecting.value ? selectedWorks.value : shownItems.value
  if (works.length) videoAgent.show([...works])
}
function toggleSelecting(): void { if (bulkBusy.value) return; bulkOpen.value = false; selecting.value = !selecting.value; clearSelection() }
function selectWork(id: string, event?: MouseEvent): void {
  if (store.queryPending || bulkBusy.value || !shownItems.value.some(item => item.id === id)) return
  selectedIds.value = rangeSelection(selectableIds.value, selectedIds.value, id, selectionAnchor.value, event?.shiftKey)
  if (!event?.shiftKey || !selectionAnchor.value) selectionAnchor.value = id
}
function organize(mode: 'organize'): void {
  if (store.queryPending || bulkBusy.value || !selectedWorks.value.length) return
  organizeWorks.value = [...selectedWorks.value]
  organizeReturnFocus.value = organizeTrigger.value
  organizeMode.value = mode
}
function selectionKey(event: KeyboardEvent): void {
  if (!selecting.value || bulkBusy.value || organizeMode.value || removing.value || layoutIds.value || event.defaultPrevented) return
  const target = event.target as HTMLElement
  if (target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName || '') || target?.closest('[role="dialog"]')) return
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') { event.preventDefault(); selectAll(); return }
  if (event.key !== 'Escape') return
  event.preventDefault()
  selecting.value = false
  clearSelection()
  void nextTick(() => organizeTrigger.value?.focus())
}
function clearLibraryFilters() { store.keyword = ''; pendingOnly.value = false; issue.value = 'any'; store.setFilters({ publishedFrom: '', publishedTo: '', status: '', local: '', storage: 'all' }); store.tag = ''; hentaiFilterKeys.value = [] }
const heading = computed(() => privateHidden.value && store.inHentaiScope ? tr('影视库') : store.heading)
const reviewingSelected = ref(false)
let unlistenLibrary: (() => void) | undefined
let libraryDirty = false
let libraryRefreshTimer: ReturnType<typeof setTimeout> | undefined
function requestLibraryRefresh(): void {
  libraryDirty = true
  if (pageDisposed || document.hidden || libraryRefreshTimer) return
  libraryRefreshTimer = setTimeout(() => {
    libraryRefreshTimer = undefined
    if (pageDisposed || document.hidden || !libraryDirty) return
    libraryDirty = false
    void store.reload()
  }, 150)
}
function resumeLibraryRefresh(): void { if (!document.hidden && libraryDirty) requestLibraryRefresh() }
watch(() => store.activeKey, () => { pendingOnly.value = false })

function itemStatus(item: VideoItem): string {
  const active = workflow.jobs.value.find(job => job.resourceId === item.id && (job.status === 'running' || job.status === 'queued'))
  if (active) return active.status === 'queued' ? tr("已排队") : tr("下载处理中")
  // 角标写具体的那几条（缺简介、未经识别确认…），多条用「、」连；"资料待补齐"这个大类只在没有细分时兜底
  const reasons = pendingReasons(item)
  const specific = reasons.filter(reason => reason !== 'metadata' || !reasons.some(other => other.startsWith('metadata:')))
  return specific.map(reason => issueLabels[reason] || reason).join('、')
}
function recentContent(item: VideoItem): string {
  const job = workflow.jobs.value.find(job => job.resourceId === item.id && job.items.some(value => value.transfer === 'complete'))
  return job?.items.filter(value => value.transfer === 'complete').at(-1)?.title || ''
}
function togglePending(): void { pendingOnly.value = !pendingOnly.value }

const SORTS: Array<{ value: NonNullable<VideoQuery['sort']>; label: string }> = [
  { value: 'published', get label() { return tr("最近发布") } },
  { value: 'published-asc', get label() { return tr("最早发布") } },
  { value: 'added', get label() { return tr("最近加入") } },
  { value: 'updated', get label() { return tr("最近更新") } },
  { value: 'year', get label() { return tr("按年份") } },
  { value: 'rating', get label() { return tr("按评分") } },
  { value: 'name', get label() { return tr("按名称") } }
]

async function reviewSelected(): Promise<void> {
  if (store.queryPending || bulkBusy.value || scanning.value || reviewingSelected.value || !selectedWorks.value.length) return
  const batch = [...selectedWorks.value]
  reviewingSelected.value = true
  bulkBusy.value = true
  let updated = 0, failed = 0
  try {
    const ready = await window.baoyi.video.readiness(true)
    if (!ready.ok) { toast(ready.message); return }
    for (const item of batch) {
      if (privateHidden.value && item.category === '里番') break
      try { if (await reidentifyVideo(item, false)) updated++ }
      catch { failed++ }
      if (operation.stopping.value) break
    }
    await store.reload()
    toast((operation.stopping.value ? tr('复查已停止：{p0} 部已更新', { p0: updated }) : tr('复查完成：{p0} 部已更新', { p0: updated })) + (failed ? tr("，{p0} 部失败，详见任务日志", {p0: (failed)}) : ''))
  } catch (cause) { error(errorMessage(cause)) }
  finally { reviewingSelected.value = false; bulkBusy.value = false }
}
onMounted(async () => {

  unlistenLibrary = window.baoyi.video.onLibraryChanged?.(requestLibraryRefresh)
  document.addEventListener('visibilitychange', resumeLibraryRefresh)
  void workflow.refresh()
  await store.reload()
  if (pageDisposed) return
  await nextTick()
  // 内容还没渲染时容器高度是 0，这时候设 scrollTop 会被浏览器吞掉
  if (content.value) content.value.scrollTop = recallScroll('video')
})

onBeforeUnmount(() => {
  if (content.value) rememberScroll('video', content.value.scrollTop)
  pageDisposed = true
  unlistenLibrary?.()
  if (libraryRefreshTimer) clearTimeout(libraryRefreshTimer)
  document.removeEventListener('visibilitychange', resumeLibraryRefresh)
})

const busyText = computed(() => {
  const p = progress.value
  if (operation.stopping.value && operation.running.value) return tr("正在停止，等待当前任务收尾…")
  if (!p) return tr("准备中")
  if (p.phase === 'done') return tr("正在刷新资源库…")
  if (p.phase === 'scanning') return tr("正在扫描 {p0}", {p0: (shortenPath(p.current, 40))})
  if (p.total <= 0) return tr("正在识别 · 已处理 {p0} 项，总数待确定", {p0: (p.processed)})
  return tr("识别 {p0}/{p1}　{p2}", {p0: (Math.min(p.processed + 1, p.total)), p1: (p.total), p2: (p.log || shortenPath(p.current, 32))})
})

const busyPercent = computed(() => {
  const p = progress.value
  // 扫描阶段的总数要扫完才知道，这时候画一根瞎跳的进度条不如画一根空的
  if (!p || p.phase === 'scanning' || p.total === 0) return 0
  return Math.max(0, Math.min(100, Math.round((p.processed / p.total) * 100)))
})

const onKeyword = debounce(() => void store.load(), 220)

function clearKeyword(): void {
  store.keyword = ''
  void store.load()
}

function open(id: string, edit = false): void {
  void router.push({ name: 'video-detail', params: { id }, ...(edit ? { query: { edit: '1' } } : {}) })
}
function openAudio(item:VideoItem,episode?:string){void router.push({name:'video-detail',params:{id:item.id},query:episode?{track:episode}:{}})}

function cancelScan(): void {
  try { operation.cancel() }
  catch (err) { error(tr("停止扫描失败：") + errorMessage(err)) }
}

const { dragging: dropActive, dropHandlers } = useFileDrop(async (paths) => {
  if (scanning.value || importing.value || videoImport.open.value) return
  await videoImport.begin(paths)
}, { disabled: () => scanning.value || importing.value || videoImport.open.value })

async function importBundle(): Promise<void> {
  if (scanning.value || importing.value) return
  await videoImport.begin()
}

/* ------------------------------ 补海报 ------------------------------ */

const filling = ref(false)
const capturingCovers = ref(false)
const normalizingBundles = ref(false)

/**
 * 把当前这一屏缺海报（且有在线来源/TMDB）的补上。
 */
async function fillPosters(): Promise<void> {
  const ids = onlineMissingPosterIds.value
  if (ids.length === 0) {
    toast(tr("这一屏的线上海报都齐了"))
    return
  }
  filling.value = true
  try {
    await store.fillPosters(ids)
    const left = onlineMissingPosterIds.value.length
    if (left === 0) success(tr("补齐了 {p0} 张海报", {p0: (ids.length)}))
    else if (left < ids.length) toast(tr("补上 {p0} 张，还有 {p1} 张没找到", {p0: (ids.length - left), p1: (left)}))
    else toast(tr("一张也没补上。检查一下 TMDB 配置，或者在详情页手动选图"))
  } finally {
    filling.value = false
  }
}

async function captureLocalCovers(): Promise<void> {
  const ids = localMissingCoverIds.value
  if (!ids.length || capturingCovers.value) return
  capturingCovers.value = true
  toast(tr('正在从本地视频截取 {p0} 张封面，请稍候…', { p0: ids.length }))
  try {
    let totalCaptured = 0
    let totalFailed = 0
    let firstError = ''
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500)
      const res = await window.baoyi.video.captureLocalCovers(chunk)
      totalCaptured += res.captured
      totalFailed += res.failed
      if (!firstError && res.errors[0]) firstError = res.errors[0]
    }
    await store.reload()
    if (totalCaptured > 0) success(tr('已从本地视频截取 {p0} 张封面', { p0: totalCaptured }) + (totalFailed ? tr('，另有 {p0} 部未能截帧', { p0: totalFailed }) : ''))
    else error(firstError || tr('未能截取本地视频封面，请到「设置 › 影视 › 下载与缓存」检查 FFmpeg 路径'))
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    capturingCovers.value = false
  }
}

async function normalizeBundles(): Promise<void> {
  if (normalizingBundles.value) return
  normalizingBundles.value = true
  try {
    const ids = shownItems.value.map(item => item.id)
    const preview = await window.baoyi.video.normalizeBundlesPreview(ids)
    if (!preview.needsWork) {
      toast(tr('当前范围的本地作品目录已符合精简规范，无需整理'))
      return
    }
    const legacyCount = preview.entries.reduce((sum, e) => sum + e.legacyFiles.length, 0)
    const posterCount = preview.entries.reduce((sum, e) => sum + (e.migrateWorkPoster ? 1 : 0) + e.migrateEpisodePosters, 0)
    const sampleNames = preview.entries.slice(0, 5).map(e => `「${e.title}」`).join('、')
    const sampleSuffix = preview.entries.length > 5 ? tr('等 {p0} 部作品', { p0: preview.entries.length }) : ''
    const ok = await confirmDialog({
      title: tr('规范化 {p0} 个旧作品目录？', { p0: preview.needsWork }),
      message: tr('将先写入新版精简清单，再处理 {p0} 个旧杂项（标记文件收进隐藏元数据目录、已并入清单的冗余副本安全清理），并把 {p1} 张外部海报/单集封面归位到各自作品文件夹（不移动或删除原视频及用户自建文件）。涉及：{p2}{p3}', { p0: legacyCount, p1: posterCount, p2: sampleNames, p3: sampleSuffix }),
      confirmText: tr('开始规范化')
    })
    if (!ok) return
    toast(tr('正在规范化 {p0} 个旧作品目录，请稍候…', { p0: preview.entries.length }))
    const result = await window.baoyi.video.normalizeBundlesApply(preview.entries.map(e => e.resourceId))
    await store.reload()
    success(tr('已规范化 {p0} 个作品目录，归位 {p1} 张封面、清理 {p2} 个旧杂项', { p0: result.processed, p1: result.postersMigrated, p2: result.legacyCleaned }))
    if (result.warnings.length) toast(result.warnings.slice(0, 2).join('；'))
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    normalizingBundles.value = false
  }
}

/* ------------------------------ 加影视 ------------------------------ */

/**
 * 首轮只读取本地资料；资料不足的条目在待处理中提供 Agent 复查。
 *
 * 可用性判断问主进程要，不在这儿照抄一遍条件 —— 两处各写一份，改了一处
 * 就会出现「界面说能扫，扫下去没识别」。
 */


const emptyHint = computed(() => {
  if (pendingOnly.value) return { title: tr('当前范围暂无这类待处理作品'), desc: tr('可切换问题类型或返回全部作品。') }
  if (hentaiFilterKeys.value.length) return { title: tr('没有同时包含所选标签的里番'), desc: tr('可减少已选标签，或点击下方按钮清空筛选。') }
  if (store.hasFilters) return { title: tr('没有符合筛选条件的影视'), desc: tr('调整发布时间或状态，或在筛选中清空条件。') }
  if (store.keyword.trim()) return { title: tr('没有匹配的影视'), desc: tr('换个关键词，或清空搜索') }
  if (store.selection.kind === 'status')
    return { title: tr('「{p0}」里还没有影视', {p0: store.heading}), desc: tr('在详情页可以改观看状态') }
  if (store.selection.kind === 'type' || store.selection.kind === 'category')
    return { title: tr('还没有{p0}', {p0: store.heading}), desc: tr('可从左侧导入目录，或到「找视频」添加作品。') }
  if (store.counts.all === 0)
    return { title: tr('影视库还是空的'), desc: tr('扫描本地目录，或导入视频、课程和音频资源。') }
  return { title: tr('这里还没有内容'), desc: tr('换个类型或分组看看。') }
})
</script>

<template>
  <div class="home" :style="{ '--card-min': cardSize + 'px' }" v-on="dropHandlers" @keydown="selectionKey">
    <DropZoneOverlay :active="dropActive" :title="$t('松开以预览导入影视与音频')" :hint="$t('支持拖入视频、音频文件或作品文件夹，确认后再正式入库')" />
    <Sidebar :private-hidden="privateHidden" :pending-count="videoImport.pendingCount.value" :importing="scanning || importing" :history-active="historyActive" @discover="audioScope ? music.open.value=true : router.push({name:'video-discover'})" @import="videoImport.pendingCount.value ? videoImport.show() : importBundle()" @mobile="mobileWatchOpen=true" @history="enterHistory" @exit-history="exitHistory" />

    <main v-if="historyActive" class="home__main">
      <VideoHistoryView @open-detail="open" />
    </main>
    <main v-else class="home__main">
      <header class="toolbar">
        <div class="toolbar__title">
          <h1>{{ heading }}</h1>
          <span class="toolbar__count">{{ shownItems.length }} {{ audioScope ? $t('项音频') : $t('部作品') }}</span>
        </div>

        <div class="library-search">
        <div class="search">
          <Search :size="15" class="search__icon" />
          <input
            ref="searchInput"
            v-model="store.keyword"
            class="search__input"
            type="text"
            :placeholder="$t('搜索作品、内容标题或文件名')"
            :aria-label="$t('搜索作品、内容标题或文件名')"
            @input="onKeyword"
            @keydown.esc.prevent="onSearchEscape"
          />
          <kbd v-if="!store.keyword" class="search__kbd">Ctrl K</kbd>
          <button v-if="store.keyword" class="search__clear" :title="$t('清空搜索')" :aria-label="$t('清空搜索')" @click="clearKeyword">
            <X :size="14" />
          </button>
        </div>
        <VideoFilters :model-value="store.filters" @update:model-value="store.setFilters" />
        <button
          v-if="store.inHentaiScope"
          type="button"
          class="toolbar-btn"
          :class="{ 'toolbar-btn--active': hentaiFilterKeys.length > 0 }"
          :aria-pressed="hentaiFilterKeys.length > 0"
          :title="$t('按影片属性、人物关系、剧情题材等 7 大分组筛选里番')"
          @click="hentaiTagFilterOpen = true"
        >
          <Tags :size="14" />{{ $t('分组标签') }}
          <span v-if="hentaiFilterKeys.length" class="summary-tool__badge">{{ hentaiFilterKeys.length }}</span>
        </button>
        </div>

        <div class="toolbar__actions">
          <button
            v-if="audioScope && !selecting"
            ref="organizeTrigger"
            type="button"
            class="toolbar-btn"
            :disabled="bulkBusy"
            :aria-pressed="selecting"
            @click="toggleSelecting(); bulkOpen = selecting"
          >
            <CheckSquare :size="14" />{{ $t('批量管理') }}
          </button>
          <select v-model="store.sort" class="select" :aria-label="$t('作品排序')" @change="store.load()">
            <option v-for="o in SORTS" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>

          <LibraryToolbarMenu :label="$t('视图')">
          <template v-if="audioScope"><button class="btn btn--subtle" :aria-pressed="audioView==='cards'" @click="audioView='cards'">{{ $t("音频卡片视图") }}</button><button class="btn btn--subtle" :aria-pressed="audioView==='list'" @click="audioView='list'">{{ $t("音频曲目列表") }}</button></template>
          <button v-if="!audioScope" class="btn btn--subtle" :title="compact ? $t('海报视图') : $t('紧凑列表')" :aria-label="compact ? $t('海报视图') : $t('紧凑列表')" :aria-pressed="compact && videoLayout !== 'table'" @click="videoLayout = 'grid'; compact = !compact">
            <List :size="16" />{{ compact ? $t('海报墙') : $t('紧凑列表') }}
          </button>
          <button v-if="!audioScope" type="button" class="btn btn--subtle" :aria-pressed="videoLayout === 'table'" :aria-label="$t('表格视图')" @click="videoLayout = videoLayout === 'table' ? 'grid' : 'table'">
            <Table2 :size="15" />{{ $t('表格视图') }}
          </button>
          <button v-if="!audioScope && !compact && videoLayout !== 'table'" class="btn btn--subtle" :aria-pressed="landscapeMode" :title="$t('按当前影视类型记忆横版或竖版封面比例')" @click="toggleLandscapeMode">
            <RectangleHorizontal :size="15" />{{ landscapeMode ? $t('切回竖版海报') : $t('横版海报视图') }}
          </button>
<label v-if="audioScope ? audioView==='cards' : (!compact && videoLayout !== 'table')">{{ $t("卡片大小") }}<input v-model.number="cardSize" class="card-size" type="range" min="110" max="320" step="10" :title="$t('卡片大小')" :aria-label="$t('卡片大小')" @change="settings.patch({ video_card_size: cardSize })" /></label>
          </LibraryToolbarMenu>
        </div>
      </header>

      <div v-if="!selecting && !audioScope" class="library-summary">
        <div class="storage-pills" role="group" :aria-label="$t('按保存状态筛选')">
          <button
            type="button"
            class="storage-pill"
            :class="{ active: !store.filters.storage || store.filters.storage === 'all' }"
            :aria-pressed="!store.filters.storage || store.filters.storage === 'all'"
            @click="store.setFilters({ ...store.filters, storage: 'all' })"
          >{{ $t('全部') }}<span v-if="store.counts.storage" class="storage-pill__n">{{store.counts.storage.all}}</span></button>
          <button
            type="button"
            class="storage-pill"
            :class="{ active: store.filters.storage === 'local' }"
            :aria-pressed="store.filters.storage === 'local'"
            @click="store.setFilters({ ...store.filters, storage: 'local' })"
          >{{ $t('已存本地') }}<span v-if="store.counts.storage" class="storage-pill__n">{{ store.counts.storage.local + store.counts.storage.partial }}</span></button>
          <button
            type="button"
            class="storage-pill"
            :class="{ active: store.filters.storage === 'remote' }"
            :aria-pressed="store.filters.storage === 'remote'"
            @click="store.setFilters({ ...store.filters, storage: 'remote' })"
          >{{ $t('在线收藏') }}<span v-if="store.counts.storage" class="storage-pill__n">{{ store.counts.storage.remote }}</span></button>
        </div>

        <select v-if="pendingOnly" v-model="issue" class="select" :aria-label="$t('待处理问题类型')"><option value="any">{{ $t('全部问题') }}</option><template v-for="(label,key) in issueLabels" :key="key"><option v-if="key !== '*'" :value="key">{{label}}</option></template></select>

        <div class="summary-tools">
          <button
            ref="organizeTrigger"
            type="button"
            class="toolbar-btn summary-tool"
            :disabled="bulkBusy"
            :aria-pressed="selecting"
            @click="toggleSelecting(); bulkOpen = selecting"
          >
            <CheckSquare :size="14" />{{ $t('批量管理') }}
          </button>
          <button
            type="button"
            class="toolbar-btn summary-tool"
            :class="{ 'toolbar-btn--active': pendingOnly }"
            :title="$t('补海报、本地截帧补封面与异常筛查')"
            @click="toolsModal = 'issues'"
          >
            <AlertCircle :size="14" />{{ $t('问题处理') }}
            <span v-if="pendingItems.length" class="summary-tool__badge">{{ pendingItems.length }}</span>
          </button>
          <button
            type="button"
            class="toolbar-btn summary-tool"
            :disabled="store.queryPending || bulkBusy || !shownItems.length"
            :title="$t('AI 归并整理、统一移动目录归位与旧目录规范化')"
            @click="toolsModal = 'organize'"
          >
            <Sparkles :size="14" />{{ $t('智能整理') }}
          </button>
          <button
            v-if="seriesScope"
            type="button"
            class="toolbar-btn summary-tool"
            :title="$t('检查剧集与里番新集更新及查看结果')"
            @click="toolsModal = 'updates'"
          >
            <RefreshCw :size="14" />{{ $t('剧集更新') }}
          </button>
        </div>
      </div>
      <div v-else-if="selecting && trackMode" class="library-summary"><span>{{ $t('已选 {p0} 首曲目',{p0:selectedTracks.length}) }}</span><button class="btn btn--ghost" @click="selectAll">{{ $t('全选') }}</button><button class="btn btn--ghost" @click="clearSelection">{{ $t('清空') }}</button><button class="btn btn--danger" :disabled="!selectedTracks.length || bulkBusy || store.queryPending" @click="removeTracks">{{ $t('移除') }}</button><button class="btn btn--ghost" @click="toggleSelecting">{{ $t('完成') }}</button></div>
      <VideoBulkPanel v-else-if="selecting" :audio="audioScope" :ids="selectedWorks.map(item=>item.id)" :total="shownItems.length" :page-count="pagedItems.length" :pending="store.queryPending" :groups="(store.counts.scoped_collections || []).map(row=>row.name).filter(Boolean)" @busy="bulkBusy=$event" @changed="store.reload" @remove="requestRemoval" @all="selectAll" @all-page="selectPage" @clear="clearSelection" @create="organize('organize')" @organize="requestAgent" @move="requestLayout" @review="reviewSelected" @exit="toggleSelecting" />
      <div v-if="!selecting && (store.hasFilters || store.tag || store.keyword || hentaiFilterKeys.length || pendingOnly)" class="filter-chips">
        <button v-if="pendingOnly" class="btn btn--subtle" @click="pendingOnly = false">{{ $t('仅看待处理') }} ×</button>
        <button v-for="hk in hentaiFilterKeys" :key="'ht:' + hk" class="btn btn--subtle" @click="hentaiFilterKeys = hentaiFilterKeys.filter(k => k !== hk)"># {{ hentaiTagByKey.get(hk)?.zhCN || hk }} ×</button>
        <button v-if="store.tag" class="btn btn--subtle" @click="store.toggleTag(store.tag)"># {{store.tag}} ×</button><button v-if="store.keyword" class="btn btn--subtle" @click="clearKeyword">{{store.keyword}} ×</button><button v-if="store.filters.publishedFrom || store.filters.publishedTo" class="btn btn--subtle" @click="store.setFilters({...store.filters,publishedFrom:'',publishedTo:''})">{{store.filters.publishedFrom || '…'}} ～ {{store.filters.publishedTo || '…'}} ×</button><button v-if="store.filters.status" class="btn btn--subtle" @click="store.setFilters({...store.filters,status:''})">{{WATCH_STATUS_LABEL[store.filters.status]}} ×</button><button v-if="store.filters.local" class="btn btn--subtle" @click="store.setFilters({...store.filters,local:''})">{{store.filters.local === 'available' ? $t('有可用视频') : store.filters.local === 'missing' ? $t('文件失联') : $t('无可用视频')}} ×</button><button v-if="store.filters.storage && store.filters.storage !== 'all'" class="btn btn--subtle" @click="store.setFilters({...store.filters,storage:'all'})">{{store.filters.storage === 'local' ? $t('已存本地') : $t('在线收藏')}} ×</button><button class="btn btn--ghost" @click="hentaiFilterKeys = []; clearLibraryFilters()">{{ $t('清空全部') }}</button>
      </div>
      <p v-if="store.queryPending" class="query-status" role="status">{{ store.loadFailed ? $t('读取失败，刷新成功后可继续选择和操作。') : $t('正在更新查询结果，暂不可批量操作。') }} <button class="btn btn--ghost" :disabled="store.loading" @click="store.load()">{{ $t("刷新结果") }}</button></p>
      <Transition name="fade">
        <div v-if="scanning" class="progress">
          <div class="progress__bar"><i :style="{ width: `${busyPercent}%` }" /></div>
          <span class="progress__text truncate">{{ busyText }}</span>
          <button class="btn btn--subtle" :disabled="!operation.running.value || operation.stopping.value || progress?.phase === 'done'" @click="cancelScan">{{ $t("停止") }}</button>
        </div>
      </Transition>

      <section ref="content" class="home__content" :aria-busy="store.loading">
        <AudioLibrary v-if="audioScope && (!store.queryPending || shownItems.length > 0)" :items="shownItems" :view="audioView" :selecting="selecting" :selected-ids="selectedIds" @open="openAudio" @select="selectWork" :selected-track-ids="selectedTracks.map(track=>track.id)" @track-select="selectTrack" @tracks="audioTracks=$event" @visible-works="audioWorkIds=$event"/>
        <template v-else-if="shownItems.length > 0">
          <LibraryTableView
            v-if="videoLayout === 'table'"
            v-model:density="tableDensity"
            v-model:hidden-columns="tableHiddenColumns"
            v-model:sort="tableSort"
            :items="pagedTableItems"
            :total-count="sortedTableItems.length"
            external-sort
            :columns="videoCols"
            :selecting="selecting"
            :selected-ids="selectedIds"
            :disabled="store.queryPending || bulkBusy"
            :caption="$t('影视表格视图')"
            @row-click="(row) => open(row.id)"
            @toggle-select="(id) => selectWork(id)"
            @toggle-select-all="selectedIds.length === selectableIds.length ? clearSelection() : selectAll()"
          />
          <div v-else ref="wallEl" :class="compact ? 'list' : 'wall'">
            <div v-for="v in pagedItems" :key="v.id" class="work-group" :class="{ 'work-group--expanded': expanded[v.id] && !selecting }" :style="expanded[v.id] && !selecting && !compact ? { '--group-span': String(groupSpan(v)) } : undefined">
              <div class="work-card" :class="{ 'work-card--expanded': expanded[v.id] && !selecting }">
                <VideoCard :item="v" :landscape="landscapeMode" :show-published="store.sort === 'published' || store.sort === 'published-asc'" :status="itemStatus(v)" :has-issues="specificPendingReasons(v).length > 0" :has-ignored-issues="ignoredItems.some(i => i.id === v.id)" :recent="recentContent(v)" :selectable="selecting" :locked="store.queryPending || bulkBusy" :selected="selectedIds.includes(v.id)" @select="selectWork" @remove="selectedIds=[$event];removing=true" @open="open" @ignore-issues="ignoreWorkAllIssues" @restore-issues="restoreIgnoredIssue" @poster-error="store.markPosterMissing" />
                <button v-if="v.episode_total > 1 && !selecting" class="collection-expand" :aria-expanded="!!expanded[v.id]" :aria-controls="'collection-' + v.id" @click="toggleCollection(v.id)">{{ expanded[v.id] ? $t('收起单集') : v.matched_content ? $t('命中单集 · 点击展开') : $t('展开 ') + v.episode_total + $t(' 集') }}</button>
              </div>
              <div v-if="expanded[v.id] && !selecting" :id="'collection-' + v.id" class="collection-episodes" role="group" :aria-label="(v.name_zh || v.file_name) + $t('的单集')"><p class="collection-episodes__title">{{ $t("《{p0}》共 {p1} 集", {p0: (v.name_zh || v.file_name), p1: (v.episode_total)}) }}</p>
                <VideoCard v-for="ep in matchingEpisodes(v.id)" :key="ep.id" :item="v" :episode="ep" :landscape="landscapeMode" @open="router.push({ name: 'video-detail', params: { id: v.id }, query: { episode: ep.id } })" />
                <p v-if="!matchingEpisodes(v.id).length" class="collection-empty">{{ $t("当前条件未命中单集；作品本身的资料匹配。") }}</p>
              </div>
            </div>
          </div>
          <PaginationBar :total="shownItems.length" :page="page" :page-size="pageSize" @update:page="changePage" @update:page-size="pageSize = $event" />
        </template>
        <div v-else-if="!store.queryPending" class="empty">
          <h2>{{ emptyHint.title }}</h2>
          <p>{{ emptyHint.desc }}</p>
          <button v-if="store.keyword || store.tag || store.hasFilters || pendingOnly || hentaiFilterKeys.length" class="btn btn--ghost" @click="clearLibraryFilters">{{ $t("清空筛选") }}</button>
        </div>
      </section>
    </main>
    <VideoToolsDialog
      v-if="toolsModal"
      :mode="toolsModal"
      :online-missing-poster-count="onlineMissingPosterIds.length"
      :local-missing-cover-count="localMissingCoverIds.length"
      :missing-file-count="missingFileCount"
      :missing-desc-count="missingDescCount"
      :pending-count="pendingItems.length"
      :pending-only="pendingOnly"
      :ignore-local-missing-desc="ignoreLocalMissingDesc"
      :issue-items="issueItems"
      :ignored-items="ignoredItems"
      :filling-posters="filling"
      :capturing-covers="capturingCovers"
      :normalizing-bundles="normalizingBundles"
      :can-check-all-updates="seriesScope && store.selection.kind === 'group' && store.selection.value === 'all'"
      :can-check-scope-updates="seriesScope && !store.queryPending && shownItems.length > 0"
      :updates-running="videoUpdates.state.value.running"
      :has-scope-items="shownItems.length > 0"
      :busy="store.queryPending || bulkBusy || scanning"
      @close="toolsModal = null"
      @fill-posters="fillPosters"
      @capture-local-covers="captureLocalCovers"
      @toggle-pending="togglePending"
      @toggle-ignore-local-desc="toggleIgnoreLocalDesc"
      @ignore-issue="ignoreWorkIssue"
      @ignore-all-reason="ignoreAllByReason"
      @restore-ignored="restoreIgnoredIssue"
      @restore-all-ignored="restoreAllIgnored"
      @start-agent-organize="requestAgent"
      @start-layout-move="requestLayout"
      @normalize-bundles="normalizeBundles"
      @check-all-updates="videoUpdates.start()"
      @check-scope-updates="videoUpdates.start(shownItems.map(item => item.id))"
      @show-update-results="showUpdateResults"
    />
    <VideoRemovalDialog v-if="removing" :entries="trackMode ? selectedTracks.map(track=>({resourceId:track.resource.id,episodeId:track.episode||undefined})) : undefined" :pending="store.queryPending" :has-local="trackMode ? selectedTracks.some(t => t.resource.storage_state !== 'remote' && t.available !== false) : selectedWorks.some(w => w.storage_state !== 'remote' && (w.available_files ?? 0) > 0)" :can-release-local="!trackMode && selectedWorks.some(w => w.storage_state !== 'remote' && (!!w.remote_source_id || !!w.hanime_id))" @busy="bulkBusy = $event" :resource-ids="trackMode ? [...new Set(selectedTracks.map(track=>track.resource.id))] : selectedIds" @close="removing = false" @changed="clearSelection(); store.reload()" />
    <DownloadPanel v-if="workflow.open.value" @close="workflow.open.value = false" />
    <VideoLayoutDialog v-if="layoutIds" :pending="store.queryPending" @busy="bulkBusy = $event" :ids="layoutIds" @close="layoutIds = null" @changed="store.reload" />
    <OrganizePanel v-if="organizeMode" :mode="organizeMode" :works="organizeWorks" :return-focus="organizeReturnFocus" @close="organizeMode = ''" @changed="store.reload" />
    <HentaiTagFilter
      v-if="hentaiTagFilterOpen && store.inHentaiScope"
      v-model="hentaiFilterKeys"
      :items="visibleItems"
      @close="hentaiTagFilterOpen = false"
    />
    <MobileWatchDialog :open="mobileWatchOpen" @close="mobileWatchOpen = false" />
  </div>
</template>

<style scoped>
.filter-chips{display:flex;flex-wrap:wrap;gap:5px;padding:6px 20px;font-size:12px;border-bottom:1px solid var(--divider)}
.query-status{flex:none;margin:0;padding:6px 20px;font-size:12px;color:var(--text-sub)}
.storage-pills {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--divider);
  background: var(--bg-card);
}
.storage-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: calc(var(--radius-btn) - 2px);
  font-size: var(--fs-tag);
  color: var(--text-sub);
  transition: background var(--t-fast), color var(--t-fast);
}
.storage-pill:hover { color: var(--text-main); }
.storage-pill.active { background: var(--active-surface); color: var(--text-main); font-weight: 500; }
.storage-pill__n { font-size: 10px; opacity: 0.72; font-variant-numeric: tabular-nums; }
.summary-tools { margin-left: auto; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.toolbar-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 11px;
  border: 1px solid var(--divider-strong);
  border-radius: var(--radius-btn);
  background: var(--bg-card);
  color: var(--text-main);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background var(--t-fast), border-color var(--t-fast), color var(--t-fast);
}
.toolbar-btn:hover:not(:disabled) {
  border-color: var(--accent);
  background: var(--active-surface);
  color: var(--text-main);
}
.toolbar-btn--active {
  border-color: var(--accent);
  background: var(--active-surface);
  color: var(--accent-ink);
}
.toolbar-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.summary-tool { display: inline-flex; align-items: center; gap: 5px; }
.summary-tool__badge { display: inline-flex; align-items: center; justify-content: center; min-width: 17px; height: 17px; padding: 0 5px; border-radius: 999px; background: var(--accent); color: var(--media-ink); font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
.work-group, .work-card { min-width: 0; }
.wall .work-group--expanded {
  position: relative;
  z-index: 1;
  grid-column: span var(--group-span, 2);
  display: grid;
  grid-template-columns: repeat(var(--group-span, 2), minmax(0, 1fr));
  grid-template-columns: subgrid;
  row-gap: 14px;
}
.wall .work-group--expanded::before {
  content: '';
  position: absolute;
  inset: -6px;
  z-index: -1;
  border-radius: calc(var(--radius-card, 10px) + 6px);
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--card-border));
  background: color-mix(in srgb, var(--bg-card) 84%, transparent);
  pointer-events: none;
}
.wall .collection-episodes { display: contents; }
.wall .collection-episodes__title {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.list .collection-episodes__title { grid-column: 1 / -1; margin: 0; font-size: var(--fs-tag); color: var(--text-sub); }
.collection-expand { width: 100%; padding: 7px 9px; margin-top: 4px; border-radius: var(--radius-btn); color: var(--text-sub); font-size: 12px; transition: background var(--t-fast), color var(--t-fast); }
.collection-expand:hover, .work-card--expanded .collection-expand { background: var(--active-surface); color: var(--accent-ink, var(--accent)); }
.collection-empty { grid-column: 1 / -1; align-self: center; padding: 12px; color: var(--text-sub); font-size: var(--fs-tag); }
.wall .collection-empty { grid-column: span max(1, calc(var(--group-span, 2) - 1)); }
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
  gap: 16px;
  padding: 14px 20px 12px;
  flex-wrap: wrap;
}

.toolbar__title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 120px;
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

.search {
  position: relative;
  flex: 1;
  max-width: 420px;
  display: flex;
  align-items: center;
}
.library-search { display:flex; align-items:center; gap:8px; flex:1; min-width:260px; }
.library-search .search { min-width:80px; max-width:none; }

.search__icon {
  position: absolute;
  left: 10px;
  color: var(--text-faint);
}

.search__input {
  width: 100%;
  height: 30px;
  padding: 0 30px 0 32px;
  border-radius: var(--radius-input);
  background: var(--bg-card);
  border: 1px solid var(--card-border);
  color: var(--text-main);
  font-size: var(--fs-body);
  text-overflow: ellipsis;
  outline: none;
}
.search__input:placeholder-shown {
  padding-right: 58px;
}
.search__input:focus {
  border-color: var(--accent-ink);
}

.search__clear {
  position: absolute;
  right: 8px;
  color: var(--text-faint);
}
.search__clear:hover {
  color: var(--text-main);
}
.search__kbd {
  position: absolute;
  right: 10px;
  font: 10px var(--font-mono);
  color: var(--text-faint);
  border: 1px solid var(--divider);
  border-radius: 4px;
  padding: 2px 4px;
  pointer-events: none;
}


.toolbar__actions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-left: auto;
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

.progress {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 0 20px 12px;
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
  max-width: 40%;
  font-size: var(--fs-tag);
  color: var(--text-sub);
}

.home__content {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 20px 24px;
}

/* 海报墙。和游戏封面墙同一个格子尺寸 —— 两个库并排看时格子不该跳 */
.wall {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(var(--card-min, 150px), 1fr));
  gap: 18px 14px;
  align-content: start;
}

.list { display: flex; flex-direction: column; gap: 2px; }
.list .work-group--expanded { border: 1px solid color-mix(in srgb, var(--accent) 42%, var(--card-border)); border-radius: var(--radius-card, 10px); padding: 4px 10px 12px; margin-block: 4px; background: color-mix(in srgb, var(--bg-card) 75%, transparent); }
.list .work-card :deep(.card) { padding: 8px 10px; border-bottom: 1px solid var(--divider); }
.list .work-group--expanded .work-card :deep(.card) { border-bottom-color: transparent; }
.list .work-card :deep(.card__open) { display: grid; grid-template-columns: 56px minmax(0, 1fr); align-items: center; gap: 12px; }
.list .work-card :deep(.card__poster) { width: 56px; aspect-ratio: 2 / 3; border-radius: 4px; }
.list .work-card :deep(.card__type) { display: none; }
.list .work-card :deep(.card__initial) { font-size: 20px; }
.list .work-card :deep(.card__name), .list .work-card :deep(.card__meta) { min-width: 0; min-height: 0; }
.list .collection-episodes { display: grid; grid-template-columns: repeat(auto-fill, minmax(var(--card-min, 150px), 1fr)); gap: 18px 14px; padding-block: 10px 4px; }
.card-size { width: 90px; accent-color: var(--accent-ink); }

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
.home {  }
.library-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 0 20px 12px; font-size: var(--fs-tag); color: var(--text-sub); }
.library-summary .selection-action { margin-left: auto; color: var(--text-main); text-decoration: underline; }
.library-summary__actions { margin-left: auto; display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.library-summary__actions button, .library-summary .selection-action { margin-left: 0; min-height: 28px; }
.library-summary__actions .import-pending { display: inline-flex; align-items: center; gap: 4px; color: var(--accent-ink); text-decoration: none; }
.library-summary button:disabled { opacity: .5; cursor: default; }
.scan-results { margin: 0 0 16px; padding: 12px; border: 1px solid var(--divider); border-radius: var(--radius-input); background: var(--bg-card); color: var(--text-sub); font-size: var(--fs-tag); }
.scan-results summary { cursor: pointer; color: var(--text-main); }
.scan-results > p { margin-top: 8px; line-height: 1.6; }
.scan-results ul { padding: 0; list-style: none; max-height: 260px; overflow-y: auto; }
.scan-results li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; padding: 10px 0; border-top: 1px solid var(--divider); overflow-wrap: anywhere; }
.scan-results li strong { color: var(--text-main); font-weight: 500; }
.scan-results__path { flex: 1; min-width: 0; font-family: var(--font-mono); }
.scan-results li p, .scan-results li small { flex-basis: 100%; line-height: 1.6; }
.scan-results li > div { display: flex; gap: 14px; }
.scan-results button { min-height: 28px; color: var(--text-main); text-decoration: underline; text-underline-offset: 3px; }
.home :is(button, input, select, summary):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (max-width: 1150px) {
  .library-search { order: 3; flex-basis: 100%; max-width: none; min-width:0; }
  .toolbar { gap: 10px; padding-inline: 16px; }
  .toolbar__title { min-width: 0; }
  .toolbar__title h1 { max-width: 130px; white-space: normal; overflow-wrap: anywhere; }
  .toolbar__actions { gap: 5px; flex-wrap: wrap; }
  .home__content { padding-inline: 16px; }
}
</style>
