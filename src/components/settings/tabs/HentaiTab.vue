<script setup lang="ts">
import { tr } from '@/i18n'
import { computed, onMounted, ref, watch } from 'vue'
import { ChevronDown, ChevronRight, RotateCcw } from 'lucide-vue-next'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import { useSettingsStore } from '@/stores/settings'
import { enabledModuleSet } from '@/composables/useModules'
import { useVideoStore } from '@/stores/video'
import { useImageStore } from '@/stores/image'
import { useGameStore } from '@/stores/game'
import { useSoftwareStore } from '@/stores/software'
import { useDocumentsStore } from '@/stores/documents'
import { workspace } from '@/utils/workspace-api'
import type { Category, PrivacyModuleKey, PrivacyRules } from '@/types'
import type { ImageGroup } from '@/types/image'
import type { DocumentCategory, DocumentCustomGroup } from '@/types/workspace'

const DEFAULT_RULES: PrivacyRules = {
  show_titlebar_toggle: false,
  hidden_modules: [],
  video_categories: ['里番'],
  video_collections: [],
  hide_adult_video_sources: true,
  image_types: [],
  image_group_ids: [],
  hide_online_comics: true,
  game_categories: [],
  software_categories: [],
  document_submodules: [],
  document_category_ids: [],
  document_group_ids: []
}

const settings = useSettingsStore()
const video = useVideoStore()
const images = useImageStore()
const game = useGameStore()
const software = useSoftwareStore()
const documents = useDocumentsStore()
const { success, error } = useToast()

const hideHentai = ref(settings.settings.hide_hentai)
watch(() => settings.settings.hide_hentai, (value) => {
  hideHentai.value = value
})

const rules = computed<PrivacyRules>(() => ({
  ...DEFAULT_RULES,
  ...(settings.settings.privacy_rules ?? {})
}))

const expanded = ref<Record<PrivacyModuleKey, boolean>>({
  video: true,
  image: false,
  game: false,
  software: false,
  document: false
})

const videoCategories = ref<Category[]>([])
const videoCollections = ref<string[]>([])
const imageGroups = ref<ImageGroup[]>([])
const gameCategories = ref<Category[]>([])
const softwareCategories = ref<Category[]>([])
const docCategories = ref<DocumentCategory[]>([])
const docGroups = ref<DocumentCustomGroup[]>([])

onMounted(async () => {
  const [vCats, gCats, sCats, imgGrps, dCats, dGrps, vCounts] = await Promise.all([
    window.baoyi.categories.list('video').catch(() => [] as Category[]),
    window.baoyi.categories.list('game').catch(() => [] as Category[]),
    window.baoyi.categories.list('software').catch(() => [] as Category[]),
    window.baoyi.image.groups().catch(() => [] as ImageGroup[]),
    workspace.documents.categories().catch(() => [] as DocumentCategory[]),
    workspace.documents.customGroups().catch(() => [] as DocumentCustomGroup[]),
    window.baoyi.video.counts().catch(() => null)
  ])
  videoCategories.value = vCats
  gameCategories.value = gCats
  softwareCategories.value = sCats
  imageGroups.value = imgGrps
  docCategories.value = dCats
  docGroups.value = dGrps
  const cols = new Set<string>()
  if (vCounts) {
    for (const c of [...(vCounts.collections ?? []), ...(vCounts.audio_collections ?? []), ...(vCounts.hentai_collections ?? [])]) {
      if (c.name) cols.add(c.name)
    }
  }
  videoCollections.value = [...cols].sort((a, b) => a.localeCompare(b, 'zh'))
})

const videoCategoryNames = computed(() => {
  const set = new Set(videoCategories.value.map((c) => c.name))
  for (const name of rules.value.video_categories) set.add(name)
  return [...set]
})

const videoCollectionNames = computed(() => {
  const set = new Set(videoCollections.value)
  for (const name of rules.value.video_collections) set.add(name)
  return [...set]
})

const gameCategoryNames = computed(() => {
  const set = new Set(gameCategories.value.map((c) => c.name))
  for (const name of rules.value.game_categories) set.add(name)
  return [...set]
})

