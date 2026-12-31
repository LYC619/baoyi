<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { X } from 'lucide-vue-next'

const props = defineProps<{
  title: string
  busy?: boolean
  wide?: boolean
}>()

const emit = defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>()
let pressedBackdrop = false

function isOutsideDialog(e: PointerEvent, el: HTMLDialogElement): boolean {
  const r = el.getBoundingClientRect()
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
}

function onPointerDown(e: PointerEvent): void {
  const el = dialog.value
  pressedBackdrop = Boolean(el && isOutsideDialog(e, el))
}

function onPointerUp(e: PointerEvent): void {
  const el = dialog.value
  const shouldClose = pressedBackdrop && Boolean(el && isOutsideDialog(e, el))
  pressedBackdrop = false
  if (shouldClose && !props.busy) emit('close')
}

onMounted(() => dialog.value?.showModal())
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="baoyi-modal pj-modal"
      :class="{ 'baoyi-modal--wide': wide, 'pj-modal-wide': wide }"
      :aria-label="title"
      @cancel.prevent="!busy && emit('close')"
      @pointerdown="onPointerDown"
      @pointerup="onPointerUp"
    >
      <header class="baoyi-modal__head">
        <h2>{{ title }}</h2>
        <button
          type="button"
          class="baoyi-modal__close pj-icon"
          :disabled="busy"
          :aria-label="$t('关闭对话框')"
          @click="emit('close')"
        >
          <X :size="20" />
        </button>
      </header>
      <div class="baoyi-modal__body pj-modal-body">
        <slot />
      </div>
      <footer v-if="$slots.footer" class="baoyi-modal__foot">
        <slot name="footer" />
      </footer>
    </dialog>
  </Teleport>
</template>

<style scoped>
.baoyi-modal {
  margin: auto;
  width: min(560px, calc(100vw - 32px));
  max-height: calc(100vh - 48px);
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  background: var(--bg-elevated);
  color: var(--text-main);
  box-shadow: var(--shadow-pop);
  overflow: hidden;
}
.baoyi-modal[open] {
  display: flex;
  flex-direction: column;
}
.baoyi-modal--wide {
  width: min(820px, calc(100vw - 32px));
}
.baoyi-modal::backdrop {
  background: var(--backdrop-scrim);
  backdrop-filter: blur(2px);
}
.baoyi-modal__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--divider);
}
.baoyi-modal__head h2 {
  margin: 0;
  font-size: var(--fs-title);
  font-weight: 600;
  color: var(--text-main);
}
.baoyi-modal__close {
  width: 30px;
  height: 30px;
  border-radius: var(--radius-btn);
  display: grid;
  place-items: center;
  color: var(--text-sub);
}
.baoyi-modal__close:hover:not(:disabled) {
  background: var(--hover-surface);
  color: var(--text-main);
}
.baoyi-modal__body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 16px 18px;
}
.baoyi-modal__foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--divider);
}
</style>
