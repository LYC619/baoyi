<script setup lang="ts">
import { tr } from '@/i18n/index.ts'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { RouterView, useRoute, useRouter } from 'vue-router'
import AudioMiniPlayer from '@/components/video/AudioMiniPlayer.vue'
import MusicSearchPanel from '@/components/video/MusicSearchPanel.vue'
import { useMusic } from '@/composables/useMusic'
import VideoUpdatesPanel from '@/components/video/VideoUpdatesPanel.vue'
import { useVideoUpdates } from '@/composables/useVideoUpdates'
import { useAudioStore } from '@/stores/audio'
import TitleBar from '@/components/TitleBar.vue'
import SourceDialog from '@/components/image/SourceDialog.vue'
import { useComicIngest } from '@/composables/useComicIngest'
import VideoPreviewDrawer from '@/components/video/VideoPreviewDrawer.vue'
import { useVideoPreview } from '@/composables/useVideoPreview'
import {
  activeModule,
  enabledModuleSet,
  firstVisibleModule,
  isModuleEnabled,
  lastNonSettingsPath,
  moduleTarget,
  visibleModuleTabs
} from '@/composables/useModules'
import ReturnToSource from '@/components/workspace/ReturnToSource.vue'
import ToastHost from '@/components/ui/ToastHost.vue'
import AppDialogHost from '@/components/ui/AppDialogHost.vue'
import GlobalSearchDialog from '@/components/ui/GlobalSearchDialog.vue'
import ShortcutsHelpDialog from '@/components/ui/ShortcutsHelpDialog.vue'
import { useGlobalSearch } from '@/composables/useGlobalSearch'
import { drawerWidth, viewportWidth } from '@/composables/useFloatingDock'
import VideoImportPanel from '@/components/video/VideoImportPanel.vue'
import AgentOrganizePanel from '@/components/video/AgentOrganizePanel.vue'
import ImageReader from '@/components/image/ImageReader.vue'
import { useImageReader } from '@/composables/useImageReader'
import { useImageStore } from '@/stores/image'
import { useVideoStore } from '@/stores/video'
import { useGameStore } from '@/stores/game'
import { useSoftwareStore } from '@/stores/software'
import { useDocumentsStore } from '@/stores/documents'
import { useVideoAgentOrganize } from '@/composables/useVideoAgentOrganize'
import { useVideoImport } from '@/composables/useVideoImport'
import { watch } from 'vue'
import ArchiveAssistantPanel from '@/components/archive/ArchiveAssistantPanel.vue'
import { useArchiveAssistant } from '@/composables/useArchiveAssistant'
import { useToast } from '@/composables/useToast'
import { useSettingsStore } from '@/stores/settings'
import { getThemeOption } from '@/utils/themes'
import { errorMessage } from '@/utils'
import { BLOCKING_OVERLAY_SELECTOR, hasBlockingOverlay } from '@/utils'

const route = useRoute()
const router = useRouter()
const toast = useToast()
const audio = useAudioStore()
const videoUpdates = useVideoUpdates()
const music = useMusic()
const globalSearch = useGlobalSearch()
const archiveAssistant = useArchiveAssistant()
const comicIngest = useComicIngest()
const videoPreview = useVideoPreview()
watch(activeModule, () => videoPreview.close())
const videoImport = useVideoImport()
const videoAgent = useVideoAgentOrganize()
const imageReader = useImageReader()
const images = useImageStore()
const videoStore = useVideoStore()
const gameStore = useGameStore()
const softwareStore = useSoftwareStore()
const documentsStore = useDocumentsStore()
const settingsStore = useSettingsStore()
const shortcutsOpen = ref(false)

const splitRightPx = computed(() =>
  archiveAssistant.open.value && !archiveAssistant.wide.value && viewportWidth.value >= 1080 && drawerWidth.value > 0
    ? drawerWidth.value + 'px'
    : '0px'
)
const splitStyle = computed(() => (splitRightPx.value !== '0px' ? { marginRight: splitRightPx.value } : undefined))

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || !el.tagName) return false
  const tag = el.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable
}

function findVisiblePageSearch(): HTMLInputElement | null {
  if (hasBlockingOverlay()) return null
  const candidates = document.querySelectorAll<HTMLInputElement>(
    '.search__input, .pj-search input, input[aria-label*="搜索"], input[aria-label*="Search"], input[aria-label*="search"], .app__view input[type="search"]'
  )
  for (const el of candidates) {
    if (el.closest(`.archive-panel, dialog, [popover], ${BLOCKING_OVERLAY_SELECTOR}`)) continue
    const rect = el.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden') {
      return el
    }
  }
  return null
}

