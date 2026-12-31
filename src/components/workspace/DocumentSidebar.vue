<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { BookOpen, FileText, FolderPlus, FolderSync, LayoutGrid, Quote, Star, Tag, Trash2 } from 'lucide-vue-next'
import SidebarMotto from '@/components/library/SidebarMotto.vue'
import type { DocumentCategory, DocumentCustomGroup, DocumentItem, DocumentSubmodule } from '@/types/workspace'

const props = defineProps<{
  submodule: DocumentSubmodule
  hiddenSubmodules?: DocumentSubmodule[]
  favorite: boolean
  favoriteCount: number
  showingExcerpts?: boolean
  showingGroupsOnly?: boolean
  excerptCount?: number
  recycleCount?: number
  currentCategories: DocumentCategory[]
  items: DocumentItem[]
  selectedType: string
  sidebarGroups: DocumentCustomGroup[]
  activeGroupId: string
  currentCategoryName: string
  baseRowsCount: number
  tags: Array<{ name: string; count: number }>
  selectedTag: string
  selectedState: string
}>()

const emit = defineEmits<{
  (e: 'switch-submodule', target: DocumentSubmodule): void
  (e: 'toggle-favorite'): void
  (e: 'open-excerpts'): void
  (e: 'toggle-groups-view'): void
  (e: 'create-group'): void
  (e: 'open-organize'): void
  (e: 'open-recycle'): void
  (e: 'select-category', categoryId: string): void
  (e: 'toggle-group', groupId: string): void
  (e: 'manage-tags'): void
  (e: 'clear-tag'): void
  (e: 'toggle-tag', tagName: string): void
}>()

const TAG_CAP = 16
const showAllTags = ref(false)
watch(() => [props.submodule, props.selectedType], () => { showAllTags.value = false })
const visibleTags = computed(() => (showAllTags.value ? props.tags : props.tags.slice(0, TAG_CAP)))
</script>

<template>
  <aside class="ws-sidebar document-sidebar">
    <div class="document-sidebar__scroll">
    <nav class="document-subnav" :aria-label="$t('子模块切换')">
      <button
        v-if="!hiddenSubmodules?.includes('reading')"
        type="button"
        :class="{ on: submodule === 'reading' }"
        @click="emit('switch-submodule', 'reading')"
      >
        <BookOpen :size="18" />{{ $t("阅读") }}</button>
      <button
        v-if="!hiddenSubmodules?.includes('archive')"
        type="button"
        :class="{ on: submodule === 'archive' }"
        @click="emit('switch-submodule', 'archive')"
      >
        <FileText :size="18" />{{ $t("资料") }}</button>
    </nav>

    <button type="button" :class="{ active: !showingExcerpts && favorite }" @click="emit('toggle-favorite')">
      <Star :size="15" />{{ $t("收藏") }}<span>{{ favoriteCount }}</span>
    </button>

    <button type="button" :class="{ active: showingExcerpts }" @click="emit('open-excerpts')">
      <Quote :size="15" />{{ $t("全部摘录") }}<span v-if="excerptCount !== undefined">{{ excerptCount }}</span>
    </button>

    <div class="sidebar-list">
      <button
        type="button"
        :class="{ active: !showingExcerpts && !showingGroupsOnly && !selectedType && !favorite && !activeGroupId }"
        @click="emit('select-category', '')"
      >
        {{ $t('全部') }}
        <span>{{ items.filter((i) => i.submodule === submodule).length }}</span>
      </button>
      <button
        v-for="category in currentCategories"
        :key="category.id"
        type="button"
        :class="{ active: !showingExcerpts && !showingGroupsOnly && selectedType === category.id }"
        @click="emit('select-category', selectedType === category.id ? '' : category.id)"
      >
        {{ category.name }}
        <span>{{ items.filter((i) => i.submodule === submodule && i.type === category.id).length }}</span>
      </button>
    </div>

    <hr />
    <section class="custom-group-filter">
      <div class="sidebar-heading-row">
        <h2>{{ $t("自定义分组") }}</h2>
        <div class="sidebar-heading-actions">
          <button
            v-if="sidebarGroups.length"
            type="button"
            class="ws-icon tag-manage-trigger"
            :class="{ active: showingGroupsOnly }"
            :aria-pressed="Boolean(showingGroupsOnly)"
            :title="$t('仅查看分组书架')"
            :aria-label="$t('分组视图')"
            @click="emit('toggle-groups-view')"
          >
            <LayoutGrid :size="13" />
          </button>
          <button
            type="button"
            class="ws-icon tag-manage-trigger"
            :title="$t('新建分组')"
            :aria-label="$t('新建分组')"
            @click="emit('create-group')"
          >
            <FolderPlus :size="13" />
          </button>
        </div>
      </div>
      <div v-if="sidebarGroups.length > 0" class="sidebar-list">
        <button
          v-for="group in sidebarGroups"
          :key="group.id"
          type="button"
          :class="{ active: !showingExcerpts && activeGroupId === group.id }"
          @click="emit('toggle-group', group.id)"
        >
          {{ group.name }}
          <span>{{ items.filter((i) => i.customGroupId === group.id).length }}</span>
        </button>
      </div>
      <p v-else class="sidebar-empty-hint">{{ $t('点右上角 + 新建分组') }}</p>
    </section>

    <hr />
    <div class="sidebar-heading-row">
      <h2>{{ $t("标签") }}</h2>
      <button
        v-if="selectedType"
        type="button"
        class="ws-icon tag-manage-trigger"
        :title="$t('管理「{p0}」分类标签', {p0: currentCategoryName})"
        :aria-label="$t('管理「{p0}」分类标签', {p0: currentCategoryName})"
        @click="emit('manage-tags')"
      >
        <Tag :size="13" />
      </button>
    </div>
    <div class="document-tags" :aria-label="$t('筛选资料标签')">
      <button
        type="button"
        class="tag-pill"
        :class="{ active: !showingExcerpts && !selectedTag && !selectedState }"
        :aria-pressed="!selectedTag && !selectedState"
        @click="emit('clear-tag')"
      >{{ $t("全部标签") }}<span>{{ baseRowsCount }}</span>
      </button>
      <button
        v-for="tag in visibleTags"
        :key="tag.name"
        type="button"
        class="tag-pill"
        :class="{ active: !showingExcerpts && selectedTag === tag.name }"
        :aria-pressed="selectedTag === tag.name"
        :title="tag.name"
        @click="emit('toggle-tag', tag.name)"
      >
        {{ tag.name }}<span>{{ tag.count }}</span>
      </button>
      <button
        v-if="tags.length > TAG_CAP"
        type="button"
        class="tag-pill tag-pill--more"
        @click="showAllTags = !showAllTags"
      >
        {{ showAllTags ? $t('收起标签') : $t('展开其余 {p0} 个…', { p0: tags.length - TAG_CAP }) }}
      </button>
    </div>

    <div class="sidebar-tools">
      <hr />
      <button type="button" @click="emit('open-organize')">
        <FolderSync :size="15" />{{ $t("整理文件") }}
      </button>
      <button type="button" @click="emit('open-recycle')">
        <Trash2 :size="15" />{{ $t("回收站") }}<span v-if="recycleCount">{{ recycleCount }}</span>
      </button>
    </div>
    </div>

    <SidebarMotto module="document" class="document-sidebar__motto" />
  </aside>
