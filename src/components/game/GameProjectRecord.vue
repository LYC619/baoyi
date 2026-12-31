<script setup lang="ts">
import { tr } from "../../i18n/index.ts"

import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { BookOpen, ClipboardCheck } from 'lucide-vue-next'
import type { GameItem } from '@/types'
import { projectOf } from '@/utils/game-project'
import { errorMessage, formatDateTime, gameTitle } from '@/utils'
import { useToast } from '@/composables/useToast'

const props = defineProps<{ game: GameItem }>()
const emit = defineEmits<{ read: [path: string] }>()

const project = computed(() => projectOf(props.game))
const related = ref<GameItem[]>([])
const router = useRouter()
const { error } = useToast()
let disposed = false
onBeforeUnmount(() => { disposed = true })

onMounted(async () => {
  if (!project.value?.family) return
  try {
    const games = await window.baoyi.game.list()
    if (!disposed) {
      related.value = games.filter(
        g =>
          g.id !== props.game.id &&
          projectOf(g)?.family === project.value?.family &&
          projectOf(g)?.source === project.value?.source
      )
    }
  } catch (e) {
    if (!disposed) error(errorMessage(e))
  }
})

const labels = {
  get open() { return tr('待处理') },
  get deferred() { return tr('游玩时验证') },
  get fixed() { return tr('已修复（范围见说明）') }
}
const issueCounts = computed(() =>
  Object.entries(labels).map(([status, label]) => ({
    status,
    label,
    count: project.value?.issues.filter(i => i.status === status).length || 0
  }))
)
</script>

<template>
  <section v-if="project" class="project-detail" :aria-label="$t('精修状态与问题')">
    <header class="project-detail__head">
      <div class="project-detail__intro">
        <div class="project-detail__eyebrow">
          <ClipboardCheck :size="14" />
          <span>{{ $t('版本与整理备忘') }}</span>
          <span class="project-detail__ver">{{ project.platform }} · {{ project.version || $t('版本见记录') }}</span>
        </div>
        <p v-if="project.synopsis" class="project-detail__synopsis">{{ project.synopsis }}</p>
      </div>
      <button v-if="project.guidePath" class="btn btn--ghost" @click="emit('read', project.guidePath)">
        <BookOpen :size="14" />{{ $t('使用与攻略导航') }}
      </button>
    </header>

    <div v-if="related.length" class="siblings">
      <strong>{{ $t('同作其他版本') }}</strong>
      <button
        v-for="g in related"
        :key="g.id"
        class="btn btn--subtle btn--sm"
        @click="router.push({ name: 'game-detail', params: { id: g.id } })"
      >
        {{ gameTitle(g) }} · {{ projectOf(g)?.platform }}
      </button>
    </div>

    <div class="issue-overview">
      <span v-for="row in issueCounts" :key="row.status" :class="[row.status, { 'is-zero': row.count === 0 }]">
        {{ row.label }} <b>{{ row.count }}</b>
      </span>
    </div>

    <details class="verification-details">
      <summary>{{ $t('查看技术整理与验证详情（工具、攻略、存档与核查范围）') }}</summary>
      <div class="facets">
        <article v-for="facet in project.facets" :key="facet.label">
          <strong>{{ facet.label }}</strong>
          <span>{{ facet.state }}</span>
          <p>{{ facet.detail }}</p>
        </article>
      </div>
      <details v-for="(label, status) in labels" :key="status" class="nested-details">
        <summary>{{ label }} · {{ project.issues.filter(i => i.status === status).length }}</summary>
        <ul v-if="project.issues.some(i => i.status === status)">
          <li v-for="issue in project.issues.filter(i => i.status === status)" :key="issue.text">
            {{ issue.text }}
            <details v-if="issue.evidence" class="issue-evidence">
              <summary>{{ $t('查看依据') }}</summary>
              <small>{{ issue.evidence }}</small>
            </details>
          </li>
        </ul>
        <p v-else>{{ $t('此类暂无记录。') }}</p>
      </details>
      <details class="nested-details">
        <summary>{{ $t('资料更新记录 · {p0}', { p0: project.history.length }) }}</summary>
        <p>{{ $t('来源：{p0}', { p0: project.source }) }}</p>
        <p v-for="h in project.history.slice().reverse()" :key="h.at">
          {{ formatDateTime(h.at) }} · {{ h.summary }}
        </p>
      </details>
    </details>
  </section>
</template>

<style scoped>
.project-detail {
  grid-column: 1 / -1;
  border: 1px solid var(--card-border);
  border-radius: var(--radius-card);
  padding: 16px 20px;
  background: var(--bg-card);
  font-size: 12.5px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.project-detail__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}
.project-detail__intro {
  flex: 1;
  min-width: 0;
}
.project-detail__eyebrow {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-sub);
}
.project-detail__ver {
  font-weight: 500;
  color: var(--text-main);
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--bg-main);
  border: 1px solid var(--divider);
}
.project-detail__synopsis {
  margin: 8px 0 0;
  color: var(--text-sub);
  font-size: 12.5px;
  line-height: 1.65;
  white-space: pre-wrap;
}
.siblings {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
  margin-top: 12px;
}
.siblings strong {
  font-size: 12px;
  color: var(--text-sub);
}
.issue-overview {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin: 12px 0 10px;
}
.issue-overview > span {
  background: var(--bg-main);
  border: 1px solid var(--divider);
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 11.5px;
  color: var(--text-sub);
}
.issue-overview > span.is-zero {
  opacity: 0.65;
}
.issue-overview b {
  margin-left: 5px;
  color: var(--text-main);
}
.issue-overview .open:not(.is-zero) b {
  color: var(--warning-ink, var(--warning));
}
.verification-details {
  border-top: 1px solid var(--divider);
  padding-top: 10px;
}
.verification-details > summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--text-sub);
  font-weight: 500;
}
.verification-details > summary:hover {
  color: var(--text-main);
}
.facets {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin: 12px 0;
}
.facets article {
  padding: 12px;
  background: var(--bg-main);
  border-radius: 8px;
  border: 1px solid var(--divider);
}
.facets strong,
.facets span {
  display: block;
}
.facets span {
  color: var(--accent-ink, var(--accent));
  font-size: 11.5px;
  margin-top: 4px;
}
.facets p {
  margin: 6px 0 0;
  color: var(--text-sub);
  font-size: 12px;
  white-space: pre-wrap;
}
.nested-details {
  border-top: 1px solid var(--divider);
  padding: 8px 0;
}
.nested-details summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--text-sub);
}
.nested-details p {
  color: var(--text-sub);
  margin: 6px 0;
}
.nested-details li {
  margin: 7px 0;
  color: var(--text-main);
}
.nested-details li small {
  display: block;
  color: var(--text-faint);
}
.issue-evidence {
  border: 0;
  padding: 3px 0;
  font-size: 11px;
}
.issue-evidence summary {
  color: var(--text-faint);
}
@media (max-width: 1000px) {
  .facets {
    grid-template-columns: 1fr 1fr;
  }
}
</style>
