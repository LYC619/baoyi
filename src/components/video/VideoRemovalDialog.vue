<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { tr } from '@/i18n'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import type { VideoRemovalPreview, VideoRemovalRequest } from '@/types/video-management'
import { errorMessage, formatBytes, plain } from '@/utils'
const props = withDefaults(
  defineProps<{
    entries?: VideoRemovalRequest['entries']
    resourceIds: string[]
    episodeId?: string
    pending?: boolean
    canReleaseLocal?: boolean
    hasLocal?: boolean
    canDetach?: boolean
  }>(),
  { hasLocal: true }
)
const emit = defineEmits<{
  close: []
  changed: [string, VideoRemovalRequest['action']]
  busy: [boolean]
}>()
const dialog = ref<HTMLDialogElement>(),
  choice = ref('record'),
  busy = ref(false),
  failure = ref(''),
  preview = ref<VideoRemovalPreview | null>(null)
const { error, toast } = useToast()
const options = computed(() => [
  { key: 'record', name: tr('仅删除库内记录'), hint: props.hasLocal ? tr('从影视库移除，保留本地文件。') : tr('仅从影视库移除这条库内记录。'), disabled: false },
  ...(!props.entries
    ? [
        {
          key: 'files',
          name: tr('仅删除本地文件'),
          hint: !props.hasLocal
            ? tr('当前没有可删除的本地文件。')
            : props.canReleaseLocal
              ? tr('将专属文件移入回收站，保留在线收藏记录，随时可重新播放或下载。')
              : tr('视频移入回收站，库内记录保留。恢复或重新指定文件前无法播放。'),
          disabled: !props.hasLocal
        }
      ]
    : []),
  {
    key: 'both',
    name: tr('同时删除记录与本地文件'),
    hint: !props.hasLocal
      ? tr('当前没有可删除的本地文件；请使用上方「仅删除库内记录」。')
      : tr('从库中移除，专属文件移入回收站，共享文件保留。'),
    disabled: !props.hasLocal
  },
  ...(props.canDetach
    ? [
        {
          key: 'detach',
          name: tr('移出合集，作为独立视频'),
          hint: tr('文件位置和观看进度会保留，首页将显示独立条目。'),
          disabled: false
        }
      ]
    : [])
])
watch(
  () => props.hasLocal,
  (hasLocal) => {
    if (!hasLocal && (choice.value === 'files' || choice.value === 'both')) choice.value = 'record'
  },
  { immediate: true }
)
const request = computed<VideoRemovalRequest>(() => ({
  resourceIds: props.resourceIds,
  episodeId: props.episodeId,
  entries: props.entries,
  action:
    choice.value === 'files'
      ? props.canReleaseLocal
        ? 'release-local'
        : 'files-only'
      : choice.value === 'detach'
        ? 'detach'
        : 'remove',
  deleteLocal: ['files', 'both'].includes(choice.value)
}))
const read = latestOnly(async () =>
  props.pending ? null : window.baoyi.video.previewRemoval(plain(request.value))
)
async function inspect() {
  if (busy.value) return
  preview.value = null
  failure.value = ''
  try {
    const result = await read()
    if (result !== STALE) preview.value = result
  } catch (cause) {
    failure.value = errorMessage(cause)
    error(failure.value)
  }
}
watch([choice, () => props.pending, () => props.canReleaseLocal, () => props.hasLocal], inspect, {
  flush: 'sync'
})
onMounted(() => {
  dialog.value?.showModal()
  void inspect()
})
const disabled = computed(
  () =>
    busy.value ||
    props.pending ||
    !preview.value ||
    !options.value.some((o) => o.key === choice.value) ||
    (choice.value === 'files' &&
      !preview.value.files.some((f) => f.present && !f.shared && !f.preserveReason))
)
async function apply() {
  if (disabled.value || !preview.value) return
  busy.value = true
  emit('busy', true)
  try {
    const result = await window.baoyi.video.applyRemoval(plain(preview.value))
    if (result.warnings.length) toast(result.warnings.join('；'))
    emit('changed', result.detachedId, preview.value.request.action)
    emit('close')
  } catch (cause) {
    failure.value = errorMessage(cause)
    preview.value = null
    error(failure.value)
  } finally {
    busy.value = false
    emit('busy', false)
  }
}
</script>
<template>
  <dialog
    ref="dialog"
    class="video-removal"
    aria-labelledby="removal-title"
    @cancel.prevent="!busy && emit('close')"
  >
    <header>
      <h2 id="removal-title">{{ episodeId ? $t('管理这一集') : $t('删除或清理') }}</h2>
      <button
        class="btn btn--ghost"
        :disabled="busy"
        :title="$t('关闭')"
        :aria-label="$t('关闭')"
        @click="emit('close')"
      >
        {{ $t('关闭') }}
      </button>
    </header>
    <main>
      <label v-for="o in options" :key="o.key" :class="{ active: o.key === choice && !o.disabled, danger: o.key === 'both' && o.key === choice && !o.disabled, disabled: o.disabled }"
        ><input
          v-model="choice"
          type="radio"
          name="action"
          :aria-label="o.name"
          :value="o.key"
          :disabled="busy || o.disabled"
        /><span
          >{{ o.name }}<small>{{ o.hint }}</small></span
        ></label
      >
      <template v-if="preview"
        ><p>{{ preview.titles.join('、') }}</p>
        <ul>
          <li v-for="file in preview.files" :key="file.path">
            <span>{{ file.path }}</span
            ><small
              >{{
                file.preserveReason ||
                (file.shared
                  ? $t('共享，保留')
                  : !file.present
                    ? $t('已缺失')
                    : preview.request.deleteLocal
                      ? $t('移入回收站')
                      : $t('保留文件'))
              }}
              · {{ formatBytes(file.size) }}</small
            >
          </li>
        </ul>
      </template>
      <p v-if="failure" role="alert">{{ failure }}</p>
    </main>
    <footer>
      <button
        v-if="failure"
        class="btn btn--ghost"
        :title="$t('重新检查范围')"
        :aria-label="$t('重新检查范围')"
        @click="inspect"
      >
        {{ $t('重新检查范围') }}</button
      ><button
        class="btn btn--danger"
        :title="$t('确认处理所列内容')"
        :aria-label="$t('确认处理所列内容')"
        :disabled="disabled"
        @click="apply"
      >
        {{
          busy
            ? $t('正在处理…')
            : choice === 'files'
              ? $t('移入回收站')
              : choice === 'detach'
                ? $t('确认移出合集')
                : choice === 'both'
                  ? $t('删除记录并移入回收站')
                  : $t('确认移除记录')
        }}
      </button>
    </footer>
  </dialog>
