<script setup lang="ts">
import { tr } from '../../i18n/index.ts'

import {computed,onMounted,onBeforeUnmount,ref,watch} from 'vue'
import {X,ExternalLink,FolderOpen} from 'lucide-vue-next'
import {useVideoPreview} from '@/composables/useVideoPreview'
import {useVideoFrames} from '@/composables/useVideoFrames'
import {useSettingsStore} from '@/stores/settings'
import VideoFrameStrip from './VideoFrameStrip.vue'
import { errorMessage, formatPosition } from '@/utils'
const preview=useVideoPreview(),settings=useSettingsStore(),dialog=ref<HTMLDialogElement>(),video=ref<HTMLVideoElement>(),playbackError=ref(''),notice=ref(''),playing=ref(false)
const mutedPref=ref(typeof localStorage==='undefined'?true:localStorage.getItem('baoyi.video.preview.muted')!=='0')
function onVolumeChange(){const el=video.value;if(!el)return;mutedPref.value=el.muted;try{localStorage.setItem('baoyi.video.preview.muted',el.muted?'1':'0')}catch{/* best-effort */}}
const frames=useVideoFrames(),contact=ref(false)
const playerName=computed(()=>{const p=settings.settings.video_player_path?.trim()||'';return p?p.split(/[\\/]/).pop()||'':''})
let timer:ReturnType<typeof setTimeout>|undefined
function unload(){clearTimeout(timer);const element=video.value;if(element){element.pause();element.removeAttribute('src');element.load()}playing.value=false}
watch(preview.session,()=>{unload();frames.stop();contact.value=false;playbackError.value='';notice.value='';if(preview.session.value)timer=setTimeout(()=>playbackError.value=tr("视频加载超时；可用系统播放器打开或检查文件是否离线。"),20000)},{flush:'pre'})
onMounted(()=>{dialog.value?.showModal();dialog.value?.querySelector<HTMLElement>('button')?.focus()})
onBeforeUnmount(unload)
function close(){unload();preview.close()}
async function showFrames(retry=false){contact.value=true;if(preview.session.value)await frames.start(preview.session.value.token,retry)}
function seek(seconds:number){if(video.value){video.value.currentTime=seconds;video.value.focus()}}
function loaded(){clearTimeout(timer);const target=video.value;if(target&&preview.startAt.value>0)target.currentTime=Math.min(preview.startAt.value,Math.max(0,target.duration-.1))}
function ready(){clearTimeout(timer)}
function failed(){clearTimeout(timer);const code=video.value?.error?.code;playbackError.value=code===2?tr("文件读取中断，请检查磁盘或重新打开。"):code===3?tr("当前视频无法解码，可使用系统播放器继续。"):code===4?tr("当前容器或音视频编码不受内嵌播放器支持。"):tr("视频未能加载，可使用系统播放器或检查文件位置。")}
async function external(custom=false){try{if(preview.session.value)await window.baoyi.video.preview.external(preview.session.value.token,custom)}catch(e){playbackError.value=errorMessage(e)}}
async function player(){try{if(await window.baoyi.video.preview.pickPlayer()){await settings.load();await external(true)}}catch(e){playbackError.value=errorMessage(e)}}
async function copy(){try{if(preview.session.value){await window.baoyi.video.preview.copyPath(preview.session.value.token);notice.value=tr("文件路径已复制")}}catch(e){playbackError.value=errorMessage(e)}}
async function reveal(){try{if(preview.session.value)await window.baoyi.video.preview.reveal(preview.session.value.token)}catch(e){playbackError.value=errorMessage(e)}}
</script>
<template><Teleport to="body"><dialog ref="dialog" class="video-preview" :aria-label="$t('视频试看')" @cancel.prevent="close">
  <header><div><h2>{{preview.selection.value?.title||$t('视频试看')}}</h2><p>{{ $t("仅试看 · 不改变观看记录") }}</p></div><button :aria-label="$t('关闭试看')" @click="close"><X :size="20"/></button></header>
  <main>
    <label v-if="preview.selection.value&&preview.selection.value.assets.length>1" class="preview-choice">{{ $t("选择本地视频") }}<select :value="preview.session.value?.asset.key||''" :disabled="preview.busy.value" @change="preview.choose(($event.target as HTMLSelectElement).value)"><option value="" disabled>{{ $t("请选择集数或文件版本") }}</option><option v-for="asset in preview.selection.value.assets" :key="asset.key" :value="asset.key">{{asset.label?asset.label+' · ':''}}{{asset.quality?asset.quality+' · ':''}}{{asset.name}}</option></select></label>
    <p v-if="preview.busy.value" role="status">{{ $t("正在打开所选视频…") }}</p>
    <template v-if="preview.session.value"><p class="preview-meta">{{preview.session.value.asset.name}} · {{preview.session.value.asset.format.toUpperCase()}} <span v-if="preview.session.value.asset.duration">· {{formatPosition(preview.session.value.asset.duration)}}</span></p><video :key="preview.session.value.token" ref="video" :src="preview.session.value.url" controls :muted="mutedPref" playsinline preload="metadata" tabindex="0" @loadedmetadata="loaded" @loadeddata="ready" @playing="playing=true;ready()" @pause="playing=false" @volumechange="onVolumeChange" @error="failed"/><p class="preview-help">{{ $t("默认静音，可在播放器中开启声音。若没有声音，请检查静音状态或用系统播放器核对音轨。") }}</p></template>
    <div v-if="preview.session.value" class="preview-frames"><button v-if="!contact" @click="showFrames()">{{ $t("展开预览截图") }}</button><template v-else><VideoFrameStrip v-if="frames.state.value" :state="frames.state.value" contact @seek="seek"/><p v-if="frames.busy.value">{{ $t("正在准备预览截图…") }}</p><p v-if="frames.error.value" role="alert">{{$systemMessage(frames.error.value)}}</p><button v-if="frames.state.value?.status==='failed'||frames.error.value" @click="showFrames(true)">{{ $t("重新生成预览截图") }}</button><button @click="frames.stop();contact=false">{{ $t("收起预览截图") }}</button></template></div>
    <p v-if="preview.error.value||playbackError" class="preview-error" role="alert">{{preview.error.value||playbackError}}</p><p v-if="notice" role="status">{{notice}}</p>
  </main>
  <footer v-if="preview.session.value"><button @click="external()"><ExternalLink :size="15"/>{{ $t("系统播放器") }}</button><button @click="player">{{ $t("选择播放器程序") }}</button><button @click="external(true)">{{playerName?$t('用 {p0} 打开', {p0: playerName}):$t('使用已选播放器')}}</button><button @click="copy">{{ $t("复制路径") }}</button><button @click="reveal"><FolderOpen :size="15"/>{{ $t("在文件夹中显示") }}</button></footer>
