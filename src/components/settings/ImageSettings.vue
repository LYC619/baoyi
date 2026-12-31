<script setup lang="ts">
import { tr } from "../../i18n/index.ts"

import { confirmDialog } from '@/composables/useDialog'
import { errorMessage } from '@/utils'
import { sanitizeImageDirName } from '@/utils/image-path'
import { computed, onMounted, ref, watch } from 'vue'
import PhotoViewControls from '@/components/image/PhotoViewControls.vue'
import ImageNetworkSettings from '@/components/settings/ImageNetworkSettings.vue'
import { usePhotoView } from '@/composables/usePhotoView'
import { useImageStore } from '@/stores/image'
import { useSettingsStore } from '@/stores/settings'
import ImageImportDialog from '@/components/image/ImageImportDialog.vue'
import { DEFAULT_IMAGE_PREFERENCES } from '@/utils/image-preferences'
import type { ImageGroup, ImageItem, ImagePreferences, ImageType } from '@/types/image'
import '@/styles/workspace.css'
import '@/components/image/image.css'

const props = defineProps<{ section: string }>()
const store = useImageStore(), settings = useSettingsStore(), api = window.baoyi.image
const type = ref<ImageType>(store.query.type || 'photo'), importing = ref(false), busy = ref(false), error = ref(''), message = ref('')
const rootKey = computed<'image_comic_root' | 'image_misc_root' | 'image_photo_root'>(() =>
  type.value === 'comic' ? 'image_comic_root' : type.value === 'misc' ? 'image_misc_root' : 'image_photo_root'
)
const typeFolderName = computed(() => (type.value === 'comic' ? '漫画' : type.value === 'misc' ? '杂图' : '照片'))
const globalLibraryRoot = computed(() => (settings.settings.image_library_root || '').trim())
const overrideRoot = computed(() => (settings.settings[rootKey.value] || '').trim())
const libraryRoot = computed(() => overrideRoot.value || (globalLibraryRoot.value ? `${globalLibraryRoot.value.replace(/[\\/]+$/, '')}\\${typeFolderName.value}` : ''))

function normalizeDirPath(raw: string): string {
  return raw.trim().replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase()
}
function parentDirOf(raw: string): string {
  const cleaned = raw.trim().replace(/[\\/]+/g, '\\').replace(/\\+$/, '')
  const idx = cleaned.lastIndexOf('\\')
  return idx > 0 ? cleaned.slice(0, idx) : cleaned
}
function baseNameOf(raw: string): string {
  const cleaned = raw.trim().replace(/[\\/]+/g, '\\').replace(/\\+$/, '')
  const idx = cleaned.lastIndexOf('\\')
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned
}

async function pickGlobalRoot() {
  await run(async () => {
    const dir = await api.pickRoot('all')
    if (dir) {
      await settings.patch({ image_library_root: dir })
      message.value = tr('已保存图库总根目录：{p0}', { p0: dir })
    }
  })
}
async function clearGlobalRoot() {
  await run(async () => {
    await settings.patch({ image_library_root: '' })
    message.value = tr('已清除图库总根目录')
  })
}
async function pickLibraryRoot() {
  await run(async () => {
    const dir = await api.pickRoot(type.value)
    if (dir) {
      await settings.patch({ [rootKey.value]: dir })
      message.value = tr('已保存单独目录：{p0}', { p0: dir })
    }
  })
}
async function clearLibraryRoot() {
  await run(async () => {
    await settings.patch({ [rootKey.value]: '' })
    message.value = globalLibraryRoot.value
      ? tr('已清除当前类型的单独目录，将自动沿用图库总根目录')
      : tr('已清除当前类型的单独目录')
  })
}

const selected = ref<string[]>([]), byCategory = ref(true), chooseTarget = ref(false), onlyUnorganized = ref(true), newGroup = ref(''), newTag = ref('')
const groups = computed(() => store.groups.filter(g => g.type === type.value)), photoView = usePhotoView(type)
watch(type, () => { selected.value = []; message.value = ''; error.value = '' })
watch(() => props.section, () => { selected.value = []; message.value = ''; error.value = '' })
watch(byCategory, (v) => { if (!v) chooseTarget.value = false })
const preferences = ref<ImagePreferences>({ ...DEFAULT_IMAGE_PREFERENCES })
const items = computed(() => store.items.filter(item => item.type === type.value))

