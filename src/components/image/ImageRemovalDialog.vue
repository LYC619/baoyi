<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { X } from 'lucide-vue-next'
import { tr } from '@/i18n'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import type { ImageRemovalPreview } from '@/types/image'

const props = defineProps<{
  ids: string[]
}>()

const emit = defineEmits<{
  close: []
  changed: [result: { removed: number; trashed: number }]
  busy: [boolean]
}>()

const dialog = ref<HTMLDialogElement>()
const choice = ref<'record' | 'both'>('record')
const busy = ref(false)
const loadingPreview = ref(true)
const failure = ref('')
const outcomeWarnings = ref<string[]>([])
const outcomeSummary = ref('')
const preview = ref<ImageRemovalPreview | null>(null)
const { error, success } = useToast()

const canDeleteFiles = computed(() => Boolean(preview.value?.canDeleteAnyFiles))
const blockedItems = computed(() => (preview.value?.items || []).filter(i => !i.canDeleteFiles))
const deletableItems = computed(() => (preview.value?.items || []).filter(i => i.canDeleteFiles))
const hasPartialOutcome = computed(() => outcomeWarnings.value.length > 0)

const loadPreview = latestOnly(async () => {
  if (!props.ids.length) return null
  return window.baoyi.image.removePreview([...props.ids])
})

async function refresh() {
  loadingPreview.value = true
  failure.value = ''
  outcomeWarnings.value = []
  outcomeSummary.value = ''
  try {
    const res = await loadPreview()
    if (res === STALE) return
    preview.value = res
    if (!res?.canDeleteAnyFiles && choice.value === 'both') choice.value = 'record'
  } catch (cause) {
    preview.value = null
    failure.value = errorMessage(cause)
  } finally {
    loadingPreview.value = false
  }
}

watch(() => props.ids.join(','), () => void refresh(), { immediate: true })

onMounted(() => {
  dialog.value?.showModal()
})

function cancel() {
  if (busy.value) return
  dialog.value?.close()
  emit('close')
}

async function apply() {
  if (busy.value || loadingPreview.value || !preview.value?.token || !preview.value.items.length) return
  busy.value = true
  emit('busy', true)
  failure.value = ''
  outcomeWarnings.value = []
  outcomeSummary.value = ''
  try {
    const deleteFiles = choice.value === 'both' && canDeleteFiles.value
    const result = await window.baoyi.image.removeBatch(preview.value.token, deleteFiles)
    if (result.removed > 0) {
      const msg = deleteFiles
        ? tr('已移除 {p0} 项并将 {p1} 个原位置移入回收站', { p0: result.removed, p1: result.trashed })
        : tr('已从图片库移除 {p0} 条记录（本地文件已保留）', { p0: result.removed })
      emit('changed', { removed: result.removed, trashed: result.trashed })
      if (result.warnings.length) {
        outcomeSummary.value = msg
        outcomeWarnings.value = result.warnings
      } else {
        success(msg)
        dialog.value?.close()
        emit('close')
      }
    } else if (result.warnings.length) {
      outcomeWarnings.value = result.warnings
      failure.value = tr('所选条目未能移除，请查看下方原因')
    } else {
      error(tr('没有可移除的条目'))
    }
  } catch (cause) {
    failure.value = errorMessage(cause)
    error(failure.value)
  } finally {
    busy.value = false
    emit('busy', false)
  }
}
</script>

