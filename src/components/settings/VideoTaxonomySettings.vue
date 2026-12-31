<script setup lang="ts">
import { tr } from "../../i18n/index.ts"

import { confirmDialog } from '@/composables/useDialog'
import { errorMessage } from '@/utils'
import { computed, ref, watch } from 'vue'
import { latestOnly, STALE } from '@/composables/latestOnly'
import { useSettingsStore } from '@/stores/settings'
import { useVideoStore } from '@/stores/video'
import type { VideoTaxonomy } from '@/types/video-taxonomy'
import '@/styles/workspace.css'
const props = defineProps<{ section: 'groups' | 'tags'; hentai: boolean }>()
const emit = defineEmits<{ updated: [] }>()
const data = ref<VideoTaxonomy>({ groups: [], tags: [], works: [] }), selected = ref<string[]>([]), name = ref(''), error = ref(''), message = ref(''), busy = ref(false)
const settings = useSettingsStore()
const scope = ref<'video' | 'audio' | 'hentai'>(props.hentai ? 'hentai' : 'video')
watch(()=>settings.settings.hide_hentai,hidden=>{if(hidden&&scope.value==='hentai'){data.value={groups:[],tags:[],works:[]};selected.value=[];scope.value='video'}},{flush:'sync'})
const store = useVideoStore()
const scopeName = computed(() => scope.value === 'audio' ? tr('音频') : scope.value === 'hentai' ? tr('里番') : tr('影视'))
const label = computed(() => props.section === 'tags' ? tr('标签') : scope.value === 'audio' ? tr('歌单') : tr('分组'))
const description = computed(() => {
  if (props.section === 'groups') return scope.value === 'audio' ? tr('删除歌单只会取消分组，音频文件会保留。') : tr('分组不移动磁盘文件；删除分组后作品回到未分组。')
  if (scope.value === 'hentai') return tr('标签修改同时更新作品、来源标签与分集标签。')
  return scope.value === 'audio' ? tr('标签修改同时更新音频作品和曲目标签。') : tr('标签修改同时更新作品和分集标签。')
})
const readTaxonomy = latestOnly(() => window.baoyi.video.taxonomy(scope.value))
async function load() {
  const result = await readTaxonomy()
  if (result !== STALE) data.value = result
}
watch(scope, () => {
  data.value = {groups:[],tags:[],works:[]}
  selected.value = []
  name.value = message.value = error.value = ''
  void load().catch(cause => { error.value = errorMessage(cause) })
}, {immediate:true,flush:'sync'})
async function edit(from: string | null, to: string | null) {
  if (busy.value || (to !== null && (!to.trim() || from === to.trim()))) return
  if (from !== null && !(await confirmDialog({ title: to === null ? tr("移除{p0}「{p1}」？", {p0: (label.value), p1: (from || tr('未分组'))}) : tr("修改{p0}「{p1}」？", {p0: (label.value), p1: (from || tr('未分组'))}), message: to === null ? tr("作品记录与本地原文件均会保留。") : tr("将改为「{p0}」，同名{p1}会自动合并。", {p0: (to), p1: (label.value)}), confirmText: to === null ? tr("确认移除") : tr("确认修改"), tone: to === null ? 'danger' : 'default' }))) return
  busy.value = true; error.value = ''; message.value = ''
  try {
    const count = await window.baoyi.video.editTaxonomy({ scope:scope.value, hentai: scope.value === 'hentai', field: props.section, from, to, ...(from === null ? { ids: [...selected.value] } : {}) })
    const currentScope = store.inHentaiScope ? 'hentai' : store.inAudioScope ? 'audio' : 'video'
    if (currentScope === scope.value && from !== null) {
      if (props.section === 'tags' && store.tag === from) store.tag = to?.trim() || ''
      const kind = props.section === 'tags' ? 'tag' : 'collection'
      if (store.selection.kind === kind && store.selection.value === from) {
        const { category, type } = store.selection
        if (to) store.select({kind,value:to.trim(),category,type})
        else store.select({kind:'group',value:'all',category,type})
      }
    }
    await load(); await store.reload(); message.value = tr("已更新 {p0} 个作品", {p0: (count)}); name.value = ''; emit('updated')
  } catch (cause) { error.value = errorMessage(cause) } finally { busy.value = false }
}
</script>
<template>
  <section class="ws ws-card">
    <label v-if="!hentai">{{ $t('管理范围') }}<select v-model="scope" :disabled="busy"><option value="video">{{ $t('影视') }}</option><option value="audio">{{ $t('音频') }}</option><option v-if="!settings.settings.hide_hentai" value="hentai">{{ $t('里番') }}</option></select></label>
    <h2>{{ scopeName }}{{ label }}</h2>
    <p class="ws-muted">{{ $t('仅管理{p0}，包含已归档作品。{p1}', {p0: scope === 'video' ? $t('普通影视') : scopeName, p1: description}) }}</p>
    <p v-if="error" class="ws-error" role="alert">{{ $systemMessage(error) }}</p><p v-if="message" role="status">{{ message }}</p>
    <div v-for="row in data[section]" :key="row.name" class="manage-row">
      <input :value="row.name" :placeholder="$t('未分组')" :aria-label="$t('重命名{p0} {p1}', {p0: label, p1: row.name || $t('未分组')})" :disabled="busy" @change="edit(row.name, ($event.target as HTMLInputElement).value)" />
      <span>{{ $t("{p0} 个作品", {p0: (row.count)}) }}</span><button class="ws-button" :disabled="busy || !row.name" @click="edit(row.name, null)">{{ $t("删除") }}</button>
    </div>
    <p v-if="!data[section].length" class="ws-muted">{{ $t("暂无{p0}。", {p0: (label)}) }}</p>
    <h3>{{ $t("为作品指定{p0}", {p0: (label)}) }}</h3><p class="ws-muted">{{ $t("选择作品后输入新{p0}或已有名称。", {p0: (label)}) }}</p>
    <div class="works"><label v-for="work in data.works" :key="work.id"><input v-model="selected" type="checkbox" :value="work.id" :disabled="busy" />{{ work.name }}</label></div>
    <div class="ws-toolbar"><input v-model="name" :placeholder="$t('{p0}名称', {p0: label})" :aria-label="$t('{p0}名称', {p0: label})" maxlength="80" :disabled="busy" /><button class="ws-button primary" :disabled="busy || !selected.length || !name.trim()" @click="edit(null, name)">{{ $t("应用到所选（{p0}）", {p0: (selected.length)}) }}</button></div>
  </section>
</template>
<style scoped>h2{font-size:18px;margin:0 0 12px}h3{margin-top:28px}.manage-row{display:flex;gap:10px;align-items:center;margin:12px 0}.manage-row input{min-width:0;flex:1}.manage-row span{color:var(--text-faint)}.works{max-height:260px;overflow:auto;margin:16px 0}.works label{display:flex;gap:8px;padding:6px 0}</style>
