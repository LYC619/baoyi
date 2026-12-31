<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { AlertCircle, Camera, EyeOff, FolderCheck, FolderSync, ImageDown, RefreshCw, RotateCcw, Sparkles, X } from 'lucide-vue-next'

export type VideoToolsTab = 'issues' | 'organize' | 'updates'

export interface VideoIssueItem {
  id: string
  title: string
  reasons: Array<{ key: string; label: string }>
}

export interface VideoIgnoredItem {
  id: string
  title: string
  reasons: Array<{ key: string; label: string }>
}

defineProps<{
  mode: VideoToolsTab
  onlineMissingPosterCount: number
  localMissingCoverCount: number
  missingFileCount: number
  missingDescCount: number
  pendingCount: number
  pendingOnly: boolean
  ignoreLocalMissingDesc: boolean
  issueItems: VideoIssueItem[]
  ignoredItems: VideoIgnoredItem[]
  fillingPosters: boolean
  capturingCovers: boolean
  normalizingBundles: boolean
  canCheckAllUpdates: boolean
  canCheckScopeUpdates: boolean
  updatesRunning: boolean
  hasScopeItems: boolean
  busy: boolean
}>()

const emit = defineEmits<{
  close: []
  'fill-posters': []
  'capture-local-covers': []
  'toggle-pending': []
  'toggle-ignore-local-desc': [value: boolean]
  'ignore-issue': [resourceId: string, reasonKey: string]
  'ignore-all-reason': [reasonKey: string]
  'restore-ignored': [resourceId: string, reasonKey?: string]
  'restore-all-ignored': []
  'start-agent-organize': []
  'start-layout-move': []
  'normalize-bundles': []
  'check-all-updates': []
  'check-scope-updates': []
  'show-update-results': []
}>()

