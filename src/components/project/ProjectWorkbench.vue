<script setup lang="ts">
import { tr } from "../../i18n/index.ts"

import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Bot, Check, ChevronDown, Code2, FileText, FolderOpen, MoreHorizontal, Pencil, Play, Square, Terminal } from 'lucide-vue-next'
import DetailTabs from '@/components/ui/DetailTabs.vue'
import ProjectTimeline from '@/components/workspace/ProjectTimeline.vue'
import ProjectRepositoryPanel from './ProjectRepositoryPanel.vue'
import ProjectWorkspace from './ProjectWorkspace.vue'
import ProjectNotes from './ProjectNotes.vue'
import { useProjectLaunch } from '@/composables/useProjectLaunch'
import { useArchiveAssistant } from '@/composables/useArchiveAssistant'
import { emptyProjectContext, type ProjectContext } from '@/types/workspace'
import type { ProjectApplication, ProjectItem, ProjectSession, ProjectSessionSummary, ProjectMessage } from '@/types/project'

const launcher = useProjectLaunch()
const archiveAssistant = useArchiveAssistant()
const legacy = ref(false)
const { error: toastError, success } = useToast()

const props = defineProps<{ item: ProjectItem }>()
const emit = defineEmits<{ updated: [] }>()
const router = useRouter()
const route = useRoute()
const tab = ref('overview')

const baseTabs = [
  { id: 'timeline', get label() { return tr("项目日志") } },
  { id: 'overview', get label() { return tr("工作区概览") } },
  { id: 'notes', get label() { return tr("项目便签") } },
  { id: 'entries', get label() { return tr("项目入口") } },
  { id: 'info', get label() { return tr("项目资料") } }
]
const visibleTabs = computed(() =>
  tab.value === 'chat'
    ? [...baseTabs, { id: 'chat', label: tr("会话记录") }]
    : baseTabs
)
const defaultTab = ref('timeline')
watch(() => route.query.tab, (value) => {
  if (value === 'chat') {
    legacy.value = true
    tab.value = 'chat'
    return
  }
  tab.value = baseTabs.some((t) => t.id === value) ? String(value) : defaultTab.value
}, { immediate: true })
void window.baoyi.project.preferences().then((value) => {
  const pref = value.defaultTab && value.defaultTab !== 'chat' ? value.defaultTab : 'timeline'
  defaultTab.value = pref
  if (!disposed && !route.query.tab && !route.query.session) tab.value = pref
}).catch((cause) => toastError(errorMessage(cause)))

const apps = ref<ProjectApplication[]>([])
const availableApps = computed(() => apps.value.filter((a) => a.available))
const toolbarMenu = ref<'' | 'open' | 'more'>('')
function closeToolbarMenu() { toolbarMenu.value = '' }
async function revealProjectDir() {
  closeToolbarMenu()
  try {
    await window.baoyi.project.reveal(props.item.id)
  } catch (e) {
    toastError(errorMessage(e))
  }
}
const noteContext = ref<ProjectContext>(emptyProjectContext())
const quickNoteEditing = ref(false)
const quickCurrent = ref('')
const quickNext = ref('')
const quickNoteSaving = ref(false)
let quickNoteBase = emptyProjectContext()

const readContext = latestOnly((id: string) => window.baoyi.workspace.timeline.context(id))

async function loadQuickContext() {
  try {
    const ctx = await readContext(props.item.id)
    if (ctx !== STALE && !disposed) {
      noteContext.value = ctx
      if (!quickNoteEditing.value) {
        quickCurrent.value = ctx.current
        quickNext.value = ctx.next
      }
    }
  } catch {
    /* best-effort */
  }
}

async function loadApps() {
  try {
    const list = await window.baoyi.project.applications()
    if (!disposed) apps.value = list
  } catch {
    /* best-effort */
  }
}

function startQuickNoteEdit() {
  quickNoteBase = noteContext.value
  quickCurrent.value = noteContext.value.current
  quickNext.value = noteContext.value.next
  quickNoteEditing.value = true
}