</template>
<style scoped>
dialog {
  width: min(620px, 90vw);
  max-height: 85vh;
  margin: auto;
  padding: 20px;
  background: var(--bg-elevated);
  border: 1px solid var(--divider);
  border-radius: var(--radius-pop);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
}
dialog[open] {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
dialog::backdrop {
  background: var(--overlay);
}
header,
footer,
label {
  display: flex;
  align-items: center;
  gap: 12px;
}
header {
  justify-content: space-between;
}
h2 {
  font-size: var(--fs-h3);
}
main {
  overflow: auto;
  overflow-wrap: anywhere;
}
label {
  padding: 12px;
  background: var(--bg-card);
  border: 1px solid var(--divider);
  border-radius: var(--radius-card);
  margin-bottom: 8px;
  cursor: pointer;
}
label.active {
  border-color: var(--accent);
}
label.disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
label.danger {
  border-color: var(--danger);
  background: var(--danger-bg);
}
label.danger input {
  accent-color: var(--danger);
}
input {
  accent-color: var(--accent);
}
small {
  display: block;
  font-size: var(--fs-tag);
  color: var(--text-sub);
  margin-top: 4px;
  line-height: 1.5;
}
ul {
  padding: 0;
  list-style: none;
}
li {
  padding: 8px 0;
  border-bottom: 1px solid var(--divider);
}
footer {
  justify-content: flex-end;
}
</style>