function onGlobalKeydown(e: KeyboardEvent): void {
  if (e.isComposing) return
  const mod = e.ctrlKey || e.metaKey
  const openModal = hasBlockingOverlay()

  if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
    e.preventDefault()
    e.stopImmediatePropagation()
    void settingsStore.toggleTheme().then(() => {
      toast.toast(tr('已切换主题：{p0}', { p0: getThemeOption(settingsStore.settings.theme).label }))
    }).catch((cause) => toast.error(errorMessage(cause)))
    return
  }

  if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'h') {
    e.preventDefault()
    e.stopImmediatePropagation()
    const next = !settingsStore.settings.hide_hentai
    void settingsStore.patch({ hide_hentai: next }).then(() => {
      toast.toast(next ? tr('隐私保护已开启') : tr('隐私保护已关闭'))
    }).catch((cause) => toast.error(errorMessage(cause)))
    return
  }

  if (mod && e.shiftKey && e.key.toLowerCase() === 'k') {
    if (openModal && !globalSearch.open.value) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (globalSearch.open.value) globalSearch.closeGlobalSearch()
    else globalSearch.openGlobalSearch()
    return
  }

  if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
    if (globalSearch.open.value) {
      e.preventDefault()
      e.stopImmediatePropagation()
      globalSearch.closeGlobalSearch()
      return
    }
    if (openModal) return
    const pageSearch = findVisiblePageSearch()
    e.preventDefault()
    e.stopImmediatePropagation()
    if (pageSearch && document.activeElement !== pageSearch) {
      pageSearch.focus()
      pageSearch.select()
    } else {
      globalSearch.openGlobalSearch(pageSearch?.value || '')
    }
    return
  }

  if (openModal) return

  if (mod && !e.shiftKey && !e.altKey && e.key === ',') {
    e.preventDefault()
    if (route.name === 'settings') {
      void router.push(lastNonSettingsPath.value || moduleTarget(activeModule.value))
    } else {
      void router.push({ name: 'settings', query: { module: activeModule.value, scope: 'module' } })
    }
    return
  }

  if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 't' && route.name !== 'onboarding') {
    e.preventDefault()
    if (route.name === 'tools') {
      void router.push(lastNonSettingsPath.value || moduleTarget(activeModule.value))
    } else {
      void router.push({ name: 'tools' })
    }
    return
  }

  if (mod && !e.shiftKey && !e.altKey && e.key === '/') {
    e.preventDefault()
    shortcutsOpen.value = !shortcutsOpen.value
    return
  }

  if (mod && !e.shiftKey && !e.altKey && /^[1-6]$/.test(e.key) && route.name !== 'onboarding') {
    const visibleTabs = visibleModuleTabs(settingsStore.settings)
    const targetTab = visibleTabs[Number(e.key) - 1]
    if (targetTab) {
      e.preventDefault()
      void router.push(moduleTarget(targetTab.key))
    }
    return
  }

  if (!mod && !e.altKey && !e.shiftKey && e.key === '/' && !isEditableTarget(e.target)) {
    e.preventDefault()
    const pageSearch = findVisiblePageSearch()
    if (pageSearch) {
      pageSearch.focus()
      pageSearch.select()
    } else {
      globalSearch.openGlobalSearch()
    }
    return
  }

  if (e.altKey && !mod && !e.shiftKey && !isEditableTarget(e.target)) {
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      router.back()
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      router.forward()
    }
  }
}

let offNavigate: (() => void) | null = null

onMounted(() => {
  try {
    const notice = sessionStorage.getItem('baoyi.postResetNotice')
    if (notice) {
      sessionStorage.removeItem('baoyi.postResetNotice')
      toast.success(notice)
    }
  } catch { /* best-effort */ }
  if (typeof window.baoyi.video.checkLibraryUpdates === 'function' && isModuleEnabled(settingsStore.settings, 'video')) {
    void videoUpdates.start(undefined, true)
  }
  window.addEventListener('keydown', onGlobalKeydown, true)
  offNavigate = window.baoyi.win.onNavigate?.((dir) => {
    if (hasBlockingOverlay()) return
    if (dir === 'back') router.back()
    else if (dir === 'forward') router.forward()
  }) ?? null
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeydown, true)
  offNavigate?.()
})

