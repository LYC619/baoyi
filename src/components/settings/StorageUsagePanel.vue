<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { FolderOpen, HardDrive, Loader2, RefreshCw, Trash2 } from 'lucide-vue-next'
import { confirmDialog } from '@/composables/useDialog'
import { errorMessage, formatBytes } from '@/utils'
import type { ModuleFolderUsage, StorageDashboard } from '@/types/storage'

const props = defineProps<{ refreshKey: number }>()
const emit = defineEmits<{ (e: 'storage-changed'): void }>()

const dashboard = ref<StorageDashboard | null>(null)
const moduleFolders = ref<ModuleFolderUsage[]>([])
const moduleScanned = ref(false)
const scanningModules = ref(false)
const loading = ref(false)
const clearing = ref(false)
const pruning = ref(false)
const error = ref('')
const notice = ref('')
let revision = 0

const allWarnings = computed(() => {
  if (!dashboard.value) return []
  const list = [...dashboard.value.cache.warnings]
  if (!dashboard.value.sameDirectory) list.push(...dashboard.value.vault.warnings)
  return [...new Set(list)]
})
const activeModuleFolders = computed(() => moduleFolders.value.filter(f => f.exists))
const missingModuleFolders = computed(() => moduleFolders.value.filter(f => !f.exists))
function formatFolderRole(role: string): string {
  return role
    .split(' / ')
    .map((part) => tr(part))
    .join(' / ')
}

async function fetchDashboard(token = ++revision) {
  loading.value = true
  try {
    const value = await window.baoyi.data.storageDashboard()
    if (token === revision) dashboard.value = value
  } catch (cause) {
    if (token === revision) error.value = errorMessage(cause)
  } finally {
    if (token === revision) loading.value = false
  }
}

async function refresh() {
  if (clearing.value || pruning.value) return
  error.value = ''
  await fetchDashboard()
}

async function clear() {
  if (clearing.value || pruning.value) return
  const token = ++revision
  clearing.value = true
  error.value = ''
  notice.value = ''
  try {
    const result = await window.baoyi.data.clearBrowserCache()
    if (token === revision) {
      await fetchDashboard(token)
      error.value = result.warnings.join('；')
      notice.value = tr("已清理 {p0} 浏览缓存，登录状态和资料文件保留", { p0: formatBytes(result.reclaimedBytes) })
    }
  } catch (cause) {
    if (token === revision) error.value = errorMessage(cause)
  } finally {
    if (token === revision) clearing.value = false
  }
}

async function pruneOldSnapshots() {
  if (pruning.value || clearing.value || !dashboard.value) return
  const ok = await confirmDialog({
    title: tr('清理超出上限的旧升级快照？'),
    message: tr('保留最近 8 份升级快照和全部手动快照，仅清理更早的自动升级副本，不影响当前资料库。'),
    confirmText: tr('开始清理')
  })
  if (!ok) return
  const token = ++revision
  pruning.value = true
  error.value = ''
  notice.value = ''
  try {
    const res = await window.baoyi.data.pruneSnapshots(8)
    if (token === revision) {
      await fetchDashboard(token)
      emit('storage-changed')
      if (res.removed > 0) {
        notice.value = tr('已清理 {p0} 份旧升级快照，释放 {p1}，保留 {p2} 份快照', { p0: res.removed, p1: formatBytes(res.reclaimedBytes), p2: res.kept })
      } else {
        notice.value = tr('当前升级快照未超过保留上限（共保留 {p0} 份），无需清理', { p0: res.kept })
      }
      if (res.warnings.length) error.value = res.warnings.join('；')
    }
  } catch (cause) {
    if (token === revision) error.value = errorMessage(cause)
  } finally {
    if (token === revision) pruning.value = false
  }
}

async function scanModuleFolders() {
  if (scanningModules.value) return
  scanningModules.value = true
  error.value = ''
  try {
    moduleFolders.value = await window.baoyi.data.moduleFoldersUsage()
    moduleScanned.value = true
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    scanningModules.value = false
  }
}

async function openFolder(folderPath: string) {
  try {
    await window.baoyi.data.openBoundFolder(folderPath)
  } catch (cause) {
    error.value = errorMessage(cause)
  }
}

watch(() => props.refreshKey, refresh)
onMounted(refresh)
onUnmounted(() => { revision++ })
</script>

