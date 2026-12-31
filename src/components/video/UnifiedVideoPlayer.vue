<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Hls from 'hls.js'
import { ExternalLink, RefreshCw, X } from 'lucide-vue-next'
import type { VideoSourcePlayInfo } from '@/types/video-source'
import { tr } from '@/i18n'
import { errorMessage, plain } from '@/utils'
import { useToast } from '@/composables/useToast'

export interface UnifiedPlayerEpisode {
  id: string
  season?: number
  episode: number
  title: string
  positionSec?: number
}

const props = withDefaults(
  defineProps<{
    playInfo: VideoSourcePlayInfo | null
    resourceId?: string
    episodeId?: string
    remoteEpisodeId?: string
    episodes?: UnifiedPlayerEpisode[]
    startAt?: number
    busy?: boolean
    canCollect?: boolean
    canDownload?: boolean
    error?: string
  }>(),
  { resourceId: '', episodeId: '', episodes: () => [], startAt: 0, busy: false, error: '' }
)

const emit = defineEmits<{
  close: []
  collect: []
  download: []
  'select-episode': [episodeId: string]
}>()

const STARTUP_TIMEOUT_MS = 25_000
const { error: toastError } = useToast()
let progressErrorReported = false
const dialog = ref<HTMLDialogElement | null>(null)
const videoEl = ref<HTMLVideoElement | null>(null)
const activeQualityIndex = ref(0)
const playbackError = ref('')
const streamLoading = ref(false)
const externalBusy = ref(false)
let hls: Hls | null = null
let startupTimer: ReturnType<typeof setTimeout> | null = null
let lastSavedSec = -1
let lastSaveAt = 0
let restorePosition: (() => void) | undefined

const activeQuality = computed(() => {
  const qs = props.playInfo?.qualities ?? []
  return qs[activeQualityIndex.value] ?? qs[0] ?? null
})

const currentUrl = computed(() => {
  if (!props.playInfo) return ''
  return activeQuality.value?.proxyUrl || activeQuality.value?.url || props.playInfo.proxyUrl || props.playInfo.videoUrl || ''
})

const isHls = computed(() => {
  const fmt = activeQuality.value?.format || props.playInfo?.format
  if (fmt === 'hls') return true
  return /\.m3u8(?:\?|$)/i.test(currentUrl.value)
})

function clearStartupTimer(): void {
  if (startupTimer) {
    clearTimeout(startupTimer)
    startupTimer = null
  }
}

function startStartupWatchdog(): void {
  clearStartupTimer()
  streamLoading.value = true
  startupTimer = setTimeout(() => {
    startupTimer = null
    if (!streamLoading.value || playbackError.value) return
    streamLoading.value = false
    if (hls) {
      hls.stopLoad()
    }
    playbackError.value = tr('视频流加载超时，可能是当前网络或代理链路不通、线路限速或防盗链拦截。可尝试切换画质、检查「设置 → 影视 → 网络与代理」或使用外部播放器打开。')
  }, STARTUP_TIMEOUT_MS)
}

function markStreamReady(): void {
  clearStartupTimer()
  streamLoading.value = false
}

function destroyPlayer(): void {
  clearStartupTimer()
  streamLoading.value = false
  if (hls) {
    hls.destroy()
    hls = null
  }
  const el = videoEl.value
  if (el) {
    if (restorePosition) el.removeEventListener('loadedmetadata', restorePosition)
    restorePosition = undefined
    el.pause()
    el.removeAttribute('src')
    el.load()
  }
}

async function flushProgress(force = false): Promise<void> {
  if (!props.resourceId || !props.playInfo || !videoEl.value) return
  const pos = Math.floor(videoEl.value.currentTime || 0)
  const dur = Math.floor(videoEl.value.duration || 0)
  if (!Number.isFinite(pos) || pos <= 0) return
  const now = Date.now()
  if (!force && (Math.abs(pos - lastSavedSec) < 5 || now - lastSaveAt < 10_000)) return
  lastSavedSec = pos
  lastSaveAt = now
  try {
    await window.baoyi.video.sources.saveProgress(plain({
      resourceId: props.resourceId,
      sourceId: props.playInfo?.sourceId,
      episodeId: props.episodeId || undefined,
      remoteEpisodeId: props.remoteEpisodeId || undefined,
      positionSec: pos,
      durationSec: Number.isFinite(dur) && dur > 0 ? dur : undefined
    }))
    progressErrorReported = false
  } catch (cause) {
    if (!progressErrorReported) toastError(errorMessage(cause))
    progressErrorReported = true
  }
}

function explainVideoError(): string {
  const code = videoEl.value?.error?.code
  if (code === 2) {
    return tr('视频流网络传输中断或代理不可达，请检查「设置 → 影视 → 网络与代理」、切换画质或改用外部播放器打开。')
  }
  if (code === 3 || code === 4) {
    return tr('内置播放器暂不支持当前视频编码或来源防盗链拦截，请切换画质或点击右上角「外部播放器」观看。')
  }
  return tr('视频暂时无法播放，请检查网络代理、切换画质或点击右上角「外部播放器」打开。')
}

