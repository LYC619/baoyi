<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { Search, Sparkles, Tag, Trash2, X } from 'lucide-vue-next'
import { confirmDialog, promptDialog } from '@/composables/useDialog'
import { useImageStore } from '@/stores/image'
import { useSettingsStore } from '@/stores/settings'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import { isNoisyComicTag } from '@/utils/image-tags'
import type { ImageType } from '@/types/image'

const props = defineProps<{ type: ImageType }>()
const emit = defineEmits<{ close: [] }>()

const store = useImageStore()
const settings = useSettingsStore()
const { success, error } = useToast()

const dialogEl = ref<HTMLDialogElement | null>(null)
const keyword = ref('')
const filterMode = ref<'all' | 'noisy' | 'single'>('all')
const selected = ref<string[]>([])
const busy = ref(false)

let previousFocus: HTMLElement | null = null
onMounted(() => {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  dialogEl.value?.showModal()
})
onBeforeUnmount(() => {
  if (previousFocus && previousFocus.isConnected) previousFocus.focus()
})

const unitLabel = computed(() => (props.type === 'comic' ? tr('部') : props.type === 'photo' ? tr('个相册') : tr('组')))

const scopedItems = computed(() => store.items.filter(i => i.type === props.type))

const allTags = computed(() => {
  const map = new Map<string, number>()
  for (const item of scopedItems.value) {
    for (const tag of item.tags) {
      map.set(tag, (map.get(tag) || 0) + 1)
    }
  }
  return [...map.entries()]
    .map(([name, count]) => ({ name, count, noisy: props.type === 'comic' && isNoisyComicTag(name) }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'))
})

const noisyCount = computed(() => allTags.value.filter(t => t.noisy).length)
const singleCount = computed(() => allTags.value.filter(t => t.count === 1).length)

const filteredTags = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  return allTags.value.filter(t => {
    if (filterMode.value === 'noisy' && !t.noisy) return false
    if (filterMode.value === 'single' && t.count !== 1) return false
    if (q && !t.name.toLowerCase().includes(q)) return false
    return true
  })
})

const allFilteredSelected = computed(
  () => filteredTags.value.length > 0 && filteredTags.value.every(t => selected.value.includes(t.name))
)

function toggleSelect(name: string) {
  selected.value = selected.value.includes(name)
    ? selected.value.filter(n => n !== name)
    : [...selected.value, name]
}

function toggleSelectAllFiltered() {
  const names = filteredTags.value.map(t => t.name)
  if (allFilteredSelected.value) {
    const removeSet = new Set(names)
    selected.value = selected.value.filter(n => !removeSet.has(n))
  } else {
    selected.value = [...new Set([...selected.value, ...names])]
  }
}

async function deleteSelected() {
  if (!selected.value.length || busy.value) return
  const targets = [...selected.value]
  const ok = await confirmDialog({
    title: tr('批量删除 {p0} 个标签？', { p0: targets.length }),
    message: tr('仅从当前类型的可见作品标签栏中移除这些标签，不会影响其他类型及本地文件。涉及：{p0}', {
      p0: targets.slice(0, 8).join('、') + (targets.length > 8 ? tr(' 等 {p0} 个', { p0: targets.length }) : '')
    }),
    confirmText: tr('删除所选标签'),
    tone: 'danger'
  })
  if (!ok) return
  busy.value = true
  try {
    const res = await window.baoyi.image.removeTagsBatch(targets, props.type)
    if (store.query.tag && targets.includes(store.query.tag)) store.query.tag = undefined
    selected.value = []
    await store.refresh()
    success(tr('已移除 {p0} 个标签，更新 {p1} {p2}', { p0: res.removedTags, p1: res.affectedWorks, p2: unitLabel.value }))
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    busy.value = false
  }
}

async function renameOrMerge(tagName: string) {
  if (busy.value) return
  const next = await promptDialog({
    title: tr('重命名或合并标签「{p0}」', { p0: tagName }),
    message: tr('输入新名称；若与已有标签同名，将自动把两批作品合并到同一标签下。'),
    defaultValue: tagName,
    placeholder: tr('输入目标标签名'),
    confirmText: tr('确定')
  })
  if (!next || !next.trim() || next.trim() === tagName) return
  busy.value = true
  try {
    const count = await window.baoyi.image.renameTag(tagName, next.trim(), props.type)
    if (store.query.tag === tagName) store.query.tag = next.trim()
    selected.value = selected.value.filter(n => n !== tagName)
    await store.refresh()
    success(tr('已更新 {p0} {p1}的标签', { p0: count, p1: unitLabel.value }))
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    busy.value = false
  }
}

