<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import { errorMessage } from '@/utils'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, X, Maximize, Minimize2, Move, RotateCw, ZoomIn, ZoomOut, RotateCcw, Bookmark, BookMarked, Check, Settings2, Save, Trash2, RectangleVertical, Columns2, Rows3 } from 'lucide-vue-next'
import { useFloatingDock } from '@/composables/useFloatingDock'
import { useImageReader } from '@/composables/useImageReader'
import Panzoom, { type PanzoomObject } from '@panzoom/panzoom'
import type { ImageBookmark, ImageItem, ImagePage } from '@/types/image'
import { DEFAULT_IMAGE_PREFERENCES, normalizeImagePreferences } from '@/utils/image-preferences'
import { imageCanvasLayout, imageSpread } from '@/utils/image-reader'
import ImagePageMetadata from './ImagePageMetadata.vue'

const props = withDefaults(defineProps<{ item: ImageItem; pages: ImagePage[]; startId?: string; siblings?: ImageItem[] }>(), { startId: '', siblings: () => [] })
const emit = defineEmits<{ close: [] }>()
const reader = useImageReader()
const maximized = ref(typeof localStorage !== 'undefined' && localStorage.getItem('baoyi.image.reader.maximized') === '1'), minimized = ref(false), position = ref<{left:number;top:number}|null>(null)
watch(maximized, val => { try { localStorage.setItem('baoyi.image.reader.maximized', val ? '1' : '0') } catch { /* best-effort */ } })
const barLayout = ref<'sides' | 'bars'>(typeof localStorage !== 'undefined' && localStorage.getItem('baoyi.image.reader.layout') === 'bars' ? 'bars' : 'sides')
watch(barLayout, val => { try { localStorage.setItem('baoyi.image.reader.layout', val) } catch { /* best-effort */ } })
let windowDrag: {x:number;y:number;left:number;top:number} | undefined
let pointerDownAt: { x: number; y: number; target: EventTarget | null } | undefined
const root = ref<HTMLElement>(), viewport = ref<HTMLElement>(), canvas = ref<HTMLElement>()
const dockStyle = useFloatingDock('reader', root, () => minimized.value, 1)
watch(() => reader.session.value?.openSeq, () => {
  if (minimized.value) {
    minimized.value = false
    void nextTick(() => root.value?.focus())
  }
})
const index = ref(Math.max(0, props.pages.findIndex(p => p.id === (props.startId || props.item.progress?.pageId))))
const jumpPage = ref<number|string>(index.value + 1)
const prefs = ref({ ...DEFAULT_IMAGE_PREFERENCES }), customized = ref(false), rotation = ref(0), error = ref(''), idle = ref(false)
const panel = ref<'settings' | 'bookmarks' | ''>(''), bookmarks = ref<ImageBookmark[]>([]), read = ref(props.item.read), busy = ref(false)
const retryVersions = ref<Record<string, number>>({})
const ready = ref(false)
const pendingIndex = ref(-1)
const view = ref({ width: 800, height: 650 }), dimensions = ref<Record<string, { width: number; height: number }>>({}), failed = ref(new Set<string>())
let resize: ResizeObserver | undefined, pan: PanzoomObject | undefined, hideTimer: ReturnType<typeof setTimeout> | undefined
let saveTimer: ReturnType<typeof setTimeout> | undefined, prefsTimer: ReturnType<typeof setTimeout> | undefined, frame = 0, restoring = true, disposed = false
let goSeq = 0, targetIndex = -1, loadSeq = 0
const decodedCache = new Map<string, HTMLImageElement>()
const pendingDecodes = new Map<string, Promise<void>>()
let drag: { x: number; y: number; top: number; left: number } | undefined
let preferenceWrites = Promise.resolve()
let wheelTotal = 0, lastWheel = 0, wheelTurnAt = 0

const page = computed(() => props.pages[index.value]), chapter = computed(() => page.value?.chapterId || '')
const validChapters = computed(() => props.item.chapters.filter(c => c.pageCount > 0))
const currentChapterIdx = computed(() => validChapters.value.findIndex(c => c.id === chapter.value))
const hasPrevChapter = computed(() => currentChapterIdx.value > 0)
const hasNextChapter = computed(() => currentChapterIdx.value >= 0 && currentChapterIdx.value < validChapters.value.length - 1)
const siblingIdx = computed(() => props.siblings.findIndex(s => s.id === props.item.id))
const prevSibling = computed(() => siblingIdx.value > 0 ? props.siblings[siblingIdx.value - 1] : null)
const nextSibling = computed(() => siblingIdx.value >= 0 && siblingIdx.value < props.siblings.length - 1 ? props.siblings[siblingIdx.value + 1] : null)
const atStart = computed(() => index.value === 0)
const atEnd = computed(() => spreadRange.value.start + spreadRange.value.length >= props.pages.length)
const canStepPrev = computed(() => !atStart.value || !!prevSibling.value)
const canStepNext = computed(() => !atEnd.value || !!nextSibling.value)

const currentBookmark = computed(() => bookmarks.value.find(b => b.pageId === page.value?.id))
const spreadRange = computed(() => prefs.value.mode === 'double' && props.item.type === 'comic' ? imageSpread(props.pages, index.value, prefs.value.coverSingle) : { start: index.value, length: 1 })
const spread = computed(() => props.pages.slice(spreadRange.value.start, spreadRange.value.start + spreadRange.value.length))
const natural = (p: ImagePage) => dimensions.value[p.id] || { width: 800, height: 1200 }
const layout = computed(() => imageCanvasLayout(spread.value.map(natural), { width: view.value.width - 32, height: view.value.height - 24 }, prefs.value.fit, rotation.value))
const stripWidths = computed(() => props.pages.map(p => (prefs.value.fit === 'original' ? natural(p).width : Math.min(1100, view.value.width - 32)) * prefs.value.zoom))
const stripWidth = computed(() => Math.max(1, ...stripWidths.value))
const sizes = computed(() => props.pages.map((p, i) => stripWidths.value[i] * natural(p).height / natural(p).width))
const starts = computed(() => { const result = [0]; for (const height of sizes.value) result.push(result.at(-1)! + height + 12); return result })
const first = computed(() => Math.max(0, index.value - 2)), last = computed(() => Math.min(props.pages.length, index.value + 5))
const strip = computed(() => props.pages.slice(first.value, last.value))

