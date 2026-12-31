<script setup lang="ts">
import { computed, onUnmounted, watch } from 'vue'
import { FolderOpen, Heart, Leaf, Play, Unlink } from 'lucide-vue-next'
import type { SoftwareItem } from '@/types'
import AppIcon from '@/components/ui/AppIcon.vue'
import MasteryDots from '@/components/ui/MasteryDots.vue'
import TagBadge from '@/components/ui/TagBadge.vue'
import { useSettingsStore } from '@/stores/settings'
import { activityOf, daysSince, displayName, subtitleName } from '@/utils'
import { isMobilePackage } from '@/utils/software-package'

const props = withDefaults(
  defineProps<{
    item: SoftwareItem
    view?: 'grid' | 'list'
    unusedDays?: number
    selectable?: boolean
    selected?: boolean
    unavailable?: boolean
    locked?: boolean
  }>(),
  { view: 'grid', unusedDays: 60, unavailable: false }
)

const emit = defineEmits<{
  (e: 'open', id: string): void
  (e: 'launch', id: string): void
  (e: 'select', id: string): void
  (e: 'context', item: SoftwareItem, event: MouseEvent): void
}>()

const settings = useSettingsStore()
const lang = computed(() => settings.settings.title_lang)
const name = computed(() => displayName(props.item, lang.value))
const subtitle = computed(() => subtitleName(props.item, lang.value))
const activity = computed(() => activityOf(props.item))
const isUnused = computed(() => !mobilePackage.value && daysSince(activity.value.at) > props.unusedDays)
const pending = computed(() => props.item.ai_status !== 'done')
const mobilePackage = computed(() => isMobilePackage(props.item.exe_path))

/* 单击进详情、双击启动：单击先延后，等确认没有第二下再走 */
let clickTimer: ReturnType<typeof setTimeout> | null = null

function onKeyActivate(e: KeyboardEvent): void {
  if (props.locked) return
  if (props.selectable) { emit('select', props.item.id); return }
  if (e.shiftKey && !props.unavailable) {
    emit('launch', props.item.id)
    return
  }
  emit('open', props.item.id)
}

function onClick(): void {
  if (props.locked) return
  if (props.selectable) { emit('select', props.item.id); return }
  if (clickTimer) return
  clickTimer = setTimeout(() => {
    clickTimer = null
    emit('open', props.item.id)
  }, 220)
}

function onDblClick(): void {
  if (props.selectable || props.locked) return
  if (clickTimer) {
    clearTimeout(clickTimer)
    clickTimer = null
  }
  if (props.unavailable) {
    emit('open', props.item.id)
    return
  }
  emit('launch', props.item.id)
}

function onLaunchClick(e: MouseEvent): void {
  e.stopPropagation()
  if (clickTimer) {
    clearTimeout(clickTimer)
    clickTimer = null
  }
  emit('launch', props.item.id)
}

watch(() => props.selectable, () => { if (clickTimer) clearTimeout(clickTimer); clickTimer = null })

onUnmounted(() => clickTimer && clearTimeout(clickTimer))
</script>

<template>
  <article
    class="card"
    :class="[`card--${view}`, { 'card--unavailable': unavailable, 'card--selected': selected, 'card--selectable': selectable }]"
    :title="unavailable ? $t('找不到主程序（可能已卸载或移动）：{p0}', { p0: item.exe_path }) : item.exe_path"
    tabindex="0"
    :aria-label="name"
    @keydown.enter.self.prevent="onKeyActivate"
    @keydown.space.self.prevent="onKeyActivate"
    @click="onClick"
    @dblclick="onDblClick"
    @contextmenu="!selectable && !locked && emit('context', item, $event)"
  >
    <input v-if="selectable" class="card__select" type="checkbox" :checked="selected" :disabled="locked" :aria-label="$t('选择 {p0}', {p0: name})" @click.stop @dblclick.stop @change="emit('select', item.id)" />
    <div class="card__icon" :class="{ 'card__icon--dim': unavailable }">
      <AppIcon :item="item" :size="view === 'grid' ? 44 : 32" />
    </div>

    <div class="card__body">
      <header class="card__head">
        <h3 class="card__name">{{ name }}</h3>
        <span v-if="subtitle" class="card__en">{{ subtitle }}</span>
        <span
          v-if="unavailable"
          class="card__missing-pill"
          :title="$t('找不到主程序文件，可能已卸载或移动，点进详情可重新定位或移除')"
        >
          <Unlink :size="11" />{{ $t("已失效") }}
        </span>
      </header>

      <p class="card__summary">
        {{ item.summary || (pending ? $t('待 AI 识别') : item.file_description || $t('暂无说明')) }}
      </p>

      <footer class="card__foot">
        <div class="card__tags">
          <TagBadge v-if="item.category" class="card__cat" :label="item.category" tone="accent" />
          <TagBadge
            v-for="tag in item.tags.slice(0, view === 'grid' ? 2 : 3)"
            :key="tag"
            :label="tag"
            tone="muted"
          />
        </div>
        <div class="card__meta">
          <span v-if="item.favorite" class="card__fav" :title="$t('已收藏')"><Heart :size="12" fill="currentColor" /></span>
          <MasteryDots :level="item.mastery_level" :show-label="false" />
          <span
            class="card__time"
            :class="[`card__time--${activity.source}`, { 'card__time--warn': isUnused }]"
            :title="activity.hint"
          >
            <i v-if="activity.source !== 'none'" class="card__dot" />
            {{ activity.label }}
          </span>
        </div>
      </footer>
    </div>

    <button v-if="!selectable && !unavailable" class="card__play" :title="mobilePackage ? $t('定位安装包（或双击卡片）') : $t('启动（或双击卡片）')" :aria-label="`${mobilePackage ? $t('定位安装包') : $t('启动')} ${name}`" @click="onLaunchClick">
      <FolderOpen v-if="mobilePackage" :size="13" />
      <Play v-else :size="13" fill="currentColor" />
    </button>

    <!--
      绿色软件标识。和启动按钮占同一个角 —— 悬浮时让位给它：
      鼠标已经在卡片上了，那一刻用户想的是「打开它」，不是「它是不是绿色的」。
    -->
    <span v-if="item.is_portable === true && !selectable && !unavailable" class="card__leaf" :title="$t('绿色软件')"><Leaf :size="13" /></span>
  </article>
