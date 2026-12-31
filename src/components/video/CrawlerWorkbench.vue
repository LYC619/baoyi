<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { videoCrawlerMemory } from '@/composables/videoBrowseMemory'
import { useVideoTypes } from '@/composables/useVideoTypes'
import { BookmarkPlus, Download, Film, FolderOpen, Play, RefreshCw, Square, Terminal } from 'lucide-vue-next'
import type { VideoItem } from '@/types/video'
import type { VideoCrawlerItem, VideoSourceCollectInput, VideoSourcePlayInfo, VideoSourceSummary } from '@/types/video-source'
import UnifiedVideoPlayer, { type UnifiedPlayerEpisode } from './UnifiedVideoPlayer.vue'
import VideoCollectDialog, { type CollectDialogChoice } from './VideoCollectDialog.vue'
import TagEditor from '@/components/ui/TagEditor.vue'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { useVideoWorkflow } from '@/composables/useVideoWorkflow'
import { tr } from '@/i18n'
import { errorMessage, plain, posterUrl, videoTitle } from '@/utils'

const props = defineProps<{
  source: VideoSourceSummary
}>()

const router = useRouter()
const { success, error: toastError } = useToast()
const workflow = useVideoWorkflow()

const feeds = computed(() =>
  props.source.categories?.length ? props.source.categories : [{ id: 'default', label: tr('默认栏目') }]
)
const selectedFeed = ref(feeds.value[0]?.id || 'default')
const limit = ref(20)
const {types} = useVideoTypes({excludeAudio:true})
const categories = computed(()=>types.value.map(row=>row.name))
const targetCategory = ref(props.source.contentRating === 'adult' ? '里番' : '其他')
const collectionName = ref('')
const extraTags = ref<string[]>([])
const brokenPreviewCovers = ref<Record<string, boolean>>({})
const brokenCollectedCovers = ref<Record<string, boolean>>({})

const running = ref(false)
const runError = ref('')
const lastResult = ref<Awaited<ReturnType<typeof window.baoyi.video.sources.crawlerRun>> | null>(null)
const previewItems = computed(() => lastResult.value?.items ?? [])

const loadingItems = ref(false)
const collectedItems = ref<VideoItem[]>([])
const coverUrls = ref<Record<string, string>>({})
const collectedIds = computed(() => new Map(collectedItems.value.map(item => [item.remote_id, item.id])))
const selectedPreview = ref<string[]>([]), batchMode = ref<'collect'|'download'|null>(null), batchBusy=ref(false)
const batchItems=computed(()=>previewItems.value.filter(item=>selectedPreview.value.includes(item.discovery_key)))
async function confirmBatch(choice:CollectDialogChoice){if(batchBusy.value||!batchItems.value.length)return;batchBusy.value=true;try{const inputs=batchItems.value.map(item=>({sourceId:props.source.id,itemId:item.discovery_key,title:item.title,description:item.description,coverUrl:item.thumbnail?.url,playUrl:item.media.url,pageUrl:item.detail_url,tags:item.tags||[],skipDetailFetch:true}));if(batchMode.value==='collect'){await window.baoyi.video.sources.collect(plain({items:inputs,shared:{category:choice.category,collectionName:choice.collectionName,tags:choice.tags}}))}else{const result=await window.baoyi.video.sources.batchDownload(plain({items:inputs,category:choice.category,collectionName:choice.collectionName,tags:choice.tags,root:choice.root,sourceLabel:choice.quality}));if(result.failed.length){toastError(result.failed.map(item=>item.error).join('；'));return}workflow.showRecords.value=true}batchMode.value=null;selectedPreview.value=[];await loadCollectedItems()}catch(cause){toastError(errorMessage(cause))}finally{batchBusy.value=false}}
const previewTarget = ref<VideoCrawlerItem | null>(null)
const previewMode = ref<'collect' | 'download'>('collect')
const previewBusy = ref(false)
const previewError = ref('')

// Player state
const playerOpen = ref(false)
const playerBusy = ref(false)
const playerError = ref('')
const playInfo = ref<VideoSourcePlayInfo | null>(null)
const playerResourceId = ref('')
const playerEpisodeId = ref('')
const playerEpisodes = ref<UnifiedPlayerEpisode[]>([])

