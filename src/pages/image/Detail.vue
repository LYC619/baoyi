<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  ArrowLeft,
  BookOpen,
  Heart,
  RefreshCw,
  FolderOpen,
  FolderInput,
  FolderSearch,
  Trash2,
  Images,
  Pencil,
  Check
} from 'lucide-vue-next'
import { useImageStore } from '@/stores/image'
import { useSettingsStore } from '@/stores/settings'
import ImagePhotoInfo from '@/components/image/ImagePhotoInfo.vue'
import DetailTabs from '@/components/ui/DetailTabs.vue'
import TagEditor from '@/components/ui/TagEditor.vue'
import BaseDialog from '@/components/ui/BaseDialog.vue'
import ImageCover from '@/components/image/ImageCover.vue'
import ImageRemovalDialog from '@/components/image/ImageRemovalDialog.vue'
import { useImageReader } from '@/composables/useImageReader'
import { useComicIngest } from '@/composables/useComicIngest'
import ImageIntegrityPanel from '@/components/image/ImageIntegrityPanel.vue'
import ImageUpdatePanel from '@/components/image/ImageUpdatePanel.vue'
import ResourceBacklinksPanel from '@/components/workspace/ResourceBacklinksPanel.vue'
import '@/components/image/image.css'
import type { ImageItem, ImagePage, ImagePatch } from '@/types/image'

const props = defineProps<{ id: string }>()
const route = useRoute()
const router = useRouter()
const store = useImageStore()
const settings = useSettingsStore()
const toastApi = useToast()

const picaUpdatePanel = ref<InstanceType<typeof ImageUpdatePanel> | null>(null)
const titleInput = ref<HTMLInputElement | null>(null)
const removing = ref(false)

async function checkPicaUpdates() {
  activeTab.value = 'files'
  await nextTick()
  void picaUpdatePanel.value?.check()
}

const item = ref<ImageItem | null>(null)
const pages = ref<ImagePage[]>([])
const error = ref('')
const busy = ref(false)
const limit = ref(120)
const tagList = ref<string[]>([])
const imageTagSuggestions = computed(() => [...new Set(store.items.flatMap(i => i.tags || []))])
const choosingCover = ref(false)
const coverLimit = ref(120)
const detailTabs = [
  { id: 'pages', get label() { return tr('内容预览') } },
  { id: 'info', get label() { return tr('资料信息') } },
  { id: 'files', get label() { return tr('文件管理') } }
]
const activeTab = ref('pages')
watch(
  () => route.query.tab,
  tab => {
    activeTab.value = detailTabs.some(t => t.id === tab) ? String(tab) : 'pages'
  },
  { immediate: true }
)
watch(activeTab, tab => {
  if (route.query.tab !== tab) void router.replace({ query: { ...route.query, tab } })
})

async function choosePage(id: string) {
  if (choosingCover.value) {
    if (await patch({ coverPageId: id })) {
      choosingCover.value = false
      toastApi.success(tr('已更新封面'))
    }
  } else {
    read(id)
  }
}

const selectedChapter = ref<string | null>(null)
const reader = useImageReader()
const comicIngest = useComicIngest()
const siblings = computed<ImageItem[]>(() => {
  const cur = item.value
  if (!cur) return []
  if (cur.type === 'comic') {
    if (!cur.collectionId) return []
    const col = (store.collections || []).find(c => c.id === cur.collectionId)
    return col ? col.members.map(id => (store.items || []).find(i => i.id === id)).filter((x): x is ImageItem => !!x) : []
  }
  return (store.items || []).filter(i => i.type === cur.type)
})

function goBack() {
  if (item.value && store.query && store.query.type !== item.value.type) {
    store.query = { type: item.value.type, sort: 'updated' }
  }
  void router.push('/image')
}

const previewPages = computed(() =>
  item.value?.type === 'comic' && selectedChapter.value
    ? pages.value.filter(p => p.chapterId === selectedChapter.value)
    : pages.value
)
const shown = computed(() => previewPages.value.slice(0, limit.value))
const previewChapter = computed(() => item.value?.chapters.find(c => c.id === selectedChapter.value))
function selectChapter(id: string) {
  selectedChapter.value = id
  limit.value = 120
}

