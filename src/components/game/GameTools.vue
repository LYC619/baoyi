<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Wrench, Plus, FolderOpen, Check, Sparkles, Play, ChevronDown, ChevronUp, FileText } from 'lucide-vue-next'
import type { GameItem, LinkedFile } from '@/types'
import type { GameLinkState } from '@/types/game-project'
import { errorMessage, LINK_TYPE_LABEL, plain } from '@/utils'
import { useToast } from '@/composables/useToast'
import { confirmDialog } from '@/composables/useDialog'
import { useArchiveAssistant } from '@/composables/useArchiveAssistant'
import LibraryToolbarMenu from '@/components/library/LibraryToolbarMenu.vue'
import { TOOL_PURPOSE } from '@/utils/game-project'
import GameMarkdown from './GameMarkdown.vue'

const props = defineProps<{ game: GameItem }>()
const emit = defineEmits<{ updated: [game: GameItem] }>()
const { error, toast } = useToast()

const links = computed(() => props.game.linked_files.filter(f => f.type === 'trainer'))
const query = ref('')
const visible = computed(() =>
  links.value.filter(f =>
    (f.label + ' ' + f.path + ' ' + (f.usage || f.note || '') + ' ' + (f.features || []).map(x => `${x.key} ${x.label}`).join(' '))
      .toLowerCase()
      .includes(query.value.toLowerCase())
  )
)

const purpose = ref<NonNullable<LinkedFile['purpose']>>('mixed')
const states = ref<GameLinkState[]>([])
const busy = ref(false)
const editing = ref('')
const usage = ref('')
const version = ref('')
const fit = ref('')
const source = ref('')
const features = ref('')
const name = ref('')
const expected = ref('')
const reading = ref('')
const text = ref('')
const expandedFeatures = ref<Record<string, boolean>>({})
const expandedUsage = ref<Record<string, boolean>>({})

let sequence = 0
const exists = (f: LinkedFile) => states.value.find(s => s.path === f.path)?.exists
const runnable = (f: LinkedFile) => f.role !== 'usage' && /\.(exe|cmd|bat|lnk)$/i.test(f.path)
const isDocFile = (f: LinkedFile) => /\.(md|txt)$/i.test(f.path)
const FEATURE_PREVIEW_CAP = 8

function toolBadge(f: LinkedFile): string {
  if (f.role === 'usage') return tr('使用说明')
  if (/\.ct$/i.test(f.path)) return tr('CE 修改表')
  if (f.purpose && TOOL_PURPOSE[f.purpose]) return TOOL_PURPOSE[f.purpose]
  return LINK_TYPE_LABEL[f.type]
}

function usageText(f: LinkedFile): string {
  return (f.usage || f.note || '').trim()
}

function shownFeatures(f: LinkedFile) {
  const list = f.features || []
  return expandedFeatures.value[f.path] || Boolean(query.value.trim()) ? list : list.slice(0, FEATURE_PREVIEW_CAP)
}

watch(
  () => props.game.id + JSON.stringify(props.game.linked_files),
  async () => {
    const n = ++sequence
    try {
      const s = await window.baoyi.game.linkStates(props.game.id)
      if (n === sequence) states.value = s
    } catch (e) {
      if (n === sequence) error(errorMessage(e))
    }
  },
  { immediate: true }
)
onBeforeUnmount(() => sequence++)

async function patch(f: LinkedFile, value: Partial<LinkedFile> | null, stamp = JSON.stringify(f)) {
  busy.value = true
  try {
    const result = await window.baoyi.game.patchLink(props.game.id, f.path, plain(value), stamp)
    if (result) emit('updated', result)
    return true
  } catch (e) {
    error(errorMessage(e))
    return false
  } finally {
    busy.value = false
  }
}

