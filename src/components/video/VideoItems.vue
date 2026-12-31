<script setup lang="ts">
import { locale as appLocale } from '../../i18n/index.ts'

import { tr } from '../../i18n/index.ts'

import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  Check,
  Clapperboard,
  Eye,
  FolderOpen,
  LayoutGrid,
  List,
  ListOrdered,
  Globe,
  Download,
  MoreHorizontal,
  Play,
  RefreshCw
} from 'lucide-vue-next'
import type { VideoAsset, VideoItem, WatchStatus } from '@/types'
import type { VideoWorkContent, VideoWorkLibrary } from '@/types/video-workflow'
import { errorMessage, formatBytes, formatPosition, posterUrl } from '@/utils'
import { useResourcePaths } from '@/composables/useResourceDetail'
import { useToast } from '@/composables/useToast'
import { useVideoPreview } from '@/composables/useVideoPreview'
import { useVideoFrames, claimVideoHover, releaseVideoHover } from '@/composables/useVideoFrames'
import { videoFrameHover } from '@/utils/video-frame-hover'
import type { VideoPreviewSession } from '@/types/video-preview'
import VideoHoverPreview from './VideoHoverPreview.vue'
import { videoEpisodeLabel, videoSeasonLabel, registeredVideoContent } from '@/utils/video-content'
import CardContextMenu, { type ContextMenuItem } from '@/components/ui/CardContextMenu.vue'

const props = defineProps<{
  item: VideoItem
  library: VideoWorkLibrary | null
  checking?: boolean
  checkMessage?: string
  marking?: boolean
  sourceId?: string
}>()
const emit = defineEmits<{
  changed: []
  check: []
  watched: [content: VideoWorkContent | null, status: WatchStatus]
  online: [content: VideoWorkContent]
  download: [content: VideoWorkContent]
  select: [content: VideoWorkContent]
  remove: [content: VideoWorkContent]
}>()
const { error, success } = useToast()
const preview = useVideoPreview()
const frames = useVideoFrames()
const frameSession = ref<VideoPreviewSession | null>(null)
const frameMessage = ref('')
const frameActive = ref(false)
const framePosition = ref(0)
const hoverRow = ref<ContentRow | null>(null)
const hoverAnchor = ref<{ left: number; right: number; top: number; bottom: number; width: number; height: number } | null>(null)
let frameController = new AbortController()
let hoverCloseTimer: ReturnType<typeof setTimeout> | null = null
const clearHoverCloseTimer = () => {
  if (hoverCloseTimer !== null) {
    clearTimeout(hoverCloseTimer)
    hoverCloseTimer = null
  }
}
const frameIndex = computed(() => {
  const times = frames.state.value?.times || []
  const target = framePosition.value * (frames.state.value?.duration || 0)
  return Math.max(0, times.reduce((best, time, index) => (Math.abs(time - target) < Math.abs(times[best] - target) ? index : best), 0))
})
function stopEpisodeFrames() {
  clearHoverCloseTimer()
  window.removeEventListener('scroll', stopEpisodeFrames, true)
  frameController.abort()
  epHover.leave()
  frames.stop()
  const session = frameSession.value
  frameSession.value = null
  frameActive.value = false
  frameMessage.value = ''
  hoverRow.value = null
  hoverAnchor.value = null
  releaseVideoHover(stopEpisodeFrames)
  if (session) void window.baoyi.video.preview.release(session.token).catch(() => { /* best-effort */ })
}
const scheduleStopEpisodeFrames = () => {
  clearHoverCloseTimer()
  epHover.leave()
  if (!frameActive.value) return
  hoverCloseTimer = setTimeout(() => {
    hoverCloseTimer = null
    stopEpisodeFrames()
  }, 160)
}
let pendingHoverRow: ContentRow | null = null
let pendingHoverEl: HTMLElement | null = null
const epHover = videoFrameHover(() => {
  if (pendingHoverRow && pendingHoverEl) void startEpisodeFrames(pendingHoverRow, pendingHoverEl)
})
async function startEpisodeFrames(row: ContentRow, el: HTMLElement) {
  const asset = selected(row)
  if (!asset || asset.state !== 'present' || props.item.media_kind === 'audio') return
  stopEpisodeFrames()
  const rect = el.getBoundingClientRect()
  hoverAnchor.value = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }
  hoverRow.value = row
  window.addEventListener('scroll', stopEpisodeFrames, true)
  claimVideoHover(stopEpisodeFrames)
  frameController = new AbortController()
  const { signal } = frameController
  framePosition.value = 0
  frameActive.value = true
  frameMessage.value = tr('正在查找本地视频…')
  try {
    const choices = await window.baoyi.video.preview.choices(props.item.id, row.content?.id)
    if (signal.aborted) return
    const matched = choices.assets.find(a => a.key === asset.id || (row.content?.id && a.episodeId === row.content.id)) || choices.assets[0]
    if (!matched) { stopEpisodeFrames(); return }
    const session = await window.baoyi.video.preview.open(props.item.id, matched.key)
    if (signal.aborted) { await window.baoyi.video.preview.release(session.token); return }
    frameSession.value = session
    frameMessage.value = ''
    await frames.start(session.token)
  } catch (cause) {
    if (!signal.aborted) frameMessage.value = errorMessage(cause)
  }
}
function onThumbEnter(row: ContentRow, event: PointerEvent) {
  clearHoverCloseTimer()
  const asset = selected(row)
  if (!asset || asset.state !== 'present' || props.item.media_kind === 'audio' || event.pointerType === 'touch' || event.buttons) return
  if (frameActive.value && hoverRow.value?.id === row.id) return
  pendingHoverRow = row
  pendingHoverEl = event.currentTarget as HTMLElement
  window.addEventListener('scroll', stopEpisodeFrames, true)
  epHover.enter()
}
function onThumbMove(row: ContentRow, event: PointerEvent) {
  if (!frameActive.value || hoverRow.value?.id !== row.id) return
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
  framePosition.value = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width))
}
function playFromEpisodeFrame() {
  const row = hoverRow.value
  const time = frames.state.value?.times?.[frameIndex.value] ?? 0
  stopEpisodeFrames()
  if (row) preview.open(props.item.id, row.content?.id, time, selected(row)?.id)
}
onBeforeUnmount(stopEpisodeFrames)
/**
 * 「管理集数」模式（B8）：每行两个数字框（部 / 季、集），改完一次提交；有冲突整组不改，提示原样透出。
 * 「移出合集」也放进这个模式里 —— 它们都是"改这一集在合集里的位置"这一类操作。
 * 分部不新加列，就用 season：里番模式下 season > 0 显示「第 N 部」，0 仍只显示集号。
 */