function handleNativeError(): void {
  if (!currentUrl.value) return
  clearStartupTimer()
  streamLoading.value = false
  playbackError.value = explainVideoError()
}

function attachMedia(seekTo = 0): void {
  destroyPlayer()
  playbackError.value = ''
  const el = videoEl.value
  const url = currentUrl.value
  if (!el || !url) return

  startStartupWatchdog()

  restorePosition = () => {
    const target = seekTo || props.startAt || 0
    if (target > 0 && Number.isFinite(el.duration) && el.duration > 1) {
      el.currentTime = Math.min(target, Math.max(0, el.duration - 1))
    }
  }
  el.addEventListener('loadedmetadata', restorePosition, { once: true })

  if (isHls.value && Hls.isSupported()) {
    hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      backBufferLength: 60,
      manifestLoadingTimeOut: 20_000,
      levelLoadingTimeOut: 20_000,
      fragLoadingTimeOut: 20_000
    })
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      void el.play().catch(() => { /* autoplay may require user gesture */ })
    })
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) return
      clearStartupTimer()
      streamLoading.value = false
      const status = data.response?.code
      if (status === 401 || status === 403) {
        playbackError.value = tr('视频源拒绝访问（防盗链或登录状态失效），请先完成站点验证、切换画质或改用外部播放器。')
      } else if (status === 404 || status === 410) {
        playbackError.value = tr('视频播放地址已失效或不存在，请刷新片源列表后重试。')
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        playbackError.value = tr('内置播放器解码该视频流失败，请切换画质或点击右上角「外部播放器」观看。')
      } else {
        playbackError.value = tr('在线流加载失败或超时，请检查网络连接与「设置 → 影视 → 网络与代理」，或尝试切换画质与外部播放器。')
      }
    })
    hls.loadSource(url)
    hls.attachMedia(el)
    return
  }

  el.src = url
  void el.play().catch(() => { /* autoplay may require user gesture */ })
}

watch(
  () => props.playInfo,
  () => {
    activeQualityIndex.value = 0
    lastSavedSec = -1
    lastSaveAt = 0
    if (props.playInfo) attachMedia(props.startAt)
    else destroyPlayer()
  }
)

function switchQuality(index: number): void {
  if (index === activeQualityIndex.value) return
  const resumeAt = videoEl.value?.currentTime || 0
  activeQualityIndex.value = index
  attachMedia(resumeAt)
}

function retryPlay(): void {
  const resumeAt = videoEl.value?.currentTime || props.startAt || 0
  attachMedia(resumeAt)
}

async function openExternal(): Promise<void> {
  if (!props.playInfo || externalBusy.value) return
  externalBusy.value = true
  playbackError.value = ''
  try {
    await flushProgress(true)
    await window.baoyi.video.sources.externalPlay(
      props.playInfo.sourceId,
      props.playInfo.itemId,
      props.playInfo.episodeId || props.remoteEpisodeId
    )
  } catch (err) {
    playbackError.value = errorMessage(err)
  } finally {
    externalBusy.value = false
  }
}

async function close(): Promise<void> {
  await flushProgress(true)
  destroyPlayer()
  emit('close')
}

const episodeIndex = computed(() => props.episodes.findIndex(episode => episode.id === (props.episodeId || props.remoteEpisodeId)))
async function selectEpisode(id: string) {
  if (props.busy) return
  await flushProgress(true)
  emit('select-episode', id)
}
function keydown(event: KeyboardEvent) {
  const target = event.target as HTMLElement
  if (/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName) || target.isContentEditable || event.altKey || event.ctrlKey || event.metaKey) return
  const video = videoEl.value
  if (!video) return
  const key = event.key.toLowerCase()
  if (![' ', 'arrowleft', 'arrowright', 'f', 'm'].includes(key)) return
  event.preventDefault()
  if (key === ' ') { if (video.paused) void video.play().catch(cause => toastError(errorMessage(cause))); else video.pause() }
  if (key === 'arrowleft') video.currentTime = Math.max(0, video.currentTime - 10)
  if (key === 'arrowright') video.currentTime = Math.min(Number.isFinite(video.duration) ? video.duration : video.currentTime + 10, video.currentTime + 10)
  if (key === 'm') video.muted = !video.muted
  if (key === 'f') void (document.fullscreenElement ? document.exitFullscreen() : video.requestFullscreen()).catch(cause => toastError(errorMessage(cause)))
}
onMounted(() => {
  dialog.value?.showModal()
  if (props.playInfo) attachMedia(props.startAt)
})

