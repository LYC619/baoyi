<script setup lang="ts">
import { useRouter } from 'vue-router'
import { Clock, Heart, Layers, Unlink } from 'lucide-vue-next'
import LibrarySidebar from '@/components/library/LibrarySidebar.vue'
import SidebarMotto from '@/components/library/SidebarMotto.vue'
import { useCategoriesStore } from '@/stores/categories'
import { useSoftwareStore } from '@/stores/software'

const router = useRouter()
const store = useSoftwareStore()
const categories = useCategoriesStore()
const iconFor = (name: string) => categories.iconComponent(name)
const isActive = (kind: string, value: string) => store.activeKey === `${kind}:${value}`
</script>

<template>
  <LibrarySidebar
    class="software-sidebar"
    :all-label="$t('全部软件')"
    :all-icon="Layers"
    :all-count="store.counts.all"
    :active-key="store.activeKey"
    :categories="store.counts.categories"
    :category-icon="iconFor"
    :empty-categories="$t('尚无分类')"
    :tags="store.counts.tags"
    @all="store.select({ kind: 'group', value: 'all' })"
    @category="store.select({ kind: 'category', value: $event })"
    @tag="store.select({ kind: 'tag', value: $event })"
  >
    <template #after-all>
      <button
        type="button"
        class="row"
        :class="{ 'row--active': isActive('group', 'favorite') }"
        @click="store.select({ kind: 'group', value: 'favorite' })"
      >
        <Heart :size="15" />
        <span class="row__label">{{ $t('已收藏') }}</span>
        <span class="row__count">{{ store.counts.favorite }}</span>
      </button>
      <button
        type="button"
        class="row"
        :class="{ 'row--active': isActive('group', 'recent') }"
        @click="store.select({ kind: 'group', value: 'recent' })"
      >
        <Clock :size="15" />
        <span class="row__label">{{ $t('最近使用') }}</span>
        <span class="row__count">{{ store.counts.recent }}</span>
      </button>
      <button
        v-if="store.unavailableCount > 0 || isActive('group', 'unavailable')"
        type="button"
        class="row row--warn"
        :class="{ 'row--active': isActive('group', 'unavailable') }"
        @click="store.select({ kind: 'group', value: 'unavailable' })"
      >
        <Unlink :size="15" />
        <span class="row__label">{{ $t('路径已失效') }}</span>
        <span class="row__count">{{ store.unavailableCount }}</span>
      </button>
    </template>
    <template #categories-action>
      <button
        type="button"
        class="sidebar__manage"
        :aria-label="$t('管理软件分类')"
        @click="router.push({ name: 'settings', query: { module: 'software', tab: 'categories' } })"
      >
        {{ $t('管理') }}
      </button>
    </template>
    <template #footer>
      <SidebarMotto module="software" />
    </template>
  </LibrarySidebar>
</template>

<style scoped>
.software-sidebar {
  --library-row-height: 30px;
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
</style>
