<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { BookOpen, Bookmark, Copy, Download, Quote, Search, Trash2, X } from 'lucide-vue-next'
import { workspace } from '@/utils/workspace-api'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { confirmDialog } from '@/composables/useDialog'
import { errorMessage } from '@/utils'
import type { DocumentAnnotationSummary } from '@/types/workspace'

const emit = defineEmits<{ (e: 'close'): void; (e: 'count', total: number): void }>()

const router = useRouter()
const toast = useToast()

const items = ref<DocumentAnnotationSummary[]>([])
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const keyword = ref('')
const kindFilter = ref<'all' | 'excerpt' | 'bookmark'>('all')
const docFilter = ref('')
const selectedIds = ref<string[]>([])

const readAllAnnotations = latestOnly(() => workspace.documents.allAnnotations())

async function load() {
  loading.value = true
  error.value = ''
  try {
    const res = await readAllAnnotations()
    if (res === STALE) return
    items.value = res
    emit('count', items.value.length)
    const valid = new Set(items.value.map((i) => i.id))
    selectedIds.value = selectedIds.value.filter((id) => valid.has(id))
    loading.value = false
  } catch (e) {
    error.value = errorMessage(e)
    loading.value = false
  }
}

const off = workspace.onChanged(() => void load())
onMounted(() => void load())
onBeforeUnmount(off)

const docOptions = computed(() => {
  const map = new Map<string, { id: string; name: string; count: number }>()
  for (const row of items.value) {
    const existing = map.get(row.documentId)
    if (existing) existing.count++
    else map.set(row.documentId, { id: row.documentId, name: row.documentName, count: 1 })
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'))
})

const filtered = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  return items.value.filter((row) => {
    if (kindFilter.value !== 'all' && row.kind !== kindFilter.value) return false
    if (docFilter.value && row.documentId !== docFilter.value) return false
    if (!q) return true
    return (
      row.quote.toLowerCase().includes(q) ||
      row.note.toLowerCase().includes(q) ||
      row.documentName.toLowerCase().includes(q)
    )
  })
})

const allFilteredSelected = computed(
  () => filtered.value.length > 0 && filtered.value.every((r) => selectedIds.value.includes(r.id))
)

function toggleSelectAll() {
  if (allFilteredSelected.value) {
    const filteredSet = new Set(filtered.value.map((r) => r.id))
    selectedIds.value = selectedIds.value.filter((id) => !filteredSet.has(id))
  } else {
    selectedIds.value = [...new Set([...selectedIds.value, ...filtered.value.map((r) => r.id)])]
  }
}

function toggleOne(id: string) {
  if (selectedIds.value.includes(id)) selectedIds.value = selectedIds.value.filter((x) => x !== id)
  else selectedIds.value = [...selectedIds.value, id]
}

function jumpToOriginal(row: DocumentAnnotationSummary) {
  void router.push({
    path: '/document/' + row.documentId,
    query: { annotation: row.id, page: String(row.location.page || 1), from: '/document' },
  })
}

function activeExportIds(): string[] {
  const visibleIds = filtered.value.map((r) => r.id)
  if (!selectedIds.value.length) return visibleIds
  const visibleSet = new Set(visibleIds)
  return selectedIds.value.filter((id) => visibleSet.has(id))
}

async function copyMarkdown() {
  const ids = activeExportIds()
  if (!ids.length || busy.value) return
  busy.value = true
  try {
    const md = await workspace.documents.markdownAllAnnotations(ids)
    await window.baoyi.app.copyText(md)
    toast.success(tr('已复制 {p0} 条摘录到剪贴板', { p0: ids.length }))
  } catch (e) {
    toast.error(errorMessage(e))
  } finally {
    busy.value = false
  }
}

