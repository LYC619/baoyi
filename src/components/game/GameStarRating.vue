<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Star, X } from 'lucide-vue-next'
import { tr } from '@/i18n'

const props = withDefaults(
  defineProps<{
    modelValue: number
    disabled?: boolean
    size?: number
    showLabel?: boolean
  }>(),
  { disabled: false, size: 18, showLabel: true }
)

const emit = defineEmits<{ 'update:modelValue': [value: number] }>()

function normalize(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return Math.min(5, Math.max(0.5, Math.round(raw * 2) / 2))
}

const localValue = ref(normalize(props.modelValue))
watch(
  () => props.modelValue,
  (next) => {
    localValue.value = normalize(next)
  }
)

const hoverValue = ref<number | null>(null)
const displayValue = computed(() => (hoverValue.value !== null ? hoverValue.value : localValue.value))

function commit(next: number) {
  const normalized = normalize(next)
  localValue.value = normalized
  emit('update:modelValue', normalized)
}

function starFill(index: number): 'full' | 'half' | 'empty' {
  const v = displayValue.value
  if (v >= index) return 'full'
  if (v >= index - 0.5) return 'half'
  return 'empty'
}

function valueFromEvent(index: number, event: MouseEvent): number {
  const el = event.currentTarget as HTMLElement | null
  if (!el || (event.clientX === 0 && event.clientY === 0)) return index
  const rect = el.getBoundingClientRect()
  const half = event.clientX - rect.left <= rect.width / 2
  return half ? index - 0.5 : index
}

function onMove(index: number, event: MouseEvent) {
  if (props.disabled) return
  hoverValue.value = valueFromEvent(index, event)
}

function onClick(index: number, event: MouseEvent) {
  if (props.disabled) return
  const picked = valueFromEvent(index, event)
  hoverValue.value = null
  commit(picked === localValue.value ? 0 : picked)
}

function clearRating() {
  if (props.disabled) return
  hoverValue.value = null
  commit(0)
}

function onKeydown(event: KeyboardEvent) {
  if (props.disabled) return
  const current = localValue.value
  if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
    event.preventDefault()
    hoverValue.value = null
    commit(Math.min(5, current + 0.5))
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
    event.preventDefault()
    hoverValue.value = null
    commit(Math.max(0, current - 0.5))
  } else if (event.key === 'Home' || event.key === '0' || event.key === 'Backspace' || event.key === 'Delete') {
    event.preventDefault()
    clearRating()
  } else if (event.key === 'End') {
    event.preventDefault()
    hoverValue.value = null
    commit(5)
  } else if (/^[1-5]$/.test(event.key)) {
    event.preventDefault()
    hoverValue.value = null
    commit(Number(event.key))
  }
}

const scoreText = computed(() => {
  const v = displayValue.value
  if (v <= 0) return tr('未评分')
  return tr('{p0} 分', { p0: v.toFixed(1) })
})
</script>

<template>
  <div class="star-rating" :class="{ 'star-rating--disabled': disabled }">
    <div
      class="star-rating__slider"
      role="slider"
      :tabindex="disabled ? -1 : 0"
      :aria-disabled="disabled || undefined"
      :aria-label="$t('游戏五星评分')"
      :aria-valuemin="0"
      :aria-valuemax="5"
      :aria-valuenow="localValue"
      :aria-valuetext="scoreText"
      @keydown="onKeydown"
    >
      <div class="star-rating__stars" @mouseleave="hoverValue = null">
        <span
          v-for="i in 5"
          :key="i"
          role="presentation"
          class="star-btn"
          :title="$t('点击评分（支持半星，再点当前星可清除）')"
          @mousemove="onMove(i, $event)"
          @click="onClick(i, $event)"
        >
          <span class="star-wrap" :style="{ width: `${size}px`, height: `${size}px` }">
            <Star :size="size" class="star-bg" />
            <span
              v-if="starFill(i) !== 'empty'"
              class="star-fg"
              :class="{ 'star-fg--half': starFill(i) === 'half' }"
            >
              <Star :size="size" fill="currentColor" />
            </span>
          </span>
        </span>
      </div>
    </div>
    <span v-if="showLabel" class="star-rating__label" :class="{ 'star-rating__label--scored': displayValue > 0 }">
      {{ scoreText }}
    </span>
    <button
      v-if="localValue > 0 && !disabled"
      type="button"
      class="star-rating__clear"
      :title="$t('清除评分')"
      :aria-label="$t('清除评分')"
      @click="clearRating"
    >
      <X :size="12" />
    </button>
  </div>
</template>

<style scoped>
.star-rating {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.star-rating__slider {
  display: inline-flex;
  align-items: center;
  outline: none;
  border-radius: 6px;
}
.star-rating__slider:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.star-rating--disabled {
  opacity: 0.6;
  pointer-events: none;
}
.star-rating__stars {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.star-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  border-radius: 4px;
  cursor: pointer;
  user-select: none;
  transition: transform var(--t-fast) ease;
}
.star-btn:hover {
  transform: scale(1.12);
}
.star-wrap {
  position: relative;
  display: inline-block;
  line-height: 0;
}
.star-bg {
  color: var(--text-faint);
}
.star-fg {
  position: absolute;
  inset: 0;
  overflow: hidden;
  color: var(--warning-ink, var(--warning));
  pointer-events: none;
}
.star-fg--half {
  width: 50%;
}
.star-rating__label {
  font-size: 12px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  min-width: 38px;
}
.star-rating__label--scored {
  color: var(--warning-ink, var(--warning));
  font-weight: 500;
}
.star-rating__clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 999px;
  color: var(--text-faint);
  transition: background var(--t-fast) ease, color var(--t-fast) ease;
}
.star-rating__clear:hover {
  background: var(--hover-surface);
  color: var(--text-main);
}
</style>
