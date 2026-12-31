<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Tags, X } from 'lucide-vue-next'
import type { VideoItem } from '@/types'
import { HANIME_TAG_GROUPS, hanimeTagAliases, type HanimeTagItem } from '@/utils/hanime-tag-groups'
import { locale } from '@/i18n'

const props = defineProps<{
  items: VideoItem[]
  modelValue: string[]
}>()

const emit = defineEmits<{
  'update:modelValue': [searchKeys: string[]]
  close: []
}>()

const dialogEl = ref<HTMLDialogElement | null>(null)
const activeGroup = ref(HANIME_TAG_GROUPS[0].key)
const onlyInLibrary = ref(true)
const query = ref('')

onMounted(() => dialogEl.value?.showModal())

const selectedSet = computed(() => new Set(props.modelValue))

// 按作品去重统计每个标准标签的命中数（简繁别名合并计数，同一作品不重复累加）
const itemTagSets = computed(() =>
  props.items.map((item) => {
    const set = new Set<string>()
    for (const raw of [...(item.hanime_tags || []), ...(item.tags || [])]) {
      const k = raw.trim().toLowerCase()
      if (k) set.add(k)
    }
    return set
  })
)

const tagCounts = computed(() => {
  const counts = new Map<string, number>()
  const sets = itemTagSets.value
  for (const g of HANIME_TAG_GROUPS) {
    for (const tag of g.tags) {
      const aliases = hanimeTagAliases(tag)
      let hit = 0
      for (const s of sets) {
        if (aliases.some((a) => s.has(a))) hit++
      }
      counts.set(tag.searchKey, hit)
    }
  }
  return counts
})

function countForTag(tag: HanimeTagItem): number {
  return tagCounts.value.get(tag.searchKey) || 0
}

const enrichedGroups = computed(() => {
  const q = query.value.trim().toLowerCase()
  return HANIME_TAG_GROUPS.map((g) => {
    const tags = g.tags
      .map((tag) => ({ tag, count: countForTag(tag) }))
      .filter(({ tag, count }) => {
        if (q) {
          const hit = hanimeTagAliases(tag).some((a) => a.includes(q))
          if (!hit) return false
        }
        if (onlyInLibrary.value && count === 0 && !selectedSet.value.has(tag.searchKey)) return false
        return true
      })
      .sort((a, b) => b.count - a.count)
    const matchedTotal = q ? tags.length : g.tags.filter((t) => countForTag(t) > 0).length
    return { ...g, tags, matchedTotal }
  })
})

const otherGroupMatches = computed(() => {
  if (!query.value.trim()) return []
  return enrichedGroups.value.filter((g) => g.key !== activeGroup.value && g.tags.length > 0)
})

const currentGroup = computed(
  () => enrichedGroups.value.find((g) => g.key === activeGroup.value) || enrichedGroups.value[0]
)

function displayLabel(tag: HanimeTagItem): string {
  return locale.value === 'en' ? tag.en : tag.zhCN
}

function groupLabel(g: { labelZh: string; labelEn: string }): string {
  return locale.value === 'en' ? g.labelEn : g.labelZh
}

