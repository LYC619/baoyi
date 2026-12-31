<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { X } from 'lucide-vue-next'
import TagEditor from '@/components/ui/TagEditor.vue'
import { useVideoTypes } from '@/composables/useVideoTypes'
import { useSettingsStore } from '@/stores/settings'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { tr } from '@/i18n'
import { errorMessage } from '@/utils'

export interface CollectDialogChoice {
  quality?: string
  root?: string
  episodeIds?: string[]
  category: string
  collectionName: string
  tags: string[]
}

const props = withDefaults(
  defineProps<{
    episodes?: Array<{id:string;title:string;local?:boolean}>
    selectedEpisodeIds?: string[]
    sourceId?: string
    itemId?: string
    mode: 'collect' | 'download'
    titles: string[]
    defaultCategory?: string
    defaultCollection?: string
    defaultTags?: string[]
    singleStream?: boolean
    busy?: boolean
    error?: string
  }>(),
  { defaultCategory: '其他', defaultCollection: '', defaultTags: () => [], singleStream: false, busy: false, error: '' }
)

const emit = defineEmits<{
  close: []
  confirm: [choice: CollectDialogChoice]
}>()

const dialog = ref<HTMLDialogElement | null>(null)
const settings = useSettingsStore()
const {types:categories} = useVideoTypes({excludeAudio:true})
const quality = ref(settings.settings.video_download_quality || '')
const root = ref(settings.settings.video_download_root || '')
const episodeIds = ref([...(props.selectedEpisodeIds || props.episodes?.map(episode=>episode.id) || [])])
const qualities = ref<string[]>([])
const qualityError = ref('')
const isResolutionLike = (label: string) =>
  /(?:2160|1440|1080|720|480|360|240)p?\b|4k|2k|超清|高清|标清|蓝光|原画/i.test(label)
const isSingleDefaultStream = computed(
  () =>
    props.singleStream ||
    (qualities.value.length === 1 &&
      (/^(?:默认画质|原始流|在线片源|默认|default|auto)$/i.test(qualities.value[0].trim()) ||
        !isResolutionLike(qualities.value[0])))
)
const qualityFieldLabel = computed(() => {
  if (!qualities.value.length) return tr('清晰度 / 播放线路')
  const hasRes = qualities.value.some(isResolutionLike)
  const hasLine = qualities.value.some((q) => !isResolutionLike(q))
  if (hasRes && !hasLine) return tr('清晰度偏好')
  if (hasLine && !hasRes) return tr('播放线路')
  return tr('清晰度 / 播放线路')
})
const readQualities = latestOnly(async (ep?: string) => {
  if (props.mode !== 'download' || !props.sourceId || !props.itemId || (!ep && props.episodes?.length)) return []
  const info = await window.baoyi.video.sources.playback(props.sourceId, props.itemId, ep)
  return [...new Set(info.qualities.map(row => row.label).filter(Boolean))]
})
watch(() => episodeIds.value[0], async ep => {
  qualities.value = []
  qualityError.value = ''
  try {
    const result = await readQualities(ep)
    if (result !== STALE) qualities.value = result
  } catch (cause) { qualityError.value = errorMessage(cause) }
}, { immediate: true })
async function pickRoot() { try { const selected = await window.baoyi.video.pickDirectories(); if(selected[0]) root.value=selected[0] } catch(cause) { useToast().error(errorMessage(cause)) } }
const category = ref(props.defaultCategory || '其他')
watch(categories, rows => {
  if (!rows.length || rows.some(row => row.name === category.value)) return
  category.value = rows.find(row => row.name === '其他')?.name ?? rows[0].name
}, { immediate: true })
const collectionName = ref(props.defaultCollection || '')
const selectedTags = ref<string[]>([...new Set((props.defaultTags || []).filter(Boolean))])

const counts = ref<Awaited<ReturnType<typeof window.baoyi.video.counts>> | null>(null)
const readCounts = latestOnly((category:string) => window.baoyi.video.counts({category}))
watch(() => categories.value.find(row => row.name === category.value)?.name, async value => {
  counts.value = null
  if (!value) return
  try {
    const result = await readCounts(value)
    if (result !== STALE) counts.value = result
  } catch (cause) { useToast().error(errorMessage(cause)) }
}, { immediate: true })
const existingCollections = computed(() => (counts.value?.scoped_collections || []).map(row=>row.name).filter(Boolean))
const suggestedTags = computed(() => (counts.value?.scoped_tags || []).slice(0,24).map(row=>row.name))
const parsedTags = computed(() => selectedTags.value.slice(0, 30))

function toggleSuggestedTag(tag: string): void {
  const current = new Set(selectedTags.value)
  if (current.has(tag)) current.delete(tag)
  else current.add(tag)
  selectedTags.value = [...current]
}