const status = ref<'loading' | 'ready' | 'missing' | 'error'>('loading')
const lifetime = new AbortController()
const readImage = latestOnly(async () => {
  const nextItem = await window.baoyi.image.get(props.id)
  const nextPages = nextItem ? await window.baoyi.image.pages(props.id) : []
  await store.refresh()
  return { nextItem, nextPages }
})
const currentReady = computed(() => status.value === 'ready' && !!item.value)
const canRecover = computed(() => !busy.value && (currentReady.value || status.value === 'error'))
const titleDraft = ref('')
const descDraft = ref('')
watch(
  () => item.value?.name,
  val => {
    titleDraft.value = val ?? ''
  },
  { immediate: true }
)
watch(
  () => item.value?.description,
  val => {
    descDraft.value = val ?? ''
  },
  { immediate: true }
)
async function commitDescription() {
  if (!item.value) return
  if (descDraft.value === (item.value.description ?? '')) return
  const ok = await patch({ description: descDraft.value })
  if (!ok && item.value) descDraft.value = item.value.description ?? ''
}

async function commitTitle() {
  if (!item.value) return
  const next = titleDraft.value.trim()
  if (!next || next === item.value.name) {
    titleDraft.value = item.value.name
    return
  }
  const ok = await patch({ name: next })
  if (!ok && item.value) titleDraft.value = item.value.name
}

function cancelTitle() {
  titleDraft.value = item.value?.name || ''
  titleInput.value?.blur()
}

async function setCoverPage(pageId: string) {
  if (await patch({ coverPageId: pageId })) {
    toastApi.success(tr('已更新封面'))
  }
}

function owner() {
  return { id: props.id, current: () => !lifetime.signal.aborted }
}

async function load(autoRead = false, refresh = false) {
  if (!refresh) status.value = 'loading'
  error.value = ''
  try {
    const result = await readImage()
    if (result === STALE || lifetime.signal.aborted) return
    const { nextItem, nextPages } = result
    item.value = nextItem
    pages.value = nextPages
    status.value = nextItem ? 'ready' : 'missing'
    if (selectedChapter.value === null || (selectedChapter.value && !nextItem?.chapters.some(c => c.id === selectedChapter.value))) {
      selectedChapter.value = nextItem?.progress?.chapterId || nextItem?.chapters[0]?.id || ''
    }
    tagList.value = [...(nextItem?.tags || [])]
    if (autoRead && currentReady.value) read()
  } catch (cause) {
    if (lifetime.signal.aborted) return
    item.value = null
    pages.value = []
    status.value = 'error'
    error.value = errorMessage(cause)
  }
}

let patchQueue: Promise<unknown> = Promise.resolve()
function patch(value: ImagePatch): Promise<boolean> {
  if (!currentReady.value) return Promise.resolve(false)
  const target = owner()
  const run = patchQueue
    .catch(() => { /* 上一次失败已提示 */ })
    .then(async () => {
      if (!target.current() || !currentReady.value) return false
      busy.value = true
      error.value = ''
      try {
        const updated = await window.baoyi.image.update(target.id, value)
        if (!target.current()) return false
        await store.refresh()
        if (!target.current()) return false
        item.value = updated
        tagList.value = [...(updated?.tags || [])]
        status.value = updated ? 'ready' : 'missing'
        return true
      } catch (cause) {
        if (target.current()) {
          error.value = errorMessage(cause)
          toastApi.error(error.value)
        }
        return false
      } finally {
        if (target.current()) busy.value = false
      }
    })
  patchQueue = run
  return run
}

async function commitTags(next: string[]) {
  tagList.value = next
  const ok = await patch({ tags: next })
  if (!ok && item.value) tagList.value = [...(item.value.tags || [])]
}

function focusTitle() {
  titleInput.value?.focus()
  titleInput.value?.select()
}

function read(id = '') {
  if (currentReady.value && item.value) reader.open(item.value, pages.value, id, siblings.value)
}

watch(reader.session, value => {
  if (!value && !lifetime.signal.aborted) void load(false, true)
})

async function rescan(relocate = false) {
  if (!canRecover.value) return
  const target = owner()
  busy.value = true
  error.value = ''
  try {
    if (relocate) {
      const relocated = await window.baoyi.image.relocate(target.id)
      if (!relocated) return
    } else {
      await window.baoyi.image.rescan(target.id)
    }
    if (target.current()) {
      await load()
      toastApi.success(relocate ? tr('已更新作品目录位置') : tr('已完成重新扫描'))
    }
  } catch (cause) {
    if (target.current()) {
      error.value = errorMessage(cause)
      toastApi.error(error.value)
    }
  } finally {
    if (target.current()) busy.value = false
  }
}

