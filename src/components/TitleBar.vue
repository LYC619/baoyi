<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Copy, Eye, EyeOff, Minus, Square, X, Settings, MessageSquare, Search, Wrench } from 'lucide-vue-next'
import { tr } from '@/i18n'
import { useGlobalSearch } from '@/composables/useGlobalSearch'
import {useArchiveAssistant} from '@/composables/useArchiveAssistant'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import { useSettingsStore } from '@/stores/settings'
import BaoyiLogo from '@/components/ui/BaoyiLogo.vue'
import ThemeQuickMenu from '@/components/ui/ThemeQuickMenu.vue'
import TaskCenter from '@/components/tasks/TaskCenter.vue'
import {
  MODULE_TABS,
  activeModule,
  enabledModuleSet,
  lastNonSettingsPath,
  moduleTarget,
  visibleModuleTabs,
  type ModuleKey
} from '@/composables/useModules'
import { useSoftwareStore } from '@/stores/software'
import { useGameStore } from '@/stores/game'
import { useVideoStore } from '@/stores/video'
import { useImageStore } from '@/stores/image'
import { useProjectStore } from '@/stores/project'
import { useDocumentsStore } from '@/stores/documents'

const route = useRoute()
const archiveAssistant=useArchiveAssistant()
const globalSearch = useGlobalSearch()
const router = useRouter()
const software = useSoftwareStore()
const game = useGameStore()
const video = useVideoStore()
const images = useImageStore()
const projects = useProjectStore()
const documents = useDocumentsStore()
const settings = useSettingsStore()
const toast = useToast()

const visibleTabs = computed(() => visibleModuleTabs(settings.settings))

const showPrivacyToggle = computed(
  () => showTabs.value && settings.settings.privacy_rules?.show_titlebar_toggle === true
)

async function togglePrivacyQuick(): Promise<void> {
  const next = !settings.settings.hide_hentai
  try {
    await settings.patch({ hide_hentai: next })
    toast.toast(next ? tr('隐私保护已开启') : tr('隐私保护已关闭'))
  } catch (cause) {
    toast.error(errorMessage(cause))
  }
}

const maximized = ref(false)
let unsubscribe: (() => void) | null = null

const loadedModules = new Set<ModuleKey>()
function loadModuleCounts(): void {
  if (route.name === 'onboarding') return
  const enabled = enabledModuleSet(settings.settings)
  if (enabled.has('software') && !loadedModules.has('software')) { loadedModules.add('software'); void software.refreshCounts() }
  if (enabled.has('game') && !loadedModules.has('game')) { loadedModules.add('game'); void game.refreshCounts() }
  if (enabled.has('video') && !loadedModules.has('video')) { loadedModules.add('video'); void video.refreshCounts() }
  if (enabled.has('image') && !loadedModules.has('image')) { loadedModules.add('image'); void images.refresh() }
  if (enabled.has('project') && !loadedModules.has('project')) { loadedModules.add('project'); void projects.refresh() }
  if (enabled.has('document') && !loadedModules.has('document')) { loadedModules.add('document'); void documents.refresh() }
}

onMounted(async () => {
  maximized.value = await window.baoyi.win.isMaximized()
  unsubscribe = window.baoyi.win.onMaximizeChange((v) => (maximized.value = v))
  loadModuleCounts()
})

/** 引导页还没进主界面，这时候摆两个模块 Tab 只会让人分神 */
const showTabs = computed(() => route.name !== 'onboarding')
const inSettings = computed(() => route.name === 'settings')
const inTools = computed(() => route.name === 'tools')
watch([showTabs, () => (settings.settings.enabled_modules ?? []).join(',')], ([visible]) => {
  if (visible) loadModuleCounts()
})

onUnmounted(() => unsubscribe?.())

const minimize = () => window.baoyi.win.minimize()
const toggleMaximize = () => window.baoyi.win.toggleMaximize()
const close = () => window.baoyi.win.close()

