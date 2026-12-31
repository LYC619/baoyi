<script setup lang="ts">
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ArrowLeft, BookmarkPlus, ChevronDown, ChevronRight, Clock, Cpu, Globe, Plus, Rss, Search, Settings2, Sparkles, Terminal, Heart, Play, Download, RefreshCw, Film, FolderOpen, Trash2, Upload, X } from 'lucide-vue-next'
import { pendingDiscoveryDownload, pendingWebAddress } from '@/composables/useVideoDiscovery'
import type { DiscoveryCard, DiscoveryMark, DiscoverySourceSummary } from '@/types/video-discovery'
import type { VideoSourceSummary } from '@/types/video-source'
import DiscoveryPoster from '@/components/video/DiscoveryPoster.vue'
import DiscoveryDetail from '@/components/video/DiscoveryDetail.vue'
import DiscoveryPlayer from '@/components/video/DiscoveryPlayer.vue'
import DownloadPanel from '@/components/video/DownloadPanel.vue'
import WebSourceEntry from '@/components/video/WebSourceEntry.vue'
import VideoSourceBrowser from '@/components/video/VideoSourceBrowser.vue'
import VideoSourceManageDialog from '@/components/video/VideoSourceManageDialog.vue'
import VideoCollectDialog, { type CollectDialogChoice } from '@/components/video/VideoCollectDialog.vue'
import { tr } from '@/i18n'
import { errorMessage, plain } from '@/utils'
const router = useRouter(), api = window.baoyi.video.discovery
const sources = ref<DiscoverySourceSummary[]>([]), sourceId = ref(localStorage.getItem('baoyi.video.lastSource') || ''), cards = ref<DiscoveryCard[]>([])
const unifiedSources = ref<VideoSourceSummary[]>([])
const platformSources = computed(() => unifiedSources.value.filter(s => s.kind !== 'catalogue'))
const visibleCatalogueSources = computed(() => sources.value.filter(s => !s.disabled))
const sidebarQuery = ref('')
const collapsedGroups = ref<Record<string, boolean>>({})
const manageInitialTab = ref<'list' | 'smart'>('list')

function openManageDialog(initial: 'list' | 'smart' = 'list') {
  manageInitialTab.value = initial
  manageSourcesOpen.value = true
}

function toggleGroup(key: string) {
  collapsedGroups.value = { ...collapsedGroups.value, [key]: !collapsedGroups.value[key] }
}

function isGroupExpanded(key: string): boolean {
  if (sidebarQuery.value.trim()) return true
  return !collapsedGroups.value[key]
}

const totalSidebarSources = computed(() => platformSources.value.length + visibleCatalogueSources.value.length)

function matchSidebar(name: string, extra = ''): boolean {
  const kw = sidebarQuery.value.trim().toLowerCase()
  if (!kw) return true
  return name.toLowerCase().includes(kw) || extra.toLowerCase().includes(kw)
}

const builtinSources = computed(() =>
  platformSources.value.filter(s => s.kind === 'builtin' && matchSidebar(s.name, s.id))
)
const subscriptionSources = computed(() =>
  platformSources.value.filter(s => (s.kind === 'tvbox' || s.kind === 'maccms') && matchSidebar(s.name, s.description || ''))
)
const pluginAndCrawlerSources = computed(() =>
  platformSources.value.filter(s => (s.kind === 'js-plugin' || s.kind === 'crawler-v3') && matchSidebar(s.name, s.description || ''))
)
const filteredCatalogueSources = computed(() =>
  visibleCatalogueSources.value.filter(item => matchSidebar(item.name, item.homeUrl || ''))
)
const sidebarHasAnyMatch = computed(() =>
  builtinSources.value.length > 0 ||
  subscriptionSources.value.length > 0 ||
  pluginAndCrawlerSources.value.length > 0 ||
  filteredCatalogueSources.value.length > 0 ||
  !sidebarQuery.value.trim()
)