async function onRemoved() {
  busy.value = true
  await store.refresh()
  if (item.value && store.query && store.query.type !== item.value.type) {
    store.query = { type: item.value.type, sort: 'updated' }
  }
  void router.replace('/image')
}

async function move() {
  if (!currentReady.value || busy.value) return
  const target = owner()
  busy.value = true
  error.value = ''
  try {
    const result = await window.baoyi.image.move([target.id], false)
    if (!target.current()) return
    if (result) {
      await load()
      if (result.warnings.length) {
        error.value = result.warnings.join('\n')
        toastApi.toast(result.warnings[0])
      } else if (result.moved > 0) {
        toastApi.success(tr('已完成整理与移动'))
      }
    }
  } catch (cause) {
    if (target.current()) {
      error.value = errorMessage(cause)
      toastApi.error(error.value)
    }
  } finally {
    if (target.current()) busy.value = false
  }
}

async function reveal() {
  if (!currentReady.value || busy.value) return
  const target = owner()
  try {
    const opened = await window.baoyi.image.reveal(target.id)
    if (target.current() && !opened) {
      error.value = tr('找不到这个作品的目录，可能已被移动、删除，或所属分类已隐藏')
      toastApi.error(error.value)
    }
  } catch (cause) {
    if (target.current()) {
      error.value = errorMessage(cause)
      toastApi.error(error.value)
    }
  }
}

onMounted(() => {
  void load(route.query.read === '1')
})
onUnmounted(() => lifetime.abort())
</script>