// Download dialog state
const downloadTarget = ref<VideoItem | null>(null)
const downloadBusy = ref(false)
const downloadError = ref('')

const fetchCollected = latestOnly(async (sourceId: string) => {
  const [regular, hentai] = await Promise.all([
    window.baoyi.video.list(plain({ group: 'all' })),
    window.baoyi.video.list(plain({ group: 'all', type: 'hentai' })).catch(() => [] as VideoItem[])
  ])
  const byId = new Map<string, VideoItem>()
  for (const v of [...regular, ...hentai]) {
    if (v.remote_source_id === sourceId) byId.set(v.id, v)
  }
  const matched = [...byId.values()].sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))
  const nextCovers: Record<string, string> = {}
  await Promise.all(
    matched.slice(0, 60).map(async (item) => {
      if (item.poster_path) {
        const local = posterUrl(item.poster_path, item.updated_at)
        if (local) {
          nextCovers[item.id] = local
          return
        }
      }
      if (item.remote_cover_url) {
        try {
          const proxied = await window.baoyi.video.sources.proxyCover(item.id)
          if (proxied) nextCovers[item.id] = proxied
        } catch {
          /* best-effort */
        }
      }
    })
  )
  return { matched, nextCovers }
})

async function loadCollectedItems(): Promise<void> {
  loadingItems.value = true
  try {
    const res = await fetchCollected(props.source.id)
    if (res === STALE) return
    collectedItems.value = res.matched
    coverUrls.value = res.nextCovers
    brokenCollectedCovers.value = {}
    loadingItems.value = false
  } catch (cause) {
    toastError(errorMessage(cause))
    loadingItems.value = false
  }
}

async function startCrawl(): Promise<void> {
  if (running.value) return
  running.value = true
  runError.value = ''
  const parsedTags = extraTags.value.map((t) => t.trim()).filter(Boolean).slice(0, 30)
  try {
    const res = await window.baoyi.video.sources.crawlerRun(plain({
      sourceId: props.source.id,
      feed: selectedFeed.value,
      limit: Math.min(200, Math.max(1, Math.round(Number(limit.value) || 20))),
      collectToLibrary: false,
      category: targetCategory.value || undefined,
      collectionName: collectionName.value.trim() || undefined,
      tags: parsedTags.length ? parsedTags : undefined
    }))
    videoCrawlerMemory.set(res.sourceId,res)
    lastResult.value = res
    if (res.circuitBroken && res.circuitReason) {
      runError.value = errorMessage(res.circuitReason)
    } else {
      success(tr('采集完成：发现 {p0} 条，去重 {p1} 条，可浏览 {p2} 条', {
        p0: res.discovered,
        p1: res.deduped,
        p2: res.resolved
      }))
    }
    await loadCollectedItems()
  } catch (cause) {
    runError.value = errorMessage(cause)
  } finally {
    running.value = false
  }
}

