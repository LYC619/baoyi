<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import {
  Clapperboard,
  ExternalLink,
  ImagePlus,
  Images,
  Pencil,
  Search,
  Trash2,
  Plus
} from 'lucide-vue-next'
import { tr } from '@/i18n'
import TagBadge from '@/components/ui/TagBadge.vue'
import TagEditor from '@/components/ui/TagEditor.vue'
import { useVideoStore } from '@/stores/video'
import { useVideoTypes } from '@/composables/useVideoTypes'
import { promptDialog } from '@/composables/useDialog'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import type { VideoItem, WatchStatus } from '@/types'
import type { VideoWorkLibrary } from '@/types/video-workflow'
import { errorMessage, formatPosition, posterUrl, videoTitle } from '@/utils'

const props = defineProps<{
  item: VideoItem
  library: VideoWorkLibrary | null
  presentCount: number
  posterBusy: boolean
  sourceName: string
  sourceUrl: string
  tmdbUrl?: string
  doubanUrl?: string
  save: (patch: Partial<VideoItem>) => Promise<VideoItem | null>
  saveTags: (tags: string[]) => Promise<string[] | null>
}>()
const emit = defineEmits<{
  'fetch-poster': []
  'pick-poster': []
  'clear-poster': []
  'episode-artwork': []
  'filter-tag': [string]
  status: [WatchStatus]
  'open-url': [string]
}>()
const { types } = useVideoTypes(),
  { error } = useToast()
const title = computed(() => videoTitle(props.item))
const titleInput = ref<HTMLInputElement>(),
  draft = ref(''),
  renaming = ref(false)
async function editTitle() {
  draft.value = title.value
  renaming.value = true
  await nextTick()
  titleInput.value?.select()
}
async function finishTitle() {
  if (!renaming.value) return
  renaming.value = false
  const name = draft.value.trim()
  if (!name) {
    error(tr('标题不能为空'))
    return
  }
  if (name !== title.value) await props.save({ name_zh: name })
}
const groups = ref<string[]>([])
const readGroups = latestOnly((category: string) => window.baoyi.video.counts({ category }))
watch(
  () => props.item.category,
  async (category) => {
    groups.value = []
    try {
      const result = await readGroups(category)
      if (result !== STALE)
        groups.value = (result.scoped_collections || []).map((r) => r.name).filter(Boolean)
    } catch (cause) {
      error(errorMessage(cause))
    }
  },
  { immediate: true }
)
const groupOptions = computed(() => [
  ...new Set([...groups.value, props.item.collection_name || ''].filter(Boolean))
])
async function classify(event: Event, field: 'category' | 'collection_name') {
  const input = event.target as HTMLSelectElement
  let value = input.value
  input.value = props.item[field] || ''
  if (field === 'collection_name' && value === ':new:') {
    value =
      (await promptDialog({ title: tr('新建分组'), message: tr('填写分组名称') }))?.trim() || ''
    if (!value) return
    if (value.length > 80) {
      error(tr('分组名称不能超过 80 个字'))
      return
    }
  }
  const updated = await props.save({ [field]: value })
  if (updated && field === 'category' && updated.category !== value)
    error(tr('该作品已关联里番来源，不能更改为普通类型'))
  if (updated && field === 'collection_name' && value && !groups.value.includes(value))
    groups.value.push(value)
}
const states = computed<Record<WatchStatus, string>>(() => ({
  unwatched: tr('未看'),
  watching: tr('在看'),
  watched: tr('已看'),
  dropped: tr('搁置')
}))
const art = computed(() =>
  props.library?.contents.find((ep) => ep.thumbnail_path || ep.poster_path)
)
const fallback = computed(() =>
  posterUrl(props.item.thumbnail_path || art.value?.thumbnail_path || art.value?.poster_path || '')
)
const remote = ref(''),
  localBroken = ref(false),
  failed = ref(false),
  wide = ref(false)
