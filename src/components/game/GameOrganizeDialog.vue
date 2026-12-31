<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { computed, onMounted, ref, watch } from 'vue'
import { AlertTriangle, CheckCircle, FolderOpen, FolderSync, Loader2, X } from 'lucide-vue-next'
import type { GameOrganizePreview, GameOrganizeResult } from '@/types'
import { useSettingsStore } from '@/stores/settings'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'

const props = defineProps<{
  ids?: string[]
}>()

const emit = defineEmits<{
  close: []
  done: [result: GameOrganizeResult]
}>()

const settings = useSettingsStore()
const { success, error: toastError, toast } = useToast()

const dialogRef = ref<HTMLDialogElement>()
const rootDir = ref(settings.settings.game_organize_root || '')
const loading = ref(false)
const applying = ref(false)
const error = ref('')
const preview = ref<GameOrganizePreview | null>(null)
const result = ref<GameOrganizeResult | null>(null)
const selectedIds = ref<string[]>([])
const hideAlready = ref(true)
let pointerDownOnBackdrop = false

const visibleItems = computed(() => {
  const list = preview.value?.items || []
  return hideAlready.value ? list.filter((item) => item.status !== 'already') : list
})

const readyItems = computed(() => (preview.value?.items || []).filter((item) => item.status === 'ready'))
const failedResultSteps = computed(() => (result.value?.steps || []).filter((s) => !s.ok))

onMounted(async () => {
  dialogRef.value?.showModal()
  if (rootDir.value) await loadPreview()
})

async function pickRoot() {
  if (loading.value || applying.value) return
  error.value = ''
  try {
    const picked = await window.baoyi.game.pickOrganizeRoot()
    if (!picked) return
    rootDir.value = picked
    await loadPreview()
  } catch (e) {
    error.value = errorMessage(e)
  }
}

async function saveAsDefault() {
  if (!rootDir.value) return
  try {
    await settings.patch({ game_organize_root: rootDir.value })
    success(tr('已设为默认游戏整理目标目录'))
  } catch (e) {
    error.value = errorMessage(e)
  }
}

async function loadPreview(options: { preserveResult?: boolean } = {}) {
  if (!rootDir.value) return
  loading.value = true
  error.value = ''
  if (!options.preserveResult) result.value = null
  try {
    const res = await window.baoyi.game.organizePreview(props.ids?.length ? props.ids : undefined, rootDir.value)
    preview.value = res
    selectedIds.value = res.items.filter((i) => i.status === 'ready').map((i) => i.id)
  } catch (e) {
    preview.value = null
    selectedIds.value = []
    error.value = errorMessage(e)
  } finally {
    loading.value = false
  }
}

watch(
  () => selectedIds.value.length,
  () => {
    if (error.value) error.value = ''
  }
)

function toggleSelectAllReady() {
  if (selectedIds.value.length === readyItems.value.length) {
    selectedIds.value = []
  } else {
    selectedIds.value = readyItems.value.map((i) => i.id)
  }
}

async function apply() {
  if (!selectedIds.value.length || !rootDir.value || applying.value) return
  applying.value = true
  error.value = ''
  try {
    const res = await window.baoyi.game.organizeApply([...selectedIds.value], rootDir.value)
    result.value = res
    if (res.moved > 0) {
      success(tr('已移动 {p0} 款游戏目录', { p0: res.moved }))
    }
    if (res.failed > 0) {
      toastError(tr('有 {p0} 款游戏未能移动，请查看下方原因', { p0: res.failed }))
    } else if (res.moved === 0 && res.skipped > 0) {
      toast(tr('所选游戏均已在目标目录，无需移动'))
    }
    emit('done', res)
    await loadPreview({ preserveResult: true })
  } catch (e) {
    error.value = errorMessage(e)
  } finally {
    applying.value = false
  }
}

function onDialogPointerDown(event: PointerEvent) {
  pointerDownOnBackdrop = event.target === dialogRef.value
}

function onDialogClick(event: MouseEvent) {
  if (pointerDownOnBackdrop && event.target === dialogRef.value && !applying.value) {
    close()
  }
  pointerDownOnBackdrop = false
}

