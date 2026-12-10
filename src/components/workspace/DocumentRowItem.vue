<script setup lang="ts">
import { computed } from 'vue'
import { BookOpen, Heart } from 'lucide-vue-next'
import type { DocumentCustomGroup, DocumentItem } from '@/types/workspace'
import DocumentCover from '@/components/workspace/DocumentCover.vue'
import DocumentInsightSummary from '@/components/workspace/DocumentInsightSummary.vue'
import DocumentProgress from '@/components/workspace/DocumentProgress.vue'
import { documentProgress, formatShelfProgress } from '@/utils/document-library-view'

const props = defineProps<{
  item: DocumentItem
  selected: boolean
  view: 'list' | 'grid' | 'insights'
  bulk: boolean
  checked: boolean
  allSearch: boolean
  projectCount?: number
  customGroups?: DocumentCustomGroup[]
  showGroupBadge?: boolean
}>()

const emit = defineEmits<{
  (e: 'toggle-check'): void
  (e: 'select', id: string): void
  (e: 'open', item: DocumentItem): void
  (e: 'context-menu', event: MouseEvent, item: DocumentItem): void
}>()

function onRowClick() {
  if (props.bulk) emit('toggle-check')
  else emit('select', props.item.id)
}

const pct = computed(() => documentProgress(props.item))
const progressBarWidth = computed(() => {
  if (pct.value === null) return 0
  if (props.item.readState === 'reading' && pct.value === 0) return 3
  return pct.value
})
const shelfSubtitle = computed(() => formatShelfProgress(props.item))
</script>