async function exportMarkdown() {
  const ids = activeExportIds()
  if (!ids.length || busy.value) return
  busy.value = true
  try {
    const file = await workspace.documents.exportAllAnnotations(ids, false)
    if (file) toast.success(tr('已导出到 {p0}', { p0: file }))
  } catch (e) {
    toast.error(errorMessage(e))
  } finally {
    busy.value = false
  }
}

async function removeRow(row: DocumentAnnotationSummary) {
  if (busy.value) return
  if (!(await confirmDialog({
    title: tr('删除这条标注？'),
    message: tr('将从「{p0}」移除此条摘录或书签，原文档文件不受影响。', { p0: row.documentName }),
    confirmText: tr('删除'),
    tone: 'danger',
  }))) return
  busy.value = true
  try {
    await workspace.documents.removeAnnotation(row.documentId, row.id)
    await load()
  } catch (e) {
    toast.error(errorMessage(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="excerpts-view">
    <header class="excerpts-head">
      <div>
        <h1>{{ $t("全部摘录") }} <small>{{ $t("{p0} 条", { p0: filtered.length }) }}</small></h1>
        <p class="ws-muted">{{ $t("跨全部书籍与资料检索你划过的摘录、书签与笔记，点击即可直跳原文位置。") }}</p>
      </div>
      <div class="excerpts-head__actions">
        <button type="button" class="ws-button" :disabled="busy || !filtered.length" @click="copyMarkdown">
          <Copy :size="14" />{{ selectedIds.length ? $t("复制所选 ({p0})", { p0: selectedIds.length }) : $t("复制 Markdown") }}
        </button>
        <button type="button" class="ws-button primary" :disabled="busy || !filtered.length" @click="exportMarkdown">
          <Download :size="14" />{{ selectedIds.length ? $t("导出所选 ({p0})", { p0: selectedIds.length }) : $t("导出 Markdown") }}
        </button>
        <button type="button" class="ws-button" @click="emit('close')">{{ $t("返回书架") }}</button>
      </div>
    </header>

    <div class="excerpts-toolbar">
      <div class="excerpts-search">
        <Search :size="15" />
        <input
          v-model="keyword"
          type="search"
          :aria-label="$t('搜索跨书摘录、笔记或书名')"
          :placeholder="$t('搜索摘录原文、笔记或书名…')"
        />
        <button v-if="keyword" type="button" class="ws-icon" :aria-label="$t('清空搜索')" @click="keyword = ''">
          <X :size="14" />
        </button>
      </div>

      <div class="ws-tabs">
        <button type="button" :class="{ active: kindFilter === 'all' }" @click="kindFilter = 'all'">{{ $t("全部") }}</button>
        <button type="button" :class="{ active: kindFilter === 'excerpt' }" @click="kindFilter = 'excerpt'">{{ $t("摘录") }}</button>
        <button type="button" :class="{ active: kindFilter === 'bookmark' }" @click="kindFilter = 'bookmark'">{{ $t("书签") }}</button>
      </div>

      <select v-model="docFilter" class="ws-select excerpts-doc-select" :aria-label="$t('按资料筛选')">
        <option value="">{{ $t("全部资料（{p0}）", { p0: docOptions.length }) }}</option>
        <option v-for="doc in docOptions" :key="doc.id" :value="doc.id">
          {{ doc.name }}（{{ doc.count }}）
        </option>
      </select>

      <label v-if="filtered.length" class="excerpts-select-all">
        <input type="checkbox" :checked="allFilteredSelected" @change="toggleSelectAll" />
        {{ $t("全选当前") }}
      </label>
    </div>

    <p v-if="error" class="ws-error" role="alert">{{ $systemMessage(error) }}</p>
    <p v-if="loading && !items.length" class="ws-muted" role="status">{{ $t("正在读取摘录…") }}</p>

    <div v-else-if="!filtered.length" class="ws-empty">
      <Quote :size="30" />
      <h2>{{ items.length ? $t("没有匹配的摘录") : $t("还没有摘录或书签") }}</h2>
      <p>{{ items.length ? $t("试试更换关键词，或切换类型与资料筛选。") : $t("在阅读器中选中文字保存摘录，或添加书签后，这里会自动汇总。") }}</p>
    </div>

    <div v-else class="excerpts-list">
      <article v-for="row in filtered" :key="row.id" class="excerpt-card" :class="{ selected: selectedIds.includes(row.id) }">
        <header class="excerpt-card__head">
          <input
            type="checkbox"
            :checked="selectedIds.includes(row.id)"
            :aria-label="$t('选择此条标注')"
            @change="toggleOne(row.id)"
          />
          <span class="excerpt-kind" :class="row.kind">
            <Quote v-if="row.kind === 'excerpt'" :size="12" />
            <Bookmark v-else :size="12" />
            {{ row.kind === 'excerpt' ? $t("摘录") : $t("书签") }}
          </span>
          <strong class="excerpt-doc" :title="row.documentName">{{ row.documentName }}</strong>
          <span class="excerpt-loc">
            {{ $t("第 {p0}{p1} 页/段", { p0: row.location.page, p1: row.location.anchor?.pages?.length ? '–' + row.location.anchor.pages.at(-1)!.page : '' }) }}
          </span>
          <time class="excerpt-time">{{ new Date(row.updatedAt || row.createdAt).toLocaleDateString($locale) }}</time>
          <div class="excerpt-card__actions">
            <button type="button" class="ws-button" @click="jumpToOriginal(row)">
              <BookOpen :size="13" />{{ $t("跳转原文") }}
            </button>
            <button type="button" class="ws-icon" :aria-label="$t('删除标注')" :title="$t('删除标注')" @click="removeRow(row)">
              <Trash2 :size="14" />
            </button>
          </div>
        </header>
        <blockquote v-if="row.quote" class="excerpt-quote">{{ row.quote }}</blockquote>
        <p v-if="row.note" class="excerpt-note">{{ row.note }}</p>
      </article>
    </div>
  </section>
</template>

<style scoped>
.excerpts-view {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.excerpts-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}
.excerpts-head h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 500;
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.excerpts-head h1 small {
  font-size: 13px;
  font-weight: 400;
  color: var(--text-sub);
}
.excerpts-head p {
  margin: 4px 0 0;
  font-size: 12.5px;
}
.excerpts-head__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.excerpts-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--bg-card);
}
.excerpts-search {
  flex: 1 1 220px;
  min-width: 180px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  border: 1px solid var(--divider);
  border-radius: 6px;
  background: var(--bg-main);
  color: var(--text-sub);
}
.excerpts-search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--text-main);
  font: inherit;
  font-size: 13px;
  outline: none;
}
.excerpts-doc-select {
  max-width: 240px;
}
.excerpts-select-all {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--text-sub);
  cursor: pointer;
}
.excerpts-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.excerpt-card {
  padding: 14px 16px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--bg-card);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.excerpt-card.selected {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--active-surface) 45%, var(--bg-card));
}
.excerpt-card__head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}
.excerpt-kind {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--hover-surface);
  color: var(--text-sub);
}
.excerpt-kind.excerpt {
  background: var(--active-surface);
  color: var(--accent-ink);
}
.excerpt-doc {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-main);
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.excerpt-loc,
.excerpt-time {
  color: var(--text-faint);
  font-size: 11.5px;
}
.excerpt-card__actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
}
.excerpt-card__actions .ws-button {
  padding: 4px 9px;
  font-size: 12px;
}
.excerpt-quote {
  margin: 0;
  padding: 8px 12px;
  border-left: 3px solid var(--accent);
  background: var(--hover-surface);
  border-radius: 0 6px 6px 0;
  font-size: 13.5px;
  line-height: 1.75;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--text-main);
}
.excerpt-note {
  margin: 0;
  font-size: 13px;
  line-height: 1.65;
  color: var(--text-sub);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
