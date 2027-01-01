<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { confirmDialog } from '@/composables/useDialog'
import { errorMessage } from '@/utils'
import { ref, computed, onBeforeUnmount, watch, nextTick } from 'vue'
import { useRoute } from 'vue-router'
import { Plus, Pencil, Star, Download, RefreshCw, Search as SearchIcon } from 'lucide-vue-next'
import EventEditor from './EventEditor.vue'
import ResourceLinks from './ResourceLinks.vue'
import { workspace, localDate } from '@/utils/workspace-api'
import type { TimelineEvent, EvidenceReport } from '@/types/workspace'
import '@/styles/workspace.css'

const props = defineProps<{ id: string; isWebOnly?: boolean }>()
const route = useRoute()
const events = ref<TimelineEvent[]>([])
const mode = ref<'session' | 'day' | 'week' | 'version'>('session')
const milestonesOnly = ref(false)
const searchQuery = ref('')
const highlightedId = ref('')
const error = ref('')
const message = ref('')
const busy = ref(false)
const editor = ref(false)
const editing = ref<TimelineEvent>()
const evidence = ref<EvidenceReport | null>(null)
const showDrafts = ref(true)

let revision = 0
let highlightTimer: ReturnType<typeof setTimeout> | undefined
const published = computed(() => events.value.filter((e) => e.status === 'published'))
const drafts = computed(() => events.value.filter((e) => e.status === 'draft'))
const milestoneCount = computed(() => published.value.filter((e) => e.milestone).length)
const versionCount = computed(() => new Set(published.value.map((e) => e.version.trim()).filter(Boolean)).size)
const dateSpan = computed(() => {
  if (!published.value.length) return ''
  const times = published.value.map((e) => e.occurredAt)
  const first = localDate(new Date(Math.min(...times)))
  const last = localDate(new Date(Math.max(...times)))
  return first === last ? first : `${first} → ${last}`
})
const railEvents = computed(() => {
  const ordered = [...published.value].sort((a, b) => a.occurredAt - b.occurredAt || a.createdAt - b.createdAt)
  if (ordered.length <= 24) return ordered
  const milestones = ordered.filter((e) => e.milestone)
  const picked = new Map<string, TimelineEvent>()
  picked.set(ordered[0].id, ordered[0])
  picked.set(ordered[ordered.length - 1].id, ordered[ordered.length - 1])
  for (const m of milestones.slice(-22)) picked.set(m.id, m)
  if (picked.size < 24) {
    const step = Math.max(1, Math.floor(ordered.length / (24 - picked.size)))
    for (let i = 0; i < ordered.length && picked.size < 24; i += step) picked.set(ordered[i].id, ordered[i])
  }
  return [...picked.values()].sort((a, b) => a.occurredAt - b.occurredAt || a.createdAt - b.createdAt)
})
const filteredPublished = computed(() => {
  const needle = searchQuery.value.trim().toLowerCase()
  return published.value.filter((e) => {
    if (milestonesOnly.value && !e.milestone) return false
    if (!needle) return true
    return `${e.title} ${e.body} ${e.version}`.toLowerCase().includes(needle)
  })
})
const groups = computed(() => {
  const map = new Map<string, TimelineEvent[]>()
  for (const e of filteredPublished.value) {
    let label = ''
    const date = new Date(e.occurredAt)
    if (mode.value === 'day') label = localDate(date)
    if (mode.value === 'week') {
      date.setDate(date.getDate() - ((date.getDay() + 6) % 7))
      label = tr('{p0} 起的一周', { p0: localDate(date) })
    }
    if (mode.value === 'version') label = e.version || tr('未标记版本 / 阶段')
    const key = mode.value === 'session' ? e.id : label
    map.set(key, [...(map.get(key) || []), e])
  }
  return [...map].map(([key, items]) => ({ key, label: mode.value === 'session' ? '' : key, items }))
})

async function jumpToEvent(ev: TimelineEvent) {
  if (milestonesOnly.value && !ev.milestone) milestonesOnly.value = false
  if (searchQuery.value.trim()) searchQuery.value = ''
  highlightedId.value = ev.id
  clearTimeout(highlightTimer)
  highlightTimer = setTimeout(() => {
    if (highlightedId.value === ev.id) highlightedId.value = ''
  }, 1800)
  await nextTick()
  document.getElementById('event-' + ev.id)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

async function load() {
  const run = ++revision
  try {
    const rows = await workspace.timeline.events(props.id)
    if (run === revision) events.value = rows
  } catch (e) {
    if (run === revision) error.value = errorMessage(e)
  }
}

watch(
  () => props.id,
  () => {
    events.value = []
    error.value = ''
    evidence.value = null
    milestonesOnly.value = false
    searchQuery.value = ''
    highlightedId.value = ''
    void load()
  },
  { immediate: true }
)

const unsubscribe = workspace.onChanged(() => void load())
onBeforeUnmount(() => {
  revision++
  clearTimeout(highlightTimer)
  unsubscribe()
})

async function action(fn: () => Promise<unknown>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await fn()
    await load()
  } catch (e) {
    error.value = errorMessage(e)
  } finally {
    busy.value = false
  }
}

