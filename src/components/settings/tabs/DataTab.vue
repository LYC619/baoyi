<script setup lang="ts">
import { tr } from '../../../i18n/index.ts'
import { confirmDialog } from '@/composables/useDialog'
import { computed, onActivated, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ArrowRightLeft, Download, Eraser, FolderInput, FolderOpen, FolderSync, RotateCcw } from 'lucide-vue-next'
import LibrarySafetyPanel from '@/components/settings/LibrarySafetyPanel.vue'
import StorageUsagePanel from '@/components/settings/StorageUsagePanel.vue'
import ProjectDialog from '@/components/project/ProjectDialog.vue'
import { useToast } from '@/composables/useToast'
import { useSettingsStore } from '@/stores/settings'
import { useSoftwareStore } from '@/stores/software'
import { useGameStore } from '@/stores/game'
import { useVideoStore } from '@/stores/video'
import { useImageStore } from '@/stores/image'
import { useDocumentsStore } from '@/stores/documents'
import { useProjectStore } from '@/stores/project'
import { errorMessage, formatBytes } from '@/utils'
import type { DataStats } from '@/types'
import type { BoundModuleFolder, PathRemapPreview, VaultInfo } from '@/types/storage'

const router = useRouter()
const settings = useSettingsStore()
const store = useSoftwareStore()
const gameStore = useGameStore()
const videoStore = useVideoStore()
const imageStore = useImageStore()
const documentsStore = useDocumentsStore()
const projectStore = useProjectStore()
const { success, error, toast } = useToast()
const loadUnits = settings.loadScanUnits
const busy = computed(() => settings.scanBusy)

const dataDir = ref('')
const vaultInfo = ref<VaultInfo | null>(null)
const boundFolders = ref<BoundModuleFolder[]>([])
const vaultBusy = ref(false)
const vaultRestartHint = ref('')

const remapOpen = ref(false)
const remapOld = ref('')
const remapNew = ref('')
const remapBusy = ref(false)
const remapPreview = ref<PathRemapPreview | null>(null)
const remapError = ref('')

const stats = ref<DataStats | null>(null)
const resetting = ref(false)
const backupRefresh = ref(0)
const subTab = ref<'usage' | 'vault' | 'backup'>('usage')

async function loadVaultInfo(): Promise<void> {
  try {
    const [info, folders] = await Promise.all([
      window.baoyi.data.vaultInfo(),
      window.baoyi.data.moduleFolders()
    ])
    vaultInfo.value = info
    boundFolders.value = folders
  } catch { /* best-effort */ }
}

function openVaultDir(): void {
  void window.baoyi.data.vaultOpen().catch((cause) => error(errorMessage(cause)))
}

function formatFolderRole(role: string): string {
  return role
    .split(' / ')
    .map((part) => tr(part))
    .join(' / ')
}

function openBoundFolder(folderPath: string): void {
  void window.baoyi.data.openBoundFolder(folderPath).catch((cause) => error(errorMessage(cause)))
}

async function migrateVault(): Promise<void> {
  if (vaultBusy.value) return
  if (!(await confirmDialog({
    title: tr('迁移资料库到新文件夹？'),
    message: tr('将把当前主数据库（baoyi.db）及图标、封面、海报、存档备份和快照安全复制到新空目录，并自动修正库内资料库路径。原目录文件会完整保留，重启抱一后切换生效。'),
    confirmText: tr('选择目标文件夹')
  }))) return
  vaultBusy.value = true
  try {
    const res = await window.baoyi.data.vaultMigrate()
    if (res.canceled || !res.switched) return
    const warnText = res.warnings.length ? tr('（注意：{p0}）', { p0: res.warnings.slice(0, 2).join('；') }) : ''
    vaultRestartHint.value = tr('资料库已安全复制到 {p0}（共 {p1} 个文件，原目录已保留）{p2}。请完全退出并重启抱一以生效。', { p0: res.vaultDir, p1: res.copiedFiles, p2: warnText })
    if (res.warnings.length) toast(res.warnings.slice(0, 2).join('；'))
    success(tr('资料库迁移已就绪，请重启应用切换'))
    await loadVaultInfo()
    backupRefresh.value++
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    vaultBusy.value = false
  }
}

