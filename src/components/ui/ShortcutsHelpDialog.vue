<script setup lang="ts">
import BaseDialog from '@/components/ui/BaseDialog.vue'

defineProps<{ open: boolean }>()
const emit = defineEmits<{ close: [] }>()
</script>

<template>
  <BaseDialog v-if="open" :title="$t('快捷键一览')" @close="emit('close')">
    <div class="shortcuts-grid">
      <section class="shortcuts-group">
        <h3>{{ $t('全局导航') }}</h3>
        <dl>
          <div><dt><kbd>Ctrl</kbd>+<kbd>1</kbd>…<kbd>6</kbd></dt><dd>{{ $t('快速切换前 6 个可见模块') }}</dd></div>
          <div><dt><kbd>Ctrl</kbd>+<kbd>K</kbd></dt><dd>{{ $t('聚焦当前页搜索（再次按下打开全局搜索）') }}</dd></div>
          <div><dt><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd></dt><dd>{{ $t('跨模块全局搜索跳转（Ctrl+回车可直启软件/游戏）') }}</dd></div>
          <div><dt><kbd>Ctrl</kbd>+<kbd>J</kbd></dt><dd>{{ $t('打开 / 收起归档助理') }}</dd></div>
          <div><dt><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd></dt><dd>{{ $t('打开 / 返回本地实用工具箱') }}</dd></div>
          <div><dt><kbd>Ctrl</kbd>+<kbd>,</kbd></dt><dd>{{ $t('打开 / 返回设置') }}</dd></div>
          <div><dt><kbd>Alt</kbd>+<kbd>←</kbd> / <kbd>→</kbd></dt><dd>{{ $t('页面后退 / 前进') }}</dd></div>
        </dl>
      </section>
      <section class="shortcuts-group">
        <h3>{{ $t('外观与隐私') }}</h3>
        <dl>
          <div><dt><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd></dt><dd>{{ $t('在当前风格内切换日间 / 夜间外观') }}</dd></div>
          <div><dt><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd></dt><dd>{{ $t('一键切换隐私保护（按已配置规则隐藏 / 恢复）') }}</dd></div>
          <div><dt><kbd>Ctrl</kbd>+<kbd>/</kbd></dt><dd>{{ $t('查看本快捷键一览') }}</dd></div>
        </dl>
      </section>
      <section class="shortcuts-group">
        <h3>{{ $t('阅读器与媒体') }}</h3>
        <dl>
          <div><dt><kbd>[</kbd> / <kbd>]</kbd></dt><dd>{{ $t('文库阅读器：上一章 / 下一章') }}</dd></div>
          <div><dt><kbd>F</kbd> / <kbd>T</kbd> / <kbd>N</kbd> / <kbd>B</kbd></dt><dd>{{ $t('文库阅读器：沉浸模式 / 目录 / 笔记 / 书签') }}</dd></div>
          <div><dt><kbd>/</kbd></dt><dd>{{ $t('聚焦当前模块搜索框') }}</dd></div>
        </dl>
      </section>
    </div>
  </BaseDialog>
</template>

<style scoped>
.shortcuts-grid {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.shortcuts-group h3 {
  margin: 0 0 8px;
  font-size: var(--fs-meta);
  font-weight: 500;
  color: var(--text-sub);
}
.shortcuts-group dl {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.shortcuts-group dl > div {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  font-size: var(--fs-body);
}
.shortcuts-group dt {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--text-sub);
}
.shortcuts-group dd {
  margin: 0;
  color: var(--text-main);
  text-align: right;
}
.shortcuts-group kbd {
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg-card);
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-main);
}
</style>