function edit(event?: TimelineEvent) {
  editing.value = event
  editor.value = true
}

async function check() {
  await action(async () => {
    evidence.value = await workspace.timeline.check(props.id)
    message.value = evidence.value.message
  })
}

async function generateDraft() {
  await action(async () => {
    const value = await workspace.timeline.generate(props.id)
    message.value = value ? tr('已生成事实草稿，可编辑后发布。') : tr('没有新的记录依据。')
    showDrafts.value = true
    evidence.value = null
  })
}

async function remove(event: TimelineEvent) {
  if (
    !(await confirmDialog({
      title: tr('移除这条项目日志？'),
      message: tr('仅移除本条日志记录，关联的原资料与项目文件均会保留。'),
      confirmText: tr('移除记录'),
      tone: 'danger'
    }))
  ) {
    return
  }
  await action(() => workspace.timeline.remove(props.id, event.id))
}

watch(
  () => [route.query.event, events.value.length],
  async () => {
    await nextTick()
    const id = String(route.query.event || '')
    if (id) document.getElementById('event-' + id)?.scrollIntoView({ block: 'center' })
  }
)
</script>

<template>
  <section class="ws timeline">
    <header class="ws-header">
      <div>
        <h2>{{ $t('这件事的来龙去脉') }}</h2>
        <p class="ws-muted">{{ $t('留下经过，也记住下一步。') }}</p>
      </div>
      <button
        class="ws-button"
        :disabled="busy"
        @click="action(async () => { const file = await workspace.timeline.export(id); if (file) message = $t('日志已导出到 ') + file })"
      >
        <Download :size="15" />{{ $t('导出日志') }}
      </button>
      <button class="ws-button primary" @click="edit()"><Plus :size="17" />{{ $t('记一笔') }}</button>
    </header>
    <p v-if="error" class="ws-error" role="alert">{{ $systemMessage(error) }}</p>
    <ResourceLinks owner="project" :id="id" :title="$t('项目关联资料')" />
    <div class="ws-toolbar">
      <h3>{{ $t('项目日志') }}<span class="ws-muted">{{ published.length }}</span></h3>
      <span class="ws-spacer" />
      <div v-if="published.length" class="timeline-filter-bar">
        <label class="timeline-search">
          <SearchIcon :size="13" />
          <input v-model="searchQuery" type="search" :aria-label="$t('筛选项目日志')" :placeholder="$t('筛选标题、内容或版本…')" />
        </label>
        <button
          type="button"
          class="ws-button timeline-milestone-toggle"
          :aria-pressed="milestonesOnly"
          @click="milestonesOnly = !milestonesOnly"
        >
          <Star :size="13" />{{ $t('仅看重要节点') }}
          <span v-if="milestoneCount">({{ milestoneCount }})</span>
        </button>
      </div>
      <div class="ws-tabs">
        <button
          v-for="(label, key) in { session: $t('工作段'), day: $t('天'), week: $t('周'), version: $t('版本') }"
          :key="key"
          :class="{ active: mode === key }"
          @click="mode = key"
        >
          {{ label }}
        </button>
      </div>
    </div>
    <section v-if="published.length" class="timeline-pulse" :aria-label="$t('项目演进概览')">
      <div class="timeline-pulse-stats">
        <span>{{ $t('共 {p0} 条日志', { p0: published.length }) }}</span>
        <span>{{ $t('{p0} 个重要节点', { p0: milestoneCount }) }}</span>
        <span v-if="versionCount">{{ $t('{p0} 个版本标记', { p0: versionCount }) }}</span>
        <span v-if="dateSpan">{{ $t('跨度 {p0}', { p0: dateSpan }) }}</span>
      </div>
      <div class="timeline-rail" role="navigation" :aria-label="$t('时间轴快捷定位')">
        <div class="timeline-rail-track" aria-hidden="true" />
        <button
          v-for="ev in railEvents"
          :key="ev.id"
          type="button"
          class="timeline-rail-dot"
          :class="{ milestone: ev.milestone, active: highlightedId === ev.id }"
          :title="`${localDate(new Date(ev.occurredAt))} · ${ev.title}`"
          :aria-label="`${localDate(new Date(ev.occurredAt))} ${ev.title}`"
          @click="jumpToEvent(ev)"
        >
          <span class="timeline-rail-node" />
          <small v-if="ev.milestone || railEvents.length <= 6" class="timeline-rail-label">
            {{ ev.version || localDate(new Date(ev.occurredAt)).slice(5) }}
          </small>
        </button>
      </div>
    </section>
    <div v-if="!isWebOnly" class="timeline-suggestion">
      <span class="ws-muted">{{ message || $t('按需检查 Git 提交与目录变化，生成客观的事实草稿。') }}</span>
      <button class="ws-button" :disabled="busy" @click="check"><RefreshCw :size="14" />{{ $t('检查变化') }}</button>
      <button class="ws-button" :disabled="busy" @click="generateDraft">{{ $t('事实草稿') }}</button>
    </div>
    <details v-if="evidence?.key" class="timeline-evidence">
      <summary>{{ $t('查看本次依据') }}</summary>
      <pre>{{ evidence.text }}</pre>
    </details>
    <section v-if="drafts.length" class="timeline-drafts">
      <button class="ws-button" @click="showDrafts = !showDrafts">
        {{ $t('待确认 {p0} 条 {p1}', { p0: drafts.length, p1: showDrafts ? $t('收起') : $t('展开') }) }}
      </button>
      <template v-if="showDrafts">
        <article v-for="event in drafts" :id="'event-' + event.id" :key="event.id" class="timeline-event draft">
          <header>
            <h3>{{ event.title }}</h3>
            <span class="ws-badge">{{ $t('草稿') }}</span>
          </header>
          <p class="ws-pre">{{ event.body }}</p>
          <details class="timeline-evidence">
            <summary>{{ $t('来源依据 · {p0} 条', { p0: event.evidence.length }) }}</summary>
            <pre>{{ event.evidence.join('\n') }}</pre>
          </details>
          <div class="ws-toolbar">
            <button class="ws-button primary" :disabled="busy" @click="action(() => workspace.timeline.publish(id, event.id))">
              {{ $t('确认发布') }}
            </button>
            <button class="ws-button" @click="edit(event)">{{ $t('编辑草稿') }}</button>
            <button class="ws-button" :disabled="busy" @click="action(() => workspace.timeline.dismiss(id, event.id))">
              {{ $t('忽略建议') }}
            </button>
          </div>
        </article>
      </template>
    </section>
    <div v-if="!published.length" class="ws-empty">
      <h2>{{ $t('从第一笔开始') }}</h2>
      <p>{{ $t('记录一次推进、一个决定，或一个值得记住的结果。') }}</p>
      <button class="ws-button primary" @click="edit()">{{ $t('记一笔') }}</button>
    </div>
    <div v-else-if="!filteredPublished.length" class="ws-empty timeline-filter-empty">
      <p>{{ $t('当前筛选条件下没有匹配的日志记录。') }}</p>
      <button class="ws-button" @click="milestonesOnly = false; searchQuery = ''">{{ $t('清空筛选') }}</button>
    </div>
    <section v-for="group in groups" :key="group.key" class="timeline-group">
      <header v-if="group.label" class="timeline-group-title">
        <h3>{{ group.label }}</h3>
        <p class="ws-muted">
          {{ $t('{p0} 次记录 · {p1} 个重要节点', { p0: group.items.length, p1: group.items.filter((e) => e.milestone).length }) }}
        </p>
      </header>
      <article
        v-for="event in group.items"
        :id="'event-' + event.id"
        :key="event.id"
        class="timeline-event"
        :class="{ 'is-milestone': event.milestone, 'is-highlighted': highlightedId === event.id }"
      >
        <header>
          <time>{{ new Date(event.occurredAt).toLocaleDateString($locale) }}</time>
          <Star v-if="event.milestone" :size="15" />
          <span v-if="event.version" class="ws-badge">{{ event.version }}</span>
          <span v-if="event.revised" class="ws-badge">{{ $t('已人工修订') }}</span>
          <span class="timeline-event-actions">
            <button class="ws-icon" :aria-label="$t('编辑项目记录')" @click="edit(event)"><Pencil :size="15" /></button>
            <button class="ws-icon" :aria-label="$t('移除项目记录')" :disabled="busy" @click="remove(event)">×</button>
          </span>
        </header>
        <h3>{{ event.title }}</h3>
        <p class="ws-pre">{{ event.body }}</p>
        <details v-if="event.evidence.length" class="timeline-evidence">
          <summary>{{ $t('查看 {p0} 条原始依据', { p0: event.evidence.length }) }}</summary>
          <pre>{{ event.evidence.join('\n') }}</pre>
        </details>
        <ResourceLinks owner="event" :id="event.id" :title="$t('记录中的资料')" />
      </article>
    </section>
    <EventEditor v-if="editor" :project-id="id" :event="editing" @close="editor = false" @saved="load" />
  </section>
