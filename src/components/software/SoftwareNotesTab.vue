<script setup lang="ts">
import EditableField from '@/components/ui/EditableField.vue'
import TagBadge from '@/components/ui/TagBadge.vue'
import type { SoftwareItem } from '@/types'

defineProps<{
  item: SoftwareItem
  save: (patch: Partial<SoftwareItem>) => Promise<SoftwareItem | null>
  saveAlternatives: (raw: string) => Promise<string | null>
}>()
</script>

<template>
  <div
    id="software-panel-notes"
    role="tabpanel"
    aria-labelledby="software-tab-notes"
    tabindex="0"
    class="detail-panel detail-panel--notes"
  >
    <section class="panel">
      <h2 class="sec-title">{{ $t("为什么选它") }}</h2>
      <EditableField
        :model-value="item.why_choose"
        multiline
        :placeholder="$t('同类里为什么留下这一个')"
        :save="async value => (await save({ why_choose: value }))?.why_choose ?? null"
      />
    </section>
    <section class="panel">
      <h2 class="sec-title">{{ $t("使用场景") }}</h2>
      <EditableField
        :model-value="item.use_cases"
        multiline
        :placeholder="$t('什么时候会打开它')"
        :save="async value => (await save({ use_cases: value }))?.use_cases ?? null"
      />
    </section>
    <section class="panel">
      <h2 class="sec-title">{{ $t("个人笔记") }}</h2>
      <EditableField
        :model-value="item.notes"
        multiline
        :placeholder="$t('快捷键、配置位置、踩过的坑…')"
        :save="async value => (await save({ notes: value }))?.notes ?? null"
      />
    </section>
    <section class="panel">
      <h2 class="sec-title">{{ $t("替代的同类") }}</h2>
      <div v-if="item.alternatives.length" class="tag-row">
        <TagBadge v-for="a in item.alternatives" :key="a" :label="a" tone="muted" />
      </div>
      <EditableField
        :model-value="item.alternatives.join('、')"
        :placeholder="$t('被它替代掉的软件')"
        :save="saveAlternatives"
      />
    </section>
  </div>
</template>

<style scoped>
.sec-title {
  font-size: var(--fs-tag);
  font-weight: 500;
  letter-spacing: 0.5px;
  color: var(--text-faint);
  margin-bottom: 10px;
}
.tag-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}
</style>
