<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { CheckSquare, KeyRound, Play, Plus, RefreshCw, Search, Settings2, Signal, Sparkles, Trash2, Upload, X } from 'lucide-vue-next'
import type {
  SubscriptionPreviewResult,
  VideoSourceContentRating,
  VideoSourceSummary
} from '@/types/video-source'
import SubscriptionPicker, { type SelectedSubscriptionSite } from './SubscriptionPicker.vue'
import { confirmDialog } from '@/composables/useDialog'
import { useToast } from '@/composables/useToast'
import { tr } from '@/i18n'
import { errorMessage, plain } from '@/utils'
import {
  loadScriptHistory,
  loadSubscriptionHistory,
  removeScriptHistory,
  removeSubscriptionHistory,
  saveScriptHistory,
  saveSubscriptionHistory,
  type LocalScriptHistoryEntry,
  type SubscriptionHistoryEntry
} from '@/utils/video-source-history'

type ManageTab = 'list' | 'smart' | 'plugin' | 'maccms' | 'tvbox' | 'crawler'

const props = withDefaults(
  defineProps<{
    initialTab?: ManageTab
  }>(),
  { initialTab: 'list' }
)

const emit = defineEmits<{
  close: []
  changed: []
  openSource: [sourceId: string]
}>()

const { success, error: toastError } = useToast()
const dialog = ref<HTMLDialogElement | null>(null)
const scriptKind=ref<'crawler'|'plugin'>('crawler')
const tab = ref<ManageTab>(props.initialTab)
const sources = ref<VideoSourceSummary[]>([])
const loading = ref(false)
const subHistory = ref<SubscriptionHistoryEntry[]>(loadSubscriptionHistory())
const scriptHistory = ref<LocalScriptHistoryEntry[]>(loadScriptHistory())
const lastSubSourceUrl = ref('')
const lastSubTotal = ref(0)
const busy = ref(false)
const feedback = ref('')
const feedbackError = ref('')

// List search & batch remove
const listQuery = ref('')
const batchMode = ref(false)
const selectedRemoveIds = ref<Set<string>>(new Set())

const filteredSources = computed(() => {
  const kw = listQuery.value.trim().toLowerCase()
  if (!kw) return sources.value
  return sources.value.filter(
    (s) =>
      s.name.toLowerCase().includes(kw) ||
      s.id.toLowerCase().includes(kw) ||
      (s.description || '').toLowerCase().includes(kw)
  )
})

const removableSources = computed(() => filteredSources.value.filter((s) => s.kind !== 'builtin'))

// Pre-import subscription picker (test before import)
const pendingPreview = ref<SubscriptionPreviewResult | null>(null)
const pendingPreviewRating = ref<'' | VideoSourceContentRating>('')

// Unified Smart Import form
const smartInput = ref('')
const smartRating = ref<'' | VideoSourceContentRating>('')
const smartRejected = ref<Array<{ name: string; reason: string }>>([])

// JS Plugin form
const pluginCode = ref('')

// MacCMS form
const maccmsName = ref('')
const maccmsUrl = ref('')
const maccmsRating = ref<VideoSourceContentRating>('general')

// TVBox form
const tvboxUrl = ref('')
const tvboxJson = ref('')
const tvboxRating = ref<'' | VideoSourceContentRating>('')
const tvboxRejected = ref<Array<{ name: string; reason: string }>>([])

function kindLabel(kind: VideoSourceSummary['kind']): string {
  if (kind === 'builtin') return tr('内置源')
  if (kind === 'catalogue') return tr('网页片单')
  if (kind === 'js-plugin') return tr('JS 插件')
  if (kind === 'maccms') return tr('订阅源')
  if (kind === 'tvbox') return tr('订阅源')
  return tr('外部爬虫')
}

function detectedKindLabel(kind: 'hghubx-plugin' | 'tvbox-subscription' | 'maccms' | 'js-plugin'): string {
  if (kind === 'hghubx-plugin') return tr('HGhubX 插件包')
  if (kind === 'tvbox-subscription') return tr('多站 JSON 订阅')
  if (kind === 'maccms') return tr('MacCMS v10 接口')
  return tr('JS 插件')
}

async function refresh(): Promise<void> {
  loading.value = true
  try {
    sources.value = await window.baoyi.video.sources.list(true)
  } catch (cause) {
    feedbackError.value = errorMessage(cause)
  } finally {
    loading.value = false
  }
}

