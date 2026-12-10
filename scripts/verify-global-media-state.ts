import test from 'node:test'
import assert from 'node:assert/strict'
import * as Vue from 'vue'
import {createRendererLoader} from './helpers/renderer-harness.ts'
const tick=async()=>{await new Promise(setImmediate);await Vue.nextTick()}
function deferred<T=any>(){let resolve!:(value:T)=>void,reject!:(cause:Error)=>void;const promise=new Promise<T>((done,fail)=>{resolve=done;reject=fail});return {promise,resolve,reject}}
function audioFixture(storage:Record<string,string>={}){
  let closed=()=>{},changed=async()=>{},exists=true
  const metadata=deferred(),scope=Vue.effectScope()
  const storeMap=new Map<string,string>(Object.entries(storage))
  const localStorage={getItem:(k:string)=>storeMap.has(k)?storeMap.get(k)!:null,setItem:(k:string,v:string)=>storeMap.set(k,v)}
  const api={preview:{onClosed:(fn:any)=>{closed=fn;return ()=>{}}},onLibraryChanged:(fn:any)=>{changed=fn;return ()=>{}},get:async()=>exists?{id:'album'}:null,library:async()=>({contents:[{id:'a'},{id:'b'}]}),audioInfo:()=>metadata.promise}
  const load=createRendererLoader({vue:Vue,pinia:{defineStore:(_id:string,setup:any)=>setup}},{window:{baoyi:{video:api}},localStorage,setTimeout,clearTimeout})
  const audio=scope.run(()=>load('src/stores/audio.ts').useAudioStore())
  const track=(id:string)=>({id,episode:id,resource:{id:'album'},title:id,duration:30})
  return {audio,track,metadata,closed:()=>closed(),remove:async()=>{exists=false;await changed()},scope}
}
test('音频主进程撤销清空队列；迟到元信息与播放失败不能复活播放器',async()=>{
  const f=audioFixture(),play=deferred(),a=f.audio
  try{a.attach({paused:true,pause(){},play:()=>play.promise});const pending=a.play(f.track('a'),[f.track('a')]);const resuming=a.toggle();f.closed();play.reject(new Error('late play failure'));f.metadata.resolve({music:{artist:'旧曲目'}});await pending;await resuming
    assert.equal(a.current.value,null);assert.equal(a.music.value,null);assert.equal(a.queue.value.length,0);assert.equal(a.failure.value,'')
  }finally{f.scope.stop()}
})
test('音频库删除当前作品会撤销播放；自然结束到队尾停止播放状态',async()=>{
  const f=audioFixture(),a=f.audio;f.metadata.resolve(null)
  try{await a.play(f.track('a'),[f.track('a'),f.track('b')]);await f.remove();assert.equal(a.current.value,null)
    await a.play(f.track('b'),[f.track('a'),f.track('b')]);a.playing.value=true;a.next();assert.equal(a.playing.value,false);assert.equal(a.current.value.id,'b')
  }finally{f.scope.stop()}
})

test('音频初次失败后同曲和底栏重新加载，成功清错且普通暂停继续不重载',async()=>{
  const f=audioFixture(),a=f.audio;f.metadata.resolve(null)
  let available=false,loads=0
  const element={paused:true,error:null as {code:number}|null,currentTime:0,volume:1,muted:false,
    pause(){this.paused=true},
    load(){loads++;this.error=null;this.currentTime=0},
    async play(){if(!available||this.error){this.error={code:4};throw new Error('media unavailable')}this.paused=false}
  }
  try{
    a.attach(element)
    await a.play(f.track('a'),[f.track('a'),f.track('b')])
    await a.toggle()
    assert.equal(element.error?.code,4);assert.ok(a.failure.value)
    await a.play(f.track('a'))
    assert.equal(loads,1);assert.ok(a.failure.value,'failed retry must retain a useful error')
    available=true
    await a.play(f.track('a'))
    assert.equal(loads,2);assert.equal(element.paused,false);assert.equal(element.error,null)
    assert.equal(a.failure.value,'');assert.equal(a.current.value.id,'a');assert.equal(a.queue.value.length,2)
    element.currentTime=12
    await a.toggle();await a.toggle()
    assert.equal(loads,2);assert.equal(element.currentTime,12,'ordinary resume must not restart the track')
    element.error={code:4};element.paused=true;a.failure.value='media failed'
    await a.toggle()
    assert.equal(loads,3);assert.equal(element.paused,false);assert.equal(a.failure.value,'')
  }finally{f.scope.stop()}
})