const softwareCategoryNames = computed(() => {
  const set = new Set(softwareCategories.value.map((c) => c.name))
  for (const name of rules.value.software_categories) set.add(name)
  return [...set]
})

const hiddenModuleCount = computed(() => rules.value.hidden_modules.length)
const enabledSet = computed(() => enabledModuleSet(settings.settings))

function isModuleHidden(mod: PrivacyModuleKey): boolean {
  return rules.value.hidden_modules.includes(mod)
}

function canHideModule(mod: PrivacyModuleKey): boolean {
  if (isModuleHidden(mod)) return true
  if (hiddenModuleCount.value >= 4) return false
  const nextHidden = new Set<string>(rules.value.hidden_modules)
  nextHidden.add(mod)
  const remainingVisible = [...enabledSet.value].filter((m) => !nextHidden.has(m))
  return remainingVisible.length >= 1
}

function moduleBadgeCount(mod: PrivacyModuleKey): number {
  const r = rules.value
  if (isModuleHidden(mod)) return 1
  if (mod === 'video') {
    return r.video_categories.length + r.video_collections.length + (r.hide_adult_video_sources ? 1 : 0)
  }
  if (mod === 'image') {
    return r.image_types.length + r.image_group_ids.length + (r.hide_online_comics ? 1 : 0)
  }
  if (mod === 'game') return r.game_categories.length
  if (mod === 'software') return r.software_categories.length
  return r.document_submodules.length + r.document_category_ids.length + r.document_group_ids.length
}

const summaryText = computed(() => {
  const r = rules.value
  const parts: string[] = []
  if (r.hidden_modules.length) {
    const names: Record<PrivacyModuleKey, string> = {
      software: tr('软件'),
      game: tr('游戏'),
      video: tr('影视'),
      image: tr('图片'),
      document: tr('文库')
    }
    parts.push(tr('整模块：{p0}', { p0: r.hidden_modules.map((m) => names[m]).join('、') }))
  }
  if (!isModuleHidden('video')) {
    const vParts: string[] = []
    if (r.video_categories.length) vParts.push(r.video_categories.join('、'))
    if (r.video_collections.length) vParts.push(tr('{p0} 个分组', { p0: r.video_collections.length }))
    if (r.hide_adult_video_sources) vParts.push(tr('成人向视频源'))
    if (vParts.length) parts.push(tr('影视（{p0}）', { p0: vParts.join(' / ') }))
  }
  if (!isModuleHidden('image')) {
    const iParts: string[] = []
    if (r.image_types.length) {
      const tMap = { photo: tr('照片'), misc: tr('杂图'), comic: tr('漫画') }
      iParts.push(r.image_types.map((t) => tMap[t]).join('、'))
    }
    if (r.image_group_ids.length) iParts.push(tr('{p0} 个分组', { p0: r.image_group_ids.length }))
    if (r.hide_online_comics) iParts.push(tr('在线漫画源'))
    if (iParts.length) parts.push(tr('图片（{p0}）', { p0: iParts.join(' / ') }))
  }
  if (!isModuleHidden('game') && r.game_categories.length) {
    parts.push(tr('游戏（{p0}）', { p0: r.game_categories.join('、') }))
  }
  if (!isModuleHidden('software') && r.software_categories.length) {
    parts.push(tr('软件（{p0}）', { p0: r.software_categories.join('、') }))
  }
  if (!isModuleHidden('document')) {
    const dCount = r.document_submodules.length + r.document_category_ids.length + r.document_group_ids.length
    if (dCount) parts.push(tr('文库（{p0} 项规则）', { p0: dCount }))
  }
  return parts.length ? parts.join('；') : tr('尚未勾选任何隐藏范围')
})

async function reloadLibraries(): Promise<void> {
  const enabled = enabledModuleSet(settings.settings)
  await Promise.all([
    enabled.has('video') ? video.reload().catch(() => {}) : Promise.resolve(),
    enabled.has('image') ? images.refresh().catch(() => {}) : Promise.resolve(),
    enabled.has('game') ? game.reload().catch(() => {}) : Promise.resolve(),
    enabled.has('software') ? software.reload().catch(() => {}) : Promise.resolve(),
    enabled.has('document') ? documents.refresh().catch(() => {}) : Promise.resolve()
  ])
  const sel = video.selection
  if (sel.kind === 'category' && !video.counts.categories.some((c) => c.name === sel.value)) {
    video.select({ kind: 'group', value: 'all' })
  }
}

