import { computed, onMounted, shallowRef } from 'vue'
import { getActivePinia } from 'pinia'
import type { Category } from '@/types'
import { useSettingsStore } from '@/stores/settings'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import { latestOnly, STALE } from './latestOnly'

const rows = shallowRef<Category[] | null>(null)
let loading: Promise<void> | undefined
const read = latestOnly(async (saved?: Category[]) => saved ?? window.baoyi.categories.list('video'))

export async function setVideoTypes(saved: Category[]) {
  const result = await read(saved)
  if (result !== STALE) rows.value = result
}

function refresh() {
  return loading ??= read().then(result => {
    if (result !== STALE) rows.value = result
  }).catch(cause => useToast().error(errorMessage(cause))).finally(() => { loading = undefined })
}

export function useVideoTypes(options: { excludeAudio?: boolean } = {}) {
  const settings = getActivePinia() ? useSettingsStore() : null
  const types = computed(() => {
    const loaded = settings?.loaded ?? false
    const hidden = loaded && settings?.settings.hide_hentai
      ? new Set(settings.settings.privacy_rules?.video_categories ?? ['里番'])
      : null
    return (rows.value ?? []).filter(row =>
      (!options.excludeAudio || row.name !== '音频') &&
      (!hidden ? (row.name !== '里番' || loaded) : !hidden.has(row.name))
    )
  })
  onMounted(() => rows.value === null ? refresh() : undefined)
  return { types, refresh }
}
