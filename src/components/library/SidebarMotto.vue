<script setup lang="ts">
import { computed, ref } from 'vue'
import { tr } from '@/i18n'

export type MottoModule = 'software' | 'game' | 'video' | 'image' | 'document'

const props = defineProps<{ module: MottoModule }>()

type MottoFactory = () => { text: string; from: string }

const POOLS: Record<MottoModule, MottoFactory[]> = {
  software: [
    () => ({ text: tr('少则得，多则惑。'), from: tr('《道德经》第二十二章') }),
    () => ({ text: tr('知止而后有定。'), from: tr('《大学》') }),
    () => ({ text: tr('圣人抱一为天下式。'), from: tr('《道德经》第二十二章') }),
    () => ({ text: tr('工欲善其事，必先利其器。'), from: tr('《论语·卫灵公》') })
  ],
  game: [
    () => ({ text: tr('志于道，据于德，依于仁，游于艺。'), from: tr('《论语·述而》') }),
    () => ({ text: tr('一张一弛，文武之道也。'), from: tr('《礼记·杂记下》') }),
    () => ({ text: tr('乐而不淫，哀而不伤。'), from: tr('《论语·八佾》') }),
    () => ({ text: tr('万物静观皆自得，四时佳兴与人同。'), from: tr('程颢《秋日偶成》') })
  ],
  video: [
    () => ({ text: tr('观古今于须臾，抚四海于一瞬。'), from: tr('陆机《文赋》') }),
    () => ({ text: tr('目既往还，心亦吐纳。'), from: tr('刘勰《文心雕龙》') }),
    () => ({ text: tr('静故了群动，空故纳万境。'), from: tr('苏轼《送参寥师》') }),
    () => ({ text: tr('余音绕梁，三日不绝。'), from: tr('《列子·汤问》') })
  ],
  image: [
    () => ({ text: tr('外师造化，中得心源。'), from: tr('张璪') }),
    () => ({ text: tr('澄怀观道，卧以游之。'), from: tr('宗炳《画山水序》') }),
    () => ({ text: tr('烟云供养，咫尺千里。'), from: tr('董其昌《画禅室随笔》') }),
    () => ({ text: tr('画者，心印也。'), from: tr('王维《山水论》') })
  ],
  document: [
    () => ({ text: tr('知止而后有定，定而后能静。'), from: tr('《大学》') }),
    () => ({ text: tr('博观而约取，厚积而薄发。'), from: tr('苏轼《杂说送张琥》') }),
    () => ({ text: tr('旧书不厌百回读，熟读深思子自知。'), from: tr('苏轼《送安惇秀才失解西归》') }),
    () => ({ text: tr('每有会意，便欣然忘食。'), from: tr('陶渊明《五柳先生传》') })
  ]
}

const seed = Math.floor(Math.random() * 100)
const index = ref(seed)
const pool = computed(() => POOLS[props.module] || POOLS.software)
const current = computed(() => pool.value[index.value % pool.value.length]())

function next() {
  index.value = (index.value + 1) % pool.value.length
}
</script>

<template>
  <footer class="sidebar-motto">
    <button
      type="button"
      class="sidebar-motto__btn"
      :title="$t('点击换一句')"
      @click="next"
    >
      <p class="sidebar-motto__text">{{ current.text }}</p>
      <p class="sidebar-motto__from">——{{ current.from }}</p>
    </button>
  </footer>
</template>

<style scoped>
.sidebar-motto {
  flex: none;
  border-top: 1px solid var(--divider);
}
.sidebar-motto .sidebar-motto__btn {
  display: block;
  width: 100%;
  padding: 12px 12px 10px;
  border-radius: 0;
  text-align: left;
  font-family: var(--font-display);
  color: var(--text-sub);
  overflow-wrap: anywhere;
  transition: color var(--t-fast) ease, background var(--t-fast) ease;
}
.sidebar-motto .sidebar-motto__btn:hover:not(.active) {
  color: var(--text-main);
  background: var(--hover-surface);
}
.sidebar-motto__text {
  margin: 0;
  font-size: 12.5px;
  letter-spacing: 0.8px;
  line-height: 1.68;
}
.sidebar-motto__from {
  margin: 4px 0 0;
  font-size: 11px;
  color: var(--text-faint);
}
</style>
