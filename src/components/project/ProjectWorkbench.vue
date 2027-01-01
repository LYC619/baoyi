<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Bot, ChevronDown, Code2, ExternalLink, FileText, FolderOpen, FolderPlus, Globe, MoreHorizontal, Pencil, Terminal } from 'lucide-vue-next'
import DetailTabs from '@/components/ui/DetailTabs.vue'
import ProjectTimeline from '@/components/workspace/ProjectTimeline.vue'
import ProjectRelationGraph from './ProjectRelationGraph.vue'
import ProjectWorkspace from './ProjectWorkspace.vue'
import ProjectNotes from './ProjectNotes.vue'
import { useArchiveAssistant } from '@/composables/useArchiveAssistant'
import { emptyProjectContext, type ProjectContext } from '@/types/workspace'
import type { ProjectApplication, ProjectItem } from '@/types/project'

const archiveAssistant = useArchiveAssistant()
const { error: toastError, success } = useToast()

const props = defineProps<{ item: ProjectItem }>()
const emit = defineEmits<{ updated: []; bindLocal: [] }>()
const router = useRouter()
const route = useRoute()
const tab = ref('timeline')

const baseTabs = [
  { id: 'timeline', get label() { return tr('项目日志') } },
  { id: 'graph', get label() { return tr('关系图谱') } },
  { id: 'overview', get label() { return tr('工作区概览') } },
  { id: 'notes', get label() { return tr('项目便签') } },
  { id: 'entries', get label() { return tr('项目入口') } },
  { id: 'info', get label() { return tr('项目资料') } }
]
const defaultTab = ref('timeline')
let disposed = false

watch(
  () => route.query.tab,
  (value) => {
    tab.value = baseTabs.some((t) => t.id === value) ? String(value) : defaultTab.value
  },
  { immediate: true }
)

void window.baoyi.project
  .preferences()
  .then((value) => {
    const pref = value.defaultTab && baseTabs.some((t) => t.id === value.defaultTab) ? value.defaultTab : 'timeline'
    defaultTab.value = pref
    if (!disposed && !route.query.tab) tab.value = pref
  })
  .catch((cause) => toastError(errorMessage(cause)))

const apps = ref<ProjectApplication[]>([])
const availableApps = computed(() => apps.value.filter((a) => a.available))
const toolbarMenu = ref<'' | 'open' | 'more'>('')
function closeToolbarMenu() {
  toolbarMenu.value = ''
}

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
    success(tr('项目便签已保存'))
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
    success(tr('已在项目根目录打开 PowerShell'))
  } catch (e) {
    toastError(errorMessage(e))
  }
}

async function openExternalUrl() {
  if (!props.item.repoUrl) return
  try {
    await window.baoyi.app.openUrl(props.item.repoUrl)
  } catch (e) {
    toastError(errorMessage(e))
  }
}

const error = ref('')

async function syncRoute(value: string) {
  if (disposed || route.params.id !== props.item.id) return
  if (route.query.tab === value) return
  await router.replace({ query: { ...route.query, tab: value } })
}

async function changeTab(value: string) {
  tab.value = value
  try {
    await syncRoute(value)
  } catch (e) {
    if (!disposed) error.value = errorMessage(e)
  }
}

watch(
  () => props.item.id,
  () => {
    quickNoteEditing.value = false
    void loadQuickContext()
    void loadApps()
  },
  { immediate: true }
)

const notes = ref<InstanceType<typeof ProjectNotes>>()
async function projectKey(event: KeyboardEvent) {
  if (event.key === 'Escape' && toolbarMenu.value) {
    event.preventDefault()
    closeToolbarMenu()
    return
  }
  if (
    event.defaultPrevented ||
    event.isComposing ||
    document.querySelector('dialog[open],[role="dialog"]') ||
    !event.ctrlKey ||
    !event.shiftKey ||
    event.altKey
  ) {
    return
  }
  if (event.code === 'KeyM') {
    event.preventDefault()
    await changeTab('notes')
    await nextTick()
    notes.value?.focusNext()
  }
}

onMounted(() => {
  document.addEventListener('keydown', projectKey)
  document.addEventListener('click', closeToolbarMenu)
})
onBeforeUnmount(() => {
  document.removeEventListener('keydown', projectKey)
  document.removeEventListener('click', closeToolbarMenu)
})

const offWorkspace = window.baoyi.workspace.onChanged(() => void loadQuickContext())
onBeforeUnmount(() => {
  disposed = true
  offWorkspace()
})
</script>

