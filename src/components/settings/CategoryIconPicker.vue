<script setup lang="ts">
import { ref, computed } from 'vue'
import { X } from 'lucide-vue-next'
import { categoryIcon, ICON_NAMES } from '@/stores/categories'
import { tr } from '@/i18n'
defineProps<{ icon: string; name?: string }>()
const emit = defineEmits<{ pick: [string] }>()
const panel = ref<HTMLDialogElement>()
function choose(name: string) {
  panel.value?.close()
  emit('pick', name)
}
const labels = computed<Record<string, string>>(() => ({
  film: tr('影片'),
  tv: tr('剧集'),
  music: tr('音频'),
  flame: tr('火焰'),
  'book-open': tr('阅读'),
  'gamepad-2': tr('游戏'),
  'folder-kanban': tr('项目'),
  box: tr('通用'),
  folder: tr('文件夹'),
  bot: tr('机器人'),
  bug: tr('调试'),
  search: tr('检索'),
  'file-text': tr('文档'),
  'sliders-horizontal': tr('调节'),
  globe: tr('网络'),
  image: tr('图片'),
  clapperboard: tr('影视'),
  shield: tr('安全'),
  'sticky-note': tr('笔记'),
  'code-2': tr('代码'),
  'settings-2': tr('设置'),
  wrench: tr('工具'),
  inbox: tr('收件箱'),
  zap: tr('闪电')
}))
</script>
<template>
  <button
    type="button"
    class="icon-pick"
    :title="$t('更换图标')"
    :aria-label="$t('更换图标')"
    @click="panel?.showModal()"
  >
    <component :is="categoryIcon(icon)" :size="17" />
  </button>
  <dialog
    ref="panel"
    class="category-icons"
    :aria-label="name ? $t('为「{p0}」选择图标', { p0: name }) : $t('更换图标')"
    @click.self="panel?.close()"
  >
    <header class="category-icons__head">
      <span>{{ name ? $t('为「{p0}」选择图标', { p0: name }) : $t('选择图标') }}</span>
      <button type="button" class="category-icons__close" :title="$t('关闭')" :aria-label="$t('关闭')" @click="panel?.close()">
        <X :size="15" />
      </button>
    </header>
    <section>
      <button
        v-for="name in ICON_NAMES"
        :key="name"
        type="button"
        :aria-pressed="icon === name"
        :title="labels[name]"
        :aria-label="labels[name]"
        @click="choose(name)"
      >
        <component :is="categoryIcon(name)" :size="19" />
      </button>
    </section>
  </dialog>
</template>
<style scoped>
.icon-pick,
.category-icons button {
  display: grid;
  place-items: center;
  width: 36px;
  height: 34px;
  color: var(--text-sub);
  border-radius: var(--radius-btn);
}
.icon-pick {
  background: var(--bg-input);
  border: 1px solid var(--divider-strong);
}
.category-icons {
  margin: auto;
  background: var(--bg-elevated);
  padding: 0;
  border: 1px solid var(--divider);
  border-radius: var(--radius-pop);
  box-shadow: var(--shadow-pop);
}
.category-icons::backdrop {
  background: var(--overlay);
}
.category-icons__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px 8px;
  border-bottom: 1px solid var(--divider);
  font-size: var(--fs-tag);
  font-weight: 500;
  color: var(--text-sub);
}
.category-icons__close {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: var(--radius-btn);
  color: var(--text-faint);
}
.category-icons__close:hover {
  background: var(--hover-surface);
  color: var(--text-main);
}
section {
  display: grid;
  grid-template-columns: repeat(6, 36px);
  padding: 14px 16px 16px;
  gap: 6px;
}
button:hover,
.category-icons button[aria-pressed='true'] {
  background: var(--hover-surface);
  color: var(--accent-ink, var(--accent));
}
.category-icons button[aria-pressed='true'] {
  outline: 1px solid var(--accent);
}
</style>
