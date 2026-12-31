<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { CheckCircle2, Filter, Loader2, Search, Signal, Square, X } from 'lucide-vue-next'
import type {
  SubscriptionPreviewResult,
  SubscriptionPreviewSite,
  SubscriptionProbeResult,
  VideoSourceCatalogOption,
  VideoSourceContentRating
} from '@/types/video-source'
import { errorMessage, plain } from '@/utils'

export interface SelectedSubscriptionSite {
  id: string
  name: string
  apiUrl: string
  contentRating: VideoSourceContentRating
  categories?: VideoSourceCatalogOption[]
}

const props = defineProps<{
  preview: SubscriptionPreviewResult
  busy: boolean
}>()

const emit = defineEmits<{
  cancel: []
  confirm: [sites: SelectedSubscriptionSite[]]
}>()

const PROBE_BATCH_SIZE = 6

const query = ref('')
const selected = ref<Set<string>>(new Set())
const probes = ref<Record<string, SubscriptionProbeResult>>({})
const probing = ref(false)
const probingIds = ref<Set<string>>(new Set())
const probeTotal = ref(0)
const probeDone = ref(0)
const onlyAvailable = ref(false)
let activeProbe: AbortController | null = null
const individualProbes = new Map<string, AbortController>()

onBeforeUnmount(() => {
  stopProbe()
})

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host
  } catch {
    return rawUrl
  }
}

function stopProbe(): void {
  activeProbe?.abort()
  activeProbe = null
  for (const controller of individualProbes.values()) controller.abort()
  individualProbes.clear()
  probing.value = false
  probingIds.value = new Set()
}

const searched = computed(() => {
  const kw = query.value.trim().toLowerCase()
  if (!kw) return props.preview.items
  return props.preview.items.filter(
    (item) =>
      item.name.toLowerCase().includes(kw) ||
      item.apiUrl.toLowerCase().includes(kw) ||
      item.origin.toLowerCase().includes(kw)
  )
})

const filtered = computed(() => {
  if (!onlyAvailable.value) return searched.value
  return searched.value.filter((item) => isAvailable(item.id))
})

const testedCount = computed(() =>
  props.preview.items.reduce((acc, item) => acc + (probes.value[item.id] ? 1 : 0), 0)
)

const availableCount = computed(() =>
  props.preview.items.reduce((acc, item) => acc + (isAvailable(item.id) ? 1 : 0), 0)
)

function isAvailable(id: string): boolean {
  return probes.value[id]?.ok === true && probes.value[id]?.playable === true
}


const availableSelectable = computed(() => {
  const okItems = searched.value.filter((item) => isAvailable(item.id))
  const okUninstalled = okItems.filter((item) => !item.installed)
  return okUninstalled.length > 0 ? okUninstalled : okItems
})

const allSearchedTested = computed(
  () => searched.value.length > 0 && searched.value.every((item) => Boolean(probes.value[item.id]))
)

async function testSite(item: SubscriptionPreviewSite, signal: AbortSignal): Promise<void> {
  if (signal.aborted || individualProbes.has(item.id)) return
  const controller = new AbortController()
  individualProbes.set(item.id, controller)
  const cancelled = AbortSignal.any([signal, controller.signal])
  probingIds.value = new Set([...probingIds.value, item.id])
  try {
    const results = await window.baoyi.video.sources.probeSubscriptionSites(
      plain([{ id: item.id, name: item.name, apiUrl: item.apiUrl }])
    )
    if (!cancelled.aborted && results[0]) probes.value = { ...probes.value, [item.id]: results[0] }
  } catch (cause) {
    if (!cancelled.aborted) probes.value = { ...probes.value, [item.id]: {
      id: item.id, ok: false, playable: false, ms: 0, reason: errorMessage(cause)
    } }
  } finally {
    if (individualProbes.get(item.id) === controller) {
      individualProbes.delete(item.id)
      const next = new Set(probingIds.value)
      next.delete(item.id)
      probingIds.value = next
    }
  }
}