</dialog></Teleport></template>
<style scoped>
.video-preview{position:fixed;inset:0 0 0 auto;margin:0;width:min(760px,100vw);max-width:100vw;height:100%;max-height:100%;box-sizing:border-box;padding:0;border:0;border-left:1px solid var(--divider);background:var(--bg-main);color:var(--text-main);box-shadow:var(--shadow-pop)}.video-preview::backdrop{background: var(--overlay)}.video-preview header{display:flex;align-items:flex-start;justify-content:space-between;padding:24px;gap:20px;border-bottom:1px solid var(--divider)}.video-preview h2{font-size:19px;line-height:1.5;margin:0;overflow-wrap:anywhere}.video-preview header p,.preview-meta,.preview-help{font-size:12px;color:var(--text-sub);line-height:1.8;overflow-wrap:anywhere}.video-preview main{padding:24px}.video-preview video{display:block;width:100%;max-height:60vh;background:#111;aspect-ratio:16/9}.video-preview button{display:inline-flex;align-items:center;gap:6px;padding:8px 10px;border-radius:5px;background:var(--hover-surface);color:var(--text-main);border:1px solid var(--divider);cursor:pointer}.video-preview footer{display:flex;flex-wrap:wrap;gap:8px;padding:0 24px 24px}.preview-choice{display:flex;flex-direction:column;gap:8px;font-size:13px;margin-bottom:16px}.preview-choice select{max-width:100%;padding:8px;background:var(--bg-main);color:var(--text-main);border:1px solid var(--divider)}.preview-error{color:var(--danger,#d66);line-height:1.8;font-size:13px}@media(max-width:900px){.video-preview{width:100vw}}
</style>
