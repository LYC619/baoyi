<script setup lang="ts">
import { tr } from "../../../i18n/index.ts"

import { computed } from 'vue'
import LanguageSelect from '@/components/ui/LanguageSelect.vue'
import { Check, Feather, Moon, Sun } from 'lucide-vue-next'
import { useSettingsStore } from '@/stores/settings'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import { THEME_OPTIONS } from '@/utils/themes'
import type { AppTheme, TitleLang } from '@/types'

const settings = useSettingsStore()
const { error } = useToast()

/* -------------------------------- 外观 -------------------------------- */

const TITLE_LANGS: Array<{ value: TitleLang; label: string; hint: string }> = [
  { value: 'zh', get label() { return tr("中文名为主") }, get hint() { return tr("标题显示中文名，英文原名作副标题") } },
  { value: 'en', get label() { return tr("英文原名为主") }, get hint() { return tr("标题显示 Process Monitor 这类官方原名，中文名作副标题") } }
]

const titleLangHint = computed(
  () => TITLE_LANGS.find((t) => t.value === settings.settings.title_lang)?.hint ?? ''
)

async function selectTheme(next: AppTheme): Promise<void> {
  if (settings.settings.theme === next) return
  try {
    await settings.patch({ theme: next })
  } catch (cause) {
    error(errorMessage(cause))
  }
}

function onThemeKeydown(event: KeyboardEvent, index: number): void {
  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
  if (!step) return
  event.preventDefault()
  const nextIdx = (index + step + THEME_OPTIONS.length) % THEME_OPTIONS.length
  void selectTheme(THEME_OPTIONS[nextIdx].value)
  const group = (event.currentTarget as HTMLElement | null)?.parentElement
  const buttons = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
  buttons?.[nextIdx]?.focus()
}

async function setTitleLang(e: Event): Promise<void> {
  await settings.patch({ title_lang: (e.target as HTMLSelectElement).value as TitleLang })
}
</script>

<template>
<section class="panel">
  <LanguageSelect />
  <p class="sec-desc">{{ $t("切换后立即生效。文件名、笔记和分类保留原文。") }}</p>
</section>

<section class="panel">
  <h2 class="sec-head">{{ $t("主题") }}</h2>
  <p class="sec-desc">{{ $t("切换即刻生效；国风水墨主题同时提供「宣纸（浅色）」与「松烟（深色）」两套护眼配色。") }}</p>
  <div class="theme-grid" role="radiogroup" :aria-label="$t('界面主题')">
    <button
      v-for="(opt, idx) in THEME_OPTIONS"
      :key="opt.value"
      type="button"
      role="radio"
      class="theme-card"
      :class="{ on: settings.settings.theme === opt.value }"
      :aria-checked="settings.settings.theme === opt.value"
      :tabindex="settings.settings.theme === opt.value ? 0 : -1"
      @click="selectTheme(opt.value)"
      @keydown="onThemeKeydown($event, idx)"
    >
      <div
        class="theme-preview"
        :class="{ 'theme-preview--ink': Boolean(opt.swatches.seal) }"
        :style="{ background: opt.swatches.bg }"
      >
        <span class="theme-preview__bar" :style="{ background: opt.swatches.side }">
          <i class="theme-preview__dot" :style="{ background: opt.swatches.seal || opt.swatches.accent }" />
          <i class="theme-preview__tab" :style="{ background: opt.swatches.card }">
            <b v-if="opt.swatches.seal" class="theme-preview__tab-seal" :style="{ background: opt.swatches.seal }" />
          </i>
          <i class="theme-preview__tab-dim" :style="{ background: opt.swatches.text }" />
        </span>
        <span class="theme-preview__body">
          <span class="theme-preview__side" :style="{ background: opt.swatches.side }">
            <i class="theme-preview__pill" :style="{ background: opt.swatches.accent }" />
            <i class="theme-preview__line" :style="{ background: opt.swatches.text }" />
            <i class="theme-preview__line theme-preview__line--short" :style="{ background: opt.swatches.text }" />
          </span>
          <span class="theme-preview__main">
            <i class="theme-preview__card" :style="{ background: opt.swatches.card }">
              <b :style="{ background: opt.swatches.accent }" />
              <em
                v-if="opt.swatches.seal"
                class="theme-preview__seal"
                :style="{ color: opt.swatches.seal, borderColor: opt.swatches.seal }"
                aria-hidden="true"
              ><i /></em>
            </i>
            <i class="theme-preview__card" :style="{ background: opt.swatches.card }">
              <b class="theme-preview__card-sub" :style="{ background: opt.swatches.text }" />
            </i>
          </span>
        </span>
      </div>
      <div class="theme-card__body">
        <div class="theme-card__head">
          <Moon v-if="opt.value === 'dark'" :size="14" />
          <Sun v-else-if="opt.value === 'light'" :size="14" />
          <Feather v-else :size="14" />
          <strong :class="{ 'theme-card__title--ink': Boolean(opt.swatches.seal) }">{{ opt.label }}</strong>
          <span v-if="opt.badge" class="theme-card__badge">{{ opt.badge }}</span>
          <span v-if="settings.settings.theme === opt.value" class="theme-card__check" aria-hidden="true">
            <Check :size="13" />
          </span>
        </div>
        <p>{{ opt.subtitle }}</p>
      </div>
    </button>
  </div>