/**
 * total 为 null = 「还没有这回事」，显示成「—」。三个模块现在都有真数字了，
 * 这条分支留着是给下一个模块用的 —— 新模块接进来时，库表建好之前报 0
 * 就是在替一个不存在的表撒谎。
 *
 * 游戏和影视的 pending 恒为 0：这两个品类识别直接落库，没有确认队列
 * （见 kinds/game/service.ts 和 kinds/video/service.ts 里同一段理由）。
 */
const stats = computed<Record<ModuleKey, { total: number | null; pending: number }>>(() => ({
  software: { total: software.counts.all, pending: software.counts.pending_confirm },
  game: { total: game.counts.all, pending: 0 },
  video: { total: video.counts.all, pending: 0 },
  image: { total: images.count, pending: 0 },
  project: { total: projects.items.length, pending: 0 },
  document: { total: documents.items.length, pending: 0 }
}))

function go(key: ModuleKey): void {
  const tab = MODULE_TABS.find(tab => tab.key === key)!
  void router.push(inSettings.value || inTools.value ? moduleTarget(key) : (key === activeModule.value ? { name: tab.home } : moduleTarget(key)))
}

function toggleTools(): void {
  if (inTools.value) {
    void router.push(lastNonSettingsPath.value || moduleTarget(activeModule.value))
  } else {
    void router.push({ name: 'tools' })
  }
}

function toggleSettings(): void {
  if (inSettings.value) {
    void router.push(lastNonSettingsPath.value || moduleTarget(activeModule.value))
  } else {
    void router.push({ name: 'settings', query: { module: activeModule.value, scope: 'module' } })
  }
}
</script>

<template>
  <header class="titlebar">
    <div class="titlebar__brand">
      <BaoyiLogo :size="22" />
      <span class="titlebar__name">{{ $t("抱一") }}</span>
    </div>

    <nav v-if="showTabs" class="tabs">
      <button
        v-for="tab in visibleTabs"
        :key="tab.key"
        class="tab"
        :class="{ 'tab--on': !inSettings && !inTools && activeModule === tab.key }"
        :title="!inSettings && !inTools && activeModule === tab.key ? $t('返回{p0}首页', {p0: tab.label}) : $t('切换到{p0}', {p0: tab.label})"
        @click="go(tab.key)"
      >
        <span>{{ tab.label }}</span>
        <span class="tab__n">{{ stats[tab.key].total ?? '—' }}</span>
        <!-- 待办角标只挂在没亮的那个 Tab 上：亮着的模块，页面里已经有一条更详细的提示了 -->
        <span
          v-if="(inSettings || activeModule !== tab.key) && stats[tab.key].pending > 0"
          class="tab__dot"
          :title="$t('{p0} 个待确认', {p0: stats[tab.key].pending})"
        />
      </button>
    </nav>

    <TaskCenter v-if="showTabs" />
    <button v-if="showTabs" class="ctl titlebar-settings" :class="{'assistant-active':inTools}" :aria-pressed="inTools" :title="$t('本地实用工具箱 · Ctrl+Shift+T')" :aria-label="$t('工具箱')" @click="toggleTools"><Wrench :size="15"/></button>
    <button v-if="showTabs" class="ctl titlebar-settings" :title="$t('全局搜索 · Ctrl+Shift+K')" :aria-label="$t('全局搜索')" @click="globalSearch.openGlobalSearch()"><Search :size="16"/></button>
    <button v-if="showTabs" class="ctl titlebar-settings" :class="{'assistant-active':archiveAssistant.busy.value}" :title="$t('归档助理 · Ctrl+J')" :aria-label="$t('归档助理')" @click="archiveAssistant.open.value?archiveAssistant.open.value=false:archiveAssistant.show()"><MessageSquare :size="17"/></button>
    <button
      v-if="showPrivacyToggle"
      class="ctl titlebar-settings"
      :class="{ 'assistant-active': settings.settings.hide_hentai }"
      :aria-pressed="settings.settings.hide_hentai"
      :title="settings.settings.hide_hentai ? $t('隐私保护已开启 · Ctrl+Shift+H') : $t('开启隐私保护 · Ctrl+Shift+H')"
      :aria-label="$t('隐私保护开关')"
      @click="togglePrivacyQuick"
    >
      <EyeOff v-if="settings.settings.hide_hentai" :size="16" />
      <Eye v-else :size="16" />
    </button>
    <ThemeQuickMenu />
    <button v-if="showTabs" class="ctl titlebar-settings" :class="{'assistant-active':inSettings}" :aria-pressed="inSettings" :title="$t('设置 · Ctrl+,')" :aria-label="$t('设置')" @click="toggleSettings"><Settings :size="16"/></button>

    <div class="titlebar__controls">
      <button class="ctl" :title="$t('最小化')" @click="minimize">
        <Minus :size="15" />
      </button>
      <button class="ctl" :title="maximized ? $t('还原') : $t('最大化')" @click="toggleMaximize">
        <Copy v-if="maximized" :size="13" />
        <Square v-else :size="12" />
      </button>
      <button class="ctl ctl--close" :title="$t('关闭')" @click="close">
        <X :size="15" />
      </button>
    </div>
  </header>