function submit(): void {
  if (!categories.value.some(row=>row.name===category.value) || props.busy || props.mode === 'download' && props.episodes?.length && !episodeIds.value.length) return
  emit('confirm', {
    quality: quality.value.trim(), root: root.value || undefined, episodeIds: props.episodes?.length ? [...episodeIds.value] : undefined,
    category: category.value.trim() || '其他',
    collectionName: collectionName.value.trim(),
    tags: parsedTags.value
  })
}

onMounted(async () => {
  dialog.value?.showModal()

})
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="collect-dialog"
      :aria-label="mode === 'download' ? $t('下载到本地') : $t('加入影视库')"
      @cancel.prevent="!busy && emit('close')"
    >
      <header class="collect-dialog__head">
        <div>
          <h2>{{ mode === 'download' ? $t('下载到本地') : $t('加入影视库') }}</h2>
          <p class="collect-dialog__sub">
            {{
              titles.length === 1
                ? titles[0]
                : $t('已选择 {p0} 部作品', { p0: titles.length })
            }}
          </p>
        </div>
        <button class="btn btn--ghost" type="button" :disabled="busy" :title="$t('关闭')" :aria-label="$t('关闭')" @click="emit('close')">
          <X :size="18" />
        </button>
      </header>

      <form class="collect-dialog__form" @submit.prevent="submit">
        <div class="collect-dialog__fields">
        <label class="collect-dialog__field">
          <span>{{ $t('目标类型') }}</span>
          <select v-model="category" class="input" :disabled="busy">
            <option v-for="c in categories" :key="c.id" :value="c.name">{{ c.name }}</option>
            <option v-if="!categories.length" value="其他">{{ $t('其他') }}</option>
          </select>
        </label>

        <label class="collect-dialog__field">
          <span>{{ $t('分组（可选）') }}</span>
          <input
            v-model="collectionName"
            class="input"
            type="text"
            list="baoyi-video-collections"
            maxlength="80"
            :disabled="busy"
            :placeholder="$t('例如：追更清单、经典重看')"
          />
          <datalist id="baoyi-video-collections">
            <option v-for="name in existingCollections" :key="name" :value="name" />
          </datalist>
        </label>

        <div class="collect-dialog__field">
          <span>{{ $t('标签（可选）') }}</span>
          <TagEditor
            v-model="selectedTags"
            compact
            :disabled="busy"
            :suggestions="suggestedTags"
            :placeholder="$t('输入标签回车添加')"
          />
        </div>

        <div v-if="suggestedTags.length" class="collect-dialog__chips">
          <button
            v-for="tag in suggestedTags.slice(0, 12)"
            :key="tag"
            type="button"
            class="collect-dialog__chip"
            :title="$t('切换标签：') + tag" :aria-label="$t('切换标签：') + tag" :aria-pressed="parsedTags.includes(tag)"
            :class="{ active: parsedTags.includes(tag) }"
            :disabled="busy"
            @click="toggleSuggestedTag(tag)"
          >
            #{{ tag }}
          </button>
        </div>

        <template v-if="mode==='download'">
          <label class="collect-dialog__field">
            <span>{{ qualityFieldLabel }}</span>
            <p v-if="isSingleDefaultStream" class="collect-dialog__single">
              {{ $t('源站仅提供单一原画流（无多档可选）') }}
              <small v-if="qualities[0] && !/^默认画质$/i.test(qualities[0])">· {{ qualities[0] }}</small>
            </p>
            <select v-else-if="qualities.length" v-model="quality" class="input" :disabled="busy">
              <option value="">{{ $t('自动选择') }}</option>
              <option v-if="quality && !qualities.includes(quality)" :value="quality">{{ quality }}</option>
              <option v-for="label in qualities" :key="label" :value="label">{{ label }}</option>
            </select>
            <input v-else v-model="quality" class="input" maxlength="256" :disabled="busy" :placeholder="$t('自动选择')" />
          </label>
          <p v-if="qualityError" class="collect-dialog__error" role="status">{{ qualityError }}</p>
          <div class="collect-dialog__field collect-dialog__root"><span>{{ $t('保存位置') }}</span><span>{{ root || $t('系统下载目录') }}</span><button type="button" class="btn btn--ghost" :title="$t('选择目录')" :aria-label="$t('选择目录')" :disabled="busy" @click="pickRoot">{{ $t('选择目录') }}</button></div>
          <fieldset v-if="episodes?.length" class="collect-dialog__episodes" :disabled="busy">
            <legend>{{ $t('选择下载的集数') }}</legend>
            <div class="collect-dialog__actions">
              <span>{{ $t('已选 {p0} / {p1}', {p0:episodeIds.length,p1:episodes.length}) }}</span>
              <button type="button" class="btn btn--ghost" :title="$t('全选')" :aria-label="$t('全选')" @click="episodeIds=episodes.map(episode=>episode.id)">{{ $t('全选') }}</button>
              <button type="button" class="btn btn--ghost" :title="$t('全不选')" :aria-label="$t('全不选')" @click="episodeIds=[]">{{ $t('全不选') }}</button>
            </div>
            <div class="collect-dialog__list">
              <label v-for="episode in episodes" :key="episode.id">
                <input v-model="episodeIds" type="checkbox" :value="episode.id"/><span>{{ episode.title }}<template v-if="episode.local!==undefined"> · {{episode.local?$t('已下载'):$t('待下载')}}</template></span>
              </label>
            </div>
          </fieldset>
        </template>
        <p v-if="error" class="collect-dialog__error" role="alert">{{ error }}</p>
        </div>

        <footer class="collect-dialog__foot">
          <button class="btn btn--ghost" type="button" :disabled="busy" :title="$t('取消')" :aria-label="$t('取消')" @click="emit('close')">
            {{ $t('取消') }}
          </button>
          <button class="btn btn--primary" type="submit" :title="mode==='download'?$t('开始下载并入库'):$t('确认加入影视库')" :aria-label="mode==='download'?$t('开始下载并入库'):$t('确认加入影视库')" :disabled="busy || !categories.some(row=>row.name===category) || mode === 'download' && !!episodes?.length && !episodeIds.length">
            {{
              busy
                ? $t('正在处理…')
                : mode === 'download'
                  ? $t('开始下载并入库')
                  : $t('确认加入影视库')
            }}
          </button>
        </footer>
      </form>
    </dialog>
  </Teleport>