<template>
  <section class="storage-usage panel" :aria-label="$t('数据占用')">
    <header>
      <h2 class="sec-head"><HardDrive :size="19" />{{ $t("数据占用") }}</h2>
      <button class="btn btn--subtle" :aria-label="$t('刷新数据占用')" :disabled="loading || clearing" @click="refresh">
        <RefreshCw :size="15" :class="{ spin: loading }" />
      </button>
    </header>
    <p class="sec-desc">{{ $t("按「本机运行缓存」「抱一资料库」「各模块业务目录」三块分开统计，方便区分哪些能安全清理、哪些是你的真实资产。") }}</p>

    <template v-if="dashboard">
      <!-- ① 本机运行缓存 -->
      <div class="storage-block">
        <div class="storage-block__head">
          <h3>{{ dashboard.sameDirectory ? $t("本机运行与资料库合计（默认同目录）") : $t("① 本机运行缓存") }}</h3>
          <strong class="storage-block__bytes">{{ formatBytes(dashboard.cache.totalBytes) }}</strong>
        </div>
        <p class="storage-block__meta mono">{{ dashboard.cache.directory }} · {{ $t("{p0} 个文件", { p0: dashboard.cache.files.toLocaleString($locale) }) }}</p>
        <dl class="storage-items">
          <template v-for="item in dashboard.cache.items" :key="'cache-' + item.category">
            <dt>{{ $systemMessage(item.label) }}</dt>
            <dd>{{ formatBytes(item.bytes) }}</dd>
          </template>
        </dl>
        <div class="row">
          <button class="btn btn--ghost" :disabled="loading || clearing" @click="clear">
            {{ clearing ? $t('正在清理浏览缓存…') : $t('清理浏览缓存') }}
          </button>
          <button
            v-if="dashboard.sameDirectory && dashboard.upgradeSnapshotCount > 8"
            class="btn btn--ghost"
            :disabled="loading || pruning"
            @click="pruneOldSnapshots"
          >
            <Trash2 :size="14" />{{ pruning ? $t('清理快照中…') : $t('清理旧升级快照（保留最新 8 份）') }}
          </button>
        </div>
        <p class="hint hint--block">{{ $t("清理网页和脚本缓存，保留登录状态、站点数据、下载、海报和快照；单个浏览会话的磁盘缓存上限为 64 MiB。") }}</p>
      </div>

      <!-- ② 抱一资料库（独立 Vault 时单独列出） -->
      <div v-if="!dashboard.sameDirectory" class="storage-block">
        <div class="storage-block__head">
          <h3>{{ $t("② 抱一资料库") }}</h3>
          <strong class="storage-block__bytes">{{ formatBytes(dashboard.vault.totalBytes) }}</strong>
        </div>
        <p class="storage-block__meta mono">{{ dashboard.vault.directory }} · {{ $t("{p0} 个文件", { p0: dashboard.vault.files.toLocaleString($locale) }) }}</p>
        <dl class="storage-items">
          <template v-for="item in dashboard.vault.items.filter(x => x.bytes > 0)" :key="'vault-' + item.category">
            <dt>{{ $systemMessage(item.label) }}</dt>
            <dd>{{ formatBytes(item.bytes) }}</dd>
          </template>
        </dl>
        <div class="row">
          <button class="btn btn--ghost" :disabled="loading || pruning" @click="pruneOldSnapshots">
            <Trash2 :size="14" />{{ pruning ? $t('清理快照中…') : $t('清理旧升级快照（当前 {p0} 份升级 / {p1} 份手动）', { p0: dashboard.upgradeSnapshotCount, p1: dashboard.manualSnapshotCount }) }}
          </button>
        </div>
      </div>

      <!-- ③ 各模块绑定的业务文件夹（按需手动扫描） -->
      <div class="storage-block">
        <div class="storage-block__head">
          <h3>{{ dashboard.sameDirectory ? $t("各模块绑定的业务文件夹") : $t("③ 各模块绑定的业务文件夹") }}</h3>
          <button class="btn btn--ghost btn--sm" :disabled="scanningModules" @click="scanModuleFolders">
            <Loader2 v-if="scanningModules" :size="13" class="spin" />
            <RefreshCw v-else :size="13" />
            {{ scanningModules ? $t('正在扫描…') : moduleScanned ? $t('重新扫描') : $t('按需扫描空间占用') }}
          </button>
        </div>
        <p v-if="!moduleScanned" class="hint">{{ $t("默认不自动遍历媒体盘，避免打开设置页卡顿；点击右侧按钮按需统计软件、游戏、影视、图片、文库与项目目录的实际空间（已自动归并同模块父子目录）。") }}</p>
        <p v-else-if="!moduleFolders.length" class="hint">{{ $t("当前尚未配置任何模块扫描或整理目录。") }}</p>
        <template v-else>
          <ul v-if="activeModuleFolders.length" class="module-folder-list">
            <li v-for="folder in activeModuleFolders" :key="folder.module + ':' + folder.path" class="module-folder-row">
              <div class="module-folder-row__info">
                <div class="module-folder-row__title">
                  <strong>{{ $t(folder.label) }}</strong>
                  <span class="module-folder-badge">{{ formatFolderRole(folder.role) }}</span>
                  <span v-if="folder.childCount" class="module-folder-badge">{{ $t("含 {p0} 个子目录", { p0: folder.childCount }) }}</span>
                  <span v-if="folder.truncated" class="module-folder-badge">{{ $t("文件过多或耗时超限，仅部分统计") }}</span>
                </div>
                <small class="mono truncate" :title="folder.path">{{ folder.path }}</small>
              </div>
              <div class="module-folder-row__stats">
                <strong>{{ formatBytes(folder.bytes) }}</strong>
                <small>{{ $t("{p0} 个文件", { p0: folder.files.toLocaleString($locale) }) }}</small>
              </div>
              <button class="btn btn--subtle btn--sm" :title="$t('在资源管理器中打开')" @click="openFolder(folder.path)">
                <FolderOpen :size="14" />
              </button>
            </li>
          </ul>
          <details v-if="missingModuleFolders.length" class="missing-folders">
            <summary>{{ $t("已失效的历史路径（{p0}）", { p0: missingModuleFolders.length }) }}</summary>
            <ul class="module-folder-list">
              <li v-for="folder in missingModuleFolders" :key="'missing:' + folder.module + ':' + folder.path" class="module-folder-row module-folder-row--missing">
                <div class="module-folder-row__info">
                  <div class="module-folder-row__title">
                    <strong>{{ $t(folder.label) }}</strong>
                    <span class="module-folder-badge">{{ formatFolderRole(folder.role) }}</span>
                    <span class="module-folder-missing">{{ $t("目录不可用") }}</span>
                  </div>
                  <small class="mono truncate" :title="folder.path">{{ folder.path }}</small>
                </div>
              </li>
            </ul>
          </details>
        </template>
      </div>

      <p v-for="warning in allWarnings" :key="warning" class="storage-error">{{ $systemMessage(warning) }}</p>
    </template>
    <p v-else-if="loading" role="status">{{ $t("正在统计目录占用…") }}</p>

    <p v-if="notice" role="status" class="storage-notice">{{ notice }}</p>
    <p v-if="error" class="storage-error" role="alert">{{ $systemMessage(error) }}</p>
  </section>
