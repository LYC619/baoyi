<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { errorMessage } from '@/utils'
import { ref } from 'vue'
import type { DocumentInsightCleanup } from '@/types/document-insight'
import { useArchiveAssistant } from '@/composables/useArchiveAssistant'

const error = ref('')
const message = ref('')
const busy = ref(false)
const cleanup = ref<DocumentInsightCleanup | null>(null)

async function maintain(kind: 'preview' | 'cleanup' | 'cache') {
  busy.value = true
  error.value = ''
  message.value = ''
  try {
    if (kind === 'preview') cleanup.value = await window.baoyi.archive.insights.cleanupPreview()
    else if (kind === 'cleanup' && cleanup.value) {
      const count = await window.baoyi.archive.insights.cleanup(cleanup.value.token)
      cleanup.value = null
      message.value = tr('已清理 {p0} 份生成稿，人工修订保留', { p0: count })
    } else if (kind === 'cache') {
      await window.baoyi.archive.insights.clearCache()
      message.value = tr('已清除本次来源核验缓存；下次查看会重新核对原文')
    }
  } catch (e) {
    error.value = errorMessage(e)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <details class="ws-card insight-settings">
    <summary>{{ $t("精读速览") }}</summary>
    <p>{{ $t("精读已改为归档助理的“文档精读”方法。按你的问题读取原文并给出引用，不再按分类自动生成或在导入后启动。") }}</p>
    <p class="ws-muted">{{ $t("以前的精读结果、人工修订与提炼会话继续保留。旧自动触发设置已停用。") }}</p>
    <button type="button" class="ws-button" @click="useArchiveAssistant().loadMethod('document-deep-reader')">
      {{ $t("在归档助理中使用文档精读") }}
    </button>
    <details class="insight-maintenance">
      <summary>{{ $t("精读数据维护") }}</summary>
      <p>{{ $t("正文没有持久提取缓存；来源核验缓存只在本次运行内保存。清理生成稿不会删除原文件、人工修订或提炼会话。") }}</p>
      <div>
        <button type="button" class="ws-button" :disabled="busy" @click="maintain('cache')">{{ $t("清除来源核验缓存") }}</button>
        <button type="button" class="ws-button" :disabled="busy" @click="maintain('preview')">{{ $t("预览生成稿清理") }}</button>
      </div>
      <div v-if="cleanup" role="status">
        <p>{{ $t("将删除 {p0} 份生成稿，保留 {p1} 份人工修订。此操作无法撤销；需要留存时请先导出资料库备份。", { p0: cleanup.generated, p1: cleanup.edited }) }}</p>
        <button type="button" class="ws-button" :disabled="busy || !cleanup.generated" @click="maintain('cleanup')">
          {{ $t("确认删除生成稿") }}
        </button>
        <button type="button" class="ws-button" :disabled="busy" @click="cleanup = null">{{ $t("取消") }}</button>
      </div>
    </details>
    <p v-if="error" class="ws-error" role="alert">{{ $systemMessage(error) }}</p>
    <p v-if="message" role="status">{{ message }}</p>
  </details>
</template>
<style scoped>
.insight-settings { font-size: 13px; line-height: 1.8; }
.insight-settings summary { cursor: pointer; font-weight: 600; }
</style>