</section>

<section class="panel">
  <h2 class="sec-head">{{ $t("软件与游戏卡片标题") }}</h2>
  <p class="sec-desc">{{ $t("当软件或游戏同时拥有中文译名与官方原名时，选择优先显示的标题语言，另一语言自动降为副标题。") }}</p>
  <div class="form">
    <label class="field">
      <span class="field__label">{{ $t("标题优先") }}</span>
      <select :value="settings.settings.title_lang" class="input" @change="setTitleLang">
        <option v-for="t in TITLE_LANGS" :key="t.value" :value="t.value">{{ t.label }}</option>
      </select>
    </label>
    <p class="provider-hint">{{ titleLangHint }}</p>
  </div>
</section>
</template>

<style scoped src="../settings.css"></style>
<style scoped>
.theme-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin-top: 12px;
}
.theme-card {
  display: flex;
  flex-direction: column;
  text-align: left;
  padding: 10px;
  border-radius: var(--radius-card);
  border: 1px solid var(--divider-strong);
  background: var(--bg-main);
  color: var(--text-main);
  transition: border-color var(--t-fast), background var(--t-fast), box-shadow var(--t-fast);
}
.theme-card:hover {
  border-color: var(--accent);
}
.theme-card.on {
  border-color: var(--accent);
  background: var(--active-surface);
  box-shadow: 0 0 0 1px var(--accent);
}
.theme-preview {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 78px;
  border-radius: 6px;
  border: 1px solid rgba(128, 128, 128, 0.2);
  overflow: hidden;
  margin-bottom: 9px;
}
.theme-preview--ink::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: radial-gradient(ellipse 75% 65% at 95% 0%, rgba(44, 91, 99, 0.14), transparent 70%);
}
.theme-preview__bar {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 15px;
  padding: 0 7px;
  border-bottom: 1px solid rgba(128, 128, 128, 0.15);
  flex: none;
}
.theme-preview__dot {
  display: block;
  width: 5px;
  height: 5px;
  border-radius: 50%;
}
.theme-preview__tab {
  position: relative;
  display: block;
  width: 22px;
  height: 9px;
  border-radius: 2px;
}
.theme-preview__tab-seal {
  position: absolute;
  left: 50%;
  bottom: 0;
  width: 10px;
  height: 1.5px;
  transform: translateX(-50%);
  border-radius: 1px;
}
.theme-preview__tab-dim {
  display: block;
  width: 16px;
  height: 3px;
  border-radius: 2px;
  opacity: 0.22;
}
.theme-preview__body {
  flex: 1;
  display: flex;
  gap: 6px;
  padding: 6px;
  min-height: 0;
}
.theme-preview__side {
  width: 28%;
  border-radius: 4px;
  padding: 6px 5px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.theme-preview__pill {
  display: block;
  height: 5px;
  width: 80%;
  border-radius: 2px;
}
.theme-preview__line {
  display: block;
  height: 3.5px;
  width: 72%;
  border-radius: 2px;
  opacity: 0.3;
}
.theme-preview__line--short {
  width: 48%;
}
.theme-preview__main {
  flex: 1;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.theme-preview__card {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 6px;
  border-radius: 4px;
  border: 1px solid rgba(128, 128, 128, 0.16);
}
.theme-preview__card b {
  display: block;
  width: 58%;
  height: 4px;
  border-radius: 2px;
}
.theme-preview__card-sub {
  width: 45% !important;
  opacity: 0.26;
}
.theme-preview__seal {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  align-self: flex-end;
  width: 12px;
  height: 12px;
  border: 1px solid currentColor;
  border-radius: 2px;
  background: color-mix(in srgb, currentColor 10%, transparent);
}
.theme-preview__seal i {
  display: block;
  width: 6px;
  height: 1.5px;
  border-radius: 1px;
  background: currentColor;
}
.theme-card__title--ink {
  font-family: var(--font-display);
  letter-spacing: 0.04em;
}
.theme-card__body {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.theme-card__head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.theme-card__head strong {
  font-weight: 600;
}
.theme-card__badge {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  background: var(--tag-alt-bg, var(--tag-bg));
  color: var(--tag-alt-text, var(--accent-ink));
}
.theme-card__check {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 999px;
  background: var(--accent);
  color: #fff;
}
.theme-card__body p {
  margin: 0;
  font-size: 11.5px;
  color: var(--text-sub);
  line-height: 1.5;
}
@media (max-width: 700px) {
  .theme-grid {
    grid-template-columns: 1fr;
  }
}
</style>