<template>
  <article
    class="document-row"
    :class="{
      selected,
      'document-row--grid': view === 'grid',
      'document-row--checked': bulk && checked
    }"
    tabindex="0"
    :aria-label="item.name"
    @click="onRowClick"
    @dblclick="emit('open', item)"
    @contextmenu.prevent="emit('context-menu', $event, item)"
    @keydown.enter.self="emit('open', item)"
    @keydown.space.prevent.self="emit('select', item.id)"
  >
    <!-- 网格书架视图：番茄小说风格等大居中立面书卡 -->
    <template v-if="view === 'grid'">
      <input
        v-if="bulk"
        type="checkbox"
        class="shelf-checkbox shelf-checkbox--card"
        :checked="checked"
        :aria-label="$t('选择资料 ') + item.name"
        @click.stop
        @change="emit('toggle-check')"
      />

      <div class="shelf-book-stage">
        <span
          v-if="!bulk && item.submodule === 'reading' && (item.readState === 'read' || pct === 100)"
          class="shelf-corner-tag shelf-corner-tag--done"
        >{{ $t('已读') }}</span>

        <span v-if="item.favorite" class="shelf-fav" :title="$t('已收藏')">
          <Heart :size="11" fill="currentColor" />
        </span>

        <DocumentCover :item="item" size="grid" />

        <div
          v-if="item.submodule === 'reading' && progressBarWidth > 0 && progressBarWidth < 100"
          class="shelf-cover-progress"
          aria-hidden="true"
        >
          <span :style="{ width: progressBarWidth + '%' }" />
        </div>

        <button
          v-if="!bulk && item.available"
          type="button"
          class="shelf-read-pill row-open"
          :aria-label="(item.submodule === 'reading' ? $t('阅读 ') : $t('查看 ')) + item.name"
          @click.stop="emit('open', item)"
        >
          <BookOpen :size="12" />
          <span>{{
            item.submodule !== 'reading'
              ? $t('查看')
              : item.readState === 'reading' || (pct && pct > 0 && pct < 100)
                ? $t('继续阅读')
                : $t('立即阅读')
          }}</span>
        </button>
      </div>

      <div class="shelf-book-caption">
        <strong class="shelf-book-title" :title="item.name">{{ item.name }}</strong>
        <small class="shelf-book-sub" :class="{ 'shelf-book-sub--warn': !item.available }">
          {{ shelfSubtitle }}
        </small>
        <div v-if="allSearch || projectCount || (showGroupBadge && item.customGroupId)" class="shelf-book-flags">
          <span v-if="allSearch" class="shelf-mini-tag">{{ item.submodule === 'reading' ? $t('阅读') : $t('资料') }}</span>
          <span v-if="showGroupBadge && item.customGroupId" class="shelf-mini-tag">
            {{ customGroups?.find((g) => g.id === item.customGroupId)?.name }}
          </span>
          <span v-if="projectCount" class="shelf-mini-tag shelf-mini-tag--accent">
            {{ $t('关联 {p0}', { p0: projectCount }) }}
          </span>
        </div>
      </div>
    </template>

    <!-- 列表 / 精要视图 -->
    <template v-else>
      <input
        v-if="bulk"
        type="checkbox"
        :checked="checked"
        :aria-label="$t('选择资料 ') + item.name"
        @click.stop
        @change="emit('toggle-check')"
      />
      <DocumentCover :item="item" size="list" />
      <div class="document-row-info">
        <strong>
          {{ item.name }}
          <span class="ws-badge">{{ item.typeName }}</span>
          <span v-if="allSearch" class="ws-badge">{{ item.submodule === 'reading' ? $t('阅读') : $t('资料') }}</span>
          <span v-if="showGroupBadge && item.customGroupId" class="ws-badge group-badge">
            {{ customGroups?.find((g) => g.id === item.customGroupId)?.name }}
          </span>
        </strong>
        <small>
          {{
            item.submodule === 'reading'
              ? item.author || item.typeName
              : item.counterpart || item.typeName
          }}
          <template v-if="item.expiresOn">{{ $t('· 有效期至 {p0}', { p0: item.expiresOn }) }} </template>
        </small>
        <span v-if="item.tags.length" class="row-tags ws-muted" :title="item.tags.join(' · ')">
          {{ item.tags.join(' · ') }}
        </span>
        <DocumentInsightSummary
          :item="item"
          :expanded="view === 'insights'"
          :disabled="bulk"
          @open="emit('select', item.id)"
        />
      </div>
      <div class="document-row-state">
        <DocumentProgress v-if="item.submodule === 'reading'" :item="item" />
        <span v-if="projectCount" class="ws-badge project-count">{{ $t('被 {p0} 个项目引用', { p0: projectCount }) }}</span>
        <small v-if="!item.available">{{ $t('文件暂不可用') }}</small>
      </div>
      <button
        type="button"
        class="ws-icon row-chevron row-open"
        :aria-label="(item.submodule === 'reading' ? $t('阅读 ') : $t('查看 ')) + item.name"
        @click.stop="emit('open', item)"
      >
        ›
      </button>
    </template>
  </article>
</template>

<style scoped>
/* ==================== 列表与精要模式 ==================== */
.document-row {
  display: flex;
  gap: 14px;
  align-items: center;
  text-align: left;
  width: 100%;
  padding: 12px 10px;
  border-bottom: 1px solid var(--divider);
  color: var(--text-main);
  cursor: pointer;
  box-sizing: border-box;
}

.document-row:not(.document-row--grid):hover,
.document-row:not(.document-row--grid).selected {
  background: var(--ws-tint);
}

.document-row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: 8px;
}

.document-row-info {
  flex: 1;
  min-width: 0;
}

.document-row-info strong {
  display: block;
  overflow-wrap: anywhere;
  font-size: 14px;
  font-weight: 500;
  line-height: 1.55;
}

.document-row-info strong .ws-badge {
  vertical-align: middle;
  margin-left: 5px;
}

.ws-badge.group-badge {
  background: var(--hover-surface);
  color: var(--text-sub);
  font-size: 11px;
}

.document-row-info small,
.document-row-state > small {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-sub);
}

.row-tags {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
  margin-top: 4px;
  font-size: 11px;
}

.document-row-state {
  flex: 0 0 150px;
  min-width: 0;
}

.project-count {
  margin-top: 7px;
  color: var(--accent);
}

.row-chevron {
  font-size: 24px;
  width: 24px;
}

/* ==================== 番茄小说风格书架网格卡 ==================== */
.document-row--grid {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 12px;
  padding: 18px 14px 14px;
  border: 1px solid var(--divider);
  border-radius: 12px;
  background: var(--bg-card);
  align-self: stretch;
  transition: border-color 160ms ease, box-shadow 160ms ease;
}

