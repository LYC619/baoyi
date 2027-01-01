<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { FolderOpen, Plus, RefreshCw, Trash2, Upload, Wrench } from 'lucide-vue-next'
import { tr } from '@/i18n'
import FfmpegPanel from '@/components/settings/FfmpegPanel.vue'
import { pluginCategoryLabel, pluginIcon } from '@/components/plugins/plugin-icons'
import { confirmDialog } from '@/composables/useDialog'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import type { ToolPluginEnvironment, ToolPluginManifest } from '@/types/tool-plugin'

const router = useRouter()
const { success, error, toast } = useToast()
const plugins = ref<ToolPluginManifest[]>([])
const env = ref<ToolPluginEnvironment>({ ffmpegReady: false, ffmpegPath: '', pluginsDir: '' })
const busy = ref(false)

async function refresh() {
  try {
    const res = await window.baoyi.plugins.list()
    plugins.value = res.plugins
    env.value = res.env
  } catch (cause) {
    error(errorMessage(cause))
  }
}

onMounted(() => void refresh())

async function toggle(plugin: ToolPluginManifest, enabled: boolean) {
  if (busy.value) return
  busy.value = true
  try {
    const res = await window.baoyi.plugins.toggle(plugin.id, enabled)
    plugins.value = res.plugins
    env.value = res.env
    success(enabled ? tr('已启用插件「{p0}」', { p0: plugin.name }) : tr('已停用插件「{p0}」', { p0: plugin.name }))
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    busy.value = false
  }
}

async function importPlugin() {
  try {
    const res = await window.baoyi.plugins.importPlugin()
    plugins.value = res.list.plugins
    env.value = res.list.env
    if (res.imported) success(tr('已导入外置插件「{p0}」', { p0: res.imported.name }))
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function createSample() {
  try {
    const res = await window.baoyi.plugins.createSample()
    plugins.value = res.list.plugins
    env.value = res.list.env
    if (res.created) success(tr('已在资料库插件目录生成示例插件「{p0}」', { p0: res.plugin.name }))
    else toast(tr('示例插件「{p0}」已存在', { p0: res.plugin.name }))
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function removePlugin(plugin: ToolPluginManifest) {
  const ok = await confirmDialog({
    title: tr('删除外置插件'),
    message: tr('确定删除外置插件「{p0}」吗？仅移除插件清单，不影响已处理文件。', { p0: plugin.name }),
    confirmText: tr('删除插件'),
    tone: 'danger'
  })
  if (!ok) return
  try {
    const res = await window.baoyi.plugins.remove(plugin.id)
    plugins.value = res.plugins
    env.value = res.env
    success(tr('已删除外置插件「{p0}」', { p0: plugin.name }))
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function openDir() {
  try {
    await window.baoyi.plugins.openDir()
  } catch (cause) {
    error(errorMessage(cause))
  }
}
</script>

<template>
  <section class="panel">
    <div class="sec-head">
      <h2>{{ $t('本地实用工具与 DIY 插件') }}</h2>
      <button type="button" class="btn btn--primary" @click="router.push({ name: 'tools' })">
        <Wrench :size="14" />{{ $t('打开工具箱') }}
      </button>
    </div>
    <p class="sec-desc">
      {{ $t('内置常用本地媒体处理工具，同时支持在资料库 plugins 目录中放入自定义声明式插件（plugin.json），换电脑随资料库一起带走。所有插件默认写入全新文件，绝不覆盖原始资源。') }}
    </p>
    <p v-if="env.pluginsDir" class="hint plugins-dir">
      {{ $t('插件存放目录：{p0}', { p0: env.pluginsDir }) }}
    </p>

    <div class="plugins-actions">
      <button type="button" class="btn btn--ghost" @click="importPlugin">
        <Upload :size="14" />{{ $t('导入插件清单') }}
      </button>
      <button type="button" class="btn btn--ghost" @click="createSample">
        <Plus :size="14" />{{ $t('生成 DIY 示例（视频转 GIF）') }}
      </button>
      <button type="button" class="btn btn--subtle" @click="openDir">
        <FolderOpen :size="14" />{{ $t('打开插件目录') }}
      </button>
      <button type="button" class="btn btn--subtle" @click="refresh">
        <RefreshCw :size="14" />{{ $t('重新扫描') }}
      </button>
    </div>

    <div class="plugins-grid">
      <div v-for="p in plugins" :key="p.id" class="plugin-row" :class="{ off: !p.enabled }">
        <span class="plugin-row__icon"><component :is="pluginIcon(p.icon)" :size="16" /></span>
        <div class="plugin-row__body">
          <div class="plugin-row__top">
            <strong>{{ p.name }}</strong>
            <span class="plugin-tag">{{ p.origin === 'external' ? $t('外置 DIY') : $t('内置') }}</span>
            <span class="plugin-tag">{{ pluginCategoryLabel(p.category) }}</span>
          </div>
          <p>{{ p.description }}</p>
        </div>
        <div class="plugin-row__ops">
          <label class="plugin-switch">
            <input
              type="checkbox"
              :checked="p.enabled"
              :disabled="busy"
              :aria-label="$t('启用插件 {p0}', { p0: p.name })"
              @change="toggle(p, ($event.target as HTMLInputElement).checked)"
            />
            <span>{{ p.enabled ? $t('已启用') : $t('已停用') }}</span>
          </label>
          <button
            v-if="p.origin === 'external'"
            type="button"
            class="btn btn--subtle plugin-del"
            :aria-label="$t('删除插件 {p0}', { p0: p.name })"
            @click="removePlugin(p)"
          >
            <Trash2 :size="14" />
          </button>
        </div>
      </div>
    </div>
  </section>

  <FfmpegPanel ffmpeg-only @updated="refresh" />
</template>

<style scoped src="../settings.css"></style>
<style scoped>
.plugins-dir {
  font-family: var(--font-mono);
  word-break: break-all;
}
.plugins-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}
.plugins-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.plugin-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border-radius: var(--radius-card);
  border: 1px solid var(--divider);
  background: var(--bg-card);
}
.plugin-row.off {
  opacity: 0.65;
}
.plugin-row__icon {
  width: 34px;
  height: 34px;
  flex: none;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
}
.plugin-row__body {
  min-width: 0;
  flex: 1;
}
.plugin-row__top {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.plugin-row__body p {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-sub);
}
.plugin-tag {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--hover-surface);
  color: var(--text-sub);
}
.plugin-row__ops {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.plugin-switch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  cursor: pointer;
}
.plugin-switch input {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
}
.plugin-del {
  color: var(--danger);
}
</style>
