import type { Component } from 'vue'
import { Captions, Film, Minimize2, Music, Scissors, Sparkles, Wrench } from 'lucide-vue-next'
import { tr } from '@/i18n'
import type { ToolPluginCategory, ToolPluginIcon } from '@/types/tool-plugin'

const ICONS: Record<ToolPluginIcon, Component> = {
  music: Music,
  minimize: Minimize2,
  captions: Captions,
  scissors: Scissors,
  film: Film,
  wrench: Wrench,
  sparkles: Sparkles
}

export function pluginIcon(icon: ToolPluginIcon): Component {
  return ICONS[icon] || Wrench
}

export function pluginCategoryLabel(category: ToolPluginCategory): string {
  switch (category) {
    case 'audio':
      return tr('音频处理')
    case 'video':
      return tr('视频处理')
    case 'subtitle':
      return tr('字幕处理')
    case 'media':
      return tr('媒体工具')
    default:
      return tr('通用工具')
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}