const managing = ref(false)
const numbering = ref<Record<string, { season: number; episode: number }>>({})
const saving = ref(false)
const withoutSeason = computed(() => props.item.category === '里番')
function startManaging(): void {
  numbering.value = Object.fromEntries(
    (props.library?.contents ?? [])
      .filter(registeredVideoContent)
      .map((content) => [content.id, { season: content.season, episode: content.episode }])
  )
  managing.value = true
}
function stopManaging(): void {
  managing.value = false
  numbering.value = {}
}
const numberingChanges = computed(() =>
  (props.library?.contents ?? []).flatMap((content) => {
    const next = numbering.value[content.id]
    return next && (next.season !== content.season || next.episode !== content.episode)
      ? [{ episodeId: content.id, season: next.season, number: next.episode }]
      : []
  })
)
const numberingValid = computed(() =>
  Object.values(numbering.value).every(
    (value) =>
      Number.isInteger(value.season) &&
      value.season >= 0 &&
      value.season <= 1000 &&
      Number.isInteger(value.episode) &&
      value.episode >= 0 &&
      value.episode <= 10000
  )
)
function setNumber(id: string, field: 'season' | 'episode', raw: string): void {
  const current = numbering.value[id]
  if (!current) return
  numbering.value[id] = { ...current, [field]: raw.trim() === '' ? -1 : Number(raw) }
}
async function saveNumbering(): Promise<void> {
  if (saving.value || !numberingChanges.value.length || !numberingValid.value) return
  saving.value = true
  try {
    const result = await window.baoyi.video.renumberEpisodes(props.item.id, numberingChanges.value)
    if (!result.ok) {
      error(result.message)
      return
    }
    success(result.message)
    stopManaging()
    emit('changed')
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    saving.value = false
  }
}
/** 有分部 / 分季时，列表按 season 分段；卡片视图也一样 */
const seasonGroups = computed(() => {
  const seasons = [...new Set(rows.value.map((row) => row.content?.season ?? 0))].sort(
    (a, b) => a - b
  )
  if (!seasons.some((season) => season > 0)) return [{ season: 0, label: '', rows: rows.value }]
  return seasons.map((season) => ({
    season,
    label:
      videoSeasonLabel(season, withoutSeason.value) ||
      (withoutSeason.value ? tr('未分部') : tr('未分季')),
    rows: rows.value.filter((row) => (row.content?.season ?? 0) === season)
  }))
})
const busy = ref('')
const selectedVersions = ref<Record<string, string>>({})
const view = ref<'cards' | 'list'>('cards')
try {
  if (localStorage.getItem('video-content-view') === 'list') view.value = 'list'
} catch {
  /* 偏好缺失或无法解析时使用当前默认视图。 */
}
const failedPosters = ref<Record<string, string>>({})
function changeView(value: 'cards' | 'list'): void {
  view.value = value
  try {
    localStorage.setItem('video-content-view', value)
  } catch (cause) {
    useToast().error(errorMessage(cause))
  }
}
type ContentRow = {
  id: string
  title: string
  label: string
  poster: string
  content: VideoWorkContent | null
  assets: VideoAsset[]
  path: string
  watched: boolean
  duration: number
}
const rows = computed<ContentRow[]>(() => {
  const contents = (props.library?.contents ?? []).filter(registeredVideoContent)
  const episodes = contents.map((content) => ({
    id: content.id,
    title:
      content.title ||
      content.original_title ||
      content.display_label ||
      props.item.name_zh ||
      tr('未命名内容'),
    label: videoEpisodeLabel(content, props.item.category === '里番'),
    poster:
      content.thumbnail_path || content.poster_path
        ? posterUrl((content.thumbnail_path || content.poster_path)!)
        : '',
    content,
    assets: content.assets.filter((asset) => asset.role === 'video'),
    path: content.path,
    watched: content.watch_status === 'watched',
    duration: content.duration_sec
  }))
  const linked = new Set(contents.flatMap((content) => content.assets.map((asset) => asset.id)))
  const loose = (props.library?.assets ?? [])
    .filter((asset) => asset.role === 'video' && !linked.has(asset.id))
    .map((asset) => ({
      id: asset.id,
      title:
        props.item.parts.find((part) => part.path === asset.path)?.label ||
        (props.library!.assets.filter((value) => value.role === 'video').length === 1
          ? props.item.name_zh || props.item.name_en || props.item.file_name
          : basename(asset.path)),
      label: contents.length ? tr('未归集文件') : '',
      poster: '',
      content: null,
      assets: [asset],
      path: asset.path,
      watched: props.item.watch_status === 'watched',
      duration: props.item.duration_sec
    }))
  return [...episodes, ...loose]
})
const available = computed(
  () => rows.value.filter((row) => row.assets.some((asset) => asset.state === 'present')).length
)
const stateLabels = {
  get present() {
    return tr('文件可用')
  },
  get missing() {
    return tr('文件缺失')
  },
  get offline() {
    return tr('磁盘离线')
  },
  get unchecked() {
    return tr('尚未检查')
  }
}
function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path
}
function selected(row: ContentRow): VideoAsset | undefined {
  return (
    row.assets.find((asset) => asset.id === selectedVersions.value[row.id]) ??
    row.assets.find((asset) => asset.path === row.path && asset.state === 'present') ??
    row.assets.find((asset) => asset.state === 'present') ??
    row.assets[0]
  )
}
function versionLabel(asset: VideoAsset): string {
  return [
    asset.quality,
    basename(asset.path),
    asset.file_size ? formatBytes(asset.file_size) : '',
    asset.state === 'present' ? '' : stateLabels[asset.state]
  ]
    .filter(Boolean)
    .join(' · ')
}
function checkedAt(asset?: VideoAsset): string {
  return asset?.checked_at
    ? tr('检查于 {p0}', {
        p0: new Date(asset.checked_at).toLocaleString(appLocale.value, { hour12: false })
      })
    : tr('尚未检查')
}
watch(
  () => props.library,
  () => {
    const next: Record<string, string> = {}
    for (const row of rows.value) {
      const asset = selected(row)
      if (asset) next[row.id] = asset.id
    }
    selectedVersions.value = next
  },
  { immediate: true }
)
async function play(row: ContentRow): Promise<void> {
  const asset = selected(row)
  if (!asset || busy.value || asset.state !== 'present') return
  busy.value = row.id
  try {
    const outcome = await window.baoyi.video.playAsset(asset.id)
    if (!outcome.ok) error(outcome.message || tr('无法打开文件'))
    emit('changed')
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    busy.value = ''
  }
}
async function setDefault(row: ContentRow): Promise<void> {
  const asset = selected(row)
  if (!asset || asset.state !== 'present' || !row.content || busy.value) return
  busy.value = row.id
  try {
    if (await window.baoyi.video.setDefaultAsset(row.content.id, asset.id)) {
      success(tr('已设为默认版本'))
      emit('changed')
    } else error(tr('未能设置默认版本，请重新检查文件'))
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    busy.value = ''
  }
}
const resourcePaths = useResourcePaths({
  reveal: (id: string) => window.baoyi.video.revealAsset(id),
  copied: () => tr('文件路径已复制'),
  copyTone: 'success',
  copyErrorPrefix: ''
})
async function reveal(row: ContentRow): Promise<void> {
  const asset = selected(row)
  if (asset) await resourcePaths.reveal(asset.id)
}
async function relocate(row: ContentRow): Promise<void> {
  const asset = selected(row)
  if (!asset || busy.value) return
  busy.value = row.id
  try {
    if (await window.baoyi.video.relocateAsset(asset.id)) {
      success(tr('已更新文件位置'))
      emit('changed')
    }
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    busy.value = ''
  }
}
async function copyPath(row: ContentRow): Promise<void> {
  const asset = selected(row)
  if (asset) await resourcePaths.copyPath(asset.path)
}
function online(row: ContentRow) {
  if (!props.sourceId || !row.content) return false
  return (
    row.content.sources.some((s) => s.scope === 'episode' && s.provider === props.sourceId) ||
    (props.item.video_type === 'movie' &&
      props.library?.contents.length === 1 &&
      !row.content.sources.length)
  )
}
function openRow(row: ContentRow) {
  stopEpisodeFrames()
  if (row.content) emit('select', row.content)
  else void play(row)
}
function statusLabel(row: ContentRow) {
  const asset = selected(row)
  return asset?.state === 'present'
    ? tr('本地可用')
    : online(row)
      ? tr('仅在线')
      : asset
        ? stateLabels[asset.state]
        : tr('待补齐')
}
function closeMenu(event: FocusEvent) {
  const menu = event.currentTarget as HTMLDetailsElement
  if (!menu.contains(event.relatedTarget as Node)) menu.open = false
}
const epCtx = ref<InstanceType<typeof CardContextMenu> | null>(null)
const epCtxRow = ref<ContentRow | null>(null)
const epCtxItems = computed<ContextMenuItem[]>(() => {
  const row = epCtxRow.value
  if (!row) return []
  const asset = selected(row)
  const isPresent = asset?.state === 'present'
  const canOnline = Boolean(row.content && online(row))
  return [
    { id: 'play', label: tr('外部播放器打开'), disabled: !isPresent || !!busy.value, onSelect: () => void play(row) },
    ...(props.item.media_kind !== 'audio'
      ? [{ id: 'preview', label: tr('内置试看'), disabled: !isPresent, onSelect: () => preview.open(props.item.id, row.content?.id, 0, asset?.id) }]
      : []),
    { id: 'online', label: tr('在线播放'), disabled: !canOnline, onSelect: () => { if (row.content) emit('online', row.content) } },
    ...(canOnline ? [{ id: 'download', label: isPresent ? tr('重新下载这一集') : tr('下载这一集'), onSelect: () => { if (row.content) emit('download', row.content) } }] : []),
    {
      id: 'watched',
      label: row.watched ? tr('标记为未看') : tr('标记为已看'),
      separatorBefore: true,
      disabled: props.marking,
      onSelect: () => emit('watched', row.content, row.watched ? 'unwatched' : 'watched')
    },
    ...(row.content ? [{ id: 'detail', label: tr('查看单集详情'), onSelect: () => emit('select', row.content!) }] : []),
    ...(row.content && rows.value.length > 1 ? [{ id: 'renumber', label: tr('修改部数 / 集数'), onSelect: () => startManaging() }] : []),
    { id: 'reveal', label: tr('打开所在文件夹'), separatorBefore: true, disabled: !isPresent, onSelect: () => void reveal(row) },
    ...(asset ? [{ id: 'copy', label: tr('复制路径'), onSelect: () => void copyPath(row) }] : []),
    ...(row.content && rows.value.length > 1 ? [{ id: 'remove', label: tr('删除或移出这一集'), danger: true, separatorBefore: true, onSelect: () => emit('remove', row.content!) }] : [])
  ]
})
function openRowContext(row: ContentRow, event: MouseEvent) {
  stopEpisodeFrames()
  epCtxRow.value = row
  epCtx.value?.openAt(event)
}
</script>

