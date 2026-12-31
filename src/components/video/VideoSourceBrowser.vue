<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {videoBrowseMemory} from '@/composables/videoBrowseMemory'
import {
  BookmarkPlus,
  Check,
  CheckSquare,
  Download,
  ExternalLink,
  Film,
  FolderOpen,
  Globe,
  KeyRound,
  Play,
  RefreshCw,
  Search,
  Signal,
  Trash2,
  X
} from 'lucide-vue-next'
import type {
  VideoSourceCard,
  VideoSourceDetail,
  VideoSourceLineProbeResult,
  VideoSourcePlayInfo,
  VideoSourceSummary
} from '@/types/video-source'
import UnifiedVideoPlayer, { type UnifiedPlayerEpisode } from './UnifiedVideoPlayer.vue'
import VideoCollectDialog, { type CollectDialogChoice } from './VideoCollectDialog.vue'
import CardContextMenu, { type ContextMenuItem } from '@/components/ui/CardContextMenu.vue'
import CrawlerWorkbench from './CrawlerWorkbench.vue'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { useVideoWorkflow } from '@/composables/useVideoWorkflow'
import { tr } from '@/i18n'
import { errorMessage, plain } from '@/utils'

const props = defineProps<{
  source: VideoSourceSummary
}>()

const router = useRouter()
const HENTAI_CAT = '里番'
const OTHER_CAT = '其他'
const defaultActionCategory = computed(() => props.source.contentRating === 'adult' ? HENTAI_CAT : detailData.value?.videoType === 'series' || (detailData.value?.episodes.length || 0) > 1 ? '剧集' : detailData.value?.videoType === 'movie' ? '电影' : OTHER_CAT)
const { success, error: toastError, toast } = useToast()
const workflow = useVideoWorkflow()

const activeCategory = ref('')
const sourceCategories = ref(props.source.categories ?? [])
const keyword = ref('')
const submittedKeyword = ref('')
const page = ref(1)
const pages = ref(1)
const total = ref(0)
const items = ref<VideoSourceCard[]>([])
const loading = ref(false)
const loadError = ref('')

const selecting = ref(false)
const selectedIds = ref<string[]>([])
const selectedCards = computed(() => items.value.filter((item) => selectedIds.value.includes(item.id)))

const cookieCount = ref(props.source.cookieCount ?? 0)
const authBusy = ref(false)
const probeBusy = ref(false)
const probeResults = ref<VideoSourceLineProbeResult[]>([])

// Detail modal state
const detailDialog = ref<HTMLDialogElement | null>(null)
const detailCard = ref<VideoSourceCard | null>(null)
const detailData = ref<VideoSourceDetail | null>(null)
const detailBusy = ref(false)
const detailError = ref('')
const selectedEpisodeIds = ref<string[]>([])

// Unified player state
const playerOpen = ref(false)
const playerBusy = ref(false)
const playerError = ref('')
const playInfo = ref<VideoSourcePlayInfo | null>(null)
const playerResourceId = ref('')
const playerEpisodeId = ref('')
const playerCard = ref<VideoSourceCard | null>(null)
const playerEpisodes = ref<UnifiedPlayerEpisode[]>([])

// Collect / Download dialog state
const actionDialogMode = ref<'collect' | 'download' | null>(null)
const actionTargets = ref<VideoSourceCard[]>([])
const actionEpisodeIds = ref<string[] | undefined>(undefined)
const actionBusy = ref(false)
const actionError = ref('')

const fetchPage = latestOnly((sourceId: string, q: string, p: number, cat: string) =>
  q
    ? window.baoyi.video.sources.search(sourceId, { q, page: p, size: 24, category: cat || undefined })
    : window.baoyi.video.sources.browse(sourceId, { page: p, size: 24, category: cat || undefined })
)

const fetchDetail = latestOnly((sourceId: string, itemId: string) =>
  window.baoyi.video.sources.detail(sourceId, itemId)
)

async function refreshCookieStatus(): Promise<void> {
  try {
    const list = await window.baoyi.video.sources.cookiesStatus(props.source.id)
    cookieCount.value = list.reduce((sum, item) => sum + item.count, 0)
  } catch {
    /* best-effort */
  }
}

