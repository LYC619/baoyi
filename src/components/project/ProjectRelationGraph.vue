<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { confirmDialog } from '@/composables/useDialog'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import { workspace, openResource, kindLabels } from '@/utils/workspace-api'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  ArrowLeftRight,
  BookOpen,
  ExternalLink,
  FolderKanban,
  Globe,
  Link2,
  List,
  Network,
  Plus,
  Search as SearchIcon,
  Unlink,
  X
} from 'lucide-vue-next'
import BaseDialog from '@/components/ui/BaseDialog.vue'
import type { ProjectItem } from '@/types/project'
import type { DocumentAnnotation, ProjectGraphLinkDetail, ProjectGraphNode, ProjectRelationGraph, ResourceOption } from '@/types/workspace'

const props = defineProps<{ item: ProjectItem; active?: boolean }>()
const emit = defineEmits<{ updated: [] }>()

const router = useRouter()
const route = useRoute()
const { error: toastError, success } = useToast()

const graph = ref<ProjectRelationGraph | null>(null)
const loading = ref(false)
const error = ref('')
const filter = ref<'all' | 'outgoing-project' | 'incoming-project' | 'document' | 'other'>('all')
const viewMode = ref<'canvas' | 'list'>('canvas')
const selectedKey = ref('')
const hoveredKey = ref('')

// Quick-link existing resource dialog
const linkPickerOpen = ref(false)
const linkBusy = ref(false)
const linkError = ref('')
const linkOptions = ref<ResourceOption[]>([])
const linkQuery = ref('')
const linkSelectedId = ref('')
const linkAnnotationId = ref('')
const linkAnnotations = ref<DocumentAnnotation[]>([])
const linkSearchInput = ref<HTMLInputElement>()

// Quick-create web reference & link dialog
const webDialogOpen = ref(false)
const webBusy = ref(false)
const webError = ref('')
const webForm = ref({ url: '', name: '', summary: '' })

const readGraph = latestOnly((id: string) => workspace.links.graph(id))
const readAnnotations = latestOnly((id: string | null) =>
  id ? workspace.documents.annotations(id) : Promise.resolve([])
)

let disposed = false

async function load() {
  loading.value = true
  error.value = ''
  try {
    const value = await readGraph(props.item.id)
    if (value !== STALE && !disposed) {
      graph.value = value
      if (selectedKey.value && !value.nodes.some((n) => n.key === selectedKey.value)) {
        selectedKey.value = ''
      }
    }
  } catch (e) {
    if (!disposed) error.value = errorMessage(e)
  } finally {
    if (!disposed) loading.value = false
  }
}

watch(
  () => props.item.id,
  () => {
    selectedKey.value = ''
    hoveredKey.value = ''
    filter.value = 'all'
    void load()
  },
  { immediate: true }
)

const offWorkspace = workspace.onChanged(() => void load())
const offProject = window.baoyi.project.onChanged(() => void load())
onBeforeUnmount(() => {
  disposed = true
  void readAnnotations(null)
  offWorkspace()
  offProject()
})

const filteredNodes = computed(() => {
  const nodes = graph.value?.nodes || []
  if (filter.value === 'all') return nodes
  if (filter.value === 'outgoing-project') return nodes.filter((n) => n.direction === 'outgoing' && n.kind === 'project')
  if (filter.value === 'incoming-project') return nodes.filter((n) => n.direction === 'incoming')
  if (filter.value === 'document') return nodes.filter((n) => n.direction === 'outgoing' && n.kind === 'document')
  return nodes.filter((n) => n.direction === 'outgoing' && n.kind !== 'project' && n.kind !== 'document')
})

const selectedNode = computed(() => {
  if (!selectedKey.value) return null
  return (graph.value?.nodes || []).find((n) => n.key === selectedKey.value) || null
})

const MAX_PER_SIDE = 10

interface PositionedNode {
  node: ProjectGraphNode
  x: number
  y: number
  width: number
  height: number
  edgePath: string
  side: 'left' | 'right'
}