function wake() { idle.value = false; clearTimeout(hideTimer); hideTimer = setTimeout(() => { idle.value = true }, 2500) }
function offset() { return prefs.value.mode === 'scroll' && viewport.value ? Math.max(0, Math.min(1, (viewport.value.scrollTop - starts.value[index.value]) / sizes.value[index.value])) : 0 }
async function persist() {
  if (!page.value || restoring) return
  try { await window.baoyi.image.saveProgress(props.item.id, page.value.id, offset()) } catch (cause) { error.value = errorMessage(cause) }
}
function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(() => { void persist() }, 350) }
function savePreferences() {
  clearTimeout(prefsTimer); prefsTimer = undefined
  const value = { ...prefs.value }
  preferenceWrites = preferenceWrites.then(async () => {
    const result = await window.baoyi.image.readerPreferences(props.item.id, value)
    customized.value = result.customized
  }).catch(cause => { error.value = errorMessage(cause) })
  return preferenceWrites
}
function destroyPan() { pan?.destroy(); pan?.resetStyle(); pan = undefined }
function setupPan() {
  destroyPan()
  if (!canvas.value || prefs.value.mode === 'scroll' || restoring || disposed) return
  pan = Panzoom(canvas.value, { canvas: true, minScale: 0.25, maxScale: 4, startScale: prefs.value.zoom, cursor: 'grab', animate: false })
}
function panChanged(event: Event) {
  if (!pan || restoring) return
  const { x, y, scale } = (event as CustomEvent<{ x: number; y: number; scale: number }>).detail
  const maxX = Math.max(0, (layout.value.width * scale - view.value.width) / 2 + 24) / scale
  const maxY = Math.max(0, (layout.value.height * scale - view.value.height) / 2 + 24) / scale
  const boundedX = Math.max(-maxX, Math.min(maxX, x)), boundedY = Math.max(-maxY, Math.min(maxY, y))
  if (Math.abs(x - boundedX) > 0.01 || Math.abs(y - boundedY) > 0.01) pan.pan(boundedX, boundedY, { silent: true })
  if (Math.abs(prefs.value.zoom - scale) > 0.001) {
    prefs.value.zoom = scale
    clearTimeout(prefsTimer); prefsTimer = setTimeout(() => { void savePreferences() }, 250)
  }
}
function clampPan() {
  if (!pan || restoring) return
  const scale = pan.getScale()
  const { x, y } = pan.getPan()
  const maxX = Math.max(0, (layout.value.width * scale - view.value.width) / 2 + 24) / scale
  const maxY = Math.max(0, (layout.value.height * scale - view.value.height) / 2 + 24) / scale
  const boundedX = Math.max(-maxX, Math.min(maxX, x))
  const boundedY = Math.max(-maxY, Math.min(maxY, y))
  if (Math.abs(x - boundedX) > 0.01 || Math.abs(y - boundedY) > 0.01) pan.pan(boundedX, boundedY, { silent: true })
}
function preloadPage(id: string): Promise<void> {
  if (disposed) return Promise.resolve()
  const myLoad = loadSeq
  const src = imageSource(id)
  const existing = decodedCache.get(src)
  if (existing && existing.naturalWidth > 0) {
    if (!dimensions.value[id]) {
      dimensions.value = { ...dimensions.value, [id]: { width: existing.naturalWidth, height: existing.naturalHeight } }
    }
    return Promise.resolve()
  }
  const inflight = pendingDecodes.get(src)
  if (inflight) return inflight
  const img = new Image()
  img.decoding = 'async'
  const task = new Promise<void>(resolve => {
    const finish = () => {
      pendingDecodes.delete(src)
      if (!disposed && myLoad === loadSeq && img.naturalWidth > 0) {
        if (decodedCache.size >= 16) {
          const oldest = decodedCache.keys().next().value
          if (oldest) decodedCache.delete(oldest)
        }
        decodedCache.set(src, img)
        if (!dimensions.value[id]) {
          dimensions.value = { ...dimensions.value, [id]: { width: img.naturalWidth, height: img.naturalHeight } }
        }
      }
      resolve()
    }
    img.onload = () => {
      if (typeof img.decode === 'function') void img.decode().then(finish, finish)
      else finish()
    }
    img.onerror = () => {
      pendingDecodes.delete(src)
      resolve()
    }
    img.src = src
  })
  pendingDecodes.set(src, task)
  return task
}
async function go(value: number, relativeOffset = 0): Promise<boolean> {
  if (!Number.isFinite(value) || !props.pages.length) return false
  let at = Math.max(0, Math.min(props.pages.length - 1, Math.trunc(value)))
  if (prefs.value.mode === 'double' && props.item.type === 'comic') at = imageSpread(props.pages, at, prefs.value.coverSingle).start
  const myGo = ++goSeq
  const myLoad = loadSeq
  targetIndex = at
  pendingIndex.value = at
  // 切页前若目标页尚未拿到尺寸/解码，短暂等待预解码（上限 120ms），避免先按 800x1200 默认比例渲染再突变闪一下
  if (prefs.value.mode !== 'scroll') {
    const targetIds = prefs.value.mode === 'double' && props.item.type === 'comic'
      ? props.pages.slice(at, at + imageSpread(props.pages, at, prefs.value.coverSingle).length).map(p => p.id)
      : [props.pages[at]?.id].filter(Boolean) as string[]
    const missing = targetIds.filter(id => !dimensions.value[id])
    if (missing.length) {
      await Promise.race([
        Promise.all(missing.map(id => preloadPage(id))),
        new Promise<void>(resolve => setTimeout(resolve, 120))
      ])
      if (disposed || myGo !== goSeq || myLoad !== loadSeq) return false
    }
  }
  index.value = at; rotation.value = 0; targetIndex = -1; pendingIndex.value = -1
  await nextTick()
  if (disposed || myGo !== goSeq || myLoad !== loadSeq) return false
  if (viewport.value) { viewport.value.scrollTop = prefs.value.mode === 'scroll' ? starts.value[at] + sizes.value[at] * relativeOffset : 0; viewport.value.scrollLeft = 0 }
  pan?.pan(0, 0, { force: true }); scheduleSave(); wake()
  return true
}
async function goSibling(delta: -1 | 1) {
  clearTimeout(saveTimer)
  if (prefsTimer) await savePreferences()
  await preferenceWrites
  await persist()
  if (delta > 0 && props.item.type === 'comic' && !read.value && !restoring) {
    try { read.value = (await window.baoyi.image.update(props.item.id, { read: true })).read } catch { /* best-effort */ }
  }
  await reader.switchSibling(delta)
}
async function step(delta: number) {
  const baseIdx = targetIndex >= 0 ? targetIndex : index.value
  const range = prefs.value.mode === 'double' && props.item.type === 'comic'
    ? imageSpread(props.pages, baseIdx, prefs.value.coverSingle)
    : { start: baseIdx, length: 1 }
  if (delta < 0 && range.start === 0) {
    if (prevSibling.value) await goSibling(-1)
    return
  }
  if (delta > 0 && range.start + range.length >= props.pages.length) {
    if (nextSibling.value) await goSibling(1)
    return
  }
  const committed = await go(delta > 0 ? range.start + range.length : range.start - 1)
  if (!committed) return
  if (delta > 0 && props.item.type === 'comic' && !read.value && !restoring && spreadRange.value.start + spreadRange.value.length >= props.pages.length) {
    try { read.value = (await window.baoyi.image.update(props.item.id, { read: true })).read } catch { /* best-effort */ }
  }
}
function stepChapter(delta: -1 | 1) {
  const target = validChapters.value[currentChapterIdx.value + delta]
  if (!target) return
  const at = props.pages.findIndex(p => p.chapterId === target.id)
  if (at >= 0) void go(at)
}
async function jump() {
  const value = Number(jumpPage.value)
  if (jumpPage.value !== '' && Number.isFinite(value)) await go(value - 1)
  jumpPage.value = index.value + 1
  root.value?.focus()
}
function advance(delta: number) {
  if (prefs.value.mode === 'scroll' && viewport.value) viewport.value.scrollBy({ top: delta * viewport.value.clientHeight * 0.9, behavior: 'instant' })
  else void step(delta)
  wake()
}
async function changePrefs() { await savePreferences(); await go(index.value); wake() }
async function zoom(value: number) {
  const at = index.value, previousOffset = offset()
  prefs.value.zoom = Math.max(0.25, Math.min(4, Math.round(value * 100) / 100))
  pan?.zoom(prefs.value.zoom)
  await nextTick()
  if (prefs.value.mode === 'scroll' && viewport.value) viewport.value.scrollTop = starts.value[at] + sizes.value[at] * previousOffset
  await savePreferences(); scheduleSave(); wake()
}
async function resetZoom() { await zoom(1); pan?.pan(0, 0, { force: true }) }
function toggleDoubleClickZoom(event: MouseEvent) {
  if ((event.target as HTMLElement)?.closest('button,input,select')) return
  if (Math.abs(prefs.value.zoom - 1) > 0.05) void resetZoom()
  else void zoom(2)
}
function wheel(event: WheelEvent) {
  if (event.ctrlKey || event.metaKey) { event.preventDefault(); if (pan) pan.zoomWithWheel(event); else void zoom(prefs.value.zoom + (event.deltaY > 0 ? -0.1 : 0.1)); wake() }
  else if (pan) {
    event.preventDefault()
    const fits = layout.value.width * prefs.value.zoom <= view.value.width && layout.value.height * prefs.value.zoom <= view.value.height
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? view.value.height : 1)
    if (fits && Math.abs(event.deltaY) >= Math.abs(event.deltaX)) {
      const now = performance.now()
      if (now - lastWheel > 180 || Math.sign(wheelTotal) !== Math.sign(delta)) wheelTotal = 0
      lastWheel = now
      if (now - wheelTurnAt < 320) return
      wheelTotal += delta
      if (Math.abs(wheelTotal) >= 45) { void step(Math.sign(wheelTotal)); wheelTotal = 0; wheelTurnAt = now }
    } else {
      wheelTotal = 0
      const current = pan.getPan()
      pan.pan(current.x - event.deltaX / prefs.value.zoom, current.y - delta / prefs.value.zoom)
    }
    wake()
  }
}
function changeChapter(event: Event) { const at = props.pages.findIndex(p => p.chapterId === (event.target as HTMLSelectElement).value); if (at >= 0) void go(at) }
function scroll() {
  if (prefs.value.mode !== 'scroll' || restoring || frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    const el = viewport.value
    if (!el) return
    const top = el.scrollTop
    if (el.scrollHeight > 0 && top + el.clientHeight >= el.scrollHeight - 4) {
      index.value = Math.max(0, props.pages.length - 1)
      scheduleSave()
      if (props.item.type === 'comic' && !read.value && !restoring) {
        void window.baoyi.image.update(props.item.id, { read: true }).then(u => { read.value = u.read }).catch(() => { /* best-effort */ })
      }
      return
    }
    let low = 0, high = props.pages.length - 1
    while (low < high) { const mid = Math.ceil((low + high) / 2); if (starts.value[mid] <= top + 1) low = mid; else high = mid - 1 }
    index.value = low
    scheduleSave()
  })
}
function dragStart(event: PointerEvent) {
  if (!(event.target as HTMLElement).closest('button,input,select')) root.value?.focus({ preventScroll: true })
  if (event.button === 0) pointerDownAt = { x: event.clientX, y: event.clientY, target: event.target }
  if (prefs.value.mode !== 'scroll' || event.button !== 0 || !viewport.value) return
  drag = { x: event.clientX, y: event.clientY, top: viewport.value.scrollTop, left: viewport.value.scrollLeft }
  viewport.value.setPointerCapture(event.pointerId); event.preventDefault()
}
function dragEnd(event: PointerEvent) {
  drag = undefined
  const down = pointerDownAt
  pointerDownAt = undefined
  if (!down || event.button !== 0 || prefs.value.mode === 'scroll' || prefs.value.zoom > 1.02 || !viewport.value) return
  if ((down.target as HTMLElement | null)?.closest('button,input,select')) return
  if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5) return
  const rect = viewport.value.getBoundingClientRect()
  const ratio = (event.clientX - rect.left) / Math.max(1, rect.width)
  if (ratio <= 0.25) void step(prefs.value.direction === 'rtl' ? 1 : -1)
  else if (ratio >= 0.75) void step(prefs.value.direction === 'rtl' ? -1 : 1)
}
function dragMove(event: PointerEvent) { if (drag && viewport.value) { viewport.value.scrollTop = drag.top + drag.y - event.clientY; viewport.value.scrollLeft = drag.left + drag.x - event.clientX } }
function imageSource(id: string) {
  const retry = retryVersions.value[id]
  return `baoyi://image/${id}${retry ? `?retry=${retry}` : ''}`
}
function retryPage(id: string) {
  const oldSrc = imageSource(id)
  decodedCache.delete(oldSrc)
  pendingDecodes.delete(oldSrc)
  if (dimensions.value[id]) {
    const next = { ...dimensions.value }
    delete next[id]
    dimensions.value = next
  }
  retryVersions.value[id] = (retryVersions.value[id] || 0) + 1
  failed.value.delete(id)
  wake()
  void nextTick(() => root.value?.focus({ preventScroll: true }))
}
async function loaded(event: Event, id: string) {
  const img = event.target as HTMLImageElement
  if (!img.naturalWidth) return
  failed.value.delete(id)
  const previousOffset = offset(), at = index.value
  dimensions.value = { ...dimensions.value, [id]: { width: img.naturalWidth, height: img.naturalHeight } }
  if (prefs.value.mode === 'scroll') { await nextTick(); if (viewport.value) viewport.value.scrollTop = starts.value[at] + sizes.value[at] * previousOffset }
}
async function bookmarkAction(action: () => Promise<unknown>) {
  busy.value = true
  try { await action(); bookmarks.value = await window.baoyi.image.bookmarks(props.item.id) } catch (cause) { error.value = errorMessage(cause) } finally { busy.value = false }
}
function toggleBookmark() {
  const existing = currentBookmark.value, current = page.value
  if (current) void bookmarkAction(() => existing ? window.baoyi.image.removeBookmark(props.item.id, existing.id) : window.baoyi.image.saveBookmark(props.item.id, current.id, offset()))
}
function jumpBookmark(bookmark: ImageBookmark) { const at = props.pages.findIndex(p => p.id === bookmark.pageId); if (at >= 0) void go(at, bookmark.offset) }
function renameBookmark(bookmark: ImageBookmark, event: Event) { const label = (event.target as HTMLInputElement).value; void bookmarkAction(() => window.baoyi.image.saveBookmark(props.item.id, bookmark.pageId, bookmark.offset, label)) }
function removeBookmark(bookmark: ImageBookmark) { void bookmarkAction(() => window.baoyi.image.removeBookmark(props.item.id, bookmark.id)) }
async function toggleRead() { try { read.value = (await window.baoyi.image.update(props.item.id, { read: !read.value })).read } catch (cause) { error.value = errorMessage(cause) } }
async function defaults(reset: boolean) {
  busy.value = true
  try {
    if (prefsTimer) await savePreferences()
    await preferenceWrites
    if (reset) { const result = await window.baoyi.image.readerPreferences(props.item.id, null); prefs.value = result.preferences; customized.value = result.customized; if (props.item.type !== 'comic') prefs.value.mode = 'single'; await go(index.value); setupPan() }
    else await window.baoyi.image.preferences({ ...prefs.value })
  } catch (cause) { error.value = errorMessage(cause) } finally { busy.value = false }
}
function keys(event: KeyboardEvent) {
  if (!root.value?.contains(document.activeElement) || minimized.value) return
  if (event.key === 'Escape') { event.preventDefault(); if (panel.value) { panel.value = ''; root.value?.focus() } else void close(); return }
  if ((event.target as HTMLElement)?.matches('input,select,textarea,[contenteditable=true]')) return
  if (event.ctrlKey || event.metaKey || event.altKey) return
  if (event.key.toLowerCase() === 'f') { event.preventDefault(); void fullscreen() }
  else if (event.key === '+' || event.key === '=') { event.preventDefault(); void zoom(prefs.value.zoom + 0.25) }
  else if (event.key === '-') { event.preventDefault(); void zoom(prefs.value.zoom - 0.25) }
  else if (event.key === '0') { event.preventDefault(); void resetZoom() }
  else if (event.key === '[') { event.preventDefault(); stepChapter(-1) }
  else if (event.key === ']') { event.preventDefault(); stepChapter(1) }
  else if (['ArrowLeft', 'ArrowRight'].includes(event.key)) { event.preventDefault(); void step((event.key === 'ArrowRight' ? 1 : -1) * (prefs.value.direction === 'rtl' ? -1 : 1)) }
  else if (event.key === 'PageDown' || (event.key === ' ' && !(event.target as HTMLElement)?.matches('button'))) { event.preventDefault(); advance(event.shiftKey ? -1 : 1) }
  else if (event.key === 'PageUp') { event.preventDefault(); advance(-1) }
  else if (prefs.value.mode === 'scroll' && ['ArrowUp', 'ArrowDown'].includes(event.key)) { event.preventDefault(); viewport.value?.scrollBy({ top: event.key === 'ArrowDown' ? 80 : -80 }) }
  else if (event.key === 'Home') { event.preventDefault(); void go(0) }
  else if (event.key === 'End') { event.preventDefault(); void go(props.pages.length - 1) }
}
function moveWindow(event: PointerEvent) {
  if (minimized.value || maximized.value || document.fullscreenElement || event.button !== 0 || (event.target as HTMLElement).closest('button')) return
  const box = root.value!.getBoundingClientRect()
  position.value = { left: box.left, top: box.top }; windowDrag = { x: event.clientX, y: event.clientY, left: box.left, top: box.top }
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}
function moveWindowTo(event: PointerEvent) {
  if (!windowDrag || !root.value) return
  position.value = { left: Math.max(0, Math.min(window.innerWidth - root.value.offsetWidth, windowDrag.left + event.clientX - windowDrag.x)), top: Math.max(36, Math.min(window.innerHeight - 60, windowDrag.top + event.clientY - windowDrag.y)) }
}
function constrainWindow() { if (position.value && root.value) position.value = { left: Math.max(0, Math.min(position.value.left, window.innerWidth - root.value.offsetWidth)), top: Math.max(36, Math.min(position.value.top, window.innerHeight - root.value.offsetHeight)) } }
function minimize() { minimized.value = !minimized.value; if (!minimized.value) void nextTick(() => root.value?.focus()) }
async function fullscreen() { try { if (document.fullscreenElement) await document.exitFullscreen(); else await root.value?.requestFullscreen() } catch { error.value = tr("当前窗口无法进入全屏") } }
async function close() { clearTimeout(saveTimer); if (prefsTimer) await savePreferences(); await preferenceWrites; await persist(); if (document.fullscreenElement) await document.exitFullscreen(); emit('close') }
watch([canvas, () => prefs.value.mode], setupPan, { flush: 'post' })
watch([layout, view, rotation], () => { void nextTick(clampPan) })
watch(index, value => { jumpPage.value = value + 1 })
function preloadAdjacent() {
  if (prefs.value.mode === 'scroll') return
  const start = spreadRange.value.start
  const end = start + spreadRange.value.length
  const indices: number[] = []
  for (let i = start; i < end; i++) indices.push(i)
  indices.push(end, end + 1, start - 1, start - 2)
  for (const at of indices) {
    const adjacent = props.pages[at]
    if (adjacent) void preloadPage(adjacent.id)
  }
}
watch([index, () => prefs.value.mode, () => prefs.value.coverSingle], preloadAdjacent)
async function loadCurrentItem() {
  const seq = ++loadSeq
  goSeq++
  targetIndex = -1
  pendingIndex.value = -1
  ready.value = false
  restoring = true
  destroyPan()
  clearTimeout(saveTimer)
  decodedCache.clear()
  pendingDecodes.clear()
  rotation.value = 0
  dimensions.value = {}
  failed.value = new Set()
  retryVersions.value = {}
  error.value = ''
  read.value = props.item.read
  index.value = Math.max(0, props.pages.findIndex(p => p.id === (props.startId || props.item.progress?.pageId)))
  jumpPage.value = index.value + 1
  try {
    const state = await window.baoyi.image.readerPreferences(props.item.id)
    if (disposed || seq !== loadSeq) return
    prefs.value = normalizeImagePreferences(state.preferences)
    customized.value = state.customized
    bookmarks.value = await window.baoyi.image.bookmarks(props.item.id)
  } catch (cause) {
    if (seq === loadSeq) error.value = errorMessage(cause)
  }
  if (disposed || seq !== loadSeq) return
  if (props.item.type !== 'comic') prefs.value.mode = 'single'
  await go(index.value, props.startId ? 0 : props.item.progress?.offset || 0)
  if (disposed || seq !== loadSeq) return
  ready.value = true
  restoring = false
  preloadAdjacent()
  setupPan()
  scheduleSave()
  wake()
  root.value?.focus()
}
watch(() => [props.item.id, props.startId], () => { void loadCurrentItem() })
onMounted(async () => {
  window.addEventListener('keydown', keys); window.addEventListener('resize', constrainWindow)
  resize = new ResizeObserver(async () => {
    if (!viewport.value) return
    const at = index.value, previousOffset = offset()
    view.value = { width: viewport.value.clientWidth, height: viewport.value.clientHeight }
    await nextTick()
    if (prefs.value.mode === 'scroll' && viewport.value) viewport.value.scrollTop = starts.value[at] + sizes.value[at] * previousOffset
  })
  if (viewport.value) resize.observe(viewport.value)
  await loadCurrentItem()
})
onBeforeUnmount(() => { disposed = true; window.removeEventListener('keydown', keys); window.removeEventListener('resize', constrainWindow); resize?.disconnect(); destroyPan(); clearTimeout(hideTimer); clearTimeout(saveTimer); if (prefsTimer) void savePreferences(); cancelAnimationFrame(frame); decodedCache.clear(); pendingDecodes.clear(); void persist() })
</script>