watch(
  () => images.items,
  (items) => {
    const current = imageReader.session.value
    if (current && !items.some((item) => item.id === current.item.id)) void imageReader.close()
  }
)
watch(
  () => [settingsStore.settings.hide_hentai, JSON.stringify(settingsStore.settings.privacy_rules ?? {})] as const,
  ([hidden]) => {
    const rules = settingsStore.settings.privacy_rules
    const hiddenModules = new Set<string>(hidden ? (rules?.hidden_modules ?? []) : [])
    const hideVideoAll = hidden && hiddenModules.has('video')
    const hideVideoCats = new Set(hidden ? (rules?.video_categories ?? ['里番']) : [])
    const hideVideoCols = new Set(hidden ? (rules?.video_collections ?? []) : [])
    const hideOnlineComics = hidden && (hiddenModules.has('image') || (rules?.image_types ?? []).includes('comic') || rules?.hide_online_comics !== false)

    videoImport.setPrivacy(hidden)
    if (hidden) {
      videoAgent.hide()
      if (hideOnlineComics && comicIngest.open.value) comicIngest.open.value = false
      const curAudio = audio.current?.resource
      if (curAudio && (hideVideoAll || hideVideoCats.has(curAudio.category) || (curAudio.collection_name && hideVideoCols.has(curAudio.collection_name)))) {
        audio.close()
      }
    }
    archiveAssistant.privacyReset()
    videoPreview.close()
    if (route.name !== 'onboarding') {
      const enabled = enabledModuleSet(settingsStore.settings)
      void Promise.all([
        enabled.has('video') ? videoStore.reload().catch(() => {}) : Promise.resolve(),
        enabled.has('image') ? images.refresh().catch(() => {}) : Promise.resolve(),
        enabled.has('game') ? gameStore.reload().catch(() => {}) : Promise.resolve(),
        enabled.has('software') ? softwareStore.reload().catch(() => {}) : Promise.resolve(),
        enabled.has('document') ? documentsStore.refresh().catch(() => {}) : Promise.resolve()
      ])
    }
    if (hidden && route.name !== 'settings' && route.name !== 'onboarding' && hiddenModules.has(activeModule.value)) {
      const firstVisible = firstVisibleModule(settingsStore.settings)
      void router.replace({ name: firstVisible.home })
    }
  }
)
watch(
  () => JSON.stringify(settingsStore.settings.enabled_modules ?? []),
  () => {
    const enabled = enabledModuleSet(settingsStore.settings)
    if (!enabled.has('video')) {
      videoPreview.close()
      videoAgent.hide()
      audio.close()
      music.open.value = false
    }
    if (!enabled.has('image')) {
      comicIngest.open.value = false
      if (imageReader.session.value) void imageReader.close()
    }
    archiveAssistant.privacyReset()
    if (route.name !== 'settings' && route.name !== 'onboarding' && !enabled.has(activeModule.value)) {
      const firstVisible = firstVisibleModule(settingsStore.settings)
      void router.replace({ name: firstVisible.home })
    }
  }
)
</script>

<template>
  <div class="app" :style="{ '--split-right': splitRightPx }">
    <TitleBar />
    <ReturnToSource :style="splitStyle" />
    <RouterView v-slot="{ Component, route }">
      <Transition name="page" mode="out-in">
        <component
          :is="Component"
          :key="route.meta.remountOnId ? String(route.params.id) : undefined"
          class="app__view"
          :style="splitStyle"
        />
      </Transition>
    </RouterView>
    <AudioMiniPlayer />
    <VideoUpdatesPanel />
    <MusicSearchPanel v-if="music.open.value" />
    <GlobalSearchDialog />
    <ShortcutsHelpDialog :open="shortcutsOpen" @close="shortcutsOpen = false" />
    <AppDialogHost /><ToastHost />
    <SourceDialog v-if="comicIngest.open.value && comicIngest.visible.value" />
    <VideoPreviewDrawer v-if="videoPreview.visible.value" />
    <ArchiveAssistantPanel />
    <VideoImportPanel v-if="videoImport.open.value" />
    <AgentOrganizePanel v-if="videoAgent.open.value" />
    <ImageReader
      v-if="imageReader.session.value"
      v-bind="imageReader.session.value"
      @close="imageReader.close(); void images.refresh()"
    />
  </div>
</template>

<style scoped>
.app {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--app-bg);
}

.app__view,
.app > :deep(.home) {
  flex: 1;
  min-height: 0;
  border-bottom: 1px solid var(--divider);
  margin-right: var(--split-right, 0px);
}
</style>