async function unlink(f: LinkedFile) {
  if (usageText(f) || (f.features && f.features.length > 0)) {
    const ok = await confirmDialog({
      title: tr('解除工具关联？'),
      message: tr('将移除「{p0}」与当前游戏的关联及你填写的功能说明，本地文件本身不会被删除。', { p0: f.label }),
      confirmText: tr('解除关联'),
      tone: 'danger',
    })
    if (!ok) return
  }
  await patch(f, null)
}

async function add() {
  busy.value = true
  try {
    const result = await window.baoyi.game.pickLinks(props.game.id, 'file', 'trainer')
    if (result) emit('updated', result)
  } catch (e) {
    error(errorMessage(e))
  } finally {
    busy.value = false
  }
}

async function open(f: LinkedFile, reveal = false) {
  try {
    const r = await (reveal ? window.baoyi.game.revealLink : window.baoyi.game.openLink)(props.game.id, f.path)
    if (!r.ok) error(r.message)
  } catch (e) {
    error(errorMessage(e))
  }
}

function edit(f: LinkedFile) {
  purpose.value = f.purpose || 'mixed'
  editing.value = f.path
  expected.value = JSON.stringify(f)
  name.value = f.label
  usage.value = f.usage || f.note || ''
  version.value = f.version || ''
  fit.value = f.fit_version || ''
  source.value = f.source || ''
  features.value = (f.features || []).map(x => (x.key ? x.key + ' | ' : '') + x.label).join('\n')
}

async function save(f: LinkedFile) {
  const list = features.value
    .split('\n')
    .filter(s => s.trim())
    .map(line => {
      const i = line.indexOf('|')
      return { key: i < 0 ? '' : line.slice(0, i).trim(), label: (i < 0 ? line : line.slice(i + 1)).trim() }
    })
  if (
    await patch(
      f,
      {
        purpose: purpose.value,
        label: name.value,
        usage: usage.value,
        version: version.value,
        fit_version: fit.value,
        source: source.value,
        features: list
      },
      expected.value
    )
  ) {
    editing.value = ''
  }
}

async function read(f: LinkedFile) {
  try {
    const r = await window.baoyi.game.previewLink(props.game.id, f.path)
    if (r.kind === 'md' || r.kind === 'txt') {
      reading.value = f.path
      text.value = r.text
    } else {
      toast(tr('此格式请用系统程序打开'))
    }
  } catch (e) {
    error(errorMessage(e))
  }
}

async function identify(f: LinkedFile) {
  try {
    const docs = links.value.filter(x => x.role === 'usage' || /\.(txt|md)$/i.test(x.path))
    const snippets = []
    for (const doc of docs.slice(0, 4)) {
      try {
        const p = await window.baoyi.game.previewLink(props.game.id, doc.path)
        snippets.push(doc.label + '\n' + p.text.slice(0, 12000))
      } catch (cause) {
        useToast().error(errorMessage(cause))
      }
    }
    const a = useArchiveAssistant()
    await a.show(
      (a.draft.value ? a.draft.value + '\n\n' : '') +
        tr(
          '请根据以下本地说明，整理「{p0}」的功能、快捷键、用法和适用版本。资料缺失的项目标为未知，不运行文件。输出每行「快捷键 | 功能」供我检查后粘贴到功能说明。\n\n',
          { p0: f.label }
        ) +
        snippets.join('\n\n'),
      [props.game.id]
    )
    toast(tr('识别请求已放入归档助理，确认后发送'))
  } catch (e) {
    error(errorMessage(e))
  }
}
</script>