<template>
  <section class="video-items" :class="{ 'video-items--cards': view === 'cards' }">
    <header class="video-items__head">
      <span>{{ $t('{p0} 项内容 · {p1} 项本地可用', { p0: rows.length, p1: available }) }}</span>
      <div class="video-items__tools">
        <button
          v-if="library?.directory || library?.assets.length"
          class="btn btn--ghost"
          :disabled="checking"
          :title="$t('检查本地文件是否可用')"
          :aria-label="$t('检查文件')"
          @click="emit('check')"
        >
          <RefreshCw :size="14" />{{ $t('检查文件') }}
        </button>
        <button
          v-if="(library?.contents.length || 0) > 1"
          class="btn btn--ghost"
          :disabled="saving"
          :title="$t('修改各集所属分部/分季与集号')"
          :aria-label="$t('修改部数 / 集数')"
          :aria-pressed="managing"
          @click="managing ? stopManaging() : startManaging()"
        >
          <ListOrdered :size="14" />{{ $t('修改部数 / 集数') }}
        </button>
        <button
          class="icon"
          :aria-label="$t('卡片视图')"
          :title="$t('卡片视图')"
          :aria-pressed="view === 'cards'"
          @click="changeView('cards')"
        >
          <LayoutGrid :size="15" />
        </button>
        <button
          class="icon"
          :aria-label="$t('列表视图')"
          :title="$t('列表视图')"
          :aria-pressed="view === 'list'"
          @click="changeView('list')"
        >
          <List :size="15" />
        </button>
      </div>
    </header>
    <div v-if="managing" class="video-items__tools">
      <button
        class="btn btn--primary"
        :title="$t('保存集号')"
        :aria-label="$t('保存集号')"
        :disabled="saving || !numberingChanges.length || !numberingValid"
        @click="saveNumbering"
      >
        {{ $t('保存集号') }}
      </button>
      <button
        class="btn btn--ghost"
        :title="$t('取消编辑')"
        :aria-label="$t('取消编辑')"
        :disabled="saving"
        @click="stopManaging"
      >
        {{ $t('取消') }}
      </button>
    </div>
    <p v-if="checkMessage" role="status">{{ checkMessage }}</p>
    <p v-if="!rows.length">{{ sourceId ? $t('来源未提供分集列表') : $t('暂无可用文件') }}</p>
    <template v-for="group in seasonGroups" :key="group.season">
      <h3 v-if="group.label">{{ group.label }}</h3>
      <ul class="video-items__list">
        <li v-for="row in group.rows" :key="row.id" class="video-item" @contextmenu="openRowContext(row, $event)">
          <div v-if="managing && numbering[row.id]" class="numbering">
            <label
              >{{ withoutSeason ? $t('部') : $t('季') }}
              <input
                class="input"
                type="number"
                min="0"
                max="1000"
                :value="numbering[row.id].season"
                @input="setNumber(row.id, 'season', ($event.target as HTMLInputElement).value)"
            /></label>
            <label
              >{{ $t('集') }}
              <input
                class="input"
                type="number"
                min="0"
                max="10000"
                :value="numbering[row.id].episode"
                @input="setNumber(row.id, 'episode', ($event.target as HTMLInputElement).value)"
            /></label>
          </div>
          <div class="picture">
            <button
              class="video-item__cover"
              :title="row.title"
              :aria-label="row.title"
              @click="openRow(row)"
              @pointerdown="stopEpisodeFrames"
              @keydown.esc="stopEpisodeFrames"
              @pointerenter="onThumbEnter(row, $event)"
              @pointermove="onThumbMove(row, $event)"
              @pointerleave="scheduleStopEpisodeFrames"
            >
              <img
                v-if="row.poster && failedPosters[row.id] !== row.poster"
                :src="row.poster"
                :alt="row.title"
                loading="lazy"
                @error="failedPosters[row.id] = row.poster"
              />
              <Clapperboard v-else :size="30" :stroke-width="1.3" />
              <span v-if="row.label" class="num">{{ row.label }}</span
              ><time v-if="row.duration">{{ formatPosition(row.duration) }}</time>
            </button>
            <button
              class="video-item__check"
              :disabled="marking"
              :aria-pressed="row.watched"
              :title="row.watched ? $t('标记为未看') : $t('标记为已看')"
              :aria-label="row.watched ? $t('标记为未看') : $t('标记为已看')"
              @click="emit('watched', row.content, row.watched ? 'unwatched' : 'watched')"
            >
              <Check :size="14" />{{ row.watched ? $t('已看') : $t('标记已看') }}
            </button>
          </div>
          <div class="info">
            <button
              class="video-item__title"
              :title="row.title"
              :aria-label="row.title"
              @click="openRow(row)"
            >
              {{ row.title }}
            </button>
            <div class="version">
              <select
                v-if="row.assets.length > 1"
                v-model="selectedVersions[row.id]"
                :title="$t('选择播放版本')"
                :aria-label="$t('选择播放版本')"
              >
                <option v-for="asset in row.assets" :key="asset.id" :value="asset.id">
                  {{ versionLabel(asset) }}
                </option>
              </select>
              <span v-else-if="selected(row)?.quality || item.resolution">{{
                selected(row)?.quality || item.resolution
              }}</span>
              <span
                class="availability"
                :class="{ present: selected(row)?.state === 'present' }"
                :title="selected(row) ? checkedAt(selected(row)) : statusLabel(row)"
                >{{ statusLabel(row) }}</span
              >
            </div>
          </div>
          <div class="video-item__actions">
            <button
              v-if="selected(row)?.state === 'present'"
              class="play"
              :disabled="!!busy"
              :title="$t('用系统播放器打开')"
              :aria-label="$t('播放')"
              @click="play(row)"
            >
              <Play :size="14" />{{ $t('播放') }}
            </button>
            <button
              v-else-if="row.content && online(row)"
              class="play"
              :title="$t('在线播放这一集')"
              :aria-label="$t('在线播放')"
              @click="emit('online', row.content)"
            >
              <Play :size="14" />{{ $t('在线播放') }}
            </button>
            <button
              v-else-if="selected(row)"
              class="play"
              :title="$t('原路径失效时，手动选择移动后的视频文件')"
              :aria-label="$t('重新指定文件')"
              @click="relocate(row)"
            >
              {{ $t('重新指定文件') }}
            </button>
            <span class="spacer" />
            <button
              v-if="selected(row)?.state === 'present' && item.media_kind !== 'audio'"
              class="icon"
              :title="$t('内置窗口试看')"
              :aria-label="$t('内置窗口试看')"
              @click="preview.open(item.id, row.content?.id, 0, selected(row)?.id)"
            >
              <Eye :size="15" />
            </button>
            <template v-if="row.content && online(row)">
              <button
                v-if="selected(row)?.state === 'present'"
                class="icon"
                :title="$t('在线播放这一集')"
                :aria-label="$t('在线播放这一集')"
                @click="emit('online', row.content)"
              >
                <Globe :size="15" />
              </button>
              <button
                v-if="selected(row)?.state !== 'present'"
                class="icon"
                :title="$t('下载这一集')"
                :aria-label="$t('下载这一集')"
                @click="emit('download', row.content)"
              >
                <Download :size="15" />
              </button>
            </template>
            <button
              v-if="selected(row)?.state === 'present'"
              class="icon"
              :title="$t('在资源管理器中显示')"
              :aria-label="$t('在资源管理器中显示')"
              @click="reveal(row)"
            >
              <FolderOpen :size="15" />
            </button>
            <details
              class="more"
              @focusout="closeMenu"
              @keydown.esc="($event.currentTarget as HTMLDetailsElement).open = false"
            >
              <summary class="icon" :title="$t('更多单集操作')" :aria-label="$t('更多单集操作')">
                <MoreHorizontal :size="16" />
              </summary>
              <div @click="($event.currentTarget as HTMLElement).closest('details')!.open = false">
                <button
                  v-if="row.content && online(row) && selected(row)?.state === 'present'"
                  :aria-label="$t('重新下载这一集')"
                  :title="$t('重新下载或补选其他画质')"
                  @click="emit('download', row.content)"
                >
                  {{ $t('重新下载这一集') }}
                </button>
                <button
                  v-if="row.content && rows.length > 1"
                  :aria-label="$t('修改部数 / 集数')"
                  :title="$t('修改各集所属分部/分季与集号')"
                  @click="startManaging()"
                >
                  {{ $t('修改部数 / 集数') }}
                </button>
                <button
                  v-if="row.content"
                  :aria-label="$t('查看单集详情')"
                  :title="$t('查看单集详情')"
                  @click="emit('select', row.content)"
                >
                  {{ $t('查看单集详情') }}
                </button>
                <button
                  v-if="selected(row)"
                  :aria-label="$t('复制路径')"
                  :title="$t('复制文件路径')"
                  @click="copyPath(row)"
                >
                  {{ $t('复制路径') }}
                </button>
                <button
                  v-if="row.assets.length > 1 && row.content && selected(row)?.path !== row.path"
                  :aria-label="$t('设为默认')"
                  :title="$t('设为默认播放版本')"
                  :disabled="selected(row)?.state !== 'present'"
                  @click="setDefault(row)"
                >
                  {{ $t('设为默认') }}
                </button>
                <button
                  v-if="selected(row)"
                  :title="$t('原路径失效时，手动选择移动后的视频文件')"
                  :aria-label="$t('重新指定文件')"
                  @click="relocate(row)"
                >
                  {{ $t('重新指定文件') }}
                </button>
                <button
                  v-if="row.content && rows.length > 1"
                  :title="$t('删除或移出这一集')"
                  :aria-label="$t('删除或移出这一集')"
                  @click="emit('remove', row.content)"
                >
                  {{ $t('删除或移出这一集') }}
                </button>
              </div>
            </details>
          </div>
        </li>
      </ul>
    </template>
    <CardContextMenu ref="epCtx" :label="epCtxRow?.title || $t('单集操作')" :items="epCtxItems" />
    <VideoHoverPreview
      v-if="frameActive"
      :state="frames.state.value"
      :message="frameMessage || frames.error.value"
      :position="framePosition"
      :index="frameIndex"
      :anchor="hoverAnchor"
      @enter="clearHoverCloseTimer"
      @leave="scheduleStopEpisodeFrames"
      @seek="framePosition = $event"
      @play="playFromEpisodeFrame"
    />
  </section>