async function bindVault(): Promise<void> {
  if (vaultBusy.value) return
  if (!(await confirmDialog({
    title: tr('绑定已有资料库目录？'),
    message: tr('可选择另一台电脑复制过来的资料库目录（含 baoyi.db）或一个空目录。绑定后不会修改原目录，重启抱一后生效；若换机后曾配置过加密密钥，请在新机重新填写 API Key。'),
    confirmText: tr('选择资料库文件夹')
  }))) return
  vaultBusy.value = true
  try {
    const res = await window.baoyi.data.vaultBind()
    if (res.canceled || !res.switched) return
    vaultRestartHint.value = tr('已绑定资料库目录：{p0}。请完全退出并重启抱一以载入该资料库。', { p0: res.vaultDir })
    success(tr('已绑定资料库，请重启应用生效'))
    await loadVaultInfo()
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    vaultBusy.value = false
  }
}

async function resetVaultDefault(): Promise<void> {
  if (vaultBusy.value) return
  if (!(await confirmDialog({
    title: tr('切回默认资料库位置？'),
    message: tr('将取消自定义资料库指向并切回默认目录，外部文件夹中的原数据完整保留。重启后生效。'),
    confirmText: tr('切回默认位置')
  }))) return
  vaultBusy.value = true
  try {
    const res = await window.baoyi.data.vaultResetDefault()
    vaultRestartHint.value = tr('已恢复指向默认目录：{p0}。请重启抱一以生效。', { p0: res.vaultDir })
    success(tr('已恢复默认位置，请重启应用生效'))
    await loadVaultInfo()
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    vaultBusy.value = false
  }
}

function openRemapDialog(prefillOld = ''): void {
  remapOld.value = prefillOld
  remapNew.value = ''
  remapPreview.value = null
  remapError.value = ''
  remapOpen.value = true
}

async function previewRemap(): Promise<void> {
  if (remapBusy.value) return
  remapBusy.value = true
  remapError.value = ''
  remapPreview.value = null
  try {
    remapPreview.value = await window.baoyi.data.remapPathsPreview(remapOld.value, remapNew.value)
  } catch (cause) {
    remapError.value = errorMessage(cause)
  } finally {
    remapBusy.value = false
  }
}

watch([remapOld, remapNew], () => {
  remapPreview.value = null
  remapError.value = ''
})

async function executeRemap(): Promise<void> {
  if (remapBusy.value || !remapPreview.value || remapPreview.value.totalMatches === 0) return
  const { oldPrefix, newPrefix } = remapPreview.value
  remapBusy.value = true
  remapError.value = ''
  try {
    const res = await window.baoyi.data.remapPathsApply(oldPrefix, newPrefix)
    remapOpen.value = false
    success(tr('已批量重映射 {p0} 处路径记录', { p0: res.updated }))
    if (res.warnings.length) toast(res.warnings.slice(0, 2).join('；'))
    await settings.load()
    await Promise.allSettled([
      store.reload(),
      gameStore.reload(),
      videoStore.reload(),
      imageStore.refresh(),
      documentsStore.refresh(),
      projectStore.refresh(),
      loadStats(),
      loadVaultInfo()
    ])
    backupRefresh.value++
  } catch (cause) {
    remapError.value = errorMessage(cause)
  } finally {
    remapBusy.value = false
  }
}

async function loadStats(): Promise<void> {
  stats.value = await window.baoyi.data.stats()
}

function openDataDir(): void {
  void window.baoyi.data.openDir().catch((cause) => error(errorMessage(cause)))
}

async function exportJson(): Promise<void> {
  try {
    const file = await window.baoyi.data.exportJson()
    if (file) {
      success(tr('已备份到 {p0}', { p0: file }))
      backupRefresh.value++
    }
  } catch (cause) {
    error(tr('备份失败：{p0}', { p0: errorMessage(cause) }))
  }
}

const restoringBackup = ref(false)

async function restoreJson(): Promise<void> {
  if (restoringBackup.value) return
  restoringBackup.value = true
  try {
    const result = await window.baoyi.data.restoreJson()
    if (result) success(tr('资料库已恢复，正在重启应用'))
  } catch (cause) {
    error(tr('恢复失败：{p0}', { p0: errorMessage(cause) }))
  } finally {
    restoringBackup.value = false
  }
}

