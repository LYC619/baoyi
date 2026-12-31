<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import { computed, nextTick, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { useToast } from '@/composables/useToast'
import { ListChecks, X, Heart, Check, BookOpen } from 'lucide-vue-next'
import type { ImageGroup, ImageItem, ImageType } from '@/types/image'
import ImageCover from './ImageCover.vue'
import { vMasonry } from '@/composables/masonry'
import { useImageReader } from '@/composables/useImageReader'
import ImageBulkPanel from './ImageBulkPanel.vue'
import ImageRemovalDialog from './ImageRemovalDialog.vue'
import PaginationBar from '@/components/ui/PaginationBar.vue'
import CardContextMenu, { type ContextMenuItem } from '@/components/ui/CardContextMenu.vue'
import { useImageStore } from '@/stores/image'
import { errorMessage } from '@/utils'
import { imageShelfEntries, type ImageShelfEntry } from '@/utils/image-shelf'
import { libraryBlocks, type LibraryGrouping } from '@/utils/library-grouping'

const props = defineProps<{
  items: ImageItem[]
  groups: ImageGroup[]
  type: ImageType
  layout: string
  queryKey: string
  page: number
  grouping?: LibraryGrouping
  cardSize?: number
  roots?: string[]
  heading?: string
  pending?: boolean
  autoSelect?: boolean
}>()
const emit = defineEmits<{
  open: [item: ImageItem]
  collection: [id: string]
  'update:page': [page: number]
  'auto-select-consumed': []
}>()

const selecting = ref(false)
const selected = ref(new Set<string>())
const busy = ref(false)
const notice = ref('')
const shelf = ref<HTMLElement>()
const removalIds = ref<string[]>([])

watch(
  () => props.autoSelect,
  v => {
    if (v) {
      selecting.value = true
      selected.value = new Set()
      emit('auto-select-consumed')
    }
  },
  { immediate: true }
)

const { toast, success, error } = useToast()
const imageReader = useImageReader()
const selectionTrigger = ref<HTMLButtonElement>()

async function quickReadEntry(entry: ImageShelfEntry) {
  const target = entry.item
  if (busy.value || target.type !== 'comic') return
  try {
    const pages = await window.baoyi.image.pages(target.id)
    if (!pages.length) {
      toast(tr('这部漫画暂无可阅读页面'))
      return
    }
    const siblings = entry.members.length > 1 ? entry.members : props.items.filter(i => i.type === 'comic')
    imageReader.open(target, pages, target.progress?.pageId || pages[0].id, siblings)
  } catch (cause) {
    error(errorMessage(cause))
  }
}

function toggleSelecting() {
  if (busy.value) return
  selecting.value = !selecting.value
  selected.value = new Set()
  notice.value = ''
  if (!selecting.value) void nextTick(() => selectionTrigger.value?.focus())
}

onBeforeRouteLeave(() => {
  if (busy.value) {
    toast(tr('正在处理所选内容，请稍后再离开'))
    return false
  }
  return true
})

function keys(event: KeyboardEvent) {
  const target = event.target as HTMLElement
  if (!selecting.value || busy.value || event.defaultPrevented || target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName || '')) return
  if (event.key === 'Escape') {
    event.preventDefault()
    toggleSelecting()
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
    event.preventDefault()
    if (props.pending) return
    if (props.items.length <= 5000) selected.value = new Set(props.items.map(item => item.id))
    else notice.value = tr('一次最多选择 5000 项')
  }
}

const pageSize = ref(Number(localStorage.getItem('baoyi.image.pageSize')) || 60)
watch(pageSize, v => localStorage.setItem('baoyi.image.pageSize', String(v)))
const isGrouped = computed(() => Boolean(props.grouping && props.grouping !== 'none'))
const entries = computed(() => imageShelfEntries(props.items))
// 中小规模分组视图（<= 2 页）保持各分组完整不拆页；未分组或超大规模库启用底部分页条控制 DOM 规模
const shouldPaginate = computed(() => !isGrouped.value || entries.value.length > pageSize.value * 2)
const pageCount = computed(() => Math.max(1, Math.ceil(entries.value.length / pageSize.value)))
const current = computed(() => Math.min(pageCount.value, Math.max(1, props.page)))
const visibleEntries = computed(() =>
  shouldPaginate.value
    ? entries.value.slice((current.value - 1) * pageSize.value, current.value * pageSize.value)
    : entries.value
)
const shown = computed(() => visibleEntries.value.flatMap(entry => entry.members))
const blocks = computed(() =>
  libraryBlocks(
    visibleEntries.value,
    props.grouping || 'none',
    entry => props.groups.find(g => g.id === entry.item.groupId)?.name || tr('未分类'),
    entry => entry.item.path,
    props.roots || []
  )
)

