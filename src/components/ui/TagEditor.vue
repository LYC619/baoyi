<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Plus, X } from 'lucide-vue-next'
import { extractTagPrefixes, normalizeTag, normalizeTagList, splitTag } from '@/utils/tags'

const props = withDefaults(
  defineProps<{
    modelValue: string[]
    /** 已有标签池，用于联想和提取一级前缀 */
    suggestions?: string[]
    placeholder?: string
    disabled?: boolean
    compact?: boolean
    /** 不允许新建不在 suggestions 里的词（如批量移除标签场景） */
    pickOnly?: boolean
    ariaLabel?: string
  }>(),
  {
    suggestions: () => [],
    placeholder: '',
    disabled: false,
    compact: false,
    pickOnly: false,
    ariaLabel: ''
  }
)

const emit = defineEmits<{
  'update:modelValue': [tags: string[]]
}>()

const inputText = ref('')
const activePrefix = ref('')
const open = ref(false)
const activeIndex = ref(-1)
const inputEl = ref<HTMLInputElement | null>(null)

const currentSet = computed(() => new Set(props.modelValue))

const allKnownTags = computed(() => normalizeTagList([...props.suggestions, ...props.modelValue]))

const prefixes = computed(() => extractTagPrefixes(allKnownTags.value))

const candidateTags = computed(() => {
  const rawQuery = inputText.value.trim().toLowerCase()
  const prefix = activePrefix.value
  return allKnownTags.value
    .filter((tag) => !currentSet.value.has(tag))
    .filter((tag) => {
      if (prefix) {
        const parsed = splitTag(tag)
        if (!parsed.isNested || parsed.parent !== prefix) return false
        return !rawQuery || parsed.child.toLowerCase().includes(rawQuery) || tag.toLowerCase().includes(rawQuery)
      }
      return !rawQuery || tag.toLowerCase().includes(rawQuery)
    })
    .slice(0, 12)
})

watch([inputText, activePrefix], () => {
  activeIndex.value = -1
})

function commitTags(next: string[]): void {
  const normalized = normalizeTagList(next)
  emit('update:modelValue', normalized)
}

function addTag(raw: string): string[] {
  if (props.disabled) return [...props.modelValue]
  const trimmed = raw.trim()
  if (!trimmed) return [...props.modelValue]

  // 若用户直接粘贴了逗号/顿号分隔的多个标签，也友好拆开添加
  const pieces = trimmed.split(/[,，、\n]/).map((s) => s.trim()).filter(Boolean)
  const toAdd: string[] = []
  for (const piece of pieces) {
    const combined =
      activePrefix.value && !piece.includes('/') && !piece.includes('／')
        ? `${activePrefix.value}/${piece}`
        : piece
    const normalized = normalizeTag(combined)
    if (!normalized) continue
    if (props.pickOnly && !allKnownTags.value.includes(normalized)) continue
    if (!currentSet.value.has(normalized)) toAdd.push(normalized)
  }

  let next = [...props.modelValue]
  if (toAdd.length > 0) {
    next = normalizeTagList([...props.modelValue, ...toAdd])
    emit('update:modelValue', next)
  }
  inputText.value = ''
  activeIndex.value = -1
  return next
}

function flush(): string[] {
  return inputText.value.trim() ? addTag(inputText.value) : [...props.modelValue]
}

defineExpose({ flush })

function pickSuggestion(tag: string): void {
  if (props.disabled) return
  if (!currentSet.value.has(tag)) {
    commitTags([...props.modelValue, tag])
  }
  inputText.value = ''
  activeIndex.value = -1
  inputEl.value?.focus()
}

function removeTag(tag: string): void {
  if (props.disabled) return
  commitTags(props.modelValue.filter((t) => t !== tag))
}

function selectPrefix(prefix: string): void {
  activePrefix.value = activePrefix.value === prefix ? '' : prefix
  inputEl.value?.focus()
}

