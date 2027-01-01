<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  BookOpen,
  Images,
  Search,
  FolderOpen,
  Plus,
  LayoutGrid,
  List,
  Heart,
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  Folder,
  Sparkles,
  History,
  Table2,
  X
} from 'lucide-vue-next'
import { useImageStore } from '@/stores/image'
import { useSettingsStore } from '@/stores/settings'
import { rememberScroll, recallScroll } from '@/composables/useModules'
import ImageShelf from '@/components/image/ImageShelf.vue'
import PhotoGallery from '@/components/image/PhotoGallery.vue'
import ImageGroupDialog from '@/components/image/ImageGroupDialog.vue'
import ImageTagManagerDialog from '@/components/image/ImageTagManagerDialog.vue'
import LibraryTableView from '@/components/library/LibraryTableView.vue'
import LibraryToolbarMenu from '@/components/library/LibraryToolbarMenu.vue'
import { imageTableColumns } from '@/components/library/library-table-columns'
import SidebarMotto from '@/components/library/SidebarMotto.vue'
import { usePhotoView } from '@/composables/usePhotoView'
import ImageCollectionDialog from '@/components/image/ImageCollectionDialog.vue'
import { useLibraryView } from '@/composables/useLibraryView'
import ImageImportDialog from '@/components/image/ImageImportDialog.vue'
import { useFileDrop } from '@/composables/useFileDrop'
import DropZoneOverlay from '@/components/ui/DropZoneOverlay.vue'
import { useComicIngest } from '@/composables/useComicIngest'
import { useImageDownloads } from '@/composables/useImageDownloads'
import '@/components/image/image.css'
import type { ImageItem, ImageType } from '@/types/image'

const store = useImageStore()
const settingsStore = useSettingsStore()
const router = useRouter()
const importer = ref(false)
const groupManagerOpen = ref(false)
const tagManagerOpen = ref(false)
const groupsCollapsed = ref(false)
const tagsCollapsed = ref(false)
const showAllTags = ref(false)
const historyMode = ref(false)
const droppedImagePaths = ref<string[]>([])
const { dragging: dropActive, dropHandlers } = useFileDrop(
  paths => {
    if (!paths.length) return
    droppedImagePaths.value = paths
    importer.value = true
  },
  { disabled: () => importer.value }
)
const comicIngest = useComicIngest()
const picaDownloads = useImageDownloads()
const autoBulk = ref(false)
const activeComicJobs = computed(() => comicIngest.active.value.length + picaDownloads.active.value.length)
const { grouping, cardSize, layout, tableDensity, tableHiddenColumns, tableSort } = useLibraryView('image')
const imageCols = computed(() =>
  imageTableColumns(Object.fromEntries(store.groups.map((g) => [g.id, g.name])))
)
const photoView = usePhotoView(computed(() => store.query.type))
const hiddenImageTypes = computed<ImageType[]>(() =>
  settingsStore.settings.hide_hentai ? (settingsStore.settings.privacy_rules?.image_types ?? []) : []
)
const hiddenImageGroupIds = computed(() =>
  new Set(settingsStore.settings.hide_hentai ? (settingsStore.settings.privacy_rules?.image_group_ids ?? []) : [])
)
const visibleImageTypes = computed<ImageType[]>(() =>
  (['photo', 'misc', 'comic'] as const).filter((t) => !hiddenImageTypes.value.includes(t))
)
watch(visibleImageTypes, (list) => {
  if (list.length && (!store.query.type || !list.includes(store.query.type))) {
    changeType(list[0])
  }
}, { immediate: true })
const activeGroups = computed(() =>
  store.groups.filter(g => g.type === store.query.type && !g.hidden && !hiddenImageGroupIds.value.has(g.id))
)
const manageAlbums = ref(false)
const categoryPhotos = computed(() => store.query.type === 'photo' && !!(store.query.groupId || store.query.uncategorized))
const galleryView = computed(() =>
  categoryPhotos.value && !manageAlbums.value
    ? { ...photoView.value, display: 'single' as const, ...(store.shown.length === 1 ? { grouping: 'none' as const } : {}) }
    : photoView.value
)
watch(
  () => [store.query.type, store.query.groupId, store.query.uncategorized],
  () => {
    manageAlbums.value = false
  }
)
watch(activeGroups, list => {
  if (store.query.groupId && !list.some(g => g.id === store.query.groupId)) {
    store.query.groupId = undefined
  }
})
function manage(withBulk = false) {
  manageAlbums.value = true
  photoView.value.display = 'albums'
  if (withBulk) autoBulk.value = true
}
const effectiveGrouping = computed({
  get: () => (store.query.type === 'comic' ? grouping.value : photoView.value.grouping),
  set: value => {
    if (store.query.type === 'comic') grouping.value = value
    else photoView.value.grouping = value
  }
})
const collection = ref('')
const search = ref<HTMLInputElement>()
const scroll = ref<HTMLElement>()

