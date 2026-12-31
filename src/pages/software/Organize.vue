<script setup lang="ts">
import { tr } from "../../i18n/index.ts"

import { confirmDialog } from '@/composables/useDialog'
/**
 * 整理预览面板。
 *
 * 整理是这个程序里唯一会改动用户磁盘的操作，所以它不能像别的功能那样「点了就做」。
 * 这一页的全部意义是：在动手之前，把每一条要发生什么摊开给用户看，并且让他
 * 逐条改得了主意。底部那个「执行整理」是全程唯一一个不可逆的按钮。
 */
import { computed, onMounted, ref } from 'vue'
import { onBeforeRouteLeave, useRouter } from 'vue-router'
import { AlertTriangle, ArrowLeft, ChevronDown, FolderTree, Leaf, Link2, Loader2, RotateCcw } from 'lucide-vue-next'
import TagBadge from '@/components/ui/TagBadge.vue'
import OrganizedSoftware from '@/components/software/OrganizedSoftware.vue'
import { useOrganize } from '@/composables/useOrganize'
import { useToast } from '@/composables/useToast'
import { useCategoriesStore } from '@/stores/categories'
import { useSoftwareStore } from '@/stores/software'
import type { OrganizeAction, OrganizeEntry, OrganizePlan, OrganizeResult, OrganizedEntry, OrganizeSyncReport } from '@/types'
import { errorMessage } from '@/utils'

const router = useRouter()
const categories = useCategoriesStore()
const store = useSoftwareStore()
const { success, error, toast } = useToast()
const organize = useOrganize()

const entries = ref<OrganizeEntry[]>([])
const root = ref('')
const loading = ref(true)
const completed = ref<OrganizeResult | null>(null)
const active = ref<'pending' | 'organized' | 'history'>('pending')
const organizedEntries = ref<OrganizedEntry[]>([])
const plans = ref<OrganizePlan[]>([])
const openPlan = ref('')
const undoing = ref('')
const syncReport = ref<OrganizeSyncReport | null>(null)
const selectedLinks = ref<string[]>([])
const actionBusy = ref(false)
const refreshing = ref(false)
const busy = computed(() => loading.value || actionBusy.value || refreshing.value || organize.running.value || !!undoing.value)
onBeforeRouteLeave(() => { if (actionBusy.value || refreshing.value || organize.running.value || !!undoing.value) { toast(tr("目录操作尚未结束，请稍后再离开")); return false } return true })

const ACTIONS: Array<{ value: OrganizeAction; label: string }> = [
  { value: 'move', get label() { return tr("剪切移动") } },
  { value: 'junction', get label() { return tr("创建链接") } },
  { value: 'skip', get label() { return tr("跳过") } }
]

/** 进不来预览时的原因。空串 = 正常 */
const loadError = ref('')

async function load(): Promise<void> {
  const [preview, organized, history] = await Promise.all([
    organize.preview(),
    organize.organized(),
    window.baoyi.organize.plans()
  ])
  root.value = preview.root
  entries.value = preview.entries
  organizedEntries.value = organized.entries
  plans.value = history
}

function planTally(p: OrganizePlan) {
  return {
    moved: p.steps.filter((s) => s.ok && s.type === 'move').length,
    linked: p.steps.filter((s) => s.ok && s.type === 'junction').length,
    failed: p.steps.filter((s) => !s.ok).length
  }
}

async function undoPlan(p: OrganizePlan): Promise<void> {
  const t = planTally(p)
  const ok = await confirmDialog({
    title: tr('撤销这次整理？'),
    message: tr("移动过的 {p0} 个文件夹将搬回原位置，建立的 {p1} 个目录链接将被移除（真实文件不受影响）。", {p0: (t.moved), p1: (t.linked)}),
    confirmText: tr('确认撤销')
  })
  if (!ok) return

  undoing.value = p.id
  try {
    const r = await window.baoyi.organize.undo(p.id)
    await Promise.all([load(), store.reload()])
    if (r.failed > 0) {
      error(tr("撤销完成 {p0} 条，{p1} 条失败：{p2}", {p0: (r.restored), p1: (r.failed), p2: (r.notes.slice(0, 2).join('；'))}))
      return
    }
    success(tr("已还原 {p0} 条", {p0: (r.restored)}))
  } catch (err) {
    error(errorMessage(err))
  } finally {
    undoing.value = ''
  }
}