</template>

<style scoped>
.timeline { padding: 26px 28px; }
.timeline > .ws-header h2 { margin: 0; }
.timeline-suggestion { display: flex; gap: 9px; align-items: center; flex-wrap: wrap; border: 1px solid var(--divider); padding: 12px; border-radius: 5px; margin-bottom: 18px; }
.timeline-suggestion > span { flex: 1; min-width: 190px; overflow-wrap: anywhere; }
.timeline-suggestion .ws-button { font-size: 12px; padding: 6px 10px; }
.timeline-event { position: relative; border-left: 1px solid var(--divider); margin-left: 7px; padding: 6px 12px 24px 25px; border-radius: 6px; transition: background 220ms ease; }
.timeline-event:before { content: ''; position: absolute; width: 7px; height: 7px; border-radius: 50%; border: 1px solid var(--accent); background: var(--bg-main); left: -4px; top: 15px; }
.timeline-event.is-milestone:before { width: 9px; height: 9px; left: -5px; top: 14px; background: var(--accent); }
.timeline-event.is-highlighted { background: color-mix(in srgb, var(--accent) 10%, transparent); }
.timeline-filter-bar { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.timeline-search { display: inline-flex; align-items: center; gap: 6px; padding: 0 9px; border: 1px solid var(--divider); border-radius: 6px; background: var(--bg-main); color: var(--text-faint); }
.timeline-search input { border: 0; background: transparent; padding: 5px 0; font: inherit; font-size: 12px; color: var(--text-main); width: 155px; outline: none; }
.timeline-milestone-toggle { font-size: 12px; padding: 5px 10px; }
.timeline-milestone-toggle[aria-pressed='true'] { border-color: var(--accent); background: var(--active-surface); color: var(--accent-ink, var(--accent)); }
.timeline-pulse { margin: 0 0 16px; padding: 13px 16px; border: 1px solid var(--divider); border-radius: 9px; background: color-mix(in srgb, var(--bg-main) 72%, var(--bg-card)); }
.timeline-pulse-stats { display: flex; gap: 8px 18px; flex-wrap: wrap; font-size: 12px; color: var(--text-sub); margin-bottom: 12px; }
.timeline-rail { position: relative; display: flex; align-items: flex-start; justify-content: space-between; gap: 6px; padding: 4px 6px 2px; overflow-x: auto; }
.timeline-rail-track { position: absolute; left: 10px; right: 10px; top: 11px; height: 2px; background: var(--divider); pointer-events: none; }
.timeline-rail-dot { position: relative; z-index: 1; display: flex; flex-direction: column; align-items: center; gap: 5px; padding: 2px 4px; background: transparent; border: 0; cursor: pointer; min-width: 24px; }
.timeline-rail-node { width: 10px; height: 10px; border-radius: 50%; border: 1.5px solid var(--text-sub); background: var(--bg-card); transition: transform 140ms ease, border-color 140ms ease, background 140ms ease; }
.timeline-rail-dot.milestone .timeline-rail-node { width: 13px; height: 13px; margin-top: -1.5px; border-color: var(--accent); background: var(--accent); }
.timeline-rail-dot:hover .timeline-rail-node, .timeline-rail-dot.active .timeline-rail-node { transform: scale(1.25); border-color: var(--accent); }
.timeline-rail-label { font-size: 10px; color: var(--text-faint); white-space: nowrap; max-width: 68px; overflow: hidden; text-overflow: ellipsis; }
.timeline-rail-dot.milestone .timeline-rail-label { color: var(--accent-ink, var(--accent)); font-weight: 500; }
.timeline-filter-empty { padding: 30px 16px; }
.timeline-event header { display: flex; align-items: center; gap: 10px; margin-bottom: 9px; }
.timeline-event header time { font-size: 12px; color: var(--text-sub); }
.timeline-event header svg { color: var(--accent-ink, var(--accent)); }
.timeline-event-actions { margin-left: auto; display: flex; }
.timeline-event > h3 { font-size: 17px; font-weight: 500; }
.timeline-event > p { font-size: 14px; line-height: 1.9; }
.timeline-event .ws-links { max-width: 750px; }
.timeline-evidence { font-size: 12px; color: var(--text-sub); margin: 12px 0; }
.timeline-evidence summary { cursor: pointer; }
.timeline-evidence pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 280px; overflow: auto; padding: 15px; background: var(--ws-tint); font-size: 11px; }
.timeline-group-title { padding: 16px 0 18px; }
.timeline-group-title h3 { font-size: 16px; }
.timeline-drafts { margin: 18px 0; }
.timeline-drafts .draft { margin: 15px 0; background: var(--ws-tint); border: 1px solid var(--divider); border-radius: 6px; padding: 20px; }
.timeline-drafts .draft:before { display: none; }
@media (max-width: 900px) {
  .timeline { padding: 20px 16px; }
}
</style>