/** 与后端 management.ts rememberedImageDirectory 保持完全一致的历史父目录推断 */
const inferredGroupDirs = computed(() => {
  const map = new Map<string, string>()
  for (const g of groups.value) {
    if (g.directory?.trim()) {
      map.set(g.id, g.directory.trim())
      continue
    }
    const expectedLeaf = sanitizeImageDirName(g.name).toLowerCase()
    const parents = [
      ...new Set(
        items.value
          .filter((item) => item.groupId === g.id && item.path)
          .map((item) => parentDirOf(item.path))
          .filter((parent) => baseNameOf(parent).toLowerCase() === expectedLeaf)
          .map((parent) => normalizeDirPath(parent))
      )
    ]
    if (parents.length === 1) map.set(g.id, parents[0])
  }
  return map
})

function expectedParentFor(item: ImageItem): string {
  const group = groups.value.find(g => g.id === item.groupId)
  if (libraryRoot.value) {
    return `${libraryRoot.value.replace(/[\\/]+$/, '')}\\${sanitizeImageDirName(group?.name || '未分类')}`
  }
  if (group?.id) return inferredGroupDirs.value.get(group.id) || ''
  return ''
}

function isAlreadyOrganized(item: ImageItem): boolean {
  const expected = expectedParentFor(item)
  if (!expected || !item.path) return false
  const normExpected = normalizeDirPath(expected)
  // 与后端 planImageMove L218 `same(source, parent)` 及 L220 `same(source, destination)` 保持 100% 一致
  return normalizeDirPath(item.path) === normExpected || normalizeDirPath(parentDirOf(item.path)) === normExpected
}

const canFilterOrganized = computed(
  () => props.section === 'organize' && byCategory.value && !chooseTarget.value && items.value.some(isAlreadyOrganized)
)
const organizedCount = computed(() => items.value.filter(isAlreadyOrganized).length)
const visibleItems = computed(() => {
  if (props.section === 'organize' && onlyUnorganized.value && byCategory.value && !chooseTarget.value) {
    return items.value.filter(item => !isAlreadyOrganized(item))
  }
  return items.value
})
watch(visibleItems, (list) => {
  const visibleIds = new Set(list.map(i => i.id))
  if (selected.value.some(id => !visibleIds.has(id))) {
    selected.value = selected.value.filter(id => visibleIds.has(id))
  }
})

const tags = computed(() => {
  const map = new Map<string, number>()
  for (const item of items.value) {
    for (const tag of item.tags || []) map.set(tag, (map.get(tag) || 0) + 1)
  }
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'))
})

const previewSpreadPages = computed(() => {
  if (preferences.value.mode !== 'double') return []
  if (preferences.value.coverSingle) {
    return preferences.value.direction === 'rtl' ? [3, 2] : [2, 3]
  }
  return preferences.value.direction === 'rtl' ? [2, 1] : [1, 2]
})