</template>

<style scoped>
.document-sidebar {
  padding: 0 !important;
  gap: 0 !important;
  overflow: hidden !important;
}
.document-sidebar__scroll {
  flex: 1;
  min-height: 0;
  padding: 25px 12px 16px;
  overflow-y: auto;
  scrollbar-gutter: stable;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.document-sidebar__scroll > * {
  flex-shrink: 0;
}
.document-sidebar hr {
  margin: 12px 0;
}
.document-sidebar h2 {
  font-size: 13px;
  margin: 10px 12px;
}
.sidebar-heading-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 24px;
  margin: 6px 8px 6px 12px;
}
.sidebar-heading-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}
.sidebar-heading-row h2 {
  margin: 0 !important;
}
.tag-manage-trigger {
  width: 24px;
  height: 24px;
  padding: 3px;
  color: var(--text-sub);
  border-radius: 4px;
}
.tag-manage-trigger:hover,
.tag-manage-trigger.active {
  color: var(--accent-ink, var(--accent));
  background: var(--active-surface);
}
.sidebar-empty-hint {
  margin: 2px 12px 4px;
  font-size: 11.5px;
  color: var(--text-faint);
}
.tag-pill--more {
  border-style: dashed !important;
  color: var(--accent-ink, var(--accent));
}
.document-subnav {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  background: var(--hover-surface);
  padding: 4px;
  border-radius: 8px;
  margin-bottom: 14px;
}
.document-subnav button {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  background: transparent;
  border: none;
  padding: 7px 4px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-sub);
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, color 0.15s ease;
}
.document-subnav button.on {
  background: var(--bg-card);
  color: var(--text-main);
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.08);
}
.sidebar-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.custom-group-filter summary {
  cursor: pointer;
  color: var(--text-sub);
  padding: 8px 12px;
  font-size: 13px;
}
.document-tags {
  display: flex;
  flex-direction: row;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 8px;
  max-height: 260px;
  overflow: auto;
}
.document-tags .tag-pill {
  max-width: 100%;
  border: 1px solid var(--divider);
  border-radius: 18px;
  padding: 5px 10px;
  font-size: 12px;
  overflow-wrap: anywhere;
  white-space: normal;
}
.tag-pill span {
  flex: none;
  padding-left: 5px;
}
.sidebar-tools {
  margin-top: auto;
  padding-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.document-sidebar__motto {
  flex: none;
}
</style>
