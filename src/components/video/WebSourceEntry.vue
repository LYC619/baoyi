<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import { errorMessage, plain } from '@/utils'
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowUpRight, Copy, Download, Globe, Pencil, Plus, Radio, Trash2, X } from 'lucide-vue-next'
import type { SniffedMediaStream, WebBrowserSource } from '@/types/web-browser'
import { pendingWebAddress } from '@/composables/useVideoDiscovery'
import { useToast } from '@/composables/useToast'
import type { DiscoverySourceSummary } from '@/types/video-discovery'
import VideoCollectDialog, { type CollectDialogChoice } from '@/components/video/VideoCollectDialog.vue'

const emit = defineEmits<{ connected: [source: DiscoverySourceSummary] }>()
const api = window.baoyi.video.discovery.web
const toast = useToast()

const address = ref(''), name = ref(''), editingId = ref(''), error = ref(''), notice = ref(''), busy = ref(false)
const sources = ref<WebBrowserSource[]>([]), input = ref<HTMLInputElement | null>(null)
const streams = ref<SniffedMediaStream[]>([])
const downloadingStream = ref<SniffedMediaStream | null>(null)
const downloadTitle = ref('')
const downloadBusy = ref(false)
const downloadError = ref('')
const ytDlp = ref<{ available: boolean; path: string; source: 'configured' | 'path' | 'none' }>({ available: false, path: '', source: 'none' })
const ytDlpDialogOpen = ref(false)
const ytDlpRunning = ref(false)
const ytDlpTarget = ref('')

async function refreshYtDlpStatus() {
  try { ytDlp.value = await api.ytDlpStatus() } catch { /* best-effort */ }
}

async function pickYtDlpBinary() {
  try {
    const picked = await api.pickYtDlp()
    if (picked) {
      await refreshYtDlpStatus()
      toast.success(tr('已指定 yt-dlp：{p0}', { p0: picked }))
    }
  } catch (cause) {
    toast.error(errorMessage(cause))
  }
}

function openYtDlpDialog() {
  if (!address.value.trim() || ytDlpRunning.value) return
  downloadTitle.value = ''
  downloadError.value = ''
  ytDlpDialogOpen.value = true
}

async function cancelYtDlpDownload() {
  try {
    await api.ytDlpCancel()
    toast.toast(tr('正在取消 yt-dlp 下载…'))
  } catch (cause) {
    toast.error(errorMessage(cause))
  }
}

async function confirmYtDlpDownload(choice: CollectDialogChoice) {
  if (ytDlpRunning.value || !address.value.trim()) return
  const targetUrl = address.value.trim()
  const titleHint = downloadTitle.value.trim() || undefined
  // 立即关闭弹窗转入后台执行，避免耗时下载锁死界面，并在页面展示可取消的任务条
  ytDlpDialogOpen.value = false
  ytDlpRunning.value = true
  ytDlpTarget.value = titleHint || host(targetUrl)
  downloadError.value = ''
  toast.toast(tr('已启动本机 yt-dlp 下载，完成后会自动入库…'))
  try {
    const res = await api.ytDlpDownload(plain({
      url: targetUrl,
      title: titleHint,
      category: choice.category,
      collectionName: choice.collectionName || undefined,
      tags: choice.tags,
      root: choice.root || undefined
    }))
    toast.success(res.message || tr('已通过 yt-dlp 下载并入库'))
  } catch (cause) {
    toast.error(errorMessage(cause))
  } finally {
    ytDlpRunning.value = false
    ytDlpTarget.value = ''
  }
}