async function load() { await store.refresh() }
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true; error.value = ''; message.value = ''
  try { await action(); await load() } catch (cause) { error.value = errorMessage(cause) } finally { busy.value = false }
}
onMounted(() => void run(async () => { preferences.value = await api.preferences() }))
async function saveGroup(group?: ImageGroup, name?: string) {
  await run(async () => { await api.saveGroup({ ...group, type: type.value, name: (name ?? newGroup.value).trim() }); newGroup.value = '' })
}
async function reorder(group: ImageGroup, delta: number) {
  const list = [...groups.value]
  const index = list.findIndex(row => row.id === group.id)
  const nextIndex = index + delta
  if (index < 0 || nextIndex < 0 || nextIndex >= list.length) return
  ;[list[index], list[nextIndex]] = [list[nextIndex], list[index]]
  await run(async () => {
    for (let i = 0; i < list.length; i++) {
      if (list[i].sortOrder !== i) await api.saveGroup({ ...list[i], sortOrder: i })
    }
  })
}
async function removeGroup(group: ImageGroup) {
  if (!(await confirmDialog({ title: tr('删除分类「{p0}」？', { p0: group.name }), message: tr("作品记录与本地原文件均会保留，并归回未分类。"), confirmText: tr('删除分类'), tone: 'danger' }))) return
  await run(async () => { await api.removeGroup(group.id); if (store.query.groupId === group.id) store.query.groupId = undefined })
}
async function changeTag(from: string, to: string | null, inputEl?: HTMLInputElement) {
  if (to !== null && (!to.trim() || to.trim() === from)) {
    if (inputEl) inputEl.value = from
    return
  }
  const ok = await confirmDialog({
    title: to === null ? tr("移除标签「{p0}」？", { p0: from }) : tr("重命名标签「{p0}」？", { p0: from }),
    message: to === null
      ? tr("仅从当前类型的可见作品上移除该标签，本地文件不受影响。")
      : tr("仅作用于当前类型，将改为「{p0}」，同名标签会自动合并。", { p0: to.trim() }),
    confirmText: to === null ? tr("移除标签") : tr("确认修改"),
    tone: to === null ? 'danger' : 'default'
  })
  if (!ok) {
    if (inputEl) inputEl.value = from
    return
  }
  await run(async () => {
    const count = await api.renameTag(from, to, type.value)
    message.value = tr("已更新 {p0} 个作品", { p0: count })
    if (store.query.tag === from) store.query.tag = to?.trim() || undefined
  })
  if (error.value && inputEl) inputEl.value = from
}
async function rescan() {
  const ids = [...selected.value]
  await run(async () => {
    let updated = 0; const failures: string[] = []
    for (const id of ids) { try { await api.rescan(id); updated++ } catch (cause) { failures.push((store.items.find(item => item.id === id)?.name || id) + '：' + errorMessage(cause)) } }
    message.value = tr("已重扫 {p0} 个作品", { p0: updated }); error.value = failures.join('；')
  })
}
</script>

