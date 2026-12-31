<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ChevronLeft, ChevronRight } from 'lucide-vue-next'

const props = withDefaults(
  defineProps<{
    total: number
    page: number
    pageSize: number
    pageSizes?: number[]
  }>(),
  {
    pageSizes: () => [48, 60, 100]
  }
)

const emit = defineEmits<{
  'update:page': [page: number]
  'update:pageSize': [size: number]
}>()

const totalPages = computed(() => Math.max(1, Math.ceil(props.total / Math.max(1, props.pageSize))))
const minPageSize = computed(() => Math.min(...(props.pageSizes.length ? props.pageSizes : [props.pageSize])))
const visible = computed(() => props.total > minPageSize.value)
const jumpText = ref(String(props.page))

watch(
  () => props.page,
  (p) => {
    jumpText.value = String(p)
  }
)

const pageNumbers = computed<Array<number | 'ellipsis'>>(() => {
  const total = totalPages.value
  const current = props.page
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1)
  const out: Array<number | 'ellipsis'> = [1]
  const left = Math.max(2, current - 1)
  const right = Math.min(total - 1, current + 1)
  if (left > 2) out.push('ellipsis')
  for (let i = left; i <= right; i++) out.push(i)
  if (right < total - 1) out.push('ellipsis')
  out.push(total)
  return out
})

function goTo(target: number): void {
  const clamped = Math.max(1, Math.min(totalPages.value, Math.round(target)))
  if (clamped !== props.page) emit('update:page', clamped)
  jumpText.value = String(clamped)
}

function submitJump(): void {
  const num = Number.parseInt(jumpText.value.trim(), 10)
  if (Number.isFinite(num)) goTo(num)
  else jumpText.value = String(props.page)
}

function onPageSizeChange(event: Event): void {
  const next = Number((event.target as HTMLSelectElement).value)
  if (Number.isFinite(next) && next > 0) {
    emit('update:pageSize', next)
    emit('update:page', 1)
  }
}
</script>

<template>
  <nav v-if="visible" class="pagination-bar" :aria-label="$t('分页导航')">
    <span class="pagination-bar__total">{{ $t('共 {p0} 项', { p0: total }) }}</span>

    <div class="pagination-bar__pages">
      <button
        type="button"
        class="pagination-bar__btn"
        :disabled="page <= 1"
        :title="$t('上一页')"
        :aria-label="$t('上一页')"
        @click="goTo(page - 1)"
      >
        <ChevronLeft :size="15" />
      </button>

      <template v-for="(entry, idx) in pageNumbers" :key="`${entry}-${idx}`">
        <span v-if="entry === 'ellipsis'" class="pagination-bar__ellipsis" aria-hidden="true">…</span>
        <button
          v-else
          type="button"
          class="pagination-bar__btn"
          :class="{ 'pagination-bar__btn--active': entry === page }"
          :aria-current="entry === page ? 'page' : undefined"
          @click="goTo(entry)"
        >
          {{ entry }}
        </button>
      </template>

      <button
        type="button"
        class="pagination-bar__btn"
        :disabled="page >= totalPages"
        :title="$t('下一页')"
        :aria-label="$t('下一页')"
        @click="goTo(page + 1)"
      >
        <ChevronRight :size="15" />
      </button>
    </div>

    <div class="pagination-bar__controls">
      <label class="pagination-bar__size">
        <span>{{ $t('每页') }}</span>
        <select :value="pageSize" :aria-label="$t('每页条数')" @change="onPageSizeChange">
          <option v-for="size in pageSizes" :key="size" :value="size">{{ size }}</option>
        </select>
      </label>

      <form class="pagination-bar__jump" @submit.prevent="submitJump">
        <span>{{ $t('跳至') }}</span>
        <input
          v-model="jumpText"
          type="text"
          inputmode="numeric"
          :aria-label="$t('跳转页码')"
          @blur="submitJump"
        />
        <span>/ {{ totalPages }}</span>
      </form>
    </div>
  </nav>
</template>

<style scoped>
.pagination-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
  padding: 12px 4px 6px;
  margin-top: 12px;
  border-top: 1px solid var(--divider);
  font-size: var(--fs-tag);
  color: var(--text-sub);
}
.pagination-bar__total {
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
}
.pagination-bar__pages {
  display: flex;
  align-items: center;
  gap: 4px;
}
.pagination-bar__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  height: 28px;
  padding: 0 7px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--divider);
  background: var(--bg-card);
  color: var(--text-sub);
  font-variant-numeric: tabular-nums;
  transition: background var(--t-fast) ease, border-color var(--t-fast) ease, color var(--t-fast) ease;
}
.pagination-bar__btn:hover:not(:disabled) {
  background: var(--hover-surface);
  border-color: var(--divider-strong);
  color: var(--text-main);
}
.pagination-bar__btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.pagination-bar__btn--active {
  background: var(--active-surface);
  border-color: color-mix(in srgb, var(--accent) 50%, transparent);
  color: var(--accent-ink);
  font-weight: 500;
}
.pagination-bar__ellipsis {
  padding: 0 4px;
  color: var(--text-faint);
}
.pagination-bar__controls {
  display: flex;
  align-items: center;
  gap: 12px;
}
.pagination-bar__size,
.pagination-bar__jump {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.pagination-bar__size select,
.pagination-bar__jump input {
  height: 28px;
  padding: 0 6px;
  border-radius: var(--radius-input);
  border: 1px solid var(--divider);
  background: var(--bg-card);
  color: var(--text-main);
  font-size: var(--fs-tag);
  font-variant-numeric: tabular-nums;
}
.pagination-bar__jump input {
  width: 44px;
  text-align: center;
}
</style>
