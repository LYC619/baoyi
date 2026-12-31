<script setup lang="ts">
import { errorMessage } from '@/utils'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useSettingsStore } from '@/stores/settings'
import { workspace } from '@/utils/workspace-api'
import { DEFAULT_MODULE_PREFERENCES, type ModulePreferencesValue, type PreferenceModule, type ReaderPaperTheme } from '@/types/workspace'
import { useDocumentsStore } from '@/stores/documents'
import { isDarkAppTheme } from '@/utils/themes'
import TagEditor from '@/components/ui/TagEditor.vue'

type ReaderTheme = ReaderPaperTheme
const UI_PREF_KEY = 'baoyi.document.readerUi.v1'

interface StoredReaderUiPrefs {
  lineHeight?: number
  theme?: ReaderTheme
  pdfFit?: 'width' | 'page'
  toc?: boolean
  side?: boolean
}

function readStoredReaderUi(): StoredReaderUiPrefs {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(UI_PREF_KEY)
    return raw ? (JSON.parse(raw) as StoredReaderUiPrefs) : {}
  } catch {
    return {}
  }
}

function writeStoredReaderUi(patch: Partial<StoredReaderUiPrefs>) {
  if (typeof localStorage === 'undefined') return
  try {
    const next = { ...readStoredReaderUi(), ...patch }
    localStorage.setItem(UI_PREF_KEY, JSON.stringify(next))
  } catch {
    // best-effort
  }
}

const props = defineProps<{ module: PreferenceModule; section?: string }>()
const settings = useSettingsStore()
const documents = useDocumentsStore()
const value = ref(structuredClone(DEFAULT_MODULE_PREFERENCES))
const directory = ref('')
const tags = ref<string[]>([])
const tagEditor = ref<InstanceType<typeof TagEditor> | null>(null)
const assetCategories = ref('')
const experienceCategories = ref('')
const busy = ref(false)
const loaded = ref(false)
const loadFailed = ref(false)
const error = ref('')
const saved = ref(false)
let hydrating = false

const storedUi = readStoredReaderUi()
const parsedStoredLineHeight = Number(storedUi.lineHeight)
const readerLineHeight = ref<number>(
  Number.isFinite(parsedStoredLineHeight) && parsedStoredLineHeight >= 1.4 && parsedStoredLineHeight <= 2.6
    ? Number(parsedStoredLineHeight.toFixed(1))
    : DEFAULT_MODULE_PREFERENCES.lineHeight
)
const readerTheme = ref<ReaderTheme>(
  storedUi.theme && ['auto', 'light', 'sepia', 'eye', 'dark'].includes(storedUi.theme)
    ? storedUi.theme
    : DEFAULT_MODULE_PREFERENCES.readerTheme
)
const effectivePreviewTheme = computed<'light' | 'sepia' | 'eye' | 'dark'>(() =>
  readerTheme.value === 'auto'
    ? (isDarkAppTheme(settings.settings.theme) ? 'dark' : 'light')
    : readerTheme.value
)

const isDocOrganizeOnly = computed(() => props.module === 'document' && props.section === 'organize')
const isDocReaderOnly = computed(() => props.module === 'document' && props.section === 'reader')

function clampFontSize(raw: unknown): number {
  if (raw === '' || raw === null || raw === undefined) return DEFAULT_MODULE_PREFERENCES.fontSize
  const n = Number(raw)
  return Number.isFinite(n) ? Math.min(28, Math.max(12, Math.round(n))) : DEFAULT_MODULE_PREFERENCES.fontSize
}

function clampLineHeight(raw: unknown): number {
  if (raw === '' || raw === null || raw === undefined) return 1.8
  const n = Number(raw)
  return Number.isFinite(n) ? Math.min(2.6, Math.max(1.4, Number(n.toFixed(1)))) : 1.8
}

