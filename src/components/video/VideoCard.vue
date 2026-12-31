<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

/**
 * 海报墙的一格。竖版 2:3 —— 影视海报本来就是这个比例，和游戏封面同一个框。
 *
 * 和游戏卡片刻意各写一份而不是抽一个公共组件：两边角标说的话不一样
 * （那边是存档失效，这边是缺集数），而把差异塞进 props 的结果是一个谁都读不懂的
 * 组件。理由和两个侧栏不合并是同一条，见 game/Sidebar.vue 顶上那段。
 */
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { latestOnly, STALE } from '@/composables/latestOnly'
import VideoHoverPreview from './VideoHoverPreview.vue'
import { Check, Film, Tv, Play } from 'lucide-vue-next'
import {useVideoPreview,recentVideoAsset} from '@/composables/useVideoPreview'
import {useVideoFrames,claimVideoHover,releaseVideoHover} from '@/composables/useVideoFrames'
import {videoFrameHover} from '@/utils/video-frame-hover'
import type {VideoPreviewSession} from '@/types/video-preview'
import type { VideoItem } from '@/types'
import type { VideoWorkContent } from '@/types/video-workflow'
import { errorMessage, formatDuration, posterUrl, videoTitle } from '@/utils'
import { videoDateLabel, videoEpisodeLabel } from '@/utils/video-content'
import { WATCH_STATUS_LABEL, useVideoStore } from '@/stores/video'
import { useVideoTypes } from '@/composables/useVideoTypes'
import CardContextMenu, {type ContextMenuItem} from '@/components/ui/CardContextMenu.vue'
import UnifiedVideoPlayer from './UnifiedVideoPlayer.vue'
import {useToast} from '@/composables/useToast'
import {promptDialog} from '@/composables/useDialog'

const props = withDefaults(defineProps<{ item: VideoItem; episode?: VideoWorkContent; status?: string; recent?: string; hasIssues?: boolean; hasIgnoredIssues?: boolean; selectable?: boolean; selected?: boolean; locked?: boolean; showPublished?: boolean; landscape?: boolean }>(), { status: '', recent: '', hasIssues: false, hasIgnoredIssues: false, selectable: false, selected: false, showPublished: false, landscape: false })
const preview=useVideoPreview()
const frames=useVideoFrames(),frameSession=ref<VideoPreviewSession|null>(null),frameMessage=ref(''),frameActive=ref(false),position=ref(0),cardEl=ref<HTMLElement|null>(null),hoverAnchor=ref<{left:number;right:number;top:number;bottom:number;width:number;height:number}|null>(null)
let frameController = new AbortController()
let hoverCloseTimer: ReturnType<typeof setTimeout> | null = null
const clearHoverCloseTimer = () => {
  if (hoverCloseTimer !== null) {
    clearTimeout(hoverCloseTimer)
    hoverCloseTimer = null
  }
}
const scheduleStopFrames = () => {
  clearHoverCloseTimer()
  hover.leave()
  if (!frameActive.value) return
  hoverCloseTimer = setTimeout(() => {
    hoverCloseTimer = null
    stopFrames()
  }, 160)
}
const frameIndex=computed(()=>{const times=frames.state.value?.times||[],target=position.value*(frames.state.value?.duration||0);return Math.max(0,times.reduce((best,time,index)=>Math.abs(time-target)<Math.abs(times[best]-target)?index:best,0))})
function stopFrames(){
  clearHoverCloseTimer()
  window.removeEventListener('scroll',stopFrames,true)
  frameController.abort();hover.leave();frames.stop()
  const session=frameSession.value
  frameSession.value=null;frameActive.value=false;frameMessage.value='';hoverAnchor.value=null;releaseVideoHover(stopFrames)
  if(session)void window.baoyi.video.preview.release(session.token).catch(() => { /* best-effort */ })
}
const hasPlayableLocal = computed(() =>
  props.episode
    ? props.episode.assets.some(asset => asset.role === 'video' && asset.state === 'present')
    : props.item.available_files !== 0
)
async function startFrames(){
  if(props.selectable||!hasPlayableLocal.value||props.item.media_kind==='audio')return
  stopFrames()
  const rect = cardEl.value?.getBoundingClientRect()
  hoverAnchor.value = rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height } : null
  window.addEventListener('scroll',stopFrames,true)
  claimVideoHover(stopFrames);frameController=new AbortController();const {signal}=frameController;position.value=0;frameActive.value=true;frameMessage.value=tr("正在查找本地视频…")
  try{
    const choices=await window.baoyi.video.preview.choices(props.item.id,props.episode?.id);if(signal.aborted)return
    const remembered=recentVideoAsset(props.item.id,props.episode?.id),selected=choices.assets.find(asset=>asset.key===remembered)
    const episode=choices.assets[0]?.episodeId,versions=choices.assets.filter(asset=>asset.episodeId===episode),asset=selected||versions[0]
    if(!asset){stopFrames();return}
    const session=await window.baoyi.video.preview.open(props.item.id,asset.key)
    if(signal.aborted){await window.baoyi.video.preview.release(session.token);return}
    frameSession.value=session;frameMessage.value='';await frames.start(session.token)
  }catch(e){if(!signal.aborted)frameMessage.value=errorMessage(e)}
}
const hover=videoFrameHover(()=>void startFrames())
function enter(event:PointerEvent){
  clearHoverCloseTimer()
  if(frameActive.value || props.selectable || !hasPlayableLocal.value || event.pointerType==='touch' || event.buttons)return
  window.addEventListener('scroll',stopFrames,true);hover.enter()
}
function seek(event:PointerEvent){
  if (!frameActive.value) return
  const box=(event.currentTarget as HTMLElement).getBoundingClientRect()
  position.value=Math.min(1,Math.max(0,(event.clientX-box.left)/box.width))
}
function previewFromFrame(){const session=frameSession.value,seconds=frames.state.value?.times[frameIndex.value]||0;stopFrames();void preview.open(props.item.id,props.episode?.id,seconds,session?.asset.key)}
watch(()=>[props.item.id,props.episode?.id,props.selectable],stopFrames)
onBeforeUnmount(stopFrames)
function space(event:KeyboardEvent){if(!props.selectable){event.preventDefault();void preview.open(props.item.id,props.episode?.id)}}
const emit = defineEmits<{ (e: 'open', id: string): void; (e: 'poster-error', id: string): void; (e:'remove',id:string):void; (e: 'select', id: string, event: MouseEvent): void; (e: 'ignore-issues', id: string): void; (e: 'restore-issues', id: string): void }>()