<template>
  <Teleport to="body"><section ref="root" class="image-reader" :class="{ idle: idle && !panel, maximized, minimized, 'layout-bars': barLayout === 'bars' }" :style="minimized?dockStyle:position&&!maximized&&!minimized?{left:position.left+'px',top:position.top+'px',right:'auto'}:{}" tabindex="-1" role="dialog" aria-modal="false" :aria-label="$t('阅读 {p0}', {p0: item.name})" @pointermove="wake" @focusin="wake">
    <header class="reader-title" @pointerdown="moveWindow" @pointermove="moveWindowTo" @pointerup="windowDrag=undefined" @lostpointercapture="windowDrag=undefined" @dblclick="!minimized && (maximized=!maximized)">
      <Move :size="14"/><strong :title="minimized ? $t('点击展开阅读器：') + item.name : item.name" :class="{ 'reader-title-expand': minimized }" @click="minimized && minimize()">{{item.name}}</strong><span v-if="!minimized">{{ $t("拖动标题移动窗口") }}</span>
      <button :aria-label="minimized?$t('展开阅读器'):$t('收起阅读器')" :title="minimized?$t('展开'):$t('收起')" @click="minimize"><Minimize2 :size="16"/></button>
      <button v-if="!minimized" :aria-label="maximized?$t('还原阅读窗口'):$t('最大化阅读窗口')" :title="$t('最大化 / 还原')" @click="maximized=!maximized"><Maximize :size="16"/></button>
      <button :aria-label="$t('关闭阅读器')" :title="$t('关闭阅读器')" @click="close"><X :size="20"/></button>
    </header>
    <header class="reader-tools">
      <select v-if="item.type==='comic'" :value="chapter" :aria-label="$t('阅读章节')" @change="changeChapter"><option v-for="c in validChapters" :key="c.id" :value="c.id">{{ c.title }}</option></select>
      <div v-if="item.type==='comic' && validChapters.length > 1" class="reader-chapter-step" role="group" :aria-label="$t('切换章节')">
        <button type="button" :aria-label="$t('上一话')" :title="$t('上一话（[）')" :disabled="!hasPrevChapter" @click="stepChapter(-1)"><ChevronLeft :size="16"/></button>
        <button type="button" :aria-label="$t('下一话')" :title="$t('下一话（]）')" :disabled="!hasNextChapter" @click="stepChapter(1)"><ChevronRight :size="16"/></button>
      </div>
      <div v-if="item.type==='comic'" class="reader-modes" role="group" :aria-label="$t('阅读模式')">
        <button :aria-label="$t('单页阅读')" :title="$t('单页')" :aria-pressed="prefs.mode==='single'" @click="prefs.mode='single';changePrefs()"><RectangleVertical :size="17" /><span>{{ $t("单页") }}</span></button>
        <button :aria-label="$t('双页阅读')" :title="$t('双页')" :aria-pressed="prefs.mode==='double'" @click="prefs.mode='double';changePrefs()"><Columns2 :size="17" /><span>{{ $t("双页") }}</span></button>
        <button :aria-label="$t('连续阅读')" :title="$t('纵向连续')" :aria-pressed="prefs.mode==='scroll'" @click="prefs.mode='scroll';changePrefs()"><Rows3 :size="17" /><span>{{ $t("连续") }}</span></button>
      </div>
      <div class="reader-zoom"><button :aria-label="$t('缩小图片')" :title="$t('缩小')" :disabled="prefs.zoom<=0.25" @click="zoom(prefs.zoom-0.25)"><ZoomOut :size="18" /></button><output :aria-label="$t('缩放比例')">{{ Math.round(prefs.zoom*100) }}%</output><button :aria-label="$t('放大图片')" :title="$t('放大')" :disabled="prefs.zoom>=4" @click="zoom(prefs.zoom+0.25)"><ZoomIn :size="18" /></button><button :aria-label="$t('重置缩放')" :title="$t('重置缩放与位置')" @click="resetZoom"><RotateCcw :size="17" /></button></div>
      <button v-if="prefs.mode!=='scroll'" :aria-label="$t('旋转图片')" :title="$t('旋转图片')" @click="rotation=(rotation+90)%360"><RotateCw :size="18" /></button>
      <button :aria-label="currentBookmark?$t('移除当前书签'):$t('添加书签')" :title="currentBookmark?$t('移除当前书签'):$t('添加书签')" :aria-pressed="!!currentBookmark" :disabled="busy" @click="toggleBookmark"><Bookmark :size="18" /></button>
      <button :aria-label="$t('书签列表')" :title="$t('书签列表')" :aria-pressed="panel==='bookmarks'" @click="panel=panel==='bookmarks'?'':'bookmarks'"><BookMarked :size="18" /></button>
      <button v-if="item.type==='comic'" :aria-label="read?$t('标记为未读'):$t('标记为已读')" :title="read?$t('标记为未读'):$t('标记为已读')" :aria-pressed="read" @click="toggleRead"><Check :size="18" /></button>
      <button :aria-label="$t('阅读设置')" :title="$t('阅读设置')" :aria-pressed="panel==='settings'" @click="panel=panel==='settings'?'':'settings'"><Settings2 :size="18" /></button>
      <button :aria-label="$t('全屏阅读')" :title="$t('全屏阅读')" @click="fullscreen"><Maximize :size="19" /></button>
    </header>
    <p v-if="error" class="reader-error" role="alert">{{ $systemMessage(error) }}</p>
    <div class="reader-body">
      <div ref="viewport" class="reader-viewport" :class="['reader-'+prefs.mode,'reader-fit-'+prefs.fit, { 'reader-viewport--loading': !ready }]" @scroll.passive="scroll" @wheel="wheel" @pointerdown="dragStart" @pointermove="dragMove" @pointerup="dragEnd" @pointercancel="drag=undefined;pointerDownAt=undefined" @lostpointercapture="drag=undefined" @dblclick="toggleDoubleClickZoom">
        <div v-if="prefs.mode==='scroll'" class="reader-strip" :style="{width:stripWidth+'px'}">
          <div :style="{height:starts[first]+'px'}" />
          <div v-for="(p,i) in strip" :key="p.id" class="reader-strip-page" :style="{height:sizes[first+i]+'px',width:stripWidths[first+i]+'px'}"><img v-if="!failed.has(p.id)" :src="imageSource(p.id)" :alt="$t('第 {p0} 页', {p0: p.ordinal+1})" draggable="false" @load="loaded($event,p.id)" @error="failed.add(p.id)" /><div v-else class="reader-missing"><span>{{ $t("第 {p0} 页无法读取", {p0: (p.ordinal+1)}) }}</span><button type="button" @pointerdown.stop @click.stop="retryPage(p.id)">{{ $t("重试") }}</button></div></div>
          <div :style="{height:(starts[pages.length]-starts[last])+'px'}" />
        </div>
        <div v-else ref="canvas" class="reader-spread" :class="{rtl:prefs.direction==='rtl'}" :style="{width:layout.width+'px',height:layout.height+'px',marginLeft:-layout.width/2+'px',marginTop:-layout.height/2+'px'}" @panzoomchange="panChanged">
          <div v-for="(p,i) in spread" :key="p.id" class="reader-sheet" :style="{width:layout.sheets[i].width+'px',height:layout.sheets[i].height+'px'}"><img v-if="!failed.has(p.id)" :src="imageSource(p.id)" :alt="$t('第 {p0} 页', {p0: p.ordinal+1})" draggable="false" :style="{width:layout.sheets[i].imageWidth+'px',height:layout.sheets[i].imageHeight+'px',transform:`rotate(${rotation}deg)`}" @load="loaded($event,p.id)" @error="failed.add(p.id)" /><div v-else class="reader-missing"><span>{{ $t("这一页无法读取") }}</span><button type="button" @pointerdown.stop @click.stop="retryPage(p.id)">{{ $t("重试") }}</button></div></div>
        </div>
        <button v-if="prefs.mode!=='scroll'" type="button" class="reader-edge reader-edge-left" :disabled="prefs.direction==='rtl' ? !canStepNext : !canStepPrev" :title="prefs.direction==='rtl'?$t('下一页'):$t('上一页')" @click.stop="step(prefs.direction==='rtl' ? 1 : -1)"><ChevronLeft :size="22"/></button>
        <button v-if="prefs.mode!=='scroll'" type="button" class="reader-edge reader-edge-right" :disabled="prefs.direction==='rtl' ? !canStepPrev : !canStepNext" :title="prefs.direction==='rtl'?$t('上一页'):$t('下一页')" @click.stop="step(prefs.direction==='rtl' ? -1 : 1)"><ChevronRight :size="22"/></button>
      </div>
      <aside v-if="panel" class="reader-panel" :aria-label="panel==='settings'?$t('作品阅读设置'):$t('作品书签')">
        <header><h2>{{ panel==='settings'?$t('阅读设置'):$t('书签') }}</h2><button :aria-label="$t('关闭阅读面板')" :title="$t('关闭面板')" @click="panel=''"><X :size="17" /></button></header>
        <template v-if="panel==='settings'">
          <p class="reader-scope">{{ customized?$t('此作品设置'):$t('全局默认') }}</p>
          <label>{{ $t("图片缩放") }}<select v-model="prefs.fit" :aria-label="$t('图片缩放')" @change="changePrefs"><option value="screen">{{ $t("适屏") }}</option><option value="width">{{ $t("适宽") }}</option><option value="original">{{ $t("原始尺寸") }}</option></select></label>
          <label>{{ $t("栏位布局") }}<select v-model="barLayout" :aria-label="$t('栏位布局')"><option value="sides">{{ $t("两侧竖栏（省纵向空间）") }}</option><option value="bars">{{ $t("上下横栏（底部宽进度条）") }}</option></select></label>
          <template v-if="item.type==='comic'"><label>{{ $t("阅读方向") }}<select v-model="prefs.direction" :aria-label="$t('阅读方向')" @change="changePrefs"><option value="ltr">{{ $t("从左到右") }}</option><option value="rtl">{{ $t("从右到左") }}</option></select></label><label class="reader-check"><input v-model="prefs.coverSingle" type="checkbox" @change="changePrefs" />{{ $t("封面独立成页") }}</label></template>
          <div class="reader-defaults"><button :disabled="busy" @click="defaults(false)"><Save :size="16" />{{ $t("设为全局默认") }}</button><button :disabled="busy||!customized" @click="defaults(true)"><RotateCcw :size="16" />{{ $t("使用全局默认") }}</button></div>
          <div class="reader-help"><h3>{{ $t("操作提示") }}</h3><p>{{ $t("点击画布左/右侧或方向键翻页，双击切换 200% 缩放") }}</p><p>{{ $t("适屏时滚轮翻页，放大后滚轮移动图片") }}</p><p>{{ $t("连续模式：滚轮、空格 / Page Down 向下阅读") }}</p><p>{{ $t("[ / ] 切换上下话 · Ctrl + 滚轮缩放 · F 全屏") }}</p><p>{{ $t("Home / End 首末页 · Esc 返回") }}</p></div>
        </template>
        <template v-else><p v-if="!bookmarks.length" class="reader-scope">{{ $t("暂无书签") }}</p><div v-for="b in bookmarks" :key="b.id" class="reader-bookmark"><button :aria-label="$t('跳转到第 {p0} 页', {p0: b.ordinal+1})" :disabled="b.missing" @click="jumpBookmark(b)"><Bookmark :size="16" />{{ $t("第 {p0} 页{p1}", {p0: (b.ordinal+1), p1: (b.missing?$t(' · 缺失'):'')}) }}</button><input :value="b.label" :aria-label="$t('书签名称')" :placeholder="$t('书签名称')" maxlength="200" :disabled="busy" @change="renameBookmark(b,$event)" /><button :aria-label="$t('删除第 {p0} 页书签', {p0: b.ordinal+1})" :title="$t('删除书签')" :disabled="busy" @click="removeBookmark(b)"><Trash2 :size="16" /></button></div></template>
      </aside>
    </div>
    <footer class="reader-bottom">
      <template v-if="barLayout==='bars' && prefs.direction==='rtl'">
        <button :aria-label="$t('后一页')" :title="$t('后一页')" :disabled="!canStepNext" @click="step(1)"><ArrowLeft :size="18" /></button>
        <span>{{ index+1 }} / {{ pages.length }} {{ item.type==='comic' ? $t('页') : $t('张') }}</span>
        <input type="range" class="reader-progress-slider" :aria-label="$t('阅读进度')" :min="0" :max="Math.max(0,pages.length-1)" :value="pendingIndex >= 0 ? pendingIndex : index" dir="rtl" @input="go(Number(($event.target as HTMLInputElement).value))" />
        <button :aria-label="$t('前一页')" :title="$t('前一页')" :disabled="!canStepPrev" @click="step(-1)"><ArrowRight :size="18" /></button>
      </template>
      <template v-else>
        <button :aria-label="$t('前一页')" :title="$t('前一页')" :disabled="!canStepPrev" @click="step(-1)"><ArrowRight v-if="prefs.direction==='rtl'" :size="18"/><ArrowLeft v-else :size="18" /></button>
        <span>{{ index+1 }} / {{ pages.length }} {{ item.type==='comic' ? $t('页') : $t('张') }}</span>
        <input type="range" class="reader-progress-slider" :aria-label="$t('阅读进度')" :min="0" :max="Math.max(0,pages.length-1)" :value="pendingIndex >= 0 ? pendingIndex : index" :dir="barLayout==='bars' ? prefs.direction : 'ltr'" @input="go(Number(($event.target as HTMLInputElement).value))" />
        <button :aria-label="$t('后一页')" :title="$t('后一页')" :disabled="!canStepNext" @click="step(1)"><ArrowLeft v-if="prefs.direction==='rtl'" :size="18"/><ArrowRight v-else :size="18" /></button>
      </template>
      <div v-if="item.type==='comic' && (prevSibling || nextSibling)" class="reader-sibling-nav">
        <button v-if="prevSibling" type="button" class="reader-vol-btn" :title="$t('上一册：') + prevSibling.name" @click="goSibling(-1)">{{ $t("上一册") }}</button>
        <button v-if="nextSibling" type="button" class="reader-vol-btn" :class="{ 'reader-vol-next': atEnd }" :title="$t('下一册：') + nextSibling.name" @click="goSibling(1)">{{ $t("下一册") }}</button>
      </div>
      <form class="reader-jump" novalidate @submit.prevent="jump"><label>{{ $t("跳至") }}<input v-model="jumpPage" type="number" min="1" :max="pages.length" step="1" :aria-label="$t('跳转页码')" /></label><button type="submit" :title="$t('跳转到指定页')" :aria-label="$t('跳转到指定页')">{{ item.type==='comic' ? $t('页') : $t('张') }}</button></form>
      <ImagePageMetadata :page-id="page?.id || ''" />
    </footer>
  </section></Teleport>
