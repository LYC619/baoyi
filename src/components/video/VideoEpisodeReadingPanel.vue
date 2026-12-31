<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Pencil, RefreshCw, ImagePlus } from 'lucide-vue-next'
import { tr } from '@/i18n'
import { videoEpisodeLabel } from '@/utils/video-content'
import { posterUrl } from '@/utils'
import EditableField from '@/components/ui/EditableField.vue'
import type { VideoWorkContent } from '@/types/video-workflow'
import type { Episode, VideoItem } from '@/types'
const props = defineProps<{
  mode: 'notes' | 'description'
  item: VideoItem
  episodes: VideoWorkContent[]
  selectedEpisodeId: string
  busy: boolean
  bound: boolean
  saveWork: (patch: Partial<VideoItem>) => Promise<VideoItem | null>
  saveEpisode: (patch: Partial<Episode>, id: string) => Promise<Episode | null>
}>()
const emit = defineEmits<{
  'update:selectedEpisodeId': [string]
  scrape: []
  artwork: ['thumbnail' | 'poster']
}>()
const current = computed(() =>
  props.episodes.length > 1
    ? props.episodes.find((e) => e.id === props.selectedEpisodeId)
    : undefined
)
const editingText = ref(false)
watch(
  () => current.value?.id,
  () => (editingText.value = false)
)
const label = computed(() => (props.mode === 'notes' ? tr('笔记') : tr('简介')))
const text = computed(() => (current.value || props.item)[props.mode] || '')
const artworkCandidates = computed(() => {
  if (props.mode !== 'description' || !current.value) return []
  const version = props.item.updated_at || 0
  // 与单集卡片保持同一优先级（优先单集预览图 thumbnail_path，其次 poster_path），确保点击「选择单集预览图」后立刻生效，裂图时自动回退下一张
  const rawList = [current.value.thumbnail_path, current.value.poster_path].filter((p): p is string => Boolean(p && p.trim()))
  return [...new Set(rawList)].map(raw => posterUrl(raw, version)).filter(Boolean)
})
const artworkIndex = ref(0)
watch(() => artworkCandidates.value.join('|'), () => { artworkIndex.value = 0 })
const episodeArtworkUrl = computed(() => artworkCandidates.value[artworkIndex.value] || '')
function onArtworkError() {
  artworkIndex.value++
}
function saver(field: 'description' | 'notes' | 'title', id?: string) {
  return async (value: string) => {
    if (id) return (await props.saveEpisode({ [field]: value }, id))?.[field] ?? null
    if (field !== 'title') return (await props.saveWork({ [field]: value }))?.[field] ?? null
    return null
  }
}
</script>
<template>
  <section
    :id="'video-panel-' + mode"
    role="tabpanel"
    :aria-labelledby="'video-tab-' + mode"
    class="episode-reading"
  >
    <div class="episode-reading__head">
      <h2>{{ current ? videoEpisodeLabel(current, item.category === '里番') : label }}</h2>
      <select
        v-if="episodes.length > 1"
        :aria-label="$t('选择分集')"
        :title="$t('切换作品与单集')"
        :value="selectedEpisodeId"
        @change="emit('update:selectedEpisodeId', ($event.target as HTMLSelectElement).value)"
      >
        <option value="">{{ $t('整部作品') }}</option>
        <option v-for="ep in episodes" :key="ep.id" :value="ep.id">
          {{ videoEpisodeLabel(ep, item.category === '里番') }} · {{ ep.title }}
        </option>
      </select>
      <template v-if="mode === 'description'">
        <button
          v-if="bound"
          :disabled="busy"
          class="btn btn--ghost"
          :title="current ? $t('刷新单集资料') : $t('刷新作品资料')"
          :aria-label="current ? $t('刷新单集资料') : $t('刷新作品资料')"
          @click="emit('scrape')"
        >
          <RefreshCw :size="14" />
        </button>
        <button
          v-if="current"
          class="btn btn--ghost"
          :title="$t('选择单集预览图')"
          :aria-label="$t('选择单集预览图')"
          @click="emit('artwork', 'thumbnail')"
        >
          <ImagePlus :size="14" />
        </button>
        <button
          class="btn btn--ghost"
          :title="editingText ? $t('完成编辑') : $t('编辑简介')"
          :aria-label="editingText ? $t('完成编辑') : $t('编辑简介')"
          @click="editingText = !editingText"
        >
          <Pencil :size="14" />{{ editingText ? $t('完成') : $t('编辑简介') }}
        </button>
      </template>
    </div>
    <div :key="current?.id || item.id" class="reading-body" :class="{ 'reading-body--with-art': Boolean(episodeArtworkUrl) }">
      <figure v-if="episodeArtworkUrl" class="reading-art">
        <img :src="episodeArtworkUrl" :alt="current?.title || label" loading="lazy" @error="onArtworkError" />
      </figure>
      <div class="reading-body__text">
        <template v-if="current && mode === 'description'"
          ><EditableField
            v-if="editingText"
            :label="$t('单集标题')"
            :model-value="current.title"
            :save="saver('title', current.id)"
          /><strong v-else>{{ current.title }}</strong></template
        >
        <EditableField
          v-if="editingText || mode === 'notes'"
          multiline
          :label="label"
          :placeholder="mode === 'notes' ? $t('写下观影笔记…') : $t('填写简介')"
          :model-value="text"
          :save="saver(mode, current?.id)"
        />
        <p v-else>
          {{
            text ||
            (current || item).original_description ||
            (!current && item.summary) ||
            $t('暂无简介')
          }}
        </p>
      </div>
    </div>
  </section>
</template>
<style scoped>
.episode-reading__head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
h2 {
  font-size: var(--fs-h3);
  font-weight: 500;
  margin-right: 6px;
}
select {
  max-width: min(100%, 340px);
  height: 30px;
  background: var(--bg-input);
  color: var(--text-main);
  border-radius: var(--radius-input);
  border: 1px solid var(--divider-strong);
}
.reading-body {
  max-width: 860px;
  line-height: 1.9;
  overflow-wrap: anywhere;
}
.reading-body--with-art {
  display: grid;
  grid-template-columns: minmax(150px, 210px) minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}
.reading-art {
  margin: 0;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--card-border);
  background: var(--bg-card);
}
.reading-art img {
  display: block;
  width: 100%;
  height: auto;
  max-height: 280px;
  object-fit: cover;
}
.reading-body__text {
  min-width: 0;
}
@media (max-width: 640px) {
  .reading-body--with-art {
    grid-template-columns: 1fr;
  }
}
.reading-body p {
  white-space: pre-wrap;
  color: var(--text-sub);
}
.reading-body :deep(textarea) {
  min-height: 180px;
  width: 100%;
}
</style>