</template>
<style scoped>
.video-items__head,
.video-items__tools,
.video-item__actions,
.version,
.numbering,
.play,
.icon,
.video-item__check {
  display: flex;
  align-items: center;
  gap: 6px;
}
.video-items__head {
  justify-content: space-between;
  flex-wrap: wrap;
  margin-bottom: 14px;
  font-size: var(--fs-tag);
  color: var(--text-sub);
}
.video-items__tools {
  flex-wrap: wrap;
  gap: 4px;
}
.video-items__list {
  display: grid;
  gap: 12px;
  padding: 0;
  list-style: none;
}
.video-items--cards .video-items__list {
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 16px;
}
.video-item {
  display: grid;
  grid-template-columns: 164px minmax(0, 1fr) auto;
  gap: 14px;
  align-items: center;
  min-width: 0;
  background: var(--bg-card);
  border-radius: var(--radius-card);
  box-shadow: var(--shadow-card);
  padding-right: 12px;
}
.video-items--cards .video-item {
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto 1fr auto;
  gap: 10px;
  align-items: start;
  padding: 0 0 9px;
}
.picture {
  position: relative;
  aspect-ratio: 16/9;
  overflow: hidden;
  border-radius: var(--radius-card);
  color: var(--text-faint);
  background: var(--bg-side);
}
.video-items--cards .picture {
  border-radius: var(--radius-card) var(--radius-card) 0 0;
}
.video-item__cover,
.picture img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: grid;
  place-items: center;
  color: inherit;
}
.num,
time,
.video-item__check {
  position: absolute;
  padding: 3px 7px;
  font-size: var(--fs-micro);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  border-radius: var(--radius-tag);
  color: var(--media-ink);
  background: var(--media-scrim);
}
.num {
  bottom: 8px;
  left: 8px;
}
time {
  bottom: 8px;
  right: 8px;
}
.video-item__check {
  top: 8px;
  right: 8px;
  gap: 4px;
  height: 26px;
}
.video-item__check[aria-pressed='true'] svg {
  color: var(--media-success);
}
.video-item:not(:hover, :focus-within) .video-item__check[aria-pressed='false'] {
  opacity: 0;
}
.info {
  min-width: 0;
}
.video-items--cards :is(.info, .video-item__actions) {
  margin: 0 12px;
}
.video-item__title {
  text-align: left;
  line-height: 1.55;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
  font-weight: 500;
  color: var(--text-main);
}
.version {
  margin-top: 6px;
  color: var(--text-sub);
  font-size: var(--fs-tag);
  gap: 10px;
  flex-wrap: wrap;
}
.version select {
  background: var(--bg-input);
  color: var(--text-sub);
  border: 1px solid var(--divider);
  border-radius: var(--radius-input);
  min-width: 0;
  max-width: 56%;
  height: 26px;
}
.availability {
  white-space: nowrap;
}
.availability:before {
  content: '';
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--warning);
  margin: 0 6px 2px 0;
}
.availability.present:before {
  background: var(--success);
}
.video-item__actions {
  gap: 2px;
  flex-wrap: wrap;
}
.video-items--cards .video-item__actions {
  border-top: 1px solid var(--divider);
  padding-top: 8px;
}
.spacer {
  flex: 1;
}
.play {
  color: var(--text-main);
  font-size: var(--fs-tag);
  height: 28px;
}
.icon {
  justify-content: center;
  width: 28px;
  height: 28px;
  color: var(--text-sub);
  border-radius: var(--radius-btn);
  cursor: pointer;
  list-style: none;
}
.icon:hover,
.icon[aria-pressed='true'],
.more button:hover {
  background: var(--hover-surface);
  color: var(--accent-ink, var(--accent));
}
.play:hover,
.video-item__title:hover {
  color: var(--accent-ink, var(--accent));
}
.more {
  position: relative;
}
.more > div {
  display: grid;
  position: absolute;
  bottom: 100%;
  right: 0;
  padding: 6px;
  background: var(--bg-elevated);
  border: 1px solid var(--divider);
  border-radius: var(--radius-pop);
  box-shadow: var(--shadow-pop);
  z-index: 4;
}
.more button {
  white-space: nowrap;
  text-align: left;
  padding: 8px 12px;
  color: var(--text-main);
}
.numbering {
  grid-column: 1/-1;
  padding: 10px;
  flex-wrap: wrap;
}
.numbering input {
  width: 76px;
}
@media (max-height: 720px) {
  .video-items:not(.video-items--cards) .video-items__list {
    gap: 6px;
    margin: 0;
  }
  .video-items:not(.video-items--cards) .video-items__head {
    margin-bottom: 8px;
  }
  .video-items:not(.video-items--cards) .video-item {
    grid-template-columns: 120px minmax(0, 1fr) auto;
    gap: 10px;
  }
  .video-items:not(.video-items--cards) .version {
    margin-top: 3px;
  }
  .video-items:not(.video-items--cards) .num {
    bottom: 4px;
    left: 4px;
  }
  .video-items:not(.video-items--cards) time {
    bottom: 4px;
    right: 4px;
  }
  .video-items:not(.video-items--cards) .video-item__check {
    top: 4px;
    right: 4px;
  }
}
@container (max-width:570px) {
  .video-items:not(.video-items--cards) .video-item {
    grid-template-columns: 136px minmax(0, 1fr);
    gap: 6px;
  }
  .video-items:not(.video-items--cards) .video-item__actions {
    grid-column: 1/-1;
    padding: 4px 10px;
  }
}
@container (max-width:315px) {
  .video-items--cards .video-items__list {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
