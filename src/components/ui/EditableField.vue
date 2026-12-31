<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'

const props = withDefaults(
  defineProps<{
    modelValue: string
    save: (value: string) => Promise<string | null>
    label?: string
    placeholder?: string
    multiline?: boolean
    mono?: boolean
    maxlength?: number
  }>(),
  { label: '', placeholder: '', multiline: false, mono: false }
)

const draft = ref(props.modelValue)
const persisted = ref(props.modelValue)
const edited = ref(false)
const pending = ref(0)
const latestSubmission = shallowRef<{ text: string; revision: number }>()
let revision = 0
watch(
  () => props.modelValue,
  (value) => {
    persisted.value = value
    if (!edited.value && !pending.value) draft.value = value
  }
)

const dirty = computed(() => draft.value !== (pending.value ? latestSubmission.value!.text : persisted.value))

function input(event: Event): void {
  draft.value = (event.target as HTMLInputElement | HTMLTextAreaElement).value
  edited.value = true
  revision++
}

/** 失焦或卸载时提交，避免每敲一个字就打一次库，也防止直接跳页丢失未失焦草稿 */
async function commit(): Promise<void> {
  if (!dirty.value) {
    if (!pending.value) edited.value = false
    return
  }
  const submission = { text: draft.value, revision }
  latestSubmission.value = submission
  pending.value++
  try {
    // 返回值就是这次提交的确认；即使规范化后 modelValue 未变，也能结束保存。
    const saved = await props.save(submission.text)
    if (latestSubmission.value !== submission || saved === null) return
    persisted.value = saved
    if (!edited.value || revision === submission.revision) {
      draft.value = saved
      edited.value = false
    }
  } catch (cause) {
    useToast().error(errorMessage(cause))
  } finally {
    pending.value--
  }
}

function revert(event: KeyboardEvent): void {
  draft.value = pending.value ? latestSubmission.value!.text : persisted.value
  edited.value = false
  ;(event.target as HTMLElement | null)?.blur()
}

function onSingleLineEnter(event: KeyboardEvent): void {
  if (event.isComposing) return
  ;(event.target as HTMLInputElement).blur()
}

onBeforeUnmount(commit)
defineExpose({ commit })
</script>

<template>
  <label class="field">
    <span v-if="label" class="field__label">{{ label }}</span>
    <textarea
      v-if="multiline"
      :value="draft"
      class="textarea"
      :class="{ mono }"
      :placeholder="placeholder"
      :maxlength="maxlength"
      spellcheck="false"
      @input="input"
      @blur="commit"
      @keydown.esc.prevent="revert"
      @keydown.ctrl.enter="($event.target as HTMLTextAreaElement).blur()"
    />
    <input
      v-else
      :value="draft"
      class="input"
      :class="{ mono }"
      :placeholder="placeholder"
      :maxlength="maxlength"
      spellcheck="false"
      @input="input"
      @blur="commit"
      @keydown.esc.prevent="revert"
      @keydown.enter="onSingleLineEnter"
    />
  </label>
</template>