onBeforeUnmount(() => {
  void flushProgress(true)
  destroyPlayer()
})
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="unified-player"
      :aria-label="$t('统一视频播放器')"
      @cancel.prevent="close"
      @click="($event.target === dialog) && close()"
      @keydown="keydown"
    >
      <header class="unified-player__head">
        <div class="unified-player__title">
          <p class="unified-player__eyebrow">{{ $t('在线播放') }}</p>
          <h2>{{ playInfo?.title || $t('正在准备播放…') }}</h2>
        </div>
        <div class="unified-player__actions"><button v-if="episodes.length > 1" class="btn btn--ghost" :disabled="busy || episodeIndex <= 0" @click="selectEpisode(episodes[episodeIndex-1].id)">{{ $t('上一集') }}</button><button v-if="episodes.length > 1" class="btn btn--ghost" :disabled="busy || episodeIndex < 0 || episodeIndex >= episodes.length-1" @click="selectEpisode(episodes[episodeIndex+1].id)">{{ $t('下一集') }}</button><button v-if="canCollect" class="btn btn--ghost" @click="emit('collect')">{{ $t('加入影视库') }}</button><button v-if="canDownload" class="btn btn--ghost" @click="emit('download')">{{ $t('下载到本地') }}</button>
          <select
            v-if="playInfo && playInfo.qualities.length > 1"
            class="input unified-player__select"
            :aria-label="$t('切换画质')"
            :value="activeQualityIndex"
            @change="switchQuality(Number(($event.target as HTMLSelectElement).value))"
          >
            <option v-for="(q, idx) in playInfo.qualities" :key="q.label + idx" :value="idx">
              {{ q.label }}
            </option>
          </select>
          <select
            v-if="episodes.length > 1"
            class="input unified-player__select"
            :aria-label="$t('切换剧集')"
            :value="episodeId || remoteEpisodeId"
            :disabled="busy"
            @change="selectEpisode(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="ep in episodes" :key="ep.id" :value="ep.id">
              {{ ep.title || $t('第 {p0} 集', { p0: ep.episode }) }}
            </option>
          </select>
          <button
            v-if="playInfo"
            class="btn btn--ghost"
            type="button"
            :disabled="externalBusy"
            @click="openExternal"
          >
            <ExternalLink :size="15" />
            {{ externalBusy ? $t('正在启动…') : $t('外部播放器') }}
          </button>
          <button class="btn btn--ghost" type="button" :aria-label="$t('关闭播放器')" @click="close">
            <X :size="18" />
          </button>
        </div>
      </header>

      <div class="unified-player__stage">
        <p v-if="busy" class="unified-player__status" role="status">{{ $t('正在解析在线片源…') }}</p>
        <video
          v-show="!busy && !!currentUrl"
          ref="videoEl"
          class="unified-player__video"
          controls
          playsinline
          @loadeddata="markStreamReady"
          @canplay="markStreamReady"
          @playing="markStreamReady"
          @timeupdate="flushProgress(false)"
          @pause="flushProgress(true)"
          @ended="flushProgress(true)"
          @error="handleNativeError"
        />
        <p v-if="!busy && streamLoading && !!currentUrl && !playbackError" class="unified-player__overlay" role="status">
          {{ $t('正在缓冲视频流…') }}
        </p>
        <p v-if="!busy && !currentUrl && !error" class="unified-player__status">
          {{ $t('暂无可播放的视频地址。') }}
        </p>
      </div>

      <footer v-if="error || playbackError" class="unified-player__foot">
        <p class="unified-player__error" role="alert">{{ playbackError || $systemMessage(error) }}</p>
        <div v-if="playInfo" class="unified-player__footActions">
          <button class="btn btn--subtle" type="button" @click="retryPlay">
            <RefreshCw :size="14" />{{ $t('重试播放') }}
          </button>
          <button class="btn btn--primary" type="button" :disabled="externalBusy" @click="openExternal">
            <ExternalLink :size="14" />{{ $t('外部播放器打开') }}
          </button>
        </div>
      </footer>
    </dialog>
  </Teleport>
</template>

<style scoped>
.unified-player {
  width: min(1120px, 94vw);
  max-height: 92vh;
  margin: auto;
  padding: 0;
  border: 1px solid var(--card-border);
  border-radius: 14px;
  background: var(--bg-main);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
  overflow: hidden;
}
.unified-player::backdrop {
  background: var(--overlay);
}
.unified-player__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--divider);
}
.unified-player__title {
  min-width: 0;
  flex: 1;
}
.unified-player__eyebrow {
  font-size: 11px;
  color: var(--text-sub);
  margin: 0 0 4px;
}
.unified-player__title h2 {
  font-size: 17px;
  font-weight: 600;
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.unified-player__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.unified-player__select {
  height: 32px;
  max-width: 180px;
}
.unified-player__stage {
  position: relative;
  background: #000;
  min-height: 320px;
  display: grid;
  place-items: center;
}
.unified-player__video {
  display: block;
  width: 100%;
  max-height: calc(92vh - 140px);
  background: #000;
}
.unified-player__status {
  color: var(--text-sub);
  font-size: 14px;
  padding: 48px 24px;
}
.unified-player__overlay {
  position: absolute;
  bottom: 56px;
  left: 50%;
  transform: translateX(-50%);
  margin: 0;
  padding: 6px 14px;
  border-radius: 999px;
  background: var(--overlay);
  color: #f4f4f5;
  font-size: 12px;
  pointer-events: none;
}
.unified-player__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 20px;
  border-top: 1px solid var(--divider);
}
.unified-player__error {
  margin: 0;
  flex: 1;
  min-width: 240px;
  color: var(--danger);
  font-size: 13px;
  line-height: 1.6;
}
.unified-player__footActions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
</style>