async function load(targetPage = 1): Promise<void> {
  if (props.source.kind === 'crawler-v3') return
  loading.value = true
  loadError.value = ''
  page.value = targetPage
  try {
    const res = await fetchPage(props.source.id, submittedKeyword.value.trim(), targetPage, activeCategory.value)
    if (res === STALE) return
    items.value = res.items
    if (res.categories) sourceCategories.value = res.categories
    if (res.warnings?.length) toastError(errorMessage(res.warnings.join('；')))
    page.value = res.page
    pages.value = Math.max(1, res.pages)
    total.value = res.total
    videoBrowseMemory.set(props.source.id,{category:activeCategory.value,keyword:submittedKeyword.value,page:res.page,pages:res.pages,total:res.total,items:res.items,categories:res.categories || sourceCategories.value})
    selectedIds.value = selectedIds.value.filter((id) => res.items.some((item) => item.id === id))
    loading.value = false
  } catch (cause) {
    loadError.value = errorMessage(cause)
    loading.value = false
  }
}

watch(
  () => props.source.id,
  () => {
    sourceCategories.value = props.source.categories ?? []
    const remembered = videoBrowseMemory.get(props.source.id)
    activeCategory.value = remembered?.category || ''
    keyword.value = remembered?.keyword || ''
    submittedKeyword.value = remembered?.keyword || ''
    if(remembered) {items.value=remembered.items;page.value=remembered.page;pages.value=remembered.pages;total.value=remembered.total;sourceCategories.value=remembered.categories}
    selecting.value = false
    selectedIds.value = []
    probeResults.value = []
    closeDetail()
    if (props.source.kind === 'crawler-v3') return
    void refreshCookieStatus()
    void load(remembered?.page || 1)
  },
  { immediate: true }
)

function openHanimeWebBrowser(): void {
  void window.baoyi.hanimeBrowser.open().catch((cause) => toastError(errorMessage(cause)))
}

function submitSearch(): void {
  submittedKeyword.value = keyword.value.trim()
  void load(1)
}

function clearSearch(): void {
  keyword.value = ''
  submittedKeyword.value = ''
  void load(1)
}

function selectCategory(catId: string): void {
  if (activeCategory.value === catId) return
  activeCategory.value = catId
  void load(1)
}

function toggleCardSelection(id: string): void {
  if (selectedIds.value.includes(id)) {
    selectedIds.value = selectedIds.value.filter((item) => item !== id)
  } else {
    selectedIds.value = [...selectedIds.value, id]
  }
}

function selectAllOnPage(): void {
  selectedIds.value = items.value.map((item) => item.id)
}

function storageLabel(card: VideoSourceCard): string {
  if (card.storageState === 'local') return tr('已存本地')
  if (card.storageState === 'partial') return tr('部分已存')
  if (card.storageState === 'remote' || card.resourceId) return tr('在线收藏')
  return ''
}

async function openAuth(): Promise<void> {
  if (authBusy.value) return
  authBusy.value = true
  try {
    const res = await window.baoyi.video.sources.authOpen(props.source.id, props.source.homeUrl, 'login')
    await refreshCookieStatus()
    if (res.ok) {
      success(tr('已保存登录与验证状态'))
      void load(page.value)
    }
  } catch (cause) {
    toastError(errorMessage(cause))
  } finally {
    authBusy.value = false
  }
}