async function reset(mode: 'library' | 'all'): Promise<void> {
  const shared =
    tr('将清空全部资源、项目、内容和任务记录，以及图标、封面和预览缓存。原始资源文件、存档备份及其记录保留。')
  const warning =
    mode === 'library'
      ? tr('清空识别数据，重新开始识别。\n\n{p0}\n\n保留：归档助理的对话、记忆和方法，漫画登录和偏好，个人记录及其引用快照、API Key、搜索配置、扫描目录、自定义分类、识别日志。\n已经整理过的文件夹会留在整理后的位置，整理记录清掉之后就无法再自动撤销了。\n\n确认继续？', { p0: shared })
      : tr('恢复出厂：归档助理的对话、记忆和方法，漫画登录、偏好和授权，以及个人记录、API Key、搜索配置、扫描目录、自定义分类、识别日志、整理记录都会清空，并重新走一遍引导流程。\n\n{p0}\n整理记录清掉之后就无法再自动撤销整理了。\n\n确认继续？', { p0: shared })
  if (!(await confirmDialog({
    title: mode === 'library' ? tr('清空识别数据？') : tr('恢复初始设置？'),
    message: warning,
    confirmText: mode === 'library' ? tr('清空识别数据') : tr('确认重置'),
    tone: 'danger'
  }))) return

  resetting.value = true
  try {
    const { summary } = await window.baoyi.data.reset(mode)
    await settings.load()
    await Promise.all([store.reload(), loadUnits(), loadStats(), loadVaultInfo()])

    if (mode === 'all') {
      await router.push({ name: 'onboarding' })
      window.location.reload()
      return
    }

    const keptSaves = summary.saveBackupsKept
      ? tr('；保留 {p0} 份存档备份', { p0: summary.saveBackupsKept })
      : ''
    const keptDocs = summary.recycledDocumentsKept
      ? tr('；保留 {p0} 份回收站待还原资料', { p0: summary.recycledDocumentsKept })
      : ''
    const notice =
      tr('已清空 {p0} 个软件条目、{p1} 个游戏条目、', { p0: summary.software, p1: summary.games }) +
      tr('{p0} 个影视条目（{p1} 集）、{p2} 个项目、', { p0: summary.videos, p1: summary.episodes, p2: summary.projects }) +
      tr('{p0} 个目录记录、{p1} 个图标、{p2} 张封面、', { p0: summary.units, p1: summary.icons, p2: summary.covers }) +
      tr('{p0} 张海报{p1}', { p0: summary.posters, p1: keptSaves + keptDocs })
    try {
      sessionStorage.setItem('baoyi.postResetNotice', notice)
    } catch { /* best-effort */ }
    success(notice)
    window.location.reload()
  } catch (err) {
    error(tr('重置失败：{p0}', { p0: errorMessage(err) }))
  } finally {
    resetting.value = false
  }
}

onMounted(async () => {
  dataDir.value = await window.baoyi.data.dir()
  await Promise.all([loadStats(), loadVaultInfo()])
})
onActivated(() => {
  void Promise.all([loadStats(), loadVaultInfo()])
})
watch(subTab, (next) => {
  if (next === 'vault') void loadVaultInfo()
})
</script>

<template>
<nav class="data-subtabs" role="tablist" :aria-label="$t('数据管理分区')">
  <button
    id="data-tab-usage"
    type="button"
    role="tab"
    class="data-subtabs__item"
    :aria-selected="subTab === 'usage'"
    aria-controls="data-panel-usage"
    @click="subTab = 'usage'"
    @keydown.right.prevent="subTab = 'vault'"
    @keydown.left.prevent="subTab = 'backup'"
  >
    {{ $t("空间占用") }}
  </button>
  <button
    id="data-tab-vault"
    type="button"
    role="tab"
    class="data-subtabs__item"
    :aria-selected="subTab === 'vault'"
    aria-controls="data-panel-vault"
    @click="subTab = 'vault'"
    @keydown.right.prevent="subTab = 'backup'"
    @keydown.left.prevent="subTab = 'usage'"
  >
    {{ $t("资料库与路径迁移") }}
  </button>
  <button
    id="data-tab-backup"
    type="button"
    role="tab"
    class="data-subtabs__item"
    :aria-selected="subTab === 'backup'"
    aria-controls="data-panel-backup"
    @click="subTab = 'backup'"
    @keydown.right.prevent="subTab = 'usage'"
    @keydown.left.prevent="subTab = 'vault'"
  >
    {{ $t("备份、快照与重置") }}
  </button>
</nav>

