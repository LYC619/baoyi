<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { useRouter } from 'vue-router'
import { Check, Feather, Moon, Palette, Sun } from 'lucide-vue-next'
import { useSettingsStore } from '@/stores/settings'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import { THEME_OPTIONS, getThemeOption } from '@/utils/themes'
import type { AppTheme } from '@/types'

const settings = useSettingsStore()
const router = useRouter()
const { error: toastError } = useToast()

const open = ref(false)
const triggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLDivElement | null>(null)
const pos = ref({ top: 44, right: 12 })

const currentOption = computed(() => getThemeOption(settings.settings.theme))
const classicOptions = computed(() => THEME_OPTIONS.filter((opt) => opt.group === 'classic'))
const inkOptions = computed(() => THEME_OPTIONS.filter((opt) => opt.group === 'ink'))

function updatePosition() {
  const rect = triggerRef.value?.getBoundingClientRect()
  if (!rect) return
  const width = 256
  const right = Math.max(8, window.innerWidth - rect.right)
  pos.value = {
    top: Math.min(window.innerHeight - 280, Math.round(rect.bottom + 6)),
    right: Math.min(window.innerWidth - width - 8, Math.round(right))
  }
}

function close() {
  if (!open.value) return
  open.value = false
  document.removeEventListener('pointerdown', onOutsidePointerDown, true)
  document.removeEventListener('keydown', onMenuKeydown, true)
  window.removeEventListener('resize', updatePosition)
}

function onOutsidePointerDown(event: PointerEvent) {
  const target = event.target as Node | null
  if (!target) return
  if (triggerRef.value?.contains(target) || menuRef.value?.contains(target)) return
  close()
}

function onMenuKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close()
    triggerRef.value?.focus()
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const items = Array.from(menuRef.value?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])
    if (!items.length) return
    event.preventDefault()
    const idx = items.indexOf(document.activeElement as HTMLButtonElement)
    const step = event.key === 'ArrowDown' ? 1 : -1
    const next = idx === -1 ? 0 : (idx + step + items.length) % items.length
    items[next]?.focus()
  }
}

async function onTriggerClick(event: MouseEvent) {
  if (event.altKey) {
    close()
    try {
      await settings.toggleTheme()
    } catch (cause) {
      toastError(errorMessage(cause))
    }
    return
  }
  if (open.value) {
    close()
    return
  }
  updatePosition()
  open.value = true
  document.addEventListener('pointerdown', onOutsidePointerDown, true)
  document.addEventListener('keydown', onMenuKeydown, true)
  window.addEventListener('resize', updatePosition)
  await nextTick()
  menuRef.value?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')?.focus()
}

