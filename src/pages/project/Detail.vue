<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { confirmDialog } from '@/composables/useDialog'
import { errorMessage } from '@/utils'
import { onBeforeUnmount, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ArrowLeft, ArrowUpRight, Plus, Pencil, Star, Trash2, RefreshCw, FileText, Link, Code2, FolderKanban, Globe, FolderPlus, ExternalLink } from 'lucide-vue-next'
import { useToast } from '@/composables/useToast'
import type { ProjectCandidate, ProjectEntry, ProjectItem } from '@/types/project'
import ProjectWorkbench from '@/components/project/ProjectWorkbench.vue'
import ProjectDialog from '@/components/project/ProjectDialog.vue'
import ProjectEdit from '@/components/project/ProjectEdit.vue'
import ProjectEntryEditor from '@/components/project/ProjectEntryEditor.vue'
import ProjectSidebar from '@/components/project/ProjectSidebar.vue'
import '@/styles/project.css'

const projectApi = window.baoyi.project
const props = defineProps<{ id: string }>()
const router = useRouter()
const { error: toastError, success } = useToast()
const item = ref<ProjectItem | null>(null)
const error = ref('')
const edit = ref(false)
const entryEditor = ref(false)
const entry = ref<ProjectEntry>()
const busy = ref(false)
const scan = ref<ProjectCandidate | null>(null)
const sourceNames: Record<string, string> = {
  get self() { return tr('自己建立') },
  get 'third-party'() { return tr('第三方项目') },
  get mixed() { return tr('混合来源') },
  get unknown() { return tr('来源未标记') }
}
const stateNames: Record<string, string> = {
  get active() { return tr('使用中') },
  get maintaining() { return tr('维护中') },
  get paused() { return tr('已暂停') },
  get archived() { return tr('已归档') }
}
let loadRun = 0
let disposed = false
async function load() {
  const run = ++loadRun
  const id = props.id
  try {
    const result = await projectApi.get(id)
    if (!disposed && run === loadRun && id === props.id) {
      item.value = result
      error.value = result ? '' : tr('找不到这个项目')
    }
  } catch (e) {
    if (!disposed && run === loadRun) error.value = errorMessage(e)
  }
}
watch(
  () => props.id,
  () => {
    item.value = null
    error.value = ''
    edit.value = false
    entryEditor.value = false
    scan.value = null
    entry.value = undefined
    void load()
  },
  { immediate: true }
)
const unsubscribe = projectApi.onChanged(() => void load())
onBeforeUnmount(() => {
  disposed = true
  loadRun++
  unsubscribe()
})
async function action(fn: () => Promise<unknown>) {
  if (busy.value) return
  busy.value = true
  try {
    await fn()
    await load()
  } catch (e) {
    toastError(errorMessage(e))
  } finally {
    busy.value = false
  }
}
function editEntry(e?: ProjectEntry) {
  entry.value = e
  entryEditor.value = true
}
async function removeEntry(e: ProjectEntry) {
  if (
    !item.value ||
    !(await confirmDialog({
      title: tr('移除入口「{p0}」？', { p0: e.label }),
      message: tr('仅移除项目入口登记，本地原文件保留。'),
      confirmText: tr('移除入口'),
      tone: 'danger'
    }))
  ) {
    return
  }
  await action(() => projectApi.removeEntry(props.id, e.id, JSON.parse(JSON.stringify(e))))
}
async function setDefault(e: ProjectEntry) {
  await action(() => projectApi.update(props.id, { defaultEntryId: e.id }))
}
async function remove() {
  const target = item.value
  if (
    !target ||
    busy.value ||
    !(await confirmDialog({
      title: tr('从项目库移除「{p0}」？', { p0: target.name }),
      message: tr('仅移除抱一中的项目登记与日志记录，本地项目目录和原文件均保留在原位置。'),
      confirmText: tr('仅移除记录'),
      tone: 'danger'
    }))
  ) {
    return
  }
  await action(async () => {
    await projectApi.remove(target.id)
    await router.push('/project')
  })
}
async function rescan() {
  const id = props.id
  await action(async () => {
    const result = await projectApi.rescan(id)
    if (!disposed && props.id === id) scan.value = result
  })
}
async function acceptScan() {
  if (!item.value || !scan.value) return
  const paths = new Set(item.value.entries.map((e) => e.path.toLowerCase()))
  const added = scan.value.entries.filter((e) => !paths.has(e.path.toLowerCase()))
  await action(() => projectApi.update(props.id, JSON.parse(JSON.stringify({ entries: [...item.value!.entries, ...added].slice(0, 100) }))))
  scan.value = null
}
async function openWebUrl() {
  if (!item.value?.repoUrl) return
  try {
    await window.baoyi.app.openUrl(item.value.repoUrl)
  } catch (e) {
    toastError(errorMessage(e))
  }
}
async function bindLocalDir() {
  await action(async () => {
    const updated = await projectApi.bindLocal(props.id)
    if (updated) success(tr('已绑定本地目录，原有标签、日志与关系已保留'))
  })
}
</script>