<div v-show="subTab === 'usage'" id="data-panel-usage" role="tabpanel" aria-labelledby="data-tab-usage">
  <StorageUsagePanel :refresh-key="backupRefresh" @storage-changed="backupRefresh++" />

  <section class="panel">
    <h2 class="sec-head">{{ $t("全库统计") }}</h2>
    <ul v-if="stats" class="tally">
      <li><b>{{ stats.software }}</b><span>{{ $t("软件条目") }}</span></li>
      <li><b>{{ stats.games }}</b><span>{{ $t("游戏条目") }}</span></li>
      <li><b>{{ stats.videos }}</b><span>{{ $t("影视条目") }}</span></li>
      <li><b>{{ stats.images }}</b><span>{{ $t("图片 / 漫画") }}</span></li>
      <li><b>{{ stats.documents }}</b><span>{{ $t("文库资料") }}</span></li>
      <li><b>{{ formatBytes(stats.dbBytes) }}</b><span>{{ $t("数据库") }}</span></li>
      <li><b>{{ stats.icons }}</b><span>{{ $t("图标缓存") }}</span></li>
      <li><b>{{ formatBytes(stats.iconBytes) }}</b><span>{{ $t("图标占用") }}</span></li>
      <li><b>{{ stats.covers }}</b><span>{{ $t("游戏封面") }}</span></li>
      <li><b>{{ formatBytes(stats.coverBytes) }}</b><span>{{ $t("封面占用") }}</span></li>
      <li><b>{{ stats.posters }}</b><span>{{ $t("影视海报") }}</span></li>
      <li><b>{{ formatBytes(stats.posterBytes) }}</b><span>{{ $t("海报占用") }}</span></li>
    </ul>
    <p v-if="stats" class="hint hint--block">{{ $t("另有 {p0} 条季集记录、{p1} 条目录记录、{p2} 条识别日志。图标是缓存，重新提取即可恢复；封面与海报属于资料资产，仅在清空条目时才一并移除。", {p0: (stats.episodes), p1: (stats.units), p2: (stats.logs)}) }}</p>
  </section>
</div>

<div v-show="subTab === 'vault'" id="data-panel-vault" role="tabpanel" aria-labelledby="data-tab-vault">
  <section class="panel">
    <h2 class="sec-head">{{ $t("资料库位置与迁移") }}</h2>
    <div class="datadir">
      <span class="datadir__label">{{ $t("当前资料库") }}</span>
      <button class="datadir__path mono truncate" :title="vaultInfo?.vaultDir || dataDir" @click="openVaultDir">
        {{ vaultInfo?.vaultDir || dataDir || $t('读取中…') }}
      </button>
      <button class="btn btn--subtle" :title="$t('在资源管理器中打开')" @click="openVaultDir">
        <FolderOpen :size="14" />
      </button>
    </div>
    <div v-if="vaultInfo && !vaultInfo.sameDirectory" class="datadir datadir--sub">
      <span class="datadir__label">{{ $t("本机缓存目录") }}</span>
      <button class="datadir__path mono truncate" :title="vaultInfo.cacheDir" @click="openDataDir">
        {{ vaultInfo.cacheDir }}
      </button>
      <button class="btn btn--subtle" :title="$t('打开本机缓存目录')" @click="openDataDir">
        <FolderOpen :size="14" />
      </button>
    </div>
    <p class="sec-desc">{{ $t("资料库目录存放主数据库（baoyi.db）、图标、封面、海报、存档备份与升级快照；可随时迁至非系统盘（如 E:\\抱一资料库）或在新机一键绑定已有资料库。所有数据均留在本地，不上传。") }}</p>

    <p v-if="vaultRestartHint" class="vault-restart-banner" role="status">{{ vaultRestartHint }}</p>
    <p v-else-if="vaultInfo?.pendingVaultDir" class="vault-restart-banner" role="status">
      {{ $t("已预约切换资料库到 {p0}，重启抱一后生效。", { p0: vaultInfo.pendingVaultDir }) }}
    </p>

    <div class="row">
      <button v-if="!vaultInfo?.isPortable && !vaultInfo?.isExplicitUserData" class="btn btn--ghost" :disabled="vaultBusy || resetting" @click="migrateVault">
        <FolderInput :size="14" />{{ $t("迁移资料库到新目录") }}
      </button>
      <button v-if="!vaultInfo?.isPortable && !vaultInfo?.isExplicitUserData" class="btn btn--ghost" :disabled="vaultBusy || resetting" @click="bindVault">
        <FolderSync :size="14" />{{ $t("绑定已有资料库") }}
      </button>
      <button v-if="vaultInfo?.isCustomVault && !vaultInfo?.isPortable && !vaultInfo?.isExplicitUserData" class="btn btn--subtle" :disabled="vaultBusy || resetting" @click="resetVaultDefault">
        {{ $t("切回默认位置") }}
      </button>
      <button class="btn btn--ghost" :disabled="vaultBusy || resetting" @click="openRemapDialog()">
        <ArrowRightLeft :size="14" />{{ $t("盘符 / 根路径批量重映射") }}
      </button>
    </div>
    <p class="hint hint--block">{{ $t("换机或更换移动硬盘盘符后，可用「盘符 / 根路径批量重映射」一次性修正库内和设置中的旧路径前缀。") }}</p>
  </section>

  <section class="panel">
    <h2 class="sec-head">{{ $t("已绑定的各模块目录") }}</h2>
    <p class="sec-desc">{{ $t("以下路径随资料库（baoyi.db）一起保存；换机或调整盘符后，可直接点某一行右侧的「重映射」快速填入旧前缀。") }}</p>
    <ul v-if="boundFolders.length" class="bound-list">
      <li v-for="folder in boundFolders" :key="`${folder.module}:${folder.role}:${folder.path}`" class="bound-row">
        <div class="bound-row__main">
          <div class="bound-row__meta">
            <span class="bound-row__mod">{{ $t(folder.label) }}</span>
            <span class="bound-row__role">{{ formatFolderRole(folder.role) }}</span>
            <span v-if="folder.childCount" class="bound-row__sub">{{ $t("含 {p0} 个子目录", { p0: folder.childCount }) }}</span>
          </div>
          <span class="bound-row__path mono truncate" :title="folder.path">{{ folder.path }}</span>
        </div>
        <div class="bound-row__actions">
          <button type="button" class="btn btn--subtle" :title="$t('在资源管理器中打开')" @click="openBoundFolder(folder.path)">
            <FolderOpen :size="13" />{{ $t("打开") }}
          </button>
          <button type="button" class="btn btn--subtle" :title="$t('将此目录填入重映射旧前缀')" @click="openRemapDialog(folder.path)">
            <ArrowRightLeft :size="13" />{{ $t("重映射") }}
          </button>
        </div>
      </li>
    </ul>
    <p v-else class="hint">{{ $t("当前尚未在各模块中绑定业务目录。") }}</p>
  </section>