function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'ArrowDown') {
    if (!open.value) open.value = true
    if (candidateTags.value.length > 0) {
      e.preventDefault()
      activeIndex.value = (activeIndex.value + 1) % candidateTags.value.length
    }
    return
  }
  if (e.key === 'ArrowUp') {
    if (candidateTags.value.length > 0) {
      e.preventDefault()
      activeIndex.value = (activeIndex.value - 1 + candidateTags.value.length) % candidateTags.value.length
    }
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    if (activeIndex.value >= 0 && candidateTags.value[activeIndex.value]) {
      pickSuggestion(candidateTags.value[activeIndex.value])
    } else if (inputText.value.trim()) {
      addTag(inputText.value)
    }
    return
  }
  if (e.key === 'Escape') {
    open.value = false
    activeIndex.value = -1
    return
  }
  if (e.key === 'Backspace' && !inputText.value) {
    if (activePrefix.value) {
      activePrefix.value = ''
    } else if (props.modelValue.length > 0) {
      removeTag(props.modelValue[props.modelValue.length - 1])
    }
  }
}

function onBlur(event: FocusEvent): void {
  const nextTarget = event.relatedTarget
  const insideSelf = nextTarget instanceof Element && !!nextTarget.closest('.tag-editor')
  setTimeout(() => {
    open.value = false
    if (!insideSelf && inputText.value.trim()) {
      addTag(inputText.value)
    }
  }, 140)
}
</script>

<template>
  <div class="tag-editor" :class="{ 'tag-editor--compact': compact, 'tag-editor--disabled': disabled }">
    <div v-if="modelValue.length > 0" class="tag-editor__chips">
      <span v-for="tag in modelValue" :key="tag" class="tag-chip" :title="tag">
        <template v-if="splitTag(tag).isNested">
          <span class="tag-chip__parent">{{ splitTag(tag).parent }}</span>
          <span class="tag-chip__sep">/</span>
          <span class="tag-chip__child">{{ splitTag(tag).child }}</span>
        </template>
        <span v-else class="tag-chip__child">{{ tag }}</span>
        <button
          type="button"
          class="tag-chip__remove"
          :disabled="disabled"
          :aria-label="$t('移除标签 {p0}', { p0: tag })"
          @click="removeTag(tag)"
        >
          <X :size="11" />
        </button>
      </span>
    </div>

    <div v-if="!pickOnly && prefixes.length > 0" class="tag-editor__prefixes">
      <span class="tag-editor__prefix-label">{{ $t("二级前缀") }}</span>
      <button
        v-for="p in prefixes.slice(0, 8)"
        :key="p"
        type="button"
        class="prefix-pill"
        :class="{ on: activePrefix === p }"
        :disabled="disabled"
        :title="$t('点选后输入子标签即可自动生成「{p0}/...」', { p0: p })"
        @click="selectPrefix(p)"
      >
        {{ p }}/
      </button>
    </div>

    <div class="tag-editor__composer">
      <div class="tag-editor__input-wrap">
        <span v-if="activePrefix" class="tag-editor__active-prefix">
          <span>{{ activePrefix }}/</span>
          <button
            type="button"
            class="tag-editor__clear-prefix"
            :aria-label="$t('取消二级前缀')"
            @click="activePrefix = ''"
          >
            <X :size="10" />
          </button>
        </span>
        <input
          ref="inputEl"
          v-model="inputText"
          type="text"
          class="tag-editor__input"
          :aria-label="ariaLabel || undefined"
          :disabled="disabled"
          :placeholder="
            activePrefix
              ? $t('输入「{p0}」下的二级标签，回车添加', { p0: activePrefix })
              : (placeholder || $t('输入单个标签回车添加，支持用「/」建二级标签'))
          "
          spellcheck="false"
          @focus="open = true"
          @blur="onBlur"
          @keydown="onKeydown"
        />
      </div>

      <button
        v-if="!pickOnly"
        type="button"
        class="btn btn--ghost tag-editor__add"
        :disabled="disabled || !inputText.trim()"
        @click="addTag(inputText)"
      >
        <Plus :size="13" />{{ $t("添加") }}
      </button>

      <div v-if="open && candidateTags.length > 0" class="tag-editor__dropdown" role="listbox">
        <button
          v-for="(tag, idx) in candidateTags"
          :key="tag"
          type="button"
          role="option"
          class="tag-editor__option"
          :class="{ active: idx === activeIndex }"
          :aria-selected="idx === activeIndex"
          @mousedown.prevent="pickSuggestion(tag)"
        >
          <template v-if="splitTag(tag).isNested">
            <span class="tag-editor__opt-parent">{{ splitTag(tag).parent }}/</span><span>{{ splitTag(tag).child }}</span>
          </template>
          <template v-else>{{ tag }}</template>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tag-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.tag-editor--compact {
  gap: 6px;
}

