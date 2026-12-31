<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { Box, Clock, Gamepad2, Heart, Monitor, Smartphone, Unlink } from 'lucide-vue-next'
import LibrarySidebar from '@/components/library/LibrarySidebar.vue'
import SidebarMotto from '@/components/library/SidebarMotto.vue'
import { useGameStore, type GameSelection } from '@/stores/game'
import { categoryIcon } from '@/stores/categories'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'

const router = useRouter()
const icons = ref<Record<string, string>>({})
onMounted(async () => {
  try {
    icons.value = Object.fromEntries((await window.baoyi.categories.list('game')).map((c) => [c.name, c.icon]))
  } catch (cause) {
    useToast().error(errorMessage(cause))
  }
})

const store = useGameStore()
const emit = defineEmits<{ selected: [] }>()
function select(value: GameSelection) {
  store.select(value)
  emit('selected')
}
const isActive = (kind: string, value: string) => store.activeKey === `${kind}:${value}`
</script>

<template>
  <LibrarySidebar
    class="game-sidebar"
    :all-label="$t('全部游戏')"
    :all-icon="Gamepad2"
    :category-icon="(name) => categoryIcon(icons[name])"
    :all-count="store.counts.all"
    :active-key="store.activeKey"
    :categories="store.counts.categories.filter((c) => c.name && c.name !== '其他' && c.name !== '未分类')"
    :tags="store.counts.tags"
    @all="select({ kind: 'group', value: 'all' })"
    @category="select({ kind: 'category', value: $event })"
    @tag="select({ kind: 'tag', value: $event })"
  >
    <template #after-all>
      <button
        type="button"
        class="row"
        :class="{ 'row--active': isActive('group', 'favorite') }"
        @click="select({ kind: 'group', value: 'favorite' })"
      >
        <Heart :size="15" />
        <span class="row__label">{{ $t('已收藏') }}</span>
        <span class="row__count">{{ store.counts.favorite }}</span>
      </button>
      <button
        type="button"
        class="row"
        :class="{ 'row--active': isActive('group', 'recent') }"
        @click="select({ kind: 'group', value: 'recent' })"
      >
        <Clock :size="15" />
        <span class="row__label">{{ $t('最近游玩') }}</span>
        <span class="row__count">{{ store.counts.recent }}</span>
      </button>
      <button
        v-if="store.unavailableCount || isActive('path', 'unavailable')"
        type="button"
        class="row row--warn"
        :class="{ 'row--active': isActive('path', 'unavailable') }"
        @click="select({ kind: 'path', value: 'unavailable' })"
      >
        <Unlink :size="15" />
        <span class="row__label">{{ $t('路径不可用') }}</span>
        <span class="row__count">{{ store.unavailableCount }}</span>
      </button>
      <template v-if="store.androidCount > 0 || isActive('platform', 'android') || isActive('platform', 'windows')">
        <p class="sidebar__title">{{ $t('平台') }}</p>
        <div class="platform-tiles">
          <button
            type="button"
            class="platform-tile"
            :class="{ 'platform-tile--active': isActive('platform', 'windows') }"
            @click="select({ kind: 'platform', value: 'windows' })"
          >
            <Monitor :size="14" class="platform-tile__icon" />
            <span class="platform-tile__label">{{ $t('电脑') }}</span>
            <span class="platform-tile__count">{{ store.windowsCount }}</span>
          </button>
          <button
            type="button"
            class="platform-tile"
            :class="{ 'platform-tile--active': isActive('platform', 'android') }"
            @click="select({ kind: 'platform', value: 'android' })"
          >
            <Smartphone :size="14" class="platform-tile__icon" />
            <span class="platform-tile__label">{{ $t('安卓') }}</span>
            <span class="platform-tile__count">{{ store.androidCount }}</span>
          </button>
        </div>
      </template>
    </template>
    <template #categories-action>
      <button
        type="button"
        class="sidebar__manage"
        :aria-label="$t('管理游戏分类')"
        @click="router.push({ name: 'settings', query: { module: 'game', tab: 'categories' } })"
      >
        {{ $t('管理') }}
      </button>
    </template>
    <template #before-categories>
      <button
        v-if="store.counts.uncategorized || isActive('uncategorized', 'uncategorized')"
        type="button"
        class="row"
        :class="{ 'row--active': isActive('uncategorized', 'uncategorized') }"
        @click="select({ kind: 'uncategorized', value: 'uncategorized' })"
      >
        <Box :size="15" />
        <span class="row__label">{{ $t('未分类') }}</span>
        <span class="row__count">{{ store.counts.uncategorized || 0 }}</span>
      </button>
    </template>
    <template #footer>
      <SidebarMotto module="game" />
    </template>
  </LibrarySidebar>
</template>

<style scoped>
.game-sidebar {
  --library-row-height: 30px;
  --library-active-color: var(--text-main);
  --library-title-weight: 600;
  --library-title-spacing: 0.08em;
}
.game-sidebar :deep(.row) {
  position: relative;
}
.game-sidebar :deep(.row--active::before) {
  content: '';
  position: absolute;
  left: -10px;
  top: 7px;
  bottom: 7px;
  width: 3px;
  background: var(--accent);
  border-radius: 0 2px 2px 0;
}
.game-sidebar :deep(.row--active > svg) {
  color: var(--accent-ink);
}
.sidebar__manage {
  font-size: 11px;
  font-weight: 400;
  letter-spacing: 0;
  color: var(--text-sub);
}
.sidebar__manage:hover {
  color: var(--text-main);
}
.platform-tiles {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
  padding: 2px 2px 4px;
}
.platform-tile {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  height: 30px;
  padding: 0 7px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--divider);
  background: var(--bg-card);
  color: var(--text-sub);
  font-size: var(--fs-tag);
  transition: background var(--t-fast) ease, border-color var(--t-fast) ease, color var(--t-fast) ease;
}
.platform-tile:hover {
  background: var(--hover-surface);
  border-color: var(--divider-strong);
  color: var(--text-main);
}
.platform-tile--active {
  background: var(--active-surface);
  border-color: color-mix(in srgb, var(--accent) 48%, transparent);
  color: var(--accent-ink);
  font-weight: 500;
}
.platform-tile__icon {
  flex: none;
  opacity: 0.85;
}
.platform-tile__label {
  flex: 1;
  min-width: 0;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.platform-tile__count {
  flex: none;
  font-size: 10px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.platform-tile--active .platform-tile__count {
  color: var(--accent-ink, var(--accent));
}
</style>