function clampPdfZoom(raw: unknown): number {
  if (raw === '' || raw === null || raw === undefined) return DEFAULT_MODULE_PREFERENCES.pdfZoom
  const n = Number(raw)
  return Number.isFinite(n) ? Math.round(Math.min(2.5, Math.max(0.4, n)) * 100) / 100 : DEFAULT_MODULE_PREFERENCES.pdfZoom
}

const clampedFontSize = computed(() => clampFontSize(value.value.fontSize))
const clampedLineHeight = computed(() => clampLineHeight(readerLineHeight.value))
const clampedPdfZoom = computed(() => clampPdfZoom(value.value.pdfZoom))
const pdfZoomPercent = computed(() => Math.round(clampedPdfZoom.value * 100))
const pdfPreviewScale = computed(() => Number((clampedPdfZoom.value * 0.8).toFixed(3)))

function onFontSizeSlider(event: Event) {
  value.value.fontSize = clampFontSize((event.target as HTMLInputElement).value)
}

function normalizeFontSize() {
  value.value.fontSize = clampedFontSize.value
}

function onPdfZoomSlider(event: Event) {
  value.value.pdfZoom = clampPdfZoom((event.target as HTMLInputElement).value)
}

function normalizePdfZoom() {
  value.value.pdfZoom = clampedPdfZoom.value
}

const READER_THEMES: Array<{ id: ReaderTheme; label: string }> = [
  { id: 'auto', label: '跟随外观' },
  { id: 'light', label: '白昼' },
  { id: 'sepia', label: '暖纸' },
  { id: 'eye', label: '护眼柔绿' },
  { id: 'dark', label: '深色夜读' }
]

watch(
  [value, tags, assetCategories, experienceCategories, readerLineHeight, readerTheme],
  () => {
    if (!hydrating && loaded.value) saved.value = false
  },
  { deep: true }
)

onMounted(async () => {
  hydrating = true
  try {
    if (isDocOrganizeOnly.value) {
      directory.value = await workspace.preferences.dataDirectory()
    } else {
      value.value = await workspace.preferences.get(props.module)
      tags.value = [...value.value.defaultTags]
      assetCategories.value = value.value.assetCategories.join('、')
      experienceCategories.value = value.value.experienceCategories.join('、')
      if (props.module === 'document') {
        if (Number.isFinite(value.value.lineHeight)) readerLineHeight.value = clampLineHeight(value.value.lineHeight)
        if (['auto', 'light', 'sepia', 'eye', 'dark'].includes(value.value.readerTheme)) {
          readerTheme.value = value.value.readerTheme
        }
        if (!props.section) directory.value = await workspace.preferences.dataDirectory()
        if (!props.section || props.section === 'scan') await documents.refresh()
      }
    }
    loaded.value = true
  } catch (e) {
    loadFailed.value = true
    error.value = errorMessage(e)
  } finally {
    await nextTick()
    hydrating = false
  }
})

const split = (text: string) => [...new Set(text.split(/[、,，\n]/).map((x) => x.trim()).filter(Boolean))]

async function run(fn: () => Promise<void>) {
  busy.value = true
  error.value = ''
  saved.value = false
  try {
    await fn()
  } catch (e) {
    error.value = errorMessage(e)
  } finally {
    busy.value = false
  }
}