async function saveQuickNote() {
  if (quickNoteSaving.value) return
  quickNoteSaving.value = true
  const draft = { current: quickCurrent.value, next: quickNext.value }
  try {
    const latest = await window.baoyi.workspace.timeline.context(props.item.id)
    const patch: Partial<Pick<ProjectContext, 'current' | 'next'>> = {}
    for (const field of ['current', 'next'] as const) {
      if (draft[field] === quickNoteBase[field]) continue
      if (latest[field] !== quickNoteBase[field] && latest[field] !== draft[field]) {
        throw new Error(tr('这项便签已在其他入口修改。你的输入仍在，请到项目便签核对后再保存。'))
      }
      patch[field] = draft[field]
    }
    const saved = Object.keys(patch).length
      ? await window.baoyi.workspace.timeline.updateContext(props.item.id, { ...latest, ...patch })
      : latest
    noteContext.value = saved
    quickNoteBase = saved
    quickNoteEditing.value = quickCurrent.value !== draft.current || quickNext.value !== draft.next
    if (quickCurrent.value === draft.current) quickCurrent.value = saved.current
    if (quickNext.value === draft.next) quickNext.value = saved.next
    success(tr("项目便签已保存"))
  } catch (e) {
    toastError(errorMessage(e))
  } finally {
    quickNoteSaving.value = false
  }
}

async function openEditorApp(app: ProjectApplication) {
  try {
    await window.baoyi.project.openApplication(props.item.id, app.id)
  } catch (e) {
    toastError(errorMessage(e))
  }
}

async function openProjectTerminal() {
  try {
    await window.baoyi.project.openTerminal(props.item.id)
    success(tr("已在项目根目录打开 PowerShell"))
  } catch (e) {
    toastError(errorMessage(e))
  }
}

async function stopProjectRun(runId: string) {
  try {
    await window.baoyi.project.launch.stop(runId)
  } catch (e) {
    toastError(errorMessage(e))
  }
}

const projectRuns = computed(() => launcher.activeFor(props.item.id))

const error = ref('')
const sessions = ref<ProjectSessionSummary[]>([])
const session = ref<ProjectSession | null>(null)
const selected = ref('')
const messages = ref<HTMLElement>()
const repositoryBusy = ref(false)
const selecting = ref(false)
const busy = computed(() => selecting.value || repositoryBusy.value || session.value?.status === 'running')
let disposed = false
let selectionScope = new AbortController()
function beginSelection() { selectionScope.abort(); selectionScope = new AbortController(); return selectionScope.signal }
const readSessions = latestOnly((id: string) => window.baoyi.project.sessions(id))
const readSession = latestOnly((id: string) => window.baoyi.project.session(id))

async function syncRoute(value: string) {
  if (disposed || route.params.id !== props.item.id) return
  const id = value === 'chat' ? session.value?.id : undefined
  if (route.query.tab === value && route.query.session === id) return
  await router.replace({ query: { ...route.query, tab: value, session: id } })
}

async function changeTab(value: string) {
  beginSelection(); selecting.value = false; selected.value = session.value?.id || ''
  tab.value = value
  try { await syncRoute(value) } catch (e) { if (!disposed) error.value = errorMessage(e) }
}

async function acceptSession(value: ProjectSession | null, openChat = false) {
  if (!value || value.projectId !== props.item.id) throw new Error(tr('此对话不存在或不属于当前项目'))
  session.value = value; selected.value = value.id
  if (openChat) tab.value = 'chat'
  if (tab.value === 'chat') await syncRoute('chat')
}

async function loadSessions() {
  const result = await readSessions(props.item.id)
  if (result === STALE || disposed) return
  sessions.value = result
  if (!session.value && !selected.value && !route.query.session && !selecting.value && result.length) {
    const target = result[0].id, signal = beginSelection()
    selected.value = target; selecting.value = true
    try {
      const loaded = await readSession(target)
      if (loaded !== STALE && !disposed && !signal.aborted) await acceptSession(loaded)
    } finally { if (!disposed && !signal.aborted) selecting.value = false }
  }
}

watch(() => props.item.id, async () => {
  beginSelection(); session.value = null; selected.value = ''; quickNoteEditing.value = false
  void loadQuickContext()
  void loadApps()
  try { await loadSessions() } catch (e) { if (!disposed) error.value = errorMessage(e) }
}, { immediate: true })