const activeUnifiedSource = computed(() =>
  sourceId.value.startsWith('vs:') ? platformSources.value.find(s => s.id === sourceId.value.slice(3)) ?? null : null
)
function sourceKindBadge(kind: VideoSourceSummary['kind']): string {
  if (kind === 'builtin') return tr('内置源')
  if (kind === 'js-plugin') return tr('插件')
  if (kind === 'maccms') return tr('接口')
  if (kind === 'tvbox') return tr('订阅')
  if (kind === 'crawler-v3') return tr('爬虫')
  return tr('目录')
}
const collectTarget = ref<DiscoveryCard | null>(null), collectBusy = ref(false), collectError = ref('')
const manageSourcesOpen = ref(false)
const query = ref(''), tag = ref(''), board = ref(''), status = ref('all'), sort = ref('source'), limit = ref(60)
const detailError = ref('')
const failureMessage = (cause: unknown) => errorMessage(cause)
const error = ref(''), busy = ref(false), importing = ref(false), marking = ref(false), removing = ref(false)
const selected = ref<DiscoveryCard | null>(null), download = pendingDiscoveryDownload
const playing = ref<DiscoveryCard | null>(null), onlineBusy = ref(false), detailBusy = ref(false)
const source = computed(() => sources.value.find(value => value.id === sourceId.value))
const sniffedCount = ref(0)
let unsubscribeSniffCount: (() => void) | undefined
const tags = computed(() => [...new Set(cards.value.flatMap(card => card.entry.tags))].sort())
const boards = computed(() => [...new Set(cards.value.flatMap(card => card.entry.rankings.map(rank => rank.name + (rank.period ? ' · ' + rank.period : ''))))].sort())
const searchKey = (text: string) => text.normalize('NFKC').toLocaleLowerCase().replace(/[\s_—–-]+/g, '')
const filtered = computed(() => {
  const needle = searchKey(query.value)
  const results = cards.value.filter(card => (!needle || searchKey([card.entry.title, card.entry.code, ...card.entry.tags].join(' ')).includes(needle))
    && (!tag.value || card.entry.tags.includes(tag.value))
    && (!board.value || card.entry.rankings.some(rank => rank.name + (rank.period ? ' · ' + rank.period : '') === board.value))
    && (status.value === 'all' || status.value === 'favorite' && card.mark.favorite || status.value === 'watched' && card.mark.watched || status.value === 'local' && card.resourceId || status.value === 'downloadable' && card.entry.downloads.length))
  if (sort.value === 'year') results.sort((a, b) => b.entry.year - a.entry.year)
  if (sort.value === 'title') results.sort((a, b) => a.entry.title.localeCompare(b.entry.title, 'zh'))
  if (sort.value === 'rating') results.sort((a, b) => (b.entry.rating ? b.entry.rating.value / b.entry.rating.scale : -1) - (a.entry.rating ? a.entry.rating.value / a.entry.rating.scale : -1))
  return results
})
let sourceScope = new AbortController(), libraryUnsubscribe: (() => void) | undefined
const readEntries = latestOnly((id:string|null)=>id?api.entries(id):Promise.resolve([]))
const readDetail = latestOnly((id:string,entryId:string)=>api.online.detail({sourceId:id,entryId}))
let markQueue = Promise.resolve()
async function loadSources(prefer = sourceId.value) {
  const [disc, unified] = await Promise.all([
    api.sources(),
    window.baoyi.video.sources.list().catch(() => [] as VideoSourceSummary[])
  ])
  sources.value = disc
  unifiedSources.value = unified
  if (prefer.startsWith('vs:') && unified.some(item => item.kind !== 'catalogue' && 'vs:' + item.id === prefer)) {
    sourceId.value = prefer
    return
  }
  sourceId.value = disc.some(item => !item.disabled && item.id === prefer) ? prefer : unified.find(item=>item.enabled && (item.capabilities.home || item.kind==='crawler-v3')) ? 'vs:' + unified.find(item=>item.enabled && (item.capabilities.home || item.kind==='crawler-v3'))!.id : disc.find(item=>!item.disabled)?.id || ''
}
async function confirmDiscoveryCollect(choice: CollectDialogChoice) {
  const card = collectTarget.value
  if (!card || !source.value) return
  collectBusy.value = true
  collectError.value = ''
  try {
    const outcome = await window.baoyi.video.sources.collect(plain({
      sourceId: 'catalogue:' + source.value.id,
      itemId: card.entry.id,
      title: card.entry.title,
      description: card.entry.description || '',
      coverUrl: card.entry.coverUrl || '',
      playUrl: card.entry.mediaUrl || card.entry.playUrl || '',
      pageUrl: card.entry.pageUrl || '',
      year: card.entry.year || undefined,
      rating: card.entry.rating ? Math.round((card.entry.rating.value / card.entry.rating.scale) * 10 * 10) / 10 : undefined,
      category: choice.category,
      collectionName: choice.collectionName || undefined,
      tags: [...new Set([...(card.entry.tags || []), ...choice.tags])]
    }))
    card.resourceId = outcome.resourceId
    card.storageState = 'remote'
    collectTarget.value = null
    useToast().success(tr('已加入影视库（在线收藏）'))
  } catch (cause) {
    collectError.value = failureMessage(cause)
  } finally {
    collectBusy.value = false
  }
}
async function loadEntries() {
  sourceScope.abort(); sourceScope = new AbortController(); selected.value = null; playing.value = null; detailBusy.value = false; detailError.value = ''; removing.value = false; cards.value = []; error.value = ''
  query.value = ''; tag.value = ''; board.value = ''; status.value = 'all'; limit.value = 60
  busy.value = true
  try { const values = await readEntries(source.value?sourceId.value:null); if (values===STALE)return; cards.value = values }
  catch (cause) { error.value = failureMessage(cause) }
  busy.value = false
}
watch(sourceId, value => {localStorage.setItem('baoyi.video.lastSource',value);void loadEntries()})
watch(download, value => { if (value) { playing.value = null; selected.value = null } })
watch(pendingWebAddress, value => { if (value !== null) { sourceId.value = ''; selected.value = null; download.value = null } })
watch([query, tag, board, status, sort], () => { limit.value = 60 })
async function importSource() {
  importing.value = true; error.value = ''
  try { const result = await api.importSource(); if (result) { await loadSources(result.id); await loadEntries() } }
  catch (cause) { error.value = failureMessage(cause) }
  finally { importing.value = false }
}
async function action(run: () => Promise<unknown>) {
  error.value = ''
  try { await run() } catch (cause) { error.value = failureMessage(cause) }
}
function mark(card: DiscoveryCard, patch: Partial<DiscoveryMark>) {
  const id = sourceId.value
  marking.value = true
  markQueue = markQueue.then(async () => {
    try { const result = await api.mark({ sourceId: id, entryId: card.entry.id }, patch); card.mark = result }
    catch (cause) { error.value = failureMessage(cause) }
  }).finally(() => { marking.value = false })
}
async function connected(result: DiscoverySourceSummary) { await action(async () => { await loadSources(result.id) }) }
async function updateOnline(mode: 'refresh' | 'next') {
  if (onlineBusy.value) return
  const id = sourceId.value; onlineBusy.value = true; error.value = ''
  try {
    await api.online[mode](id)
    const summaries = await api.sources(), values = await api.entries(id)
    sources.value = summaries
    if (sourceId.value === id) cards.value = values
  } catch (cause) { if (sourceId.value === id) error.value = failureMessage(cause) }
  finally { onlineBusy.value = false }
}
async function enrich(card: DiscoveryCard) {
  if (!source.value?.online) return
  const id = sourceId.value, {signal} = sourceScope
  detailBusy.value = true; detailError.value = ''
  try {
    const updated = await readDetail(id,card.entry.id)
    if(updated===STALE||signal.aborted)return
    card.entry = updated.entry; card.resourceId = updated.resourceId
  } catch (cause) { if (!signal.aborted) detailError.value = failureMessage(cause) }
  if (!signal.aborted) detailBusy.value = false
}
function showDetail(card: DiscoveryCard) { error.value = ''; playing.value = null; selected.value = card; void enrich(card) }
async function save(card: DiscoveryCard) {
  const id = sourceId.value
  if (source.value?.online && !card.entry.downloads.length) {
    selected.value = card; await enrich(card)
    if (selected.value !== card || sourceId.value !== id) return
  }
  // JAVDB 资料站没有下载文件，但可以在线解析片源后下载入库。
  const canOnline = source.value?.online?.adapter === 'javdb' && !!card.entry.code
  if (!card.entry.downloads.length && !canOnline) return
  selected.value = null; playing.value = null; download.value = { sourceId: id, entryId: card.entry.id }
}
function open(card?: DiscoveryCard, mode: 'page' | 'play' = 'page') {
  if (mode === 'play' && card) {
    if (card.entry.mediaUrl) { selected.value = null; playing.value = card; void enrich(card); return }
    // 资料站（如 JAVDB）只给番号，没有可内播文件：按番号去在线播放站搜索页。
    if (card.entry.code && source.value?.online) { void action(() => api.playExternal({ sourceId: sourceId.value, entryId: card.entry.id })); return }
  }
  void action(() => api.open(sourceId.value, card?.entry.id, mode))
}
async function remove() { await action(async () => { await api.removeSource(sourceId.value); await loadSources(); await loadEntries() }) }
async function refreshLocal() {
  const id = sourceId.value
  if (!source.value) return
  try {
    const values = await api.entries(id)
    if (sourceId.value !== id) return
    for (const card of cards.value) card.resourceId = values.find(value => value.entry.id === card.entry.id)?.resourceId || ''
  } catch (cause) { useToast().error(errorMessage(cause)) }
}
onMounted(async () => {
  await action(() => loadSources(download.value?.sourceId))
  const unsubscribeLibrary = window.baoyi.video.onLibraryChanged(() => { void refreshLocal() })
  const unsubscribeProgress = window.baoyi.video.onProgressChanged(() => { void refreshLocal() })
  libraryUnsubscribe = () => { unsubscribeLibrary(); unsubscribeProgress() }
  void api.web.streams().then((list) => { sniffedCount.value = list.length }).catch(() => {})
  unsubscribeSniffCount = api.web.onStreamsChanged((list) => { sniffedCount.value = list.length })
})
onBeforeUnmount(() => { sourceScope.abort(); libraryUnsubscribe?.(); unsubscribeSniffCount?.() })
</script>
<template>
  <div class="discovery-page">
    <aside class="discovery-sidebar">
      <div class="sidebar-top">
        <div class="sidebar-topRow">
          <button class="btn btn--ghost back" @click="router.push({ name: 'video-home' })">
            <ArrowLeft :size="15" />{{ $t("影视库") }}
          </button>
          <button
            type="button"
            class="icon-action"
            :title="$t('查看观看历史')"
            :aria-label="$t('观看历史')"
            @click="router.push({ name: 'video-home', query: { view: 'history' } })"
          >
            <Clock :size="15" />
          </button>
          <button
            type="button"
            class="icon-action sidebar-addBtn"
            :title="$t('智能导入视频源')"
            :aria-label="$t('智能导入视频源')"
            @click="openManageDialog('smart')"
          >
            <Plus :size="16" />
          </button>
        </div>

        <label v-if="totalSidebarSources >= 4" class="sidebar-search">
          <Search :size="13" />
          <input
            v-model="sidebarQuery"
            :placeholder="$t('搜索视频源…')"
            :aria-label="$t('搜索视频源')"
          />
          <button
            v-if="sidebarQuery"
            type="button"
            class="sidebar-searchClear"
            :aria-label="$t('清空搜索')"
            @click="sidebarQuery = ''"
          >
            <X :size="12" />
          </button>
        </label>
      </div>

      <div class="sidebar-scroll">
        <p v-if="!sidebarHasAnyMatch" class="sidebar-empty">{{ $t('没有匹配的视频源') }}</p>

        <!-- Group 1: Built-in Platforms -->
        <section v-if="builtinSources.length" class="sidebar-group">
          <button type="button" class="source-heading" :aria-expanded="isGroupExpanded('builtin')" @click="toggleGroup('builtin')">
            <span class="source-heading__left">
              <ChevronDown v-if="isGroupExpanded('builtin')" :size="13" />
              <ChevronRight v-else :size="13" />
              {{ $t('内置源') }}
            </span>
            <em class="source-heading__count">{{ builtinSources.length }}</em>
          </button>
          <nav v-show="isGroupExpanded('builtin')" :aria-label="$t('内置源')">
            <button
              v-for="us in builtinSources"
              :key="us.id"
              :title="us.name"
              :class="['source-row', { active: sourceId === 'vs:' + us.id }]"
              :aria-pressed="sourceId === 'vs:' + us.id"
              @click="sourceId = 'vs:' + us.id"
            >
              <Sparkles :size="14" class="source-row__icon" />
              <span class="source-row__name">{{ us.name }}</span>
              <small>{{ sourceKindBadge(us.kind) }}</small>
            </button>
          </nav>
        </section>

        <!-- Group 2: Subscriptions & MacCMS APIs -->
        <section v-if="subscriptionSources.length" class="sidebar-group">
          <button type="button" class="source-heading" :aria-expanded="isGroupExpanded('sub')" @click="toggleGroup('sub')">
            <span class="source-heading__left">
              <ChevronDown v-if="isGroupExpanded('sub')" :size="13" />
              <ChevronRight v-else :size="13" />
              {{ $t('订阅源') }}
            </span>
            <em class="source-heading__count">{{ subscriptionSources.length }}</em>
          </button>
          <nav v-show="isGroupExpanded('sub')" :aria-label="$t('订阅源')">
            <button
              v-for="us in subscriptionSources"
              :key="us.id"
              :title="us.description ? `${us.name} · ${us.description}` : us.name"
              :class="['source-row', { active: sourceId === 'vs:' + us.id }]"
              :aria-pressed="sourceId === 'vs:' + us.id"
              @click="sourceId = 'vs:' + us.id"
            >
              <Rss :size="14" class="source-row__icon" />
              <span class="source-row__name">{{ us.name }}</span>
              <small>{{ sourceKindBadge(us.kind) }}</small>
            </button>
          </nav>
        </section>

        <!-- Group 3: Plugins & Crawlers -->
        <section v-if="pluginAndCrawlerSources.length" class="sidebar-group">
          <button type="button" class="source-heading" :aria-expanded="isGroupExpanded('ext')" @click="toggleGroup('ext')">
            <span class="source-heading__left">
              <ChevronDown v-if="isGroupExpanded('ext')" :size="13" />
              <ChevronRight v-else :size="13" />
              {{ $t('插件源') }}
            </span>
            <em class="source-heading__count">{{ pluginAndCrawlerSources.length }}</em>
          </button>
          <nav v-show="isGroupExpanded('ext')" :aria-label="$t('插件源')">
            <button
              v-for="us in pluginAndCrawlerSources"
              :key="us.id"
              :title="us.description ? `${us.name} · ${us.description}` : us.name"
              :class="['source-row', { active: sourceId === 'vs:' + us.id }]"
              :aria-pressed="sourceId === 'vs:' + us.id"
              @click="sourceId = 'vs:' + us.id"
            >
              <Terminal v-if="us.kind === 'crawler-v3'" :size="14" class="source-row__icon" />
              <Cpu v-else :size="14" class="source-row__icon" />
              <span class="source-row__name">{{ us.name }}</span>
              <small>{{ sourceKindBadge(us.kind) }}</small>
            </button>
          </nav>
        </section>

        <!-- Group 4: Web Browse & Local Catalogue Sources -->
        <section v-if="!sidebarQuery.trim() || filteredCatalogueSources.length" class="sidebar-group">
          <button type="button" class="source-heading" :aria-expanded="isGroupExpanded('web')" @click="toggleGroup('web')">
            <span class="source-heading__left">
              <ChevronDown v-if="isGroupExpanded('web')" :size="13" />
              <ChevronRight v-else :size="13" />
              {{ $t('网页片单') }}
            </span>
            <em class="source-heading__count">{{ filteredCatalogueSources.length + (sidebarQuery.trim() ? 0 : 1) }}</em>
          </button>
          <nav v-show="isGroupExpanded('web')" :aria-label="$t('网页片单')">
            <button
              v-if="!sidebarQuery.trim()"
              :class="['source-row', { active: sourceId === '' }]"
              :aria-pressed="sourceId === ''"
              @click="sourceId = ''"
            >
              <Globe :size="14" class="source-row__icon" />
              <span class="source-row__name">{{ $t("在线浏览") }}</span>
              <small>{{ sniffedCount ? $t('{p0} 流', { p0: sniffedCount }) : $t('嗅探') }}</small>
            </button>
            <button
              v-for="item in filteredCatalogueSources"
              :key="item.id"
              :title="item.name"
              :class="['source-row', { active: sourceId === item.id }]"
              :aria-pressed="sourceId === item.id"
              @click="sourceId = item.id"
            >
              <FolderOpen :size="14" class="source-row__icon" />
              <span class="source-row__name">{{ item.name }}</span>
              <small>{{ item.count }}</small>
            </button>
          </nav>
        </section>
      </div>

      <div class="source-sidebar-bottom">
        <button class="btn btn--primary sidebar-footBtn" @click="openManageDialog('list')">
          <Settings2 :size="14" />{{ $t('管理视频源') }}
        </button>
        <button class="btn btn--ghost sidebar-footBtn" :disabled="importing" @click="importSource">
          <Plus :size="14" />{{ importing ? $t('正在导入…') : $t('导入来源目录') }}
        </button>
      </div>
    </aside>
    <main class="discovery-main">
      <VideoSourceBrowser v-if="activeUnifiedSource" :key="activeUnifiedSource.id" :source="activeUnifiedSource" />
      <template v-else>
      <header class="discovery-head"><div><p class="eyebrow">{{ $t("发现 · 选择 · 保存") }}</p><h1>{{ source?.name || $t('找视频') }}</h1><p class="head-description">{{ source ? source.count + $t(' 部作品 · 目录保存在本地') : $t('从一个来源开始浏览，留下值得再看的作品。') }}</p></div>
        <div v-if="source" class="header-actions"><button class="btn btn--ghost" :disabled="busy || onlineBusy" @click="source.online ? updateOnline('refresh') : loadEntries()"><RefreshCw :size="15" />{{ source.online ? $t('刷新来源') : $t('刷新视图') }}</button><button class="btn btn--subtle" :disabled="!source.homeUrl" @click="open()"><Globe :size="15" />{{ $t("来源主页") }}</button><button class="icon-action" :title="$t('导出来源目录')" :aria-label="$t('导出来源目录')" @click="action(() => api.exportSource(sourceId))"><Upload :size="17" /></button><button class="icon-action" :title="$t('移除来源')" :aria-label="$t('移除来源')" :disabled="onlineBusy" @click="removing = !removing"><Trash2 :size="17" /></button></div>
      </header>
      <p v-if="error" class="discovery-error" role="alert">{{ $systemMessage(error) }}</p>
      <div v-if="removing" class="remove-confirm"><p>{{ $t("移除“{p0}”及其个人标记？已下载的文件和本地作品会保留。", {p0: (source?.name)}) }}</p><button class="btn btn--subtle" @click="removing = false">{{ $t("取消") }}</button><button class="btn btn--danger" @click="remove">{{ $t("确认移除来源") }}</button></div>
      <template v-if="source">
        <div class="discovery-filters"><label class="discovery-search"><Search :size="17" /><input v-model="query" :aria-label="$t('搜索作品')" :placeholder="$t('搜索标题、编号或标签')" /></label>
          <select v-model="tag" class="select" :aria-label="$t('按标签筛选')"><option value="">{{ $t("全部标签") }}</option><option v-for="value in tags" :key="value">{{ value }}</option></select>
          <select v-model="board" class="select" :aria-label="$t('按榜单筛选')"><option value="">{{ $t("全部榜单") }}</option><option v-for="value in boards" :key="value">{{ value }}</option></select>
          <select v-model="sort" class="select" :aria-label="$t('作品排序')"><option value="source">{{ $t("来源顺序") }}</option><option value="year">{{ $t("发行年份") }}</option><option value="rating">{{ $t("来源评分") }}</option><option value="title">{{ $t("作品名称") }}</option></select>
        </div>
        <div class="wall-toolbar"><div class="status-tabs" role="group" :aria-label="$t('作品范围')"><button v-for="item in [['all', $t('全部')], ['favorite', $t('标星')], ['watched', $t('看过')], ['local', $t('本地已有')], ['downloadable', $t('可下载')]]" :key="item[0]" :class="{ active: status === item[0] }" :aria-pressed="status === item[0]" @click="status = item[0]">{{ item[1] }}</button></div><span>{{ $t("{p0} 部作品", {p0: (filtered.length)}) }}</span></div>
        <div v-if="busy" class="discovery-empty" role="status">{{ $t("正在读取来源目录…") }}</div>
        <div v-else-if="!filtered.length" class="discovery-empty"><Film :size="38" :stroke-width="1" /><h2>{{ cards.length ? $t('没有符合条件的作品') : $t('这个来源还没有作品') }}</h2><p>{{ cards.length ? $t('试试其他关键词或筛选条件。') : $t('重新导入更新后的来源目录即可。') }}</p></div>
        <div v-else class="discovery-wall">
          <article v-for="card in filtered.slice(0, limit)" :key="sourceId + ':' + card.entry.id" class="discovery-card">
            <button class="poster-button" :aria-label="$t('查看 ') + card.entry.title" @click="showDetail(card)"><DiscoveryPoster :source-id="sourceId" :entry-id="card.entry.id" :title="card.entry.title" :cover-url="card.entry.coverUrl"><span v-if="card.entry.rankings.length" class="ranking-badge" :title="card.entry.rankings[0].name + ' · ' + card.entry.rankings[0].source">#{{ card.entry.rankings[0].position }} {{ card.entry.rankings[0].name }}</span><span v-if="card.resourceId" class="local-badge" :class="{'local-badge--remote':card.storageState==='remote'}"><FolderOpen :size="11" />{{ card.storageState === 'local' ? $t('已存本地') : card.storageState === 'partial' ? $t('部分已存') : $t('在线收藏') }}</span></DiscoveryPoster></button>
            <div class="card-title"><button @click="showDetail(card)">{{ card.entry.title }}</button><button class="favorite-button" :aria-label="(card.mark.favorite ? $t('取消标星 ') : $t('标星 ')) + card.entry.title" :aria-pressed="card.mark.favorite" :disabled="marking" @click="mark(card, { favorite: !card.mark.favorite })"><Heart :size="16" :fill="card.mark.favorite ? 'currentColor' : 'none'" /></button></div>
            <p class="card-subtitle"><span>{{ card.entry.code || card.entry.year || $t('作品') }}</span><span v-if="card.entry.rating">{{ Number(card.entry.rating.value.toFixed(1)) }} / {{ card.entry.rating.scale }}</span><span v-else-if="card.mark.watched">{{ $t("已看过") }}</span></p>
            <div class="card-actions"><button :disabled="!card.entry.mediaUrl && !card.entry.playUrl && !card.entry.pageUrl && !(card.entry.code && source.online)" @click="open(card, 'play')"><Play :size="12" />{{ $t("观看") }}</button><button @click="collectTarget = card; collectError = ''"><BookmarkPlus :size="12" />{{ card.resourceId ? $t("已在库中") : $t("加入影视库") }}</button><button :disabled="!source.online && !card.entry.downloads.length" :title="card.entry.downloads.length ? $t('选择画质和保存位置') : source.online ? $t('读取详情中的可下载文件') : $t('来源未提供下载文件')" @click="save(card)"><Download :size="12" />{{ $t("下载保存") }}</button></div>
          </article>
        </div>
        <button v-if="filtered.length > limit" class="btn btn--subtle load-more" @click="limit += 60">{{ $t("继续浏览 · 还有 {p0} 部", {p0: (filtered.length - limit)}) }}</button>
        <button v-if="source.online?.nextPageUrl" class="btn btn--subtle load-more" :disabled="onlineBusy" @click="updateOnline('next')">{{ $t("读取下一页") }}</button>
        <p v-if="onlineBusy" class="head-description" role="status">{{ $t("正在读取网页，已有资料会保留…") }}</p>
      </template>
      <WebSourceEntry v-else @connected="connected" />
      </template>
    </main>
    <VideoCollectDialog v-if="collectTarget" mode="collect" :titles="[collectTarget.entry.title]" :default-tags="collectTarget.entry.tags" :busy="collectBusy" :error="collectError" @close="collectTarget = null; collectError = ''" @confirm="confirmDiscoveryCollect" />
    <VideoSourceManageDialog v-if="manageSourcesOpen" :initial-tab="manageInitialTab" @close="manageSourcesOpen = false" @changed="loadSources(sourceId)" @open-source="id => { sourceId = 'vs:' + id; manageSourcesOpen = false }" />
    <DiscoveryDetail v-if="selected && source && !download && !playing" :key="sourceId + selected.entry.id" :source-id="sourceId" :source-name="source.name" :card="selected" :busy="marking" :loading="detailBusy" :error="detailError || error" :retryable="!!detailError && !!source?.online" @retry="enrich(selected!)" @close="selected = null" @mark="mark(selected!, $event)" @play="open(selected!, 'play')" @page="open(selected!)" @download="save(selected!)" @local="router.push({ name: 'video-detail', params: { id: selected!.resourceId } })" />
    <DiscoveryPlayer v-if="playing && !download" :key="sourceId + playing.entry.id" :card="playing" :busy="detailBusy" :error="error" @close="playing = null" @download="save(playing!)" @page="open(playing!, 'page')" />
    <DownloadPanel v-if="download" :key="JSON.stringify(download)" :discovery="download" @close="download = null" />
  </div>
