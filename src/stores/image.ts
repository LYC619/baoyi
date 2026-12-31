import { errorMessage } from '@/utils'
import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { latestOnly, STALE } from '@/composables/latestOnly'
import type { ImageCollection, ImageGroup, ImageItem, ImageQuery, ImageType } from '@/types/image'

function loadSavedImageType(): ImageType {
  try {
    const saved = localStorage.getItem('baoyi.image.lastType')
    if (saved === 'photo' || saved === 'misc' || saved === 'comic') return saved
  } catch { /* best-effort */ }
  return 'photo'
}

export const useImageStore = defineStore('image', () => {
  const items = ref<ImageItem[]>([]), groups = ref<ImageGroup[]>([]), loading = ref(false), error = ref('')
  const query = ref<ImageQuery>({ type: loadSavedImageType(), sort: 'updated' })
  const collections = ref<ImageCollection[]>([])
  const shelfPage = ref(1)
  watch(query, () => { shelfPage.value = 1 }, { deep: true })
  watch(() => query.value.type, (next) => {
    if (next) {
      try { localStorage.setItem('baoyi.image.lastType', next) } catch { /* best-effort */ }
    }
  })
  let subscribed = false
  const fetchAll = latestOnly(async () => {
    const [next, types, sets] = await Promise.all([
      window.baoyi.image.list(),
      window.baoyi.image.groups(),
      window.baoyi.image.collections?.() || Promise.resolve([] as ImageCollection[])
    ])
    return { next, types, sets }
  })
  const count = computed(() => items.value.length)
  async function refresh(): Promise<void> {
    if (!window.baoyi?.image) return
    if (!subscribed) { subscribed = true; window.baoyi.image.onChanged(() => { void refresh() }) }
    loading.value = true
    try {
      const res = await fetchAll()
      if (res === STALE) return
      items.value = res.next; groups.value = res.types; collections.value = res.sets; error.value = ''
    } catch (cause) { error.value = errorMessage(cause) }
    finally { loading.value = false }
  }
  const shown = computed(() => {
    const q = query.value, needle = q.search?.trim().toLocaleLowerCase()
    return items.value.filter(i => (!q.type || i.type === q.type) && (!q.groupId || i.groupId === q.groupId) && (!q.uncategorized || !i.groupId) && (!q.favorite || i.favorite)
      && (q.read === undefined || (q.read === 'reading' ? !i.read && !!i.progress : i.read === q.read)) && (!q.publication || i.publication === q.publication) && (!q.tag || i.tags.includes(q.tag)) && (!q.sourceDir || i.sourceDir===q.sourceDir)
      && (!needle || `${i.name} ${i.description} ${i.tags.join(' ')}`.toLocaleLowerCase().includes(needle)))
      .sort((a,b) => q.sort === 'name' ? a.name.localeCompare(b.name,'zh-CN',{ numeric:true }) : q.sort === 'read' ? (b.progress?.updatedAt || 0) - (a.progress?.updatedAt || 0) : q.sort === 'taken-asc' ? (a.createdAt || a.updatedAt) - (b.createdAt || b.updatedAt) : b.updatedAt-a.updatedAt)
  })
  return { items, groups, collections, loading, error, count, query, shelfPage, shown, refresh }
})