test('迟到的音频重试成功不能清除新曲目的失败提示',async()=>{
  const f=audioFixture(),a=f.audio,playing=deferred();f.metadata.resolve(null)
  try{
    a.attach({paused:true,pause(){},play:()=>playing.promise})
    await a.play(f.track('a'))
    const pending=a.toggle()
    await a.play(f.track('b'))
    a.failure.value='new track failed'
    playing.resolve(undefined);await pending
    assert.equal(a.failure.value,'new track failed')
  }finally{f.scope.stop()}
})
function component(file:string,api:any,mocks:Record<string,unknown>,props:any){
  const scope=Vue.effectScope(),load=createRendererLoader({vue:{...Vue,onBeforeUnmount:()=>{},onMounted:()=>{}},'lucide-vue-next':{},...mocks},{window:{baoyi:api},IntersectionObserver:class{observe(){}unobserve(){}disconnect(){}}})
  return {state:scope.run(()=>load(file).default.setup(props,{expose(){},emit(){}})),scope}
}
test('JM 排行榜迟到响应不进入搜索栏目；隐藏后不会恢复旧结果',async()=>{
  const request=deferred(),ingest={request:Vue.ref(''),recovery:Vue.ref(null)},props=Vue.reactive({active:true})
  const f=component('src/components/image/JmSourceBrowser.vue',{comic:{cancelBrowse:async()=>{},browse:()=>request.promise}},{'@/composables/useComicIngest':{useComicIngest:()=>ingest}},props)
  try{const pending=f.state.browse();await tick();f.state.switchMode('search');request.resolve({items:[{id:'old'}],page:1,pages:1});await pending;assert.equal(f.state.results.value.length,0);assert.equal(f.state.busy.value,false);assert.equal(f.state.mode.value,'search')}
  finally{f.scope.stop()}
})
test('哔咔旧的目录响应不能覆盖用户刚选定的新根目录',async()=>{
  const request=deferred(),api={image:{downloadTarget:()=>request.promise,chooseDownloadRoot:async()=>'/new',onJobsChanged:()=>()=>{}}}
  const f=component('src/components/image/PicaSourceBrowser.vue',api,{'@/stores/image':{useImageStore:()=>({items:[],groups:[]})}},{active:true})
  try{const pending=f.state.target();await f.state.chooseRoot();request.resolve({root:'/old',locked:false});await pending;assert.equal(f.state.root.value,'/new')}
  finally{f.scope.stop()}
})
test('音频首次使用默认音量为 1，明确保存 0 音量时仍保持静音数值',()=>{
  const fresh=audioFixture(),zero=audioFixture({'baoyi.audio.volume':'0'})
  try{
    const el1={volume:0,muted:true,pause(){}},el2={volume:1,muted:false,pause(){}}
    fresh.audio.attach(el1);assert.equal(fresh.audio.volume.value,1);assert.equal(el1.volume,1);assert.equal(el1.muted,false)
    zero.audio.attach(el2);assert.equal(zero.audio.volume.value,0);assert.equal(el2.volume,0)
  }finally{fresh.scope.stop();zero.scope.stop()}
})
test('图片阅读器关闭或打开新条目后，跨相册切换的迟到响应不得重开或覆盖阅读会话',async()=>{
  const getB=deferred(),pagesB=deferred()
  const item=(id:string)=>({id,name:'相册 '+id,type:'photo'})
  const load=createRendererLoader({vue:Vue},{window:{baoyi:{image:{get:()=>getB.promise,pages:()=>pagesB.promise}}}})
  const reader=load('src/composables/useImageReader.ts').useImageReader()
  const siblings=[item('a'),item('b'),item('c')]
  // Close during switchSibling must stay closed
  reader.open(siblings[0],[{id:'a1'}],'a1',siblings)
  const pending1=reader.switchSibling(1)
  await reader.close()
  getB.resolve(siblings[1]);pagesB.resolve([{id:'b1'}])
  assert.equal(await pending1,false)
  assert.equal(reader.session.value,null)

  // Open another album during switchSibling must not be overwritten
  const getB2=deferred()
  const load2=createRendererLoader({vue:Vue},{window:{baoyi:{image:{get:()=>getB2.promise,pages:async()=>[{id:'b1'}]}}}})
  const reader2=load2('src/composables/useImageReader.ts').useImageReader()
  reader2.open(siblings[0],[{id:'a1'}],'a1',siblings)
  const pending2=reader2.switchSibling(1)
  reader2.open(siblings[2],[{id:'c1'}],'c1',siblings)
  getB2.resolve(siblings[1])
  assert.equal(await pending2,false)
  assert.equal(reader2.session.value?.item.id,'c')
})

test('图片页原位重试只清除目标失败标记，并保留当前页和滚动位置',async()=>{
  const scope=Vue.effectScope()
  const load=createRendererLoader({
    vue:{...Vue,onMounted(){},onBeforeUnmount(){}},
    '@/composables/useFloatingDock':{useFloatingDock:()=>Vue.computed(()=>({}))},
    '@/composables/useImageReader':{useImageReader:()=>({session:Vue.ref(null)})},
    '@panzoom/panzoom':{},'lucide-vue-next':{},
  },{Image:class{src=''},setTimeout:()=>0,clearTimeout(){}})
  const state=scope.run(()=>load('src/components/image/ImageReader.vue').default.setup({
    item:{id:'comic',type:'comic',chapters:[],read:false},
    pages:[{id:'one',ordinal:0},{id:'two',ordinal:1}],startId:'two',siblings:[],
  },{expose(){},emit(){}}))
  try{
    state.viewport.value={scrollTop:330}
    state.failed.value.add('one');state.failed.value.add('two')
    const source=state.imageSource('two')
    state.retryPage('two');await tick()
    assert.equal(state.failed.value.has('two'),false);assert.equal(state.failed.value.has('one'),true)
    assert.notEqual(state.imageSource('two'),source)
    assert.equal(state.index.value,1);assert.equal(state.viewport.value.scrollTop,330)
    state.failed.value.add('two')
    await state.loaded({target:{naturalWidth:800,naturalHeight:1200}},'two')
    assert.equal(state.failed.value.has('two'),false);assert.equal(state.failed.value.has('one'),true)
    assert.equal(state.dimensions.value.two.width,800)
  }finally{scope.stop()}
})