</template>
<style scoped>
.discovery-page { display: flex; height: 100%; min-height: 0; overflow: hidden; color: var(--text-main); }
.discovery-sidebar { width: 244px; flex-shrink: 0; border-right: 1px solid var(--divider); background: var(--bg-side); display: flex; flex-direction: column; overflow: hidden; }
.sidebar-top { padding: 14px 10px 10px; border-bottom: 1px solid var(--divider); display: flex; flex-direction: column; gap: 8px; flex-shrink: 0; }
.sidebar-topRow { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.back { padding: 6px 8px; font-size: 12.5px; }
.sidebar-addBtn { border: 1px solid var(--divider); border-radius: 6px; padding: 5px; }
.sidebar-search { display: flex; align-items: center; gap: 7px; height: 32px; padding: 0 9px; border-radius: 7px; border: 1px solid var(--divider); background: var(--bg-card); color: var(--text-faint); }
.sidebar-search:focus-within { border-color: var(--accent-ink); color: var(--text-sub); }
.sidebar-search input { flex: 1; min-width: 0; border: 0; background: transparent; color: var(--text-main); outline: 0; font-size: 12px; }
.sidebar-searchClear { border: 0; background: transparent; color: var(--text-faint); cursor: pointer; display: inline-flex; padding: 2px; }
.sidebar-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 10px 8px; display: flex; flex-direction: column; gap: 12px; }
.sidebar-scroll::-webkit-scrollbar { width: 5px; }
.sidebar-scroll::-webkit-scrollbar-thumb { background: var(--divider); border-radius: 99px; }
.sidebar-empty { padding: 20px 10px; text-align: center; font-size: 12px; color: var(--text-faint); }
.sidebar-group { display: flex; flex-direction: column; gap: 2px; }
.sidebar-group nav { display: flex; flex-direction: column; gap: 2px; }
.source-heading { width: 100%; display: flex; align-items: center; justify-content: space-between; padding: 4px 8px 5px; border: 0; background: transparent; font-size: 11px; font-weight: 600; color: var(--text-faint); letter-spacing: 0.6px; cursor: pointer; border-radius: 5px; }
.source-heading:hover { color: var(--text-sub); background: var(--hover-surface); }
.source-heading__left { display: inline-flex; align-items: center; gap: 4px; }
.source-heading__count { font-style: normal; font-size: 10px; padding: 1px 6px; border-radius: 99px; background: var(--hover-surface); color: var(--text-faint); font-variant-numeric: tabular-nums; }
.icon-action { padding: 6px; display: inline-flex; background: transparent; border: 0; color: var(--text-sub); border-radius: 5px; cursor: pointer; }
.icon-action:hover { background: var(--hover-surface); color: var(--text-main); }
.source-row { position: relative; width: 100%; display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 9px; border: 0; background: transparent; color: var(--text-sub); cursor: pointer; border-radius: 7px; text-align: left; font-size: 12.5px; transition: background 120ms, color 120ms; }
.source-row:hover { background: var(--hover-surface); color: var(--text-main); }
.source-row__icon { flex-shrink: 0; opacity: 0.75; }
.source-row__name { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.source-row small { flex-shrink: 0; font-size: 10px; color: var(--text-faint); padding: 1px 5px; border-radius: 4px; background: color-mix(in srgb, var(--hover-surface) 75%, transparent); }
.source-row.active { background: var(--active-surface); color: var(--text-main); font-weight: 500; }
.source-row.active::before { content: ''; position: absolute; left: 0; top: 7px; bottom: 7px; width: 3px; border-radius: 0 3px 3px 0; background: var(--accent); }
.source-row.active .source-row__icon { opacity: 1; color: var(--accent-ink); }
.source-sidebar-bottom { flex-shrink: 0; padding: 10px; border-top: 1px solid var(--divider); display: flex; flex-direction: column; gap: 6px; background: var(--bg-side); }
.sidebar-footBtn { width: 100%; justify-content: center; height: 34px; font-size: 12.5px; }
.discovery-main { flex: 1; min-width: 0; overflow-y: auto; padding: 30px 32px 60px; }.discovery-head { display: flex; align-items: center; justify-content: space-between; gap: 20px; margin-bottom: 26px; }.eyebrow { font-size: 10px; letter-spacing: 3px; color: var(--text-faint); margin-bottom: 8px; } h1 { font-family: var(--font-display); font-size: 31px; font-weight: 500; }.head-description { color: var(--text-sub); font-size: 12px; margin-top: 10px; }.header-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.discovery-filters { display: flex; gap: 10px; flex-wrap: wrap; }.discovery-search { display: flex; align-items: center; flex: 1; min-width: 200px; gap: 10px; height: 38px; padding: 0 12px; background: var(--bg-card); border: 1px solid var(--divider); border-radius: 7px; color: var(--text-sub); }.discovery-search input { flex: 1; min-width: 0; background: transparent; color: var(--text-main); border: 0; outline: 0; }.discovery-search:focus-within { border-color: var(--accent-ink); }.discovery-filters .select { max-width: 210px; padding: 8px 10px; background: var(--bg-card); color: var(--text-main); border: 1px solid var(--divider); border-radius: 7px; }
.wall-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 15px; margin: 22px 0; color: var(--text-faint); font-size: 11px; }.status-tabs { display: flex; gap: 18px; flex-wrap: wrap; }.status-tabs button { background: transparent; border: 0; color: var(--text-sub); padding: 7px 0; border-bottom: 2px solid transparent; cursor: pointer; font-size: 12px; }.status-tabs button.active { color: var(--text-main); border-bottom-color: var(--accent-ink); }
.discovery-wall { display: grid; grid-template-columns: repeat(auto-fill, minmax(155px, 1fr)); gap: 27px 20px; }.discovery-card { min-width: 0; }.poster-button { display: block; padding: 0; width: 100%; border: 0; background: transparent; cursor: pointer; text-align: left; border-radius: 8px; transition: transform 150ms; }.poster-button:hover { transform: translateY(-3px); }.ranking-badge { position: absolute; top: 9px; left: 8px; right: 8px; width: fit-content; max-width: calc(100% - 16px); padding: 5px 7px; background: #171721e8; color: #ead7a3; border: 1px solid #bfa36655; font-size: 10px; border-radius: 4px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }.local-badge { position: absolute; left: 8px; bottom: 8px; background: #162b24e8; color: #bbebd2; padding: 4px 6px; font-size: 10px; display: flex; align-items: center; gap: 5px; border-radius: 4px; }
.card-title { display: flex; align-items: flex-start; gap: 8px; margin-top: 12px; }.card-title > button:first-child { flex: 1; text-align: left; font-size: 13px; line-height: 1.6; color: var(--text-main); border: 0; padding: 0; background: transparent; cursor: pointer; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }.favorite-button { padding: 3px 0 3px 5px; border: 0; background: transparent; color: var(--text-faint); cursor: pointer; }.favorite-button[aria-pressed=true] { color: var(--accent-ink); }
.card-subtitle { display: flex; justify-content: space-between; gap: 8px; font-size: 10px; color: var(--text-faint); margin-top: 5px; min-height: 17px; }.card-subtitle span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }.card-actions { display: flex; gap: 14px; margin-top: 7px; }.card-actions button { display: flex; gap: 4px; align-items: center; font-size: 11px; color: var(--text-sub); background: transparent; border: 0; padding: 5px 0; cursor: pointer; }.card-actions button:hover:not(:disabled) { color: var(--accent-ink); }button:disabled { opacity: .45; cursor: default; }
.discovery-empty { min-height: 300px; display: flex; flex-direction: column; justify-content: center; align-items: center; gap: 18px; text-align: center; color: var(--text-sub); padding: 35px; }.discovery-empty h2 { font-family: var(--font-display); font-size: 24px; font-weight: 400; color: var(--text-main); }.discovery-empty p { font-size: 12px; line-height: 2; max-width: 440px; }.welcome { min-height: 55vh; }.load-more { display: block; margin: 32px auto 0; }.discovery-error { padding: 12px 15px; margin-bottom: 18px; background: var(--danger-bg); color: var(--danger); border-radius: 7px; font-size: 12px; overflow-wrap: anywhere; }.remove-confirm { padding: 15px; margin-bottom: 16px; background: var(--bg-card); border: 1px solid var(--divider); border-radius: 8px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }.remove-confirm p { flex: 1; min-width: 200px; font-size: 12px; }
@media(max-width: 1000px) { .discovery-main { padding: 24px 20px; }.discovery-sidebar { width: 180px; }.discovery-head { align-items: flex-start; flex-direction: column; }.discovery-wall { gap: 22px 14px; } }
@media(max-width: 700px) { .discovery-sidebar { width: 145px; padding: 16px 7px; }.source-row { gap: 6px; }.source-row small { display: none; }.discovery-wall { grid-template-columns: repeat(auto-fill, minmax(125px, 1fr)); }.discovery-main { padding: 20px 15px; }.status-tabs { gap: 12px; } }
.local-badge--remote {background:var(--active-surface);color:var(--accent-ink)}
</style>