let unsubscribeStreams: (() => void) | null = null

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true; error.value = ''; notice.value = ''
  try { await action() } catch (cause) { error.value = errorMessage(cause).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') }
  finally { busy.value = false }
}
async function open(url = address.value) { await run(async () => { address.value = await api.open(url) }) }
async function connect() { await run(async () => { emit('connected', await window.baoyi.video.discovery.online.connect(address.value)) }) }
async function save() {
  await run(async () => {
    const saved = await api.save({ ...(editingId.value ? { id: editingId.value } : {}), name: name.value, url: address.value })
    address.value = saved.url; sources.value = await api.list(); editingId.value = ''; name.value = ''; notice.value = tr("网页来源已保存")
  })
}
function edit(source: WebBrowserSource) {
  editingId.value = source.id; address.value = source.url; name.value = source.name; error.value = ''; notice.value = ''; input.value?.focus()
}
function cancelEdit() { editingId.value = ''; name.value = ''; notice.value = '' }
function remove(source: WebBrowserSource) {
  void run(async () => { await api.remove(source.id); sources.value = await api.list(); if (editingId.value === source.id) cancelEdit(); notice.value = tr("网页来源已移除") })
}
function host(url: string) { try { return new URL(url).host } catch { return url /* 无效地址使用原文字显示。 */ } }

async function refreshStreams() {
  try {
    streams.value = await api.streams()
  } catch {
    /* best-effort */
  }
}

async function clearStreams() {
  try {
    await api.clearStreams()
    streams.value = []
  } catch (cause) {
    error.value = errorMessage(cause)
  }
}

async function copyStreamUrl(stream: SniffedMediaStream) {
  try {
    await window.baoyi.app.copyText(stream.url)
    toast.success(tr('已复制视频流地址'))
  } catch (cause) {
    toast.error(errorMessage(cause))
  }
}

function openDownloadDialog(stream: SniffedMediaStream) {
  downloadingStream.value = stream
  downloadTitle.value = stream.pageTitle || stream.host
  downloadError.value = ''
}

async function confirmDownloadStream(choice: CollectDialogChoice) {
  const target = downloadingStream.value
  if (!target || downloadBusy.value) return
  downloadBusy.value = true
  downloadError.value = ''
  try {
    await api.downloadStream(plain({
      streamId: target.id,
      url: target.url,
      title: downloadTitle.value.trim() || target.pageTitle || target.host,
      streamType: target.streamType,
      headers: target.headers,
      pageUrl: target.pageUrl,
      coverUrl: target.coverUrl,
      category: choice.category,
      collectionName: choice.collectionName || undefined,
      tags: choice.tags,
      root: choice.root || undefined
    }))
    downloadingStream.value = null
    toast.success(tr('已加入下载队列，可在右上角「日志 → 下载记录」查看进度'))
  } catch (cause) {
    downloadError.value = errorMessage(cause)
  } finally {
    downloadBusy.value = false
  }
}

function streamBadge(type: SniffedMediaStream['streamType']): string {
  if (type === 'hls') return 'HLS'
  if (type === 'dash') return 'DASH'
  if (type === 'mp4') return 'MP4'
  return tr('媒体')
}

