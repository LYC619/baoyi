<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import BaseDialog from '@/components/ui/BaseDialog.vue'
import PluginRunForm, { type EpisodeFileOption } from './PluginRunForm.vue'
import { pluginIcon } from './plugin-icons'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import type { ToolPluginJob, ToolPluginManifest } from '@/types/tool-plugin'

defineProps<{
  title?: string
  episodes: EpisodeFileOption[]
}>()

const emit = defineEmits<{ close: [] }>()
const router = useRouter()
const { error } = useToast()

const plugins = ref<ToolPluginManifest[]>([])
const ffmpegReady = ref(false)
const selectedId = ref('')
const activeJob = ref<ToolPluginJob | null>(null)
const loading = ref(true)
let offProgress: (() => void) | null = null

const compatiblePlugins = computed(() =>
  plugins.value.filter((p) => p.enabled && (!p.input.kinds?.length || p.input.kinds.includes('video')))
)
const activePlugin = computed(() => compatiblePlugins.value.find((p) => p.id === selectedId.value) || compatiblePlugins.value[0] || null)

async function load() {
  loading.value = true
  try {
    const res = await window.baoyi.plugins.list()
    plugins.value = res.plugins
    ffmpegReady.value = res.env.ffmpegReady
    if (!selectedId.value && compatiblePlugins.value.length) {
      selectedId.value = compatiblePlugins.value[0].id
    }
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  void load()
  offProgress = window.baoyi.plugins.onProgress((job) => {
    if (activeJob.value && job.id === activeJob.value.id) {
      activeJob.value = job
    }
  })
})
onBeforeUnmount(() => offProgress?.())

function goSettings() {
  emit('close')
  void router.push({ name: 'settings', query: { scope: 'global', tab: 'plugins' } })
}

function onUndoJob(jobId: string) {
  if (activeJob.value && activeJob.value.id === jobId) {
    activeJob.value = { ...activeJob.value, outputRemoved: true }
  }
}
</script>

<template>
  <BaseDialog :title="title || $t('本地实用工具')" width="680px" @close="emit('close')">
    <div v-if="loading" class="prd-empty">{{ $t('正在加载可用工具插件…') }}</div>
    <div v-else-if="!compatiblePlugins.length" class="prd-empty">
      <p>{{ $t('当前没有已启用的视频工具插件。') }}</p>
      <button type="button" class="btn btn--primary" @click="goSettings">{{ $t('去插件设置开启') }}</button>
    </div>
    <div v-else class="prd">
      <div class="prd-tabs" role="tablist" :aria-label="$t('选择实用工具')">
        <button
          v-for="p in compatiblePlugins"
          :key="p.id"
          type="button"
          role="tab"
          class="prd-tab"
          :class="{ on: activePlugin?.id === p.id }"
          :aria-selected="activePlugin?.id === p.id"
          @click="selectedId = p.id"
        >
          <component :is="pluginIcon(p.icon)" :size="14" />
          <span>{{ p.name }}</span>
          <small v-if="p.origin === 'external'" class="prd-diy">DIY</small>
        </button>
      </div>

      <p v-if="activePlugin" class="prd-desc">{{ activePlugin.description }}</p>

      <PluginRunForm
        v-if="activePlugin"
        :plugin="activePlugin"
        :ffmpeg-ready="ffmpegReady"
        :episode-options="episodes"
        :initial-input-path="episodes[0]?.path"
        :active-job="activeJob"
        @started="activeJob = $event"
        @open-settings="goSettings"
        @undo-job="onUndoJob"
      />
    </div>
  </BaseDialog>
</template>

<style scoped>
.prd {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.prd-empty {
  padding: 24px 0;
  text-align: center;
  color: var(--text-sub);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}
.prd-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.prd-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--divider);
  background: var(--bg-card);
  color: var(--text-sub);
  font-size: 12.5px;
  cursor: pointer;
}
.prd-tab:hover {
  color: var(--text-main);
  border-color: var(--border);
}
.prd-tab.on {
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
  border-color: var(--accent);
  font-weight: 500;
}
.prd-diy {
  font-size: 10px;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--hover-surface);
}
.prd-desc {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-sub);
}
</style>
