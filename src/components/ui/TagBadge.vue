<script setup lang="ts">
import { computed } from 'vue'
import { splitTag } from '@/utils/tags'

const props = withDefaults(
  defineProps<{
    label: string
    tone?: 'accent' | 'alt' | 'warning' | 'success' | 'muted'
    clickable?: boolean
  }>(),
  { tone: 'accent', clickable: false }
)

defineEmits<{ (e: 'click'): void }>()

const parsed = computed(() => splitTag(props.label))
</script>

<template>
  <component
    :is="clickable ? 'button' : 'span'"
    class="tag"
    :class="[`tag--${tone}`, { 'tag--clickable': clickable }]"
    :title="label"
    @click="clickable && $emit('click')"
  >
    <template v-if="parsed.isNested">
      <span class="tag__parent">{{ parsed.parent }}</span><span class="tag__sep">/</span><span class="tag__child">{{ parsed.child }}</span>
    </template>
    <template v-else>{{ label }}</template>
  </component>
</template>

<style scoped>
.tag {
  display: inline-block;
  vertical-align: middle;
  height: 20px;
  line-height: 20px;
  padding: 0 8px;
  border-radius: var(--radius-tag);
  font-size: var(--fs-tag);
  white-space: nowrap;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tag__parent {
  opacity: 0.72;
}

.tag__sep {
  opacity: 0.45;
  margin: 0 2px;
}

.tag--accent {
  background: var(--tag-bg);
  color: var(--tag-text);
}
.tag--alt {
  background: var(--tag-alt-bg);
  color: var(--tag-alt-text);
}
.tag--warning {
  background: var(--warning-bg);
  color: var(--warning-ink, var(--warning));
}
.tag--success {
  background: var(--success-bg);
  color: var(--success);
}
.tag--muted {
  background: var(--hover-surface);
  color: var(--text-sub);
}

.tag--clickable {
  cursor: pointer;
  transition: filter var(--t-fast) ease;
}
.tag--clickable:hover {
  filter: brightness(1.25);
}
</style>
