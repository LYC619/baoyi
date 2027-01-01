<script setup lang="ts">
import { tr } from "../../i18n/index.ts"

import { latestOnly, STALE } from '@/composables/latestOnly'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  ArrowLeft,
  Download,
  FolderInput,
  FolderOpen,
  Globe,
  Link2,
  Play,
  RefreshCw,
  Sparkles,
  Trash2,
  Wrench,
} from 'lucide-vue-next'
import PluginRunDialog from '@/components/plugins/PluginRunDialog.vue'
import UnifiedVideoPlayer, { type UnifiedPlayerEpisode } from '@/components/video/UnifiedVideoPlayer.vue'
import VideoCollectDialog, { type CollectDialogChoice } from '@/components/video/VideoCollectDialog.vue'
import VideoSourceDialog from '@/components/video/VideoSourceDialog.vue'
import VideoRemovalDialog from '@/components/video/VideoRemovalDialog.vue'
import VideoItems from '@/components/video/VideoItems.vue'
import AudioDetail from '@/components/video/AudioDetail.vue'
import VideoDetailHero from '@/components/video/VideoDetailHero.vue'
import VideoEpisodeReadingPanel from '@/components/video/VideoEpisodeReadingPanel.vue'
import VideoFilesInfoTab from '@/components/video/VideoFilesInfoTab.vue'
import ResourceBacklinksPanel from '@/components/workspace/ResourceBacklinksPanel.vue'
import OrganizePanel from '@/components/video/OrganizePanel.vue'
import EpisodeArtworkDialog from '@/components/video/EpisodeArtworkDialog.vue'
import { confirmDialog } from '@/composables/useDialog'
import { useVideoWorkflow } from '@/composables/useVideoWorkflow'
import { useResourceDetail } from '@/composables/useResourceDetail'
import { useToast } from '@/composables/useToast'
import { reidentifyVideo, useMediaScan } from '@/composables/useMediaScan'
import { useVideoStore } from '@/stores/video'
import type { Episode, VideoItem, WatchStatus } from '@/types'
import type { VideoSourcePlayInfo } from '@/types/video-source'
import type { VideoWorkContent, VideoWorkLibrary } from '@/types/video-workflow'
import { registeredVideoContent } from '@/utils/video-content'
import { errorMessage, plain, videoTitle } from '@/utils'

const HENTAI_CATEGORY = '里番'
const DEFAULT_VIDEO_CATEGORY = '其他'

const props = defineProps<{ id: string }>()
const router = useRouter()
const store = useVideoStore()
const { success, error, toast } = useToast()