@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  .document-row--grid:hover {
    border-color: color-mix(in srgb, var(--accent) 45%, var(--divider));
    box-shadow: 0 8px 22px rgb(0 0 0 / 0.1);
  }
  .document-row--grid:hover .shelf-book-stage {
    transform: translateY(-3px);
  }
}

.document-row--grid.selected,
.document-row--grid.document-row--checked {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent);
}

.shelf-book-stage {
  position: relative;
  width: 72%;
  max-width: 132px;
  min-width: 96px;
  border-radius: 4px 7px 7px 4px;
  transition: transform 180ms var(--ease, ease);
}

.shelf-checkbox {
  position: absolute;
  top: 7px;
  left: 7px;
  z-index: 4;
  width: 17px;
  height: 17px;
  accent-color: var(--accent);
  cursor: pointer;
}

.shelf-checkbox--card {
  top: 10px;
  left: 10px;
}

.shelf-corner-tag {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 3;
  padding: 1px 6px;
  font-size: 10px;
  font-weight: 500;
  line-height: 1.35;
  border-radius: 4px;
  pointer-events: none;
}

.shelf-corner-tag--done {
  background: rgb(15 23 42 / 0.72);
  color: #e2e8f0;
  backdrop-filter: blur(4px);
}

.shelf-fav {
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 3;
  display: grid;
  place-items: center;
  width: 19px;
  height: 19px;
  border-radius: 50%;
  background: rgb(15 23 42 / 0.55);
  color: #fb7185;
  pointer-events: none;
}

.shelf-cover-progress {
  position: absolute;
  left: 2px;
  right: 2px;
  bottom: 0;
  height: 3px;
  z-index: 3;
  background: rgb(0 0 0 / 0.35);
  border-radius: 0 0 5px 2px;
  overflow: hidden;
  pointer-events: none;
}

.shelf-cover-progress span {
  display: block;
  height: 100%;
  background: var(--accent);
}

.shelf-read-pill {
  position: absolute;
  left: 50%;
  bottom: 8px;
  transform: translateX(-50%) translateY(4px);
  z-index: 4;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  width: auto;
  padding: 4px 11px;
  border-radius: 99px;
  border: 1px solid rgb(255 255 255 / 0.22);
  background: rgb(15 23 42 / 0.84);
  color: #fff;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  backdrop-filter: blur(6px);
  box-shadow: 0 4px 12px rgb(0 0 0 / 0.28);
  opacity: 0;
  transition: opacity 150ms ease, transform 150ms ease, background 150ms ease;
}

.shelf-read-pill:hover {
  background: var(--accent);
  border-color: var(--accent);
}

.document-row--grid:hover .shelf-read-pill,
.document-row--grid:focus-within .shelf-read-pill,
.document-row--grid.selected .shelf-read-pill {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}

.shelf-book-caption {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: 100%;
  min-width: 0;
  margin-top: auto;
}

.shelf-book-title {
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.42;
  color: var(--text-main);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 1;
  line-clamp: 1;
  overflow: hidden;
  overflow-wrap: anywhere;
  max-width: 100%;
}

.document-row--grid.selected .shelf-book-title {
  color: var(--accent-ink, var(--accent));
}

.shelf-book-sub {
  font-size: 12px;
  line-height: 1.35;
  color: var(--text-sub);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.shelf-book-sub--warn {
  color: var(--danger);
}

.shelf-book-flags {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 4px;
  margin-top: 2px;
}

.shelf-mini-tag {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--hover-surface);
  color: var(--text-sub);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.shelf-mini-tag--accent {
  color: var(--accent);
  background: var(--active-surface);
}

@media (max-width: 1100px) {
  .document-row-state {
    flex-basis: 120px;
  }
  .document-row:not(.document-row--grid) {
    gap: 9px;
    padding: 14px 5px;
  }
}

@media (max-width: 860px) {
  .document-row-state {
    flex-basis: 90px;
  }
}
</style>
