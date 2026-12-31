<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ChevronDown, Clapperboard, Clock, Folder, FolderPlus, ListMusic, Search, Smartphone } from 'lucide-vue-next'
import LibrarySidebar from '@/components/library/LibrarySidebar.vue'
import SidebarMotto from '@/components/library/SidebarMotto.vue'
import { categoryIcon } from '@/stores/categories'
import { useVideoTypes } from '@/composables/useVideoTypes'
import { useVideoStore } from '@/stores/video'
const { types } = useVideoTypes()
const props = withDefaults(
  defineProps<{
    privateHidden?: boolean
    pendingCount?: number
    importing?: boolean
    historyActive?: boolean
  }>(),
  { privateHidden: false, pendingCount: 0, importing: false, historyActive: false }
)
const emit = defineEmits<{ discover: []; import: []; mobile: []; history: []; 'exit-history': [] }>()
const store = useVideoStore(), router = useRouter()
const groupsOpen = ref(true)
const category = computed(() => store.selection.kind === 'category' ? store.selection.value : 'category' in store.selection ? store.selection.category : undefined)
const groups = computed(() => store.counts.scoped_collections || [])
const tags = computed(() => store.counts.scoped_tags || [])
const scope = computed(() => ({ ...(category.value ? { category: category.value } : {}), ...(store.inAudioScope ? { type: 'audio' as const } : store.inHentaiScope ? { type: 'hentai' as const } : {}) }))
function selectAll() {
  emit('exit-history')
  store.select({ kind: 'group', value: 'all' })
}
function selectCategory(name: string) {
  emit('exit-history')
  store.select({ kind: 'category', value: name })
}
function selectGroup(name: string) {
  emit('exit-history')
  store.select({ kind: 'collection', value: name, ...scope.value })
}
function selectTag(name: string) {
  emit('exit-history')
  store.toggleTag(name)
}
</script>
<template>
<LibrarySidebar class="video-sidebar" :aria-label="$t('影视类型与分组')" :all-label="$t('全部影视')" :all-icon="Clapperboard" :all-count="store.counts.all" :active-key="props.historyActive ? '' : store.activeKey" :categories="[]" :show-categories="false" :tags="tags" :active-tag="props.historyActive ? '' : store.tag" tag-expanded-aria @all="selectAll" @tag="selectTag">
<template #header>
<div class="video-sidebar__top">
  <button
    type="button"
    class="video-sidebar__discover"
    :title="store.inAudioScope ? $t('在线搜索与收藏音乐') : $t('从订阅源和网页浏览、收藏或下载视频')"
    @click="emit('discover')"
  >
    <Search :size="15" />
    <span>{{ store.inAudioScope ? $t('找音乐') : $t('找视频') }}</span>
  </button>
  <div class="video-sidebar__quick" :class="{ 'video-sidebar__quick--single': store.inAudioScope }">
    <button
      type="button"
      class="video-sidebar__quick-btn"
      :disabled="importing"
      :title="store.inAudioScope ? $t('导入本地音频目录或文件') : $t('导入本地视频目录、文件或资源包')"
      @click="emit('import')"
    >
      <FolderPlus :size="14" />
      <span>{{ store.inAudioScope ? $t('导入音频') : $t('导入') }}</span>
      <span v-if="pendingCount" class="video-sidebar__badge">{{ pendingCount }}</span>
    </button>
    <button
      v-if="!store.inAudioScope"
      type="button"
      class="video-sidebar__quick-btn"
      :title="$t('开启局域网手机同看，扫码在手机上直接看库里视频')"
      @click="emit('mobile')"
    >
      <Smartphone :size="14" />
      <span>{{ $t('手机同看') }}</span>
    </button>
  </div>
</div>
</template>
<template #after-all>
  <button
    type="button"
    class="row"
    :class="{ 'row--active': props.historyActive }"
    :title="$t('查看最近观看记录与找视频在线点播历史')"
    @click="emit('history')"
  >
    <Clock :size="15" />
    <span class="row__label">{{ $t('观看历史') }}</span>
  </button>

  <p class="sidebar__title">
    <span>{{ $t('类型') }}</span>
    <button type="button" :aria-label="$t('管理影视类型')" @click="router.push({ name: 'settings', query: { module: 'video', tab: 'categories' } })">{{ $t('管理') }}</button>
  </p>
  <div class="video-sidebar__types">
    <button
      v-for="row in store.counts.categories"
      :key="row.name"
      v-show="row.name !== '里番' || !privateHidden"
      type="button"
      class="type-tile"
      :class="{ 'type-tile--active': !props.historyActive && category === row.name, 'type-tile--empty': !row.count }"
      :title="`${row.name} (${row.count})`"
      @click="selectCategory(row.name)"
    >
      <component :is="categoryIcon(types.find(t => t.name === row.name)?.icon)" :size="14" class="type-tile__icon" />
      <span class="type-tile__label">{{ row.name }}</span>
      <span class="type-tile__count">{{ row.count }}</span>
    </button>
  </div>
