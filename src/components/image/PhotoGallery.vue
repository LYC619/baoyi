<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import { errorMessage } from '@/utils'
import { computed, ref, watch, onUnmounted } from 'vue'
import type { ImageApi, ImageItem, ImageGroup } from '@/types/image'
import type { PhotoView } from '@/composables/usePhotoView'
import { useImageReader } from '@/composables/useImageReader'
import { useImageStore } from '@/stores/image'
import { useToast } from '@/composables/useToast'
import ImageCover from './ImageCover.vue'
import PaginationBar from '@/components/ui/PaginationBar.vue'
import CardContextMenu, { type ContextMenuItem } from '@/components/ui/CardContextMenu.vue'
import { vMasonry } from '@/composables/masonry'

const props = defineProps<{ items: ImageItem[]; groups: ImageGroup[]; view: PhotoView; queryKey: string; sort?: string }>()
const emit = defineEmits<{ manage: []; bulk: [] }>()

type Page = Awaited<ReturnType<ImageApi['gallery']>>['pages'][number]
const pages = ref<Page[]>([])
const total = ref(0)
const page = ref(1)
const PAGE_SIZE_OPTIONS = [60, 120, 240]
const storedPageSize = Number(localStorage.getItem('baoyi.image.galleryPageSize'))
const pageSize = ref(PAGE_SIZE_OPTIONS.includes(storedPageSize) ? storedPageSize : 120)
let sizeChangeInProgress = false
function onPageSizeChange(v: number) {
  if (!PAGE_SIZE_OPTIONS.includes(v)) return
  pageSize.value = v
  localStorage.setItem('baoyi.image.galleryPageSize', String(v))
  sizeChangeInProgress = true
  page.value = 1
  void load().finally(() => {
    sizeChangeInProgress = false
  })
}
const busy = ref(false)
const error = ref('')
const opening = ref(false)
const root = ref<HTMLElement>()
let revision = 0
let disposed = false

const reader = useImageReader()
const store = useImageStore()
const toastApi = useToast()

const items = computed(() => new Map(props.items.map(item => [item.id, item])))
const pageCount = computed(() => Math.max(1, Math.ceil(total.value / Math.max(1, pageSize.value))))

async function load() {
  const token = ++revision
  busy.value = true
  error.value = ''
  pages.value = []
  try {
    const result = await window.baoyi.image.gallery(
      props.items.map(item => item.id),
      (page.value - 1) * pageSize.value,
      pageSize.value,
      props.sort
    )
    if (token !== revision || disposed) return
    pages.value = result.pages
    total.value = result.total
  } catch (cause) {
    if (token === revision && !disposed) error.value = errorMessage(cause)
  } finally {
    if (token === revision && !disposed) busy.value = false
  }
}

watch(
  () => [props.queryKey, props.sort, props.items.map(i => i.id).join('|')],
  () => {
    page.value = 1
    void load()
  },
  { immediate: true }
)
watch(
  () => props.items.map(i => i.updatedAt).join('|'),
  () => {
    if (!busy.value) void load()
  }
)
onUnmounted(() => {
  disposed = true
  revision++
})

const blocks = computed(() => {
  const map = new Map<string, { key: string; name: string; path: string; pages: Page[] }>()
  for (const p of pages.value) {
    const item = items.value.get(p.resourceId)
    if (!item) continue
    const group = props.groups.find(g => g.id === item.groupId)
    const folder = p.folder === '.' ? '' : p.folder
    const key =
      props.view.grouping === 'directory'
        ? item.id + '/' + folder
        : props.view.grouping === 'category'
          ? group?.id || 'uncategorized'
          : 'all'
    const name =
      props.view.grouping === 'directory'
        ? item.name + (folder ? ' / ' + folder : '')
        : props.view.grouping === 'category'
          ? group?.name || tr('未分类')
          : ''
    if (!map.has(key)) map.set(key, { key, name, path: props.view.grouping === 'directory' ? item.path : '', pages: [] })
    map.get(key)!.pages.push(p)
  }
  return [...map.values()]
})

async function open(p: Page) {
  if (opening.value) return
  opening.value = true
  error.value = ''
  try {
    const item = items.value.get(p.resourceId)
    if (!item) return
    const all = await window.baoyi.image.pages(item.id)
    if (!disposed) reader.open(item, all, p.id, props.items)
  } catch (cause) {
    if (!disposed) error.value = errorMessage(cause)
  } finally {
    opening.value = false
  }
}

async function turn(value: number) {
  if (sizeChangeInProgress && value === 1) return
  page.value = value
  await load()
  root.value?.scrollIntoView({ block: 'start' })
}