</template>

<style scoped>
.image-reader{position:fixed;inset:70px 24px auto auto;width:min(78vw,1120px);height:min(82vh,900px);min-width:min(640px,96vw);min-height:380px;max-width:100vw;max-height:calc(100vh - 40px);resize:both;overflow:hidden;display:grid;grid-template:34px minmax(0,1fr) / 100px minmax(0,1fr) 92px;background:#141416;color:#e4e4e7;color-scheme:dark;border:1px solid #55555c;border-radius:10px;box-shadow:0 16px 60px #0008;z-index:180;font-size:12px;outline:none}
.image-reader.layout-bars{grid-template:34px auto minmax(0,1fr) auto / minmax(0,1fr)}
.image-reader.maximized{inset:0!important;width:100%!important;height:100vh!important;max-height:none;border-radius:0;resize:none}
.image-reader:fullscreen{inset:0!important;width:100%!important;height:100%!important;max-height:none;border-radius:0;resize:none}
.image-reader option{color:#e4e4e7;background:#2c2c30}
.reader-title{grid-column:1 / -1;display:flex;gap:8px;align-items:center;padding:0 5px 0 12px;background:#29292e;cursor:move;touch-action:none;min-width:0;user-select:none}
.reader-title strong{flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-weight:500}
.reader-title strong.reader-title-expand{cursor:pointer}
.reader-title span{font-size:10px;color:#a1a1ac}
.reader-title button{height:28px;width:30px}
.image-reader select,.image-reader input:not([type=range]):not([type=checkbox]){color:#e4e4e7;background:#2c2c30;border:1px solid #4b4b51;border-radius:5px;padding:7px;font-size:12px;min-width:0}
.image-reader button{display:inline-flex;flex-shrink:0;align-items:center;justify-content:center;color:inherit;width:32px;height:32px;padding:6px;border-radius:5px;cursor:pointer;gap:7px}
.image-reader button:hover{background:#39393f}
.image-reader button[aria-pressed=true]{background:color-mix(in srgb,var(--accent) 42%,#222225);color:#f4f4f6}
.image-reader :focus-visible{outline:2px solid var(--accent-ink,var(--accent));outline-offset:1px}
.image-reader button:disabled{opacity:.35;cursor:default}

.reader-tools{grid-column:1;grid-row:2;display:flex;flex-direction:column;flex-wrap:nowrap;overflow-y:auto;overflow-x:hidden;gap:8px;padding:12px 6px;min-height:0;background:#222225;border-right:1px solid #37373b;align-items:center}
.reader-tools select{width:86px;min-width:0;font-size:11px;padding:5px}
.reader-chapter-step{display:grid;grid-template-columns:32px 32px;gap:3px;justify-content:center}
.reader-modes{display:flex;flex-direction:column;width:86px;flex-shrink:0;border:1px solid #48484e;border-radius:6px}
.reader-modes button{width:100%;padding:6px 9px;gap:5px}
.reader-modes span{font-size:12px}
.reader-zoom{display:grid;grid-template-columns:32px 32px;gap:3px;justify-content:center;padding:3px 0}
.reader-zoom output{grid-column:1 / -1;grid-row:1;width:auto;text-align:center;font-variant-numeric:tabular-nums}
.reader-zoom button:last-child{grid-column:1 / -1;justify-self:center}

.layout-bars .reader-tools{grid-column:1 / -1;grid-row:2;flex-direction:row;flex-wrap:wrap;border-right:0;border-bottom:1px solid #37373b;padding:6px 12px}
.layout-bars .reader-tools select{width:140px}
.layout-bars .reader-modes{flex-direction:row;width:auto}
.layout-bars .reader-modes button{width:auto}
.layout-bars .reader-zoom{display:flex;align-items:center;padding-inline:6px;border-inline:1px solid #414147}
.layout-bars .reader-zoom output{width:44px}

.reader-body{grid-column:2;grid-row:2;display:flex;flex:1;min-height:0;min-width:0;overflow:hidden}
.layout-bars .reader-body{grid-column:1 / -1;grid-row:3}
.reader-viewport{flex:1;min-width:0;overflow:hidden;position:relative;overscroll-behavior:contain;transition:opacity 110ms ease}
.reader-viewport--loading{opacity:0}
.reader-spread{position:absolute;left:50%;top:50%;display:flex;align-items:center;justify-content:center;gap:8px}
.reader-spread.rtl{flex-direction:row-reverse}
.reader-sheet{display:flex;align-items:center;justify-content:center;flex:none;position:relative}
.reader-sheet img{display:block;max-width:none;flex:none;user-select:none}
.reader-viewport.reader-scroll{overflow:auto;cursor:grab;touch-action:pan-y}
.reader-strip{margin:0 auto}
.reader-strip-page{margin:0 auto 12px;position:relative}
.reader-strip-page img{width:100%;height:100%;object-fit:contain;display:block;user-select:none}
.reader-missing button{width:auto;padding:6px 16px;border:1px solid currentColor;border-radius:var(--radius-btn)}
.reader-missing{display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;text-align:center;color:#bbb;height:100%;width:100%;padding:24px;line-height:1.8}
.reader-viewport .reader-edge{position:absolute;top:50%;transform:translateY(-50%);width:40px;height:76px;z-index:2;background:#222225d9;border:1px solid #505059;color:#fff;opacity:0;transition:opacity .15s;touch-action:manipulation}
.reader-edge-left{left:12px}
.reader-edge-right{right:12px}
.reader-viewport:hover .reader-edge:not(:disabled),.reader-viewport .reader-edge:focus-visible{opacity:.9}

.reader-bottom{grid-column:3;grid-row:2;display:flex;flex-direction:column;flex-wrap:nowrap;align-items:center;justify-content:center;gap:12px;padding:12px 5px;min-height:0;overflow-y:auto;overflow-x:hidden;background:#222225;border-left:1px solid #37373b}
.reader-bottom span{min-width:0;font-size:11px;white-space:nowrap;text-align:center;font-variant-numeric:tabular-nums}
.reader-progress-slider{writing-mode:vertical-lr;direction:ltr;height:165px;width:26px;flex:none;accent-color:var(--accent-ink,var(--accent));cursor:pointer}
.layout-bars .reader-bottom{grid-column:1 / -1;grid-row:4;flex-direction:row;flex-wrap:wrap;border-left:0;border-top:1px solid #37373b;padding:8px 14px;gap:12px}
.layout-bars .reader-progress-slider{writing-mode:horizontal-tb;height:26px;flex:1;width:auto;min-width:120px;max-width:720px}
.reader-sibling-nav{display:flex;flex-direction:column;gap:4px;width:100%;align-items:center}
.layout-bars .reader-sibling-nav{flex-direction:row;width:auto}
.image-reader .reader-vol-btn{width:auto;height:26px;padding:0 8px;font-size:11px;border:1px solid #48484e}
.image-reader .reader-vol-next{background:color-mix(in srgb,var(--accent) 42%,#222225);color:#f4f4f6;border-color:color-mix(in srgb,var(--accent) 65%,#48484e)}
.reader-jump,.reader-jump label{display:flex;flex-direction:column;align-items:center;gap:5px;white-space:nowrap;color:#b9b9c8}
.layout-bars .reader-jump,.layout-bars .reader-jump label{flex-direction:row;gap:6px}
.reader-jump input{width:58px;text-align:center;font-variant-numeric:tabular-nums;padding:5px!important}
.reader-jump button{width:28px}
.reader-bottom :deep(.page-metadata){flex:none;min-width:0;width:80px;font-size:10px}
.layout-bars .reader-bottom :deep(.page-metadata){width:auto}

.reader-error{position:absolute;left:108px;right:100px;top:36px;z-index:5;margin:0;background:#582e33;color:#ffdad9;padding:8px 16px;border-radius:6px;font-size:11px;max-height:70px;overflow:auto;overflow-wrap:anywhere}
.reader-panel{flex:0 0 210px;width:210px;overflow:auto;background:#222225;border-left:1px solid #414147;padding:10px}
.reader-panel header{display:flex;align-items:center;justify-content:space-between}
.reader-panel h2{font-size:15px;font-weight:600;margin:0}
.reader-panel label{display:flex;flex-direction:column;gap:8px;margin-top:20px}
.reader-panel .reader-check{flex-direction:row;align-items:center}
.reader-check input{accent-color:var(--accent-ink,var(--accent))}
.reader-scope{color:#b1b1bb;font-size:12px;margin:14px 0}
.reader-defaults{display:flex;flex-direction:column;gap:10px;margin-top:24px;padding-top:16px;border-top:1px solid #414147}
.reader-defaults button{width:100%;justify-content:flex-start}
.reader-bookmark{display:grid;grid-template-columns:1fr 32px;gap:4px;border-bottom:1px solid #414147;padding:12px 0}
.reader-bookmark>button:first-child{grid-column:1 / -1;width:100%;justify-content:flex-start}
.reader-bookmark input{width:100%}
.reader-help{margin-top:24px;padding-top:16px;border-top:1px solid #414147;color:#b9b9c8;line-height:1.8}
.reader-help h3{font-size:12px;color:#e4e4e7;margin:0 0 8px;font-weight:500}
.reader-help p{margin:6px 0}
.image-reader.minimized{inset:auto var(--dock-right,24px) var(--dock-bottom,20px) auto!important;z-index:80;width:300px!important;height:34px!important;min-height:0;min-width:0;resize:none;display:block}
.minimized>:not(.reader-title){display:none}
.minimized .reader-title{height:32px;cursor:default}
.minimized .reader-title>svg{display:none}
@media(max-height:650px){.reader-tools{gap:3px;padding-block:5px}.reader-bottom{gap:8px}.reader-progress-slider{height:110px}}
</style>