<template>
  <section class="ws image-settings">
    <div v-if="section !== 'network'" class="ws-toolbar"><label>{{ $t("图片类型") }}<select v-model="type" :aria-label="$t('图片类型')" :disabled="busy"><option value="comic">{{ $t("漫画") }}</option><option value="photo">{{ $t("照片") }}</option><option value="misc">{{ $t("杂图") }}</option></select></label></div>
    <p v-if="error || store.error" class="ws-error" role="alert">{{ $systemMessage(error || store.error) }}</p>
    <p v-if="message" role="status">{{ message }}</p>
    <ImageNetworkSettings v-if="section === 'network'" />
    <section v-else-if="section === 'scan' || section === 'organize' || section === 'tags'" class="ws-card">
      <h2>{{ section === 'scan' ? $t('扫描与识别') : section === 'organize' ? $t('目录整理') : $t('标签') }}</h2>
      <p class="ws-muted">{{ section === 'scan' ? $t('扫描目录或 ZIP／漫画压缩包，按文件顺序识别相册、漫画章节和页码。已有作品可重新扫描，更新新增或缺失页面。') : section === 'organize' ? $t('选择作品后按上方绑定的根目录和分类归位；移动前会显示完整路径预览，同名目录不会覆盖。') : $t('重命名或删除标签会同步更新当前类型的可见作品；也可向选中的作品添加标签。') }}</p>
      <p v-if="section==='scan'&&type!=='comic'" class="ws-muted">{{ $t("已导入的本地文件夹自动更新：放入、替换或移除图片后，等待文件稳定即可显示；启动时也会补扫。软件关闭期间无需保持运行。磁盘离线时保留索引；新文件夹仍需先导入。") }}</p>
      <div v-if="section === 'organize'" class="root-bind-card">
        <div class="root-bind-card__top">
          <strong>{{ $t('图库总根目录（推荐）') }}</strong>
          <div class="root-bind-card__btns">
            <button type="button" class="ws-button" :disabled="busy" @click="pickGlobalRoot">{{ globalLibraryRoot ? $t('更换总根目录') : $t('绑定总根目录') }}</button>
            <button v-if="globalLibraryRoot" type="button" class="ws-button" :disabled="busy" @click="clearGlobalRoot">{{ $t('清除') }}</button>
          </div>
        </div>
        <p class="ws-muted root-bind-card__path">
          {{
            globalLibraryRoot ||
            $t('绑定一个总目录（如 E:\\图片）后，照片、杂图与漫画将默认自动归位到「总根目录 / 照片|杂图|漫画 / 分类名 / 作品目录」，在线漫画也默认下载到对应目录。')
          }}
        </p>
      </div>
      <div v-if="section === 'organize'" class="root-bind-card root-bind-card--sub">
        <div class="root-bind-card__top">
          <strong>{{ type === 'comic' ? $t('漫画单独目录（可选覆盖）') : type === 'misc' ? $t('杂图单独目录（可选覆盖）') : $t('照片单独目录（可选覆盖）') }}</strong>
          <div class="root-bind-card__btns">
            <button type="button" class="ws-button" :disabled="busy" @click="pickLibraryRoot">{{ overrideRoot ? $t('更换单独目录') : $t('单独指定目录') }}</button>
            <button v-if="overrideRoot" type="button" class="ws-button" :disabled="busy" @click="clearLibraryRoot">{{ globalLibraryRoot ? $t('恢复继承') : $t('清除') }}</button>
          </div>
        </div>
        <p class="ws-muted root-bind-card__path">
          {{
            overrideRoot
              ? overrideRoot
              : globalLibraryRoot
                ? $t('当前自动继承图库总根目录：{p0}', { p0: libraryRoot })
                : $t('如需将当前类型单独存放到其他磁盘，可在此单独指定；留空时默认沿用上方图库总根目录。')
          }}
        </p>
      </div>
      <template v-if="section === 'tags'">
        <label v-if="type === 'comic'" class="tag-noise-opt">
          <input type="checkbox" :checked="Boolean(settings.settings.image_filter_noisy_tags)" :disabled="busy" @change="run(async () => { await settings.patch({ image_filter_noisy_tags: ($event.target as HTMLInputElement).checked }) })" />
          <span>{{ $t('在线漫画下载入库时，自动过滤展会编号（C100 等）与汉化组水印标签') }}</span>
        </label>
        <div v-for="tag in tags" :key="tag.name" class="manage-row">
          <input :value="tag.name" :aria-label="$t('重命名标签 {p0}', {p0: tag.name})" :disabled="busy" @change="changeTag(tag.name, ($event.target as HTMLInputElement).value, $event.target as HTMLInputElement)" />
          <small>{{ $t("{p0} 个作品", {p0: (tag.count)}) }}</small><button type="button" class="ws-button" :disabled="busy" @click="changeTag(tag.name, null)">{{ $t("删除") }}</button>
        </div>
        <p v-if="!tags.length" class="ws-muted">{{ $t("暂无标签，可先选择作品再添加。") }}</p>
      </template>
      <div class="ws-toolbar">
        <button v-if="section === 'scan'" type="button" class="ws-button" :disabled="busy" @click="importing = true">{{ $t("扫描并导入") }}</button>
        <button type="button" class="ws-button" :disabled="busy || !visibleItems.length" @click="selected = visibleItems.map(item => item.id)">
          {{ section === 'organize' && canFilterOrganized && onlyUnorganized ? $t('全选待整理（{p0}）', { p0: visibleItems.length }) : $t('全选当前类型') }}
        </button>
        <button type="button" class="ws-button" :disabled="busy" @click="selected = []">{{ $t("清空选择") }}</button>
        <label v-if="canFilterOrganized" class="unorganized-toggle">
          <input v-model="onlyUnorganized" type="checkbox" :disabled="busy" />
          <span>{{ $t("仅显示待整理作品（已隐藏 {p0} 个已就位作品）", { p0: organizedCount }) }}</span>
        </label>
      </div>
      <div class="item-list">
        <label v-for="item in visibleItems" :key="item.id">
          <input v-model="selected" type="checkbox" :value="item.id" :disabled="busy" />
          <span>{{ item.name }}<small>{{ item.path }}</small></span>
        </label>
        <p v-if="!items.length" class="ws-muted">{{ $t("当前类型还没有作品。") }}</p>
        <p v-else-if="!visibleItems.length" class="ws-muted">{{ $t("当前类型下的全部 {p0} 个作品均已按分类整理就位，暂无新增待整理作品。", { p0: items.length }) }}</p>
      </div>
      <div class="ws-toolbar organize-footer-bar">
        <button v-if="section === 'scan'" type="button" class="ws-button primary" :disabled="busy || !selected.length" @click="rescan">{{ $t("重新扫描所选（{p0}）", {p0: (selected.length)}) }}</button>
        <template v-else-if="section === 'organize'">
          <label>
            <input v-model="byCategory" type="checkbox" :disabled="busy" />
            {{
              chooseTarget
                ? $t("按分类建立子目录")
                : libraryRoot
                  ? $t("按分类存放（移入已绑定的库根目录）")
                  : $t("按分类存放（沿用已记住的目录）")
            }}
          </label>
          <label v-if="byCategory" :title="$t('仅本次移动时临时弹窗另选一个目录，不会改动上方已绑定的图库根目录')">
            <input v-model="chooseTarget" type="checkbox" :disabled="busy" />
            {{ $t("本次临时另选目标目录") }}
          </label>
          <button type="button" class="ws-button primary" :disabled="busy || !selected.length" @click="run(async () => { const result = await api.move([...selected], byCategory, chooseTarget); if (result) message = $t('已移动 {p0} 项。{p1}', {p0: result.moved, p1: result.warnings.join('；')}) })">{{ $t("预览并移动") }}</button>
        </template>
        <template v-else>
          <input v-model="newTag" maxlength="60" :placeholder="$t('新标签')" :aria-label="$t('新标签')" :disabled="busy" />
          <button type="button" class="ws-button primary" :disabled="busy || !selected.length || !newTag.trim()" @click="run(async () => { await api.bulkUpdate([...selected], { tags: { mode: 'add', values: [newTag.trim()] } }); newTag = ''; message = $t('已添加标签') })">{{ $t("添加到所选作品") }}</button>
        </template>
      </div>
    </section>
    <section v-else-if="section === 'categories'" class="ws-card">
      <h2>{{ $t("图片分类") }}</h2><p class="ws-muted">{{ $t("漫画、照片和杂图各自管理分类，允许同名。隐藏分类会同时隐藏其内容；修改分类名会保留原存放目录。目录留空时，首次整理后自动记住。") }}</p>
      <div v-for="(group, index) in groups" :key="group.id" class="manage-row">
        <button type="button" class="ws-button" :disabled="busy || index === 0" :aria-label="$t('上移分类')" @click="reorder(group, -1)">↑</button>
        <button type="button" class="ws-button" :disabled="busy || index === groups.length - 1" :aria-label="$t('下移分类')" @click="reorder(group, 1)">↓</button>
        <input :value="group.name" :aria-label="$t('分类 {p0}', {p0: group.name})" :disabled="busy" @change="saveGroup(group, ($event.target as HTMLInputElement).value)" />
        <input :value="group.directory" :aria-label="$t('存放目录 {p0}', {p0: group.name})" :placeholder="$t('存放目录（首次整理后记住）')" :disabled="busy" @change="run(async()=>{await api.saveGroup({...group,directory:($event.target as HTMLInputElement).value.trim()})})" />
        <label><input type="checkbox" :checked="group.hidden" :disabled="busy" @change="run(async () => { await api.saveGroup({ ...group, hidden: !group.hidden }) })" />{{ $t("隐藏") }}</label>
        <button type="button" class="ws-button" :disabled="busy" @click="removeGroup(group)">{{ $t("删除") }}</button>
      </div>
      <div class="ws-toolbar"><input v-model="newGroup" :placeholder="$t('新分类名称')" :aria-label="$t('新分类名称')" maxlength="80" /><button type="button" class="ws-button" :disabled="busy || !newGroup.trim()" @click="saveGroup()">{{ $t("新增分类") }}</button></div>
    </section>
    <section v-else-if="section === 'reader'" class="ws-card ws-form image-reader-settings">
      <template v-if="type!=='comic'"><h2>{{ $t("照片与杂图浏览") }}</h2><PhotoViewControls :view="photoView"/><p class="ws-muted">{{ $t("当前类型单独记住展示方式。组合按文件夹展示，单张可直接浏览；自适配保留原比例，按文件夹分组时各组独立排列。") }}</p></template>
      <h2>{{ $t("默认阅读偏好") }}</h2><p class="ws-muted">{{ $t("全局共享默认值，用于尚未单独定制的作品；其中双页、阅读方向与封面单页仅对漫画生效。作品内保存的偏好继续优先使用。") }}</p>
      <div class="reader-pref-grid">
        <div class="reader-pref-fields">
          <label>{{ $t("翻页方式") }}<select v-model="preferences.mode"><option value="single">{{ $t("单页") }}</option><option value="double">{{ $t("双页") }}</option><option value="scroll">{{ $t("连续滚动") }}</option></select></label>
          <label>
            {{ $t("阅读方向") }}
            <select v-model="preferences.direction" :disabled="preferences.mode === 'scroll'">
              <option value="ltr">{{ $t("从左向右") }}</option>
              <option value="rtl">{{ $t("从右向左") }}</option>
            </select>
          </label>
          <label>{{ $t("适应方式") }}<select v-model="preferences.fit"><option value="screen">{{ $t("适应屏幕") }}</option><option value="width">{{ $t("适应宽度") }}</option><option value="original">{{ $t("原始大小") }}</option></select></label>
          <label class="cover-single-opt"><input v-model="preferences.coverSingle" type="checkbox" :disabled="preferences.mode !== 'double'" />{{ $t("封面单独显示（双页模式）") }}</label>
        </div>
        <div class="manga-preview-box" :aria-label="$t('图片阅读排布预览')">
          <header class="manga-preview-head">
            <span>{{ $t("排布实时示意") }}</span>
            <small>
              {{ preferences.mode === 'single' ? $t('单页') : preferences.mode === 'double' ? $t('双页') : $t('连续滚动') }}
              <template v-if="preferences.mode !== 'scroll'">
                · {{ preferences.direction === 'rtl' ? $t('右 → 左') : $t('左 → 右') }}
              </template>
              · {{ preferences.fit === 'screen' ? $t('适应屏幕') : preferences.fit === 'width' ? $t('适应宽度') : $t('原始大小') }}
            </small>
          </header>
          <div class="manga-preview-stage" :class="[`fit--${preferences.fit}`, `mode--${preferences.mode}`]">
            <template v-if="preferences.mode === 'single'">
              <div class="manga-single-wrap">
                <span class="manga-dir-arrow" v-if="preferences.direction === 'rtl'">←</span>
                <div class="manga-page manga-page--cover"><strong>{{ $t("第 1 页") }}</strong><small>{{ $t("封面") }}</small></div>
                <span class="manga-dir-arrow" v-if="preferences.direction === 'ltr'">→</span>
              </div>
              <small class="manga-preview-caption">{{ preferences.direction === 'rtl' ? $t('向左侧翻到下一页（日漫习惯）') : $t('向右侧翻到下一页') }}</small>
            </template>
            <template v-else-if="preferences.mode === 'double'">
              <div v-if="preferences.coverSingle" class="manga-double-stack">
                <div class="manga-step">
                  <small>{{ $t("首屏") }}</small>
                  <div class="manga-page manga-page--mini manga-page--cover"><strong>{{ $t("封面") }}</strong></div>
                </div>
                <span class="manga-step-arrow">→</span>
                <div class="manga-step">
                  <small>{{ $t("正文跨页") }}</small>
                  <div class="manga-spread">
                    <div v-for="p in previewSpreadPages" :key="p" class="manga-page manga-page--mini"><strong>{{ $t("第 {p0} 页", { p0: p }) }}</strong></div>
                  </div>
                </div>
              </div>
              <div v-else class="manga-spread manga-spread--lg">
                <div v-for="p in previewSpreadPages" :key="p" class="manga-page" :class="{ 'manga-page--cover': p === 1 }">
                  <strong>{{ p === 1 ? $t('封面') : $t('第 {p0} 页', { p0: p }) }}</strong>
                </div>
              </div>
              <small class="manga-preview-caption">{{ preferences.direction === 'rtl' ? $t('跨页按右页先行、左页接续排布') : $t('跨页按左页先行、右页接续排布') }}</small>
            </template>
            <template v-else>
              <div class="manga-scroll-strip">
                <div class="manga-scroll-page manga-page--cover"><strong>{{ $t("第 1 页 · 封面") }}</strong></div>
                <div class="manga-scroll-page"><strong>{{ $t("第 2 页") }}</strong></div>
                <div class="manga-scroll-page"><strong>{{ $t("第 3 页") }}</strong></div>
              </div>
              <small class="manga-preview-caption">{{ $t("纵向无缝连续滚动，适合条漫与长图浏览") }}</small>
            </template>
          </div>
        </div>
      </div>
      <button type="button" class="ws-button primary" :disabled="busy" @click="run(async () => { preferences = await api.preferences(JSON.parse(JSON.stringify(preferences))); message = $t('阅读偏好已保存') })">{{ $t("保存阅读偏好") }}</button>
    </section>
    <ImageImportDialog v-if="importing" :type="type" @close="importing = false; load()" />
  </section>