</template>

<style scoped>
.collect-dialog {
  width: min(500px, 92vw);
  max-height: 90vh;
  box-sizing: border-box;
  overflow: hidden;
  margin: auto;
  padding: 22px;
  border: 1px solid var(--card-border);
  border-radius: 12px;
  background: var(--bg-card);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
}
.collect-dialog[open] { display: flex; flex-direction: column; }
.collect-dialog__head > div { min-width: 0; }
.collect-dialog__single { margin: 0; padding: 8px 10px; border-radius: var(--radius-input); border: 1px solid var(--divider); background: var(--bg-main); color: var(--text-sub); font-size: var(--fs-tag); }
.collect-dialog__single small { color: var(--text-faint); margin-left: 4px; }
.collect-dialog__sub { max-height: 10vh; overflow: auto; }
.collect-dialog__episodes { min-width: 0; border: none; margin: 0; padding: 0; font-size: var(--fs-tag); }
.collect-dialog__episodes legend { padding: 0; color: var(--text-sub); }
.collect-dialog__actions { display: flex; align-items: center; gap: 8px; }
.collect-dialog__actions span { margin-right: auto; color: var(--text-sub); }
.collect-dialog__list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(175px, 100%), 1fr));
  max-height: min(220px, 24vh);
  overflow: auto;
  overscroll-behavior: contain;
  border-block: 1px solid var(--divider);
}
.collect-dialog__list label { display: flex; align-items: center; gap: 8px; padding: 7px; cursor: pointer; }
.collect-dialog__list label:hover { background: var(--hover-surface); }
.collect-dialog__list input { flex: none; accent-color: var(--accent); }
.collect-dialog::backdrop {
  background: var(--overlay);
}
.collect-dialog__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
}
.collect-dialog__head h2 {
  margin: 0;
  font-size: 18px;
}
.collect-dialog__sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-sub);
  overflow-wrap: anywhere;
}
.collect-dialog__form {
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.collect-dialog__fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-auto-rows: max-content;
  min-height: 0;
  overflow: auto;
  overflow-wrap: anywhere;
  gap: 12px;
}
.collect-dialog__field {
  display: grid;
  gap: 6px;
  font-size: 12px;
  color: var(--text-sub);
}
.collect-dialog__root { grid-template-columns: minmax(0, 1fr) auto; align-items: center; }
.collect-dialog__root button { grid-column: 2; grid-row: 1 / 3; }
.collect-dialog__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.collect-dialog__chip {
  padding: 4px 9px;
  border: 1px solid var(--card-border);
  border-radius: 999px;
  background: var(--bg-main);
  color: var(--text-sub);
  font-size: 12px;
  cursor: pointer;
}
.collect-dialog__chip.active {
  border-color: var(--accent-ink);
  color: var(--accent-ink);
}
.collect-dialog__error {
  margin: 0;
  color: var(--danger);
  font-size: 12px;
  line-height: 1.6;
}
.collect-dialog__foot {
  flex: none;
  padding-top: 8px;
  background: var(--bg-card);
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 6px;
}
</style>