<template>
  <main class="im-page image-detail">
    <header class="detail-toolbar">
      <div class="detail-toolbar__left">
        <button class="im-button" @click="goBack">
          <ArrowLeft :size="16" />{{ item?.type !== 'comic' ? $t('返回相册') : $t('返回书架') }}
        </button>
        <button
          v-if="item?.type === 'comic' && item.source === 'jm' && item.sourceId && comicIngest.visible.value"
          class="im-button"
          :disabled="busy || !currentReady"
          :title="$t('从 JM 检查新章节或补齐缺失章节')"
          @click="comicIngest.show(item.sourceId)"
        >
          <RefreshCw :size="15" />{{ $t('检查更新 / 补章') }}
        </button>
        <button
          v-if="item?.type === 'comic' && item.source === 'pica' && !settings.settings.hide_hentai"
          class="im-button"
          :disabled="busy || !currentReady"
          :title="$t('从哔咔检查新章节或补齐缺失章节')"
          @click="checkPicaUpdates"
        >
          <RefreshCw :size="15" />{{ $t('检查更新 / 补章') }}
        </button>
      </div>
      <div class="detail-toolbar__right">
        <button
          class="im-button im-primary"
          :disabled="busy || !currentReady || !pages.length"
          @click="read()"
        >
          <BookOpen :size="16" />{{ item?.type !== 'comic' ? $t('浏览照片') : item?.progress ? $t('继续阅读') : $t('开始阅读') }}
        </button>
        <span class="detail-toolbar__sep" aria-hidden="true" />
        <button
          class="im-icon"
          :disabled="busy || !currentReady"
          :title="$t('打开所在文件夹')"
          :aria-label="$t('打开所在文件夹')"
          @click="reveal"
        >
          <FolderOpen :size="17" />
        </button>
        <button
          class="im-icon"
          :disabled="busy || !currentReady"
          :title="$t('整理和移动')"
          :aria-label="$t('整理和移动')"
          @click="move"
        >
          <FolderInput :size="17" />
        </button>
        <button
          class="im-icon"
          :disabled="!canRecover"
          :title="$t('重新扫描目录')"
          :aria-label="$t('重新扫描')"
          @click="rescan()"
        >
          <RefreshCw :size="16" />
        </button>
        <button
          class="im-icon"
          :disabled="!canRecover"
          :title="$t('重新定位目录或归档包')"
          :aria-label="$t('重新定位')"
          @click="rescan(true)"
        >
          <FolderSearch :size="17" />
        </button>
        <button
          class="im-icon detail-toolbar__trash"
          :disabled="busy || !currentReady"
          :title="$t('移除或删除（可选仅删记录或同时移入回收站）')"
          :aria-label="$t('移除或删除')"
          @click="removing = true"
        >
          <Trash2 :size="17" />
        </button>
      </div>
    </header>

    <p v-if="error" role="alert" class="im-error">{{ $systemMessage(error) }}</p>
    <div v-if="status === 'loading'" class="im-empty" role="status">
      <Images :size="40" />
      <h2>{{ $t('正在读取资源…') }}</h2>
    </div>
    <div v-else-if="status === 'error'" class="im-empty">
      <h2>{{ $t('读取失败') }}</h2>
      <button class="im-button" @click="load()">{{ $t('重试') }}</button>
    </div>
    <div v-else-if="status === 'missing'" class="im-empty">
      <Images :size="40" />
      <h2>{{ $t('资源不可用') }}</h2>
      <p>{{ $t('资源可能已移除，或所属类型已隐藏。') }}</p>
    </div>

    <template v-else-if="item">
      <section class="detail-info">
        <button
          class="detail-cover-button"
          :class="{ photo: item.type !== 'comic' }"
          :disabled="busy || !currentReady || !pages.length"
          :aria-label="$t('选择或替换封面')"
          :title="$t('选择或替换封面')"
          @click="coverLimit = 120; choosingCover = true"
        >
          <ImageCover :page-id="item.coverPageId" :name="item.name" :photo="item.type !== 'comic'" />
          <span>{{ $t('更换封面') }}</span>
        </button>
        <div class="detail-fields">
          <div class="detail-title-row">
            <input
              ref="titleInput"
              v-model="titleDraft"
              class="detail-title"
              :disabled="busy || !currentReady"
              :aria-label="$t('图片资源名称')"
              @blur="commitTitle"
              @keydown.enter.prevent="titleInput?.blur()"
              @keydown.escape.prevent="cancelTitle"
            />
            <button
              type="button"
              class="im-icon detail-title-edit"
              :disabled="busy || !currentReady"
              :title="$t('编辑名称')"
              :aria-label="$t('编辑名称')"
              @click="focusTitle"
            >
              <Pencil :size="15" />
            </button>
          </div>
          <p class="detail-meta">
            {{ item.type === 'comic' ? $t('漫画') : item.type === 'misc' ? $t('杂图') : $t('照片') }}
            · {{ item.chapterCount ? item.chapterCount + $t(' 章 · ') : '' }}{{ item.pageCount }} {{ item.type === 'comic' ? $t('页') : $t('张') }}
            <span v-if="item.source">
              · {{ item.source === 'pica' ? $t('哔咔') : item.source === 'jm' ? (item.sourceId ? 'JM' + item.sourceId.replace(/^jm/i, '') : 'JM') : item.source }}
            </span>
          </p>
          <p v-if="item.authors?.length" class="detail-meta">{{ $t('作者：{p0}', { p0: item.authors.join('、') }) }}</p>
          <div class="detail-actions">
            <button
              class="im-button"
              :disabled="busy || !currentReady"
              :class="{ favorite: item.favorite }"
              @click="patch({ favorite: !item.favorite })"
            >
              <Heart :size="16" />{{ item.favorite ? $t('已收藏') : $t('收藏') }}
            </button>
            <div v-if="item.type === 'comic'" class="read-pills" role="group" :aria-label="$t('阅读状态')">
              <button
                type="button"
                class="read-pill"
                :class="{ active: !item.read }"
                :aria-pressed="!item.read"
                :disabled="busy || !currentReady"
                @click="item.read && patch({ read: false })"
              >
                {{ $t('未读 / 在读') }}
              </button>
              <button
                type="button"
                class="read-pill"
                :class="{ active: item.read }"
                :aria-pressed="item.read"
                :disabled="busy || !currentReady"
                @click="!item.read && patch({ read: true })"
              >
                <Check :size="13" />{{ $t('已读') }}
              </button>
            </div>
            <label class="detail-hero-cat">
              <span>{{ $t('分类') }}</span>
              <select
                :value="item.groupId || ''"
                :disabled="busy || !currentReady"
                :aria-label="$t('作品分类')"
                @change="patch({ groupId: ($event.target as HTMLSelectElement).value || null })"
              >
                <option value="">{{ $t('未分类') }}</option>
                <option
                  v-for="group in store.groups.filter(g => !g.hidden && g.type === item?.type)"
                  :key="group.id"
                  :value="group.id"
                >
                  {{ group.name }}
                </option>
              </select>
            </label>
            <span v-if="item.progress && item.type === 'comic'" class="detail-progress-note">
              {{ $t('读到第 {p0} 页', { p0: item.progress.ordinal + 1 }) }}
            </span>
          </div>
          <div class="detail-hero-tags">
            <TagEditor
              :model-value="tagList"
              compact
              :disabled="busy || !currentReady"
              :suggestions="imageTagSuggestions"
              :placeholder="$t('输入标签回车添加')"
              @update:model-value="commitTags"
            />
          </div>
          <textarea
            v-model="descDraft"
            class="detail-hero-desc"
            rows="2"
            :disabled="busy || !currentReady"
            :aria-label="$t('简介与备注')"
            :placeholder="$t('补充简介或个人备注（离开输入框自动保存）…')"
            @blur="commitDescription"
          />
          <p class="detail-path">{{ item.path }}</p>
        </div>
      </section>

      <DetailTabs v-model="activeTab" :tabs="detailTabs" prefix="image" :label="$t('图片详情')" />

      <div id="image-panel-files" v-show="activeTab === 'files'" role="tabpanel" aria-labelledby="image-tab-files">
        <div class="detail-utilities" :aria-label="$t('作品工具')">
          <ImageIntegrityPanel :key="item.id" :resource-id="item.id" compact @repaired="load(false, true)" />
          <ImageUpdatePanel
            ref="picaUpdatePanel"
            v-if="item.type === 'comic' && item.source === 'pica' && !settings.settings.hide_hentai"
            :key="'updates:' + item.id"
            :resource-id="item.id"
            compact
            @updated="load(false, true)"
          />
        </div>
      </div>

      <div id="image-panel-pages" v-show="activeTab === 'pages'" role="tabpanel" aria-labelledby="image-tab-pages">
        <section v-if="item.type === 'comic'" class="detail-chapters">
          <header>
            <h2>{{ $t('章节') }}<small>{{ $t('选择章节查看预览') }}</small></h2>
            <button class="im-button chapter-all" :aria-pressed="selectedChapter === ''" @click="selectChapter('')">
              {{ $t('全部页面') }}
            </button>
          </header>
          <div>
            <button
              v-for="c in item.chapters"
              :key="c.id"
              :class="{ current: c.id === selectedChapter }"
              :aria-pressed="c.id === selectedChapter"
              @click="selectChapter(c.id)"
            >
              <BookOpen :size="18" />
              <strong>
                {{ c.title }}<small v-if="c.id === item.progress?.chapterId">{{ $t('上次阅读') }}</small>
              </strong>
              <span>{{ c.pageCount ? c.pageCount + $t(' 页') : $t('页面缺失') }}</span>
            </button>
          </div>
        </section>
        <section class="detail-pages">
          <header>
            <h2>
              {{ item.type !== 'comic' ? $t('相册照片') : previewChapter ? previewChapter.title + $t(' · 预览') : $t('全部页面') }}
              <small>
                {{
                  $t('{p0} {p1} · {p2}，右键设为封面', {
                    p0: previewPages.length,
                    p1: item.type === 'comic' ? $t('页') : $t('张'),
                    p2: item.type !== 'comic' ? $t('点击浏览') : $t('点击阅读')
                  })
                }}
              </small>
            </h2>
            <button v-if="previewChapter" class="im-button" :disabled="!previewPages.length" @click="read(previewPages[0]?.id)">
              <BookOpen :size="16" />{{ $t('阅读本章') }}
            </button>
          </header>
          <p v-if="!previewPages.length" class="preview-empty">{{ $t('本章暂无本地页面，可通过文件检查查看缺失情况。') }}</p>
          <div>
            <button
              v-for="p in shown"
              :key="p.id"
              :aria-label="$t('打开第 {p0} 页', { p0: p.ordinal + 1 })"
              @click="read(p.id)"
              @contextmenu.prevent="setCoverPage(p.id)"
            >
              <ImageCover :page-id="p.id" :name="$t('第 {p0} 页', { p0: p.ordinal + 1 })" :photo="item.type !== 'comic'" />
              <span>{{ p.ordinal + 1 }}</span>
            </button>
          </div>
          <button v-if="limit < previewPages.length" class="im-button detail-more" @click="limit += 120">
            {{ $t('显示更多（{p0} / {p1}）', { p0: limit, p1: previewPages.length }) }}
          </button>
        </section>
      </div>

      <section id="image-panel-info" v-show="activeTab === 'info'" role="tabpanel" aria-labelledby="image-tab-info">
        <ImagePhotoInfo v-if="item.type !== 'comic'" :pages="pages" :cover="item.coverPageId" />
        <p v-else class="detail-path">
          {{
            $t('{p0} 章 · {p1} 页 · {p2}', {
              p0: item.chapterCount,
              p1: item.pageCount,
              p2: item.source === 'pica' ? $t('哔咔来源') : item.source === 'jm' ? $t('JM 来源') : $t('本地导入')
            })
          }}
        </p>
        <p class="detail-path">{{ item.path }}</p>
        <ResourceBacklinksPanel :resource-id="item.id" style="margin-top: 18px" />
      </section>

      <BaseDialog v-if="choosingCover" :title="$t('选择封面')" wide @close="choosingCover = false">
        <p class="detail-path">{{ $t('点击一张图片作为封面。关闭窗口不会更改当前封面。') }}</p>
        <p v-if="error" class="im-error" role="alert">{{ $systemMessage(error) }}</p>
        <div class="cover-picker">
          <button
            v-for="p in pages.slice(0, coverLimit)"
            :key="p.id"
            :aria-label="$t('设第 {p0} 页为封面', { p0: p.ordinal + 1 })"
            :aria-pressed="item.coverPageId === p.id"
            @click="choosePage(p.id)"
          >
            <ImageCover :page-id="p.id" :name="$t('第 {p0} 页', { p0: p.ordinal + 1 })" :photo="item.type !== 'comic'" />
            <span>{{ p.ordinal + 1 }}</span>
          </button>
        </div>
        <button v-if="coverLimit < pages.length" class="im-button" @click="coverLimit += 120">{{ $t('显示更多') }}</button>
      </BaseDialog>

      <ImageRemovalDialog
        v-if="removing"
        :ids="[item.id]"
        @close="removing = false"
        @busy="busy = $event"
        @changed="onRemoved"
      />
    </template>
  </main>