const proxy = latestOnly((id: string) =>
  id ? window.baoyi.video.sources.proxyCover(id) : Promise.resolve('')
)
const hasRemoteCover = computed(
  () => Boolean(props.item.remote_cover_url || /^https?:/i.test(props.item.poster_source || ''))
)
async function loadRemoteCover() {
  if (!hasRemoteCover.value) return
  try {
    const url = await proxy(props.item.id)
    if (url !== STALE) remote.value = url
  } catch (cause) {
    error(errorMessage(cause))
  }
}
watch(
  () => [props.item.id, props.item.poster_path, props.item.remote_cover_url, props.item.poster_source],
  async () => {
    localBroken.value = false
    remote.value = ''
    if (!props.item.poster_path && hasRemoteCover.value) {
      await loadRemoteCover()
    }
  },
  { immediate: true }
)
const localPoster = computed(() => (localBroken.value ? '' : posterUrl(props.item.poster_path, props.item.updated_at)))
const poster = computed(() => localPoster.value || remote.value)
watch(poster, () => {
  failed.value = false
  wide.value = false
})
async function handlePosterError() {
  if (localPoster.value && !localBroken.value && hasRemoteCover.value) {
    localBroken.value = true
    await loadRemoteCover()
    if (remote.value) return
  }
  failed.value = true
}
const image = computed(() => (!failed.value && poster.value) || fallback.value)
const metadata = computed(() => {
  const v = props.item,
    eps = props.library?.contents || []
  return [
    v.year || '',
    eps.length > 1
      ? tr('已看 {p0} / {p1} 集', {
          p0: eps.filter((e) => e.watch_status === 'watched').length,
          p1: eps.length
        })
      : formatPosition(v.duration_sec || eps[0]?.duration_sec || 0),
    v.resolution,
    v.rating > 0 ? tr('{p0} 分', { p0: v.rating }) : '',
    props.presentCount ? tr('{p0} 个本地文件', { p0: props.presentCount }) : ''
  ]
    .filter(Boolean)
    .join(' · ')
})
const tags = computed(() => [...new Set([...props.item.tags, ...props.item.hanime_tags])])
const videoStore = useVideoStore()
const tagSuggestions = computed(() => (videoStore.counts.scoped_tags || []).map((t) => t.name))
const expanded = ref(false),
  overflow = ref(false),
  tagBox = ref<HTMLElement>(),
  tagsDraft = ref<string[]>([]),
  editingTags = ref(false)