const dialogEl = ref<HTMLDialogElement | null>(null)
let previousFocus: HTMLElement | null = null
onMounted(() => {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  dialogEl.value?.showModal()
})
onBeforeUnmount(() => {
  if (previousFocus && previousFocus.isConnected) previousFocus.focus()
})
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialogEl"
      class="vtools-dialog"
      :aria-label="
        mode === 'issues'
          ? $t('问题处理')
          : mode === 'organize'
            ? $t('智能整理')
            : $t('剧集更新')
      "
      @cancel.prevent="emit('close')"
      @click.self="emit('close')"
    >
      <div class="vtools-dialog__shell">
      <header class="vtools-dialog__head">
        <h2>
          <AlertCircle v-if="mode === 'issues'" :size="17" />
          <Sparkles v-else-if="mode === 'organize'" :size="17" />
          <RefreshCw v-else :size="17" />
          {{
            mode === 'issues'
              ? $t('问题处理')
              : mode === 'organize'
                ? $t('智能整理')
                : $t('剧集更新')
          }}
        </h2>
        <button type="button" class="btn btn--ghost" :aria-label="$t('关闭')" @click="emit('close')">
          <X :size="16" />
        </button>
      </header>

      <div v-if="mode === 'issues'" class="vtools-dialog__body">
        <div class="vtools-summary-bar">
          <div class="vtools-summary-bar__metrics">
            <span>{{ $t('可线上补海报 {p0}', { p0: onlineMissingPosterCount }) }}</span>
            <span>·</span>
            <span>{{ $t('文件失联 {p0}', { p0: missingFileCount }) }}</span>
            <span>·</span>
            <span>{{ $t('缺简介 {p0}', { p0: missingDescCount }) }}</span>
            <span v-if="localMissingCoverCount > 0" class="vtools-summary-bar__opt">
              {{ $t('（另有 {p0} 部本地无封面可截帧）', { p0: localMissingCoverCount }) }}
            </span>
          </div>
          <button
            v-if="pendingCount > 0 || pendingOnly"
            type="button"
            class="vtools-action vtools-action--sm"
            @click="emit('toggle-pending'); emit('close')"
          >
            {{ pendingOnly ? $t('显示全部作品') : $t('在列表中筛出这 {p0} 部', { p0: pendingCount }) }}
          </button>
        </div>

        <div class="vtools-card">
          <div>
            <h3>{{ $t('从关联来源 / TMDB 补齐海报') }}</h3>
            <p>
              {{
                onlineMissingPosterCount > 0
                  ? $t('当前视图有 {p0} 部已关联来源或影视条目缺少本地海报，将自动拉取并写入作品目录。', {
                      p0: onlineMissingPosterCount
                    })
                  : $t('当前视图所有已关联来源的作品均已有可用海报。')
              }}
            </p>
          </div>
          <button
            type="button"
            class="vtools-action vtools-action--accent"
            :disabled="fillingPosters || onlineMissingPosterCount === 0"
            @click="emit('fill-posters'); emit('close')"
          >
            <ImageDown :size="15" />
            {{
              fillingPosters
                ? $t('补海报…')
                : $t('补海报 {p0}', { p0: onlineMissingPosterCount })
            }}
          </button>
        </div>

        <div class="vtools-card">
          <div>
            <h3>{{ $t('从本地视频自动截帧作封面') }}</h3>
            <p>
              {{
                localMissingCoverCount > 0
                  ? $t('当前视图有 {p0} 部纯本地视频（如个人录屏、课程、合集）暂无封面，可自动从画面截取一帧作为封面。', {
                      p0: localMissingCoverCount
                    })
                  : $t('当前视图暂无缺封面的纯本地视频。')
              }}
            </p>
          </div>
          <button
            type="button"
            class="vtools-action"
            :disabled="capturingCovers || localMissingCoverCount === 0"
            @click="emit('capture-local-covers'); emit('close')"
          >
            <Camera :size="15" />
            {{
              capturingCovers
                ? $t('截帧中…')
                : $t('一键截帧 {p0}', { p0: localMissingCoverCount })
            }}
          </button>
        </div>

        <label class="vtools-toggle">
          <input
            type="checkbox"
            :checked="ignoreLocalMissingDesc"
            @change="emit('toggle-ignore-local-desc', ($event.target as HTMLInputElement).checked)"
          />
          <div>
            <strong>{{ $t('自动忽略本地视频的「缺简介」提示') }}</strong>
            <span>{{ $t('本地导入的录屏、课程或自制合集通常没有线上简介，开启后不再计入待处理数量。') }}</span>
          </div>
        </label>

        <section v-if="issueItems.length" class="vtools-list-box">
          <header class="vtools-list-box__head">
            <h3>{{ $t('逐项忽略不需要处理的提示（{p0}）', { p0: issueItems.length }) }}</h3>
            <button
              v-if="missingDescCount > 0"
              type="button"
              class="vtools-link"
              @click="emit('ignore-all-reason', 'metadata:description')"
            >
              <EyeOff :size="12" />{{ $t('忽略当前全部「缺简介」') }}
            </button>
          </header>
          <ul class="vtools-issue-list">
            <li v-for="entry in issueItems.slice(0, 40)" :key="entry.id" class="vtools-issue-row">
              <span class="vtools-issue-row__title truncate" :title="entry.title">{{ entry.title }}</span>
              <div class="vtools-issue-row__chips">
                <button
                  v-for="r in entry.reasons"
                  :key="r.key"
                  type="button"
                  class="vtools-ignore-chip"
                  :title="$t('点击忽略该作品的「{p0}」提示', { p0: r.label })"
                  @click="emit('ignore-issue', entry.id, r.key)"
                >
                  <span>{{ r.label }}</span>
                  <EyeOff :size="11" />
                </button>
              </div>
            </li>
          </ul>
          <p v-if="issueItems.length > 40" class="vtools-list-box__more">
            {{ $t('仅展示前 40 部，其余可在列表卡片右键选择「忽略当前问题提示」。') }}
          </p>
        </section>

        <section v-if="ignoredItems.length" class="vtools-ignored">
          <div class="vtools-ignored__head">
            <details class="vtools-ignored__details">
              <summary>{{ $t('已忽略的问题提醒（{p0} 部作品）', { p0: ignoredItems.length }) }}</summary>
              <ul class="vtools-issue-list">
                <li v-for="entry in ignoredItems" :key="'ig:' + entry.id" class="vtools-issue-row">
                  <span class="vtools-issue-row__title truncate" :title="entry.title">{{ entry.title }}</span>
                  <div class="vtools-issue-row__chips">
                    <button
                      v-for="r in entry.reasons"
                      :key="r.key"
                      type="button"
                      class="vtools-restore-chip"
                      :title="$t('恢复该作品的「{p0}」提醒', { p0: r.label })"
                      @click="emit('restore-ignored', entry.id, r.key)"
                    >
                      <span>{{ r.label }}</span>
                      <RotateCcw :size="11" />
                    </button>
                  </div>
                </li>
              </ul>
            </details>
            <button type="button" class="vtools-link vtools-ignored__reset" @click="emit('restore-all-ignored')">
              <RotateCcw :size="12" />{{ $t('全部恢复') }}
            </button>
          </div>
        </section>
      </div>

      <div v-else-if="mode === 'organize'" class="vtools-dialog__body">
        <p class="vtools-guide">
          {{
            $t(
              '以下三项工具彼此独立、随时可单独执行，均会先预览或仅整理作品资料，不会私自删除你的原视频文件。'
            )
          }}
        </p>

        <div class="vtools-card">
          <div>
            <h3>{{ $t('AI 归并整理资料') }}</h3>
            <p>
              {{
                $t(
                  '读取当前范围作品的标题、分组与文件信息，调用已配置的 AI 模型建议合集归并、类型与分组。会消耗模型额度；生成方案后由你逐项勾选确认才会写入。'
                )
              }}
            </p>
          </div>
          <button
            type="button"
            class="vtools-action vtools-action--accent"
            :disabled="busy || !hasScopeItems"
            @click="emit('start-agent-organize'); emit('close')"
          >
            <Sparkles :size="15" />{{ $t('开始 AI 整理预览') }}
          </button>
        </div>

        <div class="vtools-card">
          <div>
            <h3>{{ $t('统一移动 / 目录归位') }}</h3>
            <p>
              {{
                $t(
                  '不调用 AI、不消耗额度。将本地视频目录按「整理根目录 / 类型 / 分组 / 作品文件夹」规范移动，执行前完整展示新旧路径预览，并自动清理移动后空置的内置记录残留。'
                )
              }}
            </p>
          </div>
          <button
            type="button"
            class="vtools-action"
            :disabled="busy || !hasScopeItems"
            @click="emit('start-layout-move'); emit('close')"
          >
            <FolderSync :size="15" />{{ $t('预览目录归位') }}
          </button>
        </div>

        <div class="vtools-card">
          <div>
            <h3>{{ $t('规范化旧作品目录与封面归位') }}</h3>
            <p>
              {{
                $t(
                  '不移动视频文件位置。先写入新版精简清单，再把旧标记收进隐藏元数据目录并清理已并入清单的冗余副本，同时把散落在资料库缓存或外部目录的主海报/单集封面归位到各自作品文件夹。'
                )
              }}
            </p>
          </div>
          <button
            type="button"
            class="vtools-action"
            :disabled="busy || normalizingBundles || !hasScopeItems"
            @click="emit('normalize-bundles'); emit('close')"
          >
            <FolderCheck :size="15" />{{ normalizingBundles ? $t('规范化中…') : $t('预览并规范化') }}
          </button>
        </div>
      </div>

      <div v-else class="vtools-dialog__body">
        <p class="vtools-guide">
          {{
            $t(
              '按已关联来源核对剧集与里番是否有新集上线或本地缺集。仅做联网检查并展示结果，不会自动下载或改动本地文件。'
            )
          }}
        </p>

        <div class="vtools-actions">
          <button
            v-if="canCheckAllUpdates"
            type="button"
            class="vtools-action vtools-action--accent"
            :disabled="updatesRunning"
            @click="emit('check-all-updates'); emit('close')"
          >
            <RefreshCw :size="15" />{{ $t('检查全部系列更新') }}
          </button>
          <button
            type="button"
            class="vtools-action"
            :disabled="updatesRunning || !canCheckScopeUpdates"
            @click="emit('check-scope-updates'); emit('close')"
          >
            <RefreshCw :size="15" />{{ $t('检查当前范围系列更新') }}
          </button>
          <button
            type="button"
            class="vtools-action"
            :disabled="busy"
            @click="emit('show-update-results'); emit('close')"
          >
            {{ $t('查看当前范围检查结果') }}
          </button>
        </div>
      </div>

      <footer class="vtools-dialog__foot">
        <button type="button" class="btn btn--subtle" @click="emit('close')">{{ $t('关闭') }}</button>
      </footer>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.vtools-dialog {
  width: min(620px, calc(100vw - 36px));
  max-height: min(84vh, 760px);
  overflow: hidden;
  margin: auto;
  padding: 0;
  border: 1px solid var(--card-border);
  border-radius: 12px;
  background: var(--bg-elevated);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
}
.vtools-dialog__shell {
  max-height: min(84vh, 760px);
  overflow: auto;
  padding: 22px;
}
.vtools-dialog::backdrop {
  background: var(--overlay);
}
.vtools-dialog__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}
.vtools-dialog__head h2 {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
  font-weight: 600;
  margin: 0;
}
.vtools-dialog__body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.vtools-guide {
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--bg-main);
  color: var(--text-sub);
  font-size: 12.5px;
  line-height: 1.65;
}
.vtools-summary-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--bg-main);
}
.vtools-summary-bar__metrics {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12.5px;
  color: var(--text-main);
}
.vtools-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 16px;
  border: 1px solid var(--divider);
  border-radius: 10px;
  background: var(--bg-card);
}
.vtools-card h3 {
  margin: 0 0 5px;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-main);
}
.vtools-card p {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-sub);
}
.vtools-action {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 14px;
  border: 1px solid var(--divider-strong);
  border-radius: var(--radius-btn);
  background: var(--bg-elevated);
  color: var(--text-main);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background var(--t-fast), border-color var(--t-fast), color var(--t-fast);
}
.vtools-action:hover:not(:disabled) {
  border-color: var(--accent);
  background: var(--active-surface);
  color: var(--text-main);
}
.vtools-action--accent {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--divider-strong));
  background: color-mix(in srgb, var(--accent) 18%, var(--bg-elevated));
  color: var(--text-main);
}
.vtools-action--accent:hover:not(:disabled) {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--media-ink);
}
.vtools-action--sm {
  padding: 5px 10px;
  font-size: 12px;
}
.vtools-action:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
.vtools-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.vtools-dialog__foot {
  display: flex;
  justify-content: flex-end;
  margin-top: 16px;
}
.vtools-toggle {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 14px;
  border: 1px solid var(--divider);
  border-radius: 10px;
  background: var(--bg-main);
  cursor: pointer;
}
.vtools-toggle input {
  margin-top: 3px;
  flex: none;
  accent-color: var(--accent);
}
.vtools-toggle div {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.vtools-toggle strong {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-main);
}
.vtools-toggle span {
  font-size: 12px;
  color: var(--text-sub);
  line-height: 1.5;
}
.vtools-list-box,
.vtools-ignored {
  border: 1px solid var(--divider);
  border-radius: 10px;
  background: var(--bg-card);
  padding: 12px 14px;
}
.vtools-list-box__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
}
.vtools-list-box__head h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-main);
}
.vtools-list-box__more {
  margin: 8px 0 0;
  font-size: 11.5px;
  color: var(--text-faint);
}
.vtools-summary-bar__opt {
  color: var(--text-sub);
  font-size: 12px;
}
.vtools-ignored__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.vtools-ignored__details {
  flex: 1;
  min-width: 0;
}
.vtools-ignored__details summary {
  cursor: pointer;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-sub);
}
.vtools-ignored__details[open] summary {
  margin-bottom: 8px;
  color: var(--text-main);
}
.vtools-ignored__reset {
  flex: none;
  padding-top: 2px;
}
.vtools-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--accent-ink, var(--accent));
}
.vtools-link:hover {
  text-decoration: underline;
}
.vtools-issue-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 185px;
  overflow: auto;
}
.vtools-issue-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 8px;
  border-radius: 7px;
  background: var(--bg-main);
}
.vtools-issue-row__title {
  min-width: 0;
  flex: 1;
  font-size: 12.5px;
  color: var(--text-main);
}
.vtools-issue-row__chips {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  flex: none;
}
.vtools-ignore-chip,
.vtools-restore-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  border: 1px solid var(--divider-strong);
  background: var(--bg-card);
  color: var(--text-sub);
  transition: border-color var(--t-fast), color var(--t-fast), background var(--t-fast);
}
.vtools-ignore-chip:hover {
  border-color: var(--warning-ink, var(--warning));
  color: var(--text-main);
  background: var(--warning-bg);
}
.vtools-restore-chip:hover {
  border-color: var(--accent);
  color: var(--accent-ink, var(--accent));
  background: var(--active-surface);
}
</style>
