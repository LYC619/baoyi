<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { computed, onBeforeUnmount, ref, shallowRef, shallowReactive, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import { FileText, RefreshCw, Save } from 'lucide-vue-next'
import { ProjectNotesSession } from '@/utils/project-notes'
import type { ProjectItem } from '@/types/project'

const props = defineProps<{ item: ProjectItem }>()
const tick = ref(0)
const editor = shallowRef<ProjectNotesSession>()
const nextInput = ref<HTMLTextAreaElement>()
const state = computed(() => {
  void tick.value
  return editor.value!
})
const status = computed(() =>
  state.value.saving
    ? tr('正在保存…')
    : state.value.error
      ? tr('保存未完成')
      : state.value.loading
        ? tr('正在载入…')
        : state.value.dirty
          ? tr('尚未保存')
          : state.value.loaded
            ? tr('已保存到本机')
            : tr('尚未载入')
)

watch(
  () => props.item.id,
  (id) => {
    editor.value?.dispose()
    editor.value = shallowReactive(new ProjectNotesSession(id, window.baoyi.workspace.timeline, () => tick.value++))
    void editor.value.load()
  },
  { immediate: true }
)

function focusNext() {
  nextInput.value?.focus()
}
function edit(field: 'current' | 'next', event: Event) {
  state.value.edit({ [field]: (event.target as HTMLTextAreaElement).value })
}
const flush = () => state.value.flush()
function saveOnBlur() {
  if (!state.value.error) void flush()
}

onBeforeRouteLeave(flush)
onBeforeRouteUpdate(flush)
const unsubscribe = window.baoyi.workspace.onChanged(() => void editor.value?.load())
function unloading(event: BeforeUnloadEvent) {
  if (editor.value?.dirty) {
    event.preventDefault()
    event.returnValue = ''
    void editor.value.flush()
  }
}
window.addEventListener('beforeunload', unloading)
onBeforeUnmount(() => {
  unsubscribe()
  window.removeEventListener('beforeunload', unloading)
  editor.value?.dispose()
})
defineExpose({ flush, focusNext })
</script>

<template>
  <section
    class="project-notes"
    :aria-label="$t('项目便签')"
    @compositionstart="state.composition(true)"
    @compositionend="state.composition(false)"
    @keydown.ctrl.enter.prevent.stop="flush"
  >
    <header>
      <div>
        <FileText :size="17" />
        <h3>{{ $t('接着上次继续') }}</h3>
      </div>
      <span role="status" :class="{ failed: state.error }">
        {{ status }}
        <small v-if="state.saved.updatedAt" class="saved-time">
          · {{ new Date(state.saved.updatedAt).toLocaleString($locale) }}
        </small>
      </span>
      <button class="pj-icon" :aria-label="$t('保存项目便签')" :disabled="state.saving || !state.dirty" @click="flush">
        <Save :size="16" />
      </button>
    </header>

    <div class="note-grid">
      <label>
        {{ $t('当前情况') }}
        <textarea
          :value="state.value.current"
          :disabled="!state.loaded"
          maxlength="4000"
          :placeholder="$t('上次做到哪里，有什么值得记住？')"
          @input="edit('current', $event)"
          @blur="saveOnBlur"
        />
      </label>
      <label>
        {{ $t('下一步') }}
        <textarea
          ref="nextInput"
          :value="state.value.next"
          :disabled="!state.loaded"
          maxlength="2000"
          :placeholder="$t('下次打开时，从哪一步开始？')"
          @input="edit('next', $event)"
          @blur="saveOnBlur"
        />
      </label>
    </div>

    <section v-if="state.error" class="note-error" role="alert">
      <p>{{ $systemMessage(state.error) }}</p>
      <button class="pj-button" @click="state.loaded ? flush() : state.load()">
        <RefreshCw :size="14" />{{ $t('重试') }}
      </button>
      <button v-if="state.loaded" class="pj-button" @click="state.compare()">{{ $t('比较最新内容') }}</button>
      <div v-if="state.latest" class="note-compare">
        <h4>{{ $t('当前保存的版本') }}</h4>
        <pre>{{ $t('当前情况：{p0}\n下一步：{p1}', { p0: state.latest.current, p1: state.latest.next }) }}</pre>
        <p>{{ $t('上方编辑区仍保留你的输入。选择要保存的版本后再继续。') }}</p>
        <button class="pj-button" @click="state.useLatest()">{{ $t('采用已保存版本') }}</button>
        <button class="pj-button pj-primary" @click="state.keepMine()">{{ $t('保留我的内容并保存') }}</button>
      </div>
    </section>
  </section>
</template>

<style scoped>
.project-notes { padding: 20px 24px; border-bottom: 1px solid var(--divider); }
header, header > div { display: flex; align-items: center; gap: 8px; }
header h3 { font-size: 14px; margin: 0; }
header > span { margin-left: auto; font-size: 11px; color: var(--text-faint); }
.saved-time { font-size: 10px; }
.note-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; margin-top: 14px; }
label { display: block; font-size: 12px; color: var(--text-sub); }
textarea {
  display: block; box-sizing: border-box; width: 100%; min-height: 112px; resize: vertical;
  margin-top: 7px; padding: 10px 12px; border: 1px solid var(--divider); border-radius: 7px;
  background: var(--bg-card); color: var(--text-main); font: inherit; font-size: 13px; line-height: 1.75;
}
textarea:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
h4 { font-size: 12px; margin: 16px 0 10px; }
.note-error { padding: 12px 0; font-size: 12px; color: var(--danger); }
.note-error .pj-button { margin: 0 8px 6px 0; }
.note-compare pre { max-height: 260px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text-sub); }
.failed { color: var(--danger); }
@media (max-width: 800px) {
  .project-notes { padding: 16px; }
  .note-grid { grid-template-columns: 1fr; gap: 12px; }
}
</style>