let observer: ResizeObserver | undefined
function measure() {
  const el = tagBox.value
  if (el) overflow.value = el.scrollHeight > 54
}
watch(
  tagBox,
  (el) => {
    observer?.disconnect()
    if (el) {
      observer = new ResizeObserver(measure)
      observer.observe(el)
      measure()
    }
  },
  { flush: 'post' }
)
watch(tags, measure, { flush: 'post' })
onBeforeUnmount(() => observer?.disconnect())
function editTags() {
  tagsDraft.value = [...props.item.tags]
  editingTags.value = true
}
async function submitTags() {
  if ((await props.saveTags([...tagsDraft.value])) !== null) editingTags.value = false
}
</script>
<template>
  <section class="hero">
    <div class="hero__cover" :class="{ wide: wide || (!!image && image === fallback) }">
      <img
        v-if="image"
        :src="image"
        :alt="title"
        @error="handlePosterError"
        @load="
          wide =
            ($event.target as HTMLImageElement).naturalWidth >
            ($event.target as HTMLImageElement).naturalHeight
        "
      />
      <Clapperboard v-else :size="38" :stroke-width="1.25" />
      <div class="art-tools">
        <button
          :disabled="posterBusy"
          :title="$t('查找海报')"
          :aria-label="$t('查找海报')"
          @click="emit('fetch-poster')"
        >
          <Search :size="15" />
        </button>
        <button
          :disabled="posterBusy"
          :title="$t('从本地选择海报')"
          :aria-label="$t('从本地选择海报')"
          @click="emit('pick-poster')"
        >
          <ImagePlus :size="15" />
        </button>
        <button
          v-if="art"
          :disabled="posterBusy"
          :title="$t('从单集选择海报')"
          :aria-label="$t('从单集选择海报')"
          @click="emit('episode-artwork')"
        >
          <Images :size="15" />
        </button>
        <button
          v-if="item.poster_path"
          :disabled="posterBusy"
          :title="$t('移除海报')"
          :aria-label="$t('移除海报')"
          @click="emit('clear-poster')"
        >
          <Trash2 :size="15" />
        </button>
      </div>
    </div>
    <div class="hero__text">
      <div class="title-row">
        <input
          v-if="renaming"
          ref="titleInput"
          v-model="draft"
          class="input"
          :aria-label="$t('编辑标题')"
          maxlength="300"
          @keydown.enter.prevent="!$event.isComposing && finishTitle()"
          @keydown.esc.stop="renaming = false"
          @blur="finishTitle"
        />
        <template v-else
          ><h1>{{ title }}</h1>
          <button :title="$t('编辑标题')" :aria-label="$t('编辑标题')" @click="editTitle">
            <Pencil :size="15" /></button
        ></template>
      </div>
      <p v-if="item.name_en && item.name_en !== title" class="original">{{ item.name_en }}</p>
      <div class="meta">
        <span v-if="metadata">{{ metadata }}</span>
        <button
          v-if="sourceName && sourceUrl"
          :title="$t('打开来源页')"
          :aria-label="$t('打开来源页')"
          @click="emit('open-url', sourceUrl)"
        >
          {{ $t('来自：') }}{{ sourceName }} <ExternalLink :size="12" />
        </button>
        <span v-else-if="sourceName">{{ $t('来自：') }}{{ sourceName }}</span>
        <button
          v-if="tmdbUrl"
          :title="$t('打开 TMDB 页面')"
          :aria-label="$t('打开 TMDB 页面')"
          @click="emit('open-url', tmdbUrl)"
        >
          TMDB <ExternalLink :size="12" />
        </button>
        <button
          v-if="doubanUrl"
          :title="$t('打开豆瓣页面')"
          :aria-label="$t('打开豆瓣页面')"
          @click="emit('open-url', doubanUrl)"
        >
          {{ $t('豆瓣') }} <ExternalLink :size="12" />
        </button>
      </div>
      <div class="classification">
        <select
          :value="item.category"
          :title="$t('更改类型')"
          :aria-label="$t('类型')"
          @change="classify($event, 'category')"
        >
          <option v-for="type in types" :key="type.id" :value="type.name">{{ type.name }}</option>
        </select>
        <select
          :value="item.collection_name || ''"
          :title="$t('更改分组')"
          :aria-label="$t('分组')"
          @change="classify($event, 'collection_name')"
        >
          <option value="">{{ $t('未分组') }}</option>
          <option v-for="name in groupOptions" :key="name" :value="name">{{ name }}</option>
          <option value=":new:">{{ $t('＋ 新建分组…') }}</option>
        </select>
        <div class="states" role="group" :aria-label="$t('观看状态')">
          <button
            v-for="(label, status) in states"
            :key="status"
            :title="$t('标记为{p0}', { p0: label })"
            :aria-label="label"
            :aria-pressed="item.watch_status === status"
            @click="emit('status', status)"
          >
            {{ label }}
          </button>
        </div>
      </div>
      <div v-if="editingTags" class="tag-editor-box" @keydown.esc="editingTags = false">
        <TagEditor
          v-model="tagsDraft"
          compact
          :suggestions="tagSuggestions"
          :placeholder="$t('输入标签回车添加')"
        />
        <div class="tag-editor-box__actions">
          <button
            type="button"
            class="btn btn--primary"
            :title="$t('保存标签')"
            :aria-label="$t('保存标签')"
            @click="submitTags"
          >
            {{ $t('保存') }}
          </button>
          <button
            type="button"
            class="btn btn--ghost"
            :title="$t('取消编辑')"
            :aria-label="$t('取消编辑')"
            @click="editingTags = false"
          >
            {{ $t('取消') }}
          </button>
        </div>
      </div>
      <div v-else class="tag-area">
        <div ref="tagBox" class="tags" :class="{ expanded }">
          <TagBadge
            v-for="tag in tags"
            :key="tag"
            :label="tag"
            :aria-label="$t('按标签筛选：') + tag"
            clickable
            tone="muted"
            @click="emit('filter-tag', tag)"
          />
        </div>
        <button
          v-if="overflow"
          :title="expanded ? $t('收起') : $t('展开全部')"
          :aria-label="expanded ? $t('收起') : $t('展开全部')"
          @click="expanded = !expanded"
        >
          {{ expanded ? $t('收起') : $t('展开全部') }}
        </button>
        <button :title="$t('编辑标签')" :aria-label="$t('编辑标签')" @click="editTags">
          <Plus :size="13" />{{ $t('编辑标签') }}
        </button>
      </div>
    </div>
  </section>