const title = computed(() => props.episode ? props.episode.title || props.episode.original_title || videoEpisodeLabel(props.episode, props.item.category === '里番') : videoTitle(props.item))
const watchStatus = computed(() => props.episode?.watch_status || props.item.watch_status)
const episodeAvailability = computed(() => props.episode?.assets.some(asset => asset.role === 'video' && asset.state === 'present') ? tr("本地可播放") : props.episode?.path ? tr("本地文件缺失") : tr("待下载"))

/** 占位海报上的那个字。中文取首字，英文取首字母 */
const initial = computed(() => title.value.trim().charAt(0).toUpperCase() || '?')

/**
 * 按名字散出一个稳定的色相，同游戏卡片：同一部片每次进来都是同一个颜色，
 * 用户对「那张蓝色的卡」建立起的空间记忆才不会每次刷新都作废。
 */
const hue = computed(() => {
  let h = 0
  for (const ch of title.value) h = (h * 31 + ch.charCodeAt(0)) % 360
  return h
})

/**
 * `posterUrl` 会把补全资料阶段落下的 TMDB 相对路径挡掉（返回空串），
 * 于是那种条目在海报下载完之前显示首字占位，而不是一张破图。
 */
const localPosterRaw = computed(() => posterUrl(props.episode ? props.episode.poster_path || '' : props.item.poster_path, props.item.updated_at))
const localPosterBroken = ref(false)
const localPoster = computed(() => (localPosterBroken.value ? '' : localPosterRaw.value))
const remoteCoverProxy = ref('')
const hasRemoteCover = computed(
  () => !props.episode && Boolean(props.item.remote_cover_url || /^https?:\/\//i.test(String(props.item.poster_source || '')))
)
async function fetchRemoteCoverProxy(id: string) {
  try {
    const url = await window.baoyi.video.sources.proxyCover(id)
    if (props.item.id === id) remoteCoverProxy.value = url
  } catch { /* best-effort */ }
}
watch(
  () => [props.item.id, localPosterRaw.value, props.item.remote_cover_url, props.item.poster_source],
  async ([id, local]) => {
    localPosterBroken.value = false
    remoteCoverProxy.value = ''
    if (props.episode || local || !hasRemoteCover.value) return
    await fetchRemoteCoverProxy(String(id))
  },
  { immediate: true }
)
const poster = computed(() => localPoster.value || remoteCoverProxy.value)
const posterFailed = ref(false)
watch(poster, () => { posterFailed.value = false })
async function handlePosterError() {
  if (localPoster.value && !localPosterBroken.value && hasRemoteCover.value) {
    localPosterBroken.value = true
    if (!props.episode) emit('poster-error', props.item.id)
    await fetchRemoteCoverProxy(props.item.id)
    if (remoteCoverProxy.value) return
  }
  posterFailed.value = true
  if (!props.episode) emit('poster-error', props.item.id)
}
const storageBadge = computed(() => {
  if (props.episode) return ''
  if (props.item.storage_state === 'remote') return tr('在线收藏')
  if (props.item.storage_state === 'partial') return tr('部分已存')
  return ''
})

/** 剧集第二行显示进度，电影显示片长 */
const isSeries = computed(() => !props.episode && props.item.video_type === 'series')

/**
 * 「看了几集 / 一共几集」。缺文件的那些也算在总数里 —— 详情页那一列「在 / 缺」
 * 就是这么来的，卡片上如果只数手上有的，两处的数字会对不上。
 */
const episodeLine = computed(() => {
  const { episode_watched: watched, episode_total: discovered } = props.item
  return discovered > 0 ? tr("共 {p0} 集 · 已看 {p1} 集", {p0: (discovered), p1: (watched)}) : tr("内容总数尚未确定")
})
const videoCount = computed(() => {
  if (props.item.storage_state === 'remote') return tr('在线收藏')
  if (props.item.storage_state === 'partial') return tr('部分已存')
  if (!isSeries.value && props.item.duration_sec > 0) return formatDuration(props.item.duration_sec)
  return props.item.available_files === undefined ? tr('视频文件待检查') : props.item.available_files > 0 ? tr('已存本地') : tr('尚无本地文件')
})

const store=useVideoStore(), {types}=useVideoTypes(), context=ref<InstanceType<typeof CardContextMenu>>()
const online=ref<Awaited<ReturnType<typeof window.baoyi.video.sources.playResource>> | null>(null),onlineOpen=ref(false),onlineBusy=ref(false),onlineError=ref(''),onlineEpisode=ref('')
const readOnline = latestOnly((id?: string) => window.baoyi.video.sources.playResource(props.item.id, id))
const onlinePosition = computed(() => online.value?.episodes.find(ep => ep.id === onlineEpisode.value)?.positionSec ?? props.item.position_sec)
async function playOnline(id = props.episode?.id) {
  onlineOpen.value = true
  onlineBusy.value = true
  onlineError.value = ''
  online.value = null
  try {
    const result = await readOnline(id)
    if (result === STALE) return
    online.value = result
    onlineEpisode.value = result.localEpisodeId || ''
  } catch (cause) { onlineError.value = errorMessage(cause) }
  onlineBusy.value = false
}
async function changeGroup(){const value=await promptDialog({title:tr('设分组'),message:tr('填写分组名称，留空则不分组'),defaultValue:props.item.collection_name||''});if(value!==null) await patch({collection_name:value})}
async function patch(value:Partial<VideoItem>){try{await store.update(props.item.id,value);await store.reload()}catch(cause){useToast().error(errorMessage(cause))}}
async function playLocal() {
  try {
    if (props.episode) await store.playEpisode(props.episode.id)
    else await store.play(props.item.id)
  } catch (cause) { useToast().error(errorMessage(cause)) }
}
async function revealLocal() {
  try {
    const ok = await window.baoyi.video.revealInFolder(props.item.id)
    if (!ok) useToast().error(tr('找不到本地文件'))
  } catch (cause) { useToast().error(errorMessage(cause)) }
}
const playbackItems=computed<ContextMenuItem[]>(()=>[
{id:'play',label:tr('外部播放器打开'),disabled:!hasPlayableLocal.value,onSelect:playLocal},
...(props.item.media_kind !== 'audio' ? [{id:'preview',label:tr('内置试看'),disabled:!hasPlayableLocal.value,onSelect:previewFromFrame}] : []),
{id:'online',label:tr('在线播放'),disabled:!props.item.remote_source_id&&!props.item.hanime_id,onSelect:()=>playOnline()},
{id:'reveal',label:tr('打开所在文件夹'),disabled:!hasPlayableLocal.value,onSelect:revealLocal}
])
const contextItems=computed<ContextMenuItem[]>(()=>props.episode ? [
  ...playbackItems.value,
  {id:'episode',label:tr('查看单集详情'),onSelect:()=>emit('open',props.item.id)}
] : [
...playbackItems.value,
...(['unwatched','watching','watched','dropped'] as const).map(status=>({id:status,label:WATCH_STATUS_LABEL[status],checked:props.item.watch_status===status,separatorBefore:status==='unwatched',onSelect:()=>patch({watch_status:status})})),
...types.value.map((row,index)=>({id:row.id,label:tr('改类型：{p0}',{p0:row.name}),checked:props.item.category===row.name,separatorBefore:index===0,onSelect:()=>patch({category:row.name})})),
{id:'group',label:tr('设分组'),separatorBefore:true,onSelect:changeGroup},
...(props.hasIssues ? [{id:'ignore-issues',label:tr('忽略当前问题提示'),onSelect:()=>emit('ignore-issues',props.item.id)}] : []),
...(props.hasIgnoredIssues ? [{id:'restore-issues',label:tr('恢复已忽略的问题提示'),onSelect:()=>emit('restore-issues',props.item.id)}] : []),
{id:'remove',label:tr('移除'),danger:true,onSelect:()=>emit('remove',props.item.id)}])
</script>

<template>
  <article ref="cardEl" @contextmenu="!selectable && !locked && context?.openAt($event)" class="card" :class="{ 'card--selected': selectable && selected }" :title="title" @pointerenter="clearHoverCloseTimer" @pointerleave="scheduleStopFrames" @pointerdown="stopFrames" @click="stopFrames" @keydown.esc="stopFrames" @pointermove="seek">
    <button class="card__open" :disabled="selectable && locked" type="button" :aria-label="(selectable?$t('选择作品：'):$t('打开作品：'))+title" :aria-pressed="selectable ? selected : undefined" @click="selectable ? $emit('select', item.id, $event) : $emit('open', item.id)" @keydown.space="space">
    <div class="card__poster" :class="{ 'card__poster--landscape': landscape }" :style="{ '--hue': hue }" @pointerenter="enter">
      <img v-if="poster && !posterFailed" :src="poster" :alt="title" class="card__img"
        @error="handlePosterError" />
      <span v-else class="card__initial">{{ initial }}</span>
      <span v-if="selectable" class="card__selection" aria-hidden="true"><Check v-if="selected" :size="14" /></span>

      <span v-if="watchStatus !== 'unwatched'" class="card__status">
        {{ WATCH_STATUS_LABEL[watchStatus] }}
      </span>
      <span v-if="storageBadge" class="card__storage" :class="{ 'card__storage--remote': item.storage_state === 'remote' }">
        {{ storageBadge }}
      </span>

      <!-- 右上角只标类型。和左下的状态角标对开，两个同时出现也不叠 -->
      <span class="card__type" :title="episode ? $t('单集') : isSeries ? $t('剧集') : $t('电影')">
        <Tv v-if="isSeries" :size="11" />
        <Film v-else :size="11" />
      </span>
    </div>

    <div class="card__body">
      <p class="card__name">{{ title }}</p>
      <template v-if="episode">
        <p class="card__meta"><span>{{ videoEpisodeLabel(episode, item.category === '里番') }}</span><span v-if="episode.duration_sec > 0">{{ formatDuration(episode.duration_sec) }}</span></p>
        <p class="card__detail"><span v-if="episode.air_date">{{ $t("发行 {p0}", {p0: (videoDateLabel(episode.air_date))}) }}</span><span v-else-if="episode.published_at">{{ $t("发布 {p0}", {p0: (videoDateLabel(episode.published_at))}) }}</span><span v-else>{{ episodeAvailability }}</span></p>
      </template>
      <template v-else>
      <p class="card__meta"><span v-if="item.year > 0" class="card__year">{{ item.year }}</span><span>{{ videoCount }}</span></p>
      <p v-if="isSeries" class="card__detail">{{ episodeLine }}</p>
      <p v-if="showPublished" class="card__detail">{{item.published_end ? $t('发布 ') + videoDateLabel(item.published_end) : $t('发布日期未知')}}</p>
      <p v-if="status" class="card__pending">{{ status }}</p>
      <p v-if="item.matched_content" class="card__match">{{ $t("命中 {p0} 集 · 点击展开", {p0: item.matched_episode_count || 1}) }}</p>
      <p v-else-if="recent" class="card__detail card__detail--clamp" :title="$t('最近新增：{p0}', {p0: recent})">{{ $t("最近新增：{p0}", {p0: (recent)}) }}</p>
      </template>
    </div>
    </button>
    <button
      v-if="!frameActive && !selectable && item.media_kind !== 'audio' && (hasPlayableLocal || item.remote_source_id || item.hanime_id)"
      class="card__preview"
      :aria-label="hasPlayableLocal ? $t('试看视频') : $t('在线播放')"
      :title="hasPlayableLocal ? $t('内置播放器试看') : $t('在线播放')"
      @click="hasPlayableLocal ? previewFromFrame() : playOnline()"
    ><Play :size="15"/></button>
    <CardContextMenu ref="context" :label="title" :items="contextItems"/><UnifiedVideoPlayer v-if="onlineOpen" :play-info="online" :resource-id="item.id" :episode-id="onlineEpisode" :episodes="online?.episodes" :start-at="onlinePosition" :busy="onlineBusy" :error="onlineError" @select-episode="playOnline" @close="onlineOpen=false"/>
    <VideoHoverPreview v-if="frameActive" :state="frames.state.value" :message="frameMessage||frames.error.value" :position="position" :index="frameIndex" :anchor="hoverAnchor" @enter="clearHoverCloseTimer" @leave="scheduleStopFrames" @seek="position=$event" @play="previewFromFrame"/>
  </article>
</template>

<style scoped>
.card {
  position:relative;
  display: flex;
  flex-direction: column;
  gap: 7px;
  text-align: left;
  min-width: 0;
  width: 100%;
  align-self: start;
}
.card__open{display:flex;flex-direction:column;gap:7px;text-align:left;width:100%;min-width:0;padding:0}.card__preview{opacity:0;pointer-events:none;position:absolute;right:8px;top:8px;display:flex;align-items:center;gap:4px;background:var(--media-scrim);color:var(--media-ink);border-radius:var(--radius-btn);padding:7px;font-size:var(--fs-tag)}
.card:hover .card__preview,.card:focus-within .card__preview{opacity:1;pointer-events:auto}
.card:has(.card__preview):is(:hover,:focus-within) .card__type{visibility:hidden}
.card__open:focus-visible{outline:2px solid var(--accent);outline-offset:3px}

.card--selected { background: var(--hover-surface); outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 5px; }
.card__selection { position: absolute; top: 6px; left: 6px; z-index: 1; display: grid; place-items: center; width: 20px; height: 20px; border: 1px solid var(--divider); border-radius: 4px; background: var(--bg-main); color: var(--text-main); }

.card__poster {
  position: relative;
  width: 100%;
  aspect-ratio: 2 / 3;
  border-radius: var(--radius-card, 10px);
  overflow: hidden;
  display: grid;
  place-items: center;
  border: 1px solid var(--card-border);
  background: linear-gradient(
    155deg,
    hsl(var(--hue) 26% 26%),
    hsl(calc(var(--hue) + 28) 22% 15%)
  );
  transition:
    transform var(--t-fast) ease,
    box-shadow var(--t-fast) ease;
}
.card__poster--landscape {
  aspect-ratio: 16 / 10;
}

.card:hover .card__poster,
.card:focus-within .card__poster {
  transform: translateY(-3px);
  box-shadow: var(--shadow-pop);
}
@media (prefers-reduced-motion: reduce) {
  .card__poster { transition: none; }
  .card:hover .card__poster, .card:focus-within .card__poster { transform: none; }
}

.card__img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.card__initial {
  font-family: var(--font-display);
  font-size: 40px;
  color: var(--media-ink);
}

.card__status {
  position: absolute;
  left: 7px;
  bottom: 7px;
  padding: 2px 7px;
  border-radius: var(--radius-tag);
  font-size: var(--fs-tag);
  color: var(--media-ink);
  background: var(--media-scrim);
  backdrop-filter: blur(4px);
}

.card__storage {
  position: absolute;
  right: 7px;
  bottom: 7px;
  padding: 2px 7px;
  border-radius: var(--radius-tag);
  font-size: var(--fs-tag);
  color: var(--media-ink);
  background: color-mix(in srgb,var(--media-scrim) 85%,var(--success));
  backdrop-filter: blur(4px);
}

.card__storage--remote {
  background: color-mix(in srgb,var(--media-scrim) 85%,var(--accent));
}

.card__type {
  position: absolute;
  right: 7px;
  top: 7px;
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  color: var(--media-ink);
  background: var(--media-scrim);
  backdrop-filter: blur(4px);
}

.card__name {
  font-size: var(--fs-body);
  color: var(--text-main);
}

.card__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: var(--fs-tag);
  color: var(--text-faint);
}

.card__year {
  font-variant-numeric: tabular-nums;
}
.card {  border-radius: var(--radius-input); }
.card__body { display: flex; flex-direction: column; gap: 5px; min-width: 0; width: 100%; }
.card__name { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; line-height: 1.6; min-height: 3.2em; }
.card__detail, .card__pending, .card__match { color: var(--text-sub); font-size: var(--fs-tag); line-height: 1.5; overflow-wrap: anywhere; }
.card__detail--clamp { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; overflow-wrap: normal; }
.card__pending { color: var(--text-main); }
.card__match { padding-top: 4px; border-top: 1px solid var(--divider); }
</style>