async function saveRules(next: PrivacyRules, notice?: string): Promise<void> {
  try {
    await settings.patch({ privacy_rules: next })
    if (settings.settings.hide_hentai) await reloadLibraries()
    if (notice) success(notice)
  } catch (cause) {
    error(errorMessage(cause))
  }
}

async function toggleHideHentai(): Promise<void> {
  const next = hideHentai.value
  try {
    await settings.patch({ hide_hentai: next })
    await reloadLibraries()
    success(next ? tr('隐私内容已隐藏') : tr('隐私内容已恢复显示'))
  } catch (cause) {
    hideHentai.value = !next
    error(errorMessage(cause))
  }
}

function toggleArrayItem<T extends string>(list: T[], item: T): T[] {
  return list.includes(item) ? list.filter((v) => v !== item) : [...list, item]
}

function toggleHiddenModule(mod: PrivacyModuleKey): void {
  if (!canHideModule(mod)) {
    error(tr('至少需要保留一个可见的资源模块'))
    return
  }
  void saveRules({ ...rules.value, hidden_modules: toggleArrayItem(rules.value.hidden_modules, mod) })
}

function toggleFieldItem<K extends 'video_categories' | 'video_collections' | 'image_types' | 'image_group_ids' | 'game_categories' | 'software_categories' | 'document_submodules' | 'document_category_ids' | 'document_group_ids'>(
  key: K,
  value: PrivacyRules[K][number]
): void {
  const current = rules.value[key] as string[]
  void saveRules({ ...rules.value, [key]: toggleArrayItem(current, value) as PrivacyRules[K] })
}

function toggleBoolField(key: 'show_titlebar_toggle' | 'hide_adult_video_sources' | 'hide_online_comics', checked: boolean): void {
  void saveRules({ ...rules.value, [key]: checked })
}

function resetRules(): void {
  void saveRules({ ...DEFAULT_RULES }, tr('已恢复默认隐私隐藏规则'))
}

function imageTypeLabel(type: string): string {
  return type === 'photo' ? tr('照片') : type === 'misc' ? tr('杂图') : tr('漫画')
}
</script>