</template>

<style scoped>
.storage-usage header{display:flex;align-items:center;gap:12px}
.storage-usage h2{display:flex;align-items:center;gap:9px;margin-right:auto}
.storage-block{margin-top:16px;padding-top:14px;border-top:1px solid var(--divider);display:flex;flex-direction:column;gap:10px}
.storage-block__head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.storage-block__head h3{margin:0;font-size:14px;font-weight:500;color:var(--text-main)}
.storage-block__bytes{font-size:18px;font-variant-numeric:tabular-nums;color:var(--text-main)}
.storage-block__meta{margin:0;font-size:11.5px;color:var(--text-sub);overflow-wrap:anywhere}
.storage-items{display:grid;grid-template-columns:minmax(150px,1fr) auto;gap:8px 24px;max-width:540px;margin:4px 0 6px;font-size:13px}
.storage-items dt{color:var(--text-sub)}
.storage-items dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}
.module-folder-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.module-folder-row{display:flex;align-items:center;gap:12px;padding:10px 12px;border:1px solid var(--divider);border-radius:8px;background:var(--bg-main)}
.module-folder-row__info{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.module-folder-row__title{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:13px}
.module-folder-row__info small{font-size:11px;color:var(--text-faint)}
.module-folder-badge{padding:1px 6px;border-radius:999px;font-size:10.5px;background:var(--hover-surface);color:var(--text-sub)}
.module-folder-missing{padding:1px 6px;border-radius:999px;font-size:10.5px;background:var(--danger-bg);color:var(--danger)}
.module-folder-row--missing{opacity:.78}
.missing-folders{margin-top:4px}
.missing-folders summary{cursor:pointer;font-size:12px;color:var(--text-sub);padding:4px 2px;user-select:none}
.missing-folders[open] summary{margin-bottom:8px}
.module-folder-row__stats{flex:none;text-align:right;display:flex;flex-direction:column;gap:2px;font-variant-numeric:tabular-nums}
.module-folder-row__stats strong{font-size:13px}
.module-folder-row__stats small{font-size:11px;color:var(--text-faint)}
.storage-notice{margin-top:10px;font-size:12.5px;color:var(--success)}
.storage-error{color:var(--danger);overflow-wrap:anywhere;font-size:12.5px}
.btn--sm{padding:5px 9px;font-size:12px}
.spin{animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
</style>