<template>
  <section class="tools-panel">
    <header>
      <span>{{ $t('{p0} 项修改器与工具', { p0: links.length }) }}</span>
      <input
        v-model="query"
        class="tool-search"
        :aria-label="$t('搜索修改器与工具')"
        :placeholder="$t('搜索名称、功能或快捷键…')"
      />
      <button class="btn btn--ghost" :disabled="busy || game.linked_files.length >= 20" @click="add">
        <Plus :size="14" />{{ $t('关联工具') }}
      </button>
    </header>

    <p v-if="!links.length" class="tools-empty">
      {{ $t('还没有修改器。关联本地工具或使用说明，功能与快捷键会直接展示在这里。') }}
    </p>
    <p v-if="links.length && !visible.length" class="tools-empty">
      {{ $t('没有匹配的工具，试试名称、功能或快捷键关键词。') }}
    </p>

    <article v-for="file in visible" :key="file.path" class="tool-card">
      <div class="tool-head">
        <div class="tool-icon" :class="{ 'tool-icon--doc': isDocFile(file) }">
          <FileText v-if="isDocFile(file)" :size="18" />
          <Wrench v-else :size="18" />
        </div>
        <div class="tool-title">
          <h3>
            <span>{{ file.label }}</span>
            <small class="tool-badge">{{ toolBadge(file) }}</small>
            <small v-if="file.version" class="tool-badge tool-badge--muted">{{ file.version }}</small>
          </h3>
          <!-- 直接把用途与操作要点呈现在卡片表面，不再藏进折叠 -->
          <div v-if="usageText(file)" class="tool-summary">
            <p :class="{ 'tool-summary--clamped': !expandedUsage[file.path] && usageText(file).length > 140 }">
              {{ usageText(file) }}
            </p>
            <button
              v-if="usageText(file).length > 140"
              type="button"
              class="tool-more-link"
              @click="expandedUsage[file.path] = !expandedUsage[file.path]"
            >
              {{ expandedUsage[file.path] ? $t('收起说明') : $t('展开完整说明') }}
            </button>
          </div>
          <p v-else-if="file.features?.length" class="tool-hint">
            {{ $t('提供以下 {p0} 项常用功能，可直接启动或在下方查阅快捷键。', { p0: file.features.length }) }}
          </p>
        </div>
        <div class="tool-actions">
          <label v-if="runnable(file)" class="auto-start">
            <input
              type="checkbox"
              :checked="file.launch_with_game"
              :disabled="busy"
              @change="patch(file, { launch_with_game: ($event.target as HTMLInputElement).checked })"
            />
            {{ $t('随游戏启动') }}
          </label>
          <button v-if="isDocFile(file)" class="btn btn--ghost" :disabled="!exists(file)" @click="read(file)">
            {{ $t('阅读说明') }}
          </button>
          <button
            :class="runnable(file) ? 'btn btn--primary' : 'btn btn--ghost'"
            :disabled="!exists(file)"
            @click="open(file)"
          >
            <Play v-if="runnable(file)" :size="13" />
            {{ runnable(file) ? $t('启动工具') : $t('打开') }}
          </button>
          <button
            class="btn btn--icon btn--ghost"
            :disabled="!exists(file)"
            :title="$t('打开所在文件夹')"
            :aria-label="$t('定位 ') + file.label"
            @click="open(file, true)"
          >
            <FolderOpen :size="15" />
          </button>
          <LibraryToolbarMenu icon="more" :label="$t('管理 ') + file.label">
            <button @click="edit(file)">{{ $t('编辑名称与功能说明') }}</button>
            <button v-if="file.role !== 'usage'" @click="identify(file)">{{ $t('AI 识别说明') }}</button>
            <label>
              {{ $t('类型') }}
              <select
                :value="file.type"
                :disabled="busy"
                @change="patch(file, { type: ($event.target as HTMLSelectElement).value as LinkedFile['type'] })"
              >
                <option v-for="(label, key) in LINK_TYPE_LABEL" :key="key" :value="key">{{ label }}</option>
              </select>
            </label>
            <button :disabled="busy" @click="unlink(file)">{{ $t('解除关联，保留文件') }}</button>
          </LibraryToolbarMenu>
        </div>
      </div>

      <p v-if="exists(file) === false" class="tool-missing">{{ $t('文件缺失或所在磁盘未连接') }}</p>

      <form v-if="editing === file.path" class="tool-edit" @submit.prevent="save(file)">
        <label>{{ $t('名称') }}<input v-model="name" maxlength="100" /></label>
        <label>
          {{ $t('工具用途') }}
          <select v-model="purpose" :aria-label="$t('工具用途')">
            <option v-for="(label, key) in TOOL_PURPOSE" :key="key" :value="key">{{ label }}</option>
          </select>
        </label>
        <label>{{ $t('工具版本') }}<input v-model="version" maxlength="500" /></label>
        <label>{{ $t('适用游戏版本') }}<input v-model="fit" maxlength="500" /></label>
        <label>{{ $t('来源') }}<input v-model="source" maxlength="500" /></label>
        <label class="full">{{ $t('用途与操作要点') }}<textarea v-model="usage" maxlength="4000" :placeholder="$t('一句话写清楚怎么启动、常见注意事项…')" /></label>
        <label class="full">
          {{ $t('功能说明（每行「快捷键 | 功能」，没有快捷键可只写功能）') }}
          <textarea v-model="features" rows="5" />
        </label>
        <div class="full tool-edit__actions">
          <button class="btn btn--primary" :disabled="busy">{{ $t('保存功能说明') }}</button>
          <button type="button" class="btn btn--subtle" @click="editing = ''">{{ $t('取消') }}</button>
        </div>
      </form>

      <!-- 核心功能与快捷键直接平铺展示（前 8 项常亮，超出再提供展开） -->
      <div v-else-if="file.features?.length" class="tool-features-block">
        <div class="features">
          <div v-for="(f, i) in shownFeatures(file)" :key="i" class="feature-chip">
            <kbd v-if="f.key">{{ f.key }}</kbd>
            <Check v-else :size="13" />
            <span>{{ f.label }}</span>
          </div>
        </div>
        <button
          v-if="file.features.length > FEATURE_PREVIEW_CAP && !query.trim()"
          type="button"
          class="tool-expand-btn"
          @click="expandedFeatures[file.path] = !expandedFeatures[file.path]"
        >
          <ChevronUp v-if="expandedFeatures[file.path]" :size="13" />
          <ChevronDown v-else :size="13" />
          {{
            expandedFeatures[file.path]
              ? $t('收起功能列表')
              : $t('展开全部 {p0} 项功能', { p0: file.features.length })
          }}
        </button>
      </div>

      <div v-else-if="file.role !== 'usage' && !usageText(file)" class="feature-empty">
        <span>{{ $t('暂未填写功能清单，可用 AI 读取附带说明或手动补充') }}</span>
        <button class="btn btn--subtle btn--sm" @click="identify(file)"><Sparkles :size="13" />{{ $t('AI 识别说明') }}</button>
        <button class="btn btn--ghost btn--sm" @click="edit(file)">{{ $t('手动填写') }}</button>
      </div>

      <div v-if="reading === file.path" class="tool-reading">
        <button class="btn btn--subtle" @click="reading = ''">{{ $t('收起说明') }}</button>
        <GameMarkdown :text="text" />
      </div>

      <footer>
        <span class="mono" :title="file.path">{{ file.path.split(/[\\/]/).pop() }}</span>
        <span v-if="file.fit_version">{{ $t('适用版本：{p0}', { p0: file.fit_version }) }}</span>
        <span v-if="file.source">{{ $t('来源：{p0}', { p0: file.source }) }}</span>
        <span v-if="file.features?.length">{{ $t('{p0} 项功能', { p0: file.features.length }) }}</span>
      </footer>
    </article>
  </section>