function close() {
  if (applying.value) return
  dialogRef.value?.close()
  emit('close')
}
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialogRef"
      class="game-org-dialog"
      :aria-label="$t('整理游戏目录')"
      @keydown.stop
      @pointerdown="onDialogPointerDown"
      @click="onDialogClick"
      @cancel.prevent="close"
    >
      <header class="dlg-head">
        <div>
          <h2>
            {{ $t('整理游戏目录') }}
            <small class="dlg-scope">{{ props.ids?.length ? $t('（所选 {p0} 款）', { p0: props.ids.length }) : $t('（全部游戏）') }}</small>
          </h2>
          <p>{{ $t('按「目标根目录 / 游戏分类 / 原游戏文件夹」移动，自动更新启动路径、目录内关联文件与存档路径；每次移动均可在设置中一键撤销。') }}</p>
        </div>
        <button type="button" class="icon-close" :disabled="applying" :aria-label="$t('关闭')" @click="close">
          <X :size="16" />
        </button>
      </header>

      <div class="dlg-body">
        <div class="root-row">
          <div class="root-info">
            <span class="root-label">{{ $t('目标根目录') }}</span>
            <span class="root-path mono" :title="rootDir">{{ rootDir || $t('尚未选择目标根目录') }}</span>
          </div>
          <div class="root-actions">
            <button type="button" class="btn btn--ghost" :disabled="loading || applying" @click="pickRoot">
              <FolderOpen :size="14" />{{ rootDir ? $t('更换目录') : $t('选择目标目录') }}
            </button>
            <button
              v-if="rootDir && rootDir !== settings.settings.game_organize_root"
              type="button"
              class="btn btn--subtle"
              :disabled="loading || applying"
              @click="saveAsDefault"
            >
              {{ $t('设为默认') }}
            </button>
          </div>
        </div>

        <p v-if="error" class="dlg-error" role="alert">{{ $systemMessage(error) }}</p>

        <div v-if="result" class="dlg-result" :class="{ 'dlg-result--warn': result.failed > 0 }" role="status">
          <div class="dlg-result__head">
            <AlertTriangle v-if="result.failed > 0" :size="16" class="result-icon--warn" />
            <CheckCircle v-else :size="16" class="result-icon--ok" />
            <span>{{ $t('本次移动完成：成功 {p0} 款，跳过 {p1} 款，失败 {p2} 款。', { p0: result.moved, p1: result.skipped, p2: result.failed }) }}</span>
          </div>
          <ul v-if="failedResultSteps.length" class="dlg-result__failures">
            <li v-for="(step, idx) in failedResultSteps" :key="`${step.gameId}-${idx}`">
              <strong>{{ step.name }}</strong>：{{ $systemMessage(step.note) }}
            </li>
          </ul>
        </div>

        <div v-if="loading" class="dlg-loading">
          <Loader2 :size="18" class="spin" />
          <span>{{ $t('正在核对游戏目录与安全边界…') }}</span>
        </div>

        <template v-else-if="preview">
          <div class="summary-bar">
            <div class="summary-pills">
              <span class="pill pill--ready">{{ $t('可移动：{p0}', { p0: preview.ready }) }}</span>
              <span class="pill pill--already">{{ $t('已就位：{p0}', { p0: preview.already }) }}</span>
              <span v-if="preview.conflict" class="pill pill--warn">{{ $t('冲突：{p0}', { p0: preview.conflict }) }}</span>
              <span v-if="preview.blocked" class="pill pill--warn">{{ $t('受保护：{p0}', { p0: preview.blocked }) }}</span>
              <span v-if="preview.missing" class="pill pill--bad">{{ $t('缺失：{p0}', { p0: preview.missing }) }}</span>
            </div>
            <div class="summary-tools">
              <label v-if="preview.already > 0" class="filter-check">
                <input v-model="hideAlready" type="checkbox" />
                <span>{{ $t('仅显示待处理项') }}</span>
              </label>
              <button
                v-if="readyItems.length > 0"
                type="button"
                class="btn btn--subtle"
                :disabled="applying"
                @click="toggleSelectAllReady"
              >
                {{ selectedIds.length === readyItems.length ? $t('取消全选') : $t('全选可移动项') }}
              </button>
            </div>
          </div>

          <div class="item-scroll">
            <p v-if="preview.total === 0" class="empty-msg">
              {{ $t('当前范围内暂无可整理的游戏。') }}
            </p>
            <p v-else-if="!visibleItems.length" class="empty-msg">
              {{ $t('当前范围内的全部游戏均已在目标分类目录下，无需移动。') }}
            </p>
            <template v-for="item in visibleItems" :key="item.id">
              <label v-if="item.status === 'ready'" class="org-row org-row--ready org-row--selectable">
                <span class="org-row__check">
                  <input
                    v-model="selectedIds"
                    type="checkbox"
                    :value="item.id"
                    :disabled="applying"
                    :aria-label="$t('选择移动 {p0}', { p0: item.name })"
                  />
                </span>
                <div class="org-row__info">
                  <div class="org-row__title">
                    <strong>{{ item.name }}</strong>
                    <span class="cat-tag">{{ item.category }}</span>
                    <span v-if="item.scope === 'file'" class="cat-tag">{{ $t('安装包文件') }}</span>
                    <span class="vol-tag">
                      {{ item.sameVolume ? $t('同盘瞬移') : $t('跨盘校验复制') }}
                    </span>
                    <span class="status-tag status-tag--ready">{{ $t('可移动') }}</span>
                  </div>
                  <div class="org-row__paths mono">
                    <span :title="item.from">{{ item.from }}</span>
                    <span :title="item.to"> → {{ item.to }}</span>
                  </div>
                </div>
              </label>
              <div v-else class="org-row" :class="'org-row--' + item.status">
                <span class="org-row__check"><span class="check-placeholder" /></span>
                <div class="org-row__info">
                  <div class="org-row__title">
                    <strong>{{ item.name }}</strong>
                    <span class="cat-tag">{{ item.category }}</span>
                    <span v-if="item.scope === 'file'" class="cat-tag">{{ $t('安装包文件') }}</span>
                    <span class="status-tag" :class="'status-tag--' + item.status">
                      {{
                        item.status === 'already'
                          ? $t('已就位')
                          : item.status === 'conflict'
                            ? $t('冲突')
                            : item.status === 'missing'
                              ? $t('路径缺失')
                              : $t('已保护')
                      }}
                    </span>
                  </div>
                  <div class="org-row__paths mono">
                    <span :title="item.from">{{ item.from }}</span>
                    <span v-if="item.status === 'conflict'" :title="item.to"> → {{ item.to }}</span>
                  </div>
                  <p v-if="item.reason" class="org-row__reason">{{ $systemMessage(item.reason) }}</p>
                </div>
              </div>
            </template>
          </div>
        </template>

        <p v-else class="empty-msg">{{ $t('请先点击上方「选择目标目录」指定游戏整理根目录，系统会先生成移动预览，确认后才会移动文件。') }}</p>
      </div>

      <footer class="dlg-foot">
        <span class="foot-note">{{ $t('系统目录、扫描根目录与多资源共用目录已自动保护，不会整体移动。') }}</span>
        <div class="foot-btns">
          <button type="button" class="btn btn--subtle" :disabled="applying" @click="close">{{ $t('关闭') }}</button>
          <button
            type="button"
            class="btn btn--primary"
            :disabled="!selectedIds.length || applying || loading"
            @click="apply"
          >
            <Loader2 v-if="applying" :size="14" class="spin" />
            <FolderSync v-else :size="14" />
            {{ applying ? $t('移动中…') : $t('确认移动（{p0} 款）', { p0: selectedIds.length }) }}
          </button>
        </div>
      </footer>
    </dialog>
  </Teleport>
