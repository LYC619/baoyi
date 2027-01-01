<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  FileUp,
  FolderOpen,
  Play,
  RotateCcw,
  Square,
  X
} from 'lucide-vue-next'
import { tr } from '@/i18n'
import { useToast } from '@/composables/useToast'
import { useFileDrop } from '@/composables/useFileDrop'
import { errorMessage } from '@/utils'
import type { ToolPluginJob, ToolPluginManifest, ToolPluginParamDef } from '@/types/tool-plugin'
import { formatBytes } from './plugin-icons'

export interface EpisodeFileOption {
  label: string
  path: string
}

const props = defineProps<{
  plugin: ToolPluginManifest
  ffmpegReady: boolean
  initialInputPath?: string
  episodeOptions?: EpisodeFileOption[]
  activeJob?: ToolPluginJob | null
}>()

const emit = defineEmits<{
  started: [job: ToolPluginJob]
  openSettings: []
  undoJob: [jobId: string]
}>()

const { error, success } = useToast()
const inputPath = ref(props.initialInputPath || props.episodeOptions?.[0]?.path || '')
const outputDir = ref('')
const submitting = ref(false)
const paramValues = reactive<Record<string, string | number | boolean>>({})

function resetParams(plugin: ToolPluginManifest) {
  for (const key of Object.keys(paramValues)) delete paramValues[key]
  for (const def of plugin.params) {
    paramValues[def.key] = def.default
  }
}

watch(
  () => props.plugin.id,
  () => {
    resetParams(props.plugin)
  },
  { immediate: true }
)

watch(
  () => props.initialInputPath,
  (val) => {
    if (val) inputPath.value = val
  }
)

const visibleParams = computed(() =>
  props.plugin.params.filter((def) => {
    if (!def.showWhen) return true
    return paramValues[def.showWhen.key] === def.showWhen.equals
  })
)

const isRunning = computed(() => props.activeJob?.status === 'running')

const { dragging, dropHandlers } = useFileDrop(
  (paths) => {
    if (!paths.length || isRunning.value) return
    inputPath.value = paths[0]
  },
  { disabled: () => isRunning.value }
)

const outputPreviewName = computed(() => {
  if (!inputPath.value) return props.plugin.output.template
  const base = inputPath.value.split(/[\\/]/).pop() || ''
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  return props.plugin.output.template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (_m, token: string) => {
    if (token === 'stem') return stem
    if (props.plugin.id === 'builtin.video-add-subtitle' && token === 'container' && paramValues.mode === 'hard') {
      return 'mp4'
    }
    if (token.startsWith('param.')) return String(paramValues[token.slice(6)] ?? '')
    return String(paramValues[token] ?? '')
  })
})

const sizeDeltaText = computed(() => {
  const job = props.activeJob
  if (!job || job.status !== 'completed' || !job.inputSize || !job.outputSize) return ''
  const savedPct = Math.round(((job.inputSize - job.outputSize) / job.inputSize) * 100)
  if (savedPct > 0) {
    return tr('{p0} → {p1}（节省 {p2}%）', {
      p0: formatBytes(job.inputSize),
      p1: formatBytes(job.outputSize),
      p2: savedPct
    })
  }
  return tr('{p0} → {p1}', {
    p0: formatBytes(job.inputSize),
    p1: formatBytes(job.outputSize)
  })
})