async function switchSession() {
  const signal = beginSelection(), target = selected.value; selecting.value = true; error.value = ''
  try {
    const result = await readSession(target)
    if (result !== STALE && !disposed && !signal.aborted) await acceptSession(result, true)
  } catch (e) { if (!disposed && !signal.aborted) { selected.value = session.value?.id || ''; error.value = errorMessage(e) } }
  finally { if (!disposed && !signal.aborted) selecting.value = false }
}

watch(() => route.query.session, async (value) => {
  if (typeof value === 'string' && value && session.value?.id === value && selected.value === value) {
    tab.value = 'chat'
    try { await syncRoute('chat') } catch (e) { if (!disposed) error.value = errorMessage(e) }
    return
  }
  const signal = beginSelection()
  if (typeof value !== 'string' || !value) { selecting.value = false; selected.value = session.value?.id || ''; return }
  legacy.value = true; selecting.value = true; error.value = ''
  try {
    const target = await readSession(value)
    if (target === STALE || disposed || signal.aborted) return
    await acceptSession(target, true)
    if (!disposed && !signal.aborted) await loadSessions()
  } catch (e) { if (!disposed && !signal.aborted) { selected.value = session.value?.id || ''; error.value = errorMessage(e) } }
  finally { if (!disposed && !signal.aborted) selecting.value = false }
}, { immediate: true })

async function apply(message: ProjectMessage) {
  if (!session.value) return
  error.value = ''
  try { session.value = await window.baoyi.project.applyProposal(session.value.id, message.id); emit('updated') }
  catch (e) { error.value = errorMessage(e) }
}

const notes = ref<InstanceType<typeof ProjectNotes>>()
async function projectKey(event: KeyboardEvent) {
  if (event.key === 'Escape' && toolbarMenu.value) {
    event.preventDefault()
    closeToolbarMenu()
    return
  }
  if (event.defaultPrevented || event.isComposing || document.querySelector('dialog[open],[role="dialog"]') || !event.ctrlKey || !event.shiftKey || event.altKey) return
  if (event.code === 'KeyL') { event.preventDefault(); launcher.open(props.item) }
  else if (event.code === 'KeyM') { event.preventDefault(); await changeTab('notes'); await nextTick(); notes.value?.focusNext() }
}
onMounted(() => {
  void launcher.initialize()
  document.addEventListener('keydown', projectKey)
  document.addEventListener('click', closeToolbarMenu)
})
onBeforeUnmount(() => {
  document.removeEventListener('keydown', projectKey)
  document.removeEventListener('click', closeToolbarMenu)
})

