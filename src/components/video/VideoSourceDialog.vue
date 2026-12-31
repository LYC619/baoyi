<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { tr } from '@/i18n'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { videoTitle, errorMessage } from '@/utils'
import type { VideoItem } from '@/types'
import type { VideoSourceCard, VideoSourceSummary } from '@/types/video-source'
const props = defineProps<{ item: VideoItem }>()
const emit = defineEmits<{ changed: []; close: [] }>()
const dialog = ref<HTMLDialogElement>(),
  sources = ref<VideoSourceSummary[]>([]),
  sid = ref(''),
  query = ref(videoTitle(props.item))
const selected = computed(() => sources.value.find((s) => s.id === sid.value))
const results = ref<VideoSourceCard[]>([]),
  busy = ref(false),
  searched = ref(false)
const { error, success } = useToast()
const api = window.baoyi.video.sources
onMounted(async () => {
  dialog.value?.showModal()
  try {
    sources.value = (await api.list()).filter((s) => s.enabled)
    sid.value =
      sources.value.find((s) =>
        props.item.category === '里番' ? s.id === 'hanime' : s.contentRating !== 'adult'
      )?.id ||
      sources.value[0]?.id ||
      ''
  } catch (cause) {
    error(errorMessage(cause))
  }
})
watch([sid, query], () => {
  results.value = []
  searched.value = false
})
const read = latestOnly(async (s: VideoSourceSummary, q: string) => {
  if (!/^https?:\/\//i.test(q)) return (await api.search(s.id, { q })).items
  const url = new URL(q)
  const allowed = [s.homeUrl, s.activeBaseUrl].some(
    (value) => value && URL.canParse(value) && new URL(value).hostname === url.hostname
  )
  if (!allowed) throw new Error(tr('链接与所选来源不符，请切换来源或用片名搜索'))
  const id =
    url.searchParams.get('v') ||
    url.searchParams.get('id') ||
    url.searchParams.get('ids') ||
    url.pathname.match(/(?:\/|-)([\w-]+?)(?:\.html?)?\/?$/)?.[1]
  if (!id) throw new Error(tr('未能读出作品编号，请用片名搜索'))
  return [await api.detail(s.id, id)]
})
async function find() {
  if (!selected.value || busy.value || !query.value.trim()) return
  busy.value = true
  try {
    const rows = await read(selected.value, query.value.trim())
    if (rows !== STALE) {
      results.value = rows
      searched.value = true
    }
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    busy.value = false
  }
}
async function bind(row: VideoSourceCard) {
  busy.value = true
  try {
    await window.baoyi.video.bindSource(props.item.id, { sourceId: sid.value, remoteId: row.id })
    success(tr('已关联来源'))
    emit('changed')
    emit('close')
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <dialog ref="dialog" :aria-label="$t('关联来源')" @cancel.prevent="!busy && emit('close')">
    <header>
      <h2>{{ $t('关联来源') }}</h2>
      <button
        class="btn btn--ghost"
        :title="$t('关闭')"
        :aria-label="$t('关闭')"
        :disabled="busy"
        @click="emit('close')"
      >
        {{ $t('关闭') }}
      </button>
    </header>
    <form @submit.prevent="find">
      <select v-model="sid" class="input" :disabled="busy" :aria-label="$t('在线来源')">
        <option v-for="s in sources" :key="s.id" :value="s.id">{{ s.name }}</option>
      </select>
      <input
        v-model="query"
        class="input"
        :disabled="busy"
        :placeholder="$t('输入片名或粘贴来源链接')"
        :aria-label="$t('输入片名或粘贴来源链接')"
      />
      <button
        class="btn btn--primary"
        :disabled="busy || !sid || !query.trim()"
        :title="$t('在所选来源中搜索')"
        :aria-label="$t('搜索')"
      >
        {{ $t('搜索') }}
      </button>
    </form>
    <p v-if="!sources.length">{{ $t('请先在设置中启用视频来源') }}</p>
    <p v-else-if="searched && !results.length">{{ $t('没有找到作品，请换个片名试试') }}</p>
    <div v-for="row in results" :key="row.id">
      <span>{{ row.title }} {{ row.year || '' }}</span
      ><button
        class="btn btn--subtle"
        :disabled="busy"
        :title="$t('关联到当前作品')"
        :aria-label="$t('关联到当前作品')"
        @click="bind(row)"
      >
        {{ $t('关联') }}
      </button>
    </div>
  </dialog>
</template>
<style scoped>
dialog {
  width: min(610px, 90vw);
  max-height: 75vh;
  margin: auto;
  background: var(--bg-elevated);
  color: var(--text-main);
  border: 1px solid var(--divider);
  border-radius: var(--radius-pop);
  padding: 20px;
  box-shadow: var(--shadow-pop);
}
dialog::backdrop {
  background: var(--overlay);
}
header,
form,
div {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
h2 {
  font-size: var(--fs-h3);
}
form {
  margin: 16px 0;
}
select {
  max-width: 32%;
}
input {
  min-width: 0;
  flex: 1;
}
div {
  padding: 10px 0;
  border-top: 1px solid var(--divider);
  overflow-wrap: anywhere;
}
button {
  flex: none;
}
</style>