const photoCtx = ref<InstanceType<typeof CardContextMenu> | null>(null)
const ctxPage = ref<Page | null>(null)
const photoCtxItems = computed<ContextMenuItem[]>(() => {
  const p = ctxPage.value
  if (!p) return []
  const parent = items.value.get(p.resourceId)
  return [
    { id: 'view', label: tr('浏览大图'), onSelect: () => void open(p) },
    {
      id: 'cover',
      label: tr('设为相册封面'),
      onSelect: async () => {
        try {
          await window.baoyi.image.update(p.resourceId, { coverPageId: p.id })
          await store.refresh()
          toastApi.success(tr('已设为相册封面'))
        } catch (cause) {
          toastApi.error(errorMessage(cause))
        }
      }
    },
    {
      id: 'reveal',
      label: tr('打开所在文件夹'),
      separatorBefore: true,
      onSelect: async () => {
        try {
          const ok = await window.baoyi.image.revealPage(p.id)
          if (!ok) {
            const fallback = parent ? await window.baoyi.image.reveal(parent.id) : false
            if (!fallback) toastApi.error(tr('找不到这张图片或所在文件夹，可能已被移动或删除'))
          }
        } catch (cause) {
          toastApi.error(errorMessage(cause))
        }
      }
    },
    {
      id: 'copy-path',
      label: tr('复制图片路径'),
      onSelect: async () => {
        try {
          const filePath = await window.baoyi.image.pagePath(p.id)
          if (!filePath) {
            toastApi.error(tr('图片路径不可用，可能已被移动或删除'))
            return
          }
          await navigator.clipboard.writeText(filePath)
          toastApi.toast(/\.(zip|cbz)$/i.test(filePath) ? tr('已复制归档包路径') : tr('已复制图片路径'))
        } catch (cause) {
          toastApi.error(errorMessage(cause))
        }
      }
    }
  ]
})

function openPhotoContext(p: Page, event: MouseEvent) {
  ctxPage.value = p
  photoCtx.value?.openAt(event)
}
</script>

<template>
  <section ref="root" class="photo-gallery" :aria-busy="busy">
    <header class="gallery-summary">
      <span>
        {{ $t('{p0} 张图片', { p0: total }) }}
        <span v-if="items.size > 1">{{ $t('· {p0} 个文件夹', { p0: items.size }) }}</span>
      </span>
      <button class="im-button" @click="emit('manage')">{{ $t('管理组合') }}</button>
      <button class="im-button" @click="emit('bulk')">{{ $t('批量整理') }}</button>
    </header>
    <p v-if="error" class="im-error" role="alert">
      {{ $systemMessage(error) }} <button class="im-button" @click="load">{{ $t('重试') }}</button>
    </p>
    <p v-if="busy" role="status">{{ $t('正在载入图片…') }}</p>
    <p v-if="!busy && !error && !total" class="im-empty">{{ $t('文件夹中暂无图片，放入新图片后会自动显示。') }}</p>
    <section v-for="block in blocks" :key="block.key" class="photo-folder">
      <header v-if="block.name">
        <h2>{{ block.name }}</h2>
        <small>
          {{ $t('{p0} 张', { p0: block.pages.length }) }}
          <span v-if="pageCount > 1">{{ $t('· 本页') }}</span>
        </small>
        <p v-if="block.path" :title="block.path">{{ block.path }}</p>
      </header>
      <div class="photo-tiles" :class="'photo-tiles--' + view.layout" :style="{ '--photo-size': view.cardSize + 'px' }">
        <button
          v-for="p in block.pages"
          :key="p.id"
          v-masonry="view.layout === 'adaptive'"
          class="photo-tile"
          :disabled="opening"
          :aria-label="$t('浏览 {p0} · {p1}', { p0: p.name, p1: items.get(p.resourceId)?.name })"
          @click="open(p)"
          @contextmenu="openPhotoContext(p, $event)"
        >
          <ImageCover :page-id="p.id" :revision="items.get(p.resourceId)?.updatedAt" :name="p.name" photo :shape="view.layout" />
          <span>{{ p.name }}<small>{{ items.get(p.resourceId)?.name }}</small></span>
        </button>
      </div>
    </section>
    <PaginationBar
      :total="total"
      :page="page"
      :page-size="pageSize"
      :page-sizes="PAGE_SIZE_OPTIONS"
      @update:page="turn"
      @update:page-size="onPageSizeChange"
    />
    <CardContextMenu ref="photoCtx" :label="ctxPage?.name || $t('图片操作')" :items="photoCtxItems" />
  </section>
</template>

<style scoped>
.gallery-summary{display:flex;gap:14px;align-items:center;margin:0 0 24px;color:var(--text-sub);font-size:12px;flex-wrap:wrap}.photo-folder{margin-bottom:32px}.photo-folder>header{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;border-bottom:1px solid var(--divider);padding-bottom:12px;margin-bottom:16px}.photo-folder h2{font-size:17px;font-weight:500;margin:0}.photo-folder header small{color:var(--text-sub)}.photo-folder header p{flex-basis:100%;margin:0;color:var(--text-faint);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.photo-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,var(--photo-size)),1fr));gap:14px;align-items:start}.photo-tiles--adaptive{grid-auto-rows:4px;grid-auto-flow:row dense;row-gap:0}.photo-tile{width:100%;min-width:0;display:block;overflow:hidden;border:1px solid var(--divider);border-radius:8px;background:var(--bg-card);text-align:left;color:var(--text-main);break-inside:avoid}.photo-tiles--adaptive .photo-tile{align-self:start}.photo-tile:hover{border-color:var(--accent)}.photo-tile>span{display:block;padding:9px 11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}.photo-tile small{display:block;overflow:hidden;text-overflow:ellipsis;font-size:10px;color:var(--text-faint);margin-top:4px}
</style>