</template>

<style scoped>
.titlebar {
  height: var(--titlebar-h);
  flex: none;
  display: flex;
  align-items: center;
  padding-left: 16px;
  background: var(--bg-side);
  border-bottom: 1px solid var(--divider);
  -webkit-app-region: drag;
}

.titlebar__brand {
  flex-shrink: 0;
  white-space: nowrap;
  display: flex;
  align-items: center;
  gap: 8px;
}

.titlebar__name {
  font-family: var(--font-display);
  font-size: 15px;
  letter-spacing: 2px;
  color: var(--text-main);
}

/* ------------------------------ 模块切换 ------------------------------ */
.tabs {
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
  display: flex;
  align-items: center;
  gap: 2px;
  margin-left: 18px;
  padding:3px; background:var(--hover-surface);border-radius:9px;
  -webkit-app-region: no-drag;
}

.tab {
  flex-shrink: 0;
  white-space: nowrap;
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 10px;
  border-radius: var(--radius-btn);
  font-size: var(--fs-body);
  color: var(--text-sub);
  transition:
    background var(--t-fast) ease,
    color var(--t-fast) ease;
}
.tab:hover {
  color: var(--text-main);
  background: var(--hover-surface);
}
.tab--on {
  background: var(--bg-card);
  color: var(--text-main);
  box-shadow: var(--shadow-card);
}
.tab--on::after {
  content: '';
  position: absolute;
  left: 50%;
  bottom: 0;
  width: 18px;
  height: 2px;
  transform: translateX(-50%);
  border-radius: 1px;
  background: var(--ink-seal, var(--accent));
  opacity: var(--tab-seal-opacity, 0);
  pointer-events: none;
}

.tab__n {
  font-size: var(--fs-tag);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.tab--on .tab__n {
  color: var(--text-sub);
}

.tab__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--tab-dot-bg, var(--accent));
}

.titlebar__controls::before{content:"";width:1px;height:16px;margin:12px 8px;background:var(--divider-strong)}
.titlebar__controls {
  flex-shrink: 0;
  display: flex;
  height: 100%;
  -webkit-app-region: no-drag;
}

.titlebar-settings{-webkit-app-region:no-drag;height:100%;flex-shrink:0}
.ctl {
  width: 44px;
  display: grid;
  place-items: center;
  color: var(--text-sub);
  transition:
    background var(--t-fast) ease,
    color var(--t-fast) ease;
}
.ctl:hover {
  background: var(--hover-surface);
  color: var(--text-main);
}
.ctl.assistant-active {
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
}
.ctl--close:hover {
  background: var(--close-hover-bg, #e5484d);
  color: #fff;
}
@media(max-width:1050px){.titlebar{padding-left:10px}.tab__n{display:none}.tab{padding-inline:6px;font-size:12.5px}.tabs{margin-left:8px;gap:0}.ctl{width:34px}.titlebar__controls::before{margin:12px 4px}}
</style>