async function initialLoad(): Promise<void> {
  loading.value = true
  try {
    syncReport.value = await organize.sync()
    selectedLinks.value = []
    await Promise.all([categories.load('software'), load(), store.reload()])
    loadError.value = ''
  } catch (err) {
    // 不接错的话预览失败就是一个空页面，还会因为 root 是空串而显示
    // 「还没有设置整理目标目录」—— 把加载失败说成了配置没做
    loadError.value = errorMessage(err)
  } finally {
    loading.value = false
  }
}

onMounted(initialLoad)

/** A local mutation needs one fresh record, not a directory sync or a new page instance. */
async function refreshEntry(id: string): Promise<void> {
  refreshing.value = true
  try {
    const previous = organizedEntries.value.find(e => e.software_id === id)
    const result = await organize.organized([id])
    const updated = result.entries.find(e => e.software_id === id)
    const pending = !updated && !previous?.is_archived ? (await organize.preview([id])).entries : []
    organizedEntries.value = organizedEntries.value.filter(e => e.software_id !== id)
    if (updated) organizedEntries.value.push(updated)
    organizedEntries.value.sort((a, b) => a.folder_category.localeCompare(b.folder_category, 'zh') || a.name.localeCompare(b.name, 'zh'))
    entries.value = [...entries.value.filter(e => e.software_id !== id), ...pending]
    await Promise.all([categories.load('software'), store.reload()])
  } catch (cause) { error(tr("操作后读取条目失败，请点击同步重试：{p0}", {p0: (errorMessage(cause))})) }
  finally { refreshing.value = false }
}

async function cleanLinks(): Promise<void> {
  if (busy.value || !selectedLinks.value.length) return
  if (!(await confirmDialog({ title: tr('清理所选 {p0} 个孤立链接？', {p0: selectedLinks.value.length}), message: tr("仅删除失效的目录链接入口，真实软件文件保留。\n{p0}", {p0: (selectedLinks.value.join('\n'))}), confirmText: tr('清理链接'), tone: 'danger' }))) return
  actionBusy.value = true
  try {
    const result = await organize.removeLinks(selectedLinks.value)
    const removed = new Set(result.removed_paths)
    if (syncReport.value) syncReport.value.orphan_links = syncReport.value.orphan_links.filter(link => !removed.has(link.path))
    selectedLinks.value = selectedLinks.value.filter(link => !removed.has(link))
    if (result.failed) error(tr("清理 {p0} 个，失败 {p1} 个：{p2}", {p0: (result.removed), p1: (result.failed), p2: (result.notes.join('；'))}))
    else success(tr("已清理 {p0} 个孤立链接", {p0: (result.removed)}))
  } catch (cause) { error(errorMessage(cause)) }
  finally { actionBusy.value = false }
}

/**
 * 目标完整路径。这里算的只是**给用户看的预览** —— 真正落盘用的路径由主进程
 * 用同一套规则现拼（见 organize/plan.ts 的 targetDir）。页面说的不算。
 */
