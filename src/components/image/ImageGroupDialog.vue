<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { confirmDialog } from '@/composables/useDialog'
import { errorMessage } from '@/utils'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { X, ArrowUp, ArrowDown, Trash2, FolderOpen, FolderSync } from 'lucide-vue-next'
import { useImageStore } from '@/stores/image'
import { useSettingsStore } from '@/stores/settings'
import { useToast } from '@/composables/useToast'
import type { ImageGroup, ImageType } from '@/types/image'

const props = defineProps<{ type?: ImageType }>()
const emit = defineEmits<{ close: [] }>()
const store = useImageStore()
const settings = useSettingsStore()
const { success, toast } = useToast()
const name = ref('')
const error = ref('')
const busy = ref(false)
const dialogEl = ref<HTMLDialogElement | null>(null)
let previousFocus: HTMLElement | null = null

const currentType = computed<ImageType>(() => props.type || 'photo')
const typeFolderName = computed(() =>
  currentType.value === 'comic' ? '漫画' : currentType.value === 'misc' ? '杂图' : '照片'
)
const rootSettingKey = computed<'image_comic_root' | 'image_misc_root' | 'image_photo_root'>(() =>
  currentType.value === 'comic' ? 'image_comic_root' : currentType.value === 'misc' ? 'image_misc_root' : 'image_photo_root'
)
const globalRoot = computed(() => settings.settings.image_library_root || '')
const overrideRoot = computed(() => settings.settings[rootSettingKey.value] || '')
const effectiveRoot = computed(() => {
  if (overrideRoot.value) return overrideRoot.value
  if (!globalRoot.value) return ''
  return `${globalRoot.value.replace(/[\\/]+$/, '')}\\${typeFolderName.value}`
})
const scopedItemIds = computed(() => store.items.filter(i => i.type === currentType.value).map(i => i.id))

async function pickGlobalRoot() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const dir = await window.baoyi.image.pickRoot('all')
    if (dir) {
      await settings.patch({ image_library_root: dir })
      success(tr('已保存图库总根目录'))
    }
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

