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
import { WATCH_STATUS_LABEL } from '@/stores/video'

const props = withDefaults(defineProps<{ item: VideoItem; episode?: VideoWorkContent; status?: string; recent?: string; selectable?: boolean; selected?: boolean; locked?: boolean; showPublished?: boolean }>(), { status: '', recent: '', selectable: false, selected: false, showPublished: false })
const preview=useVideoPreview()
const frames=useVideoFrames(),frameSession=ref<VideoPreviewSession|null>(null),frameMessage=ref(''),frameActive=ref(false),frameClosing=ref(false),position=ref(0),anchor=ref<HTMLElement>()
let frameController = new AbortController()
let leaveTimer:ReturnType<typeof setTimeout>|undefined
const frameIndex=computed(()=>{const times=frames.state.value?.times||[],target=position.value*(frames.state.value?.duration||0);return Math.max(0,times.reduce((best,time,index)=>Math.abs(time-target)<Math.abs(times[best]-target)?index:best,0))})
function stopFrames(){frameController.abort();hover.leave();clearTimeout(leaveTimer);leaveTimer=undefined;frames.stop();const session=frameSession.value;frameSession.value=null;frameActive.value=false;frameClosing.value=false;frameMessage.value='';releaseVideoHover(stopFrames);if(session)void window.baoyi.video.preview.release(session.token).catch(() => { /* best-effort */ })}
const hasPlayableLocal = computed(() =>
  props.episode
    ? props.episode.assets.some(asset => asset.role === 'video' && asset.state === 'present')
    : props.item.available_files !== 0
)
async function startFrames(){
  if(props.selectable||!hasPlayableLocal.value||props.item.media_kind&&props.item.media_kind!=='video')return
  stopFrames()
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
function enter(event:PointerEvent){keepFrames();if(frameActive.value)return;if(!props.selectable&&hasPlayableLocal.value&&event.pointerType!=='touch')hover.enter()}
function keepFrames(){clearTimeout(leaveTimer);frameClosing.value=false}
function leaveFrames(){hover.leave();clearTimeout(leaveTimer);leaveTimer=setTimeout(()=>{frameClosing.value=true;leaveTimer=setTimeout(stopFrames,120)},140)}
function previewFromFrame(){const session=frameSession.value,seconds=frames.state.value?.times[frameIndex.value]||0;stopFrames();void preview.open(props.item.id,props.episode?.id,seconds,session?.asset.key)}
watch(()=>[props.item.id,props.episode?.id,props.selectable],stopFrames)
onBeforeUnmount(stopFrames)
function space(event:KeyboardEvent){if(!props.selectable){event.preventDefault();void preview.open(props.item.id,props.episode?.id)}}
defineEmits<{ (e: 'open', id: string): void; (e: 'poster-error', id: string): void; (e: 'select', id: string, event: MouseEvent): void }>()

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
 * `posterUrl` 会把刮削阶段落下的 TMDB 相对路径挡掉（返回空串），
 * 于是那种条目在海报下载完之前显示首字占位，而不是一张破图。
 */
const poster = computed(() => posterUrl(props.episode ? props.episode.poster_path || '' : props.item.poster_path, props.item.updated_at))
const posterFailed = ref(false)
watch(poster, () => { posterFailed.value = false })

/** 剧集第二行显示进度，电影显示片长 */
const isSeries = computed(() => !props.episode && props.item.video_type === 'series')

/**
 * 「看了几集 / 一共几集」。缺文件的那些也算在总数里 —— 详情页那一列「在 / 缺」
 * 就是这么来的，卡片上如果只数手上有的，两处的数字会对不上。
 */
const episodeLine = computed(() => {
  const { episode_watched: watched, episode_total: discovered } = props.item
  return discovered > 0 ? tr("已发现 {p0} 项 · 已看 {p1} 项", {p0: (discovered), p1: (watched)}) : tr("内容总数尚未确定")
})
const videoCount = computed(() => typeof props.item.available_files === 'number'
  ? tr("已有 {p0} 个视频", {p0: (props.item.available_files)}) : tr("视频文件待检查"))
</script>

<template>
  <article class="card" :class="{ 'card--selected': selectable && selected }" :title="title" @focusout="!($event.relatedTarget&&($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node))&&leaveFrames()">
    <button class="card__open" :disabled="selectable && locked" type="button" :aria-label="(selectable?$t('选择作品：'):$t('打开作品：'))+title" :aria-pressed="selectable ? selected : undefined" @click="selectable ? $emit('select', item.id, $event) : $emit('open', item.id)" @keydown.space="space">
    <div ref="anchor" class="card__poster" :style="{ '--hue': hue }" @pointerenter="enter" @pointerleave="leaveFrames">
      <img v-if="poster && !posterFailed" :src="poster" :alt="title" class="card__img"
        @error="posterFailed = true; !episode && $emit('poster-error', item.id)" />
      <span v-else class="card__initial">{{ initial }}</span>
      <span v-if="selectable" class="card__selection" aria-hidden="true"><Check v-if="selected" :size="14" /></span>

      <span v-if="watchStatus !== 'unwatched'" class="card__status">
        {{ WATCH_STATUS_LABEL[watchStatus] }}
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
      <p v-if="item.matched_content" class="card__match">{{ $t("命中内容：{p0}", {p0: (item.matched_content)}) }}</p>
      <p v-else-if="recent" class="card__detail">{{ $t("最近新增：{p0}", {p0: (recent)}) }}</p>
      </template>
    </div>
    </button>
    <button v-if="!selectable&&hasPlayableLocal&&(!item.media_kind||item.media_kind==='video')" class="card__preview" :aria-label="$t('试看视频')" :title="$t('内嵌试看')" @pointerenter="keepFrames" @pointerleave="leaveFrames" @click="previewFromFrame"><Play :size="15"/></button>
    <VideoHoverPreview v-if="frameActive&&anchor" :anchor="anchor" :closing="frameClosing" :state="frames.state.value" :message="frameMessage||frames.error.value" :label="frameSession?.asset.label||frameSession?.asset.name||''" :position="position" @enter="keepFrames" @leave="leaveFrames" @close="stopFrames" @seek="position=$event" @play="previewFromFrame" @open="stopFrames();$emit('open',item.id)"/>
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
.card__open{display:flex;flex-direction:column;gap:7px;text-align:left;width:100%;min-width:0;padding:0}.card__preview{position:absolute;right:8px;top:8px;display:flex;align-items:center;gap:4px;background:#000a;color:white;border-radius:5px;padding:7px;font-size:12px}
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
  color: rgb(255 255 255 / 0.82);
}

.card__status {
  position: absolute;
  left: 7px;
  bottom: 7px;
  padding: 2px 7px;
  border-radius: var(--radius-tag);
  font-size: var(--fs-tag);
  color: #fff;
  background: rgb(0 0 0 / 0.5);
  backdrop-filter: blur(4px);
}

.card__type {
  position: absolute;
  right: 7px;
  top: 45px;
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  color: #fff;
  background: rgb(0 0 0 / 0.5);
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
.card { --text-faint: var(--text-sub); border-radius: var(--radius-input); }
.card__body { display: flex; flex-direction: column; gap: 5px; min-width: 0; width: 100%; }
.card__name { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; line-height: 1.6; min-height: 3.2em; }
.card__detail, .card__pending, .card__match { color: var(--text-sub); font-size: var(--fs-tag); line-height: 1.5; overflow-wrap: anywhere; }
.card__pending { color: var(--text-main); }
.card__match { padding-top: 4px; border-top: 1px solid var(--divider); }
</style>