</template>

<style scoped>
.image-settings h2{font-size:18px;margin:0 0 12px}.manage-row{display:flex;gap:8px;align-items:center;margin:12px 0}.manage-row>input{min-width:0;flex:1}.manage-row small{color:var(--text-faint)}.item-list{max-height:320px;overflow:auto;margin:16px 0}.item-list>label{display:flex;gap:10px;padding:8px 0;align-items:center}.item-list span{min-width:0}.item-list small{display:block;overflow-wrap:anywhere;color:var(--text-faint)}.root-bind-card{margin:12px 0;padding:12px 14px;border:1px solid var(--divider);border-radius:8px;background:var(--bg-main)}.root-bind-card__top{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}.root-bind-card__btns{display:flex;gap:6px}.root-bind-card__path{margin:6px 0 0;overflow-wrap:anywhere}.tag-noise-opt{display:flex;align-items:center;gap:8px;margin:10px 0 14px;font-size:12.5px;color:var(--text-sub);cursor:pointer}.tag-noise-opt input{accent-color:var(--accent)}.unorganized-toggle{margin-left:auto;display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--text-sub);cursor:pointer}.unorganized-toggle input{accent-color:var(--accent)}.organize-footer-bar{flex-wrap:wrap;gap:10px 16px}
.reader-pref-grid{display:grid;grid-template-columns:minmax(210px,1fr) minmax(260px,1.25fr);gap:18px;align-items:start;margin:10px 0 14px}
.reader-pref-fields{display:flex;flex-direction:column;gap:12px}
.cover-single-opt{display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer}
.manga-preview-box{border:1px solid var(--divider);border-radius:8px;overflow:hidden;background:var(--bg-main)}
.manga-preview-head{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 12px;border-bottom:1px solid var(--divider);background:var(--bg-elevated);font-size:12px;color:var(--text-sub)}
.manga-preview-head small{color:var(--text-sub)}
.manga-preview-stage{min-height:178px;padding:14px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:var(--bg-side)}
.manga-single-wrap{display:flex;align-items:center;gap:12px;width:100%;justify-content:center}
.manga-dir-arrow{font-size:16px;color:var(--accent-ink,var(--accent));font-weight:700}
.manga-page{width:76px;height:106px;border-radius:4px;border:1px solid var(--border);background:var(--bg-card);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;font-size:11px;color:var(--text-main);box-shadow:0 2px 6px rgba(0,0,0,0.08);transition:width 0.15s ease,height 0.15s ease}
.manga-page--cover{border-color:var(--accent);background:var(--active-surface);color:var(--accent-ink,var(--accent))}
.manga-page small{font-size:10px;opacity:0.85}
.manga-page--mini{width:50px;height:70px;font-size:10px}
.fit--width .manga-page:not(.manga-page--mini){width:142px;height:104px}
.fit--original .manga-page:not(.manga-page--mini){width:96px;height:122px;border-style:dashed}
.fit--width .manga-page--mini{width:64px;height:66px}
.fit--original .manga-page--mini{width:58px;height:82px;border-style:dashed}
.manga-double-stack{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:center}
.manga-step{display:flex;flex-direction:column;align-items:center;gap:4px}
.manga-step>small{font-size:11px;color:var(--text-sub)}
.manga-step-arrow{color:var(--text-sub);font-size:14px}
.manga-spread{display:flex;gap:3px}
.manga-spread--lg .manga-page{width:72px;height:100px}
.fit--width .manga-spread--lg .manga-page{width:102px;height:96px}
.fit--original .manga-spread--lg .manga-page{width:84px;height:114px;border-style:dashed}
.manga-scroll-strip{display:flex;flex-direction:column;gap:5px;width:54%;transition:width 0.15s ease}
.fit--width .manga-scroll-strip{width:94%}
.fit--original .manga-scroll-strip{width:74%}
.fit--original .manga-scroll-page{border-style:dashed}
.manga-scroll-page{height:34px;border-radius:4px;border:1px solid var(--border);background:var(--bg-card);display:flex;align-items:center;justify-content:center;font-size:11px;color:var(--text-main)}
.manga-preview-caption{font-size:11.5px;color:var(--text-sub);text-align:center}
@media (max-width:720px){.reader-pref-grid{grid-template-columns:1fr}}
</style>
