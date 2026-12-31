<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import { latestOnly, STALE } from '@/composables/latestOnly'
import { useToast } from '@/composables/useToast'
import { errorMessage } from '@/utils'
import { computed,onMounted,onBeforeUnmount,ref,watch } from 'vue'
import { Search, ArrowLeft, Download } from 'lucide-vue-next'
import { useImageStore } from '@/stores/image'
import SourceCover from './SourceCover.vue'
import type { ImageSourceWork,ImageSourceChapter,ImageSourceRank,ImageSourceSort } from '@/types/image'
type BrowseMode='search'|'favorites'|'ranking'
const props=defineProps<{active:boolean}>()
const store=useImageStore(),logged=ref(false),account=ref(''),password=ref(''),busy=ref(false),error=ref(''),query=ref(''),page=ref(1),total=ref(0)
const mode=ref<BrowseMode>('search'),sort=ref<ImageSourceSort>('dd'),period=ref<ImageSourceRank>('H24'),searched=ref(false),activeQuery=ref('')
const results=ref<ImageSourceWork[]>([]),detail=ref<{work:ImageSourceWork;chapters:ImageSourceChapter[]}|null>(null),selected=ref<string[]>([]),group=ref(''),message=ref('')
const selectedWorks=ref<string[]>([]),root=ref(''),targetLocked=ref(false),rootManuallyChosen=ref(false)
const HISTORY_KEY='baoyi.pica.searchHistory'
function readHistory():string[]{try{const raw=localStorage.getItem(HISTORY_KEY);const arr=raw?JSON.parse(raw):[];return Array.isArray(arr)?arr.filter((v):v is string=>typeof v==='string'&&!!v.trim()).slice(0,10):[]}catch{return []}}
const searchHistory=ref<string[]>(readHistory())
function saveHistory(term:string){const clean=term.trim();if(!clean)return;const next=[clean,...searchHistory.value.filter(item=>item!==clean)].slice(0,10);searchHistory.value=next;try{localStorage.setItem(HISTORY_KEY,JSON.stringify(next))}catch{/* best-effort */}}
function removeHistory(term:string){searchHistory.value=searchHistory.value.filter(item=>item!==term);try{localStorage.setItem(HISTORY_KEY,JSON.stringify(searchHistory.value))}catch{/* best-effort */}}
function clearHistory(){searchHistory.value=[];try{localStorage.removeItem(HISTORY_KEY)}catch{/* best-effort */}}
function useHistory(term:string){query.value=term;void search()}
watch(group,()=>{if(!targetLocked.value&&!rootManuallyChosen.value)void target(detail.value?.work.id||'')})
let requestScope = new AbortController(), disposed=false
function beginRequest(){requestScope.abort();requestScope=new AbortController();return requestScope.signal}
const readTarget=latestOnly((id:string|null)=>id===null?Promise.resolve(null):window.baoyi.image.downloadTarget('pica',id,group.value||null))
const readOwned=latestOnly((ids:string[])=>ids.length?window.baoyi.image.sourceOwned(ids):Promise.resolve({owned:[],queued:[],chapters:{}}))
const readWork=latestOnly((id:string)=>window.baoyi.image.sourceDetail(id))
const readBrowse=latestOnly((at:number)=>mode.value==='favorites'?window.baoyi.image.sourceFavorites(at,sort.value):mode.value==='ranking'?window.baoyi.image.sourceRanking(period.value):window.baoyi.image.sourceSearch(activeQuery.value,at))
async function target(id=''){const {signal}=requestScope;const value=await readTarget(id);if(value===STALE||!value||disposed||signal.aborted)return;targetLocked.value=value.locked;if(value.locked){root.value=value.root;group.value=value.groupId||''}else if(!rootManuallyChosen.value){root.value=value.root}}
async function chooseRoot(){try{const value=await window.baoyi.image.chooseDownloadRoot('pica',root.value);if(value&&!disposed){void readTarget(null);root.value=value;rootManuallyChosen.value=true}}catch(cause){error.value=errorMessage(cause)}}
watch(()=>props.active,active=>{if(!active){beginRequest();busy.value=false}else void initialize()})
onBeforeUnmount(()=>{disposed=true;requestScope.abort();unsubscribeJobs()})
const unsubscribeJobs=window.baoyi.image.onJobsChanged(()=>void refreshOwned())
const owned=ref<string[]>([]),queued=ref<string[]>([]),ownedChapters=ref<Record<string,string[]>>({})
const selectableResults=computed(()=>results.value.filter(work=>!owned.value.includes(work.id)))
const unownedDetailChapters=computed(()=>detail.value?detail.value.chapters.filter(c=>!ownedChapters.value[detail.value!.work.id]?.includes(c.id)):[])
const sourceState=(workId:string)=>owned.value.includes(workId)?tr("已入库"):queued.value.includes(workId)?tr("下载中"):''
async function refreshOwned(){
  const {signal}=requestScope
  const ids=[...new Set([...results.value.map(work=>work.id),...(detail.value?[detail.value.work.id]:[])])]
  try{const state=await readOwned(ids);if(state===STALE||disposed||signal.aborted)return;owned.value=state.owned;queued.value=state.queued;ownedChapters.value=state.chapters}
  catch (cause) { useToast().error(errorMessage(cause)) }
}
async function downloadBatch(){
  if(busy.value)return
  const signal=beginRequest();busy.value=true;error.value='';message.value=''
  try {const result=await window.baoyi.image.downloadBatch([...selectedWorks.value],group.value||null,root.value);if(result&&!signal.aborted&&!disposed){message.value=tr("已加入 {p0} 部，跳过已入库或排队的 {p1} 部。", {p0: (result.enqueued), p1: (result.skipped)});error.value=result.errors.join('\n');selectedWorks.value=[]}}
  catch(cause){if(!signal.aborted)error.value=errorMessage(cause)}finally{if(!signal.aborted)busy.value=false}
}
async function login(){const signal=beginRequest();busy.value=true;error.value='';try{await window.baoyi.image.sourceLogin(account.value,password.value);if(!signal.aborted&&!disposed)logged.value=true}catch(cause){if(!signal.aborted)error.value=errorMessage(cause)}finally{password.value='';if(!signal.aborted)busy.value=false}}
async function logout(){const signal=beginRequest();busy.value=true;error.value='';try{await window.baoyi.image.sourceLogout();if(signal.aborted||disposed)return;logged.value=false;results.value=[];detail.value=null;total.value=0;mode.value='search';searched.value=false;query.value='';activeQuery.value='';message.value=''}catch(cause){if(!signal.aborted)error.value=errorMessage(cause)}finally{if(!signal.aborted)busy.value=false}}
async function browse(at=1){
  if(busy.value)return
  const signal=beginRequest();busy.value=true;error.value='';detail.value=null;message.value='';results.value=[];total.value=0;selectedWorks.value=[]
  try{
    const response=await readBrowse(at)
    if(response===STALE||disposed||signal.aborted)return;results.value=response.items;page.value=at;total.value=response.pages;searched.value=true;await refreshOwned()
  }catch(cause){if(!signal.aborted)error.value=errorMessage(cause)}finally{if(!signal.aborted)busy.value=false}
}
async function switchMode(next:BrowseMode){
  if(busy.value)return
  beginRequest();try{await target()}catch(cause){error.value=errorMessage(cause);return}
  mode.value=next;detail.value=null;results.value=[];total.value=0;page.value=1;error.value='';message.value='';searched.value=false
  if(next!=='search'||activeQuery.value)await browse()
}
async function search(){if(!query.value.trim()||busy.value)return;try{await target()}catch(cause){error.value=errorMessage(cause);return}mode.value='search';activeQuery.value=query.value.trim();saveHistory(activeQuery.value);await browse()}
async function open(work:ImageSourceWork){const signal=beginRequest();busy.value=true;error.value='';message.value='';selected.value=[];rootManuallyChosen.value=false;try{const value=await readWork(work.id);if(value===STALE||disposed||signal.aborted)return;detail.value=value;await refreshOwned();if(signal.aborted||disposed)return;selected.value=value.chapters.filter(c=>!ownedChapters.value[work.id]?.includes(c.id)).map(c=>c.id);await target(work.id)}catch(cause){if(!signal.aborted)error.value=errorMessage(cause)}finally{if(!signal.aborted)busy.value=false}}
async function download(){if(!detail.value||busy.value)return;const signal=beginRequest();busy.value=true;error.value='';try{const job=await window.baoyi.image.download(detail.value.work.id,[...selected.value],group.value||null,root.value);if(job&&!signal.aborted&&!disposed)message.value=tr("已加入下载队列。完成后会自动加入漫画书架。")}catch(cause){if(!signal.aborted)error.value=errorMessage(cause)}finally{if(!signal.aborted)busy.value=false}}
async function initialize(){const signal=beginRequest();busy.value=true;try{const status=await window.baoyi.image.sourceStatus();if(signal.aborted||disposed)return;logged.value=status;await target(detail.value?.work.id)}catch(cause){if(!signal.aborted)error.value=errorMessage(cause)}finally{if(!signal.aborted)busy.value=false}}
onMounted(initialize)
watch(()=>store.items,()=>void refreshOwned())
</script>
<template><section class="pica-source">
  <form v-if="!logged" class="source-login" @submit.prevent="login"><label class="im-field">{{ $t("用户名") }}<input v-model="account" type="text" autocomplete="username" required/></label><label class="im-field">{{ $t("密码") }}<input v-model="password" type="password" autocomplete="current-password" required/></label><p>{{ $t("使用图片设置中的网络与代理配置。登录状态由系统加密保存，密码不保留。") }}</p><button class="im-button im-primary" :disabled="busy">{{busy?$t('登录中…'):$t('登录哔咔')}}</button></form>
  <template v-else>
    <div class="source-target"><label>{{ $t("存放根目录") }}<output>{{root||$t('请先选择存放位置')}}</output></label><button class="im-button" :disabled="busy||targetLocked" @click="chooseRoot">{{ $t("更改") }}</button><small v-if="targetLocked">{{ $t("补章沿用原位置") }}</small></div>
    <nav class="source-tabs" :aria-label="$t('哔咔浏览方式')">
      <button class="im-button" :class="{'im-primary':mode==='search'}" :aria-pressed="mode==='search'" :disabled="busy" @click="switchMode('search')">{{ $t("搜索") }}</button>
      <button class="im-button" :class="{'im-primary':mode==='favorites'}" :aria-pressed="mode==='favorites'" :disabled="busy" @click="switchMode('favorites')">{{ $t("我的收藏") }}</button>
      <button class="im-button" :class="{'im-primary':mode==='ranking'}" :aria-pressed="mode==='ranking'" :disabled="busy" @click="switchMode('ranking')">{{ $t("排行榜") }}</button>
      <button class="im-button source-logout" :disabled="busy" @click="logout">{{ $t("退出登录") }}</button>
    </nav>
    <template v-if="detail">
      <button class="im-icon" :disabled="busy" @click="beginRequest();detail=null;error='';message='';target().catch(cause=>{error=errorMessage(cause)})"><ArrowLeft :size="16"/>{{ $t("返回列表") }}</button>
      <div class="source-detail-heading"><SourceCover :url="detail.work.coverUrl" :title="detail.work.title"/><div><h3>{{detail.work.title}}<small v-if="sourceState(detail.work.id)" class="source-flag" :class="{'source-flag--queued':!owned.includes(detail.work.id)}">{{sourceState(detail.work.id)}}</small></h3><p class="source-meta">{{ $t("{p0} · {p1} 页 · {p2}", {p0: (detail.work.author||$t('作者未标注')), p1: (detail.work.pages), p2: (detail.work.finished?$t('完结'):$t('连载中'))}) }}</p><p class="source-meta">{{detail.work.tags.join(' · ')}}</p></div></div>
      <p class="source-description">{{detail.work.description}}</p><div class="source-selection"><label><input type="checkbox" :disabled="!unownedDetailChapters.length" :checked="unownedDetailChapters.length>0&&selected.length===unownedDetailChapters.length" @change="selected=($event.target as HTMLInputElement).checked?unownedDetailChapters.map(c=>c.id):[]"/>{{ $t("全选章节") }}</label><span>{{ $t("已选 {p0} 章", {p0: (selected.length)}) }}</span></div><div class="source-chapters"><label v-for="chapter in detail.chapters" :key="chapter.id" :class="{owned:ownedChapters[detail.work.id]?.includes(chapter.id)}"><input v-model="selected" type="checkbox" :disabled="ownedChapters[detail.work.id]?.includes(chapter.id)" :value="chapter.id"/>{{chapter.title}}<small v-if="ownedChapters[detail.work.id]?.includes(chapter.id)" class="source-flag">{{ $t("已入库") }}</small></label></div><p v-if="!detail.chapters.length" class="source-meta">{{ $t("暂无可下载章节。") }}</p><p class="source-meta">{{targetLocked?$t('补章写入原作品目录。'):$t('每部作品自动创建独立子目录，下载完成后加入书架。')}}</p><footer><select v-model="group" :disabled="targetLocked||busy" :aria-label="$t('下载漫画分类')"><option value="">{{ $t("未分类") }}</option><option v-for="g in store.groups.filter(g=>!g.hidden && g.type==='comic')" :key="g.id" :value="g.id">{{g.name}}</option></select><button class="im-button im-primary" :disabled="busy||!selected.length||!root" @click="download"><Download :size="17"/>{{ $t("加入下载") }}</button></footer><p v-if="message" role="status">{{message}}</p>
    </template>
    <template v-else>
      <template v-if="mode==='search'">
        <form class="source-search" @submit.prevent="search"><Search :size="18"/><input v-model="query" :placeholder="$t('搜索漫画名称、作者…')" :aria-label="$t('搜索哔咔')"/><button class="im-button im-primary" :disabled="busy||!query.trim()">{{ $t("搜索作品") }}</button></form>
        <div v-if="searchHistory.length" class="source-history"><span class="source-history__label">{{ $t("最近搜索") }}</span><span v-for="term in searchHistory" :key="term" class="source-history__chip"><button type="button" class="source-history__term" :disabled="busy" @click="useHistory(term)">{{ term }}</button><button type="button" class="source-history__rm" :aria-label="$t('删除搜索记录 {p0}', {p0: term})" @click="removeHistory(term)">×</button></span><button type="button" class="source-history__clear" @click="clearHistory">{{ $t("清空") }}</button></div>
      </template>
      <div v-else class="source-filters"><label v-if="mode==='favorites'">{{ $t("收藏排序") }}<select v-model="sort" :aria-label="$t('收藏排序')" :disabled="busy" @change="browse()"><option value="dd">{{ $t("最新收藏") }}</option><option value="da">{{ $t("最早收藏") }}</option></select></label><label v-else>{{ $t("榜单周期") }}<select v-model="period" :aria-label="$t('榜单周期')" :disabled="busy" @change="browse()"><option value="H24">{{ $t("日榜") }}</option><option value="D7">{{ $t("周榜") }}</option><option value="D30">{{ $t("月榜") }}</option></select></label><button class="im-button" :disabled="busy" @click="browse(page)">{{ $t("刷新") }}</button></div>
      <div v-if="results.length" class="source-batch"><label><input type="checkbox" :disabled="busy||!selectableResults.length" :checked="selectableResults.length>0&&selectedWorks.length===selectableResults.length" @change="selectedWorks=($event.target as HTMLInputElement).checked?selectableResults.map(w=>w.id):[]"/>{{ $t("全选当前页") }}</label><span>{{ $t("已选 {p0} 部", {p0: (selectedWorks.length)}) }}</span><select v-model="group" :aria-label="$t('批量下载分类')"><option value="">{{ $t("未分类") }}</option><option v-for="g in store.groups.filter(g=>!g.hidden && g.type==='comic')" :key="g.id" :value="g.id">{{g.name}}</option></select><button class="im-button im-primary" :disabled="busy||!selectedWorks.length||!root" @click="downloadBatch">{{ $t("批量下载（{p0}）", {p0: (selectedWorks.length)}) }}</button></div>
      <div class="source-results"><article v-for="(work,index) in results" :key="work.id"><input v-model="selectedWorks" :value="work.id" type="checkbox" :aria-label="$t('选择下载 ')+work.title" :disabled="busy||owned.includes(work.id)"/><button :disabled="busy" @click="open(work)"><div class="source-cover-wrap"><SourceCover :url="work.coverUrl" :title="work.title"/><small v-if="sourceState(work.id)" class="source-flag source-flag--badge" :class="{'source-flag--queued':!owned.includes(work.id)}">{{sourceState(work.id)}}</small></div><div class="source-card-copy"><small v-if="mode==='ranking'" class="source-rank">{{ $t("第 {p0} 名", {p0: (index+1)}) }}</small><strong>{{work.title}}</strong><span class="source-card-meta">{{ $t("{p0} · {p1} 章 · {p2}", {p0: (work.author||$t('作者未标注')), p1: (work.chapters), p2: (work.finished?$t('完结'):$t('连载中'))}) }}</span><small class="source-card-tags">{{work.tags.join(' · ')}}</small></div></button></article></div><p v-if="message" role="status">{{message}}</p>
      <div v-if="total>0&&mode!=='ranking'" class="source-pagination"><button class="im-button" :disabled="page<=1||busy" @click="browse(page-1)">{{ $t("上一页") }}</button><span>{{page}} / {{total}}</span><button class="im-button" :disabled="page>=total||busy" @click="browse(page+1)">{{ $t("下一页") }}</button></div>
      <p v-if="!busy&&!results.length&&!error" class="source-meta">{{mode==='favorites'?$t('账号暂无收藏作品。'):mode==='ranking'?$t('当前榜单暂无作品。'):searched?$t('没有找到匹配的作品。'):$t('输入名称搜索，或查看账号收藏和排行榜。')}}</p>
    </template>
  </template><p v-if="busy" class="source-meta" role="status">{{ $t("正在连接来源…") }}</p><p v-if="error" class="im-error" role="alert">{{$systemMessage(error)}} <button v-if="logged&&!detail&&(mode!=='search'||activeQuery)" class="im-button" :disabled="busy" @click="browse(page)">{{ $t("重试") }}</button></p>