<template>
<section class="panel">
  <div class="sec-head">
    <h2>{{ $t("隐私内容显示") }}</h2>
    <label class="switch">
      <input v-model="hideHentai" type="checkbox" @change="toggleHideHentai" />
      <span>{{ hideHentai ? $t('已隐藏') : $t('正常显示') }}</span>
    </label>
  </div>

  <p class="sec-desc">
    {{ $t("开启后将按下方清单统一收起对应模块、分类、分组与在线来源入口，全局搜索、日志角标、手机同看与归档助理均同步过滤；原记录和本地文件完整保留，关闭开关后随时恢复。") }}
  </p>

  <div class="privacy-summary">
    <span class="privacy-summary__label">{{ $t("当前隐藏范围") }}</span>
    <span class="privacy-summary__text">{{ summaryText }}</span>
  </div>

  <div class="privacy-quickbar">
    <label class="privacy-check">
      <input
        type="checkbox"
        :checked="rules.show_titlebar_toggle"
        @change="toggleBoolField('show_titlebar_toggle', ($event.target as HTMLInputElement).checked)"
      />
      <span>{{ $t("在顶栏显示低调的眼睛快捷图标") }}</span>
    </label>
    <span class="privacy-hotkey">
      {{ $t("快捷切换") }}：<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd>
    </span>
    <button type="button" class="btn btn--ghost btn--sm" @click="resetRules">
      <RotateCcw :size="13" />
      <span>{{ $t("恢复默认规则") }}</span>
    </button>
  </div>

  <div class="privacy-modules">
    <!-- 影视与音频 -->
    <div class="priv-card">
      <button type="button" class="priv-card__head" @click="expanded.video = !expanded.video">
        <ChevronDown v-if="expanded.video" :size="15" />
        <ChevronRight v-else :size="15" />
        <span class="priv-card__title">{{ $t("影视与音频") }}</span>
        <span v-if="isModuleHidden('video')" class="priv-badge priv-badge--full">{{ $t("整模块隐藏") }}</span>
        <span v-else-if="moduleBadgeCount('video') > 0" class="priv-badge">{{ $t("已选 {p0} 项", { p0: moduleBadgeCount('video') }) }}</span>
      </button>
      <div v-if="expanded.video" class="priv-card__body">
        <label class="privacy-check">
          <input type="checkbox" :checked="isModuleHidden('video')" :disabled="!canHideModule('video')" @change="toggleHiddenModule('video')" />
          <span>{{ $t("隐藏整个「影视」模块") }}</span>
        </label>
        <template v-if="!isModuleHidden('video')">
          <label class="privacy-check">
            <input type="checkbox" :checked="rules.hide_adult_video_sources" @change="toggleBoolField('hide_adult_video_sources', ($event.target as HTMLInputElement).checked)" />
            <span>{{ $t("隐藏成人向在线视频源（Hanime / JAVDB 及成人订阅源）") }}</span>
          </label>
          <div class="priv-group">
            <span class="priv-group__label">{{ $t("隐藏以下影视类型") }}</span>
            <div class="priv-chips">
              <button
                v-for="name in videoCategoryNames"
                :key="name"
                type="button"
                class="priv-chip"
                :class="{ 'priv-chip--on': rules.video_categories.includes(name) }"
                @click="toggleFieldItem('video_categories', name)"
              >{{ name }}</button>
            </div>
          </div>
          <div v-if="videoCollectionNames.length" class="priv-group">
            <span class="priv-group__label">{{ $t("隐藏以下影视分组") }}</span>
            <div class="priv-chips">
              <button
                v-for="col in videoCollectionNames"
                :key="col"
                type="button"
                class="priv-chip"
                :class="{ 'priv-chip--on': rules.video_collections.includes(col) }"
                @click="toggleFieldItem('video_collections', col)"
              >{{ col }}</button>
            </div>
          </div>
        </template>
      </div>
    </div>

    <!-- 图片与漫画 -->
    <div class="priv-card">
      <button type="button" class="priv-card__head" @click="expanded.image = !expanded.image">
        <ChevronDown v-if="expanded.image" :size="15" />
        <ChevronRight v-else :size="15" />
        <span class="priv-card__title">{{ $t("图片与漫画") }}</span>
        <span v-if="isModuleHidden('image')" class="priv-badge priv-badge--full">{{ $t("整模块隐藏") }}</span>
        <span v-else-if="moduleBadgeCount('image') > 0" class="priv-badge">{{ $t("已选 {p0} 项", { p0: moduleBadgeCount('image') }) }}</span>
      </button>
      <div v-if="expanded.image" class="priv-card__body">
        <label class="privacy-check">
          <input type="checkbox" :checked="isModuleHidden('image')" :disabled="!canHideModule('image')" @change="toggleHiddenModule('image')" />
          <span>{{ $t("隐藏整个「图片」模块") }}</span>
        </label>
        <template v-if="!isModuleHidden('image')">
          <label class="privacy-check">
            <input type="checkbox" :checked="rules.hide_online_comics" @change="toggleBoolField('hide_online_comics', ($event.target as HTMLInputElement).checked)" />
            <span>{{ $t("隐藏在线漫画源（哔咔 / JM 浏览入口与下载记录）") }}</span>
          </label>
          <div class="priv-group">
            <span class="priv-group__label">{{ $t("隐藏以下图片类型") }}</span>
            <div class="priv-chips">
              <button
                v-for="t in (['photo', 'misc', 'comic'] as const)"
                :key="t"
                type="button"
                class="priv-chip"
                :class="{ 'priv-chip--on': rules.image_types.includes(t) }"
                @click="toggleFieldItem('image_types', t)"
              >{{ imageTypeLabel(t) }}</button>
            </div>
          </div>
          <div v-if="imageGroups.length" class="priv-group">
            <span class="priv-group__label">{{ $t("隐藏以下图片分类") }}</span>
            <div class="priv-chips">
              <button
                v-for="g in imageGroups"
                :key="g.id"
                type="button"
                class="priv-chip"
                :class="{ 'priv-chip--on': rules.image_group_ids.includes(g.id) }"
                @click="toggleFieldItem('image_group_ids', g.id)"
              >{{ imageTypeLabel(g.type) }} · {{ g.name }}</button>
            </div>
          </div>
        </template>
      </div>
    </div>

    <!-- 游戏 -->
    <div class="priv-card">
      <button type="button" class="priv-card__head" @click="expanded.game = !expanded.game">
        <ChevronDown v-if="expanded.game" :size="15" />
        <ChevronRight v-else :size="15" />
        <span class="priv-card__title">{{ $t("游戏") }}</span>
        <span v-if="isModuleHidden('game')" class="priv-badge priv-badge--full">{{ $t("整模块隐藏") }}</span>
        <span v-else-if="moduleBadgeCount('game') > 0" class="priv-badge">{{ $t("已选 {p0} 项", { p0: moduleBadgeCount('game') }) }}</span>
      </button>
      <div v-if="expanded.game" class="priv-card__body">
        <label class="privacy-check">
          <input type="checkbox" :checked="isModuleHidden('game')" :disabled="!canHideModule('game')" @change="toggleHiddenModule('game')" />
          <span>{{ $t("隐藏整个「游戏」模块") }}</span>
        </label>
        <div v-if="!isModuleHidden('game') && gameCategoryNames.length" class="priv-group">
          <span class="priv-group__label">{{ $t("隐藏以下游戏分类") }}</span>
          <div class="priv-chips">
            <button
              v-for="name in gameCategoryNames"
              :key="name"
              type="button"
              class="priv-chip"
              :class="{ 'priv-chip--on': rules.game_categories.includes(name) }"
              @click="toggleFieldItem('game_categories', name)"
            >{{ name }}</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 软件 -->
    <div class="priv-card">
      <button type="button" class="priv-card__head" @click="expanded.software = !expanded.software">
        <ChevronDown v-if="expanded.software" :size="15" />
        <ChevronRight v-else :size="15" />
        <span class="priv-card__title">{{ $t("软件") }}</span>
        <span v-if="isModuleHidden('software')" class="priv-badge priv-badge--full">{{ $t("整模块隐藏") }}</span>
        <span v-else-if="moduleBadgeCount('software') > 0" class="priv-badge">{{ $t("已选 {p0} 项", { p0: moduleBadgeCount('software') }) }}</span>
      </button>
      <div v-if="expanded.software" class="priv-card__body">
        <label class="privacy-check">
          <input type="checkbox" :checked="isModuleHidden('software')" :disabled="!canHideModule('software')" @change="toggleHiddenModule('software')" />
          <span>{{ $t("隐藏整个「软件」模块") }}</span>
        </label>
        <div v-if="!isModuleHidden('software') && softwareCategoryNames.length" class="priv-group">
          <span class="priv-group__label">{{ $t("隐藏以下软件分类") }}</span>
          <div class="priv-chips">
            <button
              v-for="name in softwareCategoryNames"
              :key="name"
              type="button"
              class="priv-chip"
              :class="{ 'priv-chip--on': rules.software_categories.includes(name) }"
              @click="toggleFieldItem('software_categories', name)"
            >{{ name }}</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 文库 -->
    <div class="priv-card">
      <button type="button" class="priv-card__head" @click="expanded.document = !expanded.document">
        <ChevronDown v-if="expanded.document" :size="15" />
        <ChevronRight v-else :size="15" />
        <span class="priv-card__title">{{ $t("文库") }}</span>
        <span v-if="isModuleHidden('document')" class="priv-badge priv-badge--full">{{ $t("整模块隐藏") }}</span>
        <span v-else-if="moduleBadgeCount('document') > 0" class="priv-badge">{{ $t("已选 {p0} 项", { p0: moduleBadgeCount('document') }) }}</span>
      </button>
      <div v-if="expanded.document" class="priv-card__body">
        <label class="privacy-check">
          <input type="checkbox" :checked="isModuleHidden('document')" :disabled="!canHideModule('document')" @change="toggleHiddenModule('document')" />
          <span>{{ $t("隐藏整个「文库」模块") }}</span>
        </label>
        <template v-if="!isModuleHidden('document')">
          <div class="priv-group">
            <span class="priv-group__label">{{ $t("隐藏以下文库子区") }}</span>
            <div class="priv-chips">
              <button
                type="button"
                class="priv-chip"
                :class="{ 'priv-chip--on': rules.document_submodules.includes('reading') }"
                @click="toggleFieldItem('document_submodules', 'reading')"
              >{{ $t("阅读") }}</button>
              <button
                type="button"
                class="priv-chip"
                :class="{ 'priv-chip--on': rules.document_submodules.includes('archive') }"
                @click="toggleFieldItem('document_submodules', 'archive')"
              >{{ $t("资料") }}</button>
            </div>
          </div>
          <div v-if="docCategories.length" class="priv-group">
            <span class="priv-group__label">{{ $t("隐藏以下文库分类") }}</span>
            <div class="priv-chips">
              <button
                v-for="cat in docCategories"
                :key="cat.id"
                type="button"
                class="priv-chip"
                :class="{ 'priv-chip--on': rules.document_category_ids.includes(cat.id) }"
                @click="toggleFieldItem('document_category_ids', cat.id)"
              >{{ cat.name }}</button>
            </div>
          </div>
          <div v-if="docGroups.length" class="priv-group">
            <span class="priv-group__label">{{ $t("隐藏以下文库分组") }}</span>
            <div class="priv-chips">
              <button
                v-for="g in docGroups"
                :key="g.id"
                type="button"
                class="priv-chip"
                :class="{ 'priv-chip--on': rules.document_group_ids.includes(g.id) }"
                @click="toggleFieldItem('document_group_ids', g.id)"
              >{{ g.name }}</button>
            </div>
          </div>
        </template>
      </div>
    </div>
  </div>

  <p class="sec-desc sec-desc--foot">{{ $t("说明：此开关用于日常浏览避嫌，不是文件加密锁；本地文件仍保留在原磁盘目录中。") }}</p>