<template>
  <section class="project-workbench">
    <div class="project-launch-toolbar">
      <div class="project-toolbar-primary">
        <div class="pj-split-menu" @click.stop>
          <slot name="open-action" />
          <button
            type="button"
            class="pj-button"
            :aria-expanded="toolbarMenu === 'open'"
            @click="toolbarMenu = toolbarMenu === 'open' ? '' : 'open'"
          >
            {{ $t('打开方式') }}<ChevronDown :size="13" />
          </button>
          <div v-if="toolbarMenu === 'open'" class="pj-dropdown">
            <template v-if="item.isWebOnly">
              <button type="button" class="pj-dropdown__item" @click="closeToolbarMenu(); openExternalUrl()">
                <Globe :size="14" />{{ $t('打开参考网页') }}
              </button>
              <button type="button" class="pj-dropdown__item" @click="closeToolbarMenu(); emit('bindLocal')">
                <FolderPlus :size="14" />{{ $t('绑定本地目录') }}
              </button>
            </template>
            <template v-else>
              <button
                v-for="app in availableApps"
                :key="app.id"
                type="button"
                class="pj-dropdown__item"
                @click="closeToolbarMenu(); openEditorApp(app)"
              >
                <Code2 :size="14" />{{ $t('用 {p0} 打开', { p0: app.name }) }}
              </button>
              <button
                v-if="item.available"
                type="button"
                class="pj-dropdown__item"
                @click="closeToolbarMenu(); openProjectTerminal()"
              >
                <Terminal :size="14" />{{ $t('打开终端') }}
              </button>
              <button type="button" class="pj-dropdown__item" @click="revealProjectDir">
                <FolderOpen :size="14" />{{ $t('定位文件') }}
              </button>
              <button
                v-if="item.repoUrl"
                type="button"
                class="pj-dropdown__item"
                @click="closeToolbarMenu(); openExternalUrl()"
              >
                <ExternalLink :size="14" />{{ $t('打开仓库网页') }}
              </button>
            </template>
          </div>
        </div>
      </div>
      <div class="project-toolbar-secondary">
        <button type="button" class="pj-button" @click="archiveAssistant.show(undefined, [item.id])">
          <Bot :size="15" />{{ $t('归档助理') }}
        </button>
        <div class="pj-dropdown-wrap" @click.stop>
          <button
            type="button"
            class="pj-button"
            :aria-expanded="toolbarMenu === 'more'"
            @click="toolbarMenu = toolbarMenu === 'more' ? '' : 'more'"
          >
            <MoreHorizontal :size="15" />{{ $t('更多') }}
          </button>
          <div v-if="toolbarMenu === 'more'" class="pj-dropdown pj-dropdown--right" @click="closeToolbarMenu">
            <slot name="manage-actions" />
          </div>
        </div>
      </div>
    </div>

    <div v-if="tab !== 'notes'" class="project-sticky-note" :aria-label="$t('当前进展与下一步摘要')">
      <template v-if="!quickNoteEditing">
        <FileText :size="14" class="project-sticky-note__icon" />
        <div class="project-sticky-note__text">
          <template v-if="noteContext.current || noteContext.next">
            <span v-if="noteContext.current"><strong>{{ $t('当前进展：') }}</strong>{{ noteContext.current }}</span>
            <span v-if="noteContext.next"><strong>{{ $t('下一步：') }}</strong>{{ noteContext.next }}</span>
          </template>
          <span v-else class="project-sticky-note__empty">
            {{ $t('还没有写当前进展或下一步，随手记一句方便下次直接接上。') }}
          </span>
        </div>
        <button class="pj-button pj-button--compact" @click="startQuickNoteEdit">
          <Pencil :size="12" />{{ $t('随手记一句') }}
        </button>
        <button class="pj-button pj-button--compact" @click="changeTab('notes')">{{ $t('完整便签') }}</button>
      </template>
      <form v-else class="project-sticky-note__form" @submit.prevent="saveQuickNote">
        <input v-model="quickCurrent" :aria-label="$t('快捷当前进展')" :placeholder="$t('当前做到哪一步…')" maxlength="4000" />
        <input v-model="quickNext" :aria-label="$t('快捷下一步')" :placeholder="$t('下次打开先做什么…')" maxlength="2000" />
        <button type="submit" class="pj-button pj-primary pj-button--compact" :disabled="quickNoteSaving">
          {{ quickNoteSaving ? $t('保存中…') : $t('保存便签') }}
        </button>
        <button type="button" class="pj-button pj-button--compact" :disabled="quickNoteSaving" @click="quickNoteEditing = false">
          {{ $t('取消') }}
        </button>
      </form>
    </div>

    <DetailTabs :model-value="tab" :tabs="baseTabs" prefix="project" :label="$t('项目详情')" @update:model-value="changeTab" />
    <p v-if="error" class="pj-error" role="alert">{{ $systemMessage(error) }}</p>
    <div v-show="tab === 'timeline'" id="project-panel-timeline" role="tabpanel" aria-labelledby="project-tab-timeline">
      <ProjectTimeline :id="item.id" :is-web-only="item.isWebOnly" />
    </div>
    <div v-show="tab === 'graph'" id="project-panel-graph" role="tabpanel" aria-labelledby="project-tab-graph">
      <ProjectRelationGraph :item="item" :active="tab === 'graph'" @updated="emit('updated')" />
    </div>
    <div v-show="tab === 'notes'" id="project-panel-notes" role="tabpanel" aria-labelledby="project-tab-notes">
      <ProjectNotes ref="notes" :key="item.id" :item="item" />
    </div>
    <div v-show="tab === 'overview'" id="project-panel-overview" role="tabpanel" aria-labelledby="project-tab-overview">
      <ProjectWorkspace
        :id="item.id"
        :path="item.path"
        :is-web-only="item.isWebOnly"
        :repo-url="item.repoUrl"
        @ask="archiveAssistant.show($event, [item.id])"
        @bind-local="emit('bindLocal')"
      />
    </div>
    <div v-show="tab === 'entries'" id="project-panel-entries" role="tabpanel" aria-labelledby="project-tab-entries" class="workbench-content">
      <slot name="entries" />
    </div>
    <div v-show="tab === 'info'" id="project-panel-info" role="tabpanel" aria-labelledby="project-tab-info" class="workbench-content">
      <slot name="info" />
    </div>
  </section>