async function pickInput() {
  try {
    const picked = await window.baoyi.plugins.pickFile({
      title: props.plugin.input.label,
      accept: props.plugin.input.accept
    })
    if (picked) inputPath.value = picked
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function pickParamFile(def: ToolPluginParamDef) {
  try {
    const picked = await window.baoyi.plugins.pickFile({
      title: def.label,
      accept: def.accept
    })
    if (picked) paramValues[def.key] = picked
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function pickOutputDir() {
  try {
    const picked = await window.baoyi.plugins.pickFile({
      title: tr('选择输出文件夹'),
      directory: true
    })
    if (picked) outputDir.value = picked
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function runPlugin() {
  if (submitting.value || isRunning.value) return
  if (!inputPath.value.trim()) {
    error(tr('请先选择需要处理的本地文件'))
    return
  }
  submitting.value = true
  try {
    const params: Record<string, string | number | boolean> = {}
    for (const def of props.plugin.params) {
      params[def.key] = paramValues[def.key]
    }
    const { job } = await window.baoyi.plugins.run({
      pluginId: props.plugin.id,
      inputPath: inputPath.value.trim(),
      ...(outputDir.value.trim() ? { outputDir: outputDir.value.trim() } : {}),
      params
    })
    emit('started', job)
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    submitting.value = false
  }
}

async function cancelJob() {
  if (!props.activeJob) return
  try {
    await window.baoyi.plugins.cancel(props.activeJob.id)
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function openOut(mode: 'reveal' | 'open') {
  if (!props.activeJob) return
  try {
    await window.baoyi.plugins.openOutput(props.activeJob.id, mode)
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function undoOut() {
  if (!props.activeJob) return
  try {
    const res = await window.baoyi.plugins.undoOutput(props.activeJob.id)
    if (res.removed) success(tr('已将本次生成的文件移入回收站，原文件完好保留'))
    emit('undoJob', props.activeJob.id)
  } catch (cause) {
    error(errorMessage(cause))
  }
}
</script>

<template>
  <div class="prf" v-on="dropHandlers">
    <div v-if="!ffmpegReady" class="prf-alert" role="alert">
      <AlertCircle :size="16" />
      <div class="prf-alert__body">
        <strong>{{ $t('未检测到本机 FFmpeg') }}</strong>
        <span>{{ $t('本地媒体工具需要本机 FFmpeg 执行，配置一次即可供全部媒体插件复用。') }}</span>
      </div>
      <button type="button" class="btn btn--primary" @click="emit('openSettings')">
        {{ $t('去配置 FFmpeg') }}
      </button>
    </div>

    <div class="prf-section">
      <label class="prf-label">{{ plugin.input.label }}</label>
      <div v-if="episodeOptions && episodeOptions.length > 1" class="prf-row">
        <select v-model="inputPath" class="prf-control" :disabled="isRunning" :aria-label="$t('选择要处理的分集文件')">
          <option v-for="ep in episodeOptions" :key="ep.path" :value="ep.path">{{ ep.label }}</option>
        </select>
      </div>
      <div v-else class="prf-file-drop" :class="{ 'prf-file-drop--drag': dragging }">
        <input
          v-model="inputPath"
          type="text"
          class="prf-control prf-control--mono"
          :disabled="isRunning"
          :placeholder="$t('拖入本地文件，或点击右侧按钮选择…')"
          :aria-label="plugin.input.label"
        />
        <button type="button" class="btn btn--ghost" :disabled="isRunning" @click="pickInput">
          <FileUp :size="14" />{{ $t('选择文件') }}
        </button>
      </div>
      <p class="prf-hint">
        {{ $t('支持格式：{p0}', { p0: plugin.input.accept.join(' / ') }) }}
      </p>
    </div>

    <div v-if="visibleParams.length" class="prf-params">
      <div v-for="def in visibleParams" :key="def.key" class="prf-field">
        <label v-if="def.type !== 'boolean'" class="prf-label" :for="'prf-' + plugin.id + '-' + def.key">
          {{ def.label }}
          <span v-if="def.required" class="prf-req">*</span>
        </label>

        <select
          v-if="def.type === 'select'"
          :id="'prf-' + plugin.id + '-' + def.key"
          v-model="paramValues[def.key]"
          class="prf-control"
          :disabled="isRunning"
        >
          <option v-for="opt in def.options" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
        </select>

        <input
          v-else-if="def.type === 'number'"
          :id="'prf-' + plugin.id + '-' + def.key"
          v-model.number="paramValues[def.key]"
          type="number"
          class="prf-control"
          :min="def.min"
          :max="def.max"
          :step="def.step || 1"
          :disabled="isRunning"
        />

        <label v-else-if="def.type === 'boolean'" class="prf-check">
          <input
            v-model="paramValues[def.key]"
            type="checkbox"
            :disabled="isRunning"
          />
          <span>{{ def.label }}</span>
        </label>

        <div v-else-if="def.type === 'file'" class="prf-row">
          <input
            :id="'prf-' + plugin.id + '-' + def.key"
            v-model="paramValues[def.key]"
            type="text"
            class="prf-control prf-control--mono"
            :placeholder="def.placeholder || $t('请选择文件…')"
            :disabled="isRunning"
          />
          <button type="button" class="btn btn--ghost" :disabled="isRunning" @click="pickParamFile(def)">
            <FolderOpen :size="14" />{{ $t('浏览') }}
          </button>
        </div>

        <input
          v-else
          :id="'prf-' + plugin.id + '-' + def.key"
          v-model="paramValues[def.key]"
          type="text"
          class="prf-control"
          :placeholder="def.placeholder || ''"
          :disabled="isRunning"
        />

        <p v-if="def.description" class="prf-hint">{{ def.description }}</p>
      </div>
    </div>

    <div class="prf-section">
      <label class="prf-label">{{ $t('输出位置（留空默认保存在原文件同目录）') }}</label>
      <div class="prf-row">
        <input
          v-model="outputDir"
          type="text"
          class="prf-control prf-control--mono"
          :disabled="isRunning"
          :placeholder="$t('默认输出到原文件同目录（自动防重名，绝不覆盖原文件）')"
          :aria-label="$t('输出目录')"
        />
        <button v-if="outputDir" type="button" class="btn btn--subtle" :disabled="isRunning" :aria-label="$t('恢复默认目录')" @click="outputDir = ''">
          <X :size="14" />
        </button>
        <button type="button" class="btn btn--ghost" :disabled="isRunning" @click="pickOutputDir">
          <FolderOpen :size="14" />{{ $t('另选目录') }}
        </button>
      </div>
      <p class="prf-hint">
        {{ $t('预计输出文件：{p0}', { p0: outputPreviewName }) }}
      </p>
    </div>

    <div class="prf-actions">
      <button
        v-if="!isRunning"
        type="button"
        class="btn btn--primary"
        :disabled="submitting || !ffmpegReady || !plugin.enabled || !inputPath.trim()"
        @click="runPlugin"
      >
        <Play :size="14" />{{ submitting ? $t('正在启动…') : $t('开始执行') }}
      </button>
      <button v-else type="button" class="btn btn--danger" @click="cancelJob">
        <Square :size="13" />{{ $t('停止任务') }}
      </button>
      <span v-if="!plugin.enabled" class="prf-disabled-tip">{{ $t('该插件已停用，请先开启后再使用') }}</span>
    </div>

    <div v-if="activeJob && activeJob.pluginId === plugin.id" class="prf-status" :class="'prf-status--' + activeJob.status">
      <template v-if="activeJob.status === 'running'">
        <div class="prf-status__head">
          <strong>{{ $t('正在处理：{p0}%', { p0: activeJob.progress }) }}</strong>
          <span class="prf-meta">
            {{ activeJob.speed ? $t('速度 {p0}', { p0: activeJob.speed }) : $t('处理中…') }}
            · {{ (activeJob.elapsedMs / 1000).toFixed(1) }}s
          </span>
        </div>
        <div class="prf-bar"><i :style="{ width: `${Math.max(4, activeJob.progress)}%` }" /></div>
      </template>

      <template v-else-if="activeJob.status === 'completed'">
        <div class="prf-status__head">
          <strong class="prf-ok"><CheckCircle2 :size="15" />{{ activeJob.outputRemoved ? $t('已撤回生成文件') : $t('处理完成') }}</strong>
          <span v-if="sizeDeltaText" class="prf-meta">{{ sizeDeltaText }}</span>
        </div>
        <p class="prf-out-path" :title="activeJob.outputPath">{{ activeJob.outputPath }}</p>
        <div v-if="!activeJob.outputRemoved" class="prf-status__btns">
          <button type="button" class="btn btn--ghost" @click="openOut('reveal')">
            <FolderOpen :size="13" />{{ $t('打开所在文件夹') }}
          </button>
          <button type="button" class="btn btn--ghost" @click="openOut('open')">
            <ExternalLink :size="13" />{{ $t('打开生成文件') }}
          </button>
          <button type="button" class="btn btn--subtle" @click="undoOut">
            <RotateCcw :size="13" />{{ $t('删除生成文件（撤回）') }}
          </button>
        </div>
      </template>

      <template v-else>
        <div class="prf-status__head">
          <strong class="prf-err"><AlertCircle :size="15" />{{ activeJob.status === 'cancelled' ? $t('任务已停止') : $t('执行失败') }}</strong>
        </div>
        <p v-if="activeJob.error" class="prf-err-msg">{{ activeJob.error }}</p>
      </template>
    </div>
  </div>
</template>

<style scoped>
.prf {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.prf-alert {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border-radius: var(--radius-card);
  border: 1px solid color-mix(in srgb, var(--warning) 40%, var(--divider));
  background: color-mix(in srgb, var(--warning) 10%, var(--bg-card));
  color: var(--warning-ink, var(--warning));
}
.prf-alert__body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12.5px;
}
.prf-alert__body strong {
  color: var(--text-main);
  font-size: 13px;
}
.prf-section,
.prf-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.prf-params {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 14px 16px;
  padding: 14px;
  border-radius: var(--radius-card);
  border: 1px solid var(--divider);
  background: var(--bg-card);
}
.prf-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-main);
}
.prf-req {
  color: var(--danger);
  margin-left: 2px;
}
.prf-row,
.prf-file-drop {
  display: flex;
  align-items: center;
  gap: 8px;
}
.prf-file-drop--drag {
  outline: 2px dashed var(--accent);
  outline-offset: 4px;
  border-radius: var(--radius-input);
}
.prf-control {
  flex: 1;
  min-width: 0;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--radius-input);
  border: 1px solid var(--border);
  background: var(--bg-main);
  color: var(--text-main);
  font-size: 13px;
}
.prf-control:focus {
  outline: none;
  border-color: var(--accent);
}
.prf-control--mono {
  font-family: var(--font-mono);
  font-size: 12px;
}
.prf-check {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  font-size: 13px;
  color: var(--text-main);
  cursor: pointer;
}
.prf-check input {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
}
.prf-hint {
  margin: 0;
  font-size: 11.5px;
  color: var(--text-faint);
}
.prf-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}
.prf-disabled-tip {
  font-size: 12px;
  color: var(--warning-ink, var(--warning));
}
.prf-status {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: var(--radius-card);
  border: 1px solid var(--divider);
  background: var(--bg-card);
}
.prf-status--completed {
  border-color: color-mix(in srgb, var(--success) 40%, var(--divider));
}
.prf-status--failed {
  border-color: color-mix(in srgb, var(--danger) 40%, var(--divider));
}
.prf-status__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 13px;
}
.prf-ok,
.prf-err {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.prf-ok {
  color: var(--success);
}
.prf-err {
  color: var(--danger);
}
.prf-meta {
  font-size: 12px;
  color: var(--text-sub);
  font-variant-numeric: tabular-nums;
}
.prf-bar {
  height: 6px;
  border-radius: 99px;
  background: var(--hover-surface);
  overflow: hidden;
}
.prf-bar i {
  display: block;
  height: 100%;
  border-radius: 99px;
  background: var(--accent);
  transition: width 0.2s ease;
}
.prf-out-path {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--text-sub);
  word-break: break-all;
}
.prf-err-msg {
  margin: 0;
  font-size: 12px;
  color: var(--danger);
  white-space: pre-wrap;
  word-break: break-word;
}
.prf-status__btns {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
</style>