function toggleEntry(entry: ImageShelfEntry) {
  if (props.pending || busy.value) return
  const next = new Set(selected.value)
  const all = entry.members.every(item => next.has(item.id))
  for (const item of entry.members) {
    if (all) next.delete(item.id)
    else next.add(item.id)
  }
  if (next.size > 5000) {
    notice.value = tr('一次最多选择 5000 项')
    return
  }
  selected.value = next
}

function openEntry(entry: ImageShelfEntry) {
  if (selecting.value) toggleEntry(entry)
  else if (entry.item.collectionId) emit('collection', entry.item.collectionId)
  else emit('open', entry.item)
}

const allPage = computed(() => shown.value.length > 0 && shown.value.every(item => selected.value.has(item.id)))
const partialPage = computed(() => !allPage.value && shown.value.some(item => selected.value.has(item.id)))

watch(
  () => props.queryKey,
  () => {
    selected.value = new Set()
    notice.value = ''
    emit('update:page', 1)
  }
)
watch(
  () => props.items,
  items => {
    const available = new Set(items.map(i => i.id))
    selected.value = new Set([...selected.value].filter(id => available.has(id)))
    if (props.page > pageCount.value) emit('update:page', pageCount.value)
  }
)

function selectPage() {
  if (busy.value) return
  const next = new Set(selected.value)
  if (!allPage.value && next.size + shown.value.filter(item => !next.has(item.id)).length > 5000) {
    notice.value = tr('一次最多选择 5000 项')
    return
  }
  for (const item of shown.value) {
    if (allPage.value) next.delete(item.id)
    else next.add(item.id)
  }
  selected.value = next
  notice.value = ''
}

function changePage(value: number) {
  emit('update:page', value)
  shelf.value?.scrollIntoView({ block: 'start' })
}

function finish(count: number) {
  selected.value = new Set()
  notice.value = tr('已更新 {p0} 项', { p0: count })
}

const imageStore = useImageStore()
const shelfCtx = ref<InstanceType<typeof CardContextMenu> | null>(null)
const shelfCtxEntry = ref<ImageShelfEntry | null>(null)