</section>
</template>

<style scoped src="../settings.css"></style>
<style scoped>
.privacy-summary {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: var(--radius-btn);
  background: var(--bg-surface);
  border: 1px solid var(--border);
  margin-bottom: 12px;
}
.privacy-summary__label {
  font-size: var(--fs-meta);
  color: var(--text-mute);
}
.privacy-summary__text {
  font-size: var(--fs-body);
  color: var(--text-main);
  line-height: 1.5;
}
.privacy-quickbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
}
.privacy-hotkey {
  font-size: var(--fs-meta);
  color: var(--text-sub);
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.privacy-hotkey kbd {
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-main);
}
.privacy-check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-body);
  color: var(--text-main);
  cursor: pointer;
}
.privacy-check input:disabled + span {
  color: var(--text-mute);
}
.privacy-modules {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.priv-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  background: var(--bg-card);
  overflow: hidden;
}
.priv-card__head {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  text-align: left;
  color: var(--text-main);
  font-size: var(--fs-body);
  font-weight: 500;
}
.priv-card__head:hover {
  background: var(--hover-surface);
}
.priv-card__title {
  flex: 1;
}
.priv-badge {
  font-size: 11px;
  font-weight: 400;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
}
.priv-badge--full {
  background: color-mix(in srgb, var(--warning) 16%, transparent);
  color: var(--warning-ink, var(--warning));
}
.priv-card__body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 14px 14px;
  border-top: 1px solid var(--divider);
}
.priv-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.priv-group__label {
  font-size: var(--fs-meta);
  color: var(--text-sub);
}
.priv-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.priv-chip {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-sub);
  font-size: var(--fs-meta);
  transition: background var(--t-fast) ease, border-color var(--t-fast) ease, color var(--t-fast) ease;
}
.priv-chip:hover {
  border-color: var(--border-hi);
  color: var(--text-main);
}
.priv-chip--on {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 500;
}
</style>