</div>

<div v-show="subTab === 'backup'" id="data-panel-backup" role="tabpanel" aria-labelledby="data-tab-backup">
  <section class="panel">
    <h2 class="sec-head">{{ $t("JSON 备份与恢复") }}</h2>
    <div class="row">
      <button class="btn btn--ghost" @click="exportJson">
        <Download :size="14" />{{ $t("备份全部资料（JSON）") }}</button>
      <button class="btn btn--ghost" :disabled="restoringBackup || resetting" @click="restoreJson">
        <FolderOpen :size="14" />
        {{ restoringBackup ? $t('正在恢复…') : $t('从备份恢复') }}
      </button>
    </div>
    <p class="hint hint--block">{{ $t("JSON 备份全部品类的资料、观看记录和任务记录，不包含资源文件或 API 配置。恢复前会预览并自动备份当前数据库，确认后重启应用。") }}</p>
  </section>

  <LibrarySafetyPanel :refresh-key="backupRefresh" @storage-changed="backupRefresh++" />

  <section class="panel panel--danger">
    <h2 class="sec-head">{{ $t("重置") }}</h2>
    <p class="sec-desc">{{ $t("两个操作都") }}<b>{{ $t("只清空抱一内的库记录，不会删除磁盘上的任何本地原文件") }}</b>{{ $t("。第一个操作会保留 API 配置、扫描目录与存档备份。") }}</p>

    <div class="row">
      <button class="btn btn--ghost" :disabled="busy || resetting" @click="reset('library')">
        <Eraser :size="14" />{{ $t("清空全库记录") }}</button>
      <span class="hint">{{ $t("清空全部模块的条目、项目与任务记录（保留本地原文件与设置）") }}</span>
    </div>

    <div class="row row--gap">
      <button class="btn btn--danger" :disabled="busy || resetting" @click="reset('all')">
        <RotateCcw :size="14" />{{ $t("恢复出厂") }}</button>
      <span class="hint">{{ $t("连设置、分类、日志一起清，重走引导流程") }}</span>
    </div>
  </section>
</div>