async function save() {
  if (!loaded.value || loadFailed.value) return
  await run(async () => {
    let patch: Partial<ModulePreferencesValue>
    if (props.module === 'document' && props.section === 'reader') {
      patch = {
        fontSize: clampedFontSize.value,
        lineHeight: clampedLineHeight.value,
        readerTheme: readerTheme.value,
        pdfZoom: clampedPdfZoom.value
      }
    } else if (props.module === 'document' && props.section === 'scan') {
      const flushed = tagEditor.value ? tagEditor.value.flush() : [...tags.value]
      tags.value = flushed
      patch = {
        profileId: value.value.profileId,
        instructions: value.value.instructions,
        defaultCategory: value.value.defaultCategory,
        defaultTags: [...flushed]
      }
    } else if (props.module === 'personal') {
      patch = {
        profileId: value.value.profileId,
        instructions: value.value.instructions,
        remindDays: value.value.remindDays,
        showCompleted: value.value.showCompleted,
        showCounts: value.value.showCounts,
        assetCategories: split(assetCategories.value),
        experienceCategories: split(experienceCategories.value)
      }
    } else if (props.module === 'project') {
      patch = {
        profileId: value.value.profileId,
        instructions: value.value.instructions
      }
    } else {
      const flushed = tagEditor.value ? tagEditor.value.flush() : [...tags.value]
      tags.value = flushed
      patch = {
        profileId: value.value.profileId,
        instructions: value.value.instructions,
        defaultCategory: value.value.defaultCategory,
        defaultTags: [...flushed],
        fontSize: clampedFontSize.value,
        lineHeight: clampedLineHeight.value,
        readerTheme: readerTheme.value,
        pdfZoom: clampedPdfZoom.value
      }
    }
    hydrating = true
    try {
      value.value = await workspace.preferences.save(props.module, patch)
      if (props.module === 'document' && (!props.section || props.section === 'reader')) {
        readerLineHeight.value = clampedLineHeight.value
        writeStoredReaderUi({
          lineHeight: clampedLineHeight.value,
          theme: readerTheme.value
        })
      }
      await nextTick()
      saved.value = true
    } finally {
      hydrating = false
    }
  })
}
</script>