const typeCounts = computed(() => {
  const counts: Record<ImageType, number> = { photo: 0, misc: 0, comic: 0 }
  for (const i of store.items) counts[i.type] = (counts[i.type] || 0) + 1
  return counts
})
const scopedAllItems = computed(() => store.items.filter(i => i.type === store.query.type))
const groupCounts = computed(() => {
  const map = new Map<string, number>()
  let uncategorized = 0
  for (const i of scopedAllItems.value) {
    if (!i.groupId) uncategorized++
    else map.set(i.groupId, (map.get(i.groupId) || 0) + 1)
  }
  return { map, uncategorized, total: scopedAllItems.value.length }
})
const tagEntries = computed(() => {
  const map = new Map<string, number>()
  for (const i of scopedAllItems.value) {
    for (const t of i.tags) map.set(t, (map.get(t) || 0) + 1)
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
})
const TAG_CAP = 24
const visibleTagEntries = computed(() => (showAllTags.value ? tagEntries.value : tagEntries.value.slice(0, TAG_CAP)))
const favoriteCount = computed(() => scopedAllItems.value.filter(i => i.favorite).length)
const directories = computed(() => [...new Set(scopedAllItems.value.map(i => i.sourceDir).filter(Boolean))])
const historyItems = computed(() =>
  scopedAllItems.value
    .filter(i => i.progress && i.progress.updatedAt > 0)
    .sort((a, b) => (b.progress?.updatedAt || 0) - (a.progress?.updatedAt || 0))
)
const displayedItems = computed(() => (historyMode.value ? historyItems.value : store.shown))

const title = computed(() =>
  historyMode.value
    ? store.query.type === 'comic'
      ? tr('最近阅读')
      : tr('最近浏览')
    : categoryPhotos.value
      ? activeGroups.value.find(g => g.id === store.query.groupId)?.name || tr('未分类照片')
      : store.query.type === 'photo'
        ? tr('我的照片')
        : store.query.type === 'misc'
          ? tr('我的杂图')
          : tr('漫画书架')
)
const atHome = computed(() => {
  const q = store.query
  return !historyMode.value && !q.search?.trim() && !q.groupId && !q.uncategorized && !q.tag && !q.sourceDir && !q.favorite && q.read === undefined && !q.publication
})
function changeType(type: ImageType) {
  historyMode.value = false
  showAllTags.value = false
  const curSort = store.query.sort
  const nextSort =
    (type === 'comic' && (curSort === 'taken' || curSort === 'taken-asc')) || (type !== 'comic' && curSort === 'read')
      ? 'updated'
      : curSort
  store.query = { type, sort: nextSort }
  if (scroll.value) scroll.value.scrollTop = 0
}
function selectGroup(groupId?: string, uncategorized = false) {
  historyMode.value = false
  store.query.groupId = groupId
  store.query.uncategorized = uncategorized
}
function open(item: ImageItem, read = false) {
  void router.push({ name: 'image-detail', params: { id: item.id }, query: read ? { read: '1' } : {} })
}
function clearFilters() {
  historyMode.value = false
  store.query = { type: store.query.type, sort: store.query.sort }
}
function toggleFavoriteQuick() {
  const next = !store.query.favorite || historyMode.value
  historyMode.value = false
  store.query = { type: store.query.type, sort: store.query.sort, ...(next ? { favorite: true } : {}) }
}
function toggleHistoryQuick() {
  const next = !historyMode.value
  if (next) store.query = { type: store.query.type, sort: store.query.sort }
  historyMode.value = next
}
onMounted(async () => {
  await store.refresh()
  await nextTick()
  if (scroll.value) scroll.value.scrollTop = recallScroll('image')
})
onUnmounted(() => {
  if (scroll.value) rememberScroll('image', scroll.value.scrollTop)
})
</script>

<template>
  <div class="im-page image-home" v-on="dropHandlers">
    <DropZoneOverlay
      :active="dropActive"
      :title="$t('松开以预览导入{p0}', { p0: store.query.type === 'comic' ? $t('漫画') : store.query.type === 'misc' ? $t('杂图') : $t('相册') })"
      :hint="$t('支持拖入作品文件夹或 ZIP／漫画压缩包，预览无误后确认入库')"
    />
    <aside class="image-sidebar image-types">
      <div class="image-sidebar__scroll">
      <div class="sidebar-cta">
        <button type="button" class="sidebar-cta__primary" @click="importer = true">
          <FolderOpen :size="15" />{{ $t('导入目录') }}
        </button>
      </div>

      <nav class="type-grid" :aria-label="$t('图片分类')">
        <button v-if="!hiddenImageTypes.includes('photo')" type="button" class="type-card" :aria-label="$t('照片')" :class="{ on: store.query.type === 'photo' }" @click="changeType('photo')">
          <Images :size="16" />
          <span>{{ $t('照片') }}</span>
          <small aria-hidden="true">{{ typeCounts.photo }}</small>
        </button>
        <button v-if="!hiddenImageTypes.includes('misc')" type="button" class="type-card" :aria-label="$t('杂图')" :class="{ on: store.query.type === 'misc' }" @click="changeType('misc')">
          <Sparkles :size="16" />
          <span>{{ $t('杂图') }}</span>
          <small aria-hidden="true">{{ typeCounts.misc }}</small>
        </button>
        <button v-if="!hiddenImageTypes.includes('comic')" type="button" class="type-card" :aria-label="$t('漫画')" :class="{ on: store.query.type === 'comic' }" @click="changeType('comic')">
          <BookOpen :size="16" />
          <span>{{ $t('漫画') }}</span>
          <small aria-hidden="true">{{ typeCounts.comic }}</small>
        </button>
      </nav>

      <div class="sidebar-quick">
        <button
          type="button"
          class="quick-item"
          :class="{ selected: atHome }"
          @click="clearFilters"
        >
          <Images :size="14" />
          <span>{{ $t('全部{p0}', { p0: store.query.type === 'comic' ? $t('漫画') : store.query.type === 'misc' ? $t('杂图') : $t('照片') }) }}</span>
          <small>{{ groupCounts.total }}</small>
        </button>
        <button
          type="button"
          class="quick-item"
          :class="{ selected: Boolean(store.query.favorite) && !historyMode }"
          @click="toggleFavoriteQuick"
        >
          <Heart :size="14" />
          <span>{{ $t('已收藏') }}</span>
          <small>{{ favoriteCount }}</small>
        </button>
        <button
          type="button"
          class="quick-item"
          :class="{ selected: historyMode }"
          @click="toggleHistoryQuick"
        >
          <History :size="14" />
          <span>{{ store.query.type === 'comic' ? $t('最近阅读') : $t('最近浏览') }}</span>
          <small>{{ historyItems.length }}</small>
        </button>
      </div>

      <section class="sidebar-section">
        <header class="sidebar-section__head">
          <button type="button" class="sidebar-section__toggle" @click="groupsCollapsed = !groupsCollapsed">
            <ChevronRight v-if="groupsCollapsed" :size="13" />
            <ChevronDown v-else :size="13" />
            <span>{{ $t('分类') }}</span>
          </button>
          <button type="button" class="sidebar-section__action" @click="groupManagerOpen = true">{{ $t('管理') }}</button>
        </header>
        <div v-show="!groupsCollapsed" class="group-list">
          <button
            type="button"
            class="group-item"
            :class="{ selected: !historyMode && store.query.uncategorized }"
            @click="selectGroup(undefined, true)"
          >
            <Folder :size="13" />
            <span>{{ $t('未分类') }}</span>
            <small>{{ groupCounts.uncategorized }}</small>
          </button>
          <button
            v-for="group in activeGroups"
            :key="group.id"
            type="button"
            class="group-item"
            :class="{ selected: !historyMode && store.query.groupId === group.id }"
            @click="selectGroup(group.id, false)"
          >
            <Folder :size="13" />
            <span>{{ group.name }}</span>
            <small>{{ groupCounts.map.get(group.id) || 0 }}</small>
          </button>
        </div>
      </section>

      <section v-if="store.query.type === 'comic' || directories.length" class="sidebar-section">
        <label v-if="store.query.type === 'comic'" class="im-field sidebar-select">
          <span>{{ $t('阅读状态') }}</span>
          <select v-model="store.query.read" :aria-label="$t('筛选已读状态')" @change="historyMode = false">
            <option :value="undefined">{{ $t('全部阅读状态') }}</option>
            <option value="reading">{{ $t('在读') }}</option>
            <option :value="true">{{ $t('已读') }}</option>
            <option :value="false">{{ $t('未读') }}</option>
          </select>
        </label>
        <label v-if="store.query.type !== 'comic' && directories.length" class="im-field sidebar-select">
          <span>{{ $t('来源目录') }}</span>
          <select v-model="store.query.sourceDir" :aria-label="$t('相册来源目录')" @change="historyMode = false">
            <option :value="undefined">{{ $t('全部目录') }}</option>
            <option v-for="dir in directories" :key="dir" :value="dir">{{ dir.split(/[\\/]/).at(-1) }}</option>
          </select>
        </label>
      </section>

      <section v-if="tagEntries.length || store.query.type === 'comic'" class="sidebar-section">
        <header class="sidebar-section__head">
          <button type="button" class="sidebar-section__toggle" @click="tagsCollapsed = !tagsCollapsed">
            <ChevronRight v-if="tagsCollapsed" :size="13" />
            <ChevronDown v-else :size="13" />
            <span>{{ $t('标签') }}</span>
            <small v-if="tagEntries.length" class="sidebar-section__count">{{ tagEntries.length }}</small>
          </button>
          <button type="button" class="sidebar-section__action" @click="tagManagerOpen = true">{{ $t('管理') }}</button>
        </header>
        <div v-if="tagEntries.length" v-show="!tagsCollapsed" class="tag-pills">
          <button
            v-for="[tag, count] in visibleTagEntries"
            :key="tag"
            type="button"
            class="tag-pill"
            :class="{ selected: !historyMode && store.query.tag === tag }"
            @click="historyMode = false; store.query.tag = store.query.tag === tag ? undefined : tag"
          >
            # {{ tag }}<small>{{ count }}</small>
          </button>
          <button
            v-if="tagEntries.length > TAG_CAP"
            type="button"
            class="tag-pill tag-pill--more"
            @click="showAllTags = !showAllTags"
          >
            {{ showAllTags ? $t('收起标签') : $t('展开其余 {p0} 个…', { p0: tagEntries.length - TAG_CAP }) }}
          </button>
        </div>
      </section>
      </div>

      <SidebarMotto module="image" class="image-sidebar__motto" />
    </aside>

    <main ref="scroll" class="image-content">
      <header class="image-toolbar">
        <h1>{{ title }}</h1>
        <label class="image-search">
          <Search :size="18" />
          <input
            ref="search"
            v-model="store.query.search"
            :placeholder="$t('搜索名称、说明或标签…')"
            :aria-label="$t('搜索图片库')"
            @input="historyMode = false"
            @keydown.esc="store.query.search ? (store.query.search = '') : ($event.target as HTMLInputElement).blur()"
          />
          <button
            v-if="store.query.search"
            type="button"
            class="image-search__clear"
            :aria-label="$t('清空搜索')"
            @click="store.query.search = ''; search?.focus()"
          >
            <X :size="14" />
          </button>
          <kbd v-else>Ctrl K</kbd>
        </label>
        <label v-if="!historyMode" class="image-sort">
          <ArrowUpDown :size="15" />
          <select v-model="store.query.sort" :aria-label="$t('图片排序')">
            <option value="updated">{{ $t('最近更新') }}</option>
            <option value="name">{{ $t('名称排序') }}</option>
            <option v-if="store.query.type === 'comic'" value="read">{{ $t('最近阅读') }}</option>
            <template v-else>
              <option value="taken">{{ $t('拍摄时间（新→旧）') }}</option>
              <option value="taken-asc">{{ $t('拍摄时间（旧→新）') }}</option>
            </template>
          </select>
        </label>
        <button
          v-if="store.query.type === 'comic' && comicIngest.visible.value"
          type="button"
          class="toolbar-online-btn"
          @click="comicIngest.show()"
        >
          <Plus :size="15" />{{ $t('在线漫画') }}
          <em v-if="activeComicJobs" aria-hidden="true">{{ activeComicJobs }}</em>
        </button>
        <LibraryToolbarMenu v-if="!historyMode" :label="$t('视图')">
          <template v-if="store.query.type === 'comic'">
            <label class="view-pop-field">
              <span>{{ $t('分组') }}</span>
              <select v-model="effectiveGrouping" :aria-label="$t('图片分组')">
                <option value="none">{{ $t('不分组') }}</option>
                <option value="category">{{ $t('按分类分组') }}</option>
                <option value="directory">{{ $t('按文件夹分组') }}</option>
              </select>
            </label>
            <div class="view-pop-modes">
              <button type="button" class="btn btn--subtle" :aria-pressed="layout === 'grid'" @click="layout = 'grid'">
                <LayoutGrid :size="15" />{{ $t('网格视图') }}
              </button>
              <button type="button" class="btn btn--subtle" :aria-pressed="layout === 'list'" @click="layout = 'list'">
                <List :size="15" />{{ $t('列表视图') }}
              </button>
              <button type="button" class="btn btn--subtle" :aria-pressed="layout === 'table'" @click="layout = 'table'">
                <Table2 :size="15" />{{ $t('表格视图') }}
              </button>
            </div>
            <label class="view-pop-field">
              <span>{{ $t('卡片大小') }}</span>
              <input v-model.number="cardSize" type="range" min="110" max="260" step="10" :aria-label="$t('图片卡片大小')" />
            </label>
          </template>
          <template v-else>
            <label v-if="!(categoryPhotos && !manageAlbums)" class="view-pop-field">
              <span>{{ $t('展示') }}</span>
              <select v-model="photoView.display" :aria-label="$t('图片展示方式')">
                <option value="albums">{{ $t('按组合') }}</option>
                <option value="single">{{ $t('单张图片') }}</option>
              </select>
            </label>
            <label class="view-pop-field">
              <span>{{ $t('视图') }}</span>
              <select v-model="photoView.layout" :aria-label="$t('照片视图')">
                <option value="horizontal">{{ $t('横向') }}</option>
                <option value="vertical">{{ $t('竖向') }}</option>
                <option value="adaptive">{{ $t('自适配 · 瀑布流') }}</option>
              </select>
            </label>
            <label v-if="!(categoryPhotos && !manageAlbums && store.shown.length === 1)" class="view-pop-field">
              <span>{{ $t('分组') }}</span>
              <select v-model="photoView.grouping" :aria-label="$t('照片分组')">
                <option value="directory">{{ $t('按文件夹') }}</option>
                <option value="category">{{ $t('按分类') }}</option>
                <option value="none">{{ $t('不分组') }}</option>
              </select>
            </label>
            <label class="view-pop-field">
              <span>{{ $t('大小') }}</span>
              <input v-model.number="photoView.cardSize" type="range" min="140" max="320" step="20" :aria-label="$t('照片卡片大小')" />
            </label>
            <button type="button" class="btn btn--subtle" :aria-pressed="layout === 'table'" @click="layout = layout === 'table' ? 'grid' : 'table'">
              <Table2 :size="15" />{{ layout === 'table' ? $t('返回画廊视图') : $t('表格视图') }}
            </button>
          </template>
        </LibraryToolbarMenu>
      </header>

      <p v-if="store.error" class="im-error" role="alert">
        {{ $systemMessage(store.error) }} <button @click="store.refresh()">{{ $t('重试') }}</button>
      </p>

      <section>
        <div v-if="!store.items.length && store.loading" class="im-empty">{{ $t('正在载入图片库…') }}</div>
        <div v-else-if="!displayedItems.length" class="im-empty">
          <BookOpen v-if="store.query.type === 'comic'" :size="48" />
          <Images v-else :size="48" />
          <h2>
            {{
              historyMode
                ? store.query.type === 'comic'
                  ? $t('暂无最近阅读记录')
                  : $t('暂无最近浏览记录')
                : store.items.some(i => i.type === store.query.type)
                  ? $t('没有符合条件的内容')
                  : $t('从一个本地文件夹开始')
            }}
          </h2>
          <p>
            {{
              historyMode
                ? store.query.type === 'comic'
                  ? $t('在漫画书架中打开任意作品阅读后，这里会按时间顺序记录你的阅读足迹。')
                  : $t('打开任意相册或图片集浏览后，这里会按时间顺序记录你的浏览足迹。')
                : atHome
                  ? $t('照片按相册归档，漫画按作品阅读。导入后，断网也能随时打开。')
                  : $t('试试清空筛选，查看当前库中已收录的内容。')
            }}
          </p>
          <button v-if="!atHome" class="im-button" @click="clearFilters">
            {{ historyMode ? (store.query.type === 'comic' ? $t('返回漫画书架') : $t('返回列表')) : $t('清空筛选') }}
          </button>
          <button v-else class="im-button im-primary" @click="importer = true">
            <FolderOpen :size="18" />{{ $t('导入{p0}', { p0: store.query.type === 'comic' ? $t('漫画') : store.query.type === 'misc' ? $t('杂图') : $t('相册') }) }}
          </button>
        </div>
        <LibraryTableView
          v-else-if="!historyMode && layout === 'table'"
          v-model:density="tableDensity"
          v-model:hidden-columns="tableHiddenColumns"
          v-model:sort="tableSort"
          :items="displayedItems"
          :columns="imageCols"
          :caption="$t('图片表格视图')"
          @row-click="(row) => open(row)"
        />
        <PhotoGallery
          v-else-if="store.query.type !== 'comic' && !historyMode && galleryView.display === 'single'"
          :items="displayedItems"
          :groups="activeGroups"
          :view="galleryView"
          :sort="store.query.sort"
          :query-key="JSON.stringify(store.query)"
          @manage="manage()"
          @bulk="manage(true)"
        />
        <ImageShelf
          v-else
          :pending="store.loading || !!store.error"
          :auto-select="autoBulk"
          v-model:page="store.shelfPage"
          :items="displayedItems"
          :groups="activeGroups"
          :type="store.query.type || 'photo'"
          :layout="store.query.type === 'comic' ? (layout === 'list' ? 'list' : 'grid') : photoView.layout"
          :query-key="JSON.stringify(store.query) + ':' + historyMode"
          :grouping="historyMode ? 'none' : effectiveGrouping"
          :card-size="store.query.type === 'comic' ? cardSize : photoView.cardSize"
          :roots="directories"
          @auto-select-consumed="autoBulk = false"
          @collection="collection = $event"
          @open="open"
        />
      </section>
    </main>

    <ImageImportDialog
      v-if="importer"
      :type="store.query.type || 'photo'"
      :initial-paths="droppedImagePaths"
      @close="importer = false; droppedImagePaths = []"
    />
    <ImageGroupDialog
      v-if="groupManagerOpen"
      :type="store.query.type || 'photo'"
      @close="groupManagerOpen = false"
    />
    <ImageTagManagerDialog
      v-if="tagManagerOpen"
      :type="store.query.type || 'photo'"
      @close="tagManagerOpen = false"
    />
    <ImageCollectionDialog
      v-if="collection"
      :id="collection"
      @close="collection = ''"
      @open="collection = ''; open($event)"
    />
  </div>
</template>

<style scoped>
.image-home{display:flex;overflow:hidden}
.image-sidebar{width:var(--sidebar-w);flex:none;background:var(--bg-side);border-right:1px solid var(--divider);display:flex;flex-direction:column;overflow:hidden}
.image-sidebar__scroll{flex:1;min-height:0;padding:14px 12px 18px;display:flex;flex-direction:column;gap:14px;overflow-y:auto;scrollbar-gutter:stable}
.image-sidebar__motto{flex:none}
.sidebar-cta{display:flex;flex-direction:column;gap:7px}
.sidebar-cta__primary{display:flex;align-items:center;justify-content:center;gap:7px;width:100%;padding:9px 12px;border-radius:8px;border:1px solid color-mix(in srgb,var(--accent) 55%,transparent);background:color-mix(in srgb,var(--accent) 16%,var(--bg-card));color:var(--accent-ink,var(--accent));font-size:13.5px;font-weight:600;cursor:pointer;transition:background var(--t-fast),border-color var(--t-fast)}
.sidebar-cta__primary:hover{background:color-mix(in srgb,var(--accent) 24%,var(--bg-card));border-color:var(--accent)}
.sidebar-cta__row{display:grid;grid-template-columns:repeat(auto-fit,minmax(0,1fr));gap:6px}
.sidebar-cta__btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:7px 8px;border-radius:7px;border:1px solid var(--divider);background:var(--bg-card);color:var(--text-main);font-size:12px;cursor:pointer;transition:background var(--t-fast),border-color var(--t-fast)}
.sidebar-cta__btn:hover{border-color:var(--accent);background:var(--hover-surface)}
.sidebar-cta__btn em{font-style:normal;padding:0 5px;border-radius:999px;background:var(--accent);color:var(--media-ink);font-size:10.5px;font-weight:600}
.type-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
.type-card{display:flex;flex-direction:column;align-items:center;gap:3px;padding:8px 4px;border-radius:8px;border:1px solid var(--divider);background:var(--bg-card);color:var(--text-sub);font-size:12px;cursor:pointer;transition:background var(--t-fast),border-color var(--t-fast),color var(--t-fast)}
.type-card small{font-size:10.5px;color:var(--text-faint);font-variant-numeric:tabular-nums}
.type-card:hover{color:var(--text-main);background:var(--hover-surface)}
.type-card.on{border-color:var(--accent);background:var(--active-surface);color:var(--accent-ink,var(--accent));font-weight:600}
.type-card.on small{color:var(--accent-ink,var(--accent))}
.sidebar-quick{display:flex;flex-direction:column;gap:2px}
.quick-item,.group-item{display:flex;align-items:center;gap:8px;width:100%;padding:6px 9px;border:0;border-radius:6px;background:transparent;color:var(--text-sub);font-size:12.5px;text-align:left;cursor:pointer;transition:background var(--t-fast),color var(--t-fast)}
.quick-item span,.group-item span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.quick-item small,.group-item small{font-size:11px;color:var(--text-faint);font-variant-numeric:tabular-nums}
.quick-item:hover,.group-item:hover{background:var(--hover-surface);color:var(--text-main)}
.quick-item.selected,.group-item.selected{background:var(--active-surface);color:var(--accent-ink,var(--accent));font-weight:500}
.quick-item.selected small,.group-item.selected small{color:var(--accent-ink,var(--accent))}
.sidebar-section{border-top:1px solid var(--divider);padding-top:10px;display:flex;flex-direction:column;gap:6px}
.sidebar-section__head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:0 4px}
.sidebar-section__toggle{display:inline-flex;align-items:center;gap:4px;border:0;background:transparent;color:var(--text-faint);font-size:11.5px;font-weight:600;cursor:pointer;padding:2px 0}
.sidebar-section__toggle:hover{color:var(--text-main)}
.sidebar-section__action{border:0;background:transparent;color:var(--text-sub);font-size:11.5px;cursor:pointer;padding:2px 6px;border-radius:4px}
.sidebar-section__action:hover{color:var(--accent-ink,var(--accent));background:var(--hover-surface)}
.sidebar-section__count{font-size:11px;color:var(--text-faint)}
.group-list{display:flex;flex-direction:column;gap:2px}
.sidebar-select{margin:0;display:flex;flex-direction:column;gap:5px;font-size:11.5px;color:var(--text-faint)}
.sidebar-select select{width:100%;padding:6px 8px;border:1px solid var(--divider);border-radius:6px;background:var(--bg-card);color:var(--text-main);font-size:12px}
.tag-pills{display:flex;flex-wrap:wrap;gap:5px}
.tag-pill{display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:999px;border:1px solid var(--divider);background:var(--bg-card);color:var(--text-sub);font-size:11.5px;cursor:pointer;max-width:100%;transition:background var(--t-fast),border-color var(--t-fast),color var(--t-fast)}
.tag-pill small{font-size:10px;color:var(--text-faint)}
.tag-pill:hover{border-color:var(--accent);color:var(--text-main)}
.tag-pill.selected{border-color:var(--accent);background:var(--active-surface);color:var(--accent-ink,var(--accent));font-weight:500}
.tag-pill--more{border-style:dashed;color:var(--accent-ink,var(--accent))}
.toolbar-online-btn{display:inline-flex;align-items:center;gap:5px;height:34px;padding:0 12px;border-radius:var(--radius-btn);border:1px solid color-mix(in srgb,var(--accent) 55%,transparent);background:color-mix(in srgb,var(--accent) 16%,var(--bg-card));color:var(--accent-ink,var(--accent));font-size:13px;font-weight:500;white-space:nowrap;transition:background var(--t-fast),border-color var(--t-fast)}
.toolbar-online-btn:hover{background:color-mix(in srgb,var(--accent) 24%,var(--bg-card));border-color:var(--accent)}
.toolbar-online-btn em{font-style:normal;padding:0 5px;border-radius:999px;background:var(--accent);color:var(--media-ink);font-size:10.5px;font-weight:600}
.view-pop-field{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 8px;font-size:12px;color:var(--text-sub)}
.view-pop-field select{min-width:130px;padding:4px 7px;border-radius:6px;border:1px solid var(--divider);background:var(--bg-input);color:var(--text-main);font-size:12px}
.view-pop-field input[type='range']{width:110px;accent-color:var(--accent)}
.view-pop-modes{display:flex;gap:6px;padding:4px 6px}
.view-pop-modes .btn{flex:1;justify-content:center}
.view-pop-modes .btn[aria-pressed='true']{background:var(--active-surface);color:var(--accent-ink,var(--accent))}
.image-content{flex:1;min-width:0;overflow:auto;padding:22px 26px 45px}
.image-toolbar{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin-bottom:18px}
.image-toolbar>select{background:var(--bg-card)}
.image-toolbar h1{font-size:26px;letter-spacing:0.5px;margin:0 auto 0 0;font-weight:600;white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis;max-width:45%}
.image-search{display:flex;gap:8px;align-items:center;background:var(--bg-card);border:1px solid var(--divider);border-radius:7px;padding:0 12px;flex:1;min-width:180px;max-width:420px;color:var(--text-sub);transition:border-color var(--t-fast) ease}
.image-search:focus-within{border-color:var(--accent)}
.image-search input{border:0;background:transparent;padding:9px 0;width:100%;outline:none;text-overflow:ellipsis}
.image-search__clear{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:999px;color:var(--text-sub);flex:none}
.image-search__clear:hover{background:var(--hover-surface);color:var(--text-main)}
.image-search kbd{white-space:nowrap;font-size:11px;color:var(--text-faint)}
.image-sort{display:flex;align-items:center;gap:5px;color:var(--text-sub)}
.image-sort select{border:0;background:transparent;padding:8px 0;max-width:170px}
h2{font-size:18px;font-weight:600;margin:0 0 16px}
@media(max-width:1100px){.image-content{padding:18px}.image-toolbar h1{font-size:22px}.image-search{order:2;max-width:none;flex-basis:50%}}
</style>