async function choose(theme: AppTheme) {
  if (settings.settings.theme === theme) return
  try {
    await settings.patch({ theme })
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}

async function quickToggleTone() {
  try {
    await settings.toggleTheme()
  } catch (cause) {
    toastError(errorMessage(cause))
  }
}

function openAppearanceSettings() {
  close()
  void router.push({ name: 'settings', query: { scope: 'global', tab: 'appearance' } })
}

onBeforeUnmount(close)
</script>

<template>
  <button
    ref="triggerRef"
    type="button"
    class="ctl titlebar-settings theme-trigger"
    :class="{ 'assistant-active': open }"
    :aria-label="$t('切换主题')"
    aria-haspopup="menu"
    :aria-expanded="open"
    :title="$t('切换主题：{p0}（Alt+点击切换明暗 · Ctrl+Shift+L）', { p0: currentOption.label })"
    @click="onTriggerClick"
  >
    <span class="theme-trigger__icon">
      <Moon v-if="settings.settings.theme === 'dark'" :size="15" aria-hidden="true" />
      <Sun v-else-if="settings.settings.theme === 'light'" :size="15" aria-hidden="true" />
      <Feather v-else :size="15" aria-hidden="true" />
      <i v-if="currentOption.group === 'ink'" class="theme-trigger__seal" aria-hidden="true" />
    </span>
  </button>

  <Teleport to="body">
    <div
      v-if="open"
      ref="menuRef"
      class="theme-popover"
      role="menu"
      :aria-label="$t('切换主题')"
      :style="{ top: pos.top + 'px', right: pos.right + 'px' }"
    >
      <div class="theme-popover__group">
        <span class="theme-popover__label">{{ $t('经典配色') }}</span>
        <button
          v-for="opt in classicOptions"
          :key="opt.value"
          type="button"
          role="menuitemradio"
          class="theme-popover__item"
          :class="{ active: settings.settings.theme === opt.value }"
          :aria-checked="settings.settings.theme === opt.value"
          @click="choose(opt.value)"
        >
          <span class="theme-popover__swatch" :style="{ background: opt.swatches.bg }">
            <i :style="{ background: opt.swatches.accent }" />
          </span>
          <span class="theme-popover__name">{{ opt.label }}</span>
          <span class="theme-popover__tone">{{ opt.tone === 'dark' ? $t('深') : $t('浅') }}</span>
          <Check v-if="settings.settings.theme === opt.value" :size="14" class="theme-popover__check" aria-hidden="true" />
        </button>
      </div>

      <div class="theme-popover__divider" />

      <div class="theme-popover__group">
        <span class="theme-popover__label">{{ $t('国风水墨') }}</span>
        <button
          v-for="opt in inkOptions"
          :key="opt.value"
          type="button"
          role="menuitemradio"
          class="theme-popover__item"
          :class="{ active: settings.settings.theme === opt.value }"
          :aria-checked="settings.settings.theme === opt.value"
          @click="choose(opt.value)"
        >
          <span class="theme-popover__swatch" :style="{ background: opt.swatches.bg }">
            <i :style="{ background: opt.swatches.accent }" />
            <b v-if="opt.swatches.seal" :style="{ background: opt.swatches.seal }" />
          </span>
          <span class="theme-popover__name theme-popover__name--ink">{{ opt.label }}</span>
          <span class="theme-popover__tone">{{ opt.tone === 'dark' ? $t('深') : $t('浅') }}</span>
          <Check v-if="settings.settings.theme === opt.value" :size="14" class="theme-popover__check" aria-hidden="true" />
        </button>
      </div>

      <div class="theme-popover__divider" />

      <footer class="theme-popover__foot">
        <button type="button" class="theme-popover__action" @click="quickToggleTone">
          <span>{{ $t('快捷明暗切换') }}</span>
          <kbd>Ctrl+Shift+L</kbd>
        </button>
        <button type="button" class="theme-popover__action" @click="openAppearanceSettings">
          <Palette :size="13" aria-hidden="true" />
          <span>{{ $t('外观设置') }}</span>
        </button>
      </footer>
    </div>
  </Teleport>
</template>

<style scoped>
.theme-trigger {
  -webkit-app-region: no-drag;
  height: 100%;
  flex-shrink: 0;
  width: 44px;
  display: grid;
  place-items: center;
  color: var(--text-sub);
  transition: background var(--t-fast) ease, color var(--t-fast) ease;
}
.theme-trigger:hover {
  background: var(--hover-surface);
  color: var(--text-main);
}
.theme-trigger.assistant-active {
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
}
.theme-trigger__icon {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.theme-trigger__seal {
  position: absolute;
  right: -3px;
  bottom: -2px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--ink-seal, var(--accent));
}
@media (max-width: 1050px) {
  .theme-trigger {
    width: 34px;
  }
}

.theme-popover {
  position: fixed;
  z-index: 3200;
  width: 256px;
  padding: 8px;
  border-radius: var(--radius-card);
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.theme-popover__group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.theme-popover__label {
  padding: 2px 8px 4px;
  font-size: 11px;
  color: var(--text-faint);
}
.theme-popover__item {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-btn);
  background: transparent;
  color: var(--text-main);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  transition: background var(--t-fast), border-color var(--t-fast);
}
.theme-popover__item:hover,
.theme-popover__item:focus-visible {
  background: var(--hover-surface);
  outline: none;
}
.theme-popover__item.active {
  background: var(--active-surface);
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
}
.theme-popover__swatch {
  position: relative;
  flex: none;
  width: 22px;
  height: 16px;
  border-radius: 4px;
  border: 1px solid rgba(128, 128, 128, 0.28);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
}
.theme-popover__swatch i,
.theme-popover__swatch b {
  display: block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
}
.theme-popover__name {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.theme-popover__name--ink {
  font-family: var(--font-display);
  letter-spacing: 0.04em;
}
.theme-popover__tone {
  flex: none;
  font-size: 10.5px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--hover-surface);
  color: var(--text-sub);
}
.theme-popover__check {
  flex: none;
  color: var(--accent-ink, var(--accent));
}
.theme-popover__divider {
  height: 1px;
  background: var(--divider);
  margin: 2px 4px;
}
.theme-popover__foot {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.theme-popover__action {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: var(--radius-btn);
  background: transparent;
  color: var(--text-sub);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.theme-popover__action:hover {
  background: var(--hover-surface);
  color: var(--text-main);
}
.theme-popover__action kbd {
  margin-left: auto;
  font: 10px var(--font-mono);
  color: var(--text-faint);
  border: 1px solid var(--divider);
  border-radius: 4px;
  padding: 1px 5px;
}
</style>
