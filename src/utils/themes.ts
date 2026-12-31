import { tr } from '@/i18n/index.ts'
import type { AppTheme } from '@/types'

export interface ThemeOption {
  value: AppTheme
  group: 'classic' | 'ink'
  tone: 'light' | 'dark'
  label: string
  subtitle: string
  badge?: string
  swatches: { bg: string; side: string; card: string; text: string; accent: string; seal?: string }
}

export const THEME_OPTIONS: ThemeOption[] = [
  {
    value: 'dark',
    group: 'classic',
    tone: 'dark',
    get label() { return tr('夜幕深色') },
    get subtitle() { return tr('经典沉静深灰，低眩光适合长时浏览') },
    swatches: { bg: '#15151c', side: '#111117', card: '#1b1b24', text: '#ececf2', accent: '#7c6af6' }
  },
  {
    value: 'light',
    group: 'classic',
    tone: 'light',
    get label() { return tr('素白浅色') },
    get subtitle() { return tr('清爽明亮白底，日间办公清晰通透') },
    swatches: { bg: '#fbfbfd', side: '#f3f3f7', card: '#ffffff', text: '#17171f', accent: '#5a47e0' }
  },
  {
    value: 'ink-light',
    group: 'ink',
    tone: 'light',
    get label() { return tr('抱一 · 宣纸') },
    get subtitle() { return tr('国风水墨浅色 · 熟宣底、松烟墨、远山黛青、朱砂印') },
    get badge() { return tr('水墨') },
    swatches: { bg: '#f4f0e6', side: '#ebe5d9', card: '#faf7f0', text: '#1f1e1b', accent: '#2c5b63', seal: '#a83c2e' }
  },
  {
    value: 'ink-dark',
    group: 'ink',
    tone: 'dark',
    get label() { return tr('抱一 · 松烟') },
    get subtitle() { return tr('国风水墨深色 · 端砚夜墨、月白青瓷、暗夜朱砂') },
    get badge() { return tr('水墨') },
    swatches: { bg: '#15181a', side: '#101314', card: '#1c2023', text: '#e9e4da', accent: '#3e767d', seal: '#c95647' }
  }
]

export function isDarkAppTheme(theme: AppTheme | undefined): boolean {
  return theme === 'dark' || theme === 'ink-dark'
}

export function getThemeOption(theme: AppTheme): ThemeOption {
  return THEME_OPTIONS.find((item) => item.value === theme) ?? THEME_OPTIONS[0]
}