async function toggleAutoFilter(checked: boolean) {
  try {
    await settings.patch({ image_filter_noisy_tags: checked })
  } catch (cause) {
    error(errorMessage(cause))
  }
}
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialogEl"
      class="tag-mgr"
      :aria-label="$t('标签管理与清理')"
      @cancel.prevent="!busy && emit('close')"
      @click.self="!busy && emit('close')"
    >
      <div class="tag-mgr__shell">
      <header class="tag-mgr__head">
        <div>
          <h2><Tag :size="17" />{{ $t('标签管理与清理') }}</h2>
          <p>
            {{
              type === 'comic'
                ? $t('仅作用于当前漫画库。可筛选展会编号（如 C100）、汉化组水印或仅出现一次的零散标签批量清理，也可重命名合并同义标签。')
                : $t('仅作用于当前类型。可搜索、批量清理零散标签，或重命名合并同义标签。')
            }}
          </p>
        </div>
        <button type="button" class="btn btn--ghost" :disabled="busy" :aria-label="$t('关闭')" @click="emit('close')">
          <X :size="16" />
        </button>
      </header>

      <div class="tag-mgr__controls">
        <label class="tag-mgr__search">
          <Search :size="14" />
          <input v-model="keyword" type="search" :placeholder="$t('搜索标签名…')" :aria-label="$t('搜索标签名')" />
        </label>
        <div class="tag-mgr__tabs" role="tablist">
          <button type="button" role="tab" :aria-selected="filterMode === 'all'" :class="{ active: filterMode === 'all' }" @click="filterMode = 'all'">
            {{ $t('全部') }}<span>{{ allTags.length }}</span>
          </button>
          <button v-if="type === 'comic'" type="button" role="tab" :aria-selected="filterMode === 'noisy'" :class="{ active: filterMode === 'noisy' }" @click="filterMode = 'noisy'">
            <Sparkles :size="12" />{{ $t('疑似杂项') }}<span>{{ noisyCount }}</span>
          </button>
          <button type="button" role="tab" :aria-selected="filterMode === 'single'" :class="{ active: filterMode === 'single' }" @click="filterMode = 'single'">
            {{ $t('仅 1 处使用') }}<span>{{ singleCount }}</span>
          </button>
        </div>
      </div>

      <div class="tag-mgr__bar">
        <label class="tag-mgr__check">
          <input type="checkbox" :checked="allFilteredSelected" :disabled="!filteredTags.length || busy" @change="toggleSelectAllFiltered" />
          <span>{{ $t('全选当前筛选（{p0}）', { p0: filteredTags.length }) }}</span>
        </label>
        <div class="tag-mgr__bar-actions">
          <span v-if="selected.length" class="tag-mgr__sel">{{ $t('已选 {p0} 个', { p0: selected.length }) }}</span>
          <button
            type="button"
            class="btn btn--danger btn--sm"
            :disabled="!selected.length || busy"
            @click="deleteSelected"
          >
            <Trash2 :size="13" />{{ $t('批量删除') }}
          </button>
        </div>
      </div>

      <div class="tag-mgr__list">
        <div v-for="t in filteredTags" :key="t.name" class="tag-mgr__row">
          <label class="tag-mgr__row-main">
            <input type="checkbox" :checked="selected.includes(t.name)" :disabled="busy" @change="toggleSelect(t.name)" />
            <span class="tag-mgr__name" :title="t.name"># {{ t.name }}</span>
            <span v-if="t.noisy" class="tag-mgr__badge">{{ $t('疑似杂项') }}</span>
          </label>
          <span class="tag-mgr__count">{{ t.count }} {{ unitLabel }}</span>
          <button type="button" class="btn btn--subtle btn--sm" :disabled="busy" @click="renameOrMerge(t.name)">
            {{ $t('重命名 / 合并') }}
          </button>
        </div>
        <p v-if="!filteredTags.length" class="tag-mgr__empty">
          {{ filterMode === 'noisy' ? $t('当前类型未检测到展会编号或汉化组类杂项标签。') : $t('没有匹配的标签。') }}
        </p>
      </div>

      <label v-if="type === 'comic'" class="tag-mgr__opt">
        <input
          type="checkbox"
          :checked="Boolean(settings.settings.image_filter_noisy_tags)"
          @change="toggleAutoFilter(($event.target as HTMLInputElement).checked)"
        />
        <span>{{ $t('下载在线漫画入库时，自动过滤展会编号（C100 等）与汉化组水印标签') }}</span>
      </label>

      <footer class="tag-mgr__foot">
        <button type="button" class="btn btn--ghost" :disabled="busy" @click="emit('close')">{{ $t('完成') }}</button>
      </footer>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.tag-mgr {
  width: min(680px, calc(100vw - 36px));
  max-height: min(84vh, 760px);
  overflow: hidden;
  margin: auto;
  padding: 0;
  border: 1px solid var(--card-border);
  border-radius: 12px;
  background: var(--bg-elevated);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
}
.tag-mgr__shell {
  max-height: min(84vh, 760px);
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 20px 22px;
}
.tag-mgr::backdrop { background: var(--overlay); }
.tag-mgr__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.tag-mgr__head h2 { display: inline-flex; align-items: center; gap: 7px; font-size: 16px; font-weight: 600; margin: 0 0 4px; }
.tag-mgr__head p { margin: 0; font-size: 12px; color: var(--text-sub); line-height: 1.5; }
.tag-mgr__controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.tag-mgr__search { flex: 1; min-width: 180px; display: flex; align-items: center; gap: 7px; padding: 6px 10px; border: 1px solid var(--divider-strong); border-radius: var(--radius-input); background: var(--bg-input); color: var(--text-sub); }
.tag-mgr__search input { flex: 1; min-width: 0; border: 0; background: transparent; outline: none; font-size: 12.5px; color: var(--text-main); }
.tag-mgr__tabs { display: inline-flex; gap: 2px; padding: 2px; border: 1px solid var(--divider); border-radius: 8px; background: var(--bg-main); }
.tag-mgr__tabs button { display: inline-flex; align-items: center; gap: 4px; padding: 5px 9px; border-radius: 6px; font-size: 12px; color: var(--text-sub); }
.tag-mgr__tabs button span { font-size: 11px; opacity: 0.75; font-variant-numeric: tabular-nums; }
.tag-mgr__tabs button.active { background: var(--active-surface); color: var(--accent-ink, var(--accent)); font-weight: 500; }
.tag-mgr__bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 10px; border-radius: 8px; background: var(--bg-main); border: 1px solid var(--divider); }
.tag-mgr__check { display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; color: var(--text-main); cursor: pointer; }
.tag-mgr__check input { accent-color: var(--accent); }
.tag-mgr__bar-actions { display: flex; align-items: center; gap: 8px; }
.tag-mgr__sel { font-size: 12px; color: var(--text-sub); }
.tag-mgr__list { flex: 1; min-height: 180px; max-height: 360px; overflow: auto; display: flex; flex-direction: column; gap: 4px; padding-right: 4px; }
.tag-mgr__row { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 7px; background: var(--bg-card); border: 1px solid var(--divider); }
.tag-mgr__row-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; cursor: pointer; }
.tag-mgr__row-main input { accent-color: var(--accent); flex: none; }
.tag-mgr__name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; color: var(--text-main); }
.tag-mgr__badge { flex: none; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; background: var(--warning-bg); color: var(--warning-ink, var(--warning)); }
.tag-mgr__count { flex: none; font-size: 11.5px; color: var(--text-faint); font-variant-numeric: tabular-nums; }
.tag-mgr__empty { text-align: center; padding: 36px 12px; font-size: 12.5px; color: var(--text-sub); }
.tag-mgr__opt { display: flex; align-items: center; gap: 8px; padding: 9px 12px; border-radius: 8px; background: var(--bg-main); border: 1px solid var(--divider); font-size: 12px; color: var(--text-sub); cursor: pointer; }
.tag-mgr__opt input { accent-color: var(--accent); }
.tag-mgr__foot { display: flex; justify-content: flex-end; }
</style>