</template>

<style scoped>
.game-org-dialog {
  width: min(820px, 92vw);
  max-height: 86vh;
  margin: auto;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  background: var(--bg-elevated);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
  overscroll-behavior: contain;
  overflow: hidden;
}
.game-org-dialog[open] {
  display: flex;
  flex-direction: column;
}
.game-org-dialog::backdrop {
  background: var(--overlay);
}
.dlg-head {
  flex: none;
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 14px;
  padding: 18px 20px 14px;
  border-bottom: 1px solid var(--divider);
}
.dlg-head h2 {
  margin: 0 0 4px;
  font-size: 16px;
}
.dlg-scope {
  font-size: 12.5px;
  font-weight: 400;
  color: var(--text-sub);
}
.dlg-head p {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-sub);
  line-height: 1.5;
}
.icon-close {
  border: 0;
  background: transparent;
  color: var(--text-sub);
  cursor: pointer;
  padding: 4px;
  border-radius: 6px;
}
.icon-close:hover:not(:disabled) {
  background: var(--hover-surface);
  color: var(--text-main);
}
.icon-close:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.dlg-body {
  flex: 1;
  min-height: 220px;
  padding: 16px 20px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.root-row {
  flex: none;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--bg-main);
}
.root-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}
.root-label {
  font-size: 11.5px;
  color: var(--text-sub);
}
.root-path {
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.root-actions {
  display: flex;
  gap: 8px;
  flex: none;
}
.dlg-error {
  flex: none;
  margin: 0;
  padding: 8px 12px;
  border-radius: 6px;
  background: var(--danger-bg);
  color: var(--danger);
  font-size: 12.5px;
}
.dlg-result {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 6px;
  background: var(--success-bg);
  color: var(--text-main);
  font-size: 12.5px;
}
.dlg-result--warn {
  background: var(--warning-bg);
}
.dlg-result__head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.result-icon--ok { color: var(--success); flex: none; }
.result-icon--warn { color: var(--warning-ink, var(--warning)); flex: none; }
.dlg-result__failures {
  margin: 0;
  padding-left: 22px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
  max-height: 110px;
  overflow-y: auto;
}
.dlg-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 36px 0;
  color: var(--text-sub);
  font-size: 13px;
}
.summary-bar {
  flex: none;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.summary-pills,
.summary-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.pill {
  font-size: 12px;
  padding: 2px 9px;
  border-radius: 999px;
}
.pill--ready { background: var(--success-bg); color: var(--success); }
.pill--already { background: var(--hover-surface); color: var(--text-sub); }
.pill--warn { background: var(--warning-bg); color: var(--warning-ink, var(--warning)); }
.pill--bad { background: var(--danger-bg); color: var(--danger); }
.filter-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-sub);
  cursor: pointer;
}
.item-scroll {
  flex: 1;
  min-height: 140px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  overflow-y: auto;
  background: var(--bg-main);
}
.empty-msg {
  margin: 0;
  padding: 28px 16px;
  text-align: center;
  color: var(--text-sub);
  font-size: 13px;
}
.org-row {
  display: flex;
  gap: 10px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--divider);
  align-items: flex-start;
}
.org-row--selectable {
  cursor: pointer;
}
.org-row--selectable:hover {
  background: var(--hover-surface);
}
.org-row:last-child {
  border-bottom: 0;
}
.org-row__check {
  padding-top: 2px;
}
.check-placeholder {
  display: inline-block;
  width: 14px;
}
.org-row__info {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.org-row__title {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 13px;
}
.cat-tag,
.vol-tag,
.status-tag {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  white-space: nowrap;
}
.cat-tag { background: var(--hover-surface); color: var(--text-sub); }
.vol-tag { background: var(--active-surface); color: var(--accent-ink, var(--accent)); }
.status-tag--ready { background: var(--success-bg); color: var(--success); }
.status-tag--already { background: var(--hover-surface); color: var(--text-sub); }
.status-tag--conflict,
.status-tag--blocked { background: var(--warning-bg); color: var(--warning-ink, var(--warning)); }
.status-tag--missing { background: var(--danger-bg); color: var(--danger); }
.org-row__paths {
  font-size: 11.5px;
  color: var(--text-sub);
  overflow-wrap: anywhere;
}
.org-row__reason {
  margin: 0;
  font-size: 11.5px;
  color: var(--text-sub);
}
.dlg-foot {
  flex: none;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 20px;
  border-top: 1px solid var(--divider);
  background: var(--bg-main);
}
.foot-note {
  font-size: 11.5px;
  color: var(--text-sub);
}
.foot-btns {
  display: flex;
  gap: 8px;
}
.spin {
  animation: spin 1s linear infinite;
}
@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
</style>