const item = ref<VideoItem | null>(null)
const library = ref<VideoWorkLibrary | null>(null)
const episodes = ref<Episode[]>([])
const loading = ref(true), checking=ref(false)
const sourceName = ref('')
const primary = computed(()=>item.value?.remote_source_id ? library.value?.sources?.find(s=>s.provider===item.value?.remote_source_id) : library.value?.sources?.[0])
const sourceId = computed(()=>item.value?.remote_source_id || primary.value?.provider || (item.value?.hanime_id ? 'hanime' : ''))
const remoteId = computed(()=>item.value?.remote_id || (primary.value?.scope==='work' || sourceId.value==='hanime' ? primary.value?.externalId : '') || (sourceId.value==='hanime' && item.value?.hanime_id) || '')
const sourceUrl = computed(()=>[primary.value?.pageUrl,item.value?.official_url,sourceId.value==='hanime'?hanimeUrl.value:''].find(url=>url && URL.canParse(url) && /^https?:\/\//i.test(url)) || '')
const readSourceName = latestOnly(async (id:string)=>id ? (await window.baoyi.video.sources.list(true)).find(s=>s.id.toLowerCase()===id.toLowerCase())?.name : '')
watch(sourceId,async id=>{
  sourceName.value=''
  try {
    const name=await readSourceName(id)
    if(name!==STALE)sourceName.value=name || (id==='hanime'?'Hanime':id?tr('在线来源'):'')
  } catch(cause){error(errorMessage(cause))}
})
const activeTab = ref<'contents' | 'description' | 'notes' | 'files'>('contents')
const sourceOpen = ref(false)
const removalEpisode = ref('')
const removalWork = ref(false)
const selectedEpisodeId = ref('')
let readingScopeInitialized = false

const selectedEpisode = computed(
  () => library.value?.contents.find((episode) => episode.id === selectedEpisodeId.value) ?? null
)
const detailTabs = computed(() => [
  { id:'contents' as const,label:tr('作品内容'),count:episodes.value.length },
  { id:'description' as const,label:tr('简介') },
  { id:'notes' as const,label:tr('笔记') },
  { id:'files' as const,label:tr('文件与信息') },
])

watch(
  () => router.currentRoute?.value.query.tab,
  (value) => {
    activeTab.value = detailTabs.value.find((t) => t.id === value)?.id || 'contents'
  },
  { immediate: true }
)
watch(activeTab, (value) => {
  if (router.currentRoute?.value && router.currentRoute.value.query.tab !== value) {
    void router.replace({ query: { ...router.currentRoute.value.query, tab: value } })
  }
})

function showEpisode(episode: VideoWorkContent): void {
  selectedEpisodeId.value = episode.id
  activeTab.value = 'description'
  void nextTick(() => document.getElementById('video-tab-description')?.focus({ preventScroll: true }))
}

function tabKeydown(event: KeyboardEvent): void {
  const index = detailTabs.value.findIndex((tab) => tab.id === activeTab.value)
  const target =
    event.key === 'ArrowRight'
      ? (index + 1) % detailTabs.value.length
      : event.key === 'ArrowLeft'
        ? (index + detailTabs.value.length - 1) % detailTabs.value.length
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? detailTabs.value.length - 1
            : -1
  if (target < 0) return
  event.preventDefault()
  activeTab.value = detailTabs.value[target].id
  void nextTick(() => document.getElementById('video-tab-' + activeTab.value)?.focus())
}

const busyEpisode = ref('')
async function scrapeSelected(work=false) {
  if(busyEpisode.value)return
  const id=work || episodes.value.length<2 ? undefined : selectedEpisode.value?.id
  busyEpisode.value=id || props.id
  try {
    const result=await window.baoyi.video.scrapeEpisode(props.id,id)
    await refreshLibrary()
    if(result.warnings.length)toast(result.warnings.join('；'))
    else success(tr('资料已更新'))
  } catch(cause){error(errorMessage(cause))} finally {busyEpisode.value=''}
}

async function pickEpisodeImage(role: 'poster' | 'thumbnail'): Promise<void> {
  if (!selectedEpisode.value) return
  try {
    if (await window.baoyi.video.pickEpisodeArtwork(selectedEpisode.value.id, role)) {
      await refreshLibrary()
    }
  } catch (e) {
    error(errorMessage(e))
  }
}

let pendingEpisodeSave: Promise<Episode | null> = Promise.resolve(null)
function saveEpisode(patch: Partial<Episode>, episodeId = selectedEpisode.value?.id): Promise<Episode | null> {
  if (!episodeId) return Promise.resolve(null)
  pendingEpisodeSave = pendingEpisodeSave.then(() => persistEpisode(episodeId, patch))
  return pendingEpisodeSave
}

async function persistEpisode(episodeId: string, patch: Partial<Episode>): Promise<Episode | null> {
  busyEpisode.value = episodeId
  try {
    const result = await window.baoyi.video.updateEpisode(episodeId, patch)
    if (result.episode && library.value) {
      const index = library.value.contents.findIndex((episode) => episode.id === episodeId)
      if (index >= 0) Object.assign(library.value.contents[index], result.episode)
    }
    store.merge(result.item)
    success(tr("已保存单集资料"))
    return result.episode || null
  } catch (cause) {
    error(tr("保存单集资料失败：") + errorMessage(cause))
    return null
  } finally {
    busyEpisode.value = ''
  }
}

const loadError = ref('')
const organizeTrigger = ref<HTMLButtonElement | null>(null)
const downloadFlow = computed(() => useVideoWorkflow(props.id))
const itemHidden = computed(
  () =>
    item.value?.category === HENTAI_CATEGORY &&
    (!downloadFlow.value.privacyReady.value || downloadFlow.value.hideHentai.value)
)
const organizeMode = ref<'relocate' | 'history' | ''>('')
const episodeArtworkOpen = ref(false)
const toolsOpen = ref(false)
const organizeReturnFocus = ref<HTMLElement | null>(null)

const localToolEpisodes = computed(() => {
  const out: Array<{ label: string; path: string }> = []
  const seen = new Set<string>()
  for (const ep of library.value?.contents || []) {
    const videoAsset = ep.assets?.find((a) => a.role === 'video' && a.state !== 'missing' && a.state !== 'offline')
    const file = videoAsset?.path || (ep.path && !/^baoyi-remote:/i.test(ep.path) ? ep.path : '')
    if (!file || seen.has(file.toLowerCase())) continue
    seen.add(file.toLowerCase())
    out.push({ label: ep.display_label || ep.title || file.split(/[\\/]/).pop() || file, path: file })
  }
  if (
    !out.length &&
    item.value?.path &&
    !/^baoyi-remote:/i.test(item.value.path) &&
    /\.(mp4|mkv|mov|avi|webm|ts|m4v|flv|wmv)$/i.test(item.value.path)
  ) {
    out.push({ label: videoTitle(item.value), path: item.value.path })
  }
  return out
})

watch(
  itemHidden,
  (hidden) => {
    if (hidden) {
      organizeMode.value = ''
      downloadFlow.value.reset()
    }
  },
  { flush: 'sync' }
)

const readDetail = latestOnly(async (mode: 'load' | 'refresh' | 'check') => {
  const id = props.id
  if (mode === 'check') {
    const sync = await window.baoyi.video.syncFiles(id)
    return { item: await window.baoyi.video.get(id), library: sync.library, sync }
  }
  const initial = mode === 'load' ? await window.baoyi.video.get(id) : null
  const content = mode === 'refresh' || initial ? await window.baoyi.video.library(id) : null
  const loadedItem = mode === 'refresh' || content?.contents.length ? await window.baoyi.video.get(id) : initial
  return { item: loadedItem, library: content, sync: null }
})

let unlistenLibrary: (() => void) | undefined

async function load(): Promise<void> {
  loading.value = true
  checking.value = false
  loadError.value = ''
  library.value = null
  try {
    const result = await readDetail('load')
    if (result === STALE) return
    item.value = result.item
    library.value = result.library
    episodes.value = result.library?.contents ?? []
  } catch (err) {
    error(tr("读取影视条目失败：{p0}", {p0: (errorMessage(err))}))
    loadError.value = tr("读取影视条目失败：") + errorMessage(err)
    item.value = null
    episodes.value = []
  }
  loading.value = false
}

async function refreshLibrary(): Promise<void> {
  checking.value = true
  try {
    const result = await readDetail('refresh')
    if (result === STALE) return
    item.value = result.item
    library.value = result.library
    episodes.value = result.library!.contents
    store.merge(result.item)
    void store.refreshCounts()
  } catch (err) {
    error(tr("检查文件失败：") + errorMessage(err))
  }
  checking.value = false
  loading.value = false
}

const lastCheck = ref('')
async function checkFiles(): Promise<void> {
  if (checking.value) return
  checking.value = true
  try {
    const result = await readDetail('check')
    if (result === STALE) return
    library.value = result.library
    episodes.value = result.library!.contents
    item.value = result.item
    const sync = result.sync!
    lastCheck.value = sync.message
    store.merge(result.item)
    void store.reload()
    if (sync.warnings.length) toast(sync.message + '；' + sync.warnings[0])
    else success(sync.message)
  } catch (cause) {
    lastCheck.value = tr("检查未完成：") + errorMessage(cause)
    error(lastCheck.value)
  }
  checking.value = false
}


function openOrganize(mode: 'relocate' | 'history'): void {
  if (!item.value || itemHidden.value) return
  organizeReturnFocus.value = (document.activeElement instanceof HTMLElement ? document.activeElement : null) || organizeTrigger.value
  organizeMode.value = mode
}

async function markWatched(content: VideoWorkContent | null, status: WatchStatus) {
  if (busyEpisode.value) return
  if (content && !await setEpisodeStatus(content,status))return
  if ((!content || episodes.value.length===1) && !await save({watch_status:status}))return
  success(status==='watched'?tr('已标记为已看'):status==='unwatched'?tr('已标记为未看'):tr('观看状态已更新'))
  await refreshLibrary()
}

onMounted(() => {
  void load()
  const refresh = (id: string) => {
    if (!id || id === props.id) void refreshLibrary()
  }
  const unsubscribeLibrary = window.baoyi.video.onLibraryChanged(refresh)
  const unsubscribeProgress = window.baoyi.video.onProgressChanged(refresh)
  unlistenLibrary = () => { unsubscribeLibrary(); unsubscribeProgress() }
})
onBeforeUnmount(() => unlistenLibrary?.())


watch(
  () => library.value?.contents,
  (contents) => {
    if (!contents) return
    const registered = contents.filter(registeredVideoContent)
    if (registered.length !== contents.length) {
      library.value = { ...library.value!, contents: registered }
      episodes.value = registered
      return
    }
    if (selectedEpisodeId.value && !contents.some((episode) => episode.id === selectedEpisodeId.value)) {
      selectedEpisodeId.value = ''
    }
    if (readingScopeInitialized) return
    readingScopeInitialized = true
    const requestedEpisode = router.currentRoute?.value.query.episode
    if (
      !selectedEpisodeId.value &&
      typeof requestedEpisode === 'string' &&
      contents.some((e) => e.id === requestedEpisode)
    ) {
      selectedEpisodeId.value = requestedEpisode
      activeTab.value = 'description'
    }
    if (contents.length===1) selectedEpisodeId.value=''
  }
)

const posterBusy = ref(false)
const videoScan = useMediaScan('video')
const refreshingIdentify = ref(false)
const reidentifying = computed(() => refreshingIdentify.value || videoScan.running.value)

async function fetchPoster(): Promise<void> {
  if (!item.value || posterBusy.value) return
  posterBusy.value = true
  try {
    const r = await window.baoyi.video.fetchPoster(item.value.id)
    if (r.item) item.value = r.item
    store.merge(r.item)
    if (r.ok) success(r.message)
    else error(r.message)
  } catch (err) {
    error(tr("查找海报失败：{p0}", {p0: (errorMessage(err))}))
  } finally {
    posterBusy.value = false
  }
}

async function pickPoster(): Promise<void> {
  if (!item.value) return
  const r = await window.baoyi.video.pickPoster(item.value.id)
  if (!r) return
  if (!r.ok) {
    error(r.message)
    return
  }
  if (r.item) item.value = r.item
  store.merge(r.item)
  success(r.message)
}

async function clearPoster(): Promise<void> {
  if (!item.value?.poster_path) return
  const ok = await confirmDialog({
    title: tr('恢复默认海报占位？'),
    message: tr("将移除抱一保存的海报副本并恢复首字占位，你原有的本地图片不受影响。"),
    confirmText: tr('移除海报'),
  })
  if (!ok) return
  const updated = await window.baoyi.video.clearPoster(item.value.id)
  if (updated) item.value = updated
  store.merge(updated)
}

async function reidentify(forceHentai: boolean): Promise<void> {
  if (!item.value || reidentifying.value) return
  const target = item.value
  if (!forceHentai && (target.remote_source_id || target.hanime_id)) {
    const proceed = await confirmDialog({
      title: tr('确认使用 AI 识别本地文件'),
      message: tr('该作品已关联在线来源，通常建议直接使用「从订阅源更新资料」。继续 AI 识别将按本地文件信息调用模型并消耗额度，是否继续？'),
      confirmText: tr('继续 AI 识别'),
      cancelText: tr('取消')
    })
    if (!proceed) return
  }
  refreshingIdentify.value = true
  try {
    const updated = await reidentifyVideo(target, forceHentai)
    if (updated) {
      if (item.value?.id === target.id) item.value = updated
      store.merge(updated)
      success(forceHentai ? tr("里番资料匹配完成") : tr("重新识别完成"))
    } else {
      toast(tr("重新识别已停止，已完成的结果已保留"))
    }
  } catch (err) {
    error(tr("识别失败：") + errorMessage(err))
  } finally {
    refreshingIdentify.value = false
  }
}

function filterByTag(tag: string): void {
  store.select({
    kind: 'tag',
    value: tag,
    ...(item.value?.category === HENTAI_CATEGORY ? { type: 'hentai' as const } : {}),
  })
  void router.push({ name: 'video-home' })
}

async function saveClassification(patch:Partial<VideoItem>) {
  const updated=await save(patch)
  if(updated) await store.refreshCounts()
  return updated
}
const { save, reveal, copyPath } = useResourceDetail({
  item,
  reveal: (id) => window.baoyi.video.revealInFolder(id),
  update: (current, patch) => store.update(current.id, patch),
})

async function saveTags(input: string[]): Promise<string[] | null> {
  const tags = [...new Set(input.map(tag => tag.trim()).filter(Boolean))]
  if (tags.length > 50) { error(tr('每项资源最多保留 50 个标签')); return null }
  return (await save({ tags }))?.tags ?? null
}

async function unprotect(fields: string[]): Promise<void> {
  if (!item.value) return
  try {
    const updated = await store.restoreScraped(item.value.id, fields)
    if (updated) item.value = updated
  } catch (err) {
    error(tr('恢复自动更新失败：')+errorMessage(err))
  }
}

async function setEpisodeStatus(e: Episode, status: WatchStatus) {
  if (busyEpisode.value) return
  busyEpisode.value = e.id
  try {
    const r = await window.baoyi.video.updateEpisode(e.id, { watch_status: status })
    if (r.episode) {
      const i = episodes.value.findIndex((x) => x.id === e.id)
      if (i >= 0) Object.assign(episodes.value[i], r.episode)
    }
    if (r.item) item.value = r.item
    store.merge(r.item)
    void store.refreshCounts()
    return !!r.episode
  } catch (err) {
    error(tr("更新单集状态失败：{p0}", {p0: (errorMessage(err))}))
  } finally {
    busyEpisode.value = ''
  }
}

const playing = ref(false)
const hasVideo = (content: VideoWorkContent) =>
  content.assets.some((asset) => asset.role === 'video' && asset.state === 'present')

const resumeContent = computed(() => {
  if (selectedEpisode.value && hasVideo(selectedEpisode.value)) return selectedEpisode.value
  const available = library.value?.contents.filter(hasVideo) ?? []
  return (
    available.find((content) => content.position_sec > 0 && content.watch_status !== 'watched') ??
    available.find((content) => content.watch_status !== 'watched' && content.watch_status !== 'dropped') ??
    available[0]
  )
})
const resumeAsset = computed(() => {
  const content = resumeContent.value
  if (content) {
    return (
      content.assets.find((asset) => asset.role === 'video' && asset.path === content.path && asset.state === 'present') ??
      content.assets.find((asset) => asset.role === 'video' && asset.state === 'present')
    )
  }
  return (
    library.value?.assets.find(
      (asset) => asset.role === 'video' && asset.path === item.value?.path && asset.state === 'present'
    ) ?? library.value?.assets.find((asset) => asset.role === 'video' && asset.state === 'present')
  )
})
const playable = computed(() => !!resumeAsset.value)
const presentCount = computed(
  () => library.value?.assets.filter((asset) => asset.role === 'video' && asset.state === 'present').length ?? 0
)

async function play(): Promise<void> {
  if (!resumeAsset.value || playing.value) return
  playing.value = true
  try {
    const outcome = await window.baoyi.video.playAsset(resumeAsset.value.id)
    if (!outcome.ok) error(outcome.message || tr("无法打开视频文件"))
    store.merge(outcome.item)
    await refreshLibrary()
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    playing.value = false
  }
}

async function revealSub(target: string): Promise<void> {
  if (!item.value) return
  try {
    const ok = await window.baoyi.video.revealSubtitle(item.value.id, target)
    if (!ok) error(tr('未找到该字幕文件'))
  } catch (cause) { error(errorMessage(cause)) }
}

function openUrl(url: string): void {
  if (url) void window.baoyi.app.openUrl(url).catch((err) => error(errorMessage(err)))
}

const tmdbUrl = computed(() => {
  const v = item.value
  if (!v?.tmdb_id) return ''
  return `https://www.themoviedb.org/${v.video_type === 'series' ? 'tv' : 'movie'}/${v.tmdb_id}`
})
const doubanUrl = computed(() => (item.value?.douban_id ? `https://movie.douban.com/subject/${item.value.douban_id}/` : ''))
const hanimeUrl = computed(() => (item.value?.hanime_id ? `https://hanime1.me/watch?v=${item.value.hanime_id}` : ''))

const hasRemoteSource = computed(()=>!!sourceId.value)
const removalTarget = computed(()=>library.value?.contents.find(ep=>ep.id===removalEpisode.value))
const canReleaseLocal = computed(() => {
  if (!remoteId.value || !library.value) return false
  const hasSource = (ep: VideoWorkContent) => ep.sources.some(s => s.provider === sourceId.value && s.externalId) ||
    (!ep.sources.length && item.value?.video_type==='movie' && library.value?.contents.length===1)
  if (removalEpisode.value) return !!removalTarget.value && hasSource(removalTarget.value)
  const local = library.value.contents.filter(hasVideo)
  return local.every(hasSource) && library.value.assets.every(asset => asset.role !== 'video' || asset.state !== 'present' ||
    local.some(ep => ep.assets.some(file => file.id === asset.id)))
})

const onlinePlayerOpen = ref(false)
const onlinePlayerBusy = ref(false)
const onlinePlayerError = ref('')
const onlinePlayInfo = ref<VideoSourcePlayInfo | null>(null)
const onlinePlayerEpisodes = ref<UnifiedPlayerEpisode[]>([])
const onlinePlayerEpisodeId = ref('')
const onlinePlayerStartAt = ref(0)

const readOnline = latestOnly((id: string, episodeId?: string) => window.baoyi.video.sources.playResource(id, episodeId))
async function playOnline(episodeId?: string): Promise<void> {
  if (!item.value) return
  onlinePlayerOpen.value = true
  onlinePlayerBusy.value = true
  onlinePlayerError.value = ''
  onlinePlayInfo.value = null
  const targetEpId = episodeId || selectedEpisodeId.value || undefined
  try {
    const res = await readOnline(item.value.id, targetEpId)
    if (res === STALE) return
    onlinePlayInfo.value = res
    onlinePlayerEpisodes.value = res.episodes || []
    onlinePlayerEpisodeId.value = res.localEpisodeId || targetEpId || ''
    const matchedEp = res.episodes?.find((e) => e.id === onlinePlayerEpisodeId.value)
    onlinePlayerStartAt.value = matchedEp ? matchedEp.positionSec : item.value.position_sec || 0
  } catch (cause) {
    onlinePlayerError.value = errorMessage(cause)
  }
  onlinePlayerBusy.value = false
}

function closeOnlinePlayer(): void {
  onlinePlayerOpen.value = false
  onlinePlayInfo.value = null
  onlinePlayerError.value = ''
  void refreshLibrary()
}

const downloadDialogOpen = ref(false)
const downloadDialogBusy = ref(false)
const downloadDialogError = ref('')

const downloadEpisodeIds = ref<string[] | undefined>()
const downloadEpisodes = ref<Array<{id:string;title:string;local:boolean}>>([])
const readRemote = latestOnly((sid:string,id:string)=>window.baoyi.video.sources.detail(sid,id))
const resolving=ref(false)
async function openDownload(only?:VideoWorkContent){
  if(!remoteId.value){error(tr('找不到对应的在线作品，请核对来源'));return}
  downloadDialogError.value=''
  const sid=sourceId.value
  const cached=(library.value?.contents||[]).flatMap(ep=>{
    const id=ep.sources.find(s=>s.provider===sid)?.externalId
    return id?[{id,title:ep.title,local:hasVideo(ep)}]:[]
  })
  resolving.value=true
  try {
    const detail=sid.startsWith('catalogue:') ? null : await readRemote(sid,remoteId.value)
    if(detail===STALE)return
    downloadEpisodes.value=detail?.episodes.length?detail.episodes.map(ep=>({id:ep.id,title:ep.title,local:cached.some(c=>c.id===ep.id && c.local)})):cached
  } catch(cause){
    if(!cached.length){error(errorMessage(cause));return}
    toast(tr('未能刷新分集，显示上次保存的列表：')+errorMessage(cause))
    downloadEpisodes.value=cached
  } finally {resolving.value=false}
  const single = item.value?.video_type==='movie' && library.value?.contents.length===1 && !library.value.contents[0].sources.length
  if (single && downloadEpisodes.value.length===1) downloadEpisodes.value[0].local=playable.value
  const target=only?.sources.find(s=>s.provider===sid)?.externalId || (single && downloadEpisodes.value.length===1 ? downloadEpisodes.value[0].id : '')
  if (only && single && !downloadEpisodes.value.length) {downloadEpisodeIds.value=undefined; downloadDialogOpen.value=true;return}
  if(only && (!target || !downloadEpisodes.value.some(e=>e.id===target))){error(tr('这一集没有对应的在线地址，请刷新来源或改用本地播放'));return}
  downloadEpisodeIds.value=target?[target]:downloadEpisodes.value.filter(e=>!e.local).map(e=>e.id)
  downloadDialogOpen.value=true
}
async function confirmOnlineDownload(choice: CollectDialogChoice): Promise<void> {
  const v = item.value
  if (!v) return
  const sid=sourceId.value, iid=remoteId.value
  if (!sid || !iid) {
    downloadDialogError.value = tr('当前作品未绑定可下载的在线源')
    return
  }
  downloadDialogBusy.value = true
  downloadDialogError.value = ''
  try {
    const res = await window.baoyi.video.sources.batchDownload(plain({
      items: [{
        sourceId: sid,
        itemId: iid,
        title: videoTitle(v),
        episodeIds: choice.episodeIds,
        coverUrl: v.remote_cover_url || undefined,
        pageUrl: v.official_url || undefined,
        description: v.description || undefined,
        tags: [...(v.tags || [])]
      }],
      category: choice.category,
      root:choice.root,sourceLabel:choice.quality,
      collectionName: choice.collectionName || undefined,
      tags: [...(choice.tags || [])]
    }))
    if (res.failed.length) {
      downloadDialogError.value = res.failed.map((f) => f.error).join('；')
      return
    }
    downloadDialogOpen.value = false
    success(tr('已加入下载队列'))
    downloadFlow.value.showRecords.value = true
  } catch (cause) {
    downloadDialogError.value = errorMessage(cause)
  } finally {
    downloadDialogBusy.value = false
  }
}


async function afterRemoval(_detachedId: string, action: string): Promise<void> {
  try {
    await store.reload()
    const stillThere = await window.baoyi.video.get(props.id)
    if (!stillThere) {
      success(tr('已从影视库移除'))
      await router.push({ name: 'video-home' })
      return
    }
    item.value = stillThere
    success(action === 'files-only' || action === 'release-local' ? tr('已清理本地文件，库内记录已保留') : tr('已移除'))
    await refreshLibrary()
  } catch (cause) { error(errorMessage(cause)) }
}


</script>

<template>
  <div class="detail">
    <div v-if="loading" class="detail__state">{{ $t("载入中…") }}</div>
    <div v-else-if="!item || itemHidden" class="detail__state">
      <p role="status">{{ itemHidden ? $t('当前作品已隐藏。') : loadError || $t('这条记录不存在、已被移除或当前不可见。') }}</p>
      <button v-if="loadError" type="button" class="btn btn--ghost" :title="$t('重新加载')" :aria-label="$t('重新加载')" @click="load">{{ $t("重新加载") }}</button>
      <button type="button" class="btn btn--ghost" :title="$t('返回影视库')" :aria-label="$t('返回影视库')" @click="router.push({ name: 'video-home' })">{{ $t("返回影视库") }}</button>
    </div>

    <AudioDetail
      v-else-if="item.media_kind === 'audio'"
      :key="item.id"
      :item="item"
      :library="library"
      @refresh="refreshLibrary"
      @organize="openOrganize('relocate')"
    />

    <template v-else>
      <header class="head">
        <div class="head__left">
          <button class="btn btn--ghost" :title="$t('返回影视库')" :aria-label="$t('返回影视库')" @click="router.push({name:'video-home'})"><ArrowLeft :size="16"/>{{ $t('返回') }}</button>
          <span v-if="hasRemoteSource || item.storage_state !== 'remote'" class="head__sep" aria-hidden="true" />
          <template v-if="hasRemoteSource">
            <button class="btn btn--ghost" :disabled="resolving" :title="$t('选择分集和画质，下载到本地')" :aria-label="playable?$t('补齐分集'):$t('下载到本地')" @click="openDownload()"><Download :size="15"/>{{ playable?$t('补齐分集'):$t('下载到本地') }}</button>
            <button class="btn btn--ghost" :disabled="!!busyEpisode" :title="$t('从已关联的订阅源更新作品资料与分集信息')" :aria-label="$t('从订阅源更新资料')" @click="scrapeSelected(true)"><RefreshCw :size="15"/>{{ $t('从订阅源更新资料') }}</button>
          </template>
          <template v-else-if="item.storage_state !== 'remote'">
            <button class="btn btn--ghost" :title="$t('搜索作品或粘贴来源链接，绑定后可更新资料与补集')" :aria-label="$t('关联来源')" @click="sourceOpen=true"><Link2 :size="15"/>{{ $t('关联来源') }}</button>
            <button class="btn btn--ghost" :disabled="reidentifying" :title="item.category===HENTAI_CATEGORY ? $t('按本地文件与里番资料库识别片名、封面和标签（将调用 AI 模型）') : $t('按本地文件名识别片名、封面与资料（将调用 AI 模型）')" :aria-label="$t('AI 识别')" @click="reidentify(item.category===HENTAI_CATEGORY)"><Sparkles :size="15"/>{{ $t('AI 识别') }}</button>
          </template>
          <button
            v-if="localToolEpisodes.length && item.storage_state !== 'remote'"
            type="button"
            class="btn btn--ghost"
            :title="$t('使用本地插件对本视频提取音频、压缩瘦身、加字幕或截取片段')"
            :aria-label="$t('实用工具')"
            @click="toolsOpen = true"
          >
            <Wrench :size="15" />{{ $t('实用工具') }}
          </button>
        </div>
        <div class="head__actions">
          <button class="btn detail__play" :class="playable?'btn--primary':'btn--ghost'" :disabled="playing || !playable" :title="playable ? $t('用外部播放器打开本地视频') : $t('尚未下载到本地，请使用在线播放或先下载')" :aria-label="$t('播放')" @click="play"><Play :size="15"/>{{ $t('播放') }}</button>
          <button class="btn" :class="hasRemoteSource && !playable ? 'btn--primary' : 'btn--ghost'" :disabled="!hasRemoteSource" :title="hasRemoteSource ? $t('通过内置播放器在线播放并同步进度') : $t('未关联在线来源，可点击左侧「关联来源」绑定')" :aria-label="$t('在线播放')" @click="playOnline()"><Globe :size="15"/>{{ $t('在线播放') }}</button>
          <button class="btn btn--ghost head__icon" :disabled="item.storage_state==='remote'" :title="item.storage_state==='remote' ? $t('纯在线收藏，尚无本地文件') : $t('打开所在文件夹')" :aria-label="$t('打开所在文件夹')" @click="reveal"><FolderOpen :size="16"/></button>
          <button ref="organizeTrigger" class="btn btn--ghost head__icon" :disabled="item.storage_state==='remote'" :title="item.storage_state==='remote' ? $t('纯在线收藏，无本地文件可整理') : $t('移动 / 整理文件（含文件变动记录与撤销）')" :aria-label="$t('移动 / 整理文件')" @click="openOrganize('relocate')"><FolderInput :size="16"/></button>
          <button class="btn btn--ghost head__icon trash" :title="$t('删除 / 清理（先预览后执行）')" :aria-label="$t('删除或清理')" @click="removalWork=true"><Trash2 :size="16"/></button>
        </div>
      </header>
      <VideoSourceDialog v-if="sourceOpen" :item="item" @close="sourceOpen=false" @changed="refreshLibrary"/>
      <VideoRemovalDialog v-if="removalEpisode || removalWork" :resource-ids="[item.id]" :episode-id="removalEpisode || undefined"
        :can-release-local="canReleaseLocal" :has-local="removalTarget ? hasVideo(removalTarget) : playable" :can-detach="!!removalTarget && episodes.length>1 && hasVideo(removalTarget)"
        @close="removalEpisode='';removalWork=false" @changed="afterRemoval"/>
      <UnifiedVideoPlayer
        v-if="onlinePlayerOpen"
        :play-info="onlinePlayInfo"
        :resource-id="item.id"
        :episode-id="onlinePlayerEpisodeId"
        :episodes="onlinePlayerEpisodes"
        :start-at="onlinePlayerStartAt"
        :busy="onlinePlayerBusy"
        :error="onlinePlayerError"
        @select-episode="playOnline"
        @close="closeOnlinePlayer"
      />
      <VideoCollectDialog
        v-if="downloadDialogOpen"
        mode="download"
        :source-id="sourceId" :item-id="remoteId" :episodes="downloadEpisodes" :selected-episode-ids="downloadEpisodeIds"
        :titles="[videoTitle(item)]"
        :default-category="item.category || DEFAULT_VIDEO_CATEGORY"
        :default-collection="item.collection_name || ''"
        :default-tags="item.tags || []"
        :busy="downloadDialogBusy"
        :error="downloadDialogError"
        @close="downloadDialogOpen = false; downloadDialogError = ''"
        @confirm="confirmOnlineDownload"
      />

      <EpisodeArtworkDialog
        v-if="episodeArtworkOpen"
        :item="item"
        :episodes="library?.contents || []"
        :without-season="item.category === HENTAI_CATEGORY"
        @close="episodeArtworkOpen = false"
        @changed="refreshLibrary"
      />
      <PluginRunDialog
        v-if="toolsOpen && item && localToolEpisodes.length"
        :title="$t('实用工具 · {p0}', { p0: videoTitle(item) })"
        :episodes="localToolEpisodes"
        @close="toolsOpen = false"
      />

      <main class="body">
        <VideoDetailHero :item="item" :library="library" :present-count="presentCount" :poster-busy="posterBusy" :source-name="sourceName" :source-url="sourceUrl" :tmdb-url="tmdbUrl" :douban-url="doubanUrl"
          :save="saveClassification" :save-tags="saveTags" @open-url="openUrl" @filter-tag="filterByTag" @status="markWatched(episodes.length===1?library!.contents[0]:null,$event)"
          @fetch-poster="fetchPoster" @pick-poster="pickPoster" @clear-poster="clearPoster" @episode-artwork="episodeArtworkOpen=true"/>
        <nav class="detail-tabs" role="tablist" :aria-label="$t('作品详情')" @keydown="tabKeydown">
          <button v-for="tab in detailTabs" :id="'video-tab-'+tab.id" :key="tab.id" role="tab" :aria-selected="activeTab===tab.id" :tabindex="activeTab===tab.id?0:-1" :aria-controls="'video-panel-'+tab.id" :title="tab.label" :aria-label="tab.label" @click="activeTab=tab.id">{{tab.label}}<small v-if="tab.count && tab.count>1">{{tab.count}}</small></button>
        </nav>
        <section v-if="activeTab==='contents'" id="video-panel-contents" role="tabpanel" aria-labelledby="video-tab-contents">
          <VideoItems :item="item" :library="library" :checking="checking" :check-message="lastCheck" :marking="!!busyEpisode" :source-id="sourceId"
            @online="playOnline($event.id)" @download="openDownload" @changed="refreshLibrary" @check="checkFiles" @watched="markWatched" @select="showEpisode" @remove="removalEpisode=$event.id"/>
        </section>
        <VideoEpisodeReadingPanel v-else-if="activeTab==='description' || activeTab==='notes'" :key="activeTab" :mode="activeTab" :item="item" :episodes="library?.contents || []" v-model:selected-episode-id="selectedEpisodeId" :bound="hasRemoteSource" :busy="!!busyEpisode" :save-work="save" :save-episode="saveEpisode" @scrape="scrapeSelected()" @artwork="pickEpisodeImage"/>
        <template v-else>
          <VideoFilesInfoTab :item="item" :library="library" :source-name="sourceName" :source-url="sourceUrl" @open-url="openUrl" @manage-source="sourceOpen=true" @reveal="reveal" @open-organize="openOrganize" @unprotect="unprotect" @copy-path="copyPath" @reveal-sub="revealSub"/>
          <ResourceBacklinksPanel :resource-id="item.id" style="margin-top:16px"/>
        </template>
      </main>
    </template>
    <OrganizePanel
      v-if="organizeMode && item && !itemHidden"
      :key="id"
      :mode="organizeMode"
      :resource-id="id"
      :works="[item]"
      :directory="library?.directory"
      :return-focus="organizeReturnFocus"
      @close="organizeMode = ''"
      @changed="refreshLibrary"
    />
  </div>
</template>
<style scoped>
.detail{height:100%;min-height:0;overflow-y:auto;container-type:inline-size;background:var(--page-bg);color:var(--text-main)}
.detail__state{display:grid;justify-items:center;gap:16px;padding:60px 24px}
.head{position:sticky;top:0;z-index:8;display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:52px;padding:6px 24px;border-bottom:1px solid var(--divider);background:color-mix(in srgb,var(--bg-main) 92%,transparent);backdrop-filter:blur(14px);flex-wrap:wrap}
.head__left,.head__actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.head__sep{width:1px;height:18px;background:var(--divider);margin:0 2px}
.head__icon{padding-inline:9px}
.trash:hover:not(:disabled){color:var(--danger);background:var(--danger-bg)}
.body{width:calc(100% - 56px);max-width:1120px;margin:0 auto;padding:28px 0 48px}
.detail-tabs{display:flex;gap:24px;margin:22px 0 20px;border-bottom:1px solid var(--divider)}
.detail-tabs button{padding:12px 0;color:var(--text-sub);border-bottom:2px solid transparent;font-weight:500}.detail-tabs button[aria-selected=true]{border-color:var(--accent);color:var(--text-main)}.detail-tabs small{margin-left:6px;color:var(--text-faint);font-variant-numeric:tabular-nums}
@container (max-width:590px){.head{padding:0 10px}.head .btn{padding:7px}.head__actions{gap:2px}.detail-tabs{gap:16px}.body{width:calc(100% - 32px)}}
@media (max-height:720px){.body{padding-top:14px}.detail-tabs{margin:10px 0}.detail-tabs button{padding:8px 0}}
</style>