</template>

<style scoped>
.card--selected{outline:2px solid var(--accent);outline-offset:-2px}.card__select{flex:none;width:18px;height:18px;align-self:center;accent-color:var(--accent)}
.card {
  position: relative;
  display: flex;
  gap: 12px;
  background: var(--bg-card);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-card);
  padding: var(--pad-card);
  box-shadow: var(--shadow-card);
  cursor: pointer;
  transition:
    transform var(--t-fast) ease,
    box-shadow var(--t-fast) ease,
    background var(--t-fast) ease;
}

.card:hover,
.card:focus-within {
  background: var(--bg-card-hover);
  transform: translateY(-2px);
  box-shadow: var(--shadow-card-hover);
}
@media (prefers-reduced-motion: reduce) {
  .card, .card__play, .card__leaf { transition: none; }
  .card:hover, .card:focus-within { transform: none; }
}

.card--unavailable {
  border-color: color-mix(in srgb, var(--warning) 48%, var(--card-border));
}

.card__icon {
  flex: none;
  display: flex;
  align-items: flex-start;
}

.card--list .card__icon {
  align-items: center;
}

.card__icon--dim {
  opacity: 0.55;
  filter: grayscale(0.5);
}

.card__missing-pill {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--radius-tag);
  background: var(--warning-bg);
  color: var(--warning-ink, var(--warning));
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}

.card--list {
  align-items: center;
  padding: 10px 14px;
}

.card--list:not(.card--selectable) { padding-right: 50px; }

.card__body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.card--list .card__body {
  flex-direction: row;
  align-items: center;
  gap: 16px;
}

.card__head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.card--list .card__head {
  width: clamp(140px, 24%, 200px);
  flex: none;
}

.card__name {
  font-size: var(--fs-card-title);
  font-weight: 500;
  color: var(--text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.card__en {
  font-size: 11px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.card__summary {
  font-size: var(--fs-body);
  line-height: 1.6;
  color: var(--text-sub);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  min-height: calc(1.6em * 2);
}

.card--list .card__summary {
  min-width: 0;
  flex: 1;
  -webkit-line-clamp: 1;
  min-height: 0;
}

.card__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 2px;
}

.card--list .card__foot {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 48%;
  margin-top: 0;
  gap: 12px;
}

.card__tags {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}
.card--list .card__tags {
  max-width: 180px;
}
.card__cat {
  flex-shrink: 0;
}

.card__meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.card__fav {
  display: inline-flex;
  align-items: center;
  color: var(--accent-ink, var(--accent));
  flex: none;
}

.card__time {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--fs-tag);
  color: var(--text-faint);
  white-space: nowrap;
}

.card__time--warn {
  color: var(--warning-ink, var(--warning));
}

/*
 * 时间是抱一记的还是从磁盘推的，差别不小 —— 实心点是抱一亲眼见过的启动，
 * 空心点只是「目录里的配置文件那天被改过」。悬浮有完整说明。
 */
.card__dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  border: 1px solid currentColor;
  flex: none;
}

.card__time--baoyi .card__dot {
  background: currentColor;
}

.card__play {
  position: absolute;
  top: 10px;
  right: 10px;
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--accent);
  color: #fff;
  opacity: 0;
  transform: scale(0.85);
  transition:
    opacity var(--t-fast) ease,
    transform var(--t-fast) ease;
}

.card--list .card__play {
  top: 50%;
  margin-top: -13px;
}

.card:hover .card__play, .card:focus-within .card__play {
  opacity: 1;
  transform: scale(1);
}

.card__leaf {
  position: absolute;
  top: 12px;
  right: 12px;
  color: var(--success);
  opacity: 0.75;
  transition: opacity var(--t-fast) ease;
}

.card--list .card__leaf {
  top: 50%;
  margin-top: -6px;
}

.card:hover .card__leaf, .card:focus-within .card__leaf {
  opacity: 0;
}
</style>