</template>
<template #before-tags>
  <template v-if="groups.length">
    <button type="button" class="sidebar__title sidebar__title--btn" :aria-expanded="groupsOpen" @click="groupsOpen = !groupsOpen">
      <span>{{ store.inAudioScope ? $t('歌单') : store.inHentaiScope ? $t('里番分组') : $t('分组') }}</span>
      <ChevronDown :size="13" :class="['chev', { 'chev--open': groupsOpen }]" />
    </button>
    <div v-show="groupsOpen" class="video-sidebar__groups">
      <button
        v-for="row in groups"
        :key="row.name"
        type="button"
        class="row row--nested"
        :class="{ 'row--active': !props.historyActive && store.selection.kind === 'collection' && store.selection.value === row.name }"
        @click="selectGroup(row.name)"
      >
        <ListMusic v-if="store.inAudioScope" :size="14" />
        <Folder v-else :size="14" />
        <span class="row__label">{{ row.name || $t('未分组') }}</span>
        <span class="row__count">{{ row.count }}</span>
      </button>
    </div>
  </template>
</template>
<template #footer>
  <SidebarMotto module="video" />
</template>
</LibrarySidebar>
</template>
<style scoped>
.video-sidebar{width:var(--sidebar-w);--library-title-spacing:0;--library-row-height:auto;--library-row-min-height:30px;--library-row-padding:5px;--library-label-wrap:normal;--library-label-overflow:anywhere;--library-active-color:var(--accent-ink)}
.video-sidebar :deep(button:focus-visible){outline:2px solid var(--accent);outline-offset:2px}
.video-sidebar :deep(.sidebar__title button){font-size:11px;color:var(--text-sub)}
.video-sidebar__top{display:flex;flex-direction:column;gap:6px;padding:12px 10px 10px;border-bottom:1px solid var(--divider)}
.video-sidebar__discover{display:flex;align-items:center;justify-content:center;gap:7px;width:100%;height:34px;padding:0 10px;border-radius:var(--radius-btn);background:var(--active-surface);border:1px solid color-mix(in srgb,var(--accent) 32%,transparent);color:var(--accent-ink);font-size:var(--fs-body);font-weight:500;transition:background var(--t-fast) ease,border-color var(--t-fast) ease,color var(--t-fast) ease}
.video-sidebar__discover:hover{background:color-mix(in srgb,var(--accent) 24%,transparent);border-color:color-mix(in srgb,var(--accent) 52%,transparent);color:var(--text-main)}
.video-sidebar__quick{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
.video-sidebar__quick--single{grid-template-columns:minmax(0,1fr)}
.video-sidebar__quick-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;min-width:0;height:30px;padding:0 8px;border-radius:var(--radius-btn);background:var(--bg-card);border:1px solid var(--divider);color:var(--text-sub);font-size:var(--fs-tag);white-space:nowrap;transition:background var(--t-fast) ease,border-color var(--t-fast) ease,color var(--t-fast) ease}
.video-sidebar__quick-btn:hover:not(:disabled){background:var(--hover-surface);border-color:var(--divider-strong);color:var(--text-main)}
.video-sidebar__quick-btn:disabled{opacity:.5;cursor:default}
.video-sidebar__badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:var(--accent);color:var(--media-ink);font-size:10px;font-variant-numeric:tabular-nums}
.video-sidebar__types{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px;padding:2px 2px 4px}
.type-tile{display:flex;align-items:center;gap:5px;min-width:0;height:32px;padding:0 7px;border-radius:var(--radius-btn);border:1px solid var(--divider);background:var(--bg-card);color:var(--text-sub);font-size:var(--fs-tag);transition:background var(--t-fast) ease,border-color var(--t-fast) ease,color var(--t-fast) ease}
.type-tile:hover{background:var(--hover-surface);border-color:var(--divider-strong);color:var(--text-main)}
.type-tile--active{background:var(--active-surface);border-color:color-mix(in srgb,var(--accent) 48%,transparent);color:var(--accent-ink);font-weight:500}
.type-tile--empty:not(.type-tile--active){opacity:.6}
.type-tile__icon{flex:none;opacity:.85}
.type-tile__label{flex:1;min-width:0;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.type-tile__count{flex:none;font-size:10px;color:var(--text-faint);font-variant-numeric:tabular-nums}
.type-tile--active .type-tile__count{color:var(--accent-ink,var(--accent))}
.video-sidebar__groups{display:flex;flex-direction:column;gap:1px;padding-left:4px;border-left:1px solid var(--divider);margin-left:8px}
.video-sidebar__groups .row--nested{padding-left:8px}
.chev{transition:transform var(--t-fast) ease}
.chev--open{transform:rotate(180deg)}
</style>