async function takePending(value: string | null) {
  if (value === null) return
  address.value = value; editingId.value = ''; name.value = ''; pendingWebAddress.value = null
  await nextTick(); input.value?.focus(); input.value?.select()
}
watch(pendingWebAddress, takePending)
onMounted(() => {
  void run(async () => { sources.value = await api.list() })
  void refreshStreams()
  void refreshYtDlpStatus()
  unsubscribeStreams = api.onStreamsChanged((next) => { streams.value = next })
  void takePending(pendingWebAddress.value)
})
onBeforeUnmount(() => {
  unsubscribeStreams?.()
})
</script>
<template>
  <section class="web-entry" :aria-label="$t('在线网页入口')">
    <div class="web-intro">
      <div class="web-symbol"><Globe :size="28" :stroke-width="1.2" /></div>
      <h2>{{ $t("网页嗅探与在线浏览") }}</h2>
      <p>{{ $t("在内置浏览器中打开任意视频网页并点击播放，抱一会自动嗅探页面中的 .m3u8 / .mp4 / B 站双轨流，连同防盗链请求头一键下载并入库；同站新页签链接会自动在当前窗打开。B 站未登录最高 480P，在内置浏览器登录账号后即可嗅探 1080P。") }}<br />{{ $t("如需下载 YouTube、B 站番剧等更多站点，也支持可选指定本机 yt-dlp.exe（不占安装包体积、可随时自行升级）。") }}</p>
    </div>

    <form class="web-address-form" @submit.prevent="open()">
      <label for="web-address">{{ $t("网页地址") }}</label>
      <div class="web-address-row">
        <input id="web-address" ref="input" v-model="address" class="input" type="text" inputmode="url" autocomplete="url" maxlength="4000" placeholder="https://example.com/watch/..." :disabled="busy" />
        <button class="btn btn--primary" type="submit" :disabled="busy || !address.trim()">
          {{ busy ? $t('正在处理…') : $t('打开网页') }}<ArrowUpRight :size="16" />
        </button>
      </div>
      <div class="web-save-row">
        <input v-model="name" class="input" :aria-label="$t('来源名称（可选）')" :placeholder="$t('来源名称（可选）')" maxlength="100" :disabled="busy" />
        <button class="btn btn--subtle" type="button" :disabled="busy || !address.trim()" @click="save">
          <Plus v-if="!editingId" :size="15" />{{ editingId ? $t('保存修改') : $t('保存为来源') }}
        </button>
        <button v-if="editingId" class="btn btn--ghost" type="button" :disabled="busy" @click="cancelEdit">
          <X :size="14" />{{ $t("取消编辑") }}
        </button>
        <button class="btn btn--ghost web-legacy-connect" type="button" :disabled="busy || !address.trim()" :title="$t('尝试将支持的网页片单接入目录浏览')" @click="connect">
          <Globe :size="14" />{{ $t("接入海报墙") }}
        </button>
        <button
          v-if="ytDlp.available"
          class="btn btn--subtle"
          type="button"
          :disabled="busy || ytDlpRunning || !address.trim()"
          :title="$t('使用本机 yt-dlp（{p0}）直接解析并下载该网页视频', { p0: ytDlp.path })"
          @click="openYtDlpDialog"
        >
          <Download :size="14" />{{ ytDlpRunning ? $t("yt-dlp 下载中…") : $t("yt-dlp 下载") }}
        </button>
        <button
          class="btn btn--ghost"
          type="button"
          :disabled="busy"
          :title="ytDlp.available ? $t('当前已指定：{p0}（点击更换）', { p0: ytDlp.path }) : $t('可选指定本机 yt-dlp.exe，支持 B 站 / YouTube 等上千网站')"
          @click="pickYtDlpBinary"
        >
          {{ ytDlp.available ? $t("更换 yt-dlp") : $t("指定本机 yt-dlp.exe") }}
        </button>
      </div>
    </form>

    <div v-if="ytDlpRunning" class="ytdlp-running-bar" role="status">
      <span>{{ $t("正在通过本机 yt-dlp 下载「{p0}」，可继续浏览其他页面…", { p0: ytDlpTarget }) }}</span>
      <button type="button" class="btn btn--ghost btn--xs" @click="cancelYtDlpDownload">{{ $t("取消下载") }}</button>
    </div>

    <p v-if="error" class="web-error" role="alert">{{ $systemMessage(error) }}</p>
    <p v-else-if="notice" class="web-notice" role="status">{{ notice }}</p>

    <section class="sniffed-section" :aria-label="$t('已嗅探到的视频流')">
      <div class="web-section-head">
        <h3><Radio :size="15" class="sniff-icon" />{{ $t("已嗅探到的视频流") }}</h3>
        <div class="sniff-head-actions">
          <span>{{ $t("{p0} 条", { p0: streams.length }) }}</span>
          <button v-if="streams.length" class="btn btn--ghost btn--xs" type="button" @click="clearStreams">
            <Trash2 :size="12" />{{ $t("清空") }}
          </button>
        </div>
      </div>

      <div v-if="streams.length" class="sniff-list">
        <article v-for="stream in streams" :key="stream.id" class="sniff-card">
          <div class="sniff-card__main">
            <div class="sniff-card__title">
              <span class="sniff-badge" :class="'sniff-badge--' + stream.streamType">{{ streamBadge(stream.streamType) }}</span>
              <strong :title="stream.pageTitle">{{ stream.pageTitle || stream.host }}</strong>
              <small>{{ stream.label }}</small>
            </div>
            <p class="sniff-card__url mono" :title="stream.url">{{ stream.url }}</p>
            <div class="sniff-card__meta">
              <span>{{ stream.host }}</span>
              <span v-if="stream.audioUrl" class="sniff-dual">{{ $t("音画双轨 · 自动混流") }}</span>
              <span v-if="stream.headers.Referer || stream.headers.Origin">{{ $t("已捕获防盗链头") }}</span>
              <time>{{ new Date(stream.detectedAt).toLocaleTimeString($locale, { hour12: false }) }}</time>
            </div>
          </div>
          <div class="sniff-card__ops">
            <button class="btn btn--primary btn--sm" type="button" @click="openDownloadDialog(stream)">
              <Download :size="14" />{{ $t("下载并入库") }}
            </button>
            <button class="btn btn--ghost btn--sm" type="button" :title="$t('复制媒体流地址')" @click="copyStreamUrl(stream)">
              <Copy :size="13" />
            </button>
          </div>
        </article>
      </div>
      <p v-else class="web-source-empty">{{ $t("点击上方「打开网页」并在浏览器中播放视频，捕获到的 .m3u8 / .mp4 / .mpd 媒体流会实时出现在这里。") }}</p>
    </section>

    <section class="saved-websites" :aria-label="$t('已保存的网页来源')">
      <div class="web-section-head">
        <h3>{{ $t("常用网页入口") }}</h3>
        <span>{{ $t("{p0} 个", { p0: sources.length }) }}</span>
      </div>
      <div v-if="sources.length" class="web-source-grid">
        <article v-for="source in sources" :key="source.id" class="web-source-card">
          <button class="web-source-open" :aria-label="$t('打开 ') + source.name" :disabled="busy" @click="open(source.url)">
            <Globe :size="20" :stroke-width="1.3" />
            <span><strong>{{ source.name }}</strong><small>{{ host(source.url) }}</small></span>
            <ArrowUpRight :size="15" />
          </button>
          <div class="web-source-tools">
            <button class="btn btn--ghost" :aria-label="$t('编辑 ') + source.name" :disabled="busy" @click="edit(source)"><Pencil :size="13" /></button>
            <button class="btn btn--ghost" :aria-label="$t('移除 ') + source.name" :disabled="busy" @click="remove(source)"><Trash2 :size="13" /></button>
          </div>
        </article>
      </div>
      <p v-else class="web-source-empty">{{ $t("保存常用网址后，它们会显示在这里。") }}</p>
    </section>

    <VideoCollectDialog
      v-if="downloadingStream"
      mode="download"
      single-stream
      :titles="[downloadTitle || downloadingStream.pageTitle || downloadingStream.host]"
      :busy="downloadBusy"
      :error="downloadError"
      @close="downloadingStream = null; downloadError = ''"
      @confirm="confirmDownloadStream"
    />
    <VideoCollectDialog
      v-if="ytDlpDialogOpen"
      mode="download"
      :titles="[downloadTitle || address]"
      :busy="false"
      :error="downloadError"
      @close="ytDlpDialogOpen = false; downloadError = ''"
      @confirm="confirmYtDlpDownload"
    />
  </section>