const shelfCtxItems = computed<ContextMenuItem[]>(() => {
  const entry = shelfCtxEntry.value
  if (!entry) return []
  const item = entry.item
  const memberIds = entry.members.map(m => m.id)
  const visibleGroups = props.groups.filter(g => !g.hidden && g.type === props.type).slice(0, 7)
  const allFav = entry.members.every(m => m.favorite)
  const allUncategorized = entry.members.every(m => !m.groupId)
  return [
    ...(props.type === 'comic' && entry.members.length === 1
      ? [
          {
            id: 'quick-read',
            label: item.progress?.pageId ? tr('继续阅读') : tr('立即阅读'),
            onSelect: () => void quickReadEntry(entry)
          }
        ]
      : []),
    { id: 'open', label: entry.members.length > 1 ? tr('查看合集') : tr('查看详情'), onSelect: () => openEntry(entry) },
    {
      id: 'favorite',
      label: allFav ? tr('取消收藏') : tr('收藏'),
      onSelect: async () => {
        try {
          const nextFav = !allFav
          for (const m of entry.members) {
            await window.baoyi.image.update(m.id, { favorite: nextFav })
          }
          await imageStore.refresh()
        } catch (cause) {
          error(errorMessage(cause))
        }
      }
    },
    ...(props.type === 'comic'
      ? [
          {
            id: 'read',
            label: entry.members.every(m => m.read) ? tr('标记为未读') : tr('标记为已读'),
            onSelect: async () => {
              try {
                const nextRead = !entry.members.every(m => m.read)
                await window.baoyi.image.bulkUpdate(memberIds, { read: nextRead })
                await imageStore.refresh()
                toast(nextRead ? tr('已标记为已读') : tr('已标记为未读'))
              } catch (cause) {
                error(errorMessage(cause))
              }
            }
          }
        ]
      : []),
    {
      id: 'group:none',
      label: tr('分类：未分类'),
      checked: allUncategorized,
      separatorBefore: true,
      onSelect: async () => {
        if (allUncategorized) return
        try {
          await window.baoyi.image.bulkUpdate(memberIds, { groupId: null })
          await imageStore.refresh()
          success(tr('已移出分类'))
        } catch (cause) {
          error(errorMessage(cause))
        }
      }
    },
    ...visibleGroups.map(g => {
      const checked = entry.members.every(m => m.groupId === g.id)
      return {
        id: `group:${g.id}`,
        label: tr('分类：{p0}', { p0: g.name }),
        checked,
        onSelect: async () => {
          if (checked) return
          try {
            await window.baoyi.image.bulkUpdate(memberIds, { groupId: g.id })
            await imageStore.refresh()
            success(tr('已归入「{p0}」', { p0: g.name }))
          } catch (cause) {
            error(errorMessage(cause))
          }
        }
      }
    }),
    {
      id: 'reveal',
      label: tr('打开所在文件夹'),
      separatorBefore: true,
      onSelect: async () => {
        try {
          const opened = await window.baoyi.image.reveal(item.id)
          if (!opened) error(tr('找不到这个作品的目录，可能已被移动或删除'))
        } catch (cause) {
          error(errorMessage(cause))
        }
      }
    },
    {
      id: 'remove',
      label: tr('移除或删除…'),
      danger: true,
      separatorBefore: true,
      onSelect: () => {
        removalIds.value = memberIds
      }
    }
  ]
})

function openShelfContext(entry: ImageShelfEntry, event: MouseEvent) {
  if (selecting.value || busy.value) return
  shelfCtxEntry.value = entry
  shelfCtx.value?.openAt(event)
}

async function onRemoved() {
  selected.value = new Set()
  await imageStore.refresh()
}
</script>

