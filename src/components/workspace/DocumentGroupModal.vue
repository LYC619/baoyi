<script setup lang="ts">
import { computed, onMounted, ref, useId } from 'vue'
import { BookOpen, Check, FolderMinus, Info, Pencil, Plus, Search, Trash2, X } from 'lucide-vue-next'
import { tr } from '../../i18n/index.ts'
import type { DocumentCustomGroup, DocumentItem, DocumentSubmodule } from '@/types/workspace'
import DocumentCover from './DocumentCover.vue'
import { formatShelfProgress } from '@/utils/document-library-view'

const props = defineProps<{
  /** 传入现有分组时为查看/管理模式；为 null 时为「新建分组并选书」模式 */
  group: DocumentCustomGroup | null
  submodule: DocumentSubmodule
  defaultCategoryId?: string
  groupItems: DocumentItem[]
  candidateItems: DocumentItem[]
  allGroups: DocumentCustomGroup[]
  busy?: boolean
  error?: string
  addMembers: (itemIds: string[]) => Promise<boolean>
}>()

const emit = defineEmits<{
  close: []
  openItem: [item: DocumentItem]
  inspectItem: [id: string]
  removeFromGroup: [item: DocumentItem]
  createWithMembers: [payload: { name: string; itemIds: string[] }]
  renameGroup: [group: DocumentCustomGroup]
  dissolveGroup: [group: DocumentCustomGroup]
}>()

const dialogEl = ref<HTMLDialogElement>()
const titleId = useId()
const picking = ref(!props.group)
const newGroupName = ref('')
const pickerQuery = ref('')
const pickedIds = ref<string[]>([])
let pressedOutside = false

const isCreateMode = computed(() => !props.group)
const isReading = computed(() => props.submodule === 'reading')

const countText = computed(() => {
  const n = props.groupItems.length
  return props.submodule === 'reading'
    ? tr('共{p0}本书', { p0: n })
    : tr('共{p0}份资料', { p0: n })
})

const availableCandidates = computed(() => {
  const inCurrent = new Set(props.groupItems.map((i) => i.id))
  const categoryId = props.group ? props.group.categoryId : props.defaultCategoryId
  const q = pickerQuery.value.trim().toLowerCase()
  return props.candidateItems
    .filter((item) => item.submodule === (props.group?.submodule ?? props.submodule))
    .filter((item) => !categoryId || item.type === categoryId)
    .filter((i) => !inCurrent.has(i.id))
    .filter((i) => !q || [i.name, i.author, ...i.tags].join(' ').toLowerCase().includes(q))
})

const groupNameMap = computed(() => new Map(props.allGroups.map((g) => [g.id, g.name])))

function togglePicked(id: string) {
  pickedIds.value = pickedIds.value.includes(id)
    ? pickedIds.value.filter((x) => x !== id)
    : [...pickedIds.value, id]
}

function isOutside(event: PointerEvent, dialog: HTMLDialogElement) {
  const r = dialog.getBoundingClientRect()
  return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom
}

function onPointerDown(event: PointerEvent) {
  if (!dialogEl.value || 'closedBy' in HTMLDialogElement.prototype) return
  pressedOutside = isOutside(event, dialogEl.value)
}

function onPointerUp(event: PointerEvent) {
  if (props.busy || !dialogEl.value || 'closedBy' in HTMLDialogElement.prototype) return
  if (pressedOutside && isOutside(event, dialogEl.value)) {
    dialogEl.value.close()
  }
  pressedOutside = false
}

function closeModal() {
  if (props.busy) return
  dialogEl.value?.close()
}

async function submitPicker() {
  if (props.busy) return
  if (isCreateMode.value) {
    const trimmed = newGroupName.value.trim()
    if (!trimmed) return
    emit('createWithMembers', { name: trimmed, itemIds: [...pickedIds.value] })
    return
  }
  if (!pickedIds.value.length) {
    picking.value = false
    return
  }
  if (await props.addMembers([...pickedIds.value])) {
    pickedIds.value = []
    picking.value = false
  }
}

