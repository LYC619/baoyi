<script setup lang="ts">
import '@/styles/project.css'
import BaseDialog from '@/components/ui/BaseDialog.vue'

defineProps<{ title: string; busy?: boolean; wide?: boolean }>()
const emit = defineEmits<{ close: [] }>()
</script>

<template>
  <BaseDialog :title="title" :busy="busy" :wide="wide" @close="emit('close')">
    <slot />
    <template v-if="$slots.footer" #footer>
      <slot name="footer" />
    </template>
  </BaseDialog>
</template>