const layout = computed(() => {
  const allLeft = filteredNodes.value.filter((n) => n.direction === 'incoming')
  const allRight = filteredNodes.value.filter((n) => n.direction === 'outgoing')
  const leftNodes = allLeft.slice(0, MAX_PER_SIDE)
  const rightNodes = allRight.slice(0, MAX_PER_SIDE)
  const hiddenCount = Math.max(0, allLeft.length - leftNodes.length) + Math.max(0, allRight.length - rightNodes.length)

  const hasLeft = leftNodes.length > 0
  const hasRight = rightNodes.length > 0
  const viewWidth = 920
  const cardH = 58
  const stride = 72
  const maxRows = Math.max(1, leftNodes.length, rightNodes.length)
  const viewHeight = Math.max(196, maxRows * stride + 68)
  const centerY = viewHeight / 2 + 8

  const centerW = 216
  const centerH = 78
  const nodeW = hasLeft && hasRight ? 220 : 268
  const centerX = hasLeft && hasRight ? 460 : hasRight ? 210 : 690
  const leftX = hasLeft && hasRight ? 132 : 220
  const rightX = hasLeft && hasRight ? 788 : 670

  const placeColumn = (items: ProjectGraphNode[], colX: number, side: 'left' | 'right'): PositionedNode[] => {
    const totalH = (items.length - 1) * stride
    const startY = centerY - totalH / 2
    return items.map((node, index) => {
      const y = startY + index * stride
      const x1 = side === 'left' ? colX + nodeW / 2 : centerX + centerW / 2
      const y1 = side === 'left' ? y : centerY
      const x2 = side === 'left' ? centerX - centerW / 2 : colX - nodeW / 2
      const y2 = side === 'left' ? centerY : y
      const bend = Math.max(46, Math.abs(x2 - x1) * 0.45)
      const edgePath = `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
      return { node, x: colX, y, width: nodeW, height: cardH, edgePath, side }
    })
  }

  return {
    viewWidth,
    viewHeight,
    centerX,
    centerY,
    centerW,
    centerH,
    hasLeft,
    hasRight,
    leftHeaderX: leftX,
    rightHeaderX: rightX,
    positioned: [...placeColumn(leftNodes, leftX, 'left'), ...placeColumn(rightNodes, rightX, 'right')],
    hiddenCount
  }
})

const groupedList = computed(() => {
  const nodes = filteredNodes.value
  return [
    {
      id: 'outgoing-project',
      title: tr('引用的参考项目'),
      items: nodes.filter((n) => n.direction === 'outgoing' && n.kind === 'project')
    },
    {
      id: 'incoming-project',
      title: tr('引用本项目的工程'),
      items: nodes.filter((n) => n.direction === 'incoming')
    },
    {
      id: 'document',
      title: tr('关联的文库资料与摘录'),
      items: nodes.filter((n) => n.direction === 'outgoing' && n.kind === 'document')
    },
    {
      id: 'other',
      title: tr('其他关联资源'),
      items: nodes.filter((n) => n.direction === 'outgoing' && n.kind !== 'project' && n.kind !== 'document')
    }
  ].filter((g) => g.items.length > 0)
})

function truncateLabel(text: string, maxChars: number): string {
  const s = (text || '').trim()
  if (s.length <= maxChars) return s
  return s.slice(0, maxChars - 1) + '…'
}

function nodeBadgeText(node: ProjectGraphNode): string {
  if (node.missing) return tr('原资源暂不可用')
  if (node.direction === 'incoming') return node.isWebOnly ? tr('网页项目引用') : tr('项目引用')
  if (node.kind === 'project') return node.isWebOnly ? tr('网页参考') : tr('本地项目')
  if (node.kind === 'document') {
    const excerptCount = node.links.filter((l) => l.annotationId || l.quote).length
    return excerptCount > 0 ? tr('资料 · {p0} 条摘录', { p0: excerptCount }) : node.category || tr('文库资料')
  }
  return kindLabels[node.kind] || node.kind
}

function nodeToneClass(node: ProjectGraphNode): string {
  if (node.missing) return 'tone-missing'
  if (node.direction === 'incoming') return 'tone-incoming'
  if (node.kind === 'project') return node.isWebOnly ? 'tone-web' : 'tone-project'
  if (node.kind === 'document') return 'tone-document'
  return 'tone-other'
}

function edgeMarkerUrl(node: ProjectGraphNode): string {
  if (node.missing) return 'url(#pg-arrow-warning)'
  if (node.direction === 'incoming' || node.kind === 'project') return 'url(#pg-arrow-accent)'
  if (node.kind === 'document') return 'url(#pg-arrow-document)'
  return 'url(#pg-arrow-muted)'
}

function isDimmed(key: string): boolean {
  const focus = hoveredKey.value || selectedKey.value
  return Boolean(focus && focus !== key)
}

function selectNode(node: ProjectGraphNode) {
  selectedKey.value = selectedKey.value === node.key ? '' : node.key
}

async function openNode(node: ProjectGraphNode, link?: ProjectGraphLinkDetail) {
  if (!node.id) {
    toastError(tr('原索引已移除，无法跳转到详情'))
    return
  }
  try {
    const q = { ...route.query }
    delete q.from
    const from = router.resolve({ path: route.path, query: q }).fullPath || route.path
    const targetLink = link || node.links[0]
    await openResource(
      router,
      {
        id: targetLink?.linkId || node.id,
        ownerType: targetLink?.ownerType || 'project',
        ownerId: targetLink?.ownerId || props.item.id,
        resourceId: node.id,
        annotationId: targetLink?.annotationId || null,
        kind: node.kind,
        name: node.name,
        path: node.path || node.repoUrl,
        quote: targetLink?.quote || '',
        location: targetLink?.location || null,
        missing: node.missing
      },
      from
    )
  } catch (e) {
    toastError(errorMessage(e))
  }
}

async function openUrl(url: string) {
  if (!url) return
  try {
    await window.baoyi.app.openUrl(url)
  } catch (e) {
    toastError(errorMessage(e))
  }
}

async function unlinkDetail(node: ProjectGraphNode, detail: ProjectGraphLinkDetail) {
  if (node.direction !== 'outgoing') return
  const confirmed = await confirmDialog({
    title: tr('解除与「{p0}」的这条关联？', { p0: node.name }),
    message: tr('仅解除引用关系，原项目、资料和本地文件均会保留。'),
    confirmText: tr('解除关联')
  })
  if (!confirmed) return
  try {
    await workspace.links.remove(detail.ownerType, detail.ownerId, detail.linkId)
    success(tr('已解除关联'))
    await load()
  } catch (e) {
    toastError(errorMessage(e))
  }
}

// --- Link existing resource dialog ---
const linkedOutgoingIds = computed(
  () => new Set((graph.value?.nodes || []).filter((n) => n.direction === 'outgoing').map((n) => n.id).filter(Boolean))
)
const filteredLinkOptions = computed(() => {
  const needle = linkQuery.value.trim().toLowerCase()
  return linkOptions.value
    .filter(
      (r) =>
        r.id !== props.item.id &&
        (!needle || `${r.name} ${kindLabels[r.kind] || r.kind} ${r.path || ''}`.toLowerCase().includes(needle))
    )
    .slice(0, 200)
})

async function openLinkPicker() {
  linkError.value = ''
  void readAnnotations(null)
  try {
    linkOptions.value = await workspace.links.resources()
    linkQuery.value = ''
    linkSelectedId.value = ''
    linkAnnotationId.value = ''
    linkAnnotations.value = []
    linkPickerOpen.value = true
    await nextTick()
    linkSearchInput.value?.focus()
  } catch (e) {
    toastError(errorMessage(e))
  }
}

function closeLinkPicker() {
  void readAnnotations(null)
  linkPickerOpen.value = false
  linkSelectedId.value = ''
  linkAnnotationId.value = ''
  linkAnnotations.value = []
  linkError.value = ''
}

async function saveExistingLink(resourceId: string, annotationId?: string) {
  if (linkBusy.value || !resourceId) return
  linkBusy.value = true
  linkError.value = ''
  try {
    await workspace.links.add('project', props.item.id, resourceId, annotationId || undefined)
    success(tr('已建立关联'))
    closeLinkPicker()
    await load()
  } catch (e) {
    linkError.value = errorMessage(e)
  } finally {
    linkBusy.value = false
  }
}

async function clickLinkOption(opt: ResourceOption) {
  if (linkBusy.value) return
  linkError.value = ''
  if (opt.kind !== 'document') {
    await saveExistingLink(opt.id)
    return
  }
  linkSelectedId.value = opt.id
  linkAnnotationId.value = ''
  linkAnnotations.value = []
  try {
    const notes = await readAnnotations(opt.id)
    if (notes === STALE || !linkPickerOpen.value || linkSelectedId.value !== opt.id) return
    linkAnnotations.value = notes
    if (!notes.length) await saveExistingLink(opt.id)
  } catch (e) {
    if (linkPickerOpen.value && linkSelectedId.value === opt.id) linkError.value = errorMessage(e)
  }
}

// --- Quick-create web reference & link ---
const derivedWebName = computed(() => {
  const raw = webForm.value.url.trim()
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    const host = parsed.hostname.replace(/^www\./i, '')
    const parts = parsed.pathname.split('/').filter(Boolean)
    if (['github.com', 'gitlab.com', 'gitee.com', 'codeberg.org', 'bitbucket.org'].includes(host.toLowerCase()) && parts.length >= 2) {
      return `${parts[0]}/${parts[1].replace(/\.git$/i, '')}`
    }
    return parts.length ? parts[parts.length - 1].replace(/\.git$/i, '') : host
  } catch {
    return ''
  }
})

function openWebDialog() {
  webForm.value = { url: '', name: '', summary: '' }
  webError.value = ''
  webDialogOpen.value = true
}

async function createAndLinkWeb() {
  if (webBusy.value || !webForm.value.url.trim()) return
  webBusy.value = true
  webError.value = ''
  try {
    const created = await window.baoyi.project.createWeb({
      url: webForm.value.url.trim(),
      name: webForm.value.name.trim() || undefined,
      category: '参考项目',
      source: 'third-party',
      summary: webForm.value.summary.trim() || undefined
    })
    await workspace.links.add('project', props.item.id, created.id)
    success(tr('已创建网页参考并关联到当前项目'))
    webDialogOpen.value = false
    emit('updated')
    await load()
    selectedKey.value = `outgoing:${created.id}`
  } catch (e) {
    webError.value = errorMessage(e)
  } finally {
    webBusy.value = false
  }
}
</script>

<template>
  <section class="pg-root">
    <header class="pg-header">
      <div>
        <h2>{{ $t('项目关系图谱') }}</h2>
        <p>{{ $t('直观查看当前项目引用的参考项目、引用本项目的工程，以及关联的文库资料与摘录。') }}</p>
      </div>
      <div class="pg-actions">
        <div class="pg-mode-switch" role="group" :aria-label="$t('图谱显示方式')">
          <button type="button" :aria-pressed="viewMode === 'canvas'" @click="viewMode = 'canvas'">
            <Network :size="14" />{{ $t('关系画布') }}
          </button>
          <button type="button" :aria-pressed="viewMode === 'list'" @click="viewMode = 'list'">
            <List :size="14" />{{ $t('关联清单') }}
          </button>
        </div>
        <button type="button" class="pj-button" @click="openLinkPicker">
          <Plus :size="15" />{{ $t('关联已有条目') }}
        </button>
        <button type="button" class="pj-button pj-primary" @click="openWebDialog">
          <Globe :size="15" />{{ $t('新建网页参考并关联') }}
        </button>
      </div>
    </header>

    <p v-if="error" class="pj-error" role="alert">{{ $systemMessage(error) }}</p>

    <div v-if="graph && graph.nodes.length" class="pg-filters" role="group" :aria-label="$t('关系类型筛选')">
      <button type="button" :aria-pressed="filter === 'all'" @click="filter = 'all'">
        {{ $t('全部') }}<span>{{ graph.nodes.length }}</span>
      </button>
      <button type="button" :aria-pressed="filter === 'outgoing-project'" @click="filter = 'outgoing-project'">
        {{ $t('参考项目') }}<span>{{ graph.stats.outgoingProjects }}</span>
      </button>
      <button type="button" :aria-pressed="filter === 'incoming-project'" @click="filter = 'incoming-project'">
        {{ $t('引用本项目') }}<span>{{ graph.stats.incomingProjects }}</span>
      </button>
      <button type="button" :aria-pressed="filter === 'document'" @click="filter = 'document'">
        {{ $t('文库资料') }}<span>{{ graph.stats.documents }}</span>
      </button>
      <button
        v-if="graph.stats.otherResources > 0"
        type="button"
        :aria-pressed="filter === 'other'"
        @click="filter = 'other'"
      >
        {{ $t('其他资源') }}<span>{{ graph.stats.otherResources }}</span>
      </button>
    </div>

    <p v-if="loading && !graph" class="pj-muted" role="status">{{ $t('正在整理项目关系…') }}</p>

    <div v-else-if="!graph || !graph.nodes.length" class="pg-empty">
      <Network :size="40" />
      <h3>{{ $t('还没有关联的参考项目或资料') }}</h3>
      <p>{{ $t('把借鉴的 GitHub 仓库、本地源码或文库资料关联到这里，就能自动生成单跳关系图谱。') }}</p>
      <div class="pg-empty-actions">
        <button type="button" class="pj-button pj-primary" @click="openWebDialog">
          <Globe :size="15" />{{ $t('新建网页参考并关联') }}
        </button>
        <button type="button" class="pj-button" @click="openLinkPicker">
          <Link2 :size="15" />{{ $t('关联已有条目') }}
        </button>
      </div>
    </div>

    <div v-else-if="!filteredNodes.length" class="pg-empty pg-empty--compact">
      <p>{{ $t('当前筛选条件下没有关联项。') }}</p>
      <button type="button" class="pj-button" @click="filter = 'all'">{{ $t('查看全部关联') }}</button>
    </div>

    <template v-else>
      <div v-if="viewMode === 'canvas'" class="pg-canvas-wrap">
        <svg
          class="pg-svg"
          :viewBox="`0 0 ${layout.viewWidth} ${layout.viewHeight}`"
          role="img"
          :aria-label="$t('{p0} 的单跳关系图谱，共 {p1} 个关联节点', { p0: graph.center.name, p1: filteredNodes.length })"
        >
          <defs>
            <marker id="pg-arrow-accent" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 1 2 L 8 5 L 1 8 z" class="pg-marker-accent" />
            </marker>
            <marker id="pg-arrow-document" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 1 2 L 8 5 L 1 8 z" class="pg-marker-document" />
            </marker>
            <marker id="pg-arrow-warning" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 1 2 L 8 5 L 1 8 z" class="pg-marker-warning" />
            </marker>
            <marker id="pg-arrow-muted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 1 2 L 8 5 L 1 8 z" class="pg-marker-muted" />
            </marker>
          </defs>

          <text v-if="layout.hasLeft" :x="layout.leftHeaderX" y="24" text-anchor="middle" class="pg-col-label">
            {{ $t('引用本项目') }}
          </text>
          <text v-if="layout.hasRight" :x="layout.rightHeaderX" y="24" text-anchor="middle" class="pg-col-label">
            {{ $t('引用的参考与资料') }}
          </text>

          <g class="pg-edges">
            <path
              v-for="item in layout.positioned"
              :key="'edge-' + item.node.key"
              :d="item.edgePath"
              class="pg-edge"
              :class="[
                nodeToneClass(item.node),
                {
                  active: hoveredKey === item.node.key || selectedKey === item.node.key,
                  dimmed: isDimmed(item.node.key)
                }
              ]"
              :marker-end="edgeMarkerUrl(item.node)"
            />
          </g>

          <g class="pg-center" :transform="`translate(${layout.centerX}, ${layout.centerY})`">
            <title>{{ graph.center.name }}</title>
            <rect
              :x="-layout.centerW / 2"
              :y="-layout.centerH / 2"
              :width="layout.centerW"
              :height="layout.centerH"
              rx="14"
              class="pg-center-box"
            />
            <text y="-10" text-anchor="middle" class="pg-center-tag">
              {{ graph.center.isWebOnly ? $t('当前项目 · 网页参考') : $t('当前项目') }}
            </text>
            <text y="12" text-anchor="middle" class="pg-center-name">
              {{ truncateLabel(graph.center.name, 18) }}
            </text>
            <text y="29" text-anchor="middle" class="pg-center-sub">
              {{ $t('{p0} 个关联 · {p1} 条引用', { p0: graph.nodes.length, p1: graph.stats.totalLinks }) }}
            </text>
          </g>

          <g
            v-for="item in layout.positioned"
            :key="item.node.key"
            class="pg-node"
            :class="[
              nodeToneClass(item.node),
              {
                selected: selectedKey === item.node.key,
                hovered: hoveredKey === item.node.key,
                dimmed: isDimmed(item.node.key)
              }
            ]"
            :transform="`translate(${item.x}, ${item.y})`"
            role="button"
            tabindex="0"
            :aria-label="`${item.node.name} · ${nodeBadgeText(item.node)}`"
            @click="selectNode(item.node)"
            @dblclick="openNode(item.node)"
            @keydown.enter.prevent="selectNode(item.node)"
            @keydown.space.prevent="selectNode(item.node)"
            @mouseenter="hoveredKey = item.node.key"
            @mouseleave="hoveredKey = ''"
          >
            <title>{{ item.node.name }}{{ item.node.repoUrl ? `\n${item.node.repoUrl}` : item.node.path ? `\n${item.node.path}` : '' }}</title>
            <rect
              :x="-item.width / 2"
              :y="-item.height / 2"
              :width="item.width"
              :height="item.height"
              rx="10"
              class="pg-node-box"
            />
            <rect
              :x="-item.width / 2 + 1"
              :y="-item.height / 2 + 9"
              width="3.5"
              :height="item.height - 18"
              rx="2"
              class="pg-node-bar"
            />
            <text :x="-item.width / 2 + 14" y="-6" class="pg-node-badge">
              {{ truncateLabel(nodeBadgeText(item.node), layout.hasLeft && layout.hasRight ? 18 : 26) }}
            </text>
            <text :x="-item.width / 2 + 14" y="14" class="pg-node-name">
              {{ truncateLabel(item.node.name, layout.hasLeft && layout.hasRight ? 18 : 26) }}
            </text>
            <g v-if="item.node.linkCount > 1" :transform="`translate(${item.width / 2 - 22}, ${-item.height / 2 + 14})`">
              <rect x="-14" y="-9" width="28" height="18" rx="9" class="pg-count-pill" />
              <text y="3.5" text-anchor="middle" class="pg-count-text">×{{ item.node.linkCount }}</text>
            </g>
          </g>
        </svg>

        <div v-if="layout.hiddenCount > 0" class="pg-overflow-bar">
          <span>{{ $t('画布已精简展示前 {p0} 项，另有 {p1} 项未展开。', { p0: layout.positioned.length, p1: layout.hiddenCount }) }}</span>
          <button type="button" class="pj-button pj-button--compact" @click="viewMode = 'list'">
            {{ $t('切到关联清单查看全部') }}
          </button>
        </div>

        <aside v-if="selectedNode" class="pg-inspector" :aria-label="$t('选中节点详情')">
          <header class="pg-inspector-head">
            <div class="pg-inspector-title">
              <span class="pg-badge" :class="nodeToneClass(selectedNode)">{{ nodeBadgeText(selectedNode) }}</span>
              <h3>{{ selectedNode.name }}</h3>
            </div>
            <div class="pg-inspector-actions">
              <button v-if="selectedNode.id" type="button" class="pj-button pj-primary" @click="openNode(selectedNode)">
                <ArrowLeftRight :size="14" />{{ $t('打开详情') }}
              </button>
              <button v-if="selectedNode.repoUrl" type="button" class="pj-button" @click="openUrl(selectedNode.repoUrl)">
                <ExternalLink :size="14" />{{ $t('打开网页') }}
              </button>
              <button type="button" class="pj-icon" :aria-label="$t('关闭详情')" @click="selectedKey = ''">
                <X :size="15" />
              </button>
            </div>
          </header>
          <p v-if="selectedNode.repoUrl || selectedNode.path" class="pg-inspector-path">
            {{ selectedNode.repoUrl || selectedNode.path }}
          </p>
          <ul class="pg-origin-list">
            <li v-for="link in selectedNode.links" :key="link.linkId">
              <div class="pg-origin-main">
                <span class="pg-origin-tag">
                  {{
                    selectedNode.direction === 'incoming'
                      ? link.ownerType === 'event'
                        ? $t('对方日志引用：{p0}', { p0: link.ownerName })
                        : $t('对方项目直接引用')
                      : link.ownerType === 'event'
                        ? $t('日志关联：{p0}', { p0: link.ownerName })
                        : $t('项目直接关联')
                  }}
                </span>
                <p v-if="link.quote" class="pg-origin-quote">“{{ link.quote }}”</p>
              </div>
              <button
                v-if="link.annotationId && selectedNode.id"
                type="button"
                class="pj-button pj-button--compact"
                @click="openNode(selectedNode, link)"
              >
                {{ $t('定位摘录') }}
              </button>
              <button
                v-if="selectedNode.direction === 'outgoing'"
                type="button"
                class="pj-icon"
                :title="$t('解除这条关联')"
                :aria-label="$t('解除这条关联')"
                @click="unlinkDetail(selectedNode, link)"
              >
                <Unlink :size="14" />
              </button>
            </li>
          </ul>
        </aside>
        <p v-else class="pg-hint">{{ $t('提示：单击节点查看引用来源与摘录，双击节点可直接跳转到详情页。') }}</p>
      </div>

      <div v-else class="pg-list-view">
        <section v-for="group in groupedList" :key="group.id" class="pg-list-group">
          <h3>{{ group.title }}<span>{{ group.items.length }}</span></h3>
          <div class="pg-list-cards">
            <article v-for="node in group.items" :key="node.key" class="pg-list-card">
              <div class="pg-list-icon" :class="nodeToneClass(node)">
                <Globe v-if="node.isWebOnly" :size="16" />
                <BookOpen v-else-if="node.kind === 'document'" :size="16" />
                <FolderKanban v-else-if="node.kind === 'project'" :size="16" />
                <Link2 v-else :size="16" />
              </div>
              <div class="pg-list-body">
                <div class="pg-list-row">
                  <button type="button" class="pg-list-name" @click="openNode(node)">{{ node.name }}</button>
                  <span class="pg-badge" :class="nodeToneClass(node)">{{ nodeBadgeText(node) }}</span>
                  <span v-if="node.linkCount > 1" class="pg-muted-chip">{{ $t('{p0} 处引用', { p0: node.linkCount }) }}</span>
                </div>
                <p v-if="node.repoUrl || node.path" class="pg-list-path">{{ node.repoUrl || node.path }}</p>
                <div v-for="link in node.links" :key="link.linkId" class="pg-list-origin">
                  <span>
                    {{
                      node.direction === 'incoming'
                        ? link.ownerType === 'event'
                          ? $t('对方日志：{p0}', { p0: link.ownerName })
                          : $t('对方项目引用')
                        : link.ownerType === 'event'
                          ? $t('日志：{p0}', { p0: link.ownerName })
                          : $t('项目关联')
                    }}
                  </span>
                  <em v-if="link.quote">“{{ truncateLabel(link.quote, 90) }}”</em>
                  <button
                    v-if="node.direction === 'outgoing'"
                    type="button"
                    class="pj-icon"
                    :title="$t('解除这条关联')"
                    :aria-label="$t('解除这条关联')"
                    @click="unlinkDetail(node, link)"
                  >
                    <Unlink :size="13" />
                  </button>
                </div>
              </div>
              <div class="pg-list-ops">
                <button v-if="node.repoUrl" type="button" class="pj-button pj-button--compact" @click="openUrl(node.repoUrl)">
                  <ExternalLink :size="13" />{{ $t('网页') }}
                </button>
                <button v-if="node.id" type="button" class="pj-button pj-button--compact" @click="openNode(node)">
                  {{ $t('打开') }}
                </button>
              </div>
            </article>
          </div>
        </section>
      </div>
    </template>

    <BaseDialog v-if="linkPickerOpen" :title="$t('关联已有条目')" :busy="linkBusy" @close="closeLinkPicker">
      <div class="ws ws-form">
        <p v-if="linkError" class="ws-error" role="alert">{{ $systemMessage(linkError) }}</p>
        <search class="pg-picker-search">
          <SearchIcon :size="15" />
          <input
            ref="linkSearchInput"
            v-model="linkQuery"
            type="search"
            :aria-label="$t('搜索可关联条目')"
            :placeholder="$t('输入项目、文库资料或资源名称筛选…')"
          />
        </search>
        <div class="pg-picker-list" role="listbox" :aria-label="$t('选择关联条目')">
          <p v-if="!filteredLinkOptions.length" class="pj-muted">{{ $t('没有匹配的条目，试试其他关键词。') }}</p>
          <div
            v-for="opt in filteredLinkOptions"
            :key="opt.id"
            class="pg-picker-row"
            :class="{ selected: linkSelectedId === opt.id }"
          >
            <button type="button" class="pg-picker-main" :disabled="linkBusy" @click="clickLinkOption(opt)">
              <span class="ws-badge">{{ kindLabels[opt.kind] || opt.kind }}</span>
              <strong>{{ opt.name }}</strong>
              <small v-if="linkedOutgoingIds.has(opt.id)" class="pj-muted">{{ $t('已关联') }}</small>
            </button>
            <button type="button" class="pj-button pj-button--compact" :disabled="linkBusy" @click="saveExistingLink(opt.id)">
              {{ $t('关联') }}
            </button>
          </div>
        </div>
        <label v-if="linkSelectedId && linkAnnotations.length" class="pj-field">
          {{ $t('摘录或书签（可选）') }}
          <select v-model="linkAnnotationId" :aria-label="$t('选择关联摘录')">
            <option value="">{{ $t('关联整份资料') }}</option>
            <option v-for="a in linkAnnotations" :key="a.id" :value="a.id">
              {{ $t('第 {p0} 页/段 · {p1}', { p0: a.location.page, p1: (a.quote || a.note || $t('书签')).slice(0, 70) }) }}
            </option>
          </select>
        </label>
      </div>
      <template v-if="linkSelectedId && linkAnnotations.length" #footer>
        <button type="button" class="pj-button pj-primary" :disabled="linkBusy" @click="saveExistingLink(linkSelectedId, linkAnnotationId)">
          {{ $t('保存关联') }}
        </button>
      </template>
    </BaseDialog>

    <BaseDialog v-if="webDialogOpen" :title="$t('新建网页参考并关联')" :busy="webBusy" @close="webDialogOpen = false">
      <form id="pg-web-ref-form" class="pj-form" @submit.prevent="createAndLinkWeb">
        <p class="pj-muted">{{ $t('创建一个纯网页参考项目并立即关联到当前项目，不需要先克隆源码。') }}</p>
        <label class="pj-field">
          {{ $t('仓库或参考网址') }}
          <input
            v-model="webForm.url"
            type="url"
            required
            maxlength="1000"
            :disabled="webBusy"
            :placeholder="$t('例如：https://github.com/owner/repo')"
          />
        </label>
        <label class="pj-field">
          {{ $t('项目名称（选填）') }}
          <input
            v-model="webForm.name"
            maxlength="160"
            :disabled="webBusy"
            :placeholder="derivedWebName ? $t('留空自动命名为：{p0}', { p0: derivedWebName }) : $t('留空自动识别名称')"
          />
        </label>
        <label class="pj-field">
          {{ $t('参考要点（选填）') }}
          <textarea
            v-model="webForm.summary"
            rows="2"
            maxlength="4000"
            :disabled="webBusy"
            :placeholder="$t('记录为什么要参考这个项目…')"
          />
        </label>
        <p v-if="webError" class="pj-error" role="alert">{{ $systemMessage(webError) }}</p>
      </form>
      <template #footer>
        <button type="button" class="pj-button" :disabled="webBusy" @click="webDialogOpen = false">{{ $t('取消') }}</button>
        <button form="pg-web-ref-form" type="submit" class="pj-button pj-primary" :disabled="webBusy || !webForm.url.trim()">
          {{ webBusy ? $t('保存中…') : $t('创建并关联') }}
        </button>
      </template>
    </BaseDialog>
  </section>
</template>

<style scoped>
.pg-root { padding: 24px 28px; }
.pg-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; flex-wrap: wrap; margin-bottom: 18px; }
.pg-header h2 { margin: 0 0 6px; font-size: 19px; font-weight: 600; }
.pg-header p { margin: 0; font-size: 12.5px; color: var(--text-sub); line-height: 1.7; }
.pg-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.pg-mode-switch { display: inline-flex; border: 1px solid var(--divider); border-radius: var(--radius-btn); overflow: hidden; background: var(--bg-main); }
.pg-mode-switch button { display: inline-flex; align-items: center; gap: 5px; padding: 7px 11px; font-size: 12.5px; color: var(--text-sub); border: 0; background: transparent; }
.pg-mode-switch button[aria-pressed='true'] { background: var(--active-surface); color: var(--accent-ink, var(--accent)); font-weight: 500; }

.pg-filters { display: flex; gap: 7px; flex-wrap: wrap; margin-bottom: 16px; }
.pg-filters button { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 14px; border: 1px solid var(--divider); background: var(--bg-main); color: var(--text-sub); font-size: 12px; }
.pg-filters button span { font-size: 11px; color: var(--text-faint); }
.pg-filters button[aria-pressed='true'] { border-color: var(--accent); background: var(--active-surface); color: var(--accent-ink, var(--accent)); }
.pg-filters button[aria-pressed='true'] span { color: var(--accent-ink, var(--accent)); }

.pg-empty { padding: 56px 20px; text-align: center; color: var(--text-sub); border: 1px dashed var(--divider); border-radius: 10px; background: color-mix(in srgb, var(--bg-main) 65%, transparent); }
.pg-empty--compact { padding: 32px 20px; }
.pg-empty > svg { color: var(--accent-ink, var(--accent)); opacity: 0.7; }
.pg-empty h3 { font-size: 17px; color: var(--text-main); margin: 14px 0 8px; font-weight: 600; }
.pg-empty p { font-size: 13px; line-height: 1.8; margin: 0 auto 18px; max-width: 500px; }
.pg-empty-actions { display: flex; justify-content: center; gap: 10px; flex-wrap: wrap; }

.pg-canvas-wrap { border: 1px solid var(--divider); border-radius: 10px; background: color-mix(in srgb, var(--bg-main) 75%, var(--bg-card)); overflow: hidden; }
.pg-svg { display: block; width: 100%; height: auto; max-height: 620px; user-select: none; }
.pg-col-label { fill: var(--text-faint); font-size: 11px; font-weight: 500; letter-spacing: 0.5px; }

.pg-edge { fill: none; stroke: var(--divider); stroke-width: 1.6; color: var(--text-faint); transition: opacity 150ms ease, stroke-width 150ms ease, stroke 150ms ease; }
.pg-edge.tone-project, .pg-edge.tone-web { stroke: color-mix(in srgb, var(--accent) 55%, var(--divider)); color: var(--accent); }
.pg-edge.tone-incoming { stroke: color-mix(in srgb, var(--accent) 45%, var(--text-sub)); stroke-dasharray: 5 4; color: var(--accent); }
.pg-edge.tone-document { stroke: color-mix(in srgb, var(--success) 55%, var(--divider)); color: var(--success); }
.pg-edge.tone-missing { stroke: var(--warning); stroke-dasharray: 3 3; color: var(--warning); }
.pg-marker-accent { fill: var(--accent); }
.pg-marker-document { fill: var(--success); }
.pg-marker-warning { fill: var(--warning); }
.pg-marker-muted { fill: var(--text-faint); }
.pg-edge.active { stroke-width: 2.5; opacity: 1; }
.pg-edge.dimmed { opacity: 0.22; }

.pg-center-box { fill: color-mix(in srgb, var(--accent) 11%, var(--bg-card)); stroke: var(--accent); stroke-width: 1.8; }
.pg-center-tag { fill: var(--accent-ink, var(--accent)); font-size: 10.5px; font-weight: 500; }
.pg-center-name { fill: var(--text-main); font-size: 14px; font-weight: 600; }
.pg-center-sub { fill: var(--text-sub); font-size: 10.5px; }

.pg-node { cursor: pointer; outline: none; transition: opacity 150ms ease; }
.pg-node.dimmed { opacity: 0.35; }
.pg-node-box { fill: var(--bg-card); stroke: var(--divider); stroke-width: 1.2; transition: stroke 150ms ease, stroke-width 150ms ease; }
.pg-node:hover .pg-node-box, .pg-node:focus-visible .pg-node-box, .pg-node.selected .pg-node-box { stroke: var(--accent); stroke-width: 1.9; }
.pg-node-bar { fill: var(--text-faint); }
.pg-node.tone-project .pg-node-bar, .pg-node.tone-web .pg-node-bar, .pg-node.tone-incoming .pg-node-bar { fill: var(--accent); }
.pg-node.tone-document .pg-node-bar { fill: var(--success); }
.pg-node.tone-missing .pg-node-bar { fill: var(--warning); }
.pg-node-badge { fill: var(--text-faint); font-size: 10px; }
.pg-node-name { fill: var(--text-main); font-size: 12.5px; font-weight: 500; }
.pg-count-pill { fill: var(--active-surface); stroke: color-mix(in srgb, var(--accent) 35%, var(--divider)); stroke-width: 1; }
.pg-count-text { fill: var(--accent-ink, var(--accent)); font-size: 10px; font-weight: 600; }

.pg-overflow-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 10px 16px; border-top: 1px solid var(--divider); background: var(--bg-card); font-size: 12px; color: var(--text-sub); }
.pg-hint { margin: 0; padding: 10px 16px; border-top: 1px solid var(--divider); font-size: 12px; color: var(--text-faint); background: var(--bg-card); }

.pg-inspector { border-top: 1px solid var(--divider); padding: 16px 18px; background: var(--bg-card); }
.pg-inspector-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.pg-inspector-title { display: flex; align-items: center; gap: 9px; min-width: 0; flex-wrap: wrap; }
.pg-inspector-title h3 { margin: 0; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.pg-inspector-actions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.pg-inspector-path { margin: 8px 0 0; font-size: 11.5px; color: var(--text-faint); overflow-wrap: anywhere; }
.pg-origin-list { list-style: none; padding: 0; margin: 12px 0 0; display: grid; gap: 8px; }
.pg-origin-list li { display: flex; align-items: flex-start; gap: 10px; padding: 9px 11px; border: 1px solid var(--divider); border-radius: 7px; background: var(--bg-main); }
.pg-origin-main { flex: 1; min-width: 0; }
.pg-origin-tag { font-size: 12px; color: var(--text-sub); }
.pg-origin-quote { margin: 5px 0 0; font-size: 12px; color: var(--text-main); line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }

.pg-badge { font-size: 11px; padding: 2px 8px; border-radius: 10px; background: var(--hover-surface); color: var(--text-sub); white-space: nowrap; }
.pg-badge.tone-project, .pg-badge.tone-web, .pg-badge.tone-incoming { background: var(--active-surface); color: var(--accent-ink, var(--accent)); }
.pg-badge.tone-document { background: var(--success-bg); color: var(--success); }
.pg-badge.tone-missing { background: color-mix(in srgb, var(--warning) 14%, transparent); color: var(--warning-ink, var(--warning)); }
.pg-muted-chip { font-size: 11px; color: var(--text-faint); }

.pg-list-view { display: grid; gap: 20px; }
.pg-list-group h3 { display: flex; align-items: center; gap: 8px; margin: 0 0 10px; font-size: 14px; font-weight: 600; color: var(--text-sub); }
.pg-list-group h3 span { font-size: 11.5px; color: var(--text-faint); font-weight: 400; }
.pg-list-cards { display: grid; gap: 8px; }
.pg-list-card { display: flex; align-items: flex-start; gap: 12px; padding: 13px 15px; border: 1px solid var(--divider); border-radius: 9px; background: var(--bg-main); }
.pg-list-icon { width: 32px; height: 32px; border-radius: 8px; display: grid; place-items: center; flex: none; background: var(--hover-surface); color: var(--text-sub); }
.pg-list-icon.tone-project, .pg-list-icon.tone-web, .pg-list-icon.tone-incoming { background: var(--active-surface); color: var(--accent-ink, var(--accent)); }
.pg-list-icon.tone-document { background: var(--success-bg); color: var(--success); }
.pg-list-body { flex: 1; min-width: 0; }
.pg-list-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.pg-list-name { font-size: 14px; font-weight: 600; color: var(--text-main); text-align: left; padding: 0; }
.pg-list-name:hover { color: var(--accent-ink, var(--accent)); }
.pg-list-path { margin: 5px 0 0; font-size: 11.5px; color: var(--text-faint); overflow-wrap: anywhere; }
.pg-list-origin { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 6px; font-size: 12px; color: var(--text-sub); }
.pg-list-origin em { font-style: normal; color: var(--text-main); }
.pg-list-ops { display: flex; align-items: center; gap: 6px; flex: none; }

.pg-picker-search { display: flex; align-items: center; gap: 8px; padding: 0 10px; border: 1px solid var(--divider); border-radius: 6px; background: var(--bg-main); }
.pg-picker-search input { flex: 1; border: 0; background: transparent; padding: 9px 0; outline: none; color: var(--text-main); font: inherit; }
.pg-picker-list { max-height: 260px; overflow-y: auto; border: 1px solid var(--divider); border-radius: 7px; padding: 4px; background: var(--bg-main); display: grid; gap: 2px; }
.pg-picker-row { display: flex; align-items: center; gap: 8px; padding: 4px 6px; border-radius: 6px; }
.pg-picker-row:hover, .pg-picker-row.selected { background: var(--active-surface); }
.pg-picker-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; text-align: left; padding: 6px 4px; color: var(--text-main); }
.pg-picker-main strong { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; font-size: 13px; }

@media (max-width: 800px) {
  .pg-root { padding: 18px 16px; }
  .pg-list-card { flex-wrap: wrap; }
}
@media (prefers-reduced-motion: reduce) {
  .pg-edge, .pg-node, .pg-node-box { transition: none; }
}
</style>