<template>
  <div ref="shelf" class="image-shelf-view" @keydown="keys">
    <div class="shelf-controls">
      <h2 v-if="heading">{{ heading }}</h2>
      <span v-if="!selecting" class="shelf-count">{{ items.length }} {{ type === 'comic' ? $t('部作品') : $t('个相册') }}</span>
      <button
        ref="selectionTrigger"
        class="im-button"
        :aria-label="$t('批量整理')"
        :title="selecting ? $t('完成') : $t('批量整理')"
        :aria-pressed="selecting"
        :disabled="busy"
        @click="toggleSelecting"
      >
        <X v-if="selecting" :size="18" />
        <ListChecks v-else :size="18" />
        {{ selecting ? $t('完成') : $t('批量整理') }}
      </button>
      <template v-if="selecting">
        <label>
          <input
            type="checkbox"
            :aria-label="$t('选择当前页')"
            :checked="allPage"
            :indeterminate="partialPage"
            :disabled="pending || busy || !shown.length"
            @change="selectPage"
          />{{ shouldPaginate ? $t('当前页') : $t('全部') }}
        </label>
        <button
          class="im-button"
          :aria-label="$t('全选筛选结果')"
          :disabled="pending || busy || !items.length || items.length > 5000"
          @click="selected = new Set(items.map(i => i.id)); notice = ''"
        >
          {{ $t('全选结果') }}
        </button>
        <button v-if="selected.size" class="im-button" :disabled="busy" @click="selected = new Set()">
          {{ $t('清空选择') }}
        </button>
        <output :aria-label="$t('所选数量')">{{ $t('已选 {p0} / {p1}', { p0: selected.size, p1: items.length }) }}</output>
      </template>
      <p v-if="notice" role="status">{{ notice }}</p>
    </div>
    <p v-if="selecting && pending" role="status" class="shelf-pending">{{ $t('当前结果尚未就绪，刷新后可继续操作。') }}</p>
    <ImageBulkPanel
      v-if="selecting"
      :pending="pending"
      :ids="[...selected]"
      :groups="groups"
      :type="type"
      @applied="finish"
      @remove="removalIds = [...selected]"
      @busy="busy = $event"
    />
    <section v-for="block in blocks" :key="block.key" class="shelf-group">
      <h3 v-if="block.name">{{ block.name }} <small>{{ block.items.length }}</small></h3>
      <div
        class="image-shelf"
        :class="{ 'image-shelf--list': layout === 'list', 'image-shelf--photo': type !== 'comic' }"
        :style="{
          '--photo-size': (cardSize || 220) + 'px',
          ...(cardSize && layout !== 'list' && layout !== 'adaptive'
            ? { gridTemplateColumns: `repeat(auto-fill,minmax(min(100%,${cardSize}px),1fr))` }
            : {})
        }"
        :data-layout="layout"
      >
        <article
          v-for="entry in block.items"
          :key="entry.id"
          v-masonry="layout === 'adaptive'"
          class="image-card"
          :class="{ selected: entry.members.every(item => selected.has(item.id)) }"
          @contextmenu="openShelfContext(entry, $event)"
        >
          <label v-if="selecting" class="shelf-select">
            <input
              type="checkbox"
              :aria-label="$t('选择 {p0}', { p0: entry.name })"
              :checked="entry.members.every(item => selected.has(item.id))"
              :disabled="pending || busy"
              @change="toggleEntry(entry)"
            />
          </label>
          <button class="image-card__open" :disabled="busy || (selecting && pending)" @click="openEntry(entry)">
            <ImageCover
              :page-id="entry.item.coverPageId"
              :revision="entry.item.type !== 'comic' ? entry.item.updatedAt : undefined"
              :name="entry.name"
              :photo="entry.item.type !== 'comic'"
              :shape="type !== 'comic' ? layout : undefined"
            />
            <div class="image-card__info">
              <strong>{{ entry.name }}</strong>
              <p v-if="entry.item.authors?.length" class="image-card__authors">{{ entry.item.authors.join('、') }}</p>
              <p>
                <template v-if="entry.item.collectionId">{{ $t('合集 · {p0} 册 ·', { p0: entry.members.length }) }}</template>
                <template v-else-if="entry.item.type === 'comic'">{{ $t('{p0} 章 ·', { p0: entry.item.chapterCount }) }}</template>
                {{ entry.members.reduce((n, i) => n + i.pageCount, 0) }} {{ type === 'comic' ? $t('页') : $t('张') }}
                <Heart v-if="entry.item.favorite" :size="13" />
              </p>
              <span v-if="type === 'comic' && entry.members.every(item => item.read)" class="shelf-read">
                <Check :size="12" />{{ $t('已读') }}
              </span>
            </div>
          </button>
          <button
            v-if="!selecting && type === 'comic' && entry.members.length === 1 && entry.item.pageCount > 0"
            type="button"
            class="shelf-quick-read"
            :aria-label="entry.item.progress?.pageId ? $t('继续阅读 {p0}', { p0: entry.name }) : $t('立即阅读 {p0}', { p0: entry.name })"
            :title="entry.item.progress?.pageId ? $t('继续上次阅读进度') : $t('立即打开阅读器')"
            @click.stop="quickReadEntry(entry)"
          >
            <BookOpen :size="13" />
            <span>{{ entry.item.progress?.pageId ? $t('继续阅读') : $t('立即阅读') }}</span>
          </button>
        </article>
      </div>
    </section>
    <PaginationBar
      v-if="shouldPaginate"
      :total="entries.length"
      :page="current"
      :page-size="pageSize"
      @update:page="changePage"
      @update:page-size="pageSize = $event"
    />
    <CardContextMenu ref="shelfCtx" :label="shelfCtxEntry?.name || $t('作品操作')" :items="shelfCtxItems" />
    <ImageRemovalDialog
      v-if="removalIds.length"
      :ids="removalIds"
      @close="removalIds = []"
      @busy="busy = $event"
      @changed="onRemoved"
    />
  </div>
</template>