</template>

<style scoped>
.image-detail{overflow:auto;padding:0 32px 50px}
.detail-toolbar{position:sticky;top:0;z-index:8;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 0;margin-bottom:20px;border-bottom:1px solid var(--divider);background:color-mix(in srgb,var(--bg-main) 92%,transparent);backdrop-filter:blur(12px)}
.detail-toolbar__left,.detail-toolbar__right{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.detail-toolbar__sep{width:1px;height:18px;background:var(--divider);margin:0 2px}
.detail-toolbar__trash:hover:not(:disabled){color:var(--danger);border-color:color-mix(in srgb,var(--danger) 50%,var(--divider))}
.detail-cover-button{width:210px;flex:none;position:relative;overflow:hidden;border-radius:8px}
.detail-cover-button.photo{width:260px}
.detail-cover-button>span{position:absolute;bottom:0;left:0;right:0;padding:10px;background:var(--media-scrim,rgba(0,0,0,0.62));color:var(--media-ink);opacity:0;transition:opacity var(--t-fast)}
.detail-cover-button:hover>span,.detail-cover-button:focus-visible>span{opacity:1}
.cover-picker{display:grid;grid-template-columns:repeat(auto-fill,minmax(100px,1fr));gap:12px}
.cover-picker button[aria-pressed=true]{outline:2px solid var(--accent)}
.detail-info{display:flex;align-items:flex-start;gap:30px;max-width:1180px;margin-bottom:24px}
.detail-fields{flex:1;min-width:0}
.detail-title-row{display:flex;align-items:center;gap:8px;margin-bottom:6px}
.detail-fields .detail-title{flex:1;min-width:0;font-size:26px;font-weight:600;border-color:transparent;background:transparent;padding:2px 4px;margin-left:-4px;border-radius:6px;transition:border-color var(--t-fast),background var(--t-fast)}
.detail-fields .detail-title:hover,.detail-fields .detail-title:focus{border-color:var(--divider-strong);background:var(--bg-card)}
.detail-title-edit{flex:none;opacity:0.65}
.detail-title-edit:hover{opacity:1}
.detail-meta{color:var(--text-sub);margin:0 0 10px}
.detail-path{color:var(--text-faint);font-size:11px;overflow-wrap:anywhere;line-height:1.6}
.detail-actions{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-top:12px}
.detail-hero-cat{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--text-sub)}
.detail-hero-cat select{padding:5px 8px;border-radius:7px;border:1px solid var(--divider-strong);background:var(--bg-card);color:var(--text-main);font-size:12.5px}
.detail-hero-tags{margin-top:12px}
.detail-hero-desc{width:100%;margin-top:10px;padding:8px 10px;border-radius:8px;border:1px solid var(--divider);background:var(--bg-card);color:var(--text-main);font-size:12.5px;line-height:1.6;resize:vertical;min-height:54px;outline:none;transition:border-color var(--t-fast)}
.detail-hero-desc:hover{border-color:var(--divider-strong)}
.detail-hero-desc:focus{border-color:var(--accent)}
.detail-hero-desc::placeholder{color:var(--text-faint)}
.detail-progress-note{color:var(--text-sub);font-size:12px}
.favorite{color:var(--accent-ink,var(--accent));border-color:color-mix(in srgb,var(--accent) 50%,var(--divider))}
.read-pills{display:inline-flex;padding:2px;border-radius:8px;border:1px solid var(--divider);background:var(--bg-card)}
.read-pill{display:inline-flex;align-items:center;gap:4px;padding:5px 11px;border:0;border-radius:6px;background:transparent;color:var(--text-sub);font-size:12.5px;cursor:pointer;transition:background var(--t-fast),color var(--t-fast)}
.read-pill:hover:not(:disabled){color:var(--text-main)}
.read-pill.active{background:var(--active-surface);color:var(--accent-ink,var(--accent));font-weight:500}
.detail-utilities{display:flex;align-items:center;flex-wrap:wrap;gap:12px;margin:20px 0 24px;padding:8px 0;border-block:1px solid var(--divider)}
.detail-options{display:flex;gap:14px;align-items:flex-start;flex-wrap:wrap}
.detail-options>.im-field{flex:1;min-width:180px}
.detail-tags{flex:2!important}
.detail-chapters{margin-top:28px}
.detail-chapters>header,.detail-pages>header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.detail-chapters>header h2,.detail-pages>header h2{margin:0;line-height:1.8;font-size:19px}
.detail-chapters h2 small,.detail-pages h2 small{font-size:12px;font-weight:400;color:var(--text-sub);margin-left:10px}
.detail-chapters strong small{display:block;margin-top:4px;color:var(--text-sub);font-size:10px;font-weight:400}
.detail-chapters .chapter-all{padding:6px 11px;font-size:12px}
.chapter-all[aria-pressed=true]{color:var(--accent-ink,var(--accent))}
.detail-chapters>div{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px}
.detail-chapters button{display:flex;align-items:center;gap:10px;background:var(--bg-card);padding:15px;border:1px solid var(--divider);border-radius:8px;text-align:left;color:var(--text-main)}
.detail-chapters strong{flex:1;font-weight:500}
.detail-chapters span{color:var(--text-sub);font-size:11px}
.detail-chapters .current{border-color:var(--accent);color:var(--accent-ink,var(--accent))}
.preview-empty{padding:22px;color:var(--text-sub);background:var(--bg-card);border-radius:8px}
.detail-pages{margin-top:28px}
.detail-pages>div{display:grid;grid-template-columns:repeat(auto-fill,minmax(115px,1fr));gap:15px}
.detail-pages button{min-width:0;position:relative;border-radius:6px;overflow:hidden}
.detail-pages button>span{position:absolute;bottom:6px;right:6px;background:var(--media-scrim,rgba(0,0,0,0.68));color:var(--media-ink);border-radius:4px;padding:3px 6px;font-size:10px}
.detail-more{margin-top:24px}
@media(max-width:1100px){.detail-info{gap:20px}.detail-cover-button{width:170px}.image-detail{padding:0 20px 40px}.detail-options{gap:8px}}
</style>
