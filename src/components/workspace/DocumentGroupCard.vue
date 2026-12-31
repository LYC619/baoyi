<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { computed, onBeforeUnmount, ref } from 'vue'
import { ArrowRight, ChevronRight, Folder } from 'lucide-vue-next'
import type { DocumentCustomGroup, DocumentItem, DocumentSubmodule } from '@/types/workspace'
import DocumentCover from './DocumentCover.vue'
import { recentGroupDocuments } from '@/utils/document-library-view'

const props = defineProps<{
  group: DocumentCustomGroup
  items: DocumentItem[]
  view: 'list' | 'grid'
  categoryName?: string
  submodule: DocumentSubmodule
  bulk?: boolean
  checked?: boolean
}>()

const emit = defineEmits<{
  open: []
  openItem: [item: DocumentItem]
  toggleCheck: []
}>()

const cardEl = ref<HTMLElement>()
const hoverOpen = ref(false)
const alignRight = ref(false)
let enterTimer: ReturnType<typeof setTimeout> | undefined
let leaveTimer: ReturnType<typeof setTimeout> | undefined

// 优先最近读过的书；不足四本时才用未读资料补位。
const recentItems = computed(() => recentGroupDocuments(props.items))
const orderedPreviewItems = computed(() =>
  [...props.items].sort((a, b) => {
    const aRead = a.lastReadAt > 0
    const bRead = b.lastReadAt > 0
    if (aRead !== bRead) return aRead ? -1 : 1
    return (aRead ? b.lastReadAt - a.lastReadAt : b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id)
  })
)

const emptySlotsCount = computed(() => Math.max(0, 4 - recentItems.value.length))
const tags = computed(() => [...new Set(props.items.flatMap((i) => i.tags))].slice(0, 3))
const countLabel = computed(() => {
  const n = props.items.length
  return props.submodule === 'reading' ? tr('共{p0}本书', { p0: n }) : tr('共{p0}份资料', { p0: n })
})

function onPointerEnter(event: PointerEvent) {
  if (event.pointerType === 'touch' || props.view !== 'grid' || props.bulk || props.items.length === 0) return
  clearTimeout(leaveTimer)
  if (hoverOpen.value) return
  enterTimer = setTimeout(() => {
    const rect = cardEl.value?.getBoundingClientRect()
    if (rect) {
      alignRight.value = rect.left + 308 > window.innerWidth - 20
    }
    hoverOpen.value = true
  }, 280)
}

function onPointerLeave() {
  clearTimeout(enterTimer)
  leaveTimer = setTimeout(() => {
    hoverOpen.value = false
  }, 130)
}

onBeforeUnmount(() => {
  clearTimeout(enterTimer)
  clearTimeout(leaveTimer)
})
</script>