</template>
<style scoped>
.hero {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: 26px;
}
.hero__cover {
  position: relative;
  width: 148px;
  aspect-ratio: 2/3;
  display: grid;
  place-items: center;
  overflow: hidden;
  background: var(--bg-card);
  color: var(--text-faint);
  box-shadow: var(--shadow-card);
  border-radius: var(--radius-card);
}
.hero__cover.wide {
  width: 268px;
  aspect-ratio: 16/10;
}
.hero__cover img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.wide img {
  object-fit: contain;
}
.art-tools,
.title-row,
.meta,
.classification,
.states,
.tags,
.tag-area,
form,
button {
  display: flex;
  align-items: center;
  gap: 8px;
}
.art-tools {
  position: absolute;
  inset: auto 0 0;
  padding: 6px 0;
  gap: 3px;
  background: var(--media-scrim);
  color: var(--media-ink);
  justify-content: center;
  opacity: 0;
  transition: opacity 0.16s;
}
.hero__cover:is(:hover, :focus-within) .art-tools {
  opacity: 1;
}
.art-tools button,
.title-row button {
  justify-content: center;
  width: 30px;
  height: 30px;
  flex: none;
  border-radius: var(--radius-btn);
}
.art-tools button:hover {
  background: var(--accent);
  color: var(--accent-ink);
}
.hero__text {
  min-width: 0;
  padding: 4px 0;
  overflow-wrap: anywhere;
}
.tag-editor-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: 540px;
}
.tag-editor-box__actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.title-row {
  min-height: 32px;
}
h1,
.title-row input {
  font-size: var(--fs-title);
  font-weight: 600;
  line-height: 1.45;
  margin: 0;
  min-width: 0;
}
.original,
.title-row button {
  color: var(--text-faint);
}
.original {
  margin: 3px 0 0;
  font-size: var(--fs-tag);
}
.meta,
.tag-area {
  flex-wrap: wrap;
  font-size: var(--fs-tag);
  color: var(--text-sub);
  margin-top: 12px;
}
.meta {
  font-variant-numeric: tabular-nums;
}
.meta button {
  padding: 4px 8px;
  background: var(--bg-card);
  border-radius: var(--radius-tag);
  gap: 5px;
}
.hero__text button:hover {
  color: var(--accent-ink, var(--accent));
}
.classification,
form {
  margin-top: 18px;
  flex-wrap: wrap;
}
.classification select {
  height: 30px;
  min-width: 94px;
  max-width: 180px;
  padding: 0 8px;
  background: var(--bg-input);
  color: var(--text-main);
  border: 1px solid var(--divider-strong);
  border-radius: var(--radius-input);
  font-size: var(--fs-tag);
}
.states {
  background: var(--bg-side);
  border-radius: var(--radius-btn);
  gap: 1px;
  padding: 2px;
}
.states button {
  padding: 0 12px;
  height: 26px;
  color: var(--text-sub);
  border-radius: var(--radius-btn);
  font-size: var(--fs-tag);
}
.states button[aria-pressed='true'] {
  background: var(--bg-elevated);
  color: var(--accent-ink, var(--accent));
  box-shadow: var(--shadow-card);
}
.tags {
  flex-wrap: wrap;
  gap: 6px;
  max-height: 54px;
  overflow: hidden;
  min-width: 0;
}
.tags.expanded {
  max-height: none;
}
.tags:empty {
  display: none;
}
.tags :deep(.tag) {
  height: 24px;
  max-width: 100%;
  overflow: hidden;
}
.tag-area > button {
  gap: 3px;
  height: 26px;
}
form input {
  flex: 1;
  min-width: 160px;
}
@container (max-width:700px) {
  .hero {
    gap: 16px;
  }
  .hero__cover.wide {
    width: 160px;
  }
  .states button {
    padding: 0 9px;
  }
}
@container (max-width:460px) {
  .hero {
    grid-template-columns: 1fr;
  }
}
@media (max-height: 720px) {
  .hero__cover:not(.wide) {
    width: 136px;
  }
  .classification,
  .meta,
  .tag-area {
    margin-top: 8px;
  }
  .hero__text {
    padding: 0;
  }
}
</style>