const labels: Record<string, string> = { get name() { return tr('名称') }, get summary() { return tr('简介') }, get category() { return tr('分类') }, get source() { return tr('来源') }, get state() { return tr('状态') }, get group() { return tr('分组') }, get tags() { return tr('标签') }, get notes() { return tr('备注') } }
const display = (value: unknown) => Array.isArray(value) ? value.join('、') : String(value || tr("（空）"))
const unsubscribe = window.baoyi.project.onSession((value) => {
  if (value.projectId !== props.item.id || value.id !== selected.value) return
  session.value = value
  void nextTick(() => { if (messages.value) messages.value.scrollTop = messages.value.scrollHeight })
})
const offWorkspace = window.baoyi.workspace.onChanged(() => void loadQuickContext())
onBeforeUnmount(() => { disposed = true; selectionScope.abort(); unsubscribe(); offWorkspace() })
</script>
<template>
  <section class="project-workbench">
    <div class="project-launch-toolbar">
      <div class="project-toolbar-primary">
        <div class="pj-split-menu" @click.stop>
          <slot name="open-action"/>
          <button
            type="button"
            class="pj-button"
            :aria-expanded="toolbarMenu === 'open'"
            @click="toolbarMenu = toolbarMenu === 'open' ? '' : 'open'"
          >
            {{ $t("打开方式") }}<ChevronDown :size="13"/>
          </button>
          <div v-if="toolbarMenu === 'open'" class="pj-dropdown">
            <button v-for="app in availableApps" :key="app.id" type="button" class="pj-dropdown__item" @click="closeToolbarMenu(); openEditorApp(app)">
              <Code2 :size="14"/>{{ $t("用 {p0} 打开", {p0: (app.name)}) }}
            </button>
            <button v-if="item.available" type="button" class="pj-dropdown__item" @click="closeToolbarMenu(); openProjectTerminal()">
              <Terminal :size="14"/>{{ $t("打开终端") }}
            </button>
            <button type="button" class="pj-dropdown__item" @click="revealProjectDir">
              <FolderOpen :size="14"/>{{ $t("定位文件") }}
            </button>
          </div>
        </div>

        <button class="pj-button" @click="launcher.open(item)"><Play :size="14"/>{{ $t("运行脚本") }}</button>
        <button v-if="launcher.last(item.id)" class="pj-button" @click="launcher.rerun(item)">{{ $t("重跑上次 · {p0}", {p0: (launcher.last(item.id)?.profileName)}) }}</button>

        <span v-for="run in projectRuns" :key="run.id" class="project-active-run">
          <span class="working-dot"/>{{ $t("运行中 · {p0}", {p0: (run.profileName)}) }}<button class="pj-button" @click="launcher.showRuns.value=true">{{ $t("查看输出") }}</button>
          <button class="pj-button" :disabled="launcher.busy.value||run.status==='stopping'" @click="stopProjectRun(run.id)"><Square :size="13"/>{{ $t("停止进程") }}</button>
        </span>
      </div>
      <div class="project-toolbar-secondary">
        <button type="button" class="pj-button" @click="archiveAssistant.show(undefined,[item.id])"><Bot :size="15"/>{{ $t("归档助理") }}</button>
        <div class="pj-dropdown-wrap" @click.stop>
          <button
            type="button"
            class="pj-button"
            :aria-expanded="toolbarMenu === 'more'"
            @click="toolbarMenu = toolbarMenu === 'more' ? '' : 'more'"
          >
            <MoreHorizontal :size="15"/>{{ $t("更多") }}
          </button>
          <div v-if="toolbarMenu === 'more'" class="pj-dropdown pj-dropdown--right" @click="closeToolbarMenu">
            <slot name="manage-actions"/>
            <button v-if="sessions.length && tab !== 'chat'" type="button" class="pj-dropdown__item" @click="legacy=true; changeTab('chat')">{{ $t("查看升级前对话") }}</button>
          </div>
        </div>
      </div>
    </div>

    <div v-if="tab !== 'notes'" class="project-sticky-note" :aria-label="$t('当前进展与下一步摘要')">
      <template v-if="!quickNoteEditing">
        <FileText :size="14" class="project-sticky-note__icon"/>
        <div class="project-sticky-note__text">
          <template v-if="noteContext.current || noteContext.next">
            <span v-if="noteContext.current"><strong>{{ $t("当前进展：") }}</strong>{{noteContext.current}}</span>
            <span v-if="noteContext.next"><strong>{{ $t("下一步：") }}</strong>{{noteContext.next}}</span>
          </template>
          <span v-else class="project-sticky-note__empty">{{ $t("还没有写当前进展或下一步，随手记一句方便下次直接接上。") }}</span>
        </div>
        <button class="pj-button pj-button--compact" @click="startQuickNoteEdit"><Pencil :size="12"/>{{ $t("随手记一句") }}</button>
        <button class="pj-button pj-button--compact" @click="changeTab('notes')">{{ $t("完整便签") }}</button>
      </template>
      <form v-else class="project-sticky-note__form" @submit.prevent="saveQuickNote">
        <input v-model="quickCurrent" :aria-label="$t('快捷当前进展')" :placeholder="$t('当前做到哪一步…')" maxlength="4000"/>
        <input v-model="quickNext" :aria-label="$t('快捷下一步')" :placeholder="$t('下次打开先做什么…')" maxlength="2000"/>
        <button type="submit" class="pj-button pj-primary pj-button--compact" :disabled="quickNoteSaving">{{quickNoteSaving ? $t('保存中…') : $t('保存便签')}}</button>
        <button type="button" class="pj-button pj-button--compact" :disabled="quickNoteSaving" @click="quickNoteEditing=false">{{ $t("取消") }}</button>
      </form>
    </div>

    <DetailTabs :model-value="tab" :tabs="visibleTabs" prefix="project" :label="$t('项目详情')" @update:model-value="changeTab"/>
    <p v-if="error" class="pj-error" role="alert">{{$systemMessage(error)}}</p>
    <div v-show="tab==='timeline'" id="project-panel-timeline" role="tabpanel" aria-labelledby="project-tab-timeline"><ProjectTimeline :id="item.id"/></div>
    <div v-show="tab==='notes'" id="project-panel-notes" role="tabpanel" aria-labelledby="project-tab-notes"><ProjectNotes ref="notes" :key="item.id" :item="item"/></div>
    <div v-show="tab==='overview'" id="project-panel-overview" role="tabpanel" aria-labelledby="project-tab-overview"><ProjectWorkspace :id="item.id" :path="item.path" @ask="archiveAssistant.show($event,[item.id])"/></div>
    <div v-show="tab==='chat'" id="project-panel-chat" role="tabpanel" aria-labelledby="project-tab-chat" class="project-chat"><section class="archive-intro"><Bot :size="28"/><h3>{{ $t("把这个项目交给归档助理") }}</h3><p>{{ $t("带上当前项目，查找文件、理解资料、完善分类与标签，也能关联其他收藏。") }}</p><button class="pj-button pj-primary" @click="archiveAssistant.show(undefined,[item.id])">{{ $t("打开归档助理") }}</button><button class="pj-button" @click="legacy=!legacy">{{legacy?$t('收起旧对话'):$t('查看升级前的项目对话')}}</button></section><div v-show="legacy"><div class="chat-toolbar"><select v-model="selected" :aria-label="$t('项目对话')" :disabled="busy" @change="switchSession"><option v-if="!sessions.length" value="">{{ $t("新对话") }}</option><option v-for="s in sessions" :key="s.id" :value="s.id">{{s.title}}</option></select><button v-if="session" class="pj-button" @click="archiveAssistant.show($t('请先用 archive_history 读取升级前的项目会话 {p0}，kind 为 project，再结合当前资料继续处理尚未完成的归档事项。', {p0: session.id}),[item.id])">{{ $t("交给归档助理继续") }}</button><span v-if="session?.tokens">{{session.tokens}} tokens</span></div><ProjectRepositoryPanel v-if="session" :session="session" :busy="busy" @updated="session=$event" @working="repositoryBusy=$event"/><div ref="messages" class="chat-messages" aria-live="polite"><div v-if="!session?.messages.length" class="chat-welcome"><p>{{ $t("这里保留升级前的项目对话，新任务可从上方打开归档助理。") }}</p></div><article v-for="message in session?.messages||[]" :key="message.id" class="chat-message" :class="message.role"><span class="chat-author">{{message.role==='user'?$t('你'):$t('抱一助手')}}</span><details v-if="message.events.length" class="chat-trace"><summary>{{ $t("处理过程 · {p0} 条记录", {p0: (message.events.length)}) }}</summary><div v-for="(event,i) in message.events" :key="i" :class="{'trace-error':event.error}"><strong>{{event.label}}</strong><pre>{{event.detail}}</pre></div></details><p class="chat-text">{{message.text||$t('正在查看项目…')}}</p><section v-if="message.proposal" class="chat-proposal"><h4>{{ $t("项目资料建议") }}</h4><div v-for="(value,key) in message.proposal.patch" :key="key"><strong>{{labels[key]||key}}</strong><span class="proposal-before">{{display(message.proposal.before[key])}}</span><span>{{display(value)}}</span></div><button class="pj-button pj-primary" :disabled="busy||message.proposal.applied" @click="apply(message)"><Check :size="15"/>{{message.proposal.applied?$t('已应用'):$t('应用资料建议')}}</button></section></article><p v-if="session?.error" class="chat-error" role="status">{{$systemMessage(session.error)}}</p></div></div></div>
    <div v-show="tab==='entries'" id="project-panel-entries" role="tabpanel" aria-labelledby="project-tab-entries" class="workbench-content"><slot name="entries"/></div>
    <div v-show="tab==='info'" id="project-panel-info" role="tabpanel" aria-labelledby="project-tab-info" class="workbench-content"><slot name="info"/></div>
  </section>