</template>

<style scoped>
.project-launch-toolbar {
  display: flex; justify-content: space-between; gap: 8px 14px; align-items: center;
  padding: 11px 20px; border-bottom: 1px solid var(--divider); flex-wrap: wrap;
  background: color-mix(in srgb, var(--bg-card) 85%, var(--bg-side));
}
.project-toolbar-primary, .project-toolbar-secondary { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; min-width: 0; }
.project-launch-toolbar :deep(.pj-button) { padding: 6px 11px; font-size: 12.5px; gap: 5px; }
.pj-split-menu, .pj-dropdown-wrap { position: relative; display: inline-flex; align-items: center; gap: 6px; }
.pj-dropdown {
  position: absolute; top: calc(100% + 6px); left: 0; z-index: 40; min-width: 176px; padding: 6px;
  display: flex; flex-direction: column; gap: 2px; background: var(--bg-elevated);
  border: 1px solid var(--divider); border-radius: 8px; box-shadow: var(--shadow-pop);
}
.pj-dropdown--right { left: auto; right: 0; }
.pj-dropdown :deep(.pj-button), .pj-dropdown__item {
  width: 100%; justify-content: flex-start; border: none; background: transparent;
  padding: 7px 10px; border-radius: 6px; font-size: 12.5px; color: var(--text-main);
  display: flex; align-items: center; gap: 8px; cursor: pointer; text-align: left; white-space: nowrap;
}
.pj-dropdown :deep(.pj-button:hover), .pj-dropdown__item:hover { background: var(--hover-surface); }
.pj-dropdown :deep(.pj-danger) { color: var(--danger); }
.pj-button--compact { padding: 4px 9px; font-size: 12px; gap: 4px; }
.project-sticky-note {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 7px 20px;
  border-bottom: 1px solid var(--divider);
  background: color-mix(in srgb, var(--hover-surface) 55%, transparent); font-size: 12px;
}
.project-sticky-note__icon { flex: none; color: var(--accent-ink, var(--accent)); }
.project-sticky-note__text { flex: 1; min-width: 180px; display: flex; flex-wrap: wrap; gap: 4px 16px; line-height: 1.5; color: var(--text-main); overflow-wrap: anywhere; }
.project-sticky-note__text strong { color: var(--text-sub); font-weight: 500; }
.project-sticky-note__empty { color: var(--text-faint); }
.project-sticky-note__form { flex: 1; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.project-sticky-note__form input {
  flex: 1 1 200px; min-width: 140px; padding: 5px 9px; border: 1px solid var(--divider);
  border-radius: 6px; background: var(--bg-card); color: var(--text-main); font: inherit; font-size: 12px;
}
.project-workbench > .detail-tabs { padding: 0 20px; }
.workbench-content { padding: 20px 24px; }
.project-workbench { margin: 12px 0 20px; background: var(--bg-card); border: 1px solid var(--divider); border-radius: 12px; overflow: visible; }
@media (max-width: 800px) {
  .project-sticky-note { margin: 10px 16px 4px; }
  .project-launch-toolbar { padding: 14px 16px 0; }
  .project-workbench > .detail-tabs { padding: 0 16px; }
  .workbench-content { padding: 16px; }
}
</style>
