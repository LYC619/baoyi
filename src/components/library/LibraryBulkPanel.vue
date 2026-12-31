<script setup lang="ts">
import { tr } from "../../i18n/index.ts"

import { confirmDialog } from '@/composables/useDialog'
import { computed, nextTick, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { X } from 'lucide-vue-next'
import { useBulkOperation, type BulkItem } from '@/composables/useBulkOperation'
import { useToast } from '@/composables/useToast'
import TagEditor from '@/components/ui/TagEditor.vue'
import { normalizeTagList } from '@/utils/tags'
import {
  previewSoftwareCategoryChanges,
  categoryMoveConfirmation,
  type SoftwareCategoryMove,
} from '@/utils/softwareCategory'
import type { GameRemovalPreview } from '@/types'
import { errorMessage } from '@/utils'

const props = defineProps<{
  kind: 'software' | 'game' | 'project'
  items: BulkItem[]
  ids: string[]
  categories: string[]
  existingTags?: string[]
  selectedTags?: string[]
  pending?: boolean
}>()
const emit = defineEmits<{
  all: []
  clear: []
  close: []
  refresh: []
  organize: [ids: string[]]
  busy: [value: boolean]
  completed: [failedIds: string[]]
}>()

const operation = useBulkOperation()
const { processed, total, succeeded, failures } = operation
const preparing = ref(false)
const action = ref('category')
const value = ref('')
const tagDraft = ref<string[]>([])
const confirming = ref(false)
const lastLabel = ref('')
const { toast, success, error: toastError } = useToast()
const gameRemovePreview = ref<GameRemovalPreview | null>(null)
const gameRemoveDialog = ref<HTMLDialogElement>()
const gameRemoveBusy = ref(false)
const gameRemoveMode = ref<'library' | 'files' | ''>('')
const gameRemoveError = ref('')
const gameRemoveExpired = ref(false)
const gameRemoveBackdropDown = ref(false)
const busy = computed(() => preparing.value || operation.busy.value || gameRemoveBusy.value)

const actions = computed(() => [
  { value: 'category', label: tr('修改分类') },
  { value: 'tags', label: tr('添加标签') },
  { value: 'set-tags', label: tr('设置标签（覆盖）'), shortLabel: tr('设置标签') },
  { value: 'remove-tags', label: tr('移除标签') },
  ...(props.kind === 'game'
    ? [
        { value: 'play_status', label: tr('修改游玩状态') },
        { value: 'organize', label: tr('整理目录（按分类移动）'), shortLabel: tr('整理目录') }
      ]
    : []),
  ...(props.kind === 'project'
    ? [
        { value: 'group', label: tr('修改分组') },
        { value: 'state', label: tr('修改状态') },
        { value: 'pin', label: tr('置顶') },
        { value: 'unpin', label: tr('取消置顶') },
      ]
    : [
        { value: 'favorite', label: tr('加入收藏') },
        { value: 'unfavorite', label: tr('取消收藏') },
      ]),
  { value: 'remove', label: tr('移出资料库') },
  ...(props.kind === 'game' ? [{ value: 'remove-files', label: tr('移出并删除本地文件（进回收站）'), shortLabel: tr('移出并删文件') }] : []),
])

const isTagAction = computed(() => ['tags', 'set-tags', 'remove-tags'].includes(action.value))
const tagSuggestions = computed(() =>
  action.value === 'remove-tags'
    ? normalizeTagList([...(props.selectedTags ?? []), ...(props.existingTags ?? [])])
    : normalizeTagList([...(props.existingTags ?? []), ...(props.selectedTags ?? [])])
)
const activeAction = computed(() => actions.value.find((item) => item.value === action.value))
const label = computed(() => activeAction.value?.label || '')
const submitActionLabel = computed(() => activeAction.value?.shortLabel || activeAction.value?.label || '')
const needsValue = computed(() => ['category', 'state', 'play_status'].includes(action.value))
const canRun = computed(() => {
  if (props.ids.length === 0) return false
  if (action.value === 'tags' || action.value === 'remove-tags') return tagDraft.value.length > 0
  if (action.value === 'set-tags') return true
  return !needsValue.value || !!value.value.trim()
})

watch(action, () => {
  value.value = ''
  tagDraft.value = []
  confirming.value = false
  operation.reset()
})
watch(
  () => [props.pending, props.ids.join('\0')],
  () => {
    confirming.value = false
  }
)
watch(busy, (v) => emit('busy', v), { flush: 'sync' })
onBeforeRouteLeave(() => {
  if (busy.value) {
    toast(tr("正在保存所选项目，请稍后再离开"))
    return false
  }
  return true
})

async function closeGameRemoveDialog() {
  if (gameRemoveBusy.value) return
  gameRemoveDialog.value?.close()
  gameRemovePreview.value = null
  gameRemoveError.value = ''
  gameRemoveExpired.value = false
  gameRemoveMode.value = ''
}

function onGameRemovePointerDown(event: PointerEvent) {
  gameRemoveBackdropDown.value = event.target === gameRemoveDialog.value
}

function onGameRemoveClick(event: MouseEvent) {
  const shouldClose = gameRemoveBackdropDown.value && event.target === gameRemoveDialog.value
  gameRemoveBackdropDown.value = false
  if (shouldClose) void closeGameRemoveDialog()
}

async function refreshGameRemovePreview() {
  const ids = gameRemovePreview.value?.items.map((item) => item.id) ?? [...props.ids]
  if (!ids.length || gameRemoveBusy.value) return
  gameRemoveBusy.value = true
  gameRemoveError.value = ''
  gameRemoveExpired.value = false
  try {
    gameRemovePreview.value = await window.baoyi.game.removePreview(ids)
  } catch (cause) {
    gameRemoveError.value = errorMessage(cause)
  } finally {
    gameRemoveBusy.value = false
  }
}

async function confirmGameRemove(deleteFiles: boolean) {
  const preview = gameRemovePreview.value
  if (!preview || gameRemoveBusy.value) return
  gameRemoveBusy.value = true
  gameRemoveMode.value = deleteFiles ? 'files' : 'library'
  gameRemoveError.value = ''
  gameRemoveExpired.value = false
  try {
    const res = await window.baoyi.game.removeBatch(preview.token, deleteFiles)
    gameRemoveDialog.value?.close()
    gameRemovePreview.value = null
    lastLabel.value = deleteFiles ? tr('移出并删文件') : tr('仅移出资料库')
    operation.setResult(
      res.removed + res.failed.length,
      res.removed,
      res.failed.map((f) => ({ id: f.id, name: f.name, message: f.error }))
    )
    if (res.removed > 0) {
      success(
        deleteFiles && res.trashed > 0
          ? tr('已移出 {p0} 款游戏，并将 {p1} 个本地目录/文件送入回收站（已备份存档完整保留）', { p0: res.removed, p1: res.trashed })
          : tr('已从资料库移出 {p0} 款游戏', { p0: res.removed })
      )
    }
    if (res.failed.length > 0) {
      toastError(tr('有 {p0} 款游戏未能移除，详情已列在下方', { p0: res.failed.length }))
    }
    emit('completed', res.failed.map((f) => f.id))
  } catch (cause) {
    const msg = errorMessage(cause)
    gameRemoveError.value = msg
    gameRemoveExpired.value = /过期|失效|重新检查|重新预览|切换/.test(msg)
  } finally {
    gameRemoveBusy.value = false
    gameRemoveMode.value = ''
  }
}

async function apply() {
  if (busy.value || props.pending || !canRun.value) return
  if (props.kind === 'game' && action.value === 'organize') {
    emit('organize', [...props.ids])
    return
  }
  if (props.kind === 'game' && action.value === 'remove-files') {
    operation.reset()
    gameRemoveError.value = ''
    gameRemoveExpired.value = false
    preparing.value = true
    try {
      gameRemovePreview.value = await window.baoyi.game.removePreview([...props.ids])
      await nextTick()
      if (gameRemoveDialog.value && !gameRemoveDialog.value.open) {
        gameRemoveDialog.value.showModal()
      }
    } catch (cause) {
      toastError(errorMessage(cause))
    } finally {
      preparing.value = false
    }
    return
  }
  if (action.value === 'remove' && !confirming.value) {
    confirming.value = true
    return
  }
  confirming.value = false
  const chosen = new Set(props.ids)
  const batch = props.items.filter((item) => chosen.has(item.id))
  const mode = action.value
  const text = value.value.trim()
  const chosenTags = normalizeTagList(tagDraft.value)
  let moves: SoftwareCategoryMove[] = []
  if (props.kind === 'software' && mode === 'category') {
    preparing.value = true
    try {
      moves = await previewSoftwareCategoryChanges(
        batch.map((item) => item.id),
        text
      )
      if (
        moves.length &&
        !(await confirmDialog({
          title: tr('确认同步调整整理目录？'),
          message: categoryMoveConfirmation(moves),
          confirmText: tr('确认调整'),
        }))
      ) {
        return
      }
    } catch (cause) {
      toast(errorMessage(cause))
      return
    } finally {
      preparing.value = false
    }
  }
  lastLabel.value = label.value
  await operation.run(batch, async (item) => {
    const api = window.baoyi[props.kind]
    if (mode === 'remove') {
      const result = await api.remove(item.id)
      if (result && 'ok' in result && !result.ok) throw new Error(result.message)
      return
    }
    const current = await api.get(item.id)
    if (!current) throw new Error(tr('条目已不存在，请刷新资料库'))
    const move = moves.find((m) => m.id === item.id)
    if (move) {
      const p = move.preview
      const result = await window.baoyi.organize.relocate(item.id, p.category, p.folder, p.from)
      if (!result.ok) throw new Error(result.message)
      return
    }
    const patch: Record<string, unknown> = {}
    if (mode === 'category') patch.category = text
    if (mode === 'tags') {
      patch.tags = normalizeTagList([...current.tags, ...chosenTags])
    }
    if (mode === 'set-tags') {
      patch.tags = chosenTags
    }
    if (mode === 'remove-tags') {
      const drop = new Set(chosenTags)
      patch.tags = current.tags.filter((tag: string) => !drop.has(tag))
    }
    if (mode === 'play_status') patch.play_status = text
    if (mode === 'favorite' || mode === 'unfavorite') patch.favorite = mode === 'favorite'
    if (mode === 'group') patch.group = text
    if (mode === 'state') patch.state = text
    if (mode === 'pin' || mode === 'unpin') patch.pinned = mode === 'pin'
    const updated = await api.update(item.id, patch)
    if (!updated) throw new Error(tr('条目未保存，请刷新后重试'))
  })
  emit(
    'completed',
    failures.value.map((item) => item.id)
  )
}
</script>

<template>
  <section class="library-bulk" :aria-label="$t('批量管理')" :aria-busy="busy">
    <header>
      <strong aria-live="polite" :title="$t('仅包含当前搜索与筛选结果；勾选卡片开始，Esc 可退出')">{{ $t("已选 {p0} / {p1} 项", {p0: (ids.length), p1: (items.length)}) }}</strong>
      <button class="btn btn--subtle" :disabled="busy || pending || !items.length" @click="emit('all')">{{ $t("全选当前结果") }}</button>
      <button v-if="ids.length" class="btn btn--subtle" :disabled="busy || !ids.length" @click="emit('clear')">{{ $t("清空选择") }}</button>
      <button class="btn btn--subtle bulk-close" :disabled="busy" @click="emit('close')">{{ $t("完成") }}</button>
    </header>
    <form v-if="ids.length || busy" @submit.prevent="apply">
      <fieldset :disabled="busy || pending">
        <label>{{ $t("操作") }}<select v-model="action" :aria-label="$t('批量操作')">
            <option v-for="option in actions" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </label>
        <label v-if="action === 'category'">{{ $t("目标分类") }}<select v-model="value" :aria-label="$t('批量分类')">
            <option value="" disabled>{{ $t("选择分类") }}</option>
            <option v-for="category in categories" :key="category" :value="category">{{ category }}</option>
          </select>
        </label>
        <div v-if="isTagAction" class="bulk-tags">
          <TagEditor
            v-model="tagDraft"
            compact
            :disabled="busy || pending"
            :suggestions="tagSuggestions"
            :placeholder="
              action === 'remove-tags'
                ? $t('选择或输入要移除的标签，回车添加')
                : action === 'set-tags'
                  ? $t('添加要统一设置的标签（留空将清空所选项标签），支持 一级/二级')
                  : $t('逐个添加标签回车确认，支持二级标签如 用途/C盘清理')
            "
          />
        </div>
        <label v-if="action === 'play_status'">{{ $t("游玩状态") }}<select v-model="value" :aria-label="$t('批量游玩状态')">
            <option value="" disabled>{{ $t("选择状态") }}</option>
            <option value="playing">{{ $t("在玩") }}</option>
            <option value="unplayed">{{ $t("想玩") }}</option>
            <option value="completed">{{ $t("通关") }}</option>
            <option value="shelved">{{ $t("搁置") }}</option>
          </select>
        </label>
        <label v-if="action === 'group'" class="bulk-value">{{ $t("分组名称") }}<input v-model="value" :aria-label="$t('批量分组')" :placeholder="$t('留空可取消分组')" maxlength="100" />
        </label>
        <label v-if="action === 'state'">{{ $t("目标状态") }}<select v-model="value" :aria-label="$t('批量状态')">
            <option value="" disabled>{{ $t("选择状态") }}</option>
            <option value="active">{{ $t("使用中") }}</option>
            <option value="maintaining">{{ $t("维护中") }}</option>
            <option value="paused">{{ $t("已暂停") }}</option>
            <option value="archived">{{ $t("已归档") }}</option>
          </select>
        </label>
        <button
          v-if="!confirming"
          class="btn"
          :class="action === 'remove' || action === 'remove-files' ? 'bulk-danger' : 'btn--primary'"
          type="submit"
          :disabled="!canRun"
        >
          {{
            preparing
              ? $t('生成预览中…')
              : operation.busy.value
                ? $t('处理中 {p0} / {p1}', { p0: processed, p1: total })
                : $t('{p0}（{p1} 项）', { p0: submitActionLabel, p1: ids.length })
          }}
        </button>
      </fieldset>
      <div v-if="confirming" class="bulk-confirm" role="alert">
        <span>{{ kind === 'software' ? $t('将 {p0} 项移出资料库。原文件保留，库内资料需要重新导入。整理目录里属于它们的链接会一并删除。确认继续？', { p0: ids.length }) : $t('将 {p0} 项移出资料库。原文件保留，库内资料需要重新导入。确认继续？', { p0: ids.length }) }}</span>
        <button class="btn bulk-danger" type="submit" :disabled="busy || pending">{{ $t("确认移出 {p0} 项", {p0: (ids.length)}) }}</button>
        <button class="btn btn--subtle" type="button" @click="confirming = false">{{ $t("取消") }}</button>
      </div>
    </form>
    <p v-if="pending" role="status">{{ $t("当前筛选结果尚未就绪，更新后可继续操作。") }}<button class="btn btn--subtle" :disabled="busy" @click="emit('refresh')">{{ $t("刷新结果") }}</button>
    </p>

    <p v-if="total" role="status">
      {{
        operation.busy.value
          ? $t('正在{p0}：{p1} / {p2}', {p0: lastLabel, p1: processed, p2: total})
          : $t('{p0}结束：成功 {p1} 项{p2}', {p0: lastLabel, p1: succeeded, p2: failures.length ? $t('，失败 {p0} 项；失败项已保留选择，可重试', {p0: failures.length}) : ''})
      }}
    </p>
    <Teleport to="body">
      <dialog
        v-if="gameRemovePreview"
        ref="gameRemoveDialog"
        class="game-remove-dialog"
        :aria-label="$t('确认移出游戏并删除本地文件')"
        @cancel.prevent="closeGameRemoveDialog"
        @keydown.stop
        @pointerdown="onGameRemovePointerDown"
        @click="onGameRemoveClick"
      >
        <header class="grd-head">
          <div class="grd-head__text">
            <h3>{{ $t('确认移出所选 {p0} 款游戏？', { p0: gameRemovePreview.items.length }) }}</h3>
            <p>
              {{
                gameRemovePreview.canDeleteAnyFiles
                  ? $t('本地游戏文件将送入系统回收站（可从回收站还原）；所有已备份的游戏存档将完整保留，不会被删除。')
                  : $t('所选游戏的本地路径目前均受保护，本次仅支持移出资料库记录；原文件与已备份的游戏存档均会完整保留。')
              }}
            </p>
          </div>
          <button
            type="button"
            class="grd-close"
            :aria-label="$t('关闭')"
            :disabled="gameRemoveBusy"
            @click="closeGameRemoveDialog"
          >
            <X :size="16" aria-hidden="true" />
          </button>
        </header>
        <div v-if="gameRemoveError" class="grd-error" role="alert">
          <span>{{ $systemMessage(gameRemoveError) }}</span>
          <button
            v-if="gameRemoveExpired"
            type="button"
            class="btn btn--subtle"
            :disabled="gameRemoveBusy"
            @click="refreshGameRemovePreview"
          >
            {{ $t('重新检查') }}
          </button>
        </div>
        <ul class="grd-list">
          <li v-for="item in gameRemovePreview.items" :key="item.id" :class="{ 'grd-item--protected': !item.canDeleteFiles }">
            <div class="grd-item__top">
              <strong>{{ item.name }}</strong>
              <span v-if="item.canDeleteFiles" class="grd-badge grd-badge--danger">
                {{ item.targetType === 'file' ? $t('将移入回收站（单文件）') : $t('将移入回收站（游戏文件夹）') }}
              </span>
              <span v-else class="grd-badge grd-badge--safe">{{ $t('受保护 · 仅移出库记录') }}</span>
              <span v-if="item.backupCount > 0" class="grd-badge grd-badge--keep">{{ $t('保留 {p0} 份存档备份', { p0: item.backupCount }) }}</span>
            </div>
            <small v-if="item.targetPath" class="grd-path mono">{{ item.targetPath }}</small>
            <small v-if="!item.canDeleteFiles && item.reason" class="grd-reason">{{ $systemMessage(item.reason) }}</small>
          </li>
        </ul>
        <footer class="grd-foot">
          <button type="button" class="btn btn--subtle" :disabled="gameRemoveBusy" @click="closeGameRemoveDialog">{{ $t('取消') }}</button>
          <button type="button" class="btn btn--ghost" :disabled="gameRemoveBusy" @click="confirmGameRemove(false)">
            {{ gameRemoveBusy && gameRemoveMode === 'library' ? $t('处理中…') : $t('仅移出资料库') }}
          </button>
          <button
            v-if="gameRemovePreview.canDeleteAnyFiles"
            type="button"
            class="btn bulk-danger"
            :disabled="gameRemoveBusy"
            @click="confirmGameRemove(true)"
          >
            {{ gameRemoveBusy && gameRemoveMode === 'files' ? $t('处理中…') : $t('移出并删除本地文件') }}
          </button>
        </footer>
      </dialog>
    </Teleport>
    <details v-if="failures.length" open class="bulk-errors">
      <summary>{{ $t("未完成的项目") }}</summary>
      <ul>
        <li v-for="item in failures" :key="item.id">
          <strong>{{ item.name }}</strong>：{{ $systemMessage(item.message) }}
        </li>
      </ul>
    </details>
  </section>
</template>

<style scoped>
.library-bulk {
  flex: none;
  max-height: 42vh;
  overflow: auto;
  margin: 0 20px 12px;
  padding: 8px 12px;
  background: var(--bg-card);
  border: 1px solid var(--divider);
  border-radius: var(--radius-card);
  color: var(--text-main);
}
header,
fieldset,
.bulk-confirm {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
}
header {
  margin-bottom: 0;
}
form {
  margin-top: 8px;
}
header strong {
  font-size: 13px;
  font-weight: 500;
}
.bulk-close {
  margin-left: auto;
}
fieldset {
  align-items: center;
  border: 0;
  padding: 0;
  min-width: 0;
  margin: 0;
}
label {
  display: flex;
  flex-direction:row;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-sub);
  min-width: 0;
}
.bulk-value {
  flex: 1;
  min-width: 150px;
  max-width: 330px;
}
.bulk-tags {
  flex: 1 1 320px;
  min-width: 240px;
  max-width: 560px;
}
input,
select {
  max-width: 100%;
  height: 34px;
  border: 1px solid var(--divider);
  border-radius: var(--radius-input);
  padding: 0 9px;
  background: var(--bg-main);
  color: var(--text-main);
}
label select,
label input {
  min-width: 0;
}
p {
  font-size: 12px;
  line-height: 1.6;
  margin: 10px 0 0;
}
.bulk-hint {
  color: var(--text-sub);
}
.bulk-danger {
  color: var(--danger);
  border: 1px solid var(--danger);
  background: transparent;
}
.bulk-danger:hover:not(:disabled) {
  background: var(--danger-bg);
}
.bulk-confirm {
  margin-top: 12px;
  font-size: 13px;
  line-height: 1.6;
}
.bulk-confirm span {
  flex-basis: 100%;
}
.bulk-errors {
  color: var(--danger);
  font-size: 12px;
  line-height: 1.7;
  margin-top: 10px;
}
.bulk-errors ul {
  padding-left: 20px;
  overflow-wrap: anywhere;
}
button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
@media (max-width: 1100px) {
  .library-bulk {
    margin-left: 12px;
    margin-right: 12px;
    padding: 10px;
  }
  header {
    gap: 6px;
  }
  header .btn {
    padding: 0 8px;
  }
}
.game-remove-dialog {
  width: min(640px, 92vw);
  max-height: 82vh;
  margin: auto;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  background: var(--bg-elevated);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
  overflow: hidden;
}
.game-remove-dialog[open] {
  display: flex;
  flex-direction: column;
}
.game-remove-dialog::backdrop {
  background: var(--overlay);
}
.grd-head {
  display: flex;
  flex-wrap: nowrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 20px 12px;
  border-bottom: 1px solid var(--divider);
}
.grd-head__text {
  min-width: 0;
  flex: 1;
}
.grd-head h3 {
  margin: 0 0 6px;
  font-size: 15px;
}
.grd-head p {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-sub);
}
.grd-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: var(--radius-input);
  background: transparent;
  color: var(--text-sub);
  cursor: pointer;
}
.grd-close:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-main);
}
.grd-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 12px 20px 0;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--danger-bg);
  color: var(--danger);
  font-size: 12.5px;
  line-height: 1.5;
}
.grd-list {
  list-style: none;
  margin: 0;
  padding: 12px 20px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.grd-list li {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--divider);
  background: var(--bg-main);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.grd-item--protected {
  border-color: color-mix(in srgb, var(--warning) 40%, var(--divider));
}
.grd-item__top {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 13px;
}
.grd-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
}
.grd-badge--danger { background: var(--danger-bg); color: var(--danger); }
.grd-badge--safe { background: var(--warning-bg); color: var(--warning-ink, var(--warning)); }
.grd-badge--keep { background: var(--success-bg); color: var(--success); }
.grd-path {
  font-size: 11.5px;
  color: var(--text-sub);
  overflow-wrap: anywhere;
}
.grd-reason {
  font-size: 12px;
  line-height: 1.5;
  color: var(--warning-ink, var(--warning));
  overflow-wrap: anywhere;
}
.grd-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 20px;
  border-top: 1px solid var(--divider);
  background: var(--bg-main);
}
</style>
