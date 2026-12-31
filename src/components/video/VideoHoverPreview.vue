<script setup lang="ts">
import { computed } from 'vue'
import { Play } from 'lucide-vue-next'
import { formatPosition } from '@/utils'
import type { VideoFrameState } from '@/types/video-preview'
const props = defineProps<{
  state: VideoFrameState | null
  message: string
  position: number
  index: number
  anchor?: { left: number; right: number; top: number; bottom: number; width: number; height: number } | null
}>()
const emit = defineEmits<{ play: []; seek: [number]; enter: []; leave: [] }>()
function seekByPointer(event: PointerEvent) {
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
  if (!box.width) return
  emit('seek', Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)))
}
function key(event: KeyboardEvent) {
  const positions: Record<string, number> = {
    Home: 0,
    End: 1,
    ArrowLeft: props.position - 0.05,
    ArrowRight: props.position + 0.05
  }
  if (!(event.key in positions)) return
  event.preventDefault()
  emit('seek', Math.max(0, Math.min(1, positions[event.key])))
}
const frameStyle = computed(() => ({
  backgroundImage: `url("${props.state?.url || ''}")`,
  backgroundSize: '600% 400%',
  backgroundPosition: `${(props.index % 6) * 20}% ${(Math.floor(props.index / 6) * 100) / 3}%`
}))
const popupStyle = computed<Record<string, string>>(() => {
  const rect = props.anchor
  if (!rect) return {} as Record<string, string>
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 820
  const width = Math.min(360, Math.max(300, Math.round(vw * 0.28)))
  const approxHeight = Math.round((width * 9) / 16) + 38
  const gap = 10
  let left = rect.right + gap
  if (left + width > vw - 12) {
    left = rect.left - width - gap
  }
  left = Math.max(12, Math.min(vw - width - 12, left))
  const idealTop = rect.top + (rect.height - approxHeight) / 2
  const top = Math.max(52, Math.min(vh - approxHeight - 16, idealTop))
  return {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
    width: `${width}px`
  }
})
</script>
<template>
  <Teleport to="body">
    <section
      class="video-hover"
      :class="{ 'video-hover--anchored': !!anchor }"
      :style="popupStyle"
      :aria-label="$t('视频悬浮预览')"
      @pointerenter="$emit('enter')"
      @pointerleave="$emit('leave')"
    >
      <div class="video-hover-picture" :style="state?.url ? frameStyle : {}" @pointermove="seekByPointer">
        <span v-if="!state?.url" role="status">{{
          message || state?.message || $t('正在准备预览截图…')
        }}</span>
      </div>
      <div
        class="video-hover-track"
        role="slider"
        tabindex="0"
        :aria-label="$t('预览时间')"
        :aria-valuenow="Math.round(position * (state?.duration || 0))"
        :aria-valuemin="0"
        :aria-valuemax="state?.duration || 0"
        @pointerdown.stop="seekByPointer"
        @pointermove="seekByPointer"
        @keydown="key"
      >
        <i :style="{ width: position * 100 + '%' }" />
      </div>
      <footer>
        <time
          >{{ formatPosition(state?.times[index] || 0) || '0:00' }} /
          {{ formatPosition(state?.duration || 0) || '0:00' }}</time
        >
        <button
          :title="$t('内置播放器从此帧试看')"
          :aria-label="$t('从此帧试看')"
          @pointerdown.stop
          @click.stop="$emit('play')"
        >
          <Play :size="14" />
        </button>
      </footer>
    </section>
  </Teleport>
</template>
<style scoped>
.video-hover {
  position: fixed;
  width: 340px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--radius-card);
  border: 1px solid var(--card-border);
  background: var(--bg-elevated);
  color: var(--media-ink);
  box-shadow: var(--shadow-pop);
  pointer-events: auto;
  z-index: 60;
}
.video-hover-picture {
  display: grid;
  place-items: center;
  width: 100%;
  aspect-ratio: 16/9;
  background-color: var(--media-scrim);
  background-repeat: no-repeat;
  font-size: var(--fs-tag);
  text-align: center;
  overflow: hidden;
}
.video-hover-track {
  height: 4px;
  background: var(--divider-strong);
}
.video-hover-track i {
  display: block;
  height: 100%;
  background: var(--accent);
}
footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 10px;
  font-size: var(--fs-tag);
  background: var(--media-scrim);
}
time {
  font-variant-numeric: tabular-nums;
}
button {
  pointer-events: auto;
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: var(--radius-btn);
  color: inherit;
}
button:hover {
  background: var(--accent);
  color: var(--accent-ink);
}
</style>