async function clearGlobalRoot() {
  if (busy.value || !globalRoot.value) return
  busy.value = true
  error.value = ''
  try {
    await settings.patch({ image_library_root: '' })
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

async function pickOverrideRoot() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const dir = await window.baoyi.image.pickRoot(currentType.value)
    if (dir) {
      await settings.patch({ [rootSettingKey.value]: dir })
      success(tr('已保存当前类型单独目录'))
    }
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

async function clearOverrideRoot() {
  if (busy.value || !overrideRoot.value) return
  busy.value = true
  error.value = ''
  try {
    await settings.patch({ [rootSettingKey.value]: '' })
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

async function organizeAllByRoot() {
  if (busy.value || !scopedItemIds.value.length) return
  busy.value = true
  error.value = ''
  try {
    const result = await window.baoyi.image.move(scopedItemIds.value, true, false)
    if (!result) return
    await store.refresh()
    if (result.warnings.length) error.value = result.warnings.join('\n')
    if (result.moved > 0) success(tr('已按分类整理 {p0} 部作品', { p0: result.moved }))
    else toast(tr('当前库内作品已全部位于规范分类目录下，无需移动'))
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

const scopedGroups = computed(() =>
  store.groups.filter(g => g.type === currentType.value)
)
const headingText = computed(() =>
  props.type === 'comic'
    ? tr('漫画分类管理')
    : props.type === 'misc'
      ? tr('杂图分类管理')
      : props.type === 'photo'
        ? tr('照片分类管理')
        : tr('图片分类')
)

async function save(group: Partial<ImageGroup> & { name: string }, isNew = false) {
  const trimmed = group.name.trim()
  if (!trimmed) return false
  busy.value = true
  error.value = ''
  try {
    const saved = await window.baoyi.image.saveGroup({ ...(props.type ? { type: props.type } : {}), ...group, name: trimmed })
    if (isNew) name.value = ''
    if (saved.hidden && store.query.groupId === saved.id) store.query.groupId = undefined
    await store.refresh()
    return true
  } catch (cause) {
    error.value = errorMessage(cause)
    return false
  } finally {
    busy.value = false
  }
}

async function rename(group: ImageGroup, event: Event) {
  const input = event.target as HTMLInputElement
  const trimmed = input.value.trim()
  if (!trimmed || trimmed === group.name) {
    input.value = group.name
    return
  }
  const ok = await save({ ...group, name: trimmed })
  if (!ok) input.value = group.name
}

async function move(group: ImageGroup, delta: number) {
  const list = scopedGroups.value.slice()
  const index = list.findIndex(g => g.id === group.id)
  const targetIndex = index + delta
  if (index < 0 || targetIndex < 0 || targetIndex >= list.length) return
  ;[list[index], list[targetIndex]] = [list[targetIndex], list[index]]
  busy.value = true
  error.value = ''
  try {
    for (let i = 0; i < list.length; i++) {
      const g = list[i]
      if (g.sortOrder !== i) {
        await window.baoyi.image.saveGroup({ ...(props.type ? { type: props.type } : {}), ...g, sortOrder: i })
      }
    }
    await store.refresh()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

function close() {
  if (!busy.value) emit('close')
}

async function remove(group: ImageGroup) {
  if (
    !(await confirmDialog({
      title: tr('移除分类「{p0}」？', { p0: group.name }),
      message: tr('仅移除分类名称，名下作品与本地原文件保留并归为未分类。'),
      confirmText: tr('移除分类'),
      tone: 'danger'
    }))
  ) {
    return
  }
  busy.value = true
  error.value = ''
  try {
    await window.baoyi.image.removeGroup(group.id)
    if (store.query.groupId === group.id) store.query.groupId = undefined
    await store.refresh()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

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
      class="im-group-modal"
      :aria-label="headingText"
      @cancel.prevent="close"
      @click.self="close"
    >
      <section class="im-dialog">
        <header>
          <div>
            <h2>{{ headingText }}</h2>
            <p>
              {{
                currentType === 'comic'
                  ? $t('隐藏后，名下漫画不会出现在书架、搜索和最近阅读中。')
                  : currentType === 'misc'
                    ? $t('隐藏后，名下杂图不会出现在图库列表、搜索和最近浏览中。')
                    : $t('隐藏后，名下相册不会出现在图库列表、搜索和最近浏览中。')
              }}
            </p>
          </div>
          <button class="im-icon" :disabled="busy" :aria-label="$t('关闭分类管理')" @click="close">
            <X :size="20" />
          </button>
        </header>
        <div class="im-root-box">
          <div class="im-root-box__head">
            <strong>{{ $t('图库总根目录') }}</strong>
            <div class="im-root-box__actions">
              <button type="button" class="im-button" :disabled="busy" @click="pickGlobalRoot">
                <FolderOpen :size="14" />{{ globalRoot ? $t('更换总目录') : $t('选择总根目录') }}
              </button>
              <button v-if="globalRoot" type="button" class="im-button" :disabled="busy" @click="clearGlobalRoot">
                {{ $t('清除') }}
              </button>
              <button
                v-if="effectiveRoot && scopedItemIds.length"
                type="button"
                class="im-button im-primary"
                :disabled="busy"
                :title="$t('按「根目录 / 分类名 / 作品目录」规范移动当前类型的全部作品，执行前会显示路径预览')"
                @click="organizeAllByRoot"
              >
                <FolderSync :size="14" />{{ $t('一键按分类整理') }}
              </button>
            </div>
          </div>
          <p class="im-root-box__path">
            {{
              globalRoot
                ? globalRoot
                : $t('绑定整个图库的统一目录（如 E:\\图片）后，照片、杂图、漫画会自动按子目录分流整理与下载。')
            }}
          </p>
          <div class="im-root-box__override">
            <span class="im-root-box__sub">
              {{
                overrideRoot
                  ? $t('当前单独目录：{p0}', { p0: overrideRoot })
                  : effectiveRoot
                    ? $t('当前实际生效：{p0}', { p0: effectiveRoot })
                    : $t('也可仅给当前类型单独指定目录')
              }}
            </span>
            <div class="im-root-box__actions">
              <button type="button" class="im-button" :disabled="busy" @click="pickOverrideRoot">
                {{ overrideRoot ? $t('更换单独目录') : $t('单独指定') }}
              </button>
              <button v-if="overrideRoot" type="button" class="im-button" :disabled="busy" @click="clearOverrideRoot">
                {{ globalRoot ? $t('恢复沿用总目录') : $t('清除') }}
              </button>
            </div>
          </div>
        </div>
        <div class="im-groups">
          <div v-for="(group, index) in scopedGroups" :key="group.id">
            <input
              :value="group.name"
              :disabled="busy"
              :aria-label="$t('分类名称')"
              @change="rename(group, $event)"
            />
            <label>
              <input
                type="checkbox"
                :checked="group.hidden"
                :disabled="busy"
                @change="save({ ...group, hidden: ($event.target as HTMLInputElement).checked })"
              />{{ $t('隐藏') }}
            </label>
            <button
              class="im-icon"
              :aria-label="$t('上移分类')"
              :disabled="busy || index === 0"
              @click="move(group, -1)"
            >
              <ArrowUp :size="16" />
            </button>
            <button
              class="im-icon"
              :aria-label="$t('下移分类')"
              :disabled="busy || index === scopedGroups.length - 1"
              @click="move(group, 1)"
            >
              <ArrowDown :size="16" />
            </button>
            <button class="im-icon" :aria-label="$t('删除分类')" :disabled="busy" @click="remove(group)">
              <Trash2 :size="16" />
            </button>
          </div>
          <p v-if="!scopedGroups.length" class="im-group-empty">{{ $t('暂无自定义分类，可在下方新增。') }}</p>
        </div>
        <form class="im-group-add" @submit.prevent="save({ name }, true)">
          <input
            v-model="name"
            :placeholder="$t('新分类名称')"
            :aria-label="$t('新分类名称')"
            maxlength="80"
          />
          <button class="im-button im-primary" :disabled="busy || !name.trim()">
            {{ $t('新增分类') }}
          </button>
        </form>
        <p v-if="error" class="im-error" role="alert">{{ $systemMessage(error) }}</p>
      </section>
    </dialog>
  </Teleport>
</template>

<style scoped>
.im-group-modal {
  padding: 0;
  border: 0;
  margin: auto;
  background: transparent;
  max-width: calc(100vw - 36px);
  max-height: calc(100vh - 48px);
  overflow: visible;
}
.im-group-modal::backdrop {
  background: var(--overlay);
}
.im-group-modal > .im-dialog {
  max-height: calc(100vh - 48px);
}
.im-root-box {
  margin-bottom: 14px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--divider);
  background: var(--bg-main);
}
.im-root-box__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.im-root-box__head strong {
  font-size: 13px;
  color: var(--text-main);
}
.im-root-box__actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.im-root-box__path {
  margin: 6px 0 0;
  font-size: 11.5px;
  color: var(--text-sub);
  overflow-wrap: anywhere;
  line-height: 1.5;
}
.im-root-box__override {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--divider);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.im-root-box__sub {
  font-size: 11px;
  color: var(--text-faint);
  overflow-wrap: anywhere;
  flex: 1 1 180px;
}
.im-group-empty {
  margin: 4px 0 12px;
  font-size: 12.5px;
  color: var(--text-sub);
}
</style>