</section></template>
<style scoped>
.source-target{display:flex;align-items:center;gap:12px;padding:12px;border:1px solid var(--divider);border-radius:8px;margin-bottom:16px}
.source-target label{min-width:0;flex:1;font-size:12px;color:var(--text-sub)}
.source-target output{display:block;overflow-wrap:anywhere;color:var(--text-main);margin-top:5px}
.source-dialog{width:820px}
.source-login{max-width:400px;margin:0 auto}
.source-login p,.source-meta{color:var(--text-sub);line-height:1.7;font-size:12px}
.source-tabs,.source-filters{display:flex;align-items:center;gap:9px;margin-bottom:18px;flex-wrap:wrap}
.source-logout{margin-left:auto}
.source-filters{justify-content:space-between}
.source-search{display:flex;align-items:center;gap:9px;margin-bottom:22px}
.source-search>input{flex:1;min-width:0}
.source-batch{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:16px;font-size:12px;color:var(--text-sub)}
.source-batch label{display:flex;gap:7px}
.source-batch .im-primary{margin-left:auto}
.source-results{display:grid;grid-template-columns:repeat(auto-fill,minmax(145px,1fr));gap:20px 16px}
.source-results article{position:relative;min-width:0}
.source-results article>input{position:absolute;top:8px;left:8px;z-index:2;width:17px;height:17px;border-radius:4px;box-shadow:0 0 0 3px var(--media-scrim,rgba(12,14,19,.68));background:var(--media-scrim,rgba(12,14,19,.68));accent-color:var(--accent)}
.source-results article>button{display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;width:100%;height:100%;text-align:left;padding:0;border:0;border-radius:7px;background:transparent;color:var(--text-main);min-width:0;gap:8px}
.source-results article>button:hover :deep(.source-cover){box-shadow:0 0 0 1.5px var(--accent);border-color:var(--accent)}
.source-cover-wrap{position:relative;width:100%;flex:none}
.source-results :deep(.source-cover){width:100%;height:auto;aspect-ratio:3/4;flex:none;border-radius:7px;background:var(--hover-surface);border:1px solid var(--divider)}
.source-card-copy{display:flex;flex-direction:column;gap:4px;padding:0 2px;min-width:0;overflow-wrap:anywhere}
.source-results span{color:var(--text-sub);font-size:11px}
.source-results small{color:var(--text-faint);font-size:10px}
.source-results .source-rank{color:var(--accent-ink,var(--accent))}
.source-results .source-flag,.source-chapters .source-flag,.source-detail-heading .source-flag{margin-left:7px;padding:1px 6px;border:1px solid var(--accent);border-radius:99px;color:var(--accent-ink,var(--accent));font-size:10px;white-space:nowrap;flex:none}
.source-flag--queued{border-color:var(--text-faint)!important;color:var(--text-sub)!important}
.source-flag--badge{position:absolute;top:7px;right:7px;margin-left:0!important;padding:2px 7px!important;background:var(--media-scrim,rgba(15,17,22,.78));backdrop-filter:blur(6px);border-color:color-mix(in srgb,var(--accent) 60%,transparent)!important;color:#fff!important;line-height:1.3}
.source-flag--badge.source-flag--queued{color:#e2e8f0!important;border-color:rgba(255,255,255,.3)!important}
.source-results strong{font-weight:500;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:13px;line-height:1.45}
.source-card-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.source-card-tags{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;line-height:1.45}
.source-pagination{display:flex;align-items:center;justify-content:center;gap:18px;margin-top:20px}
.source-detail-heading{display:flex;gap:18px;margin-top:16px;overflow-wrap:anywhere}
.source-detail-heading>div{min-width:0}
.source-description{max-height:170px;overflow:auto;white-space:pre-wrap;line-height:1.7;color:var(--text-sub)}
.source-selection{display:flex;justify-content:space-between;padding:12px 0}
.source-selection label{display:flex;gap:8px}
.source-chapters{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;max-height:none;overflow:auto}
.source-chapters label{display:flex;align-items:center;gap:8px;background:var(--bg-card);border:1px solid var(--divider);padding:10px;border-radius:5px;overflow-wrap:anywhere}
.source-chapters label.owned{border-color:var(--accent)}
.source-chapters input{flex:none}
.source-history{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:-10px 0 18px;font-size:12px}
.source-history__label{color:var(--text-faint);margin-right:2px}
.source-history__chip{display:inline-flex;align-items:center;border:1px solid var(--divider);border-radius:999px;background:var(--bg-card);overflow:hidden}
.source-history__term{padding:3px 8px 3px 10px;border:0;background:transparent;color:var(--text-sub);font:inherit;cursor:pointer}
.source-history__term:hover{color:var(--text-main)}
.source-history__rm{padding:3px 7px 3px 3px;border:0;background:transparent;color:var(--text-faint);font:inherit;cursor:pointer;line-height:1}
.source-history__rm:hover{color:var(--danger)}
.source-history__clear{padding:3px 6px;border:0;background:transparent;color:var(--text-faint);font:inherit;cursor:pointer}
.source-history__clear:hover{color:var(--text-main)}
@media(max-width:900px){.source-chapters{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:700px){.source-chapters{grid-template-columns:repeat(2,minmax(0,1fr))}}
</style>