function targetOf(e: OrganizeEntry): string {
  if (!root.value || e.action === 'skip') return '—'
  const clean = (s: string) => s.replace(/[<>:"/\\|?*]/g, '').trim().replace(/[. ]+$/, '')
  return `${root.value}\\${clean(e.category) || '其他'}\\${clean(e.folder) || 'Unnamed'}`
}

const tally = computed(() => ({
  move: entries.value.filter((e) => e.action === 'move').length,
  junction: entries.value.filter((e) => e.action === 'junction').length,
  skip: entries.value.filter((e) => e.action === 'skip').length,
  warn: entries.value.filter((e) => e.warning && e.action !== 'skip').length
}))

const actionable = computed(() => tally.value.move + tally.value.junction)

function setAction(e: OrganizeEntry, value: string): void {
  e.action = value as OrganizeAction
}

/** 全部改成某一种操作。条目多的时候逐条点太累 */
function setAll(value: OrganizeAction): void {
  for (const e of entries.value) e.action = value
}

/** 把有警告的一律改成跳过 —— 最常用的一次性避险动作 */
function skipWarned(): void {
  // warn 带着「还没被跳过」的过滤，必须在循环改掉 action 之前读
  const n = tally.value.warn
  for (const e of entries.value) if (e.warning) e.action = 'skip'
  toast(tr("已把 {p0} 条带提示的改为跳过", {p0: (n)}))
}

async function execute(): Promise<void> {
  if (busy.value) return
  if (actionable.value === 0) {
    toast(tr("没有要执行的条目"))
    return
  }

  const warned = tally.value.warn
  const lines = [
    tr("即将处理 {p0} 条：剪切移动 {p1} 条，创建链接 {p2} 条。", {p0: (actionable.value), p1: (tally.value.move), p2: (tally.value.junction)}),
    '',
    tr("剪切会真的移动磁盘上的文件夹。链接不动任何文件。"),
    warned > 0 ? tr("其中 {p0} 条带有提示信息，建议先逐条看过。", {p0: (warned)}) : '',
    '',
    tr("执行后可在本页「整理历史与撤销」标签或设置中随时撤销。确认继续？")
  ].filter(Boolean)
  if (!(await confirmDialog({ title: tr('确认执行目录整理？'), message: lines.join('\n'), confirmText: tr('开始整理') }))) return

  let result: OrganizeResult | null = null
  try {
    result = await organize.run(
      entries.value.map((e) => ({
        software_id: e.software_id,
        action: e.action,
        category: e.category,
        folder: e.folder
      }))
    )
  } catch (err) {
    error(tr("整理执行失败：{p0}", {p0: (errorMessage(err))}))
  }

  // 就算 run 抛了错也要刷新：主进程可能已经执行完前几条命令，
  // 让预览和卡片墙停在过期状态比弹一次错更糟。store.reload 自己接错，不会再抛
  await Promise.all([load().catch(cause => useToast().error(errorMessage(cause))), store.reload()])
  if (!result) return
  completed.value = result

  const parts = [tr("移动 {p0} 条", {p0: (result.moved)}), tr("链接 {p0} 条", {p0: (result.linked)})]
  if (result.failed > 0) {
    error(tr("整理完成，但 {p0} 条失败：{p1}。到设置里查看明细", {p0: (result.failed), p1: (parts.join('，'))}))
    return
  }
  success(tr("整理完成：{p0}", {p0: (parts.join('，'))}))
}
</script>

<template>
  <div class="organize">
    <header class="head">
      <button class="btn btn--subtle" :disabled="busy" @click="router.push({ name: 'home' })">
        <ArrowLeft :size="16" />{{ $t("软件库") }}</button>
      <h1>{{ $t("软件目录整理") }}</h1>
      <button class="btn btn--ghost head__sync" :disabled="busy" @click="initialLoad"><Loader2 v-if="loading" :size="14" class="spin" />{{ $t("同步整理目录") }}</button>
    </header>

    <nav class="organize-tabs" :aria-label="$t('整理视图')">
      <button :class="{ chosen: active === 'pending' }" :aria-pressed="active === 'pending'" :disabled="busy" @click="active = 'pending'">{{ $t("待整理") }}<span>{{ entries.length }}</span></button>
      <button :class="{ chosen: active === 'organized' }" :aria-pressed="active === 'organized'" :disabled="busy" @click="active = 'organized'">{{ $t("已整理") }}<span>{{ organizedEntries.length }}</span></button>
      <button :class="{ chosen: active === 'history' }" :aria-pressed="active === 'history'" :disabled="busy" @click="active = 'history'">{{ $t("整理历史与撤销") }}<span>{{ plans.length }}</span></button>
    </nav>

    <div class="body">
      <section v-if="syncReport && !loading && root" class="panel sync-report" :aria-label="$t('整理目录同步结果')">
        <p role="status">{{ $t("{p0}：新增分类 {p1}，新增软件 {p2}，修复路径 {p3}，更新分类 {p4}。", {p0: (syncReport.ran ? $t('同步完成') : $t('同步未执行')), p1: (syncReport.categories_added.length), p2: (syncReport.software_added.length), p3: (syncReport.healed.length), p4: (syncReport.recategorized.length)}) }}</p>
        <p class="hint">{{ $t("进入本页时自动同步，也可手动刷新。新软件会进入“待识别”，可按需补充资料。") }}</p>
        <details v-if="syncReport.notes.length || syncReport.missing.length || syncReport.skipped_dirs.length || syncReport.categories_added.length || syncReport.software_added.length || syncReport.healed.length || syncReport.recategorized.length">
          <summary>{{ $t("查看同步明细") }}</summary><ul>
            <li v-for="name in syncReport.categories_added" :key="'category-' + name">{{ $t("新增分类：{p0}", {p0: (name)}) }}</li>
            <li v-for="row in syncReport.software_added" :key="'add-' + row.dir">{{ $t("新增软件：{p0}（{p1}）", {p0: (row.name), p1: (row.category)}) }}</li>
            <li v-for="row in syncReport.healed" :key="'heal-' + row.from">{{ $t("修复路径：{p0} · {p1} → {p2}", {p0: (row.name), p1: (row.from), p2: (row.to)}) }}</li>
            <li v-for="(row, i) in syncReport.recategorized" :key="'recategory-' + i">{{ $t("更新分类：{p0} · {p1} → {p2}", {p0: (row.name), p1: (row.from), p2: (row.to)}) }}</li>
            <li v-for="row in syncReport.missing" :key="'missing-' + row.dir" class="warning">{{ $t("目录缺失（记录保留）：{p0} · {p1}", {p0: (row.name), p1: (row.dir)}) }}</li>
            <li v-for="row in syncReport.skipped_dirs" :key="row.dir">{{ row.reason === 'no-exe' ? $t('未找到主程序') : $t('同名目录无法确定对应关系') }}：{{ row.dir }}</li>
            <li v-for="note in syncReport.notes" :key="note" class="warning">{{ note }}</li>
          </ul>
        </details>
        <details v-if="syncReport.orphan_links.length" class="orphan-links">
          <summary>{{ $t("发现 {p0} 个孤立链接", {p0: (syncReport.orphan_links.length)}) }}</summary>
          <p class="hint">{{ $t("这些链接没有软件记录对应。勾选需要清理的链接，目标文件会保留。") }}</p>
          <label v-for="link in syncReport.orphan_links" :key="link.path"><input v-model="selectedLinks" :value="link.path" type="checkbox" :disabled="busy" /><span>{{ link.name }} · {{ link.broken ? $t('目标失效') : link.ours ? $t('抱一链接') : $t('来源未确认') }}<small class="mono">{{ link.path }} → {{ link.target || $t('无法读取目标') }}</small></span></label>
          <button class="btn btn--ghost" :disabled="busy || !selectedLinks.length" @click="cleanLinks">{{ $t("清理所选 {p0} 个链接", {p0: (selectedLinks.length)}) }}</button>
        </details>
      </section>
      <section v-if="completed" class="panel organize-result" :aria-label="$t('本次整理结果')">
        <p role="status">{{ $t("本次整理：移动 {p0} 项，创建链接 {p1} 项，跳过 {p2} 项，失败 {p3} 项。", {p0: (completed.moved), p1: (completed.linked), p2: (completed.skipped), p3: (completed.failed)}) }}</p>
        <details v-if="completed.failed"><summary>{{ $t("查看未完成项目") }}</summary><ul><li v-for="(step, index) in completed.steps.filter(step => !step.ok)" :key="index">{{ step.name }}：{{ step.note }}</li></ul></details>
        <p class="hint">{{ $t("右上角设置 → 软件 → 目录整理，可设置目标目录、查看记录与撤销。") }}</p>
      </section>
      <p v-if="loading" class="state">{{ $t("正在同步目录并读取软件…") }}</p>

      <div v-else-if="loadError" class="state">
        <h2>{{ $t("没能生成整理方案") }}</h2>
        <p class="err">{{ loadError }}</p>
        <button class="btn btn--primary" @click="initialLoad">{{ $t("重试") }}</button>
      </div>

      <section v-else-if="active === 'history'" class="panel organize-history">
        <div class="organize-history__head">
          <h2>{{ $t("整理历史与撤销") }}</h2>
          <span class="hint">{{ $t("每次整理都完整记下动过哪些目录，随时可原路撤回。") }}</span>
        </div>
        <ul v-if="plans.length" class="plans">
          <li v-for="p in plans" :key="p.id">
            <div class="plans__line">
              <button class="plans__toggle" @click="openPlan = openPlan === p.id ? '' : p.id">
                <ChevronDown :size="13" :class="['chev', { 'chev--open': openPlan === p.id }]" />
                <span>{{ new Date(p.created_at).toLocaleString('sv') }}</span>
              </button>
              <span class="plans__sum">
                {{ $t("移动 {p0} 链接 {p1}", {p0: (planTally(p).moved), p1: (planTally(p).linked)}) }}
                <span v-if="planTally(p).failed > 0" class="bad">{{ $t("失败 {p0}", {p0: (planTally(p).failed)}) }}</span>
              </span>
              <TagBadge v-if="p.undone_at > 0" :label="$t('已撤销')" tone="muted" />
              <button v-else class="btn btn--subtle" :disabled="undoing === p.id || busy" @click="undoPlan(p)">
                <Loader2 v-if="undoing === p.id" :size="13" class="spin" />
                <RotateCcw v-else :size="13" />{{ $t("撤销") }}
              </button>
            </div>
            <ul v-if="openPlan === p.id" class="steps">
              <li v-for="(s, i) in p.steps" :key="i" :class="{ bad: !s.ok }">
                <span class="steps__type">{{ s.type === 'move' ? $t('移动') : $t('链接') }}</span>
                <span class="steps__name truncate" :title="s.name">{{ s.name }}</span>
                <span class="steps__path mono truncate" :title="`${s.from} → ${s.to}`">{{ s.from }} → {{ s.to }}</span>
                <span v-if="s.note" class="steps__note">{{ s.note }}</span>
              </li>
            </ul>
          </li>
        </ul>
        <p v-else class="hint">{{ $t("还没有整理过。") }}</p>
      </section>

      <div v-else-if="!root" class="state">
        <h2>{{ $t("还没有设置整理目标目录") }}</h2>
        <p>{{ $t("整理需要一个归置软件的根目录，比如 E:\\Toolkit。它和扫描目录是分开的。") }}</p>
        <p class="hint">{{ $t("右上角设置 → 软件 → 目录整理，可设置目标目录、查看记录与撤销。") }}</p>
      </div>

      <OrganizedSoftware v-else-if="active === 'organized'" :entries="organizedEntries" :categories="categories.list.map(c => c.name)" :busy="busy" @busy="actionBusy = $event" @refresh="refreshEntry" />

      <div v-else-if="entries.length === 0" class="state">
        <h2>{{ $t("没有需要整理的软件") }}</h2>
        <p>{{ $t("已经归置的软件保留在“已整理”页，可继续调整分类、移动位置或转换链接。") }}</p>
        <button class="btn btn--primary" @click="active = 'organized'">{{ $t("查看已整理软件") }}</button>
        <button class="btn btn--ghost" @click="router.push({ name: 'home' })">{{ $t("返回卡片墙") }}</button>
      </div>

      <template v-else>
        <section class="panel intro">
          <div class="intro__root">
            <FolderTree :size="15" />
            <span class="mono truncate" :title="root">{{ root }}</span>
          </div>
          <p class="intro__text">
            <b>{{ $t("剪切移动") }}</b>{{ $t("会把软件的整个文件夹搬到目标位置，并把文件夹名规范成英文正式名；") }}<b>{{ $t("创建链接") }}</b>{{ $t("只在目标位置放一个 junction 指向原处，磁盘上的文件一步不动。 绿色软件默认剪切，安装版除非判定为可安全移动，一律只做链接。 每一条都可以自己改。") }}</p>
          <ul class="tally">
            <li><b>{{ tally.move }}</b><span>{{ $t("剪切移动") }}</span></li>
            <li><b>{{ tally.junction }}</b><span>{{ $t("创建链接") }}</span></li>
            <li><b>{{ tally.skip }}</b><span>{{ $t("跳过") }}</span></li>
            <li :class="{ warn: tally.warn > 0 }"><b>{{ tally.warn }}</b><span>{{ $t("带提示") }}</span></li>
          </ul>
          <div class="row">
            <span class="hint">{{ $t("全部改为") }}</span>
            <div class="segmented">
              <button v-for="a in ACTIONS" :key="a.value" @click="setAll(a.value)">
                {{ a.label }}
              </button>
            </div>
            <button v-if="tally.warn > 0" class="btn btn--ghost" @click="skipWarned">
              <AlertTriangle :size="14" />{{ $t("带提示的全部跳过") }}</button>
          </div>
        </section>

        <section class="panel table">
          <div class="table__head">
            <span>{{ $t("软件") }}</span>
            <span>{{ $t("操作") }}</span>
            <span>{{ $t("目标分类") }}</span>
            <span>{{ $t("目标文件夹名") }}</span>
          </div>

          <article
            v-for="e in entries"
            :key="e.software_id"
            class="line"
            :class="{ 'line--skip': e.action === 'skip' }"
          >
            <div class="line__name">
              <div class="line__title">
                <Leaf v-if="e.is_portable === true" :size="13" class="leaf" :title="$t('绿色软件')" />
                <Link2 v-if="e.link_target" :size="13" class="linked" :title="$t('当前已是链接')" />
                <span class="truncate" :title="e.name">{{ e.name }}</span>
                <AlertTriangle
                  v-if="e.warning"
                  :size="13"
                  class="warn-icon"
                  :title="e.warning"
                />
              </div>
              <span class="line__from mono truncate" :title="e.from_dir">{{ e.from_dir }}</span>
              <div class="line__flags">
                <TagBadge
                  :label="e.is_portable === true ? $t('绿色') : e.is_portable === false ? $t('安装版') : $t('未判断')"
                  :tone="e.is_portable === true ? 'success' : 'muted'"
                />
                <TagBadge
                  :label="{ safe: $t('可安全移动'), risky: $t('有风险'), unknown: $t('风险未知') }[e.move_risk]"
                  :tone="e.move_risk === 'safe' ? 'success' : e.move_risk === 'risky' ? 'warning' : 'muted'"
                />
              </div>
            </div>

            <select
              class="select"
              :aria-label="$t('{p0}的整理操作', {p0: e.name})"
              :value="e.action"
              @change="setAction(e, ($event.target as HTMLSelectElement).value)"
            >
              <option v-for="a in ACTIONS" :key="a.value" :value="a.value">{{ a.label }}</option>
            </select>

            <select v-model="e.category" class="select" :aria-label="$t('{p0}的目标分类', {p0: e.name})" :disabled="e.action === 'skip'">
              <option v-for="c in categories.list" :key="c.id" :value="c.name">{{ c.name }}</option>
            </select>

            <div class="line__target">
              <input
                v-model="e.folder"
                class="input"
                spellcheck="false"
                :disabled="e.action === 'skip'"
                :placeholder="$t('文件夹名')"
              />
              <span class="line__to mono truncate" :title="targetOf(e)">{{ targetOf(e) }}</span>
            </div>

            <p v-if="e.warning" class="line__warning">{{ $systemMessage(e.warning) }}</p>
          </article>
        </section>
      </template>
    </div>

    <footer v-if="!loading && active === 'pending' && entries.length > 0 && root" class="bar">
      <span class="bar__count">{{ $t("将处理 {p0} / {p1} 条", {p0: (actionable), p1: (entries.length)}) }}</span>

      <div v-if="organize.running.value" class="bar__progress">
        <div class="bar__track"><i :style="{ width: `${organize.percent.value}%` }" /></div>
        <span class="hint truncate">
          {{ organize.phaseLabel.value }}　{{ organize.progress.value?.current ?? '' }}
        </span>
      </div>

      <div class="bar__ops">
        <button class="btn btn--subtle" :disabled="organize.running.value" @click="router.push({ name: 'home' })">
          {{ completed ? $t('完成并返回软件库') : $t('取消') }}
        </button>
        <button
          class="btn btn--primary"
          :disabled="organize.running.value || actionable === 0"
          @click="execute"
        >
          <Loader2 v-if="organize.running.value" :size="14" class="spin" />{{ $t("执行整理") }}</button>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.head__sync{margin-left:auto}.organize-tabs{display:flex;gap:18px;flex:none;padding:0 24px;border-bottom:1px solid var(--divider);background:color-mix(in srgb,var(--bg-main) 88%,transparent);backdrop-filter:blur(12px)}.organize-tabs button{padding:12px 4px;border-bottom:2px solid transparent;color:var(--text-sub);font-size:13px}.organize-tabs .chosen{border-color:var(--accent);color:var(--text-main)}.organize-tabs span{font-size:11px;margin-left:5px;color:var(--text-faint)}.sync-report{padding:12px 16px;font-size:12px;line-height:1.8}.sync-report .hint{margin-top:4px}.sync-report details{margin-top:7px}.sync-report summary{cursor:pointer;color:var(--text-sub)}.sync-report ul{padding-left:20px;overflow-wrap:anywhere}.warning{color:var(--warning-ink, var(--warning))}.orphan-links label{display:flex;align-items:flex-start;gap:8px;margin:10px 0}.orphan-links input{margin-top:5px;accent-color:var(--accent)}.orphan-links small{display:block;color:var(--text-faint);overflow-wrap:anywhere}.head{flex-wrap:wrap}
.organize-result{padding:14px;line-height:1.7}.organize-result details{margin:8px 0;color:var(--warning-ink, var(--warning))}.organize-result ul{padding-left:20px}
.organize-history{padding:16px 18px;display:flex;flex-direction:column;gap:12px}
.organize-history__head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
.organize-history__head h2{font-size:15px;font-weight:500;margin:0}
.plans{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.plans>li{padding:10px 12px;border-radius:var(--radius-input);background:var(--bg-main);border:1px solid var(--divider)}
.plans__line{display:flex;align-items:center;gap:10px}
.plans__toggle{display:flex;align-items:center;gap:6px;font-size:var(--fs-tag);color:var(--text-sub);font-variant-numeric:tabular-nums}
.plans__toggle:hover{color:var(--text-main)}
.plans__sum{margin-left:auto;font-size:var(--fs-tag);color:var(--text-faint);white-space:nowrap}
.plans__sum .bad{color:var(--danger)}
.chev{flex:none;color:var(--text-faint);transition:transform var(--t-fast) ease}
.chev--open{transform:rotate(180deg)}
.steps{list-style:none;margin:9px 0 0;padding:9px 0 0;border-top:1px solid var(--divider);display:flex;flex-direction:column;gap:5px}
.steps li{display:grid;grid-template-columns:36px minmax(0,130px) minmax(0,1fr);gap:8px;align-items:center;font-size:11px}
.steps__type,.steps__path{color:var(--text-faint)}
.steps__name{color:var(--text-sub)}
.steps li.bad .steps__name{color:var(--danger)}
.steps__note{grid-column:2/-1;color:var(--warning-ink, var(--warning));line-height:1.6}
.organize {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px 24px;
  background: var(--bg-main);
  border-bottom: 1px solid var(--divider);
}

.head h1 {
  font-size: var(--fs-title);
  font-weight: 500;
}

.head__count {
  font-size: var(--fs-tag);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}

.body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 24px 28px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.body > * {
  flex-shrink: 0;
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
}

.state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 300px;
  color: var(--text-sub);
  text-align: center;
}

/* 与 Onboarding 的失败提示同一套观感（scoped 样式没法共用，只能各写一份） */
.err {
  font-size: var(--fs-body);
  line-height: 1.8;
  color: var(--danger);
  padding: 10px 14px;
  border-radius: var(--radius-input);
  background: var(--danger-bg);
  word-break: break-word;
  max-width: 560px;
}

.state h2 {
  font-family: var(--font-display);
  font-size: 17px;
  font-weight: 400;
}

.state p {
  font-size: var(--fs-body);
  color: var(--text-faint);
}

.intro__root {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  margin-bottom: 10px;
  border-radius: var(--radius-input);
  background: var(--bg-main);
  border: 1px solid var(--divider);
  color: var(--text-sub);
}

.intro__root span {
  flex: 1;
  min-width: 0;
}

.intro__text {
  font-size: var(--fs-tag);
  line-height: 1.9;
  color: var(--text-faint);
  margin-bottom: 12px;
}

.tally {
  list-style: none;
  display: flex;
  gap: 8px;
  margin: 0 0 12px;
  padding: 0;
}

.tally li {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: var(--radius-input);
  background: var(--bg-main);
  border: 1px solid var(--divider);
}

.tally b {
  font-size: 17px;
  font-weight: 500;
  font-family: var(--font-mono);
}

.tally span {
  font-size: 11px;
  color: var(--text-faint);
}

.tally li.warn b {
  color: var(--warning-ink, var(--warning));
}

.row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.hint {
  font-size: var(--fs-tag);
  color: var(--text-faint);
}

.segmented {
  display: flex;
  gap: 4px;
  padding: 3px;
  border-radius: var(--radius-btn);
  background: var(--bg-main);
  border: 1px solid var(--divider);
}

.segmented button {
  height: 28px;
  padding: 0 12px;
  border-radius: 6px;
  font-size: var(--fs-tag);
  color: var(--text-sub);
  transition:
    background var(--t-fast) ease,
    color var(--t-fast) ease;
}
.segmented button:hover {
  background: var(--hover-surface);
  color: var(--text-main);
}

/* ------------------------------ 表格 ------------------------------ */
.table {
  padding: 0;
  overflow: hidden;
}

.table__head,
.line {
  display: grid;
  grid-template-columns: minmax(0, 1.5fr) 116px 130px minmax(0, 1.3fr);
  gap: 12px;
  align-items: center;
  padding: 10px 14px;
}

.table__head {
  font-size: 11px;
  letter-spacing: 1px;
  color: var(--text-faint);
  background: var(--bg-main);
  border-bottom: 1px solid var(--divider);
}

.line {
  border-bottom: 1px solid var(--divider);
}
.line:last-child {
  border-bottom: none;
}

.line--skip {
  opacity: 0.5;
}

.line__name {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.line__title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: var(--fs-body);
  color: var(--text-main);
}

.leaf {
  flex: none;
  color: var(--success);
}

.linked {
  flex: none;
  color: var(--accent-2);
}

.warn-icon {
  flex: none;
  color: var(--warning-ink, var(--warning));
  cursor: help;
}

.line__from,
.line__to {
  color: var(--text-faint);
}

.line__flags {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
}

.line__target {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.select {
  height: 30px;
  padding: 0 8px;
  border-radius: var(--radius-input);
  background: var(--bg-main);
  color: var(--text-sub);
  border: 1px solid var(--divider);
  font-size: var(--fs-tag);
  outline: none;
}

.select:disabled,
.input:disabled {
  opacity: 0.45;
}

/* 警告文字横跨整行 —— 它往往有两句话，挤在名字那一列读不了 */
.line__warning {
  grid-column: 1 / -1;
  padding: 7px 9px;
  border-radius: var(--radius-input);
  background: var(--warning-bg);
  color: var(--warning-ink, var(--warning));
  font-size: 11px;
  line-height: 1.7;
}

/* ------------------------------ 底栏 ------------------------------ */
.bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  padding: 12px 24px;
  background: var(--bg-side);
  border-top: 1px solid var(--divider);
}

.bar__count {
  font-size: var(--fs-tag);
  color: var(--text-sub);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.bar__progress {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
}

.bar__track {
  flex: 1;
  min-width: 80px;
  height: 4px;
  border-radius: 2px;
  background: var(--hover-surface);
  overflow: hidden;
}

.bar__track i {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 200ms ease;
}

.bar__ops {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.spin {
  animation: spin 900ms linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