onMounted(() => {
  dialogEl.value?.showModal()
})
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialogEl"
      class="group-modal"
      v-bind="{ closedby: busy ? 'none' : 'any' } as any"
      :aria-labelledby="titleId"
      @pointerdown="onPointerDown"
      @pointerup="onPointerUp"
      @close="emit('close')"
      @cancel="busy && $event.preventDefault()"
    >
      <header class="group-modal__head">
        <div class="group-modal__title-block">
          <h1 :id="titleId">
            {{ isCreateMode ? (isReading ? $t('新建书架分组') : $t('新建资料分组')) : group!.name }}
          </h1>
          <p v-if="!isCreateMode">{{ countText }}</p>
          <p v-else>{{ isReading ? $t('输入分组名称，并勾选要一并归入分组的藏书（也可先建空分组）') : $t('输入分组名称，并勾选要一并归入分组的资料（也可先建空分组）') }}</p>
        </div>

        <button
          type="button"
          class="ws-icon group-modal__close"
          :aria-label="$t('关闭分组窗口')"
          :disabled="busy"
          @click="closeModal"
        >
          <X :size="20" />
        </button>

        <div v-if="!isCreateMode && group" class="group-modal__toolbar">
          <button
            type="button"
            class="ws-button small"
            :class="{ active: picking }"
            :disabled="busy"
            @click="picking = !picking; pickedIds = []"
          >
            <Plus :size="14" />{{ picking ? (isReading ? $t('返回组内书架') : $t('返回组内列表')) : (isReading ? $t('添加书籍') : $t('添加资料')) }}
          </button>
          <button type="button" class="ws-button small" :disabled="busy" @click="emit('renameGroup', group)">
            <Pencil :size="13" />{{ $t('重命名') }}
          </button>
          <button type="button" class="ws-button danger small" :disabled="busy" @click="emit('dissolveGroup', group)">
            <Trash2 :size="13" />{{ $t('解散分组') }}
          </button>
        </div>
      </header>

      <p v-if="error" class="group-modal__error" role="alert">{{ error }}</p>

      <!-- 模式 A：新建分组 / 批量勾选添加书籍进组 -->
      <div v-if="isCreateMode || picking" class="group-modal__picker">
        <label v-if="isCreateMode" class="picker-name-field">
          <span>{{ $t('分组名称') }}</span>
          <input
            v-model="newGroupName"
            type="text"
            autofocus
            maxlength="60"
            :disabled="busy"
            :placeholder="isReading ? $t('例如：仙侠追更、科幻经典、待精读论文…') : $t('例如：房产证件、年度合同、常用证明…')"
            @keydown.enter.prevent="submitPicker"
          />
        </label>

        <div class="picker-search-row">
          <Search :size="15" class="picker-search-icon" />
          <input
            v-model="pickerQuery"
            type="search"
            :placeholder="isReading ? $t('搜索书名、作者或标签筛选要加入的书籍…') : $t('搜索名称、机构或标签筛选要加入的资料…')"
          />
          <span class="picker-selected-count">{{ isReading ? $t('已选 {p0} 本', { p0: pickedIds.length }) : $t('已选 {p0} 份', { p0: pickedIds.length }) }}</span>
        </div>

        <div v-if="availableCandidates.length" class="picker-book-list">
          <label
            v-for="cand in availableCandidates"
            :key="cand.id"
            class="picker-book-item"
            :class="{ checked: pickedIds.includes(cand.id) }"
          >
            <input
              type="checkbox"
              :checked="pickedIds.includes(cand.id)"
              :disabled="busy"
              @change="togglePicked(cand.id)"
            />
            <DocumentCover :item="cand" size="list" />
            <div class="picker-book-meta">
              <strong>{{ cand.name }}</strong>
              <small>
                {{ cand.author ? `${cand.typeName} · ${cand.author}` : cand.typeName }}
                <template v-if="cand.customGroupId && groupNameMap.get(cand.customGroupId)">
                  · {{ $t('当前在「{p0}」', { p0: groupNameMap.get(cand.customGroupId) }) }}
                </template>
              </small>
            </div>
            <Check v-if="pickedIds.includes(cand.id)" :size="16" class="picker-check-mark" />
          </label>
        </div>
        <div v-else class="group-modal__empty">
          <p>{{ isReading ? $t('没有更多可加入的书籍') : $t('没有更多可加入的资料') }}</p>
        </div>

        <footer class="group-modal__footer">
          <button
            type="button"
            class="ws-button"
            :disabled="busy"
            @click="isCreateMode ? closeModal() : (picking = false)"
          >
            {{ $t('取消') }}
          </button>
          <button
            type="button"
            class="ws-button primary"
            :disabled="busy || (isCreateMode ? !newGroupName.trim() : !pickedIds.length)"
            @click="submitPicker"
          >
            {{
              isCreateMode
                ? pickedIds.length
                  ? (isReading ? $t('创建并加入 {p0} 本', { p0: pickedIds.length }) : $t('创建并加入 {p0} 份', { p0: pickedIds.length }))
                  : $t('创建空分组')
                : (isReading ? $t('加入所选 {p0} 本', { p0: pickedIds.length }) : $t('加入所选 {p0} 份', { p0: pickedIds.length }))
            }}
          </button>
        </footer>
      </div>

      <!-- 模式 B：番茄小说风格居中三列组内书架 -->
      <div v-else class="group-modal__body">
        <div v-if="groupItems.length" class="group-modal__grid">
          <article
            v-for="book in groupItems"
            :key="book.id"
            class="group-book-tile"
            tabindex="0"
            :aria-label="book.name"
            @click="emit('openItem', book)"
            @keydown.enter.self="emit('openItem', book)"
          >
            <div class="group-book-actions">
              <button
                type="button"
                class="tile-action-btn"
                :title="$t('查看详情')"
                :aria-label="$t('查看详情 ') + book.name"
                @click.stop="emit('inspectItem', book.id)"
              >
                <Info :size="13" />
              </button>
              <button
                type="button"
                class="tile-action-btn tile-action-btn--remove"
                :title="$t('移出此分组（保留书籍）')"
                :aria-label="$t('移出分组 ') + book.name"
                :disabled="busy"
                @click.stop="emit('removeFromGroup', book)"
              >
                <FolderMinus :size="13" />
              </button>
            </div>

            <div class="group-book-cover">
              <DocumentCover :item="book" size="grid" />
              <span class="group-book-read-pill">
                <BookOpen :size="12" />
                <span>{{ isReading ? (book.readState === 'reading' ? $t('继续阅读') : $t('立即阅读')) : $t('打开资料') }}</span>
              </span>
            </div>

            <strong class="group-book-title" :title="book.name">{{ book.name }}</strong>
            <small class="group-book-sub">{{ formatShelfProgress(book) }}</small>
          </article>
        </div>

        <div v-else class="group-modal__empty">
          <p>{{ isReading ? $t('这个分组里还没有书，点击上方「添加书籍」即可勾选加入。') : $t('这个分组里还没有资料，点击上方「添加资料」即可勾选加入。') }}</p>
          <button type="button" class="ws-button primary" @click="picking = true">
            <Plus :size="15" />{{ isReading ? $t('添加书籍') : $t('添加资料') }}
          </button>
        </div>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.group-modal {
  width: min(820px, calc(100vw - 40px));
  max-height: min(760px, calc(100vh - 56px));
  margin: auto;
  padding: 0;
  border: 1px solid var(--divider);
  border-radius: 16px;
  background: var(--bg-main);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
  overflow: hidden;
  overscroll-behavior: contain;
}