</template>
<style scoped>
.project-launch-toolbar{display:flex;justify-content:space-between;gap:8px 14px;align-items:center;padding:11px 20px;border-bottom:1px solid var(--divider);flex-wrap:wrap;background:color-mix(in srgb,var(--bg-card) 85%,var(--bg-side))}
.project-toolbar-primary,.project-toolbar-secondary{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
.project-launch-toolbar :deep(.pj-button){padding:6px 11px;font-size:12.5px;gap:5px}
.pj-split-menu,.pj-dropdown-wrap{position:relative;display:inline-flex;align-items:center;gap:6px}
.pj-dropdown{position:absolute;top:calc(100% + 6px);left:0;z-index:40;min-width:176px;padding:6px;display:flex;flex-direction:column;gap:2px;background:var(--bg-elevated);border:1px solid var(--divider);border-radius:8px;box-shadow:var(--shadow-pop)}
.pj-dropdown--right{left:auto;right:0}
.pj-dropdown :deep(.pj-button),.pj-dropdown__item{width:100%;justify-content:flex-start;border:none;background:transparent;padding:7px 10px;border-radius:6px;font-size:12.5px;color:var(--text-main);display:flex;align-items:center;gap:8px;cursor:pointer;text-align:left;white-space:nowrap}
.pj-dropdown :deep(.pj-button:hover),.pj-dropdown__item:hover{background:var(--hover-surface)}
.pj-dropdown :deep(.pj-danger){color:var(--danger)}
.pj-button--compact{padding:4px 9px;font-size:12px;gap:4px}
.project-active-run{display:inline-flex;align-items:center;gap:8px;padding:3px 9px;border-radius:var(--radius-btn);background:var(--active-surface);border:1px solid var(--divider);font-size:12px;color:var(--text-main)}
.project-sticky-note{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:7px 20px;border-bottom:1px solid var(--divider);background:color-mix(in srgb,var(--hover-surface) 55%,transparent);font-size:12px}
.project-sticky-note__icon{flex:none;color: var(--accent-ink, var(--accent))}
.project-sticky-note__text{flex:1;min-width:180px;display:flex;flex-wrap:wrap;gap:4px 16px;line-height:1.5;color:var(--text-main);overflow-wrap:anywhere}
.project-sticky-note__text strong{color:var(--text-sub);font-weight:500}
.project-sticky-note__empty{color:var(--text-faint)}
.project-sticky-note__form{flex:1;display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.project-sticky-note__form input{flex:1 1 200px;min-width:140px;padding:5px 9px;border:1px solid var(--divider);border-radius:6px;background:var(--bg-card);color:var(--text-main);font:inherit;font-size:12px}
.archive-intro{padding:28px 24px;border-bottom:1px solid var(--divider)}.archive-intro>svg{color: var(--accent-ink, var(--accent))}.archive-intro h3{font-size:19px;font-weight:500}.archive-intro p{color:var(--text-sub);font-size:13px;line-height:1.8}.archive-intro button{margin:10px 10px 0 0}
.registration-status{display:flex;align-items:center;gap:10px;margin-top:18px;padding:12px 14px;background:var(--active-surface);border-radius:8px;color:var(--text-sub);font-size:12px}.registration-status>span{flex:1}.project-workbench>.detail-tabs{padding:0 20px}.workbench-content{padding:20px 24px}.project-workbench{margin:12px 0 20px;background:var(--bg-card);border:1px solid var(--divider);border-radius:12px;overflow:visible}.workbench-tabs{display:flex;align-items:center;border-bottom:1px solid var(--divider);padding:0 22px;gap:24px}.workbench-tabs>button{display:flex;align-items:center;gap:8px;padding:17px 0;color:var(--text-sub);border-bottom:2px solid transparent;font-size:14px}.workbench-tabs>button.active{color: var(--accent-ink, var(--accent));border-bottom-color:var(--accent)}.workbench-tabs>.workbench-settings{margin-left:auto;font-size:12px}.working-dot{width:6px;height:6px;background:var(--accent);border-radius:50%}.workspace-overview{padding:24px}.workspace-title{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.workspace-title>div{margin-right:auto}.workspace-title h2{font-size:19px;margin:0 0 6px}.workspace-title p,.workspace-grid p{font-size:12px;color:var(--text-sub);line-height:1.8}.workspace-grid{display:grid;grid-template-columns:1fr 1.1fr;gap:30px;margin-top:18px}.workspace-grid h3{display:flex;align-items:center;gap:8px;font-size:13px;margin:0 0 16px}.workspace-grid h3 span{color:var(--text-faint);font-weight:400}.workspace-files ul{list-style:none;padding:0;margin:0;max-height:340px;overflow:auto}.workspace-files li{display:flex;align-items:center;gap:9px;padding:7px 0;color:var(--text-sub);font-size:12px;overflow-wrap:anywhere}.workspace-git{padding-bottom:20px}.workspace-git>strong{font-size:13px;color: var(--accent-ink, var(--accent))}.workspace-git pre{font-size:11px;white-space:pre-wrap;max-height:140px;overflow:auto;color:var(--text-sub)}.workspace-scripts{max-height:280px;overflow:auto;border-top:1px solid var(--divider);padding-top:18px}.workspace-scripts>div{display:flex;gap:12px;font-size:12px;margin:10px 0}.workspace-scripts strong{min-width:60px;font-weight:500}.workspace-scripts code{overflow-wrap:anywhere;color:var(--text-sub)}.project-chat{max-width:1000px;margin:auto}.chat-toolbar{display:flex;align-items:center;gap:12px;padding:16px 22px;border-bottom:1px solid var(--divider)}.chat-toolbar select{flex:1;min-width:0;max-width:500px}.chat-toolbar>span{margin-left:auto;font-size:11px;color:var(--text-faint)}.chat-messages{height:450px;overflow:auto;padding:24px}.chat-welcome{text-align:center;padding:48px 10px;color:var(--text-sub)}.chat-welcome h3{color:var(--text-main);font-size:20px;font-weight:500}.chat-welcome p{font-size:13px}.chat-welcome>div{display:flex;justify-content:center;gap:10px;flex-wrap:wrap;margin-top:24px}.chat-welcome button{border:1px solid var(--divider);padding:9px 14px;border-radius:7px;font-size:12px}.chat-message{margin:0 0 24px}.chat-message.user{background:var(--hover-surface);border-radius:8px;padding:14px 18px;margin-left:48px}.chat-author{font-size:11px;color:var(--text-faint)}.chat-text{white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px;line-height:1.85;margin:7px 0}.chat-trace{margin-top:10px;border:1px solid var(--divider);border-radius:7px;font-size:12px;color:var(--text-sub)}.chat-trace summary{cursor:pointer;padding:10px}.chat-trace>div{padding:10px;border-top:1px solid var(--divider)}.chat-trace pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:160px;overflow:auto;font-size:11px}.trace-error,.chat-error{color:var(--danger)}.chat-proposal{padding:18px;background:var(--active-surface);border-radius:8px}.chat-proposal h4{margin:0 0 14px;font-size:13px}.chat-proposal>div{display:grid;grid-template-columns:60px 1fr 1fr;gap:14px;padding:10px 0;font-size:12px;border-top:1px solid var(--divider);white-space:pre-wrap;overflow-wrap:anywhere}.proposal-before{color:var(--text-faint)}.chat-proposal button{margin-top:14px}.chat-composer{border-top:1px solid var(--divider);padding:16px 22px}.chat-composer textarea{width:100%;min-height:76px;max-height:220px;resize:vertical;background:transparent;border:0;outline:0;font:inherit;font-size:14px;line-height:1.7}.chat-composer>div{display:flex;justify-content:space-between;align-items:center}.chat-composer>div>span{font-size:11px;color:var(--text-faint)}@media(max-width:1100px){.workspace-grid{gap:18px}.workspace-title .pj-button{font-size:12px}.chat-proposal>div{grid-template-columns:50px 1fr 1fr}}
@media(max-width:800px){.workspace-grid{grid-template-columns:minmax(0,1fr)}.workspace-overview{padding:16px}.project-sticky-note{margin:10px 16px 4px}.project-launch-toolbar{padding:14px 16px 0}.registration-status{display:flex;align-items:center;gap:10px;margin-top:18px;padding:12px 14px;background:var(--active-surface);border-radius:8px;color:var(--text-sub);font-size:12px}.registration-status>span{flex:1}.project-workbench>.detail-tabs{padding:0 16px}.workbench-content{padding:16px}.chat-toolbar{flex-wrap:wrap}.chat-messages{height:360px}}
</style>
