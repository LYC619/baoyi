<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { BookmarkPlus, Clock, Film, Globe, Play, RefreshCw, Trash2 } from 'lucide-vue-next'
import type { VideoWatchHistoryEntry } from '@/types/video'
import type { VideoSourcePlayInfo } from '@/types/video-source'
import UnifiedVideoPlayer from './UnifiedVideoPlayer.vue'
import VideoCollectDialog, { type CollectDialogChoice } from './VideoCollectDialog.vue'
import { confirmDialog } from '@/composables/useDialog'
import { useToast } from '@/composables/useToast'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { tr } from '@/i18n'
import { useVideoStore } from '@/stores/video'
import { errorMessage, formatPosition, plain, posterUrl } from '@/utils'

const HENTAI_CATEGORY = '里番'
const DEFAULT_CATEGORY = '其他'
const emit = defineEmits<{ 'open-detail': [id: string] }>()

const router = useRouter()
const videoStore = useVideoStore()
const { success, error: toastError } = useToast()

const scope = ref<'all' | 'library' | 'discover'>('all')
const loading = ref(false)
const items = ref<VideoWatchHistoryEntry[]>([])
const brokenCovers = ref<Record<string, boolean>>({})

// Online replay state for discover items
const playerOpen = ref(false)
const playerBusy = ref(false)
const playerError = ref('')
const playInfo = ref<VideoSourcePlayInfo | null>(null)
const playerResourceId = ref('')
const playerEpisodeId = ref('')
const playerStartAt = ref(0)

// Quick collect dialog for uncollected discover history items
const collectTarget = ref<VideoWatchHistoryEntry | null>(null)
const collectBusy = ref(false)
const collectError = ref('')

const readHistory = latestOnly((s: 'all' | 'library' | 'discover') =>
  window.baoyi.video.historyList(s, 300)
)
const readPlayback = latestOnly((sourceId: string, remoteId: string, episodeId?: string) =>
  window.baoyi.video.sources.playback(sourceId, remoteId, episodeId)
)

async function load(): Promise<void> {
  loading.value = true
  try {
    const res = await readHistory(scope.value)
    if (res === STALE) return
    items.value = res
    brokenCovers.value = {}
    loading.value = false
  } catch (cause) {
    toastError(errorMessage(cause))
    loading.value = false
  }
}

watch(scope, () => void load())
onMounted(() => void load())

function dayBucket(ts: number): 'today' | 'yesterday' | 'earlier' {
  const now = new Date()
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startYesterday = startToday - 86_400_000
  if (ts >= startToday) return 'today'
  if (ts >= startYesterday) return 'yesterday'
  return 'earlier'
}

const sections = computed(() => {
  const buckets: Record<'today' | 'yesterday' | 'earlier', VideoWatchHistoryEntry[]> = {
    today: [],
    yesterday: [],
    earlier: []
  }
  for (const item of items.value) {
    buckets[dayBucket(item.watched_at)].push(item)
  }
  const labels = {
    today: tr('今天'),
    yesterday: tr('昨天'),
    earlier: tr('更早')
  }
  return (['today', 'yesterday', 'earlier'] as const)
    .filter((k) => buckets[k].length > 0)
    .map((key) => ({ key, label: labels[key], rows: buckets[key] }))
})