async function toggleSource(s: VideoSourceSummary): Promise<void> {
  try {
    await window.baoyi.video.sources.toggle(s.id, !s.enabled)
    await refresh()
    emit('changed')
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}

async function removeSource(s: VideoSourceSummary): Promise<void> {
  const confirmed = await confirmDialog({
    title: tr('移除视频源「{p0}」？', { p0: s.name }),
    message: tr('仅移除视频源配置与登录状态，已下载的本地文件和影视库中的收藏记录都会保留。'),
    confirmText: tr('确认移除'),
    tone: 'danger'
  })
  if (!confirmed) return
  try {
    await window.baoyi.video.sources.remove(s.id)
    success(tr('已移除视频源「{p0}」', { p0: s.name }))
    await refresh()
    emit('changed')
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}

function toggleRemovePick(id: string): void {
  const next = new Set(selectedRemoveIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedRemoveIds.value = next
}

function pickAllSubscriptionSources(): void {
  selectedRemoveIds.value = new Set(
    removableSources.value.filter((s) => s.kind === 'tvbox' || s.kind === 'maccms').map((s) => s.id)
  )
}

function pickAllRemovable(): void {
  selectedRemoveIds.value = new Set(removableSources.value.map((s) => s.id))
}

async function removeSelectedBatch(): Promise<void> {
  const ids = [...selectedRemoveIds.value]
  if (!ids.length || busy.value) return
  const confirmed = await confirmDialog({
    title: tr('批量移除 {p0} 个视频源？', { p0: ids.length }),
    message: tr('仅移除所选视频源配置与登录状态，已下载的本地文件和影视库中的收藏记录都会保留。'),
    confirmText: tr('确认移除'),
    tone: 'danger'
  })
  if (!confirmed) return
  busy.value = true
  let removed = 0
  try {
    for (const id of ids) {
      try {
        await window.baoyi.video.sources.remove(id)
        removed++
      } catch {
        /* continue removing remaining items */
      }
    }
    selectedRemoveIds.value = new Set()
    batchMode.value = false
    success(tr('已批量移除 {p0} 个视频源', { p0: removed }))
    await refresh()
    emit('changed')
  } finally {
    busy.value = false
  }
}

async function openAuth(s: VideoSourceSummary): Promise<void> {
  try {
    const res = await window.baoyi.video.sources.authOpen(s.id, s.homeUrl, 'login')
    await refresh()
    if (res.ok) success(tr('已保存登录与验证状态'))
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}

async function clearCookies(s: VideoSourceSummary): Promise<void> {
  try {
    await window.baoyi.video.sources.cookiesClear(s.id)
    await refresh()
    success(tr('已清空该来源的登录状态'))
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}

async function probeSource(s: VideoSourceSummary): Promise<void> {
  try {
    const mirrors = await window.baoyi.video.sources.discoverMirrors(s.id).catch(() => [])
    const urls = mirrors.length ? mirrors.map((m) => m.url) : undefined
    const results = await window.baoyi.video.sources.probeLines(s.id, urls ? plain(urls) : undefined)
    const ok = results.filter((r) => r.ok).length
    success(tr('线路检测完成：{p0} / {p1} 可用', { p0: ok, p1: results.length }))
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}

function isAbsoluteScriptPath(p: string | undefined): boolean {
  if (!p) return false
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(p.trim())
}

async function pickAndRegisterCrawler(scriptPath?: string): Promise<void> {
  if (busy.value) return
  busy.value = true
  feedback.value = ''
  feedbackError.value = ''
  try {
    const saved = await window.baoyi.video.sources.registerCrawler(scriptPath ? { scriptPath } : undefined)
    if (!saved) return
    const savedPath = scriptPath || saved.scriptPath || ''
    if (savedPath) {
      scriptHistory.value = saveScriptHistory({ kind: 'crawler', name: saved.name, scriptPath: savedPath })
    }
    feedback.value = tr('已导入外部爬虫「{p0}」（未执行脚本）', { p0: saved.name })
    await refresh()
    emit('changed')
    tab.value = 'list'
  } catch (cause) {
    feedbackError.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

function reopenSubscription(entry: SubscriptionHistoryEntry): void {
  smartInput.value = entry.url
  void importSmartInput(entry.url)
}

function deleteSubHistory(id: string): void {
  subHistory.value = removeSubscriptionHistory(id)
}

function deleteScriptHistory(id: string): void {
  scriptHistory.value = removeScriptHistory(id)
}

async function onPickSmartFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  smartInput.value = await file.text()
  input.value = ''
}

async function onPickPluginFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  pluginCode.value = await file.text()
  input.value = ''
}

async function onPickTvboxFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  tvboxJson.value = await file.text()
  input.value = ''
}

async function importSmartInput(input: string, rating?: VideoSourceContentRating, name?: string): Promise<void> {
  if (!input || busy.value) return
  busy.value = true
  feedback.value = ''
  feedbackError.value = ''
  smartRejected.value = []
  try {
    const res = await window.baoyi.video.sources.smartImport(plain({
      input, name,
      contentRating: rating,
      previewSubscription: true
    }))
    if (res.preview) {
      pendingPreview.value = res.preview
      pendingPreviewRating.value = rating || ''
      if (/^https?:\/\//i.test(input)) {
        lastSubSourceUrl.value = input
        lastSubTotal.value = res.preview.totalCount
        subHistory.value = saveSubscriptionHistory({
          name: name || '',
          url: input,
          totalCount: res.preview.totalCount,
          importedCount: res.preview.items.filter((s) => s.installed).length
        })
      } else {
        lastSubSourceUrl.value = ''
        lastSubTotal.value = 0
      }
      return
    }
    smartRejected.value = res.rejected
    const kindText = detectedKindLabel(res.detectedKind)
    if (res.rejected.length) {
      feedback.value = tr('已识别为{p0}：导入 {p1} 个视频源，跳过 {p2} 个条目', {
        p0: kindText,
        p1: res.imported.length,
        p2: res.rejected.length
      })
    } else {
      feedback.value = tr('已识别为{p0}并导入 {p1} 个视频源', {
        p0: kindText,
        p1: res.imported.length
      })
    }
    smartInput.value = ''
    await refresh()
    emit('changed')
    if (!res.rejected.length) tab.value = 'list'
  } catch (cause) {
    feedbackError.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

async function submitSmartImport(): Promise<void> {
  await importSmartInput(smartInput.value.trim(), smartRating.value || undefined)
}

async function confirmSubscriptionImport(sites: SelectedSubscriptionSite[]): Promise<void> {
  if (!sites.length || busy.value) return
  busy.value = true
  feedback.value = ''
  feedbackError.value = ''
  try {
    const res = await window.baoyi.video.sources.importSubscriptionSites(plain({
      sites,
      defaultRating: pendingPreviewRating.value || undefined
    }))
    pendingPreview.value = null
    if (lastSubSourceUrl.value) {
      subHistory.value = saveSubscriptionHistory({
        name: '',
        url: lastSubSourceUrl.value,
        totalCount: lastSubTotal.value,
        importedCount: res.imported.length
      })
    }
    smartInput.value = ''
    tvboxUrl.value = ''
    tvboxJson.value = ''
    feedback.value = tr('已导入 {p0} 个已选视频源', { p0: res.imported.length })
    await refresh()
    emit('changed')
    tab.value = 'list'
  } catch (cause) {
    feedbackError.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

async function submitPlugin(): Promise<void> {
  if (!pluginCode.value.trim() || busy.value) return
  busy.value = true
  feedback.value = ''
  feedbackError.value = ''
  try {
    const saved = await window.baoyi.video.sources.registerPlugin(plain({ code: pluginCode.value }))
    scriptHistory.value = saveScriptHistory({ kind: 'plugin', name: saved.name, scriptPath: saved.id })
    pluginCode.value = ''
    feedback.value = tr('已导入视频源「{p0}」', { p0: saved.name })
    await refresh()
    emit('changed')
    tab.value = 'list'
  } catch (cause) {
    feedbackError.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

async function submitMacCms(): Promise<void> {
  if (!maccmsUrl.value.trim() || busy.value) return
  busy.value = true
  feedback.value = ''
  feedbackError.value = ''
  try {
    const res = await window.baoyi.video.sources.smartImport(plain({
      input: maccmsUrl.value.trim(),
      name: maccmsName.value.trim() || undefined,
      contentRating: maccmsRating.value,
      previewSubscription: true
    }))
    if (res.preview) {
      pendingPreview.value = res.preview
      pendingPreviewRating.value = maccmsRating.value
      return
    }
    maccmsName.value = ''
    maccmsUrl.value = ''
    feedback.value = tr('已添加 {p0} 个视频源', { p0: res.imported.length })
    await refresh()
    emit('changed')
    tab.value = 'list'
  } catch (cause) {
    feedbackError.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

async function submitTvBox(): Promise<void> {
  if ((!tvboxUrl.value.trim() && !tvboxJson.value.trim()) || busy.value) return
  busy.value = true
  feedback.value = ''
  feedbackError.value = ''
  tvboxRejected.value = []
  try {
    const res = await window.baoyi.video.sources.smartImport(plain({
      input: tvboxJson.value.trim() || tvboxUrl.value.trim(),
      contentRating: tvboxRating.value || undefined,
      previewSubscription: true
    }))
    if (res.preview) {
      pendingPreview.value = res.preview
      pendingPreviewRating.value = tvboxRating.value
      const urlCandidate = !tvboxJson.value.trim() && /^https?:\/\//i.test(tvboxUrl.value.trim()) ? tvboxUrl.value.trim() : ''
      lastSubSourceUrl.value = urlCandidate
      lastSubTotal.value = urlCandidate ? res.preview.totalCount : 0
    } else {
      feedback.value = tr('已添加 {p0} 个视频源', { p0: res.imported.length })
      await refresh()
      emit('changed')
      tab.value = 'list'
    }
  } catch (cause) {
    feedbackError.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  dialog.value?.showModal()
  void refresh()
})
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="vsm-dialog" :aria-label="$t('管理视频源')" @cancel.prevent="!busy && emit('close')">
      <header class="vsm-dialog__head">
        <div>
          <h2><Settings2 :size="18" />{{ $t('管理视频源与登录状态') }}</h2>
          <p class="vsm-dialog__sub">{{ $t('扩展来源彼此独立运行；站点登录信息只保存在本机，不会随备份导出。') }}</p>
        </div>
        <button type="button" class="btn btn--ghost" :disabled="busy" :aria-label="$t('关闭')" @click="emit('close')">
          <X :size="18" />
        </button>
      </header>

      <nav v-if="!pendingPreview" class="vsm-tabs" role="tablist">
        <button type="button" :class="{ active: tab === 'list' }" @click="tab = 'list'">{{ $t('已添加') }}</button>
        <button type="button" :class="{ active: tab === 'smart' }" @click="tab = 'smart'">{{ $t('添加视频源') }}</button>
        <button type="button" :class="{ active: tab === 'crawler' }" @click="tab = 'crawler'">{{ $t('本地脚本') }}</button>
      </nav>

      <p v-if="feedback" class="vsm-notice" role="status">{{ feedback }}</p>
      <p v-if="feedbackError" class="vsm-error" role="alert">{{ feedbackError }}</p>

      <div class="vsm-body"><label v-if="tab==='crawler'" class="vsm-field">{{ $t('脚本用途') }}<select v-model="scriptKind" class="input"><option value="crawler">{{ $t('采集脚本') }}</option><option value="plugin">{{ $t('视频源插件') }}</option></select></label>
        <SubscriptionPicker
          v-if="pendingPreview"
          :preview="pendingPreview"
          :busy="busy"
          @cancel="pendingPreview = null"
          @confirm="confirmSubscriptionImport"
        />

        <!-- Tab 1: Installed Sources -->
        <template v-else-if="tab === 'list'">
          <div class="vsm-listHead">
            <span>{{ $t('共 {p0} 个视频源', { p0: sources.length }) }}</span>
            <div class="vsm-listHeadActions">
              <button
                v-if="removableSources.length > 1"
                type="button"
                class="btn btn--ghost"
                @click="batchMode = !batchMode; selectedRemoveIds = new Set()"
              >
                <CheckSquare :size="14" />{{ batchMode ? $t('完成') : $t('批量清理') }}
              </button>
              <button type="button" class="btn btn--ghost" :disabled="loading" @click="refresh">
                <RefreshCw :size="14" />{{ $t('刷新') }}
              </button>
            </div>
          </div>
          <div v-if="sources.length > 6" class="vsm-search">
            <Search :size="14" />
            <input v-model="listQuery" :placeholder="$t('筛选已安装的视频源…')" :aria-label="$t('筛选已安装的视频源')" />
            <button v-if="listQuery" type="button" class="vsm-searchClear" :aria-label="$t('清空筛选')" @click="listQuery = ''">
              <X :size="13" />
            </button>
          </div>
          <div v-if="batchMode" class="vsm-batchBar">
            <div class="vsm-batchLeft">
              <button type="button" class="btn btn--ghost" @click="pickAllSubscriptionSources">{{ $t('选全部订阅源') }}</button>
              <button type="button" class="btn btn--ghost" @click="pickAllRemovable">{{ $t('选全部非内置') }}</button>
              <button type="button" class="btn btn--ghost" @click="selectedRemoveIds = new Set()">{{ $t('清空') }}</button>
            </div>
            <button
              type="button"
              class="btn btn--danger"
              :disabled="busy || selectedRemoveIds.size === 0"
              @click="removeSelectedBatch"
            >
              <Trash2 :size="13" />{{ $t('批量移除（{p0}）', { p0: selectedRemoveIds.size }) }}
            </button>
          </div>
          <ul class="vsm-list">
            <li v-for="s in filteredSources" :key="s.id" class="vsm-row" :class="{ 'vsm-row--disabled': !s.enabled }">
              <input
                v-if="batchMode && s.kind !== 'builtin'"
                type="checkbox"
                class="vsm-row__check"
                :checked="selectedRemoveIds.has(s.id)"
                @change="toggleRemovePick(s.id)"
              />
              <div class="vsm-row__info">
                <div class="vsm-row__title">
                  <strong>{{ s.name }}</strong>
                  <span class="vsm-badge">{{ kindLabel(s.kind) }}</span>
                  <span v-if="!s.enabled" class="vsm-badge">{{ $t('已停用') }}</span>
                  <span v-if="s.contentRating === 'adult'" class="vsm-badge vsm-badge--adult">{{ $t('成人分级') }}</span>
                  <span v-if="s.cookieCount" class="vsm-badge">{{ $t('登录状态 {p0}', { p0: s.cookieCount }) }}</span>
                </div>
                <p v-if="s.description" class="vsm-row__desc">{{ s.description }}</p>
              </div>
              <div class="vsm-row__actions">
                <button v-if="s.homeUrl && s.kind !== 'crawler-v3' && s.kind !== 'maccms' && s.kind !== 'tvbox'" type="button" class="btn btn--ghost" :title="$t('用于通过站点安全验证或可选账号登录')" @click="openAuth(s)">
                  <KeyRound :size="14" />
                </button>
                <button v-if="s.cookieCount" type="button" class="btn btn--ghost" :title="$t('清除该来源的登录状态')" @click="clearCookies(s)">
                  {{ $t('清登录状态') }}
                </button>
                <button v-if="s.capabilities.lines" type="button" class="btn btn--ghost" :title="$t('检测线路')" @click="probeSource(s)">
                  <Signal :size="14" />
                </button>
                <template v-if="s.enabled && (s.capabilities.home || s.kind === 'crawler-v3')">
                  <button type="button" class="btn btn--subtle" @click="emit('openSource', s.id)">
                    <Play :size="13" />{{ $t('打开浏览') }}
                  </button>
                </template>
                <template v-if="s.kind !== 'builtin'">
                  <button type="button" class="btn btn--subtle" @click="toggleSource(s)">
                    {{ s.enabled ? $t('停用') : $t('启用') }}
                  </button>
                  <button type="button" class="btn btn--ghost" :title="$t('移除来源')" :aria-label="$t('移除来源')" @click="removeSource(s)">
                    <Trash2 :size="14" />
                  </button>
                </template>
              </div>
            </li>
          </ul>
        </template>

        <!-- Tab 2: Unified Smart Import -->
        <form v-else-if="tab === 'smart'" class="vsm-form" @submit.prevent="submitSmartImport">
          <details class="vsm-guide" open>
            <summary>{{ $t('支持哪些视频源链接？（点此展开 / 收起说明）') }}</summary>
            <div class="vsm-guide-grid">
              <div class="vsm-guide-card">
                <strong>{{ $t('影视聚合订阅链接（通用格式）') }}</strong>
                <p>{{ $t('网上常见的多站配置链接或 JSON 订阅（如 TVBox / MoonTV 开源通用格式），粘贴后会自动列出里面的站点，支持测活并勾选加入。') }}</p>
              </div>
              <div class="vsm-guide-card">
                <strong>{{ $t('单站资源接口（苹果 CMS）') }}</strong>
                <p>{{ $t('影视资源站提供的 /api.php/provide/vod/ 接口地址，粘贴一个地址即可添加一个站点。') }}</p>
              </div>
              <div class="vsm-guide-card">
                <strong>{{ $t('专用源分享链接或口令') }}</strong>
                <p>{{ $t('社区分享的专用插件包链接或口令（如 hghubx://），粘贴后自动在安全沙箱内校验导入。') }}</p>
              </div>
              <div class="vsm-guide-card">
                <strong>{{ $t('哪些不能直接导入？') }}</strong>
                <p>{{ $t('依赖安卓 JAR 插件的源会自动跳过；普通视频网站首页链接不能直接当订阅源，请改用「在线浏览」打开观看或嗅探下载。') }}</p>
              </div>
            </div>
          </details>
          <label class="vsm-fileBtn btn btn--subtle">
            <Upload :size="14" />{{ $t('选择本地订阅或插件文件（.json / .js）') }}
            <input type="file" accept=".json,.hgsrc,.js,.mjs,.cjs,application/json,text/javascript,text/plain" hidden @change="onPickSmartFile" />
          </label>
          <textarea
            v-model="smartInput"
            class="input vsm-textarea"
            rows="6"
            :disabled="busy"
            :placeholder="$t('粘贴影视聚合订阅链接、单站资源接口、分享口令或插件内容…')"
          />
          <label class="vsm-field">
            <span>{{ $t('内容分级') }}</span>
            <select v-model="smartRating" class="input" :disabled="busy">
              <option value="">{{ $t('按来源信息自动识别') }}</option>
              <option value="general">{{ $t('常规内容') }}</option>
              <option value="adult">{{ $t('成人分级（受隐私隐藏开关管控）') }}</option>
            </select>
          </label>
          <div v-if="smartRejected.length" class="vsm-rejected">
            <p>{{ $t('以下条目因安全规则或格式不兼容已跳过：') }}</p>
            <ul>
              <li v-for="(r, i) in smartRejected.slice(0, 12)" :key="i">{{ r.name }} — {{ r.reason }}</li>
            </ul>
          </div>
          <div class="vsm-formFoot">
            <button type="submit" class="btn btn--primary" :disabled="busy || !smartInput.trim()">
              <Sparkles :size="14" />{{ busy ? $t('正在识别并导入…') : $t('自动识别并导入') }}
            </button>
          </div>

          <section v-if="subHistory.length" class="vsm-history">
            <h3>{{ $t('已导入过的聚合订阅链接（{p0}）', { p0: subHistory.length }) }}</h3>
            <ul class="vsm-list">
              <li v-for="entry in subHistory" :key="entry.id" class="vsm-row">
                <div class="vsm-row__info">
                  <div class="vsm-row__title">
                    <strong>{{ entry.name }}</strong>
                    <span class="vsm-badge">{{ $t('共 {p0} 站', { p0: entry.totalCount }) }}</span>
                  </div>
                  <p class="vsm-row__desc">{{ entry.url }}</p>
                </div>
                <div class="vsm-row__actions">
                  <button type="button" class="btn btn--subtle" :disabled="busy" @click="reopenSubscription(entry)">
                    <RefreshCw :size="13" />{{ $t('重新挑选站点') }}
                  </button>
                  <button type="button" class="btn btn--ghost" :title="$t('删除此历史记录')" @click="deleteSubHistory(entry.id)">
                    <Trash2 :size="14" />
                  </button>
                </div>
              </li>
            </ul>
          </section>
        </form>

        <!-- Tab 3: JS Plugin -->
        <form v-else-if="tab === 'crawler' && scriptKind === 'plugin'" class="vsm-form" @submit.prevent="submitPlugin">
          <p class="vsm-hint">{{ $t('支持单文件 JS 插件（defineSource / module.exports）以及 HGhubX v1 JSON 插件包；执行在独立沙箱线程内，无本机文件访问权限。') }}</p>
          <label class="vsm-fileBtn btn btn--subtle">
            <Upload :size="14" />{{ $t('选择本地 .js 或 .json 插件文件') }}
            <input type="file" accept=".js,.mjs,.cjs,.json,.hgsrc,text/javascript,application/json" hidden @change="onPickPluginFile" />
          </label>
          <textarea
            v-model="pluginCode"
            class="input vsm-textarea"
            rows="10"
            :disabled="busy"
            :placeholder="$t('粘贴单文件 JS 视频源插件代码或 HGhubX v1 插件包 JSON…')"
          />
          <div class="vsm-formFoot">
            <button type="submit" class="btn btn--primary" :disabled="busy || !pluginCode.trim()">
              <Plus :size="14" />{{ busy ? $t('正在校验并导入…') : $t('校验并导入插件') }}
            </button>
          </div>
        </form>

        <!-- Tab 4: MacCMS v10 -->
        <form v-else-if="tab === 'maccms'" class="vsm-form" @submit.prevent="submitMacCms">
          <p class="vsm-hint">{{ $t('添加前会自动探测校验该地址是否返回标准苹果 CMS v10 JSON；若检测到是多站聚合订阅，将自动按安全订阅解析。') }}</p>
          <label class="vsm-field">
            <span>{{ $t('站点名称（可选）') }}</span>
            <input v-model="maccmsName" class="input" type="text" maxlength="80" :disabled="busy" :placeholder="$t('留空则使用域名')" />
          </label>
          <label class="vsm-field">
            <span>{{ $t('JSON 接口地址') }}</span>
            <input v-model="maccmsUrl" class="input" type="url" required :disabled="busy" placeholder="https://example.com/api.php/provide/vod/" />
          </label>
          <label class="vsm-field">
            <span>{{ $t('内容分级') }}</span>
            <select v-model="maccmsRating" class="input" :disabled="busy">
              <option value="general">{{ $t('常规内容') }}</option>
              <option value="adult">{{ $t('成人分级（受隐私隐藏开关管控）') }}</option>
            </select>
          </label>
          <div class="vsm-formFoot">
            <button type="submit" class="btn btn--primary" :disabled="busy || !maccmsUrl.trim()">
              <Plus :size="14" />{{ busy ? $t('正在探测并校验接口…') : $t('添加 MacCMS 视频源') }}
            </button>
          </div>
        </form>

        <!-- Tab 5: TVBox JSON Subscription -->
        <form v-else-if="tab === 'tvbox'" class="vsm-form" @submit.prevent="submitTvBox">
          <p class="vsm-hint">{{ $t('支持 TVBox / MoonTV / LunaTV 订阅（JSON、Base64、Base58 format=2），也兼容 HGhubX 导入链接；订阅中的 JAR 包、Spider 与可执行脚本会被自动跳过。') }}</p>
          <label class="vsm-field">
            <span>{{ $t('订阅链接（可选）') }}</span>
            <input v-model="tvboxUrl" class="input" type="text" :disabled="busy" placeholder="https://example.com/config.json" />
          </label>
          <label class="vsm-fileBtn btn btn--subtle">
            <Upload :size="14" />{{ $t('或选择本地 .json 订阅文件') }}
            <input type="file" accept=".json,.txt,application/json,text/plain" hidden @change="onPickTvboxFile" />
          </label>
          <textarea
            v-model="tvboxJson"
            class="input vsm-textarea"
            rows="6"
            :disabled="busy"
            :placeholder="$t('或直接粘贴 TVBox / MoonTV 订阅内容（JSON / Base64 / Base58）…')"
          />
          <label class="vsm-field">
            <span>{{ $t('默认内容分级') }}</span>
            <select v-model="tvboxRating" class="input" :disabled="busy">
              <option value="">{{ $t('按站点名称自动识别') }}</option>
              <option value="general">{{ $t('全部标记为常规内容') }}</option>
              <option value="adult">{{ $t('全部标记为成人分级') }}</option>
            </select>
          </label>
          <div v-if="tvboxRejected.length" class="vsm-rejected">
            <p>{{ $t('以下条目因安全规则或非 JSON 接口已跳过：') }}</p>
            <ul>
              <li v-for="(r, i) in tvboxRejected.slice(0, 12)" :key="i">{{ r.name }} — {{ r.reason }}</li>
            </ul>
          </div>
          <div class="vsm-formFoot">
            <button type="submit" class="btn btn--primary" :disabled="busy || (!tvboxUrl.trim() && !tvboxJson.trim())">
              <Plus :size="14" />{{ busy ? $t('正在解析订阅…') : $t('解析并测试订阅站点') }}
            </button>
          </div>
        </form>

        <!-- Tab 6: External Crawler (crawler.v3) -->
        <div v-else class="vsm-form">
          <p class="vsm-hint">{{ $t('导入本地 Python / JS 采集脚本。导入时仅读取脚本开头的名称与栏目信息，不会立即执行代码；添加后在左侧打开工作台即可手动采集预览。') }}</p>
          <div class="vsm-formFoot">
            <button type="button" class="btn btn--primary" :disabled="busy" @click="pickAndRegisterCrawler()">
              <Upload :size="14" />{{ busy ? $t('正在读取脚本声明…') : $t('选择本地爬虫脚本（.py / .js）') }}
            </button>
          </div>
          <section v-if="scriptHistory.length" class="vsm-history">
            <h3>{{ $t('已导入过的本地脚本与插件（{p0}）', { p0: scriptHistory.length }) }}</h3>
            <ul class="vsm-list">
              <li v-for="entry in scriptHistory" :key="entry.id" class="vsm-row">
                <div class="vsm-row__info">
                  <div class="vsm-row__title">
                    <strong>{{ entry.name }}</strong>
                    <span class="vsm-badge">{{ entry.kind === 'crawler' ? $t('采集脚本') : $t('视频源插件') }}</span>
                  </div>
                  <p v-if="entry.scriptPath" class="vsm-row__desc">{{ entry.scriptPath }}</p>
                </div>
                <div class="vsm-row__actions">
                  <button
                    v-if="entry.kind === 'crawler' && isAbsoluteScriptPath(entry.scriptPath)"
                    type="button"
                    class="btn btn--subtle"
                    :disabled="busy"
                    @click="pickAndRegisterCrawler(entry.scriptPath)"
                  >
                    <RefreshCw :size="13" />{{ $t('重新载入') }}
                  </button>
                  <button type="button" class="btn btn--ghost" :title="$t('删除此历史记录')" @click="deleteScriptHistory(entry.id)">
                    <Trash2 :size="14" />
                  </button>
                </div>
              </li>
            </ul>
          </section>
        </div>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.vsm-dialog { width: min(780px, 94vw); max-height: 88vh; margin: auto; padding: 22px; border: 1px solid var(--card-border); border-radius: 12px; background: var(--bg-card); color: var(--text-main); box-shadow: var(--shadow-pop); display: flex; flex-direction: column; gap: 14px; }
.vsm-dialog::backdrop { background: var(--overlay); }
.vsm-dialog__head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.vsm-dialog__head h2 { margin: 0; font-size: 18px; display: flex; align-items: center; gap: 8px; }
.vsm-dialog__sub { margin: 6px 0 0; font-size: 12px; color: var(--text-sub); line-height: 1.6; }
.vsm-tabs { display: flex; gap: 6px; flex-wrap: wrap; border-bottom: 1px solid var(--divider); padding-bottom: 10px; }
.vsm-tabs button { padding: 6px 12px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: var(--text-sub); font-size: 12px; cursor: pointer; }
.vsm-tabs button.active { background: var(--active-surface); color: var(--text-main); border-color: var(--divider); font-weight: 500; }
.vsm-notice { margin: 0; padding: 8px 12px; border-radius: 6px; background: var(--hover-surface); color: var(--text-main); font-size: 12px; }
.vsm-error { margin: 0; padding: 8px 12px; border-radius: 6px; background: var(--danger-bg); color: var(--danger); font-size: 12px; }
.vsm-body { overflow-y: auto; flex: 1; min-height: 220px; }
.vsm-listHead { display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: var(--text-sub); margin-bottom: 10px; }
.vsm-listHeadActions { display: flex; align-items: center; gap: 6px; }
.vsm-search { display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 10px; margin-bottom: 10px; border-radius: 7px; border: 1px solid var(--divider); background: var(--bg-main); color: var(--text-sub); }
.vsm-search input { flex: 1; min-width: 0; border: 0; background: transparent; color: var(--text-main); outline: 0; font-size: 12px; }
.vsm-search:focus-within { border-color: var(--accent-ink); }
.vsm-searchClear { border: 0; background: transparent; color: var(--text-faint); cursor: pointer; display: inline-flex; padding: 2px; }
.vsm-batchBar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 8px 10px; margin-bottom: 10px; border-radius: 8px; border: 1px solid var(--divider); background: var(--bg-main); }
.vsm-batchLeft { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.vsm-row__check { flex-shrink: 0; }
.vsm-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
.vsm-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 12px; border: 1px solid var(--divider); border-radius: 8px; background: var(--bg-main); }
.vsm-row--disabled { opacity: 0.65; }
.vsm-row__info { min-width: 0; flex: 1; }
.vsm-row__title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 13px; }
.vsm-row__desc { margin: 4px 0 0; font-size: 11px; color: var(--text-sub); overflow-wrap: anywhere; }
.vsm-badge { font-size: 10px; padding: 2px 6px; border-radius: 4px; border: 1px solid var(--divider); color: var(--text-sub); }
.vsm-badge--adult { border-color: var(--danger); color: var(--danger); }
.vsm-row__actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.vsm-form { display: grid; gap: 12px; }
.vsm-hint { margin: 0; font-size: 12px; color: var(--text-sub); line-height: 1.6; }
.vsm-field { display: grid; gap: 6px; font-size: 12px; color: var(--text-sub); }
.vsm-fileBtn { width: fit-content; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
.vsm-textarea { font-family: monospace; font-size: 12px; resize: vertical; }
.vsm-formFoot { display: flex; justify-content: flex-end; }
.vsm-rejected { padding: 10px 12px; border: 1px solid var(--divider); border-radius: 8px; background: var(--bg-main); font-size: 11px; color: var(--text-sub); }
.vsm-rejected p { margin: 0 0 6px; }
.vsm-rejected ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; }
.vsm-guide { border: 1px solid var(--divider); border-radius: 8px; padding: 10px 12px; background: var(--bg-main); }
.vsm-guide summary { cursor: pointer; font-size: 12px; font-weight: 500; color: var(--text-main); }
.vsm-guide-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 10px; }
.vsm-guide-card { padding: 8px 10px; border-radius: 6px; border: 1px solid var(--divider); background: var(--bg-card); }
.vsm-guide-card strong { display: block; font-size: 12px; margin-bottom: 4px; color: var(--text-main); }
.vsm-guide-card p { margin: 0; font-size: 11px; color: var(--text-sub); line-height: 1.55; }
.vsm-history { margin-top: 8px; padding-top: 12px; border-top: 1px solid var(--divider); display: grid; gap: 8px; }
.vsm-history h3 { margin: 0; font-size: 12px; font-weight: 600; color: var(--text-sub); }
</style>