</template>

<style scoped>
.tools-panel > header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 14px;
  color: var(--text-sub);
  font-size: 12.5px;
}
.tool-search {
  margin-left: auto;
  width: 240px;
  min-width: 140px;
  background: var(--bg-input);
  border: 1px solid var(--divider-strong);
  padding: 7px 10px;
  border-radius: var(--radius-input);
  font-size: 12.5px;
  color: var(--text-main);
}
.tool-card {
  border: 1px solid var(--card-border);
  border-radius: 12px;
  background: var(--bg-card);
  margin-bottom: 14px;
  box-shadow: var(--shadow-card);
}
.tool-head {
  display: flex;
  gap: 14px;
  align-items: flex-start;
  padding: 18px 20px 14px;
}
.tool-icon {
  padding: 10px;
  border-radius: 10px;
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
  flex: none;
}
.tool-icon--doc {
  background: var(--hover-surface);
  color: var(--text-sub);
}
.tool-title {
  flex: 1;
  min-width: 0;
}
.tool-title h3 {
  font-size: 15px;
  font-weight: 600;
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  margin: 0 0 6px;
}
.tool-badge {
  font-size: 11px;
  font-weight: 500;
  color: var(--accent-ink, var(--accent));
  background: var(--tag-bg);
  padding: 2px 7px;
  border-radius: 999px;
}
.tool-badge--muted {
  color: var(--text-sub);
  background: var(--bg-elevated);
}
.tool-summary p {
  margin: 0;
  color: var(--text-main);
  font-size: 13px;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.tool-summary--clamped {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.tool-more-link {
  margin-top: 4px;
  font-size: 12px;
  color: var(--accent-ink, var(--accent));
}
.tool-more-link:hover {
  text-decoration: underline;
}
.tool-hint {
  margin: 0;
  color: var(--text-sub);
  font-size: 12.5px;
}
.tool-actions {
  display: flex;
  gap: 7px;
  align-items: center;
  flex-wrap: wrap;
  flex: none;
}
.auto-start {
  display: inline-flex;
  gap: 5px;
  font-size: 12px;
  color: var(--text-sub);
  align-items: center;
  margin-right: 4px;
  cursor: pointer;
}
.auto-start input {
  accent-color: var(--accent);
}
.tool-features-block {
  padding: 2px 20px 16px;
}
.features {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 8px;
}
.feature-chip {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--divider);
  background: var(--bg-main);
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--text-main);
  overflow-wrap: anywhere;
}
.feature-chip svg {
  color: var(--success);
  margin-top: 2px;
  flex: none;
}
.feature-chip kbd {
  flex: none;
  padding: 2px 6px;
  border: 1px solid var(--divider-strong);
  border-radius: 4px;
  background: var(--bg-card);
  font: 11px var(--font-mono);
  color: var(--accent-ink, var(--accent));
}
.tool-expand-btn {
  margin-top: 10px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--text-sub);
  padding: 4px 8px;
  border-radius: 6px;
}
.tool-expand-btn:hover {
  color: var(--text-main);
  background: var(--hover-surface);
}
.feature-empty {
  margin: 0 20px 16px;
  padding: 14px 16px;
  border: 1px dashed var(--divider-strong);
  border-radius: 8px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
  color: var(--text-sub);
}
footer {
  padding: 9px 20px;
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
  background: var(--bg-main);
  border-top: 1px solid var(--divider);
  border-radius: 0 0 11px 11px;
  font-size: 11px;
  color: var(--text-faint);
}
footer span:first-child {
  flex: 1;
  min-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tools-empty {
  padding: 60px;
  color: var(--text-sub);
  text-align: center;
}
.tool-missing {
  color: var(--warning-ink, var(--warning));
  padding: 0 20px 12px;
  font-size: 12px;
}
.tool-edit {
  padding: 0 20px 18px;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.tool-edit label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--text-sub);
}
.tool-edit input,
.tool-edit textarea,
.tool-edit select {
  background: var(--bg-main);
  border: 1px solid var(--divider-strong);
  border-radius: 6px;
  padding: 8px;
  width: 100%;
  color: var(--text-main);
}
.full {
  grid-column: 1 / -1;
}
.tool-edit__actions {
  display: flex;
  gap: 8px;
}
.tool-reading {
  padding: 18px 20px;
  border-top: 1px solid var(--divider);
}
@media (max-width: 1080px) {
  .tool-head {
    flex-wrap: wrap;
  }
  .tool-actions {
    width: 100%;
  }
}
</style>