async function testSingle(item: SubscriptionPreviewSite): Promise<void> {
  await testSite(item, new AbortController().signal)
}

async function startProbe(): Promise<void> {
  if (probing.value) { stopProbe(); return }
  const untested = searched.value.filter((item) => !probes.value[item.id])
  const targets = untested.length ? untested : searched.value
  if (!targets.length) return
  const controller = new AbortController()
  activeProbe = controller
  probing.value = true
  probeTotal.value = targets.length
  probeDone.value = 0
  let cursor = 0
  try {
    await Promise.all(Array.from({ length: Math.min(PROBE_BATCH_SIZE, targets.length) }, async () => {
      while (!controller.signal.aborted && cursor < targets.length) {
        const item = targets[cursor++]
        await testSite(item, controller.signal)
        if (!controller.signal.aborted) probeDone.value++
      }
    }))
  } finally {
    if (activeProbe === controller) { activeProbe = null; probing.value = false }
  }
}

function toggle(id: string): void {
  const next = new Set(selected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selected.value = next
}

function selectAvailable(): void {
  if (!availableSelectable.value.length) return
  selected.value = new Set(availableSelectable.value.map((item) => item.id))
}

function selectAllVisible(): void {
  const next = new Set(selected.value)
  for (const item of filtered.value) next.add(item.id)
  selected.value = next
}

function selectUninstalledVisible(): void {
  selected.value = new Set(filtered.value.filter((item) => !item.installed).map((item) => item.id))
}

function clearSelection(): void {
  selected.value = new Set()
}

function handleCancel(): void {
  stopProbe()
  emit('cancel')
}

const selectionNotice = computed(() => {const count = props.preview.items.filter(item=>selected.value.has(item.id) && probes.value[item.id]?.ok === false).length;return count})
function submit(): void {
  stopProbe()
  const chosen: SelectedSubscriptionSite[] = props.preview.items
    .filter((item: SubscriptionPreviewSite) => selected.value.has(item.id))
    .map((item) => ({
      id: item.id,
      name: item.name,
      apiUrl: item.apiUrl,
      contentRating: item.contentRating,
      categories: probes.value[item.id]?.categories
    }))
  if (chosen.length) emit('confirm', chosen)
}
</script>

<template>
  <section class="sub-picker">
    <p v-if="selectionNotice" role="status">{{ $t('已选中 {p0} 个暂不可用的站点，导入后需重新检查或更换地址', {p0:selectionNotice}) }}</p>
    <div class="sub-picker__summary">
      <div class="sub-picker__summaryMain">
        <strong>{{ $t('筛选并检测订阅站点') }}</strong>
        <span>
          {{ $t('共解析 {p0} 个候选源', { p0: preview.items.length }) }}
          <template v-if="preview.rejected.length">
            · {{ $t('已跳过 {p0} 个不兼容或受限条目', { p0: preview.rejected.length }) }}
          </template>
        </span>
      </div>
      <p v-if="testedCount > 0" class="sub-picker__stats">
        <CheckCircle2 :size="14" />
        {{ $t('已测 {p0} / {p1} · 可直接播放 {p2} 个', { p0: testedCount, p1: preview.items.length, p2: availableCount }) }}
      </p>
      <p v-else class="sub-picker__tip">
        {{ $t('可直接勾选感兴趣的源导入，也可逐个测试或批量检查；测试尚未结束时仍可导入已选源。') }}
      </p>
    </div>

    <div v-if="preview.items.length > 6" class="sub-picker__search">
      <Search :size="14" />
      <input
        v-model="query"
        class="sub-picker__searchInput"
        :placeholder="$t('按站点名称或域名筛选…')"
        :aria-label="$t('按站点名称或域名筛选')"
      />
      <button v-if="query" type="button" class="sub-picker__clear" :aria-label="$t('清空搜索')" @click="query = ''">
        <X :size="13" />
      </button>
    </div>

    <div class="sub-picker__toolbar">
      <button
        type="button"
        class="btn btn--subtle"
        :disabled="busy || searched.length === 0"
        @click="startProbe"
      >
        <Square v-if="probing" :size="13" />
        <Signal v-else :size="14" />
        <template v-if="probing">
          {{ $t('停止测试（{p0}/{p1}）', { p0: probeDone, p1: probeTotal }) }}
        </template>
        <template v-else-if="allSearchedTested">
          {{ $t('重新测试') }}
        </template>
        <template v-else>
          {{ $t('测试可用性') }}
        </template>
      </button>

      <button
        v-if="availableSelectable.length > 0"
        type="button"
        class="btn btn--subtle sub-picker__okBtn"
        :disabled="busy"
        @click="selectAvailable"
      >
        <CheckCircle2 :size="13" />
        {{ $t('勾选可用源（{p0}）', { p0: availableSelectable.length }) }}
      </button>

      <button
        v-if="testedCount > 0"
        type="button"
        class="btn btn--subtle"
        :class="{ 'is-active': onlyAvailable }"
        :aria-pressed="onlyAvailable"
        :disabled="busy"
        @click="onlyAvailable = !onlyAvailable"
      >
        <Filter :size="13" />
        {{ $t('仅看可用') }}
      </button>

      <button type="button" class="btn btn--ghost" :disabled="busy || !filtered.length" @click="selectAllVisible">
        {{ $t('全选') }}
      </button>
      <button type="button" class="btn btn--ghost" :disabled="busy || !filtered.length" @click="selectUninstalledVisible">
        {{ $t('选未添加') }}
      </button>
      <button type="button" class="btn btn--ghost" :disabled="busy || selected.size === 0" @click="clearSelection">
        {{ $t('清空') }}
      </button>
    </div>

    <div class="sub-picker__list" role="list">
      <p v-if="!filtered.length" class="sub-picker__empty">
        {{ onlyAvailable ? $t('暂未测出可直接播放的站点，可取消「仅看可用」或检查代理设置后重试。') : $t('没有匹配的候选站点。') }}
      </p>
      <div
        v-for="item in filtered"
        :key="item.id"
        class="sub-picker__row"
        :class="{ 'is-selected': selected.has(item.id) }"
        role="listitem"
        @click="!busy && toggle(item.id)"
      >
        <input
          type="checkbox"
          :checked="selected.has(item.id)"
          :disabled="busy"
          :aria-label="item.name"
          @click.stop
          @change="toggle(item.id)"
        />
        <div class="sub-picker__info">
          <div class="sub-picker__nameRow">
            <span class="sub-picker__name">{{ item.name }}</span>
            <span v-if="item.installed" class="sub-picker__tag">{{ $t('已添加') }}</span>
          </div>
          <span class="sub-picker__host">{{ hostOf(item.apiUrl) }}</span>
        </div>
        <span v-if="probingIds.has(item.id)" class="sub-picker__status is-testing">
          <Loader2 :size="12" class="spin" />{{ $t('测试中…') }}
        </span>
        <span v-else-if="isAvailable(item.id)" class="sub-picker__status is-ok">
          {{ $t('可播放 · {p0}ms', { p0: probes[item.id].ms }) }}
        </span>
        <span
          v-else-if="probes[item.id]"
          class="sub-picker__status is-fail"
          :title="probes[item.id].reason || $t('不可用')"
        >
          {{ probes[item.id].reason || $t('不可用') }}
        </span>
        <button type="button" class="btn btn--ghost" :disabled="busy || probingIds.has(item.id)" :aria-label="$t('测试「{p0}」', { p0: item.name })" @click.stop="testSingle(item)">
          {{ probingIds.has(item.id) ? $t('测试中…') : $t('测试') }}
        </button>
      </div>
    </div>

    <div v-if="preview.rejected.length" class="sub-picker__rejected">
      <details>
        <summary>{{ $t('查看已自动跳过的 {p0} 个条目', { p0: preview.rejected.length }) }}</summary>
        <ul>
          <li v-for="(r, idx) in preview.rejected.slice(0, 20)" :key="idx">{{ r.name }} — {{ r.reason }}</li>
        </ul>
      </details>
    </div>

    <footer class="sub-picker__foot">
      <button type="button" class="btn btn--subtle" :disabled="busy" @click="handleCancel">
        {{ $t('返回') }}
      </button>
      <button
        type="button"
        class="btn btn--primary"
        :disabled="busy || selected.size === 0"
        @click="submit"
      >
        {{ busy ? $t('正在导入…') : $t('导入已选（{p0} 个）', { p0: selected.size }) }}
      </button>
    </footer>
  </section>
</template>

<style scoped>
.sub-picker {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sub-picker__summary {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--bg-side);
  border: 1px solid var(--divider);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sub-picker__summaryMain {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.sub-picker__summaryMain strong {
  font-size: 13px;
}
.sub-picker__summaryMain span {
  font-size: 12px;
  color: var(--text-sub);
}
.sub-picker__tip {
  font-size: 12px;
  color: var(--text-sub);
}
.sub-picker__stats {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--success);
  font-variant-numeric: tabular-nums;
}
.sub-picker__search {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  height: 34px;
  border-radius: 7px;
  border: 1px solid var(--divider);
  background: var(--bg-side);
  color: var(--text-sub);
}
.sub-picker__search:focus-within {
  border-color: var(--accent-ink);
}
.sub-picker__searchInput {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--text-main);
  outline: 0;
  font-size: 12px;
}
.sub-picker__clear {
  border: 0;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  display: inline-flex;
  padding: 2px;
}
.sub-picker__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.sub-picker__toolbar .btn {
  padding: 5px 10px;
  font-size: 12px;
}
.sub-picker__toolbar .btn.is-active {
  border-color: var(--accent-ink);
  color: var(--accent-ink);
}
.sub-picker__okBtn {
  color: var(--success);
  border-color: color-mix(in srgb, var(--success) 35%, transparent);
}
.sub-picker__list {
  max-height: 44vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding-right: 4px;
}
.sub-picker__empty {
  text-align: center;
  padding: 28px 16px;
  font-size: 12px;
  color: var(--text-faint);
}
.sub-picker__row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid var(--divider);
  background: var(--bg-side);
  cursor: pointer;
  user-select: none;
  transition: border-color 120ms, background 120ms;
}
.sub-picker__row:hover {
  background: var(--hover-surface);
}
.sub-picker__row.is-selected {
  border-color: var(--accent-ink);
  background: color-mix(in srgb, var(--accent) 10%, var(--bg-side));
}
.sub-picker__info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sub-picker__nameRow {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.sub-picker__name {
  font-size: 12.5px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sub-picker__tag {
  flex-shrink: 0;
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--hover-surface);
  color: var(--text-sub);
}
.sub-picker__host {
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sub-picker__status {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 5px;
  font-variant-numeric: tabular-nums;
  max-width: 190px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sub-picker__status.is-testing {
  background: var(--hover-surface);
  color: var(--text-sub);
}
.sub-picker__status.is-ok {
  background: var(--success-bg);
  color: var(--success);
  font-weight: 500;
}
.sub-picker__status.is-fail {
  background: var(--danger-bg);
  color: var(--danger);
}
.sub-picker__rejected {
  font-size: 11px;
  color: var(--text-faint);
}
.sub-picker__rejected summary {
  cursor: pointer;
}
.sub-picker__rejected ul {
  margin-top: 6px;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sub-picker__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--divider);
}
.spin {
  animation: sub-spin 0.9s linear infinite;
}
@keyframes sub-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
</style>
