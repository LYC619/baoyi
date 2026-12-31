<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import { ref, toRef, computed } from 'vue'
import { useDocumentCovers } from '@/composables/useDocumentCovers'
import type { DocumentItem } from '@/types/workspace'

const props = withDefaults(
  defineProps<{ item: DocumentItem; size?: 'list' | 'grid' | 'detail' }>(),
  { size: 'list' }
)
const element = ref<HTMLElement>()
const { cover, retry } = useDocumentCovers(
  toRef(props, 'item'),
  element,
  props.size === 'detail' ? 10 : 0
)
const media = computed(() =>
  ['pdf', 'png', 'jpg', 'jpeg'].includes(props.item.format)
)
const status = computed(() =>
  !props.item.available
    ? tr('原文件暂不可用')
    : cover.value.state === 'loading'
      ? tr('正在生成封面')
      : cover.value.reason || tr('首页预览待载入')
)

/** 按书名稳定映射低饱和东方雅色色相（黛蓝、竹青、赭石、松绿、玄紫、茶褐），明暗主题自适应 */
const BOOK_HUES = [212, 166, 28, 142, 255, 38, 192, 12]
const coverHue = computed(() => {
  let hash = 0
  for (const ch of props.item.name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return BOOK_HUES[hash % BOOK_HUES.length]
})
</script>

<template>
  <div
    ref="element"
    class="document-cover"
    :class="['cover-' + size, { 'cover--archive': item.submodule !== 'reading', 'cover--has-image': !!cover.url }]"
    :style="{ '--book-hue': coverHue }"
    :data-cover-state="cover.state"
    :data-cover-key="cover.key"
  >
    <img v-if="cover.url" :src="cover.url" :alt="item.name + $t('的首页封面')" />
    <div v-else class="cover-fallback" :title="cover.reason || item.name">
      <div class="cover-frame">
        <span class="cover-type">{{ item.typeName }}</span>
        <strong class="cover-book-title">{{ item.name }}</strong>
        <span class="cover-line" />
        <small class="cover-author">{{ media ? status : item.author || item.counterpart || $t('本地藏书') }}</small>
      </div>
    </div>
    <span class="cover-spine" aria-hidden="true" />
    <span class="cover-format">{{ item.format.toUpperCase() }}</span>
    <button
      v-if="cover.state === 'failed'"
      type="button"
      class="cover-retry"
      :aria-label="$t('重试封面 ') + item.name"
      @click.stop="retry"
    >{{ $t('重试') }}</button>
    <span
      v-if="media && ['failed', 'unavailable'].includes(cover.state)"
      class="cover-status"
      :title="status"
      :aria-label="status"
    >!</span>
  </div>
</template>

<style scoped>
.document-cover {
  --cover-tint: hsl(var(--book-hue, 210) 26% 24%);
  --cover-tint-deep: hsl(var(--book-hue, 210) 30% 17%);
  --cover-ink: hsl(var(--book-hue, 210) 28% 92%);
  --cover-sub-ink: hsl(var(--book-hue, 210) 18% 74%);
  --cover-rule: hsl(var(--book-hue, 210) 25% 65% / 0.28);
  position: relative;
  container-type: inline-size;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border-radius: 3px 6px 6px 3px;
  border: 1px solid color-mix(in srgb, var(--divider) 85%, #0003);
  background: var(--ws-paper);
  box-shadow:
    0 4px 12px rgb(0 0 0 / 0.16),
    2px 0 0 rgb(255 255 255 / 0.06),
    3px 2px 0 color-mix(in srgb, var(--bg-card) 88%, #000);
  color: var(--text-main);
}

:global(:root[data-theme='light'] .document-cover) {
  --cover-tint: hsl(var(--book-hue, 210) 32% 92%);
  --cover-tint-deep: hsl(var(--book-hue, 210) 28% 85%);
  --cover-ink: hsl(var(--book-hue, 210) 34% 20%);
  --cover-sub-ink: hsl(var(--book-hue, 210) 20% 40%);
  --cover-rule: hsl(var(--book-hue, 210) 26% 35% / 0.22);
  box-shadow:
    0 5px 14px rgb(15 23 42 / 0.1),
    2px 1px 0 var(--bg-card),
    3px 2px 0 var(--divider-strong);
}

:global(:root[data-skin='ink'][data-theme='light'] .document-cover) {
  --cover-tint: hsl(var(--book-hue, 190) 20% 91%);
  --cover-tint-deep: hsl(var(--book-hue, 190) 18% 85%);
  --cover-ink: #22201c;
  --cover-sub-ink: #5a554c;
  --cover-rule: rgba(44, 91, 99, 0.26);
  outline: 1px solid var(--cover-rule);
  outline-offset: -4px;
}

/* 左侧仿真精装书脊压槽与折痕微光 */
.cover-spine {
  position: absolute;
  inset: 0 auto 0 0;
  width: 10px;
  pointer-events: none;
  background: linear-gradient(
    90deg,
    rgb(255 255 255 / 0.18) 0%,
    rgb(255 255 255 / 0.05) 28%,
    rgb(0 0 0 / 0.22) 56%,
    rgb(255 255 255 / 0.08) 76%,
    transparent 100%
  );
  z-index: 2;
}

.document-cover img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  background: #fff;
}

.cover-list {
  width: 48px;
  height: 66px;
}

.cover-grid {
  width: 100%;
  aspect-ratio: 3 / 4;
}

.cover-detail {
  width: 158px;
  aspect-ratio: 3 / 4;
  margin: 0 auto;
}

.cover-fallback {
  width: 100%;
  height: 100%;
  padding: 8px 8px 8px 11px;
  background: linear-gradient(155deg, var(--cover-tint) 0%, var(--cover-tint-deep) 100%);
  color: var(--cover-ink);
  box-sizing: border-box;
}

.cover--archive .cover-fallback {
  background: linear-gradient(155deg, var(--ws-paper), var(--ws-tint));
  color: var(--text-main);
}

.cover-frame {
  width: 100%;
  height: 100%;
  border: 1px solid var(--cover-rule);
  border-radius: 2px 4px 4px 2px;
  padding: 8px 7px 14px;
  display: flex;
  flex-direction: column;
  text-align: left;
  box-sizing: border-box;
  overflow: hidden;
}

.cover--archive .cover-frame {
  border-color: var(--divider);
}

.cover-type {
  font-size: 10px;
  letter-spacing: 0.06em;
  color: var(--cover-sub-ink);
  margin-bottom: 8px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cover--archive .cover-type {
  color: var(--accent-ink, var(--accent));
}

.cover-book-title {
  font-family: var(--font-display, inherit);
  font-size: 14px;
  font-weight: 600;
  line-height: 1.48;
  color: inherit;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 4;
  line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow-wrap: anywhere;
}

.cover-line {
  height: 1px;
  width: 26px;
  background: var(--cover-rule);
  margin: auto 0 8px;
}

.cover-author {
  font-size: 10px;
  line-height: 1.4;
  color: var(--cover-sub-ink);
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
}

.cover--archive .cover-author {
  color: var(--text-sub);
}

.cover-format {
  position: absolute;
  right: 5px;
  bottom: 5px;
  z-index: 2;
  font-size: 9px;
  font-weight: 500;
  letter-spacing: 0.04em;
  padding: 1px 4px;
  border-radius: 3px;
  background: rgb(0 0 0 / 0.46);
  color: #f8fafc;
  backdrop-filter: blur(4px);
}

@container (max-width: 96px) {
  .cover-fallback {
    padding: 5px 5px 14px 8px;
  }
  .cover-frame {
    border: 0;
    padding: 2px;
    justify-content: center;
  }
  .cover-book-title {
    font-size: 11px;
    line-height: 1.32;
    -webkit-line-clamp: 3;
    line-clamp: 3;
  }
  .cover-type,
  .cover-line,
  .cover-author {
    display: none;
  }
}

.cover-list .cover-fallback {
  padding: 4px 4px 4px 6px;
}

.cover-list .cover-frame {
  border: 0;
  padding: 2px;
  justify-content: center;
}

.cover-list .cover-book-title {
  font-size: 9px;
  line-height: 1.35;
  -webkit-line-clamp: 3;
  line-clamp: 3;
}

.cover-list .cover-type,
.cover-list .cover-line,
.cover-list .cover-author,
.cover-list .cover-format {
  display: none;
}

.cover-retry {
  position: absolute;
  bottom: 22px;
  z-index: 3;
  background: var(--bg-main);
  border: 1px solid var(--divider);
  padding: 2px 6px;
  font-size: 10px;
  border-radius: 4px;
  color: var(--text-main);
}

.cover-status {
  position: absolute;
  top: 4px;
  right: 4px;
  z-index: 3;
  display: grid;
  place-items: center;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: var(--bg-main);
  color: var(--text-sub);
  font-size: 10px;
}
</style>