<template>
  <article
    ref="cardEl"
    class="document-group-card"
    :class="{ 'grid-mode': view === 'grid', 'list-mode': view === 'list', 'preview-active': hoverOpen }"
    tabindex="0"
    role="button"
    :aria-label="$t('分组 {p0}，包含 {p1} 份资料', { p0: group.name, p1: items.length })"
    @click="bulk ? emit('toggleCheck') : (hoverOpen = false, emit('open'))"
    @pointerenter="onPointerEnter"
    @pointerleave="onPointerLeave"
    @keydown.enter.self="emit('open')"
    @keydown.space.prevent.self="emit('open')"
    @keydown.esc="hoverOpen = false"
  >
    <input
      v-if="bulk"
      type="checkbox"
      class="bulk-checkbox"
      :checked="checked"
      :aria-label="$t('选择分组 {p0} 的全部内容', { p0: group.name })"
      @click.stop="emit('toggleCheck')"
    />

    <!-- 网格模式：番茄小说风格 2x2 四宫格缩略封 -->
    <div v-if="view === 'grid'" class="group-cover-quad">
      <div class="quad-grid">
        <div v-for="item in recentItems" :key="item.id" class="quad-item">
          <DocumentCover :item="item" size="list" class="quad-cover" />
        </div>
        <div v-for="n in emptySlotsCount" :key="'empty-' + n" class="quad-item quad-item--empty">
          <Folder v-if="recentItems.length === 0 && n === 1" :size="22" class="empty-icon" />
        </div>
      </div>
    </div>

    <!-- 列表模式：迷你 2x2 缩略图 -->
    <div v-else class="group-list-thumbnail">
      <div class="list-quad-grid">
        <div v-for="item in recentItems.slice(0, 4)" :key="item.id" class="list-quad-slot">
          <DocumentCover :item="item" size="list" class="list-quad-cover" />
        </div>
        <div
          v-for="n in Math.max(0, 4 - Math.min(recentItems.length, 4))"
          :key="'list-empty-' + n"
          class="list-quad-slot list-quad-slot--empty"
        >
          <Folder v-if="recentItems.length === 0 && n === 1" :size="14" class="empty-icon" />
        </div>
      </div>
    </div>

    <!-- 标题与册数 -->
    <div class="group-card-info">
      <div class="group-title-row">
        <strong class="group-title" :title="group.name">{{ group.name }}</strong>
        <template v-if="view === 'list'">
          <span class="ws-badge group-badge">{{ $t('分组') }}</span>
          <span v-if="categoryName" class="ws-badge category-badge">{{ categoryName }}</span>
        </template>
      </div>

      <small class="group-subtitle">
        <template v-if="view === 'grid'">{{ countLabel }}</template>
        <template v-else>
          {{ countLabel }}
          <template v-if="submodule === 'reading' && items.some((i) => i.author)">
            {{ $t('· {p0} 等', { p0: items.map((i) => i.author).filter(Boolean)[0] }) }}
          </template>
        </template>
      </small>

      <span v-if="view === 'list' && tags.length" class="row-tags ws-muted" :title="tags.join(' · ')">
        {{ tags.join(' · ') }}
      </span>
    </div>

    <button
      v-if="view === 'list'"
      type="button"
      class="ws-icon group-open-btn"
      :aria-label="$t('展开分组 {p0}', { p0: group.name })"
      @click.stop="emit('open')"
    >
      <ChevronRight :size="18" />
    </button>

    <!-- 悬停三列速览浮窗（参考番茄小说书架分组悬浮态） -->
    <div
      v-if="hoverOpen && view === 'grid' && !bulk && orderedPreviewItems.length"
      class="group-hover-preview"
      :class="{ 'group-hover-preview--right': alignRight }"
      @click.stop="hoverOpen = false; emit('open')"
    >
      <header class="group-preview-head">
        <div class="group-preview-head__main">
          <strong>{{ group.name }}</strong>
          <ChevronRight :size="16" class="group-preview-head__arrow" />
        </div>
        <span>{{ countLabel }}</span>
      </header>
      <div class="group-preview-grid">
        <button
          v-for="book in orderedPreviewItems"
          :key="book.id"
          type="button"
          class="group-preview-book"
          :title="book.name"
          @click.stop="hoverOpen = false; emit('openItem', book)"
        >
          <div class="preview-book-cover">
            <DocumentCover :item="book" size="grid" />
            <span class="preview-book-go" aria-hidden="true">
              <ArrowRight :size="13" />
            </span>
          </div>
          <span class="preview-book-name">{{ book.name }}</span>
        </button>
      </div>
    </div>
  </article>
</template>

<style scoped>
.document-group-card {
  position: relative;
  cursor: pointer;
  user-select: none;
  box-sizing: border-box;
}

.document-group-card.preview-active {
  z-index: 35;
}

.document-group-card:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: 12px;
}

/* ==================== 网格模式（番茄小说等大卡片） ==================== */
.grid-mode {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: 18px 14px 14px;
  gap: 12px;
  width: 100%;
  background: var(--bg-card);
  border: 1px solid var(--divider);
  border-radius: 12px;
  align-self: stretch;
  transition: border-color 160ms ease, box-shadow 160ms ease;
}

