<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import LibraryToolbarMenu from '@/components/library/LibraryToolbarMenu.vue'
import TagEditor from '@/components/ui/TagEditor.vue'
import {useVideoTypes} from '@/composables/useVideoTypes'
import {useVideoStore} from '@/stores/video'
import {useToast} from '@/composables/useToast'
import {errorMessage,plain} from '@/utils'
const props=defineProps<{ids:string[];groups:string[];pending?:boolean;audio?:boolean;total?:number;pageCount?:number}>()
const emit=defineEmits<{changed:[];remove:[];busy:[value:boolean];all:[];allPage:[];clear:[];create:[];organize:[];move:[];exit:[];review:[]}>()
const {types}=useVideoTypes(),store=useVideoStore(),action=ref<'type'|'group'|'add'|'remove'|''>(''),category=ref(''),group=ref(''),tagList=ref<string[]>([]),busy=ref(false)
const tagSuggestions=computed(()=>(store.counts.scoped_tags||[]).map(t=>t.name))
watch(busy,value=>emit('busy',value),{flush:'sync'})
async function save(){if(props.pending||busy.value||!props.ids.length)return;busy.value=true;try{await window.baoyi.video.bulkUpdate(plain(props.ids),action.value==='type'?{category:category.value}:action.value==='group'?{collection:group.value}:action.value==='add'?{addTags:[...tagList.value]}:{removeTags:[...tagList.value]});tagList.value=[];emit('changed')}catch(cause){useToast().error(errorMessage(cause))}finally{busy.value=false}}
</script>
<template>
  <section class="bulk-panel" :aria-label="$t('批量管理')">
    <fieldset :disabled="pending || busy">
      <strong>{{ $t('已选 {p0} / {p1}',{p0:ids.length,p1:total||0}) }}</strong>
      <button v-if="pageCount && total && pageCount < total" class="btn btn--ghost" @click="emit('allPage')">{{ $t('全选本页') }}</button>
      <button class="btn btn--ghost" @click="emit('all')">{{ pageCount && total && pageCount < total ? $t('全选当前筛选全部') : $t('全选') }}</button>
      <button class="btn btn--ghost" @click="emit('clear')">{{ $t('清空') }}</button>
      <button class="btn btn--ghost" :disabled="!ids.length" @click="action=action==='type'?'':'type'">{{ $t('改类型') }} ▾</button>
      <button class="btn btn--ghost" :disabled="!ids.length" @click="action=action==='group'?'':'group'">{{ $t('设分组') }} ▾</button>
      <button class="btn btn--ghost" :disabled="!ids.length" @click="action=action==='add'?'':'add'">{{ $t('改标签') }} ▾</button>
      <button class="btn btn--ghost" :disabled="!ids.length" @click="emit('create')">{{ $t('创建合集') }}</button>
      <LibraryToolbarMenu :label="$t('整理与移动')">
        <button class="btn btn--ghost" :disabled="!ids.length" @click="emit('organize')">{{ $t('智能整理') }}</button>
        <button class="btn btn--ghost" :disabled="!ids.length" @click="emit('move')">{{ $t('统一移动') }}</button>
        <button class="btn btn--ghost" :disabled="!ids.length" @click="emit('review')">{{ $t('智能复查所选') }}</button>
      </LibraryToolbarMenu>
      <button class="btn btn--danger" :disabled="!ids.length" @click="emit('remove')">{{ $t('移除') }}</button>
      <button class="btn btn--ghost" @click="emit('exit')">{{ $t('完成') }}</button>
    </fieldset>
    <form v-if="action" @submit.prevent="save">
      <fieldset :disabled="pending || busy">
        <select v-if="action==='type'" v-model="category" :aria-label="$t('目标类型')">
          <option disabled value="">{{ $t('选择类型') }}</option>
          <option v-for="row in types" :key="row.id" :value="row.name">{{row.name}}</option>
        </select>
        <input v-else-if="action==='group'" v-model="group" list="bulk-group-options" :placeholder="$t('留空可清空分组')" maxlength="80"/>
        <template v-else>
          <select v-model="action"><option value="add">{{ $t('加标签') }}</option><option value="remove">{{ $t('移除标签') }}</option></select>
          <div class="bulk-tags">
            <TagEditor v-model="tagList" compact :suggestions="tagSuggestions" :placeholder="$t('输入标签回车添加')" />
          </div>
        </template>
        <datalist id="bulk-group-options"><option v-for="name in groups" :key="name" :value="name"/></datalist>
        <button class="btn btn--primary" :disabled="!ids.length || action==='type'&&!category || (action==='add'||action==='remove')&&!tagList.length">{{ $t('应用') }}</button>
      </fieldset>
    </form>
  </section>
</template>
<style scoped>
.bulk-panel{padding:8px 20px;border-bottom:1px solid var(--divider);font-size:12px}
fieldset{display:flex;flex-wrap:wrap;align-items:center;gap:4px;border:0;padding:0;margin:0;min-width:0}
strong{margin-right:8px;font-weight:500}
form{margin-top:8px}
.bulk-tags{flex:1 1 260px;min-width:220px;max-width:480px}
input,select{background:var(--bg-card);color:var(--text-main);border:1px solid var(--divider);padding:6px;border-radius:var(--radius-input)}
</style>