async function stopCrawl(): Promise<void> {
  try {
    await window.baoyi.video.sources.crawlerStop(props.source.id)
    running.value = false
    success(tr('已发送停止采集指令'))
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}

const fetchPlayResource = latestOnly((resourceId: string, episodeId?: string) =>
  window.baoyi.video.sources.playResource(resourceId, episodeId)
)
const fetchPreviewPlay = latestOnly((sourceId: string, key: string) =>
  window.baoyi.video.sources.playback(sourceId, key)
)

async function playCollected(item: VideoItem): Promise<void> {
  playerOpen.value = true
  playerBusy.value = true
  playerError.value = ''
  playInfo.value = null
  playerResourceId.value = item.id
  playerEpisodeId.value = ''
  playerEpisodes.value = []
  try {
    const res = await fetchPlayResource(item.id)
    if (res === STALE) return
    playInfo.value = res
    playerEpisodeId.value = res.localEpisodeId || ''
    playerEpisodes.value = res.episodes || []
    playerBusy.value = false
  } catch (cause) {
    playerError.value = errorMessage(cause)
    playerBusy.value = false
  }
}

async function switchPlayerEpisode(id: string) {
  if (!playerResourceId.value || playerBusy.value) return
  playerBusy.value = true; playerError.value = ''
  try {
    const res = await fetchPlayResource(playerResourceId.value, id)
    if (res === STALE) return
    playInfo.value = res; playerEpisodeId.value = id
    playerBusy.value = false
  } catch(cause) {
    playerError.value = errorMessage(cause)
    playerBusy.value = false
  }
}
const readPersistedPreviews = latestOnly((sourceId: string) =>
  window.baoyi.video.sources.crawlerPreviews(sourceId)
)

async function loadPersistedPreviews(sourceId: string): Promise<void> {
  try {
    const cached = await readPersistedPreviews(sourceId)
    if (cached === STALE) return
    if (cached) {
      videoCrawlerMemory.set(sourceId, cached)
      lastResult.value = cached
    } else if (!videoCrawlerMemory.has(sourceId)) {
      lastResult.value = null
    }
  } catch {
    /* best-effort */
  }
}

async function clearPreviewCache(): Promise<void> {
  try {
    await window.baoyi.video.sources.crawlerPreviewsClear(props.source.id)
    videoCrawlerMemory.delete(props.source.id)
    lastResult.value = null
    selectedPreview.value = []
    success(tr('已清空暂存的采集结果'))
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}

async function playPreview(item: VideoCrawlerItem): Promise<void> {
  playerOpen.value = true
  playerBusy.value = true
  playerError.value = ''
  playInfo.value = null
  playerResourceId.value = collectedIds.value.get(item.discovery_key) || ''
  playerEpisodeId.value = ''
  playerEpisodes.value = []
  try {
    const res = await fetchPreviewPlay(props.source.id, item.discovery_key)
    if (res === STALE) return
    playInfo.value = res
    playerBusy.value = false
  } catch (cause) {
    const base = errorMessage(cause)
    playerError.value = tr('{p0}（若为上次暂存的采集结果，临时播放地址可能已过期，可重新点击「开始采集」刷新）', { p0: base })
    playerBusy.value = false
  }
}

function openPreviewAction(item: VideoCrawlerItem, mode: 'collect' | 'download'): void {
  previewTarget.value = item
  previewMode.value = mode
  previewError.value = ''
}

async function confirmPreviewAction(choice: CollectDialogChoice): Promise<void> {
  const item = previewTarget.value
  if (!item) return
  previewBusy.value = true
  previewError.value = ''
  const input: VideoSourceCollectInput = {
    sourceId: props.source.id, itemId: item.discovery_key, title: item.title,
    description: item.description, coverUrl: item.thumbnail?.url, playUrl: item.media.url,
    pageUrl: item.detail_url, studio: item.author, durationSec: item.duration_seconds,
    category: choice.category,
      collectionName: choice.collectionName || undefined,
    tags: [...new Set([...(item.tags || []), ...choice.tags])], skipDetailFetch: true
  }
  try {
    if (previewMode.value === 'collect') {
      await window.baoyi.video.sources.collect(plain(input))
      success(tr('已加入影视库'))
    } else {
      const result = await window.baoyi.video.sources.batchDownload(plain({
        items: [input], category: choice.category,
      root:choice.root,sourceLabel:choice.quality, collectionName: choice.collectionName || undefined,
        tags: [...choice.tags]
      }))
      if (result.failed.length) {
        previewError.value = result.failed.map(f => f.error).join('；')
        return
      }
      success(tr('已加入下载队列'))
      workflow.showRecords.value = true
    }
    previewTarget.value = null
    await loadCollectedItems()
  } catch (cause) {
    previewError.value = errorMessage(cause)
  } finally {
    previewBusy.value = false
  }
}

async function confirmDownload(choice: CollectDialogChoice): Promise<void> {
  const item = downloadTarget.value
  if (!item) return
  downloadBusy.value = true
  downloadError.value = ''
  try {
    const res = await window.baoyi.video.sources.batchDownload(plain({
      items: [{
        sourceId: props.source.id,
        itemId: item.remote_id || item.id,
        title: videoTitle(item),
        coverUrl: item.remote_cover_url || undefined,
        pageUrl: item.official_url || undefined,
        description: item.description || undefined,
        tags: [...(item.tags || [])]
      }],
      category: choice.category,
      root:choice.root,sourceLabel:choice.quality,
      collectionName: choice.collectionName || undefined,
      tags: [...(choice.tags || [])],

    }))
    if (res.failed.length) {
      downloadError.value = res.failed.map((f) => f.error).join('；')
      return
    }
    downloadTarget.value = null
    success(tr('已加入下载队列'))
    workflow.showRecords.value = true
  } catch (cause) {
    downloadError.value = errorMessage(cause)
  } finally {
    downloadBusy.value = false
  }
}

watch(
  () => props.source.id,
  (sourceId) => {
    selectedFeed.value = feeds.value[0]?.id || 'default'
    targetCategory.value = props.source.contentRating === 'adult' ? '里番' : '其他'
    selectedPreview.value=[];batchMode.value=null
    lastResult.value = videoCrawlerMemory.get(sourceId) || null
    previewTarget.value = null
    runError.value = ''
    void loadPersistedPreviews(sourceId)
    void loadCollectedItems()
  },
  { immediate: true }
)

let unsubLibrary: (() => void) | undefined
onMounted(() => {
  unsubLibrary = window.baoyi.video.onLibraryChanged(() => {
    void loadCollectedItems()
  })
})
onBeforeUnmount(() => {
  unsubLibrary?.()
})
</script>

<template>
  <section class="crawler-wb">
    <header class="crawler-wb__head">
      <div>
        <p class="crawler-wb__eyebrow">{{ $t('脚本工作台') }}</p>
        <h1>{{ source.name }}</h1>
        <p v-if="source.description" class="crawler-wb__desc">{{ source.description }}</p>
      </div>
      <div class="crawler-wb__headActions">
        <button class="btn btn--ghost" type="button" :disabled="loadingItems" @click="loadCollectedItems">
          <RefreshCw :size="15" />{{ $t('刷新收藏') }}
        </button>
        <button
          v-if="!running"
          class="btn btn--primary"
          type="button"
          @click="startCrawl"
        >
          <Play :size="15" />{{ $t('开始采集') }}
        </button>
        <button
          v-else
          class="btn btn--danger"
          type="button"
          @click="stopCrawl"
        >
          <Square :size="15" />{{ $t('停止采集') }}
        </button>
      </div>
    </header>

    <form class="crawler-wb__panel" @submit.prevent="startCrawl">
      <div class="crawler-wb__grid">
        <label class="crawler-wb__field">
          <span>{{ $t('频道') }}</span>
          <select v-model="selectedFeed" class="input" :disabled="running">
            <option v-for="f in feeds" :key="f.id" :value="f.id">{{ f.label }}</option>
          </select>
        </label>
        <label class="crawler-wb__field">
          <span>{{ $t('本次目标数量（1–200）') }}</span>
          <input v-model.number="limit" class="input" type="number" min="1" max="200" :disabled="running" />
        </label>
        <label class="crawler-wb__field">
          <span>{{ $t('目标类型') }}</span>
          <select v-model="targetCategory" class="input" :disabled="running">
            <option v-for="cat in categories" :key="cat" :value="cat">{{ cat }}</option>
          </select>
        </label>
        <label class="crawler-wb__field">
          <span>{{ $t('分组（可选）') }}</span>
          <input v-model="collectionName" class="input" type="text" maxlength="80" :disabled="running" :placeholder="$t('例如：待看清单')" />
        </label>
        <div class="crawler-wb__field crawler-wb__field--wide">
          <span>{{ $t('附加标签（可选）') }}</span>
          <TagEditor
            v-model="extraTags"
            compact
            :disabled="running"
            :placeholder="$t('输入标签回车添加，例如：推荐、精选')"
          />
        </div>
      </div>
    </form>

    <p class="crawler-wb__hint">{{ $t('采集结果可直接浏览和播放；点击「收藏」才加入影视库，点击「下载」会下载并入库。') }}</p>

    <p v-if="running" class="crawler-wb__status" role="status">
      {{ $t('正在采集并解析作品，请稍候…') }}
    </p>
    <p v-if="runError" class="crawler-wb__error" role="alert">{{ runError }}</p>

    <div v-if="lastResult" class="crawler-wb__stats">
      <div class="stat-pill"><span>{{ $t('已发现') }}</span><strong>{{ lastResult.discovered }}</strong></div>
      <div class="stat-pill"><span>{{ $t('跳过重复') }}</span><strong>{{ lastResult.deduped }}</strong></div>
      <div class="stat-pill"><span>{{ $t('可浏览') }}</span><strong>{{ lastResult.resolved }}</strong></div>
      <div class="stat-pill stat-pill--accent"><span>{{ $t('已收藏') }}</span><strong>{{ previewItems.filter(item => collectedIds.has(item.discovery_key)).length }}</strong></div>
    </div>

    <div v-if="lastResult?.itemErrors?.length" class="crawler-wb__itemErrors">
      <p>{{ $t('部分条目解析未通过（共 {p0} 条）：', { p0: lastResult.itemErrors.length }) }}</p>
      <ul>
        <li v-for="(err, idx) in lastResult.itemErrors.slice(0, 8)" :key="idx">
          {{ err.key || $t('来源') }} — {{ err.message }}
        </li>
      </ul>
    </div>

    <details v-if="lastResult?.stderrTail?.length" class="crawler-wb__logs">
      <summary><Terminal :size="14" />{{ $t('最近运行日志（{p0} 行）', { p0: lastResult.stderrTail.length }) }}</summary>
      <pre>{{ lastResult.stderrTail.join('\n') }}</pre>
    </details>

    <div v-if="previewItems.length" class="crawler-wb__libraryHead">
      <h2>{{ $t('采集预览结果（{p0}）', { p0: previewItems.length }) }}</h2>
      <button class="btn btn--ghost" type="button" @click="selectedPreview=previewItems.map(item=>item.discovery_key)">{{ $t('全选') }}</button>
      <button class="btn btn--ghost" type="button" @click="selectedPreview=[]">{{ $t('取消勾选') }}</button>
      <button class="btn btn--ghost" type="button" :disabled="!batchItems.length" @click="batchMode='collect'">{{ $t('收藏所选') }}</button>
      <button class="btn btn--ghost" type="button" :disabled="!batchItems.length" @click="batchMode='download'">{{ $t('下载所选') }}</button>
      <button class="btn btn--ghost" type="button" :disabled="running" @click="clearPreviewCache">{{ $t('清空结果') }}</button>
    </div>
    <div v-if="previewItems.length" class="crawler-wall crawler-wall--preview">
      <article v-for="item in previewItems" :key="item.discovery_key" class="crawler-card"><label class="crawler-select"><input v-model="selectedPreview" type="checkbox" :value="item.discovery_key" :aria-label="$t('选择作品：')+item.title"/></label>
        <button type="button" class="crawler-card__poster" @click="playPreview(item)">
          <img v-if="item.coverProxyUrl && !brokenPreviewCovers[item.discovery_key]" :src="item.coverProxyUrl" :alt="item.title" loading="lazy" @error="brokenPreviewCovers[item.discovery_key] = true" />
          <span v-else class="crawler-card__initial">{{ item.title.charAt(0).toUpperCase() || '?' }}</span>
          <span v-if="collectedIds.has(item.discovery_key)" class="crawler-card__badge">{{ $t('已在库中') }}</span>
        </button>
        <button type="button" class="crawler-card__title" @click="playPreview(item)">{{ item.title }}</button>
        <div class="crawler-card__actions">
          <button type="button" @click="playPreview(item)"><Play :size="12" />{{ $t('播放') }}</button>
          <button type="button" :disabled="collectedIds.has(item.discovery_key)" @click="openPreviewAction(item, 'collect')"><BookmarkPlus :size="12" />{{ collectedIds.has(item.discovery_key) ? $t('已收藏') : $t('收藏') }}</button>
          <button type="button" @click="openPreviewAction(item, 'download')"><Download :size="12" />{{ $t('下载') }}</button>
        </div>
      </article>
    </div>

    <div class="crawler-wb__libraryHead">
      <h2>{{ $t('该爬虫已在库中作品（{p0}）', { p0: collectedItems.length }) }}</h2>
    </div>

    <div v-if="loadingItems && !collectedItems.length" class="crawler-wb__empty" role="status">
      {{ $t('正在加载已在库中作品…') }}
    </div>
    <div v-else-if="!collectedItems.length" class="crawler-wb__empty">
      <Film :size="36" :stroke-width="1" />
      <h3>{{ $t('尚未收藏此爬虫的作品') }}</h3>
      <p>{{ $t('先点击「开始采集」，再从结果中选择想收藏的作品。') }}</p>
    </div>
    <div v-else class="crawler-wall">
      <article v-for="item in collectedItems" :key="item.id" class="crawler-card">
        <button type="button" class="crawler-card__poster" @click="router.push({ name: 'video-detail', params: { id: item.id } })">
          <img v-if="coverUrls[item.id] && !brokenCollectedCovers[item.id]" :src="coverUrls[item.id]" :alt="videoTitle(item)" loading="lazy" @error="brokenCollectedCovers[item.id] = true" />
          <span v-else class="crawler-card__initial">{{ videoTitle(item).charAt(0).toUpperCase() || '?' }}</span>
          <span class="crawler-card__badge" :class="item.storage_state">
            {{ item.storage_state === 'local' ? $t('已存本地') : item.storage_state === 'partial' ? $t('部分已存') : $t('在线收藏') }}
          </span>
        </button>
        <button type="button" class="crawler-card__title" @click="router.push({ name: 'video-detail', params: { id: item.id } })">
          {{ videoTitle(item) }}
        </button>
        <div class="crawler-card__actions">
          <button type="button" @click="playCollected(item)"><Play :size="12" />{{ $t('播放') }}</button>
          <button type="button" @click="downloadTarget = item; downloadError = ''"><Download :size="12" />{{ $t('下载') }}</button>
          <button type="button" @click="router.push({ name: 'video-detail', params: { id: item.id } })"><FolderOpen :size="12" />{{ $t('详情') }}</button>
        </div>
      </article>
    </div>

    <UnifiedVideoPlayer
      v-if="playerOpen"
      :play-info="playInfo"
      :resource-id="playerResourceId"
      :episode-id="playerEpisodeId"
      :episodes="playerEpisodes"
      :busy="playerBusy"
      :error="playerError"
      @select-episode="switchPlayerEpisode"
      @close="playerOpen = false; playInfo = null"
    />

    <VideoCollectDialog v-if="batchMode" :mode="batchMode" :titles="batchItems.map(item=>item.title)" :default-category="targetCategory" :default-collection="collectionName" :busy="batchBusy" @close="batchMode=null" @confirm="confirmBatch"/>
    <VideoCollectDialog
      v-if="previewTarget"
      :mode="previewMode"
      :source-id="source.id" :item-id="previewTarget.discovery_key"
      :titles="[previewTarget.title]"
      :default-category="targetCategory"
      :default-collection="collectionName"
      :default-tags="[...new Set([...(previewTarget.tags || []), ...extraTags])]"
      :busy="previewBusy"
      :error="previewError"
      @close="previewTarget = null; previewError = ''"
      @confirm="confirmPreviewAction"
    />

    <VideoCollectDialog
      v-if="downloadTarget"
      mode="download"
      :source-id="source.id" :item-id="downloadTarget.remote_id || downloadTarget.id"
      :titles="[videoTitle(downloadTarget)]"
      :default-category="downloadTarget.category || targetCategory"
      :default-collection="downloadTarget.collection_name || collectionName"
      :default-tags="downloadTarget.tags || []"
      :busy="downloadBusy"
      :error="downloadError"
      @close="downloadTarget = null; downloadError = ''"
      @confirm="confirmDownload"
    />
  </section>
</template>

<style scoped>
.crawler-wb { display: flex; flex-direction: column; gap: 18px; }
.crawler-wb__head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.crawler-wb__eyebrow { font-size: 11px; letter-spacing: 2px; color: var(--text-faint); margin: 0 0 6px; }
.crawler-wb__head h1 { font-family: var(--font-display); font-size: 28px; font-weight: 500; margin: 0; }
.crawler-wb__desc { margin: 8px 0 0; font-size: 12px; color: var(--text-sub); }
.crawler-wb__headActions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.crawler-wb__panel { padding: 16px; border: 1px solid var(--divider); border-radius: 10px; background: var(--bg-card); }
.crawler-wb__grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }
.crawler-wb__field { display: grid; gap: 6px; font-size: 12px; color: var(--text-sub); }
.crawler-wb__field--wide { grid-column: 1 / -1; }
.crawler-wb__status { margin: 0; padding: 10px 14px; border-radius: 8px; background: var(--hover-surface); color: var(--text-main); font-size: 12px; }
.crawler-wb__hint { margin: 0; font-size: 12px; color: var(--text-sub); line-height: 1.7; }
.crawler-wb__error { margin: 0; padding: 10px 14px; border-radius: 8px; background: var(--danger-bg); color: var(--danger); font-size: 12px; }
.crawler-wb__stats { display: flex; flex-wrap: wrap; gap: 10px; }
.stat-pill { display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px; border: 1px solid var(--divider); border-radius: 8px; background: var(--bg-card); font-size: 12px; color: var(--text-sub); }
.stat-pill strong { font-size: 15px; color: var(--text-main); }
.stat-pill--accent strong { color: var(--accent-ink); }
.crawler-wb__itemErrors { padding: 10px 14px; border: 1px solid var(--divider); border-radius: 8px; background: var(--bg-card); font-size: 12px; color: var(--text-sub); }
.crawler-wb__itemErrors p { margin: 0 0 6px; }
.crawler-wb__itemErrors ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; }
.crawler-wb__logs { border: 1px solid var(--divider); border-radius: 8px; background: var(--bg-card); padding: 10px 14px; font-size: 12px; }
.crawler-wb__logs summary { display: flex; align-items: center; gap: 6px; cursor: pointer; color: var(--text-sub); }
.crawler-wb__logs pre { margin: 10px 0 0; max-height: 200px; overflow: auto; font-family: monospace; font-size: 11px; line-height: 1.5; color: var(--text-main); white-space: pre-wrap; word-break: break-all; }
.crawler-wb__libraryHead h2 { margin: 4px 0 0; font-size: 15px; font-weight: 500; }
.crawler-wb__empty { min-height: 220px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; text-align: center; color: var(--text-sub); }
.crawler-wb__empty h3 { margin: 0; font-size: 16px; color: var(--text-main); }
.crawler-wb__empty p { margin: 0; font-size: 12px; max-width: 440px; line-height: 1.7; }
.crawler-wall { display: grid; grid-template-columns: repeat(auto-fill, minmax(156px, 1fr)); gap: 20px 16px; }
.crawler-card { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.crawler-card__poster { position: relative; width: 100%; aspect-ratio: 2 / 3; border: 1px solid var(--card-border); border-radius: 8px; overflow: hidden; padding: 0; background: var(--bg-card); display: grid; place-items: center; cursor: pointer; }
.crawler-card__poster img { width: 100%; height: 100%; object-fit: cover; }
.crawler-card__initial { font-family: var(--font-display); font-size: 32px; color: var(--text-sub); }
.crawler-card__badge { position: absolute; right: 7px; bottom: 7px; padding: 2px 7px; border-radius: 5px; font-size: 11px; color: var(--media-ink); background: var(--media-scrim); }
.crawler-card__badge.local { background: color-mix(in srgb, var(--success) 82%, var(--media-scrim)); }
.crawler-card__badge.partial { background: color-mix(in srgb, var(--warning) 82%, var(--media-scrim)); }
.crawler-card__title { border: 0; background: transparent; padding: 0; text-align: left; color: var(--text-main); font-size: 13px; line-height: 1.5; cursor: pointer; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.crawler-card__actions { display: flex; gap: 10px; }
.crawler-card__actions button { display: inline-flex; align-items: center; gap: 4px; border: 0; background: transparent; padding: 3px 0; font-size: 11px; color: var(--text-sub); cursor: pointer; }
.crawler-card__actions button:hover { color: var(--accent-ink); }
</style>