function toggleTag(searchKey: string): void {
  const next = new Set(props.modelValue)
  if (next.has(searchKey)) next.delete(searchKey)
  else next.add(searchKey)
  emit('update:modelValue', [...next])
}
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialogEl"
      class="htf-dialog"
      :aria-label="$t('里番分组标签筛选')"
      @cancel.prevent="emit('close')"
      @click.self="emit('close')"
    >
      <header class="htf-head">
        <h2><Tags :size="17" />{{ $t('里番分组标签筛选') }}</h2>
        <div class="htf-head__right">
          <label class="htf-check">
            <input v-model="onlyInLibrary" type="checkbox" />
            <span>{{ $t('仅看库内已有') }}</span>
          </label>
          <button
            v-if="modelValue.length"
            type="button"
            class="btn btn--ghost"
            @click="emit('update:modelValue', [])"
          >
            {{ $t('清空已选（{p0}）', { p0: modelValue.length }) }}
          </button>
          <button type="button" class="btn btn--ghost" :aria-label="$t('关闭')" @click="emit('close')">
            <X :size="16" />
          </button>
        </div>
      </header>

      <div class="htf-search">
        <input
          v-model="query"
          class="input"
          type="text"
          :placeholder="$t('搜索标签（支持简繁与英文）…')"
          :aria-label="$t('搜索里番标签')"
        />
      </div>

      <div class="htf-tabs" role="tablist" :aria-label="$t('标签分组')">
        <button
          v-for="g in enrichedGroups"
          :key="g.key"
          type="button"
          role="tab"
          class="htf-tab"
          :class="{ active: activeGroup === g.key }"
          :aria-selected="activeGroup === g.key"
          @click="activeGroup = g.key"
        >
          <span>{{ groupLabel(g) }}</span>
          <small>{{ g.matchedTotal }}</small>
        </button>
      </div>

      <div class="htf-body">
        <div v-if="currentGroup?.tags.length" class="htf-grid">
          <button
            v-for="{ tag, count } in currentGroup.tags"
            :key="tag.searchKey"
            type="button"
            class="htf-chip"
            :class="{ active: selectedSet.has(tag.searchKey), empty: count === 0 }"
            :aria-pressed="selectedSet.has(tag.searchKey)"
            @click="toggleTag(tag.searchKey)"
          >
            <span>{{ displayLabel(tag) }}</span>
            <small v-if="count > 0">{{ count }}</small>
          </button>
        </div>
        <p v-else class="htf-empty">
          {{ onlyInLibrary ? $t('当前分组暂无库内匹配标签，可取消勾选「仅看库内已有」查看全部标签。') : $t('没有匹配的标签。') }}
          <template v-if="otherGroupMatches.length">
            {{ $t('其他分组命中：') }}
            <button
              v-for="og in otherGroupMatches"
              :key="og.key"
              type="button"
              class="btn btn--ghost"
              @click="activeGroup = og.key"
            >
              {{ groupLabel(og) }} ({{ og.tags.length }})
            </button>
          </template>
        </p>
      </div>

      <footer class="htf-foot">
        <span class="htf-foot__hint">
          {{
            modelValue.length
              ? $t('已选 {p0} 个标签（同时满足所选标签）', { p0: modelValue.length })
              : $t('支持跨分组多选，自动兼容简体与繁体站方标签')
          }}
        </span>
        <button type="button" class="btn btn--primary" @click="emit('close')">{{ $t('完成') }}</button>
      </footer>
    </dialog>
  </Teleport>
</template>

<style scoped>
.htf-dialog {
  width: min(720px, calc(100vw - 36px));
  max-height: min(82vh, 660px);
  margin: auto;
  padding: 20px;
  border: 1px solid var(--card-border);
  border-radius: 12px;
  background: var(--bg-elevated);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
}
.htf-dialog[open] {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.htf-dialog::backdrop {
  background: var(--overlay);
}
.htf-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.htf-head h2 {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
  font-weight: 600;
  margin: 0;
}
.htf-head__right {
  display: flex;
  align-items: center;
  gap: 10px;
}
.htf-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-tag);
  color: var(--text-sub);
  cursor: pointer;
}
.htf-search input {
  width: 100%;
}
.htf-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  border-bottom: 1px solid var(--divider);
  padding-bottom: 10px;
}
.htf-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--divider);
  background: var(--bg-card);
  color: var(--text-sub);
  font-size: var(--fs-tag);
}
.htf-tab.active {
  background: var(--active-surface);
  border-color: color-mix(in srgb, var(--accent) 50%, transparent);
  color: var(--accent-ink);
  font-weight: 500;
}
.htf-tab small {
  font-size: 10px;
  opacity: 0.75;
  font-variant-numeric: tabular-nums;
}
.htf-body {
  flex: 1;
  min-height: 160px;
  overflow-y: auto;
  padding: 4px 2px;
}
.htf-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}
.htf-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-tag);
  border: 1px solid var(--divider);
  background: var(--bg-card);
  color: var(--text-main);
  font-size: var(--fs-tag);
  transition: background var(--t-fast) ease, border-color var(--t-fast) ease, color var(--t-fast) ease;
}
.htf-chip:hover {
  border-color: var(--divider-strong);
  background: var(--hover-surface);
}
.htf-chip.empty:not(.active) {
  color: var(--text-faint);
  opacity: 0.7;
}
.htf-chip.active {
  background: var(--active-surface);
  border-color: var(--accent);
  color: var(--accent-ink);
  font-weight: 500;
}
.htf-chip small {
  font-size: 10px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.htf-chip.active small {
  color: var(--accent-ink, var(--accent));
}
.htf-empty {
  padding: 28px 12px;
  text-align: center;
  color: var(--text-sub);
  font-size: var(--fs-tag);
}
.htf-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--divider);
}
.htf-foot__hint {
  font-size: var(--fs-tag);
  color: var(--text-sub);
}
</style>