@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  .grid-mode:hover {
    border-color: color-mix(in srgb, var(--accent) 45%, var(--divider));
    box-shadow: 0 8px 22px rgb(0 0 0 / 0.1);
  }
}

.group-cover-quad {
  position: relative;
  width: 72%;
  max-width: 132px;
  min-width: 96px;
  aspect-ratio: 3 / 4;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 6px;
  background: color-mix(in srgb, var(--hover-surface) 80%, var(--bg-side));
  border: 1px solid var(--divider);
  border-radius: 6px;
  box-shadow: 0 4px 12px rgb(0 0 0 / 0.1);
  overflow: hidden;
  box-sizing: border-box;
}

.quad-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  grid-template-rows: 1fr 1fr;
  gap: 5px;
  width: 100%;
  height: 100%;
}

.quad-item {
  position: relative;
  width: 100%;
  height: 100%;
  border-radius: 3px;
  overflow: hidden;
  background: var(--bg-card);
  border: 1px solid var(--divider);
  display: flex;
  align-items: center;
  justify-content: center;
}

.quad-item :deep(.document-cover) {
  width: 100% !important;
  height: 100% !important;
  margin: 0 !important;
  border: none !important;
  border-radius: 0 !important;
  box-shadow: none !important;
}

.quad-item :deep(.cover-spine) {
  width: 4px !important;
}

.quad-item :deep(.cover-fallback) {
  padding: 3px 3px 3px 5px !important;
  text-align: left;
}

.quad-item :deep(.cover-frame) {
  border: 0 !important;
  padding: 1px !important;
  justify-content: center;
}

.quad-item :deep(.cover-fallback strong) {
  font-size: 9px !important;
  line-height: 1.25 !important;
  -webkit-line-clamp: 3 !important;
  line-clamp: 3 !important;
  font-weight: 600;
}

.quad-item :deep(.cover-type),
.quad-item :deep(.cover-line),
.quad-item :deep(.cover-author),
.quad-item :deep(.cover-fallback small),
.quad-item :deep(.cover-format) {
  display: none !important;
}

.quad-item--empty {
  background: color-mix(in srgb, var(--bg-card) 45%, transparent);
  border: 1px dashed color-mix(in srgb, var(--divider) 75%, transparent);
}

.empty-icon {
  color: var(--text-faint);
}

/* ==================== 悬停三列速览浮窗 ==================== */
.group-hover-preview {
  position: absolute;
  top: -10px;
  left: -8px;
  width: 296px;
  max-height: 368px;
  padding: 16px 16px 14px;
  border-radius: 14px;
  background: var(--bg-card);
  border: 1px solid color-mix(in srgb, var(--accent) 32%, var(--divider));
  box-shadow: 0 16px 40px rgb(0 0 0 / 0.24);
  display: flex;
  flex-direction: column;
  gap: 12px;
  text-align: left;
  z-index: 40;
  animation: pop-in 140ms ease-out;
}

.group-hover-preview--right {
  left: auto;
  right: -8px;
}

@keyframes pop-in {
  from {
    opacity: 0;
    transform: scale(0.97) translateY(3px);
  }
  to {
    opacity: 1;
    transform: scale(1) translateY(0);
  }
}

.group-preview-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  cursor: pointer;
}

.group-preview-head__main {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.group-preview-head__arrow {
  color: var(--text-sub);
  flex-shrink: 0;
}

.group-preview-head:hover .group-preview-head__arrow,
.group-preview-head:hover strong {
  color: var(--accent-ink, var(--accent));
}

.group-preview-head strong {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-main);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.group-preview-head span {
  font-size: 12px;
  color: var(--text-sub);
}

.group-preview-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px 10px;
  max-height: 282px;
  overflow-y: auto;
  padding-right: 2px;
}

.group-preview-book {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0;
  border: 0;
  background: transparent;
  text-align: left;
  color: var(--text-main);
  cursor: pointer;
  min-width: 0;
}

.preview-book-cover {
  position: relative;
  width: 100%;
  border-radius: 4px;
  overflow: hidden;
}