<template>
  <main class="pj-detail project-detail-tabs">
    <ProjectSidebar :id="id" />
    <div class="pj-detail-top">
      <button class="pj-back" @click="router.push('/project')"><ArrowLeft :size="15" />{{ $t('项目库') }}</button>
    </div>
    <div v-if="error" class="pj-error" role="alert" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      <span>{{ $systemMessage(error) }}</span>
      <button type="button" class="pj-button" @click="load">{{ $t('重新加载') }}</button>
    </div>
    <template v-if="item">
      <header class="pj-detail-header">
        <div class="pj-project-symbol pj-symbol-large" :class="{ 'pj-symbol-web': item.isWebOnly }">
          <Globe v-if="item.isWebOnly" :size="22" />
          <FolderKanban v-else :size="22" />
        </div>
        <div class="pj-detail-title">
          <div class="pj-detail-heading-row">
            <h1>{{ item.name }}</h1>
            <div class="pj-tags">
              <span v-if="item.isWebOnly" class="pj-tag-web">{{ $t('网页参考') }}</span>
              <span>{{ item.category }}</span>
              <span>{{ sourceNames[item.source] }}</span>
              <span>{{ stateNames[item.state] }}</span>
              <span v-if="item.version">v{{ item.version }}</span>
            </div>
          </div>
          <p>{{ item.summary || $t('为项目添加一句简介，方便下次找回。') }}</p>
        </div>
        <button class="pj-icon" :aria-label="$t('编辑项目')" :title="$t('编辑项目')" @click="edit = true">
          <Pencil :size="18" />
        </button>
      </header>
      <div v-if="item.isWebOnly" class="pj-web-banner">
        <Globe :size="16" />
        <span>{{ $t('纯网页参考项目 · 尚未绑定本地源码目录，可先整理日志与关系图谱，需要时再绑定本地目录。') }}</span>
        <button class="pj-button" :disabled="busy" @click="openWebUrl"><ExternalLink :size="14" />{{ $t('打开网页') }}</button>
        <button class="pj-button pj-primary" :disabled="busy" @click="bindLocalDir"><FolderPlus :size="14" />{{ $t('绑定本地目录') }}</button>
      </div>
      <div v-else-if="!item.available" class="pj-error">
        {{ $t('项目位置失效。') }}
        <button class="pj-button" @click="action(() => projectApi.relocate(id))">{{ $t('重新定位') }}</button>
      </div>
      <ProjectWorkbench :key="item.id" :item="item" @updated="load" @bind-local="bindLocalDir">
        <template #open-action>
          <button class="pj-button pj-primary" :disabled="busy" @click="action(() => projectApi.open(id))">
            <ArrowUpRight :size="16" />{{ item.entries.find((e) => e.id === item!.defaultEntryId)?.label || (item.isWebOnly ? $t('打开参考网页') : $t('打开项目')) }}
          </button>
        </template>
        <template #manage-actions>
          <button v-if="item.isWebOnly" class="pj-button" :disabled="busy" @click="bindLocalDir">
            <FolderPlus :size="14" />{{ $t('绑定本地目录') }}
          </button>
          <button v-else class="pj-button" :disabled="busy" :title="$t('重新扫描项目目录中的入口候选')" @click="rescan">
            <RefreshCw :size="14" />{{ $t('刷新入口候选') }}
          </button>
          <button v-if="item.repoUrl" class="pj-button" :disabled="busy" @click="openWebUrl">
            <ExternalLink :size="14" />{{ $t('打开仓库网页') }}
          </button>
          <button class="pj-button pj-danger" :disabled="busy" @click="remove">
            <Trash2 :size="14" />{{ $t('删除项目') }}
          </button>
        </template>
        <template #entries>
          <section class="pj-section">
            <header>
              <div>
                <h2>{{ $t('项目入口') }}</h2>
                <p>{{ $t('在熟悉的工具中继续工作') }}</p>
              </div>
              <button class="pj-button" @click="editEntry()"><Plus :size="16" />{{ $t('添加入口') }}</button>
            </header>
            <div class="pj-entries">
              <article v-for="e in item.entries" :key="e.id" class="pj-entry">
                <div class="pj-entry-icon">
                  <Link v-if="e.type === 'url'" :size="20" />
                  <Code2 v-else-if="e.type === 'command'" :size="20" />
                  <FileText v-else :size="20" />
                </div>
                <button class="pj-entry-main" :disabled="busy" @click="action(() => projectApi.open(id, e.id))">
                  <strong>{{ e.label }}<Star v-if="e.id === item.defaultEntryId" :size="12" /></strong>
                  <span>{{ e.role }} · {{ e.path }}</span>
                </button>
                <button
                  class="pj-icon"
                  :class="{ selected: e.id === item.defaultEntryId }"
                  :disabled="busy || e.id === item.defaultEntryId"
                  :aria-label="$t('设为默认入口 ') + e.label"
                  @click="setDefault(e)"
                >
                  <Star :size="15" />
                </button>
                <button class="pj-icon" :disabled="busy" :aria-label="$t('编辑入口 ') + e.label" @click="editEntry(e)">
                  <Pencil :size="15" />
                </button>
                <button class="pj-icon" :disabled="busy" :aria-label="$t('移除入口 ') + e.label" @click="removeEntry(e)">
                  <Trash2 :size="15" />
                </button>
              </article>
            </div>
          </section>
        </template>
        <template #info>
          <aside class="pj-properties">
            <h2>{{ $t('项目资料') }}</h2>
            <dl>
              <template v-if="item.repoUrl">
                <dt>{{ $t('仓库 / 网页地址') }}</dt>
                <dd>
                  <button type="button" class="pj-link-inline" @click="openWebUrl">
                    <Globe :size="13" /><span>{{ item.repoUrl }}</span><ExternalLink :size="12" />
                  </button>
                </dd>
              </template>
              <dt>{{ $t('主位置') }}</dt>
              <dd class="pj-path">{{ item.isWebOnly ? $t('尚未绑定本地目录') : item.path }}</dd>
              <dt>{{ $t('分组') }}</dt>
              <dd>{{ item.group || $t('未分组') }}</dd>
              <dt>{{ $t('标签') }}</dt>
              <dd>{{ item.tags.join(' · ') || $t('未添加') }}</dd>
              <dt>{{ $t('识别依据') }}</dt>
              <dd>{{ item.evidence || $t('手动登记') }}</dd>
              <dt>{{ $t('最近通过抱一打开') }}</dt>
              <dd>{{ item.lastOpenedAt ? new Date(item.lastOpenedAt).toLocaleString($locale) : $t('尚未打开') }}</dd>
              <dt>{{ $t('登记时间') }}</dt>
              <dd>{{ new Date(item.createdAt).toLocaleDateString($locale) }}</dd>
            </dl>
            <section class="pj-section pj-info-notes">
              <header>
                <h2>{{ $t('项目备注') }}</h2>
                <button class="pj-icon" :aria-label="$t('编辑备注')" @click="edit = true"><Pencil :size="16" /></button>
              </header>
              <p class="pj-notes">{{ item.notes || $t('记录用途、注意事项，或留下一句下次要做的事。') }}</p>
            </section>
          </aside>
        </template>
      </ProjectWorkbench>
      <ProjectEdit v-if="edit" :item="item" @close="edit = false" @saved="load" />
      <ProjectEntryEditor v-if="entryEditor" :item="item" :entry="entry" @close="entryEditor = false" @saved="load" />
      <ProjectDialog v-if="scan" :title="$t('发现的项目入口')" :busy="busy" @close="scan = null">
        <p class="pj-muted">{{ $t('扫描依据：{p0}。保留已设置的名称、状态和默认入口，只补充新发现的位置。', { p0: scan.evidence }) }}</p>
        <ul>
          <li v-for="e in scan.entries.filter((e) => !item!.entries.some((x) => x.path.toLowerCase() === e.path.toLowerCase()))" :key="e.id">
            {{ e.label }}
          </li>
        </ul>
        <template #footer>
          <button class="pj-button" :disabled="busy" @click="scan = null">{{ $t('取消') }}</button>
          <button class="pj-button pj-primary" :disabled="busy" @click="acceptScan">{{ $t('补充新入口') }}</button>
        </template>
      </ProjectDialog>
    </template>
  </main>
</template>