async function clearCookies(): Promise<void> {
  try {
    await window.baoyi.video.sources.cookiesClear(props.source.id)
    cookieCount.value = 0
    success(tr('已清空该来源的登录状态'))
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}

async function runProbeLines(): Promise<void> {
  if (probeBusy.value) return
  probeBusy.value = true
  try {
    probeResults.value = await window.baoyi.video.sources.probeLines(props.source.id)
    const okCount = probeResults.value.filter((r) => r.ok).length
    success(tr('线路检测完成：{p0} / {p1} 可用', { p0: okCount, p1: probeResults.value.length }))
  } catch (cause) {
    toastError(errorMessage(cause))
  } finally {
    probeBusy.value = false
  }
}

async function openDetail(card: VideoSourceCard): Promise<void> {
  detailCard.value = card
  detailData.value = null
  detailError.value = ''
  detailBusy.value = true
  selectedEpisodeIds.value = []
  setTimeout(() => detailDialog.value?.showModal(), 0)
  try {
    const res = await fetchDetail(props.source.id, card.id)
    if (res === STALE) return
    detailData.value = res
    selectedEpisodeIds.value = res.episodes.map((ep) => ep.id)
  } catch (cause) {
    detailError.value = errorMessage(cause)
  } finally {
    detailBusy.value = false
  }
}

function closeDetail(): void {
  detailDialog.value?.close()
  detailCard.value = null
  detailData.value = null
  detailError.value = ''
}

function openExternalUrl(url: string): void {
  if (url) void window.baoyi.app.openUrl(url).catch((cause) => toastError(errorMessage(cause)))
}

const readPlayback = latestOnly((sourceId: string, id: string, episode?: string) => window.baoyi.video.sources.playback(sourceId, id, episode))
async function openPlay(card: VideoSourceCard, epId?: string): Promise<void> {
  playerCard.value = card
  playerOpen.value = true
  playerBusy.value = true
  playerError.value = ''
  playInfo.value = null
  playerResourceId.value = card.resourceId || (detailData.value?.id === card.id ? detailData.value.resourceId : '') || ''
  playerEpisodeId.value = epId || ''
  const detailEps = detailData.value && detailData.value.id === card.id ? detailData.value.episodes : []
  playerEpisodes.value = detailEps.map((e) => ({
    id: e.id,
    season: e.season,
    episode: e.episode,
    title: e.title || e.displayLabel || tr('第 {p0} 集', { p0: e.episode })
  }))
  try {
    const info = await readPlayback(props.source.id, card.id, epId || detailEps[0]?.id)
    if (info === STALE) return
    playInfo.value = info
    playerEpisodeId.value = info.episodeId || epId || detailEps[0]?.id || ''
  } catch (cause) {
    playerError.value = errorMessage(cause)
  }
  playerBusy.value = false
}

function switchPlayerEpisode(epId: string): void {
  const card = playerCard.value
  if (card) void openPlay(card, epId)
}

function startAction(mode: 'collect' | 'download', cards: VideoSourceCard[], epIds?: string[]): void {
  if (!cards.length) return
  actionDialogMode.value = mode
  actionTargets.value = cards
  actionEpisodeIds.value = epIds
  actionError.value = ''
}

async function confirmAction(choice: CollectDialogChoice): Promise<void> {
  if (!actionDialogMode.value || !actionTargets.value.length) return
  actionBusy.value = true
  actionError.value = ''
  try {
    if (actionDialogMode.value === 'collect') {
      const payloadItems = actionTargets.value.map((card) => {
        const matchedDetail = detailData.value?.id === card.id ? detailData.value : null
        return {
          sourceId: props.source.id,
          itemId: card.id,
          title: matchedDetail?.title || card.title,
          originalTitle: matchedDetail?.originalTitle || card.originalTitle,
          description: matchedDetail?.description,
          originalDescription: matchedDetail?.originalDescription,
          coverUrl: matchedDetail?.coverUrl || card.coverUrl,
          thumbnailUrl: matchedDetail?.thumbnailUrl,
          pageUrl: matchedDetail?.pageUrl || card.pageUrl,
          studio: matchedDetail?.studio || matchedDetail?.artist,
          hanimeTags: matchedDetail?.hanimeTags ? [...matchedDetail.hanimeTags] : undefined,
          year: matchedDetail?.year || card.year,
          rating: matchedDetail?.rating || card.rating,
          durationSec: matchedDetail?.durationSec || card.durationSec,
          releaseDate: matchedDetail?.releaseDate,
          publishedAt: matchedDetail?.publishedAt,
          videoType: matchedDetail?.videoType || card.videoType,
          category: choice.category,
          collectionName: choice.collectionName || undefined,
          tags: [...new Set([...(matchedDetail?.tags || card.tags || []), ...(choice.tags || [])])],
          episodes: matchedDetail?.episodes ? plain(matchedDetail.episodes) : undefined
        }
      })
      if (payloadItems.length === 1) {
        const outcome = await window.baoyi.video.sources.collect(plain(payloadItems[0]))
        const target = items.value.find((item) => item.id === payloadItems[0].itemId)
        if (target) {
          target.resourceId = outcome.resourceId
          target.storageState = outcome.storageState
        }
        if (detailCard.value?.id === payloadItems[0].itemId) {
          detailCard.value.resourceId = outcome.resourceId
          detailCard.value.storageState = outcome.storageState
        }
        if (outcome.detailWarning) {
          toast(tr('已加入影视库（在线收藏），但完整详情拉取失败：{p0}', { p0: outcome.detailWarning }))
        } else {
          success(outcome.created ? tr('已加入影视库（在线收藏）') : tr('已在影视库中，已同步分类与标签'))
        }
      } else {
        const res = await window.baoyi.video.sources.collect(plain({
          items: payloadItems,
          shared: {
            category: choice.category,
            collectionName: choice.collectionName || undefined,
            tags: [...(choice.tags || [])]
          }
        }))
        for (const c of res.collected || []) {
          const target = items.value.find((item) => item.id === c.itemId)
          if (target) {
            target.resourceId = c.resourceId
            target.storageState = c.storageState
          }
        }
        if (res.warnings?.length) {
          toast(tr('已收藏 {p0} 部作品，其中 {p1} 部未能补全详情', {
            p0: (res.collected || []).length,
            p1: res.warnings.length
          }))
        } else {
          success(tr('已收藏 {p0} 部作品到影视库', { p0: (res.collected || []).length }))
        }
        selecting.value = false
        selectedIds.value = []
      }
      actionDialogMode.value = null
      return
    }

    // Download mode
    const downloadItems = actionTargets.value.map((card) => {
      const matchedDetail = detailData.value?.id === card.id ? detailData.value : null
      return {
        sourceId: props.source.id,
        itemId: card.id,
        title: matchedDetail?.title || card.title,
        episodeIds:
          choice.episodeIds || (actionTargets.value.length === 1 && actionEpisodeIds.value?.length
            ? [...actionEpisodeIds.value]
            : undefined),
        coverUrl: matchedDetail?.coverUrl || card.coverUrl,
        pageUrl: matchedDetail?.pageUrl || card.pageUrl,
        description: matchedDetail?.description,
        tags: [...new Set([...(matchedDetail?.tags || card.tags || []), ...(choice.tags || [])])]
      }
    })
    const res = await window.baoyi.video.sources.batchDownload(plain({
      items: downloadItems,
      category: choice.category,
      root:choice.root,sourceLabel:choice.quality,
      collectionName: choice.collectionName || undefined,
      tags: [...(choice.tags || [])],
    }))
    if (res.jobs.length) {
      success(tr('已加入 {p0} 个下载任务', { p0: res.jobs.length }))
      workflow.showRecords.value = true
    }
    if (res.failed.length) {
      actionError.value = res.failed.map((f) => `${f.title}：${f.error}`).join('；')
      return
    }
    actionDialogMode.value = null
    closeDetail()
    selecting.value = false
    selectedIds.value = []
  } catch (cause) {
    actionError.value = errorMessage(cause)
  } finally {
    actionBusy.value = false
  }
}

const cardCtx = ref<InstanceType<typeof CardContextMenu> | null>(null)
const cardCtxTarget = ref<VideoSourceCard | null>(null)
const cardCtxItems = computed<ContextMenuItem[]>(() => {
  const card = cardCtxTarget.value
  if (!card) return []
  return [
    { id: 'play', label: tr('立即播放'), onSelect: () => void openPlay(card) },
    { id: 'detail', label: tr('查看详情'), onSelect: () => void openDetail(card) },
    { id: 'collect', label: tr('收藏入库'), separatorBefore: true, onSelect: () => startAction('collect', [card]) },
    ...(props.source.capabilities.download !== false
      ? [{ id: 'download', label: tr('下载到本地'), onSelect: () => startAction('download', [card]) }]
      : []),
    ...(card.pageUrl ? [{ id: 'source-url', label: tr('打开来源页'), separatorBefore: true, onSelect: () => void openExternalUrl(card.pageUrl!) }] : [])
  ]
})
function openCardContext(card: VideoSourceCard, event: MouseEvent) {
  if (selecting.value) return
  cardCtxTarget.value = card
  cardCtx.value?.openAt(event)
}

let unsubLibrary: (() => void) | undefined
onMounted(() => {
  unsubLibrary = window.baoyi.video.onLibraryChanged(() => {
    void load(page.value)
  })
})
onBeforeUnmount(() => {
  unsubLibrary?.()
})
</script>

<template>
  <CrawlerWorkbench :key="source.id" v-if="source.kind === 'crawler-v3'" :source="source" />
  <section v-else class="source-browser">
    <header class="source-browser__head">
      <div>
        <p class="source-browser__eyebrow">{{ source.kind === 'builtin' ? $t('内置视频源') : $t('扩展视频源') }}</p>
        <h1>{{ source.name }}</h1>
        <p v-if="source.description" class="source-browser__desc">{{ source.description }}</p>
      </div>
      <div class="source-browser__actions">
        <button
          v-if="source.id === 'hanime'"
          class="btn btn--ghost"
          type="button"
          @click="openHanimeWebBrowser"
        >
          <Globe :size="15" />{{ $t('打开网页浏览') }}
        </button>
        <button class="btn btn--ghost" type="button" :disabled="loading" @click="load(page)">
          <RefreshCw :size="15" />{{ $t('刷新') }}
        </button>
        <button
          v-if="source.capabilities.lines"
          class="btn btn--ghost"
          type="button"
          :disabled="probeBusy"
          @click="runProbeLines"
        >
          <Signal :size="15" />{{ probeBusy ? $t('检测中…') : $t('检测线路') }}
        </button>
        <button
          v-if="source.kind !== 'maccms' && source.kind !== 'tvbox'"
          class="btn btn--ghost"
          type="button"
          :disabled="authBusy"
          :title="source.id === 'hanime' || source.id === 'javdb' ? $t('用于通过站点安全验证或可选登录账号，登录态仅保存在本机') : $t('打开站点安全验证或可选账号登录')"
          @click="openAuth"
        >
          <KeyRound :size="15" />
          {{ authBusy ? $t('打开中…') : cookieCount > 0 ? $t('已验证（{p0}）', { p0: cookieCount }) : $t('安全验证 / 登录') }}
        </button>
        <button
          v-if="cookieCount > 0"
          class="btn btn--ghost"
          type="button"
          :title="$t('清空该来源已保存的登录状态')"
          @click="clearCookies"
        >
          <Trash2 :size="14" />
        </button>
        <button
          class="btn btn--subtle"
          type="button"
          :aria-pressed="selecting"
          @click="selecting = !selecting; if (!selecting) selectedIds = []"
        >
          <CheckSquare :size="15" />{{ selecting ? $t('完成') : $t('批量选择') }}
        </button>
      </div>
    </header>

    <div class="source-browser__bar">
      <form v-if="source.capabilities.search !== false" class="source-browser__search" @submit.prevent="submitSearch">
        <Search :size="16" />
        <input
          v-model="keyword"
          type="text"
          :aria-label="$t('搜索片源')"
          :placeholder="$t('在 {p0} 中搜索关键词…', { p0: source.name })"
        />
        <button v-if="keyword || submittedKeyword" type="button" class="source-browser__clear" :aria-label="$t('清空')" @click="clearSearch">
          <X :size="14" />
        </button>
        <button type="submit" class="btn btn--primary">{{ $t('搜索') }}</button>
      </form>

      <div v-if="sourceCategories.length" class="source-browser__cats" role="tablist" :aria-label="$t('视频分类')">
        <button type="button" class="cat-pill" :class="{ active: !activeCategory }" @click="selectCategory('')">{{ $t('全部') }}</button>
        <button
          v-for="cat in sourceCategories"
          :key="cat.id"
          type="button"
          class="cat-pill"
          :class="{ active: activeCategory === cat.id }"
          @click="selectCategory(cat.id)"
        >
          {{ cat.label }}
        </button>
      </div>
    </div>

    <div v-if="selecting" class="source-browser__batch">
      <span>{{ $t('已选 {p0} 部作品', { p0: selectedCards.length }) }}</span>
      <button type="button" class="btn btn--ghost" @click="selectAllOnPage">{{ $t('全选当前页') }}</button>
      <button type="button" class="btn btn--ghost" :disabled="!selectedCards.length" @click="selectedIds = []">{{ $t('清空选择') }}</button>
      <div class="source-browser__batchRight">
        <button
          type="button"
          class="btn btn--subtle"
          :disabled="!selectedCards.length"
          @click="startAction('collect', selectedCards)"
        >
          <BookmarkPlus :size="14" />{{ $t('批量加入影视库') }}
        </button>
        <button
          v-if="source.capabilities.download !== false"
          type="button"
          class="btn btn--primary"
          :disabled="!selectedCards.length"
          @click="startAction('download', selectedCards)"
        >
          <Download :size="14" />{{ $t('批量下载') }}
        </button>
      </div>
    </div>

    <div v-if="probeResults.length" class="source-browser__probes">
      <span v-for="r in probeResults" :key="r.baseUrl" class="probe-chip" :class="{ ok: r.ok }">
        {{ r.baseUrl }} · {{ r.ok ? `${r.latencyMs}ms` : (r.error || $t('不可用')) }}
      </span>
    </div>

    <p v-if="loadError" class="source-browser__error" role="alert">
      {{ $systemMessage(loadError) }}
      <button type="button" class="btn btn--ghost" @click="load(page)">{{ $t('重试') }}</button>
    </p>

    <div v-if="loading && !items.length" class="source-browser__empty" role="status">
      {{ $t('正在读取视频源列表…') }}
    </div>
    <div v-else-if="!loading && !items.length" class="source-browser__empty">
      <Film :size="38" :stroke-width="1" />
      <h2>{{ $t('当前没有可展示的作品') }}</h2>
      <p>{{ source.kind === 'maccms' || source.kind === 'tvbox' ? $t('可以切换分类、换个搜索词，或点击上方「刷新」重试。') : $t('可以切换分类、换个搜索词，或先点击上方「安全验证 / 登录」更新站点访问状态。') }}</p>
    </div>

    <div v-else class="source-wall">
      <article
        v-for="card in items"
        :key="card.id"
        class="source-card"
        :class="{ 'source-card--selected': selecting && selectedIds.includes(card.id) }"
        @contextmenu="openCardContext(card, $event)"
      >
        <button
          type="button"
          class="source-card__poster"
          @click="selecting ? toggleCardSelection(card.id) : openDetail(card)"
        >
          <img v-if="card.coverProxyUrl" :src="card.coverProxyUrl" :alt="card.title" loading="lazy" />
          <span v-else class="source-card__initial">{{ card.title.charAt(0).toUpperCase() || '?' }}</span>
          <span v-if="selecting" class="source-card__check">
            <Check v-if="selectedIds.includes(card.id)" :size="14" />
          </span>
          <span v-if="storageLabel(card)" class="source-card__badge" :class="card.storageState">
            {{ storageLabel(card) }}
          </span>
          <span v-if="card.episodeHint" class="source-card__hint">{{ card.episodeHint }}</span>
        </button>

        <button type="button" class="source-card__title" @click="openDetail(card)">
          {{ card.title }}
        </button>
        <p class="source-card__meta">
          <span>{{ card.code || card.year || source.name }}</span>
          <span v-if="card.rating">{{ Number(card.rating.toFixed(1)) }}</span>
        </p>
        <div class="source-card__actions">
          <button type="button" @click="openPlay(card)">
            <Play :size="12" />{{ $t('播放') }}
          </button>
          <button type="button" @click="startAction('collect', [card])">
            <BookmarkPlus :size="12" />{{ card.resourceId ? $t('已在库中') : $t('收藏') }}
          </button>
          <button v-if="source.capabilities.download !== false" type="button" @click="startAction('download', [card])">
            <Download :size="12" />{{ $t('下载') }}
          </button>
        </div>
      </article>
    </div>

    <nav v-if="pages > 1" class="source-browser__pager" :aria-label="$t('分页导航')">
      <button type="button" class="btn btn--subtle" :disabled="loading || page <= 1" @click="load(page - 1)">
        {{ $t('上一页') }}
      </button>
      <span>{{ $t('第 {p0} / {p1} 页（共 {p2} 条）', { p0: page, p1: pages, p2: total || items.length }) }}</span>
      <button type="button" class="btn btn--subtle" :disabled="loading || page >= pages" @click="load(page + 1)">
        {{ $t('下一页') }}
      </button>
    </nav>

    <!-- Detail Dialog -->
    <Teleport to="body">
      <dialog v-if="detailCard" ref="detailDialog" class="source-detail" @cancel.prevent="closeDetail">
        <header class="source-detail__head">
          <div>
            <h2>{{ detailData?.title || detailCard.title }}</h2>
            <p v-if="detailData?.originalTitle || detailCard.originalTitle" class="source-detail__sub">
              {{ detailData?.originalTitle || detailCard.originalTitle }}
            </p>
          </div>
          <button type="button" class="btn btn--ghost" :aria-label="$t('关闭')" @click="closeDetail">
            <X :size="18" />
          </button>
        </header>

        <div class="source-detail__body">
          <p v-if="detailBusy" class="source-detail__status" role="status">{{ $t('正在读取作品详情与剧集…') }}</p>
          <p v-if="detailError" class="source-browser__error" role="alert">{{ $systemMessage(detailError) }}</p>

          <p v-if="detailData?.description" class="source-detail__desc">{{ detailData.description }}</p>

          <div v-if="(detailData?.tags || detailCard.tags).length" class="source-detail__tags">
            <span v-for="t in (detailData?.tags || detailCard.tags)" :key="t" class="detail-tag">#{{ t }}</span>
          </div>

          <div v-if="detailData && detailData.episodes.length > 0" class="source-detail__eps">
            <div class="source-detail__epHead">
              <h3>{{ $t('剧集列表（共 {p0} 集）', { p0: detailData.episodes.length }) }}</h3>
              <div v-if="detailData.episodes.length > 1" class="source-detail__epBtns">
                <button type="button" class="btn btn--ghost" @click="selectedEpisodeIds = detailData.episodes.map(e => e.id)">
                  {{ $t('全选') }}
                </button>
                <button type="button" class="btn btn--ghost" @click="selectedEpisodeIds = []">
                  {{ $t('全不选') }}
                </button>
              </div>
            </div>
            <ul class="ep-list">
              <li v-for="ep in detailData.episodes" :key="ep.id" class="ep-row">
                <label class="ep-row__check">
                  <input
                    v-if="detailData.episodes.length > 1"
                    type="checkbox"
                    :checked="selectedEpisodeIds.includes(ep.id)"
                    @change="
                      selectedEpisodeIds.includes(ep.id)
                        ? (selectedEpisodeIds = selectedEpisodeIds.filter(x => x !== ep.id))
                        : (selectedEpisodeIds = [...selectedEpisodeIds, ep.id])
                    "
                  />
                  <span>{{ ep.title || ep.displayLabel || $t('第 {p0} 集', { p0: ep.episode }) }}</span>
                </label>
                <button type="button" class="btn btn--ghost" @click="openPlay(detailCard, ep.id)">
                  <Play :size="12" />{{ $t('播放') }}
                </button>
              </li>
            </ul>
          </div>
        </div>

        <footer class="source-detail__foot">
          <button
            v-if="detailCard.resourceId"
            type="button"
            class="btn btn--subtle"
            @click="router.push({ name: 'video-detail', params: { id: detailCard.resourceId } }); closeDetail()"
          >
            <FolderOpen :size="14" />{{ $t('去影视库查看') }}
          </button>
          <button
            v-if="detailCard.pageUrl"
            type="button"
            class="btn btn--ghost"
            @click="openExternalUrl(detailCard.pageUrl)"
          >
            <ExternalLink :size="14" />{{ $t('原网页') }}
          </button>
          <button type="button" class="btn btn--subtle" @click="startAction('collect', [detailCard])">
            <BookmarkPlus :size="14" />{{ $t('加入影视库') }}
          </button>
          <button type="button" class="btn btn--ghost" @click="openPlay(detailCard)">
            <Play :size="14" />{{ $t('在线播放') }}
          </button>
          <button
            v-if="source.capabilities.download !== false"
            type="button"
            class="btn btn--primary"
            :disabled="!!detailData?.episodes?.length && !selectedEpisodeIds.length"
            @click="startAction('download', [detailCard], selectedEpisodeIds)"
          >
            <Download :size="14" />{{ detailData?.episodes?.length ? $t('下载已选（{p0} 集）', {p0:selectedEpisodeIds.length}) : $t('下载到本地') }}
          </button>
        </footer>
      </dialog>
    </Teleport>
    <CardContextMenu ref="cardCtx" :label="cardCtxTarget?.title || $t('片源操作')" :items="cardCtxItems" />

    <UnifiedVideoPlayer
      v-if="playerOpen"
      :play-info="playInfo"
      :can-collect="!!playerCard" :can-download="!!playerCard && source.capabilities.download !== false"
      @collect="playerCard && startAction('collect',[playerCard])" @download="playerCard && startAction('download',[playerCard])"
      :resource-id="playerResourceId"
      :remote-episode-id="playerEpisodeId"
      :episodes="playerEpisodes"
      :busy="playerBusy"
      :error="playerError"
      @select-episode="switchPlayerEpisode"
      @close="playerOpen = false; playInfo = null"
    />

    <VideoCollectDialog
      v-if="actionDialogMode"
      :mode="actionDialogMode"
      :source-id="source.id"
      :item-id="actionTargets.length === 1 ? actionTargets[0].id : undefined"
      :episodes="actionTargets.length === 1 && detailData?.id === actionTargets[0].id ? detailData.episodes : undefined"
      :selected-episode-ids="actionEpisodeIds"
      :titles="actionTargets.map(c => c.title)"
      :default-category="defaultActionCategory"
      :default-tags="actionTargets.length === 1 ? actionTargets[0].tags : []"
      :busy="actionBusy"
      :error="actionError"
      @close="actionDialogMode = null; actionError = ''"
      @confirm="confirmAction"
    />
  </section>
</template>

<style scoped>
.source-browser { display: flex; flex-direction: column; gap: 18px; }
.source-browser__head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.source-browser__eyebrow { font-size: 11px; letter-spacing: 2px; color: var(--text-faint); margin: 0 0 6px; }
.source-browser__head h1 { font-family: var(--font-display); font-size: 28px; font-weight: 500; margin: 0; }
.source-browser__desc { margin: 8px 0 0; font-size: 12px; color: var(--text-sub); }
.source-browser__actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.source-browser__bar { display: flex; flex-direction: column; gap: 12px; }
.source-browser__search { display: flex; align-items: center; gap: 8px; padding: 4px 6px 4px 12px; border: 1px solid var(--divider); border-radius: 8px; background: var(--bg-card); }
.source-browser__search input { flex: 1; min-width: 140px; border: 0; background: transparent; color: var(--text-main); outline: none; font-size: 13px; }
.source-browser__clear { border: 0; background: transparent; color: var(--text-sub); cursor: pointer; padding: 4px; display: inline-flex; }
.source-browser__cats { display: flex; flex-wrap: wrap; gap: 8px; }
.cat-pill { padding: 5px 12px; border-radius: 999px; border: 1px solid var(--divider); background: var(--bg-card); color: var(--text-sub); font-size: 12px; cursor: pointer; }
.cat-pill.active { border-color: var(--accent-ink); color: var(--accent-ink); background: var(--active-surface); }

.source-browser__batch { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px 14px; border: 1px solid var(--divider); border-radius: 8px; background: var(--bg-card); font-size: 12px; }
.source-browser__batchRight { margin-left: auto; display: flex; gap: 8px; }
.source-browser__probes { display: flex; flex-wrap: wrap; gap: 6px; }
.probe-chip { font-size: 11px; padding: 3px 8px; border-radius: 6px; border: 1px solid var(--divider); color: var(--danger); background: var(--bg-card); }
.probe-chip.ok { color: var(--text-main); border-color: var(--accent-ink); }
.source-browser__error { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 14px; border-radius: 8px; background: var(--danger-bg); color: var(--danger); font-size: 12px; }
.source-browser__empty { min-height: 260px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; text-align: center; color: var(--text-sub); }
.source-browser__empty h2 { font-size: 18px; color: var(--text-main); margin: 0; }
.source-browser__empty p { font-size: 12px; margin: 0; max-width: 420px; line-height: 1.7; }

.source-wall { display: grid; grid-template-columns: repeat(auto-fill, minmax(156px, 1fr)); gap: 22px 16px; }
.source-card { display: flex; flex-direction: column; gap: 6px; min-width: 0; border-radius: 8px; }
.source-card--selected { outline: 2px solid var(--accent); outline-offset: 4px; }
.source-card__poster { position: relative; width: 100%; aspect-ratio: 2 / 3; border: 1px solid var(--card-border); border-radius: 8px; overflow: hidden; padding: 0; background: var(--bg-card); display: grid; place-items: center; cursor: pointer; }
.source-card__poster img { width: 100%; height: 100%; object-fit: cover; }
.source-card__initial { font-family: var(--font-display); font-size: 34px; color: var(--text-sub); }
.source-card__check { position: absolute; top: 7px; left: 7px; width: 20px; height: 20px; border-radius: 4px; border: 1px solid var(--divider); background: var(--bg-main); color: var(--accent-ink); display: grid; place-items: center; }
.source-card__badge { position: absolute; right: 7px; bottom: 7px; padding: 2px 7px; border-radius: 5px; font-size: 11px; color: #fff; background: rgb(42 68 118 / 0.86); }
.source-card__badge.local { background: rgb(28 104 72 / 0.88); }
.source-card__badge.partial { background: rgb(146 96 28 / 0.88); }
.source-card__hint { position: absolute; left: 7px; bottom: 7px; padding: 2px 6px; border-radius: 4px; font-size: 10px; color: #fff; background: var(--overlay); }
.source-card__title { border: 0; background: transparent; padding: 0; text-align: left; color: var(--text-main); font-size: 13px; line-height: 1.5; cursor: pointer; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.source-card__meta { display: flex; justify-content: space-between; font-size: 11px; color: var(--text-faint); margin: 0; }
.source-card__actions { display: flex; gap: 10px; margin-top: 2px; }
.source-card__actions button { display: inline-flex; align-items: center; gap: 4px; border: 0; background: transparent; padding: 3px 0; font-size: 11px; color: var(--text-sub); cursor: pointer; }
.source-card__actions button:hover { color: var(--accent-ink); }

.source-browser__pager { display: flex; align-items: center; justify-content: center; gap: 16px; margin-top: 12px; font-size: 12px; color: var(--text-sub); }

.source-detail { width: min(680px, 92vw); max-height: 86vh; margin: auto; padding: 22px; border: 1px solid var(--card-border); border-radius: 12px; background: var(--bg-card); color: var(--text-main); box-shadow: var(--shadow-pop); display: flex; flex-direction: column; gap: 14px; }
.source-detail::backdrop { background: var(--overlay); }
.source-detail__head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.source-detail__head h2 { margin: 0; font-size: 18px; }
.source-detail__sub { margin: 4px 0 0; font-size: 12px; color: var(--text-sub); }
.source-detail__body { overflow-y: auto; display: flex; flex-direction: column; gap: 12px; max-height: 55vh; }
.source-detail__status { font-size: 12px; color: var(--text-sub); margin: 0; }
.source-detail__desc { font-size: 13px; line-height: 1.75; color: var(--text-main); margin: 0; white-space: pre-wrap; }
.source-detail__tags { display: flex; flex-wrap: wrap; gap: 6px; }
.detail-tag { padding: 3px 8px; border-radius: 999px; border: 1px solid var(--divider); font-size: 11px; color: var(--text-sub); }
.source-detail__epHead { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.source-detail__epHead h3 { font-size: 13px; margin: 0; }
.source-detail__epBtns { display: flex; gap: 6px; }
.ep-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
.ep-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 10px; border: 1px solid var(--divider); border-radius: 6px; background: var(--bg-main); font-size: 12px; }
.ep-row__check { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; }
.source-detail__foot { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding-top: 8px; border-top: 1px solid var(--divider); }
</style>
