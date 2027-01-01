
import { tr } from "../i18n/index.ts"
/**
 * 模块切换的记忆层。
 *
 * 顶栏那两个 Tab 不只是两个链接 —— 从软件库切到游戏库再切回来，用户期待
 * 回到刚才那一页、那一屏，而不是被弹回首页重新找。所以这里记三样东西：
 * 当前停在哪个模块、每个模块最后待过的完整路径、列表页的滚动位置。
 *
 * 状态放模块作用域（和 useToast 一样）而不是 pinia：它跟着窗口活，
 * 不需要序列化、不需要跨窗口，一个单例就够。
 */

import { ref } from 'vue'
import type { AppModuleKey, AppSettings } from '@/types'

export type ModuleKey = AppModuleKey

export interface ModuleTab {
  key: ModuleKey
  label: string
  /** 没有记忆位置时的落地路由名 */
  home: string
}

export const MODULE_TABS: ModuleTab[] = [
  { key: 'project', get label() { return tr("项目") }, home: 'project-home' },
  { key: 'software', get label() { return tr("软件") }, home: 'home' },
  { key: 'game', get label() { return tr("游戏") }, home: 'game-home' },
  { key: 'video', get label() { return tr("影视") }, home: 'video-home' },
  { key: 'image', get label() { return tr("图片") }, home: 'image-home' },
  { key: 'document', get label() { return tr("文库") }, home: 'document-home' }
]

/**
 * 当前亮着的 Tab。
 *
 * 设置页、引导页不属于任何模块，停在那里时这个值保持不动 ——
 * 从软件库进设置，顶栏还应该是「软件」亮着，而不是两个都灭掉。
 */
export const activeModule = ref<ModuleKey>('software')
export const lastNonSettingsPath = ref('')

const lastPath: Record<ModuleKey, string> = { project: '', software: '', game: '', video: '', image: '', document: '' }
const scrollTop: Record<ModuleKey, number> = { project: 0, software: 0, game: 0, video: 0, image: 0, document: 0 }

export function enabledModuleSet(settings?: Pick<AppSettings, 'enabled_modules'> | null): Set<ModuleKey> {
  const list = settings?.enabled_modules
  if (!Array.isArray(list) || !list.length) return new Set(MODULE_TABS.map((t) => t.key))
  const valid = list.filter((k): k is ModuleKey => MODULE_TABS.some((t) => t.key === k))
  return new Set(valid.length ? valid : MODULE_TABS.map((t) => t.key))
}

export function isModuleEnabled(
  settings: Pick<AppSettings, 'enabled_modules'> | null | undefined,
  key: ModuleKey
): boolean {
  return enabledModuleSet(settings).has(key)
}

export function visibleModuleTabs(
  settings?: Pick<AppSettings, 'enabled_modules' | 'hide_hentai' | 'privacy_rules'> | null
): ModuleTab[] {
  const enabled = enabledModuleSet(settings)
  const hidden = new Set<string>(settings?.hide_hentai ? (settings.privacy_rules?.hidden_modules ?? []) : [])
  const visible = MODULE_TABS.filter((tab) => enabled.has(tab.key) && !hidden.has(tab.key))
  if (visible.length) return visible
  return MODULE_TABS.filter((tab) => enabled.has(tab.key)).slice(0, 1)
}

export function firstVisibleModule(
  settings?: Pick<AppSettings, 'enabled_modules' | 'hide_hentai' | 'privacy_rules'> | null
): ModuleTab {
  return visibleModuleTabs(settings)[0] ?? MODULE_TABS[0]
}

/**
 * 路由上挂的模块标记。没标记的（设置 / 引导）返回 null。
 *
 * 拿 MODULE_TABS 当名单而不是写一串 `m === 'x' ||`：加模块时那串条件是最容易
 * 漏的一处，而漏了的表现是「顶栏 Tab 不亮、切回来回不到刚才那页」——
 * 两个都不报错，只是安静地不对。名单只有一份，就漏不掉。
 */
export function moduleOf(meta: { module?: unknown }): ModuleKey | null {
  const m = meta.module
  if (typeof m !== 'string') return null
  return MODULE_TABS.some((t) => t.key === m) ? (m as ModuleKey) : null
}

/** Shared settings need an explicit module in their URL so a reload keeps the same navigation. */
export function settingsModule(value: unknown, tab: unknown, fallback: ModuleKey): ModuleKey {
  const explicit = moduleOf({ module: value })
  if (explicit) return explicit
  if (['downloads', 'metadata', 'network', 'online', 'hentai-groups', 'hentai-tags'].includes(String(tab))) return 'video'
  if (tab === 'project') return 'project'
  if (tab === 'document') return 'document'
  if (tab === 'image') return 'image'
  if (tab === 'saves') return 'game'
  if (tab === 'organize') {
    return ['software', 'game', 'video', 'image', 'document'].includes(fallback) ? fallback : 'software'
  }
  return fallback
}

/** 由路由 afterEach 调用：记住「刚才在哪个模块的哪一页」 */
export function trackRoute(to: { fullPath: string; meta: { module?: unknown } }): void {
  const key = moduleOf(to.meta)
  if (!key) return
  activeModule.value = key
  lastPath[key] = to.fullPath
  lastNonSettingsPath.value = to.fullPath
}

/**
 * 点某个 Tab 该去哪。有记忆走记忆，没有就去该模块首页。
 * 返回 router.push 能直接吃的值。
 */
export function moduleTarget(key: ModuleKey): string | { name: string } {
  const back = lastPath[key]
  if (back) return back
  const tab = MODULE_TABS.find((t) => t.key === key)
  // 注册表里没有这个 key 属于编码错误，早点炸掉好过静默跳首页
  if (!tab) throw new Error(tr('未知模块：{p0}', {p0: key}))
  return { name: tab.home }
}

export function rememberScroll(key: ModuleKey, top: number): void {
  scrollTop[key] = top
}

export function recallScroll(key: ModuleKey): number {
  return scrollTop[key]
}
