<script setup lang="ts">
import { tr } from "../../../i18n/index.ts"

import { confirmDialog } from '@/composables/useDialog'
import { computed, onActivated, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { activeModule } from '@/composables/useModules'
import { ChevronDown, FolderOpen, FolderPlus, FolderSync, FolderTree, Loader2, RotateCcw, Trash2 } from 'lucide-vue-next'
import TagBadge from '@/components/ui/TagBadge.vue'
import GameOrganizeDialog from '@/components/game/GameOrganizeDialog.vue'
import { useToast } from '@/composables/useToast'
import { useSettingsStore } from '@/stores/settings'
import { useSoftwareStore } from '@/stores/software'
import { useGameStore } from '@/stores/game'
import { errorMessage } from '@/utils'
import type { GameOrganizePlan, OrganizePlan } from '@/types'

const router = useRouter()
const settings = useSettingsStore()
const store = useSoftwareStore()
const gameStore = useGameStore()
const { success, error, toast } = useToast()

/* ------------------------------ 目录整理 ------------------------------ */

const organizeRoot = computed(() => settings.settings.organize_root)
const gameOrganizeRoot = computed(() => settings.settings.game_organize_root || '')
const gamePlans = ref<GameOrganizePlan[]>([])
const openGamePlan = ref('')
const undoingGame = ref('')
const showGameOrganizeDialog = ref(false)

async function pickVideoOrganizeRoot(): Promise<void> {
  try {
    const folder = await window.baoyi.videoOrganize.pickDirectory()
    if (folder) { await settings.patch({ video_organize_root: folder }); success(tr("已保存影视整理根目录")) }
  } catch (cause) { error(errorMessage(cause)) }
}

async function loadGamePlans(): Promise<void> {
  try {
    gamePlans.value = await window.baoyi.game.organizePlans()
  } catch (cause) {
    gamePlans.value = []
    error(errorMessage(cause))
  }
}

async function pickGameOrganizeRoot(): Promise<void> {
  try {
    const folder = await window.baoyi.game.pickOrganizeRoot()
    if (!folder) return
    await settings.patch({ game_organize_root: folder })
    success(tr('已保存游戏整理目标目录'))
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function clearGameOrganizeRoot(): Promise<void> {
  try {
    await settings.patch({ game_organize_root: '' })
    success(tr('已清除游戏整理目标目录'))
  } catch (cause) {
    error(errorMessage(cause))
  }
}

function gamePlanTally(p: GameOrganizePlan) {
  return {
    moved: p.steps.filter((s) => s.ok).length,
    remainingUndo: p.steps.filter((s) => s.ok && !s.undone).length,
    failed: p.steps.filter((s) => !s.ok).length
  }
}

async function undoGamePlan(p: GameOrganizePlan): Promise<void> {
  if (undoingGame.value) return
  const t = gamePlanTally(p)
  const ok = await confirmDialog({
    title: tr('撤销这次游戏目录整理？'),
    message: tr('将把本次移动过的 {p0} 个游戏目录原路搬回并同步更新路径。', { p0: t.remainingUndo }),
    confirmText: tr('确认撤销')
  })
  if (!ok) return
  undoingGame.value = p.id
  try {
    const r = await window.baoyi.game.organizeUndo(p.id)
    await Promise.all([loadGamePlans(), gameStore.reload()])
    if (r.failed > 0) {
      error(tr('已撤回 {p0} 款，{p1} 款失败：{p2}', { p0: r.restored, p1: r.failed, p2: r.notes.slice(0, 2).join('；') }))
      return
    }
    success(tr('已原路撤回 {p0} 款游戏目录', { p0: r.restored }))
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    undoingGame.value = ''
  }
}

async function onGameOrganizeDone(): Promise<void> {
  await Promise.all([loadGamePlans(), gameStore.reload()])
}

const plans = ref<OrganizePlan[]>([])
const openPlan = ref('')
const undoing = ref('')

async function loadPlans(): Promise<void> {
  plans.value = await window.baoyi.organize.plans()
}

async function pickOrganizeRoot(): Promise<void> {
  const dir = await window.baoyi.organize.pickRoot()
  if (!dir) return
  if (settings.settings.software_scan_dirs.some((d) => dir.toLowerCase().startsWith(d.toLowerCase()))) {
    toast(tr("这个目录在扫描范围里，整理进去的软件下次扫描会被重复发现。建议换一个"))
  }
  await settings.patch({ organize_root: dir })
  success(tr("整理目标目录已保存"))
}

async function clearOrganizeRoot(): Promise<void> {
  await settings.patch({ organize_root: '' })
}

function planTally(p: OrganizePlan) {
  return {
    moved: p.steps.filter((s) => s.ok && s.type === 'move').length,
    linked: p.steps.filter((s) => s.ok && s.type === 'junction').length,
    failed: p.steps.filter((s) => !s.ok).length
  }
}

async function undoPlan(p: OrganizePlan): Promise<void> {
  if (undoing.value) return
  const t = planTally(p)
  const ok = await confirmDialog({
    title: tr('撤销这次整理？'),
    message: tr("移动过的 {p0} 个文件夹将搬回原位置，建立的 {p1} 个目录链接将被移除（真实文件不受影响）。", { p0: t.moved, p1: t.linked }),
    confirmText: tr('确认撤销')
  })
  if (!ok) return

  undoing.value = p.id
  try {
    const r = await window.baoyi.organize.undo(p.id)
    await Promise.all([loadPlans(), store.reload()])
    if (r.failed > 0) {
      error(tr("撤销完成 {p0} 条，{p1} 条失败：{p2}", { p0: r.restored, p1: r.failed, p2: r.notes.slice(0, 2).join('；') }))
      return
    }
    success(tr("已还原 {p0} 条", { p0: r.restored }))
  } finally {
    undoing.value = ''
  }
}

function refreshCurrentPlans(): void {
  if (activeModule.value === 'game') void loadGamePlans()
  else if (activeModule.value === 'software') void loadPlans()
}

watch(activeModule, () => {
  openGamePlan.value = ''
  openPlan.value = ''
  refreshCurrentPlans()
})
onMounted(refreshCurrentPlans)
onActivated(refreshCurrentPlans)
</script>

<template>
<template v-if="activeModule === 'video'">
<section class="panel"><h2>{{ $t("影视整理目录") }}</h2><p class="sec-desc">{{ $t("指定一个视频库总目录。统一移动和整理合集时，会在此目录下按「类型 / 分组 / 作品文件夹」自动建子目录（未分组的直接放在对应类型目录下）。") }}</p><div class="row"><span class="hint mono">{{ settings.settings.video_organize_root || $t('尚未设置') }}</span><button type="button" class="btn btn--ghost" @click="pickVideoOrganizeRoot"><FolderOpen :size="14" />{{ $t("选择整理根目录") }}</button></div></section>
</template>
<template v-else-if="activeModule === 'game'">
<section class="panel">
  <div class="sec-head">
    <h2>{{ $t("游戏整理目标目录") }}</h2>
    <button type="button" class="btn btn--ghost" @click="pickGameOrganizeRoot">
      <FolderPlus :size="14" />
      {{ gameOrganizeRoot ? $t('换一个') : $t('选择目录') }}
    </button>
  </div>
  <p class="sec-desc">{{ $t("抱一会按「目标目录 / 游戏分类 / 原游戏文件夹」归置游戏，同盘毫秒级移动，跨盘逐文件校验后清理原目录，并自动同步主程序路径、目录内关联文件与存档路径。") }}</p>

  <div v-if="gameOrganizeRoot" class="datadir">
    <span class="datadir__label">{{ $t("目标位置") }}</span>
    <span class="datadir__path mono truncate" :title="gameOrganizeRoot">{{ gameOrganizeRoot }}</span>
    <button type="button" class="btn btn--subtle" :aria-label="$t('清除游戏整理目标目录')" :title="$t('清除')" @click="clearGameOrganizeRoot">
      <Trash2 :size="14" />
    </button>
  </div>
  <p v-else class="empty-line">{{ $t("尚未预设默认目录，可先在上方选择一个目标目录，或直接点下方按钮在预览弹窗中临时选择。") }}</p>

  <div class="row">
    <button type="button" class="btn btn--primary" @click="showGameOrganizeDialog = true">
      <FolderSync :size="14" />{{ $t("预览并整理游戏目录") }}
    </button>
    <span class="hint">{{ $t("会先列出每款游戏的移动方案并保护共用目录，确认后才移动") }}</span>
  </div>
</section>

<section class="panel">
  <div class="sec-head">
    <h2>{{ $t("游戏整理历史") }}</h2>
    <span class="hint">{{ $t("{p0} 次", { p0: gamePlans.length }) }}</span>
  </div>
  <p class="sec-desc">{{ $t("每次移动都会完整记录原路径与目标路径，支持一键原路撤回。") }}</p>

  <ul v-if="gamePlans.length" class="plans">
    <li v-for="p in gamePlans" :key="p.id">
      <div class="plans__line">
        <button
          type="button"
          class="plans__toggle"
          :aria-expanded="openGamePlan === p.id"
          @click="openGamePlan = openGamePlan === p.id ? '' : p.id"
        >
          <ChevronDown :size="13" :class="['chev', { 'chev--open': openGamePlan === p.id }]" />
          <span>{{ new Date(p.created_at).toLocaleString('sv') }}</span>
        </button>
        <span class="plans__sum">
          {{ $t("移动 {p0} 款", { p0: gamePlanTally(p).moved }) }}
          <span v-if="gamePlanTally(p).failed > 0" class="bad">{{ $t("失败 {p0}", { p0: gamePlanTally(p).failed }) }}</span>
        </span>
        <TagBadge v-if="p.undone_at > 0" :label="$t('已撤销')" tone="muted" />
        <TagBadge v-else-if="gamePlanTally(p).remainingUndo === 0" :label="$t('未移动')" tone="muted" />
        <button
          v-else
          type="button"
          class="btn btn--subtle"
          :disabled="Boolean(undoingGame)"
          @click="undoGamePlan(p)"
        >
          <Loader2 v-if="undoingGame === p.id" :size="13" class="spin" />
          <RotateCcw v-else :size="13" />{{ $t("撤销") }}
        </button>
      </div>

      <ul v-if="openGamePlan === p.id" class="steps">
        <li v-for="(s, i) in p.steps" :key="i" :class="{ bad: !s.ok }">
          <span class="steps__type">{{ s.scope === 'file' ? $t('文件') : $t('目录') }}</span>
          <span class="steps__name truncate" :title="s.name">{{ s.name }}</span>
          <span class="steps__path steps__path--wrap mono">
            <span>{{ s.from }}</span>
            <span>→ {{ s.to }}</span>
          </span>
          <span v-if="s.note" class="steps__note">{{ $systemMessage(s.note) }}</span>
        </li>
      </ul>
    </li>
  </ul>
  <p v-else class="empty-line">{{ $t("还没有整理过游戏目录。") }}</p>
</section>
<GameOrganizeDialog v-if="showGameOrganizeDialog" @close="showGameOrganizeDialog = false" @done="onGameOrganizeDone" />
</template>
<template v-else>
<section class="panel">
  <div class="sec-head">
    <h2>{{ $t("整理目标目录") }}</h2>
    <button type="button" class="btn btn--ghost" @click="pickOrganizeRoot">
      <FolderPlus :size="14" />
      {{ organizeRoot ? $t('换一个') : $t('选择目录') }}
    </button>
  </div>
  <p class="sec-desc">{{ $t("抱一会把软件按分类归置到这个目录下，比如") }}<span class="mono">{{ $t("E:\\Toolkit\\逆向分析\\x64dbg\\") }}</span>{{ $t("。 它和扫描目录是") }}<b>{{ $t("分开的") }}</b>{{ $t("—— 扫描是「去哪里找」，这里是「归到哪里去」， 把整理目标也加进扫描列表只会让下一轮重扫把搬进来的软件再发现一遍。") }}</p>

  <div v-if="organizeRoot" class="datadir">
    <span class="datadir__label">{{ $t("目标位置") }}</span>
    <span class="datadir__path mono truncate" :title="organizeRoot">{{ organizeRoot }}</span>
    <button type="button" class="btn btn--subtle" :aria-label="$t('清除')" :title="$t('清除')" @click="clearOrganizeRoot">
      <Trash2 :size="14" />
    </button>
  </div>
  <p v-else class="empty-line">{{ $t("还没有设置，整理功能需要先指定一个目标目录。") }}</p>

  <div class="row">
    <button
      type="button"
      class="btn btn--primary"
      :disabled="!organizeRoot"
      @click="router.push({ name: 'organize' })"
    >
      <FolderTree :size="14" />{{ $t("开始整理") }}</button>
    <span class="hint">{{ $t("会先出一份方案给你逐条过目，不会直接动文件") }}</span>
  </div>

  <p class="sec-desc sec-desc--foot">{{ $t("绿色软件会被") }}<b>{{ $t("剪切") }}</b>{{ $t("到目标目录并把文件夹名规范成英文正式名。 安装版默认只在目标目录里放一个目录快捷链接指向原安装位置 —— 装过的软件在注册表里留着固定路径，搬走就坏了。 识别时判定为「可安全移动」的安装版也会剪切，但执行前会再查一遍注册表引用， 发现问题会在方案里标出来由你决定。") }}</p>
</section>

<section class="panel">
  <div class="sec-head">
    <h2>{{ $t("整理历史") }}</h2>
    <span class="hint">{{ $t("{p0} 次", {p0: (plans.length)}) }}</span>
  </div>
  <p class="sec-desc">{{ $t("每次整理都完整记下动过哪些目录，所以任何一次都能原路撤回。 想撤就趁记录还在 —— 它会跟着「清空识别数据」一起清掉。") }}</p>

  <ul v-if="plans.length" class="plans">
    <li v-for="p in plans" :key="p.id">
      <div class="plans__line">
        <button
          type="button"
          class="plans__toggle"
          :aria-expanded="openPlan === p.id"
          @click="openPlan = openPlan === p.id ? '' : p.id"
        >
          <ChevronDown :size="13" :class="['chev', { 'chev--open': openPlan === p.id }]" />
          <span>{{ new Date(p.created_at).toLocaleString('sv') }}</span>
        </button>
        <span class="plans__sum">{{ $t("移动 {p0} 链接 {p1}", {p0: (planTally(p).moved), p1: (planTally(p).linked)}) }}<span v-if="planTally(p).failed > 0" class="bad">{{ $t("失败 {p0}", {p0: (planTally(p).failed)}) }}
          </span>
        </span>
        <TagBadge v-if="p.undone_at > 0" :label="$t('已撤销')" tone="muted" />
        <button
          v-else
          type="button"
          class="btn btn--subtle"
          :disabled="Boolean(undoing)"
          @click="undoPlan(p)"
        >
          <Loader2 v-if="undoing === p.id" :size="13" class="spin" />
          <RotateCcw v-else :size="13" />{{ $t("撤销") }}</button>
      </div>

      <ul v-if="openPlan === p.id" class="steps">
        <li v-for="(s, i) in p.steps" :key="i" :class="{ bad: !s.ok }">
          <span class="steps__type">{{ s.type === 'move' ? $t('移动') : $t('链接') }}</span>
          <span class="steps__name truncate" :title="s.name">{{ s.name }}</span>
          <span class="steps__path steps__path--wrap mono">
            <span>{{ s.from }}</span>
            <span>→ {{ s.to }}</span>
          </span>
          <span v-if="s.note" class="steps__note">{{ $systemMessage(s.note) }}</span>
        </li>
      </ul>
    </li>
  </ul>
  <p v-else class="empty-line">{{ $t("还没有整理过。") }}</p>
</section>
</template>
</template>

<style scoped src="../settings.css"></style>
<style scoped>
.chev {
  flex: none;
  color: var(--text-faint);
  transition: transform var(--t-fast) ease;
}

.chev--open {
  transform: rotate(180deg);
}

.plans {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.plans li {
  padding: 9px 10px;
  border-radius: var(--radius-input);
  background: var(--bg-main);
  border: 1px solid var(--divider);
}

.plans__line {
  display: flex;
  align-items: center;
  gap: 10px;
}

.plans__toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-tag);
  color: var(--text-sub);
  font-variant-numeric: tabular-nums;
  transition: color var(--t-fast) ease;
}

.plans__toggle:hover {
  color: var(--text-main);
}

.plans__sum {
  margin-left: auto;
  font-size: var(--fs-tag);
  color: var(--text-faint);
  white-space: nowrap;
}

.plans__sum .bad {
  color: var(--danger);
}

.steps {
  list-style: none;
  margin: 9px 0 0;
  padding: 9px 0 0;
  border-top: 1px solid var(--divider);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.steps li {
  display: grid;
  grid-template-columns: auto minmax(0, 140px) minmax(0, 1fr);
  gap: 8px;
  align-items: start;
  padding: 0;
  border: none;
  background: none;
  font-size: 11px;
}

.steps__type {
  color: var(--text-sub);
  white-space: nowrap;
}

.steps__name {
  color: var(--text-main);
}

.steps__path {
  color: var(--text-sub);
}

.steps__path--wrap {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-wrap: anywhere;
  line-height: 1.4;
}

.steps li.bad .steps__name {
  color: var(--danger);
}

.steps__note {
  grid-column: 2 / -1;
  color: var(--warning-ink, var(--warning));
  line-height: 1.6;
}
</style>