<template>
  <dialog ref="dialog" class="im-removal" :aria-label="$t('移除或删除图片资源')" @cancel.prevent="cancel" @click.self="cancel">
    <header class="im-removal__head">
      <h2>{{ $t('移除或删除') }}</h2>
      <button type="button" class="im-icon" :disabled="busy" :aria-label="$t('关闭')" :title="$t('关闭')" @click="cancel">
        <X :size="18" />
      </button>
    </header>

    <template v-if="hasPartialOutcome">
      <div class="im-removal__preview">
        <p v-if="outcomeSummary" class="im-removal__summary">{{ outcomeSummary }}</p>
        <p class="im-removal__warn">{{ $t('以下条目未能完成或已跳过（共 {p0} 项）：', { p0: outcomeWarnings.length }) }}</p>
        <ul class="im-removal__list">
          <li v-for="(w, idx) in outcomeWarnings" :key="idx">
            <span>{{ w }}</span>
          </li>
        </ul>
      </div>
      <p v-if="failure" class="im-removal__error" role="alert">{{ $systemMessage(failure) }}</p>
      <footer class="im-removal__foot">
        <button type="button" class="btn btn--primary" @click="cancel">{{ $t('完成') }}</button>
      </footer>
    </template>

    <template v-else>
      <div class="im-removal__options" role="radiogroup" :aria-label="$t('删除方式')">
        <label class="im-removal__card" :class="{ selected: choice === 'record', disabled: loadingPreview }">
          <input v-model="choice" type="radio" value="record" :disabled="busy || loadingPreview" />
          <div>
            <strong>{{ $t('仅删除库内记录') }}</strong>
            <p>{{ $t('从抱一图片库移除，保留硬盘上的所有原图、归档包与文件夹。') }}</p>
          </div>
        </label>

        <label
          class="im-removal__card im-removal__card--danger"
          :class="{ selected: choice === 'both', disabled: loadingPreview || !canDeleteFiles }"
        >
          <input v-model="choice" type="radio" value="both" :disabled="busy || loadingPreview || !canDeleteFiles" />
          <div>
            <strong>{{ $t('同时删除记录与本地原文件') }}</strong>
            <p v-if="loadingPreview">
              {{ $t('正在检查所选条目的本地文件与目录权限…') }}
            </p>
            <p v-else-if="canDeleteFiles">
              {{ $t('从库中移除，并将所选作品文件夹或归档包送入系统回收站（可在回收站恢复）。') }}
            </p>
            <p v-else>
              {{ blockedItems[0]?.blockedReason || $t('当前所选条目无可安全删除的本地独立目录；请使用上方「仅删除库内记录」。') }}
            </p>
          </div>
        </label>
      </div>

      <div v-if="loadingPreview" class="im-removal__preview">
        <p class="im-removal__summary" role="status">{{ $t('正在检查所选条目的本地文件…') }}</p>
      </div>
      <div v-else-if="preview" class="im-removal__preview">
        <p class="im-removal__summary">
          {{
            choice === 'both'
              ? $t('预计移入回收站 {p0} 处本地文件/文件夹（共 {p1} 张/页）', {
                  p0: deletableItems.length,
                  p1: deletableItems.reduce((n, i) => n + i.pageCount, 0)
                })
              : $t('将移除 {p0} 条库内记录，硬盘原文件保持不动', { p0: preview.items.length })
          }}
        </p>
        <ul class="im-removal__list">
          <li v-for="entry in preview.items.slice(0, 8)" :key="entry.id">
            <strong>{{ entry.name }}</strong>
            <span class="mono">{{ entry.path }}</span>
            <small v-if="choice === 'both' && !entry.canDeleteFiles" class="im-removal__warn">
              {{ $t('受保护，将整条跳过（记录与文件均保留）：') }}{{ entry.blockedReason }}
            </small>
          </li>
        </ul>
        <p v-if="preview.items.length > 8" class="im-removal__more">
          {{ $t('另有 {p0} 项未展开显示', { p0: preview.items.length - 8 }) }}
        </p>
      </div>

      <p v-if="failure" class="im-removal__error" role="alert">
        {{ $systemMessage(failure) }}
        <button v-if="!preview" type="button" class="btn btn--ghost" :disabled="loadingPreview" @click="refresh">
          {{ $t('重试') }}
        </button>
      </p>

      <footer class="im-removal__foot">
        <button type="button" class="btn btn--ghost" :disabled="busy" @click="cancel">{{ $t('取消') }}</button>
        <button
          type="button"
          class="btn"
          :class="choice === 'both' ? 'btn--danger' : 'btn--primary'"
          :disabled="busy || loadingPreview || !preview?.items.length || !preview?.token"
          @click="apply"
        >
          {{
            busy
              ? $t('正在处理…')
              : choice === 'both'
                ? $t('确认移入回收站并移除')
                : $t('确认移除记录')
          }}
        </button>
      </footer>
    </template>
  </dialog>
</template>

<style scoped>
.im-removal {
  width: min(580px, calc(100vw - 32px));
  max-height: calc(100vh - 48px);
  padding: 22px 24px;
  border: 1px solid var(--divider-strong);
  border-radius: 12px;
  background: var(--bg-elevated);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
}
.im-removal::backdrop {
  background: var(--overlay);
  backdrop-filter: blur(3px);
}
.im-removal__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
}
.im-removal__head h2 {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
}
.im-removal__options {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.im-removal__card {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 13px 15px;
  border: 1px solid var(--divider);
  border-radius: 10px;
  background: var(--bg-card);
  cursor: pointer;
  transition: border-color var(--t-fast), background var(--t-fast);
}
.im-removal__card input {
  margin-top: 3px;
  accent-color: var(--accent);
}
.im-removal__card strong {
  display: block;
  font-size: 14px;
  font-weight: 600;
}
.im-removal__card p {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--text-sub);
  line-height: 1.5;
}
.im-removal__card.selected {
  border-color: var(--accent);
  background: var(--active-surface);
}
.im-removal__card--danger.selected {
  border-color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, var(--bg-card));
}
.im-removal__card--danger.selected input {
  accent-color: var(--danger);
}
.im-removal__card.disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.im-removal__preview {
  margin-top: 14px;
  padding: 12px 14px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--bg-card);
}
.im-removal__summary {
  margin: 0 0 8px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-main);
}
.im-removal__list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 160px;
  overflow: auto;
}
.im-removal__list li {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
}
.im-removal__list strong {
  font-weight: 500;
}
.im-removal__list span {
  font-size: 11px;
  color: var(--text-faint);
  overflow-wrap: anywhere;
}
.im-removal__warn {
  color: var(--warning-ink, var(--warning));
  font-size: 11.5px;
  margin: 0 0 6px;
}
.im-removal__more {
  margin: 8px 0 0;
  font-size: 11.5px;
  color: var(--text-sub);
}
.im-removal__error {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 12px 0 0;
  color: var(--danger);
  font-size: 12.5px;
}
.im-removal__foot {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 18px;
}
</style>