<style scoped>
.shelf-pending{font-size:12px;color:var(--text-sub);margin:0 0 8px}.shelf-controls h2{font-size:18px;margin:0}.shelf-count{font-size:12px;color:var(--text-sub)}.shelf-controls{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:8px;min-height:36px}.shelf-controls>label{display:flex;align-items:center;gap:7px;color:var(--text-sub);white-space:nowrap}.shelf-controls output{font-size:12px;color:var(--text-sub);font-variant-numeric:tabular-nums}.shelf-controls>p{margin:0;color:var(--success);font-size:12px}.shelf-controls [aria-pressed=true]{background:var(--active-surface);color: var(--accent-ink, var(--accent))}.image-shelf{display:grid;grid-template-columns:repeat(auto-fill,minmax(155px,1fr));gap:20px}.image-shelf--photo{grid-template-columns:repeat(auto-fill,minmax(220px,1fr))}.image-card{position:relative;display:block;min-width:0;background:var(--bg-card);border:1px solid var(--divider);border-radius:7px;overflow:hidden;color:var(--text-main);transition:transform .15s,box-shadow .15s}.image-card:hover{transform:translateY(-3px);box-shadow:var(--shadow-card-hover)}.image-card.selected{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}.image-card__open{display:block;width:100%;text-align:left;color:inherit}.image-card__info{padding:12px;position:relative;min-height:74px}.image-card strong{font-size:14px;font-weight:500;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.image-card p{display:flex;align-items:center;flex-wrap:wrap;gap:4px;color:var(--text-sub);font-size:11px;margin:8px 0 0}.image-card p svg{margin-left:auto;color: var(--accent-ink, var(--accent))}.shelf-select{position:absolute;top:8px;left:8px;z-index:2;width:26px;height:26px;border-radius:4px;display:flex;align-items:center;justify-content:center;background:var(--bg-card)}.shelf-select input{margin:0;width:17px;height:17px}.shelf-read{display:inline-flex;align-items:center;gap:3px;position:absolute;bottom:calc(100% + 7px);right:7px;background:var(--bg-card);color:var(--text-sub);padding:3px 5px;border-radius:4px;font-size:10px}.image-shelf--list{grid-template-columns:1fr}.image-shelf--list .image-card__open{display:flex;align-items:center;gap:13px}.image-shelf--list .image-cover{width:62px}.image-shelf--list .image-card__info{flex:1;min-width:0;padding-right:65px}.image-shelf--list .shelf-read{bottom:12px;right:12px}@media(min-width:1650px){.image-shelf:not(.image-shelf--list):not(.image-shelf--photo){grid-template-columns:repeat(auto-fill,minmax(195px,1fr))}}@media(max-width:1100px){.image-shelf{gap:16px;grid-template-columns:repeat(auto-fill,minmax(145px,1fr))}.image-shelf--list{grid-template-columns:1fr}.image-shelf--photo{grid-template-columns:repeat(auto-fill,minmax(200px,1fr))}.shelf-controls{gap:8px}}
</style>

<style scoped>.shelf-group{margin-bottom:26px}.shelf-group h3{font-size:16px;font-weight:500;margin:0 0 14px}.shelf-group small{color:var(--text-faint);font-size:12px;margin-left:8px}</style>

<style scoped>.image-shelf[data-layout=adaptive]{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,var(--photo-size)),1fr));grid-auto-rows:4px;grid-auto-flow:row dense;gap:0 16px;align-items:start}.image-shelf--photo .image-card__info{min-height:65px}.shelf-group{min-width:0}.shelf-quick-read{position:absolute;top:8px;right:8px;z-index:2;display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border-radius:999px;background:var(--media-scrim);color:var(--media-ink);font-size:11px;font-weight:500;opacity:0;transform:translateY(-2px);transition:opacity var(--t-fast) ease,transform var(--t-fast) ease,background var(--t-fast) ease}.image-card:hover .shelf-quick-read,.shelf-quick-read:focus-visible{opacity:1;transform:none}.shelf-quick-read:hover{background:var(--accent);color:#fff}.image-shelf--list .shelf-quick-read{top:50%;right:14px;transform:translateY(-50%)}.image-shelf--list .image-card:hover .shelf-quick-read,.image-shelf--list .shelf-quick-read:focus-visible{transform:translateY(-50%)}</style>