.group-modal[open] {
  display: flex;
  flex-direction: column;
}

.group-modal:modal {
  overscroll-behavior: contain;
}

.group-modal::backdrop {
  background: rgb(0 0 0 / 0.48);
  backdrop-filter: blur(3px);
  overflow: hidden;
  overscroll-behavior: contain;
}

.group-modal__head {
  position: relative;
  padding: 22px 28px 16px;
  text-align: center;
  border-bottom: 1px solid var(--divider);
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--accent) 6%, var(--bg-card)) 0%,
    var(--bg-main) 100%
  );
  flex-shrink: 0;
}

.group-modal__title-block h1 {
  margin: 0;
  font-size: 19px;
  font-weight: 600;
  color: var(--text-main);
}

.group-modal__title-block p {
  margin: 5px 0 0;
  font-size: 12.5px;
  color: var(--text-sub);
}

.group-modal__close {
  position: absolute;
  top: 14px;
  right: 16px;
  color: var(--text-sub);
}

.group-modal__toolbar {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  flex-wrap: wrap;
}

.group-modal__toolbar .small {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  padding: 5px 11px;
}

.group-modal__body {
  padding: 22px 26px 26px;
  overflow-y: auto;
  flex: 1;
  min-height: 0;
}

.group-modal__error {
  margin: 14px 26px 0;
  color: var(--danger);
  flex-shrink: 0;
}

