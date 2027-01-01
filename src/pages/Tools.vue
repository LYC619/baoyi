<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import {
  ArrowLeft,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  Trash2,
  Upload,
  Wrench
} from 'lucide-vue-next'
import { tr } from '@/i18n'
import { useToast } from '@/composables/useToast'
import { confirmDialog } from '@/composables/useDialog'
import { activeModule, lastNonSettingsPath, moduleTarget } from '@/composables/useModules'
import { errorMessage } from '@/utils'
import PluginRunForm from '@/components/plugins/PluginRunForm.vue'
import { formatBytes, pluginCategoryLabel, pluginIcon } from '@/components/plugins/plugin-icons'
import type { ToolPluginEnvironment, ToolPluginJob, ToolPluginManifest } from '@/types/tool-plugin'

const router = useRouter()
const { success, error, toast } = useToast()

const plugins = ref<ToolPluginManifest[]>([])
const env = ref<ToolPluginEnvironment>({ ffmpegReady: false, ffmpegPath: '', pluginsDir: '' })
const jobs = ref<ToolPluginJob[]>([])
const loading = ref(true)
const search = ref('')
const originFilter = ref<'all' | 'builtin' | 'external'>('all')
const selectedId = ref('')
const activeJobId = ref('')
let offProgress: (() => void) | null = null

const filteredPlugins = computed(() => {
  const kw = search.value.trim().toLowerCase()
  return plugins.value.filter((p) => {
    if (originFilter.value !== 'all' && p.origin !== originFilter.value) return false
    if (!kw) return true
    return [p.name, p.description, p.author, p.id, pluginCategoryLabel(p.category)].join(' ').toLowerCase().includes(kw)
  })
})

const selectedPlugin = computed(() =>
  filteredPlugins.value.find((p) => p.id === selectedId.value) ||
  plugins.value.find((p) => p.id === selectedId.value) ||
  filteredPlugins.value[0] ||
  plugins.value[0] ||
  null
)

const activeJob = computed(() => {
  if (!selectedPlugin.value) return null
  if (activeJobId.value) {
    const exact = jobs.value.find((j) => j.id === activeJobId.value && j.pluginId === selectedPlugin.value!.id)
    if (exact) return exact
  }
  return jobs.value.find((j) => j.pluginId === selectedPlugin.value!.id) || null
})

async function refresh() {
  loading.value = true
  try {
    const [listRes, jobList] = await Promise.all([window.baoyi.plugins.list(), window.baoyi.plugins.jobs()])
    plugins.value = listRes.plugins
    env.value = listRes.env
    jobs.value = jobList
    if (!selectedId.value && plugins.value.length) {
      selectedId.value = plugins.value[0].id
    }
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  void refresh()
  offProgress = window.baoyi.plugins.onProgress((incoming) => {
    const idx = jobs.value.findIndex((j) => j.id === incoming.id)
    if (idx >= 0) jobs.value.splice(idx, 1, incoming)
    else jobs.value.unshift(incoming)
  })
})
onBeforeUnmount(() => offProgress?.())

function goBack() {
  const target = lastNonSettingsPath.value
  if (target && !target.startsWith('/tools') && !target.startsWith('/settings')) {
    void router.push(target)
  } else {
    void router.push(moduleTarget(activeModule.value))
  }
}

function openPluginSettings() {
  void router.push({ name: 'settings', query: { scope: 'global', tab: 'plugins' } })
}

