import { defineStore } from 'pinia'
import { ref } from 'vue'
import {
  Bot,
  Film, Tv, Music, Flame, BookOpen, Gamepad2, FolderKanban,
  Box,
  Bug,
  Clapperboard,
  Code2,
  FileText,
  Folder,
  Globe,
  Image,
  Inbox,
  Search,
  Settings2,
  Shield,
  SlidersHorizontal,
  StickyNote,
  Wrench,
  Zap
} from 'lucide-vue-next'
import type { Component } from 'vue'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { plain } from '@/utils'
import type { Category } from '@/types'

const ICONS: Record<string, Component> = {
  film:Film,tv:Tv,music:Music,flame:Flame,'book-open':BookOpen,'gamepad-2':Gamepad2,'folder-kanban':FolderKanban,
  bug: Bug,
  bot: Bot,
  search: Search,
  'file-text': FileText,
  'sliders-horizontal': SlidersHorizontal,
  globe: Globe,
  image: Image,
  clapperboard: Clapperboard,
  shield: Shield,
  'sticky-note': StickyNote,
  box: Box,
  'code-2': Code2,
  'settings-2': Settings2,
  folder: Folder,
  wrench: Wrench,
  inbox: Inbox,
  zap: Zap
}

export const categoryIcon = (key?: string) => ICONS[key || 'box'] ?? Box
export const ICON_NAMES = Object.keys(ICONS)

export const useCategoriesStore = defineStore('categories', () => {
  const list = ref<Category[]>([])
  const fetchCategories = latestOnly((kind?: string) => window.baoyi.categories.list(kind))

  async function load(kind?: string): Promise<void> {
    const result = await fetchCategories(kind)
    if (result !== STALE) list.value = result
  }

  async function upsert(category: Category, kind?: string): Promise<void> {
    list.value = await window.baoyi.categories.upsert(plain(category), kind)
  }

  async function remove(id: string): Promise<void> {
    list.value = await window.baoyi.categories.remove(id)
  }

  /** 按分类名取图标名，找不到就用通用图标 */
  function iconOf(name: string): string {
    return list.value.find((c) => c.name === name)?.icon || 'box'
  }

  /** 按分类名直接取图标组件。侧边栏和主页的分组标题都走它 */
  function iconComponent(name: string): Component {
    return categoryIcon(iconOf(name))
  }

  return { list, load, upsert, remove, iconOf, iconComponent }
})