.group-modal__grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}

.group-book-tile {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
  padding: 20px 16px 16px;
  border-radius: 12px;
  background: var(--bg-card);
  border: 1px solid var(--divider);
  cursor: pointer;
  transition: border-color 150ms ease, box-shadow 150ms ease;
}

@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  .group-book-tile:hover {
    border-color: color-mix(in srgb, var(--accent) 48%, var(--divider));
    box-shadow: 0 8px 20px rgb(0 0 0 / 0.1);
  }
  .group-book-tile:hover .group-book-cover {
    transform: translateY(-3px);
  }
}

.group-book-tile:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.group-book-actions {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 4;
  display: flex;
  gap: 4px;
  opacity: 0;
  transition: opacity 140ms ease;
}

.group-book-tile:hover .group-book-actions,
.group-book-tile:focus-within .group-book-actions {
  opacity: 1;
}

.tile-action-btn {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  border: 1px solid var(--divider);
  background: var(--bg-main);
  color: var(--text-sub);
  display: grid;
  place-items: center;
  cursor: pointer;
}

.tile-action-btn:hover {
  color: var(--accent-ink, var(--accent));
  border-color: var(--accent);
}

.tile-action-btn--remove:hover {
  color: var(--danger);
  border-color: var(--danger);
}

.group-book-cover {
  position: relative;
  width: 112px;
  max-width: 68%;
  transition: transform 170ms var(--ease, ease);
}

.group-book-read-pill {
  position: absolute;
  left: 50%;
  bottom: 8px;
  transform: translateX(-50%) translateY(4px);
  z-index: 3;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border-radius: 99px;
  background: rgb(15 23 42 / 0.84);
  color: #fff;
  font-size: 11px;
  white-space: nowrap;
  opacity: 0;
  transition: opacity 150ms ease, transform 150ms ease;
}

.group-book-tile:hover .group-book-read-pill {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}

.group-book-title {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--text-main);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 1;
  line-clamp: 1;
  overflow: hidden;
  max-width: 100%;
  margin-top: auto;
}

.group-book-sub {
  font-size: 12px;
  color: var(--text-sub);
}

/* ==================== 选书进组 / 新建分组面板 ==================== */
.group-modal__picker {
  padding: 20px 26px 22px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  flex: 1;
  min-height: 0;
}

.picker-name-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12.5px;
  color: var(--text-sub);
}

.picker-name-field input {
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px solid var(--divider);
  background: var(--bg-card);
  color: var(--text-main);
  font-size: 14px;
}

.picker-search-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
}

.picker-search-icon {
  position: absolute;
  left: 11px;
  color: var(--text-faint);
  pointer-events: none;
}

.picker-search-row input {
  flex: 1;
  padding: 8px 12px 8px 34px;
  border-radius: 8px;
  border: 1px solid var(--divider);
  background: var(--bg-card);
  color: var(--text-main);
  font-size: 13px;
}

.picker-selected-count {
  font-size: 12px;
  color: var(--accent-ink, var(--accent));
  white-space: nowrap;
}

.picker-book-list {
  flex: 1;
  min-height: 180px;
  max-height: 360px;
  overflow-y: auto;
  border: 1px solid var(--divider);
  border-radius: 10px;
  background: var(--bg-card);
}

.picker-book-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 9px 14px;
  border-bottom: 1px solid var(--divider);
  cursor: pointer;
}

.picker-book-item:last-child {
  border-bottom: 0;
}

.picker-book-item:hover,
.picker-book-item.checked {
  background: var(--ws-tint);
}

.picker-book-item input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
}

.picker-book-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.picker-book-meta strong {
  font-size: 13.5px;
  font-weight: 500;
  color: var(--text-main);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.picker-book-meta small {
  font-size: 11.5px;
  color: var(--text-sub);
}

.picker-check-mark {
  color: var(--accent-ink, var(--accent));
  flex-shrink: 0;
}

.group-modal__empty {
  padding: 44px 20px;
  text-align: center;
  color: var(--text-sub);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
}

.group-modal__footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding-top: 6px;
}

@media (max-width: 720px) {
  .group-modal__grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