.tag-editor__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.tag-chip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 100%;
  height: 24px;
  padding: 0 5px 0 9px;
  border-radius: var(--radius-tag);
  background: var(--tag-bg);
  color: var(--tag-text);
  font-size: var(--fs-tag);
  line-height: 1;
}

.tag-chip__parent {
  opacity: 0.72;
}

.tag-chip__sep {
  opacity: 0.48;
  margin: 0 1px;
}

.tag-chip__child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag-chip__remove {
  display: inline-grid;
  place-items: center;
  width: 16px;
  height: 16px;
  margin-left: 2px;
  border-radius: 50%;
  color: inherit;
  opacity: 0.65;
  transition: opacity var(--t-fast) ease, background var(--t-fast) ease;
}

.tag-chip__remove:hover:not(:disabled) {
  opacity: 1;
  background: var(--hover-surface);
}

.tag-editor__prefixes {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.tag-editor__prefix-label {
  font-size: 11px;
  color: var(--text-faint);
}

.prefix-pill {
  height: 20px;
  padding: 0 7px;
  border-radius: var(--radius-tag);
  border: 1px solid var(--divider);
  background: transparent;
  color: var(--text-sub);
  font-size: 11px;
  transition: background var(--t-fast) ease, color var(--t-fast) ease, border-color var(--t-fast) ease;
}

.prefix-pill:hover:not(:disabled) {
  color: var(--text-main);
  border-color: var(--accent);
}

.prefix-pill.on {
  background: var(--active-surface);
  border-color: var(--accent);
  color: var(--accent-ink, var(--accent));
}

.tag-editor__composer {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
}

.tag-editor__input-wrap {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 9px;
  border-radius: var(--radius-input);
  border: 1px solid var(--divider);
  background: var(--bg-main);
  transition: border-color var(--t-fast) ease;
}

.tag-editor__input-wrap:focus-within {
  border-color: var(--accent);
}

.tag-editor__active-prefix {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 20px;
  padding: 0 5px 0 7px;
  border-radius: var(--radius-tag);
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
  font-size: 11px;
  white-space: nowrap;
}

.tag-editor__clear-prefix {
  display: inline-grid;
  place-items: center;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  color: inherit;
  opacity: 0.75;
}

.tag-editor__clear-prefix:hover {
  opacity: 1;
}

.tag-editor__input {
  flex: 1;
  min-width: 80px;
  height: 100%;
  border: 0;
  background: transparent;
  color: var(--text-main);
  font-size: var(--fs-body);
  outline: none;
}

.tag-editor__input::placeholder {
  color: var(--text-faint);
}

.tag-editor__add {
  flex: none;
  height: 34px;
  padding: 0 10px;
}

.tag-editor__dropdown {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  z-index: 30;
  max-height: 196px;
  overflow-y: auto;
  padding: 4px;
  border-radius: var(--radius-input);
  background: var(--bg-elevated);
  border: 1px solid var(--divider);
  box-shadow: var(--shadow-pop);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tag-editor__option {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 6px 8px;
  border-radius: 6px;
  text-align: left;
  font-size: var(--fs-tag);
  color: var(--text-sub);
}

.tag-editor__option:hover,
.tag-editor__option.active {
  background: var(--hover-surface);
  color: var(--text-main);
}

.tag-editor__opt-parent {
  color: var(--text-faint);
}
</style>