</template>
<style scoped>
.web-entry { max-width: 920px; padding: 18px 0 35px; }
.web-intro { padding: 10px 0 22px; }
.web-symbol { color: var(--accent-ink); margin-bottom: 16px; }
.web-intro h2 { font-family: var(--font-display); font-size: 30px; font-weight: 500; line-height: 1.45; }
.web-intro p { color: var(--text-sub); font-size: 13px; line-height: 1.85; margin-top: 10px; }
.web-address-form { padding: 20px; background: var(--bg-card); border: 1px solid var(--divider); border-radius: 10px; }
.web-address-form > label { font-size: 12px; color: var(--text-sub); display: block; margin-bottom: 8px; }
.web-address-row { display: flex; gap: 10px; }
.web-address-row input { flex: 1; min-width: 0; min-height: 42px; }
.web-address-row button { flex-shrink: 0; }
.ytdlp-running-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 12px; padding: 10px 14px; border-radius: 8px; border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--divider)); background: var(--active-surface); font-size: 12.5px; color: var(--text-main); }
.sniff-dual { color: var(--accent-ink); font-weight: 500; }
.web-save-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
.web-save-row input { min-width: 160px; width: 240px; max-width: 100%; font-size: 12px; }
.web-save-row .btn { font-size: 12px; }
.web-legacy-connect { margin-left: auto; color: var(--text-sub); }
.web-error,.web-notice { margin-top: 14px; padding: 11px 13px; border-radius: 6px; font-size: 12px; overflow-wrap: anywhere; }
.web-error { background: var(--danger-bg); color: var(--danger); }
.web-notice { color: var(--text-sub); background: var(--bg-card); }
.sniffed-section { margin-top: 28px; }
.saved-websites { margin-top: 32px; }
.web-section-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; gap: 10px; }
.web-section-head h3 { display: inline-flex; align-items: center; gap: 7px; font-size: 14px; font-weight: 500; margin: 0; }
.sniff-icon { color: var(--accent-ink, var(--accent)); }
.sniff-head-actions { display: inline-flex; align-items: center; gap: 8px; }
.web-section-head span { color: var(--text-faint); font-size: 11px; }
.sniff-list { display: flex; flex-direction: column; gap: 10px; }
.sniff-card { display: flex; align-items: center; gap: 14px; padding: 13px 15px; border: 1px solid var(--divider); border-radius: 8px; background: var(--bg-card); }
.sniff-card__main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
.sniff-card__title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sniff-card__title strong { font-size: 13.5px; font-weight: 500; color: var(--text-main); max-width: 380px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sniff-card__title small { font-size: 11.5px; color: var(--text-sub); }
.sniff-badge { padding: 1px 6px; border-radius: 4px; font-size: 10.5px; font-weight: 600; background: var(--active-surface); color: var(--accent-ink); }
.sniff-badge--mp4 { background: var(--success-bg); color: var(--success); }
.sniff-card__url { margin: 0; font-size: 11px; color: var(--text-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sniff-card__meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 11px; color: var(--text-sub); }
.sniff-card__ops { flex: none; display: flex; align-items: center; gap: 6px; }
.btn--xs { padding: 3px 7px; font-size: 11px; }
.btn--sm { padding: 6px 10px; font-size: 12px; }
.web-source-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 12px; }
.web-source-card { border: 1px solid var(--divider); background: var(--bg-card); border-radius: 8px; display: flex; align-items: center; padding-right: 8px; min-width: 0; }
.web-source-open { flex: 1; min-width: 0; display: flex; align-items: center; gap: 13px; padding: 16px 14px; background: transparent; color: var(--text-sub); border: 0; text-align: left; cursor: pointer; }
.web-source-open > span { flex: 1; min-width: 0; }
.web-source-open strong { display: block; font-size: 13px; color: var(--text-main); overflow-wrap: anywhere; font-weight: 500; }
.web-source-open small { display: block; font-size: 11px; color: var(--text-faint); margin-top: 6px; overflow-wrap: anywhere; }
.web-source-open:hover { color: var(--accent-ink); }
.web-source-tools { display: flex; gap: 1px; }
.web-source-tools button { padding: 6px; }
.web-source-empty { padding: 22px 18px; color: var(--text-faint); font-size: 12px; border: 1px dashed var(--divider); border-radius: 8px; }
@media(max-width: 760px) { .web-intro h2 { font-size: 24px; } .web-address-form { padding: 16px; } .web-address-row { flex-wrap: wrap; } .web-address-row input { flex-basis: 100%; } .web-save-row input { width: 100%; } .sniff-card { flex-direction: column; align-items: stretch; } .sniff-card__ops { justify-content: flex-end; } .web-source-grid { grid-template-columns: 1fr; } }
</style>