function formatTime(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  if (dayBucket(ts) === 'today') return `${hh}:${mm}`
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`
}

function progressText(row: VideoWatchHistoryEntry): string {
  if (row.position_sec > 0 && row.duration_sec > 0) {
    const pct = Math.min(100, Math.round((row.position_sec / row.duration_sec) * 100))
    return `${formatPosition(row.position_sec)} / ${formatPosition(row.duration_sec)} (${pct}%)`
  }
  if (row.position_sec > 0) return tr('看到 {p0}', { p0: formatPosition(row.position_sec) })
  return ''
}

function coverSrc(row: VideoWatchHistoryEntry): string {
  if (brokenCovers.value[row.id]) return ''
  if (row.poster_path) {
    const local = posterUrl(row.poster_path, row.watched_at)
    if (local) return local
  }
  if (row.cover_url && /^(?:https?:\/\/|baoyi:\/\/)/i.test(row.cover_url)) return row.cover_url
  return ''
}

async function openEntry(row: VideoWatchHistoryEntry): Promise<void> {
  if (row.entry_kind === 'library' && row.resource_id) {
    emit('open-detail', row.resource_id)
    return
  }
  if (row.source_id && row.remote_id) {
    await replayDiscover(row)
  }
}

async function replayDiscover(row: VideoWatchHistoryEntry): Promise<void> {
  playerOpen.value = true
  playerBusy.value = true
  playerError.value = ''
  playInfo.value = null
  playerResourceId.value = row.resource_id || ''
  playerEpisodeId.value = row.episode_id || ''
  playerStartAt.value = row.position_sec || 0
  try {
    const res = await readPlayback(row.source_id, row.remote_id, row.episode_id || undefined)
    if (res === STALE) return
    playInfo.value = res
    playerBusy.value = false
  } catch (cause) {
    playerError.value = errorMessage(cause)
    playerBusy.value = false
  }
}

async function confirmCollect(choice: CollectDialogChoice): Promise<void> {
  const row = collectTarget.value
  if (!row || collectBusy.value) return
  collectBusy.value = true
  collectError.value = ''
  try {
    await window.baoyi.video.sources.collect(
      plain({
        sourceId: row.source_id,
        itemId: row.remote_id,
        title: row.title,
        coverUrl: row.cover_url || undefined,
        category: choice.category,
        collectionName: choice.collectionName || undefined,
        tags: [...choice.tags]
      })
    )
    collectTarget.value = null
    success(tr('已加入影视库'))
    await Promise.all([load(), videoStore.reload()])
  } catch (cause) {
    collectError.value = errorMessage(cause)
  } finally {
    collectBusy.value = false
  }
}

async function removeOne(row: VideoWatchHistoryEntry): Promise<void> {
  try {
    await window.baoyi.video.historyRemove(row.id)
    items.value = items.value.filter((it) => it.id !== row.id)
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}

async function clearAll(): Promise<void> {
  if (!items.value.length) return
  const ok = await confirmDialog({
    title: tr('清空观看历史'),
    message:
      scope.value === 'all'
        ? tr('确认清空当前可见的全部观看历史？此操作不会删除视频文件或库内作品记录。')
        : scope.value === 'library'
          ? tr('确认清空库内观看历史？视频文件与库内作品记录均保留。')
          : tr('确认清空找视频在线点播历史？'),
    confirmText: tr('清空历史'),
    cancelText: tr('取消')
  })
  if (!ok) return
  try {
    await window.baoyi.video.historyClear(scope.value)
    items.value = []
    success(tr('观看历史已清空'))
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}
</script>

<template>
  <section class="history-view" :aria-label="$t('观看历史')">
    <header class="history-head">
      <div class="history-head__left">
        <h1><Clock :size="18" />{{ $t('观看历史') }}</h1>
        <div class="history-pills" role="group" :aria-label="$t('历史来源筛选')">
          <button
            type="button"
            class="history-pill"
            :class="{ active: scope === 'all' }"
            @click="scope = 'all'"
          >
            {{ $t('全部') }}
          </button>
          <button
            type="button"
            class="history-pill"
            :class="{ active: scope === 'library' }"
            @click="scope = 'library'"
          >
            {{ $t('库内') }}
          </button>
          <button
            type="button"
            class="history-pill"
            :class="{ active: scope === 'discover' }"
            @click="scope = 'discover'"
          >
            {{ $t('找视频') }}
          </button>
        </div>
      </div>

      <div class="history-head__actions">
        <button type="button" class="btn btn--ghost" :disabled="loading" @click="load">
          <RefreshCw :size="14" />{{ $t('刷新') }}
        </button>
        <button
          type="button"
          class="btn btn--ghost history-clear"
          :disabled="!items.length"
          @click="clearAll"
        >
          <Trash2 :size="14" />{{ $t('清空历史') }}
        </button>
      </div>
    </header>

    <div v-if="loading && !items.length" class="history-empty" role="status">
      {{ $t('正在读取观看历史…') }}
    </div>
    <div v-else-if="!sections.length" class="history-empty">
      <Clock :size="36" :stroke-width="1.2" />
      <h2>{{ $t('暂无观看记录') }}</h2>
      <p>{{ $t('在影视库播放视频或在「找视频」在线点播后，记录会自动出现在这里。') }}</p>
      <button type="button" class="btn btn--subtle" @click="router.push({ name: 'video-discover' })">
        {{ $t('去「找视频」看看') }}
      </button>
    </div>

    <div v-else class="history-body">
      <section v-for="group in sections" :key="group.key" class="history-group">
        <h2>{{ group.label }}</h2>
        <ul class="history-list">
          <li v-for="row in group.rows" :key="row.id" class="history-row">
            <button type="button" class="history-row__main" @click="openEntry(row)">
              <div class="history-row__cover">
                <img
                  v-if="coverSrc(row)"
                  :src="coverSrc(row)"
                  :alt="row.title"
                  loading="lazy"
                  @error="brokenCovers[row.id] = true"
                />
                <Film v-else :size="20" />
              </div>
              <div class="history-row__info">
                <div class="history-row__title-line">
                  <strong class="truncate">{{ row.title }}</strong>
                  <span
                    class="history-row__tag"
                    :class="row.entry_kind === 'discover' ? 'history-row__tag--discover' : ''"
                  >
                    <Globe v-if="row.entry_kind === 'discover'" :size="11" />
                    {{ row.entry_kind === 'discover' ? $t('找视频') : row.category || $t('库内') }}
                  </span>
                </div>
                <p class="history-row__meta">
                  <span v-if="row.episode_title">{{ row.episode_title }}</span>
                  <span v-if="progressText(row)">{{ progressText(row) }}</span>
                  <time>{{ formatTime(row.watched_at) }}</time>
                </p>
              </div>
            </button>
            <div class="history-row__actions">
              <button
                type="button"
                class="btn btn--ghost"
                :title="row.entry_kind === 'library' ? $t('打开作品详情') : $t('继续在线播放')"
                @click="openEntry(row)"
              >
                <Play :size="14" />{{ row.entry_kind === 'library' ? $t('继续看') : $t('续播') }}
              </button>
              <button
                v-if="row.entry_kind === 'discover'"
                type="button"
                class="btn btn--subtle"
                :title="$t('补收藏到影视库')"
                @click="collectTarget = row; collectError = ''"
              >
                <BookmarkPlus :size="14" />{{ $t('收藏') }}
              </button>
              <button
                type="button"
                class="btn btn--ghost history-row__del"
                :title="$t('删除此条记录')"
                :aria-label="$t('删除此条记录')"
                @click="removeOne(row)"
              >
                <Trash2 :size="14" />
              </button>
            </div>
          </li>
        </ul>
      </section>
    </div>

    <UnifiedVideoPlayer
      v-if="playerOpen"
      :play-info="playInfo"
      :resource-id="playerResourceId"
      :episode-id="playerEpisodeId"
      :start-at="playerStartAt"
      :busy="playerBusy"
      :error="playerError"
      @close="playerOpen = false; playInfo = null; playerStartAt = 0"
    />

    <VideoCollectDialog
      v-if="collectTarget"
      mode="collect"
      :titles="[collectTarget.title]"
      :default-category="collectTarget.content_rating === 'adult' ? HENTAI_CATEGORY : DEFAULT_CATEGORY"
      :busy="collectBusy"
      :error="collectError"
      @close="collectTarget = null; collectError = ''"
      @confirm="confirmCollect"
    />
  </section>
</template>

<style scoped>
.history-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  min-width: 0;
}
.history-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  padding: 14px 20px;
  border-bottom: 1px solid var(--divider);
}
.history-head__left,
.history-head__actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.history-head h1 {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
  font-weight: 600;
  margin: 0;
}
.history-pills {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--divider);
  background: var(--bg-card);
}
.history-pill {
  height: 26px;
  padding: 0 10px;
  border-radius: calc(var(--radius-btn) - 2px);
  font-size: var(--fs-tag);
  color: var(--text-sub);
}
.history-pill.active {
  background: var(--active-surface);
  color: var(--accent-ink);
  font-weight: 500;
}
.history-clear:hover:not(:disabled),
.history-row__del:hover {
  color: var(--danger);
  background: var(--danger-bg);
}
.history-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 20px 32px;
  display: flex;
  flex-direction: column;
  gap: 22px;
}
.history-group h2 {
  font-size: var(--fs-tag);
  font-weight: 600;
  color: var(--text-faint);
  margin: 0 0 10px;
}
.history-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.history-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  border-radius: var(--radius-card);
  border: 1px solid var(--divider);
  background: var(--bg-card);
}
.history-row:hover {
  border-color: var(--divider-strong);
}
.history-row__main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  text-align: left;
}
.history-row__cover {
  flex: none;
  width: 68px;
  height: 44px;
  border-radius: 6px;
  overflow: hidden;
  display: grid;
  place-items: center;
  background: var(--bg-main);
  color: var(--text-faint);
  border: 1px solid var(--divider);
}
.history-row__cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.history-row__info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.history-row__title-line {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.history-row__title-line strong {
  font-size: var(--fs-body);
  font-weight: 500;
  color: var(--text-main);
}
.history-row__tag {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: var(--radius-tag);
  background: var(--bg-main);
  border: 1px solid var(--divider);
  font-size: 11px;
  color: var(--text-sub);
}
.history-row__tag--discover {
  color: var(--accent-ink);
  border-color: color-mix(in srgb, var(--accent) 40%, transparent);
}
.history-row__meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin: 0;
  font-size: var(--fs-tag);
  color: var(--text-faint);
}
.history-row__actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
}
.history-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 48px 24px;
  text-align: center;
  color: var(--text-sub);
}
.history-empty h2 {
  margin: 0;
  font-size: 16px;
  color: var(--text-main);
}
.history-empty p {
  margin: 0;
  font-size: var(--fs-tag);
}
</style>