<ProjectDialog v-if="remapOpen" :title="$t('盘符 / 根路径批量重映射')" :busy="remapBusy" wide @close="remapOpen = false">
  <div class="ws remap-dialog">
    <p class="ws-muted">{{ $t("换机或更换移动硬盘盘符后，将库内和设置中匹配旧前缀的路径一次性替换为新前缀（按完整路径段匹配，不会误伤 E:\\视频2 这类相近目录）。") }}</p>
    <div class="remap-inputs">
      <label>
        <span>{{ $t("旧路径前缀") }}</span>
        <input v-model="remapOld" class="input" :placeholder="$t('例如：E:\\视频')" :disabled="remapBusy" />
      </label>
      <label>
        <span>{{ $t("新路径前缀") }}</span>
        <input v-model="remapNew" class="input" :placeholder="$t('例如：F:\\视频')" :disabled="remapBusy" />
      </label>
    </div>
    <p v-if="remapError" class="ws-error" role="alert">{{ $systemMessage(remapError) }}</p>
    <div class="row">
      <button type="button" class="btn btn--ghost" :disabled="remapBusy || !remapOld.trim() || !remapNew.trim()" @click="previewRemap">
        {{ remapBusy ? $t('预览中…') : $t('生成影响预览') }}
      </button>
    </div>
    <div v-if="remapPreview" class="remap-preview">
      <p><strong>{{ $t("预计更新 {p0} 处路径记录", { p0: remapPreview.totalMatches }) }}</strong></p>
      <ul v-if="remapPreview.byTable.length" class="remap-counts">
        <li v-for="row in remapPreview.byTable" :key="row.label">{{ row.label }}：{{ row.count }}</li>
      </ul>
      <div v-if="remapPreview.samples.length" class="remap-samples">
        <div v-for="(s, idx) in remapPreview.samples" :key="idx" class="remap-sample mono">
          <span>{{ s.before }}</span> → <strong>{{ s.after }}</strong>
        </div>
      </div>
      <p v-if="remapPreview.totalMatches === 0" class="ws-muted">{{ $t("当前资料库中没有匹配该旧前缀的路径。") }}</p>
    </div>
  </div>
  <template #footer>
    <div class="ws">
      <button type="button" class="btn btn--subtle" @click="remapOpen = false">{{ $t("取消") }}</button>
      <button
        type="button"
        class="btn btn--primary"
        :disabled="remapBusy || !remapPreview || remapPreview.totalMatches === 0"
        @click="executeRemap"
      >
        {{ $t("确认批量重映射") }}
      </button>
    </div>
  </template>
</ProjectDialog>
</template>

<style scoped src="../settings.css"></style>
<style scoped>
.data-subtabs {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 4px;
  margin-bottom: 14px;
  border: 1px solid var(--divider);
  border-radius: 10px;
  background: var(--bg-card);
}
.data-subtabs__item {
  padding: 7px 14px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-sub);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.data-subtabs__item:hover {
  color: var(--text-main);
  background: var(--hover-surface);
}
.data-subtabs__item[aria-selected='true'] {
  background: var(--active-surface);
  color: var(--accent-ink);
}
.panel--danger {
  border-color: color-mix(in srgb, var(--danger) 22%, var(--divider));
}
.datadir--sub {
  margin-top: 6px;
  opacity: 0.85;
}
.vault-restart-banner {
  margin: 4px 0 8px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--active-surface);
  color: var(--accent-ink);
  font-size: 12.5px;
  line-height: 1.6;
}
.tally {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(104px, 1fr));
  gap: 8px;
}
.bound-list {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.bound-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 9px 11px;
  border-radius: var(--radius-input);
  border: 1px solid var(--divider);
  background: var(--bg-main);
}
.bound-row__main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.bound-row__meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.bound-row__mod {
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
  font-size: 11px;
  font-weight: 500;
}
.bound-row__role {
  font-size: 12px;
  color: var(--text-sub);
}
.bound-row__sub {
  font-size: 11px;
  color: var(--text-faint);
}
.bound-row__path {
  font-size: 12px;
  color: var(--text-main);
  min-width: 0;
}
.bound-row__actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
@media (max-width: 680px) {
  .bound-row {
    grid-template-columns: 1fr;
  }
}
.remap-dialog {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.remap-inputs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.remap-inputs label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12.5px;
  color: var(--text-sub);
}
.remap-preview {
  padding: 12px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--bg-main);
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12.5px;
}
.remap-counts {
  margin: 0;
  padding-left: 18px;
  color: var(--text-sub);
}
.remap-samples {
  max-height: 200px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  color: var(--text-sub);
}
.remap-sample {
  overflow-wrap: anywhere;
}
</style>