.preview-book-go {
  position: absolute;
  inset: 0;
  margin: auto;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: rgb(255 255 255 / 0.92);
  color: #0f172a;
  display: grid;
  place-items: center;
  box-shadow: 0 3px 10px rgb(0 0 0 / 0.25);
  opacity: 0;
  transform: scale(0.88);
  transition: opacity 140ms ease, transform 140ms ease;
}

.group-preview-book:hover .preview-book-go,
.group-preview-book:focus-visible .preview-book-go {
  opacity: 1;
  transform: scale(1);
}

.preview-book-name {
  font-size: 11.5px;
  line-height: 1.35;
  color: var(--text-main);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
}

.group-preview-book:hover .preview-book-name {
  color: var(--accent-ink, var(--accent));
}

/* ==================== 列表模式 ==================== */
.list-mode {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  width: 100%;
  background: var(--bg-card);
  border: 1px solid var(--divider);
  border-radius: var(--radius-md, 8px);
  transition: border-color 150ms ease, background 150ms ease;
}

.list-mode:hover {
  border-color: var(--accent);
  background: var(--ws-tint);
}

.group-list-thumbnail {
  display: flex;
  align-items: center;
  justify-content: center;
  position: relative;
  width: 48px;
  height: 48px;
  flex-shrink: 0;
  border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 8%, var(--bg-side));
  border: 1px solid color-mix(in srgb, var(--accent) 25%, var(--border));
  padding: 3px;
  box-sizing: border-box;
}

.list-quad-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  grid-template-rows: 1fr 1fr;
  gap: 2px;
  width: 100%;
  height: 100%;
}

.list-quad-slot {
  width: 100%;
  height: 100%;
  border-radius: 2px;
  overflow: hidden;
  background: var(--bg-card);
  border: 1px solid var(--divider);
  display: flex;
  align-items: center;
  justify-content: center;
}

.list-quad-slot :deep(.document-cover) {
  width: 100% !important;
  height: 100% !important;
  border: none !important;
  box-shadow: none !important;
}

.list-quad-slot :deep(.cover-fallback) {
  padding: 1px !important;
}

.list-quad-slot :deep(.cover-fallback strong) {
  font-size: 7px !important;
  line-height: 1 !important;
  -webkit-line-clamp: 2 !important;
}

.list-quad-slot :deep(.cover-type),
.list-quad-slot :deep(.cover-line),
.list-quad-slot :deep(.cover-author),
.list-quad-slot :deep(.cover-fallback small),
.list-quad-slot :deep(.cover-format) {
  display: none !important;
}

.list-quad-slot--empty {
  background: transparent;
  border: 1px dashed color-mix(in srgb, var(--divider) 50%, transparent);
}

/* ==================== 底部标题与数量 ==================== */
.group-card-info {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}

.grid-mode .group-card-info {
  align-items: center;
  width: 100%;
  flex: none;
  margin-top: auto;
}

.group-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.grid-mode .group-title-row {
  justify-content: center;
}

.group-title {
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.42;
  color: var(--text-main);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.group-badge {
  font-size: 10px;
  padding: 1px 5px;
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  color: var(--accent-ink, var(--accent));
  border-radius: 4px;
  font-weight: 500;
  flex-shrink: 0;
}

.category-badge {
  font-size: 10px;
  padding: 1px 5px;
  background: var(--bg-side);
  color: var(--text-sub);
  border-radius: 4px;
  flex-shrink: 0;
}

.group-subtitle {
  font-size: 12px;
  line-height: 1.35;
  color: var(--text-sub);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.row-tags {
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.group-open-btn {
  margin-left: auto;
  color: var(--text-sub);
  transition: color 0.15s ease;
}

.document-group-card:hover .group-open-btn {
  color: var(--accent-ink, var(--accent));
}

.bulk-checkbox {
  position: absolute;
  top: 10px;
  left: 10px;
  z-index: 10;
  width: 17px;
  height: 17px;
  cursor: pointer;
  accent-color: var(--accent);
}
</style>