async function importPlugin() {
  try {
    const res = await window.baoyi.plugins.importPlugin()
    plugins.value = res.list.plugins
    env.value = res.list.env
    if (res.imported) {
      selectedId.value = res.imported.id
      success(tr('已导入外置插件「{p0}」', { p0: res.imported.name }))
    }
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function createSample() {
  try {
    const res = await window.baoyi.plugins.createSample()
    plugins.value = res.list.plugins
    env.value = res.list.env
    selectedId.value = res.plugin.id
    if (res.created) success(tr('已生成 DIY 示例插件「{p0}」，可直接试用或修改清单', { p0: res.plugin.name }))
    else toast(tr('示例插件「{p0}」已存在，已为你选中', { p0: res.plugin.name }))
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function openPluginsDir() {
  try {
    await window.baoyi.plugins.openDir()
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function toggleSelected(enabled: boolean) {
  if (!selectedPlugin.value) return
  try {
    const res = await window.baoyi.plugins.toggle(selectedPlugin.value.id, enabled)
    plugins.value = res.plugins
    env.value = res.env
    success(enabled ? tr('已启用插件「{p0}」', { p0: selectedPlugin.value.name }) : tr('已停用插件「{p0}」', { p0: selectedPlugin.value.name }))
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function removeSelected() {
  const target = selectedPlugin.value
  if (!target || target.origin !== 'external') return
  const ok = await confirmDialog({
    title: tr('删除外置插件'),
    message: tr('确定删除外置插件「{p0}」吗？仅删除插件清单目录，不会影响已处理的媒体文件。', { p0: target.name }),
    confirmText: tr('删除插件'),
    tone: 'danger'
  })
  if (!ok) return
  try {
    const res = await window.baoyi.plugins.remove(target.id)
    plugins.value = res.plugins
    env.value = res.env
    selectedId.value = plugins.value[0]?.id || ''
    success(tr('已删除外置插件「{p0}」', { p0: target.name }))
  } catch (cause) {
    error(errorMessage(cause))
  }
}

function onJobStarted(job: ToolPluginJob) {
  activeJobId.value = job.id
  const idx = jobs.value.findIndex((j) => j.id === job.id)
  if (idx >= 0) jobs.value.splice(idx, 1, job)
  else jobs.value.unshift(job)
}

async function openHistoryOutput(jobId: string, mode: 'reveal' | 'open') {
  try {
    await window.baoyi.plugins.openOutput(jobId, mode)
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function undoHistoryOutput(jobId: string) {
  try {
    const res = await window.baoyi.plugins.undoOutput(jobId)
    const idx = jobs.value.findIndex((j) => j.id === jobId)
    if (idx >= 0) jobs.value.splice(idx, 1, res.job)
    if (res.removed) success(tr('已将生成文件移入回收站，原文件保留'))
  } catch (cause) {
    error(errorMessage(cause))
  }
}
</script>

<template>
  <div class="tools-page">
    <aside class="tools-side">
      <div class="tools-side__head">
        <button type="button" class="btn btn--subtle" @click="goBack">
          <ArrowLeft :size="15" />{{ $t('返回') }}
        </button>
        <div class="tools-side__title">
          <Wrench :size="16" />
          <h1>{{ $t('本地实用工具箱') }}</h1>
        </div>
      </div>

      <label class="tools-search">
        <Search :size="14" />
        <input v-model="search" type="search" :placeholder="$t('搜索工具或插件…')" :aria-label="$t('搜索工具或插件')" />
      </label>

      <div class="tools-filter" role="group" :aria-label="$t('插件来源筛选')">
        <button type="button" :aria-pressed="originFilter === 'all'" @click="originFilter = 'all'">
          {{ $t('全部') }} ({{ plugins.length }})
        </button>
        <button type="button" :aria-pressed="originFilter === 'builtin'" @click="originFilter = 'builtin'">
          {{ $t('内置') }}
        </button>
        <button type="button" :aria-pressed="originFilter === 'external'" @click="originFilter = 'external'">
          {{ $t('DIY 外置') }}
        </button>
      </div>

      <nav class="tools-list" :aria-label="$t('可用插件列表')">
        <button
          v-for="p in filteredPlugins"
          :key="p.id"
          type="button"
          class="tools-item"
          :class="{ on: selectedPlugin?.id === p.id, disabled: !p.enabled }"
          @click="selectedId = p.id"
        >
          <span class="tools-item__icon"><component :is="pluginIcon(p.icon)" :size="16" /></span>
          <span class="tools-item__body">
            <strong>{{ p.name }}</strong>
            <small>{{ pluginCategoryLabel(p.category) }} · {{ p.origin === 'external' ? $t('外置 DIY') : $t('内置') }}</small>
          </span>
          <span v-if="!p.enabled" class="tools-badge-off">{{ $t('已停用') }}</span>
        </button>
        <p v-if="!loading && !filteredPlugins.length" class="tools-empty-nav">{{ $t('没有匹配的插件') }}</p>
      </nav>

      <div class="tools-side__foot">
        <button type="button" class="btn btn--ghost" @click="importPlugin">
          <Upload :size="14" />{{ $t('导入插件清单') }}
        </button>
        <button type="button" class="btn btn--ghost" @click="createSample">
          <Plus :size="14" />{{ $t('生成 DIY 示例（转 GIF）') }}
        </button>
        <div class="tools-side__row">
          <button type="button" class="btn btn--subtle" @click="openPluginsDir">
            <FolderOpen :size="14" />{{ $t('插件目录') }}
          </button>
          <button type="button" class="btn btn--subtle" :aria-label="$t('刷新插件列表')" @click="refresh">
            <RefreshCw :size="14" />{{ $t('刷新') }}
          </button>
        </div>
      </div>
    </aside>

    <main class="tools-main">
      <header class="tools-bar">
        <div class="tools-env">
          <span class="tools-dot" :class="{ ok: env.ffmpegReady }" />
          <span>{{ env.ffmpegReady ? $t('FFmpeg 已就绪') : $t('未检测到本机 FFmpeg') }}</span>
          <code v-if="env.ffmpegPath" class="tools-env__path" :title="env.ffmpegPath">{{ env.ffmpegPath }}</code>
        </div>
        <button type="button" class="btn btn--subtle" @click="openPluginSettings">
          <Settings :size="14" />{{ $t('插件与引擎设置') }}
        </button>
      </header>

      <div v-if="selectedPlugin" class="tools-work">
        <section class="tools-card">
          <div class="tools-card__head">
            <div class="tools-card__title">
              <span class="tools-card__icon"><component :is="pluginIcon(selectedPlugin.icon)" :size="20" /></span>
              <div>
                <h2>{{ selectedPlugin.name }}</h2>
                <p class="tools-card__meta">
                  {{ selectedPlugin.origin === 'external' ? $t('外置 DIY 插件') : $t('抱一官方内置') }}
                  · v{{ selectedPlugin.version }}
                  · {{ selectedPlugin.author }}
                </p>
              </div>
            </div>
            <div class="tools-card__ops">
              <button type="button" class="btn btn--subtle" @click="toggleSelected(!selectedPlugin.enabled)">
                {{ selectedPlugin.enabled ? $t('停用') : $t('启用') }}
              </button>
              <button v-if="selectedPlugin.origin === 'external'" type="button" class="btn btn--subtle tools-danger" @click="removeSelected">
                <Trash2 :size="14" />{{ $t('删除') }}
              </button>
            </div>
          </div>
          <p class="tools-card__desc">{{ selectedPlugin.description }}</p>

          <PluginRunForm
            :plugin="selectedPlugin"
            :ffmpeg-ready="env.ffmpegReady"
            :active-job="activeJob"
            @started="onJobStarted"
            @open-settings="openPluginSettings"
            @undo-job="void refresh()"
          />
        </section>

        <section v-if="jobs.length" class="tools-history">
          <h3><Sparkles :size="15" />{{ $t('本次会话执行记录') }}</h3>
          <ul class="tools-jobs">
            <li v-for="j in jobs" :key="j.id" class="tools-job">
              <div class="tools-job__main">
                <strong>{{ j.pluginName }}</strong>
                <span class="tools-job__state" :class="'s-' + j.status">
                  <CheckCircle2 v-if="j.status === 'completed'" :size="13" />
                  {{
                    j.status === 'running'
                      ? $t('处理中 {p0}%', { p0: j.progress })
                      : j.status === 'completed'
                        ? j.outputRemoved
                          ? $t('已撤回')
                          : $t('已完成')
                        : j.status === 'cancelled'
                          ? $t('已停止')
                          : $t('失败')
                  }}
                </span>
                <span v-if="j.outputSize" class="tools-job__size">{{ formatBytes(j.outputSize) }}</span>
              </div>
              <p class="tools-job__path" :title="j.outputPath">{{ j.outputPath }}</p>
              <div v-if="j.status === 'completed' && !j.outputRemoved" class="tools-job__ops">
                <button type="button" class="btn btn--subtle" @click="openHistoryOutput(j.id, 'reveal')">
                  <FolderOpen :size="13" />{{ $t('定位') }}
                </button>
                <button type="button" class="btn btn--subtle" @click="openHistoryOutput(j.id, 'open')">
                  <ExternalLink :size="13" />{{ $t('打开') }}
                </button>
                <button type="button" class="btn btn--subtle" @click="undoHistoryOutput(j.id)">
                  <RotateCcw :size="13" />{{ $t('撤回') }}
                </button>
              </div>
            </li>
          </ul>
        </section>
      </div>
    </main>
  </div>
</template>

<style scoped>
.tools-page {
  height: 100%;
  min-height: 0;
  display: grid;
  grid-template-columns: 264px minmax(0, 1fr);
  background: var(--page-bg);
  color: var(--text-main);
}
.tools-side {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 12px;
  border-right: 1px solid var(--divider);
  background: var(--bg-side);
  min-height: 0;
}
.tools-side__head {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tools-side__title {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 4px;
}
.tools-side__title h1 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}
.tools-search {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 9px;
  height: 32px;
  border-radius: var(--radius-input);
  border: 1px solid var(--border);
  background: var(--bg-card);
  color: var(--text-faint);
}
.tools-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--text-main);
  font-size: 12.5px;
  outline: none;
}
.tools-filter {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 3px;
  padding: 2px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--divider);
  background: var(--bg-card);
}
.tools-filter button {
  padding: 4px 4px;
  border-radius: calc(var(--radius-btn) - 2px);
  font-size: 11.5px;
  color: var(--text-sub);
  white-space: nowrap;
}
.tools-filter button[aria-pressed='true'] {
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
  font-weight: 500;
}
.tools-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tools-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  border-radius: var(--radius-card);
  border: 1px solid transparent;
  text-align: left;
  color: var(--text-main);
  transition: background var(--t-fast), border-color var(--t-fast);
}
.tools-item:hover {
  background: var(--hover-surface);
}
.tools-item.on {
  background: var(--active-surface);
  border-color: color-mix(in srgb, var(--accent) 45%, var(--divider));
}
.tools-item.disabled {
  opacity: 0.6;
}
.tools-item__icon {
  width: 30px;
  height: 30px;
  flex: none;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: var(--bg-card);
  border: 1px solid var(--divider);
  color: var(--accent-ink, var(--accent));
}
.tools-item__body {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.tools-item__body strong {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tools-item__body small {
  font-size: 11px;
  color: var(--text-faint);
}
.tools-badge-off {
  font-size: 10px;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--hover-surface);
  color: var(--text-faint);
}
.tools-empty-nav {
  margin: 16px 8px;
  font-size: 12px;
  color: var(--text-faint);
  text-align: center;
}
.tools-side__foot {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--divider);
}
.tools-side__foot .btn {
  justify-content: center;
}
.tools-side__row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.tools-main {
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}
.tools-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 24px;
  border-bottom: 1px solid var(--divider);
  background: var(--bg-side);
}
.tools-env {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text-sub);
}
.tools-dot {
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 50%;
  background: var(--warning);
}
.tools-dot.ok {
  background: var(--success);
}
.tools-env__path {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 420px;
}
.tools-work {
  padding: 20px 24px 36px;
  display: flex;
  flex-direction: column;
  gap: 20px;
  max-width: 920px;
  width: 100%;
}
.tools-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px 20px;
  border-radius: var(--radius-card);
  border: 1px solid var(--divider);
  background: var(--bg-main);
}
.tools-card__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.tools-card__title {
  display: flex;
  align-items: center;
  gap: 12px;
}
.tools-card__icon {
  width: 40px;
  height: 40px;
  border-radius: 10px;
  display: grid;
  place-items: center;
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
}
.tools-card__title h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}
.tools-card__meta {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--text-faint);
}
.tools-card__ops {
  display: flex;
  gap: 6px;
}
.tools-danger {
  color: var(--danger);
}
.tools-card__desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-sub);
}
.tools-history h3 {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 10px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-sub);
}
.tools-jobs {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tools-job {
  padding: 10px 14px;
  border-radius: var(--radius-card);
  border: 1px solid var(--divider);
  background: var(--bg-card);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tools-job__main {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
}
.tools-job__state {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  padding: 2px 7px;
  border-radius: 10px;
  background: var(--hover-surface);
  color: var(--text-sub);
}
.tools-job__state.s-completed {
  background: var(--success-bg);
  color: var(--success);
}
.tools-job__state.s-failed {
  color: var(--danger);
}
.tools-job__size {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.tools-job__path {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tools-job__ops {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
@media (max-width: 900px) {
  .tools-page {
    grid-template-columns: 220px minmax(0, 1fr);
  }
  .tools-work {
    padding: 16px;
  }
}
</style>