<template>
  <section v-if="isDocOrganizeOnly" class="ws ws-card module-preferences module-preferences--compact">
    <div class="doc-dir-header">
      <div>
        <h3>{{ $t("文库回收站与副本目录") }}</h3>
        <p class="ws-muted">{{ $t("用于项目复制或移动到文库，以及从抱一移除资料时的安全回收暂存。更换此目录不会搬迁已有文件，与下方“文库归档整理”互不冲突。") }}</p>
      </div>
      <button
        class="ws-button"
        type="button"
        :disabled="busy"
        @click="run(async () => { directory = (await workspace.preferences.chooseDataDirectory()) || directory })"
      >
        {{ $t("更换目录") }}
      </button>
    </div>
    <p class="ws-path doc-dir-path">{{ directory || $t('尚未设置') }}</p>
    <p v-if="error" class="ws-error" role="alert">{{ $systemMessage(error) }}</p>
  </section>

  <section v-else class="ws ws-card module-preferences">
    <h3>
      {{
        isDocReaderOnly
          ? $t('阅读器排版与缩放偏好')
          : $t('{p0}偏好', { p0: module === 'document' ? $t('资料') : module === 'personal' ? $t('个人') : $t('项目') })
      }}
    </h3>
    <p class="ws-muted">
      {{
        isDocReaderOnly
          ? $t('调整下方参数时可即时查看文字排版与 PDF 缩放效果；点击保存后应用到阅读器默认样式。')
          : $t('仅作用于当前模块。模型引用全局已有配置，凭据在全局设置中维护。')
      }}
    </p>
    <div class="ws-form">
      <template v-if="!section || section === 'scan'">
        <label>
          {{ $t("使用模型") }}
          <select v-model="value.profileId" :aria-label="$t('模块模型')">
            <option value="">{{ $t("继承全局当前模型") }}</option>
            <option v-for="profile in settings.settings.ai_profiles" :key="profile.id" :value="profile.id">
              {{ profile.name }} · {{ profile.model }}
            </option>
            <option
              v-if="value.profileId && !settings.settings.ai_profiles.some((p) => p.id === value.profileId)"
              :value="value.profileId"
            >
              {{ $t("原配置已删除，请重新选择") }}
            </option>
          </select>
        </label>
        <p class="ws-muted">{{ $t("共享模型配置可在顶部「全局」→「AI 配置」维护。") }}</p>
        <label>
          {{ $t("助手工作偏好") }}
          <textarea
            v-model="value.instructions"
            maxlength="2000"
            :placeholder="$t('例如：回答简洁，保留来源；按实际发生时间记录。')"
          />
        </label>
      </template>

      <template v-if="module === 'document'">
        <template v-if="!section">
          <h3>{{ $t("资料目录") }}</h3>
          <p class="ws-path">{{ directory || $t('尚未设置') }}</p>
          <p class="ws-muted">{{ $t("用于项目复制/移动到抱一及源文件回收。更换目录不会自动搬迁已有文件；恢复旧记录时需选回原目录。") }}</p>
          <button
            class="ws-button"
            type="button"
            :disabled="busy"
            @click="run(async () => { directory = (await workspace.preferences.chooseDataDirectory()) || directory })"
          >
            {{ $t("选择资料数据目录") }}
          </button>
        </template>

        <template v-if="!section || section === 'scan'">
          <h3>{{ $t("导入默认值") }}</h3>
          <label>
            {{ $t("在全部分类导入时默认归入") }}
            <select v-model="value.defaultCategory">
              <option value="">{{ $t("不指定，先进入其他") }}</option>
              <option v-for="category in documents.categories" :key="category.id" :value="category.id">
                {{ category.name }}
              </option>
            </select>
          </label>
          <div class="pref-tags-field">
            <span>{{ $t("新导入资料的默认标签") }}</span>
            <TagEditor
              ref="tagEditor"
              v-model="tags"
              compact
              :disabled="busy"
              :aria-label="$t('新导入资料的默认标签')"
              :placeholder="$t('输入标签回车添加')"
            />
          </div>
        </template>

        <template v-if="!section || section === 'reader'">
          <div class="reader-pref-controls">
            <div class="reader-range-field">
              <span class="reader-range-field__head">
                <span>{{ $t("阅读字号") }}</span>
                <strong>{{ clampedFontSize }} px</strong>
              </span>
              <div class="reader-range-field__row">
                <input :value="clampedFontSize" type="range" min="12" max="28" step="1" :aria-label="$t('阅读字号滑块')" @input="onFontSizeSlider" />
                <input v-model.number="value.fontSize" type="number" min="12" max="28" step="1" class="reader-num-input" :aria-label="$t('阅读字号')" @blur="normalizeFontSize" @change="normalizeFontSize" />
              </div>
            </div>

            <div class="reader-range-field">
              <span class="reader-range-field__head">
                <span>{{ $t("行距倍数") }}</span>
                <strong>{{ clampedLineHeight.toFixed(1) }}×</strong>
              </span>
              <div class="reader-range-field__row">
                <input v-model.number="readerLineHeight" type="range" min="1.4" max="2.6" step="0.1" :aria-label="$t('行距倍数')" />
                <span class="reader-num-tag">{{ clampedLineHeight.toFixed(1) }}</span>
              </div>
            </div>

            <div class="reader-range-field">
              <span class="reader-range-field__head">
                <span>{{ $t("PDF 默认缩放") }}</span>
                <strong>{{ pdfZoomPercent }}%</strong>
              </span>
              <div class="reader-range-field__row">
                <input :value="clampedPdfZoom" type="range" min="0.4" max="2.5" step="0.1" :aria-label="$t('PDF 默认缩放滑块')" @input="onPdfZoomSlider" />
                <input v-model.number="value.pdfZoom" type="number" min="0.4" max="2.5" step="0.1" class="reader-num-input" :aria-label="$t('PDF 默认缩放')" @blur="normalizePdfZoom" @change="normalizePdfZoom" />
              </div>
            </div>

            <div class="reader-theme-field">
              <span>{{ $t("默认阅读纸色") }}</span>
              <div class="reader-theme-chips" role="radiogroup" :aria-label="$t('默认阅读纸色')">
                <button
                  v-for="preset in READER_THEMES"
                  :key="preset.id"
                  type="button"
                  class="reader-theme-chip"
                  :class="[`reader-theme-chip--${preset.id}`, { active: readerTheme === preset.id }]"
                  :aria-checked="readerTheme === preset.id"
                  role="radio"
                  @click="readerTheme = preset.id"
                >
                  <i class="reader-theme-swatch" :class="`swatch--${preset.id}`" />
                  {{ $t(preset.label) }}
                </button>
              </div>
            </div>
          </div>

          <div class="reader-live-preview" :aria-label="$t('阅读效果实时预览')">
            <div class="reader-live-preview__pane">
              <header class="preview-pane-head">
                <span>{{ $t("正文排版预览") }}</span>
                <small>{{ clampedFontSize }}px · {{ $t("行距 {p0}", { p0: clampedLineHeight.toFixed(1) }) }}</small>
              </header>
              <article
                class="prose-preview-card"
                :class="`prose-theme--${effectivePreviewTheme}`"
                :style="{ fontSize: `${clampedFontSize}px`, lineHeight: String(clampedLineHeight) }"
              >
                <h4>{{ $t("第一章 · 窗前微光") }}</h4>
                <p>{{ $t("秋雨停在檐下，书页摊开时带着一点微凉的墨香。把零散的文档、书稿与摘录收拢到同一处，翻找旧日思绪时便不再手忙脚乱。") }}</p>
              </article>
            </div>

            <div class="reader-live-preview__pane">
              <header class="preview-pane-head">
                <span>{{ $t("PDF 缩放视野示意") }}</span>
                <small>{{ pdfZoomPercent }}%</small>
              </header>
              <div class="pdf-preview-stage" :class="`stage-theme--${effectivePreviewTheme}`">
                <div class="pdf-preview-sheet" :style="{ transform: `scale(${pdfPreviewScale})` }">
                  <div class="pdf-sheet-title" />
                  <div class="pdf-sheet-line" />
                  <div class="pdf-sheet-line pdf-sheet-line--short" />
                  <div class="pdf-sheet-block" />
                  <div class="pdf-sheet-line" />
                  <div class="pdf-sheet-line pdf-sheet-line--med" />
                </div>
              </div>
            </div>
          </div>
        </template>
      </template>

      <template v-if="module === 'personal'">
        <label>{{ $t("资产分类") }}<input v-model="assetCategories" :placeholder="$t('用顿号分隔')" /></label>
        <label>{{ $t("经历分类") }}<input v-model="experienceCategories" :placeholder="$t('用顿号分隔')" /></label>
        <label>{{ $t("到期提醒提前天数") }}<input v-model.number="value.remindDays" type="number" min="0" max="365" /></label>
        <label class="check"><input v-model="value.showCompleted" type="checkbox" />{{ $t("显示已完成待办") }}</label>
        <p class="ws-muted">{{ $t("开启后默认显示全部待办；今日、逾期和已完成等筛选仍按你的选择显示。") }}</p>
        <label class="check"><input v-model="value.showCounts" type="checkbox" />{{ $t("总览显示资源库数量") }}</label>
      </template>

      <p v-if="error" class="ws-error" role="alert">{{ $systemMessage(error) }}</p>
      <div class="ws-toolbar">
        <button class="ws-button primary" type="button" :disabled="busy || !loaded || loadFailed" @click="save">{{ $t("保存模块偏好") }}</button>
        <span v-if="saved" role="status">{{ $t("已保存") }}</span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.module-preferences {
  margin-bottom: 24px;
}
.module-preferences--compact {
  margin-bottom: 0;
}
.module-preferences h3 {
  margin: 0 0 8px;
}
.module-preferences .ws-form {
  max-width: 700px;
}
.module-preferences .ws-path {
  overflow-wrap: anywhere;
}
.doc-dir-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
}
.doc-dir-header p {
  margin: 0;
}
.doc-dir-path {
  margin: 12px 0 0;
  padding: 8px 12px;
  border-radius: 6px;
  background: var(--bg-main);
  border: 1px solid var(--divider);
  font-size: 13px;
}
.reader-pref-controls {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 18px;
  margin-top: 8px;
}
.reader-range-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.reader-range-field__head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 13px;
}
.reader-range-field__head strong {
  color: var(--accent-ink, var(--accent));
  font-variant-numeric: tabular-nums;
}
.reader-range-field__row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.reader-range-field__row input[type='range'] {
  flex: 1;
  accent-color: var(--accent);
}
.reader-num-input {
  width: 68px;
  flex: none;
}
.reader-num-tag {
  min-width: 44px;
  text-align: right;
  font-size: 12px;
  color: var(--text-sub);
  font-variant-numeric: tabular-nums;
}
.reader-theme-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.reader-theme-field > span {
  font-size: 13px;
  font-weight: 500;
}
.reader-theme-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.reader-theme-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--divider);
  background: var(--bg-main);
  color: var(--text-sub);
  font-size: 12px;
  cursor: pointer;
}
.reader-theme-chip.active {
  border-color: var(--accent);
  color: var(--text-main);
  background: var(--active-surface);
}
.reader-theme-swatch {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 1px solid var(--border);
  display: inline-block;
}
.swatch--auto { background: linear-gradient(135deg, #ffffff 50%, #18181b 50%); }
.swatch--light { background: #ffffff; }
.swatch--sepia { background: #fbf0d9; }
.swatch--eye { background: #e8f5e9; }
.swatch--dark { background: #18181b; }

.reader-live-preview {
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr);
  gap: 14px;
  margin: 14px 0 6px;
}
.reader-live-preview__pane {
  border: 1px solid var(--divider);
  border-radius: 8px;
  overflow: hidden;
  background: var(--bg-main);
  display: flex;
  flex-direction: column;
}
.preview-pane-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 7px 12px;
  border-bottom: 1px solid var(--divider);
  background: var(--bg-elevated);
  font-size: 12px;
  color: var(--text-sub);
}
.preview-pane-head small {
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
}
.prose-preview-card {
  padding: 16px 18px;
  min-height: 148px;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.prose-preview-card h4 {
  margin: 0 0 0.5em;
  font-size: 1.08em;
  font-weight: 600;
}
.prose-preview-card p {
  margin: 0;
  text-indent: 2em;
}
.prose-theme--light { background: #ffffff; color: #1f2328; }
.prose-theme--sepia { background: #fbf0d9; color: #5f4b32; }
.prose-theme--eye { background: #e8f5e9; color: #2e4d34; }
.prose-theme--dark { background: #18181b; color: #d4d4d8; }

.pdf-preview-stage {
  flex: 1;
  min-height: 164px;
  padding: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  position: relative;
}
.stage-theme--light { background: #eceef2; }
.stage-theme--sepia { background: #f6ead1; }
.stage-theme--eye { background: #dfeee1; }
.stage-theme--dark { background: #141417; }
.pdf-preview-sheet {
  width: 96px;
  height: 128px;
  flex: none;
  background: #ffffff;
  border-radius: 3px;
  padding: 10px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.14);
  display: flex;
  flex-direction: column;
  gap: 6px;
  transform-origin: center center;
  transition: transform 0.14s ease, filter 0.14s ease;
}
.stage-theme--sepia .pdf-preview-sheet {
  filter: sepia(0.28) brightness(0.97);
}
.stage-theme--eye .pdf-preview-sheet {
  filter: sepia(0.18) hue-rotate(58deg) saturate(0.6) brightness(0.95);
}
.stage-theme--dark .pdf-preview-sheet {
  filter: invert(0.88) hue-rotate(180deg);
}
.pdf-sheet-title {
  height: 7px;
  width: 58%;
  border-radius: 2px;
  background: rgba(120, 128, 140, 0.5);
}
.pdf-sheet-line {
  height: 4px;
  width: 100%;
  border-radius: 2px;
  background: rgba(120, 128, 140, 0.28);
}
.pdf-sheet-line--short { width: 72%; }
.pdf-sheet-line--med { width: 84%; }
.pdf-sheet-block {
  height: 28px;
  border-radius: 3px;
  background: rgba(120, 128, 140, 0.18);
  margin: 2px 0;
}

@media (max-width: 760px) {
  .reader-pref-controls,
  .reader-live-preview {
    grid-template-columns: 1fr;
  }
}
</style>
