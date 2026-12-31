import assert from 'node:assert/strict'
import * as Vue from 'vue'
import * as Pinia from 'pinia'
import { renderToString } from '@vue/server-renderer'
import { parse } from 'node-html-parser'
import { createRendererLoader } from './helpers/renderer-harness.ts'

const queries: any[] = []
const counts = { all: 1, archived: 0, type: { movie: 1, series: 0 }, hentai: 2, hentai_visible: true,
  status: { unwatched: 1, watching: 0, watched: 0, dropped: 0 }, categories: [{name:'电影',count:1},{name:'里番',count:2}], tags: [], hanime_tags: [{ name: '站方标签', count: 2 }],
  collections: [{ name: '培训系列', count: 1 }], hentai_collections: [{ name: '站方系列', count: 2 }] }
const loader = createRendererLoader({ vue: Vue, pinia: Pinia, 'vue-router': { useRouter: () => ({}) }, '@/composables/useToast': { useToast: () => ({ error: () => {} }) } },
  { window: { baoyi: { video: { list: async (q: any) => { queries.push(q); return [] }, counts: async (q:any) => ({...counts, categories:counts.categories.filter(row=>counts.hentai_visible || row.name!=='里番'),scoped_collections:q?.type==='hentai' ? counts.hentai_collections : counts.collections,scoped_tags:q?.type==='hentai'?counts.hanime_tags:counts.tags}) } } } }, true)
Pinia.setActivePinia(Pinia.createPinia())
const store = loader('src/stores/video.ts').useVideoStore()
const Sidebar = loader('src/components/video/Sidebar.vue').default
let passed = 0; let failed = 0
async function test(name: string, run: () => Promise<void>) {
  try { await run(); passed++ }
  catch (error) { failed++; console.error('FAIL', name, error instanceof Error ? error.message : error) }
}
async function rows() {
  const app = Vue.createSSRApp(Sidebar)
  loader('src/i18n/index.ts').installI18n(app)
  return parse(await renderToString(app)).querySelectorAll('button').map(x => x.textContent)
}
await store.reload()
await test('100 cards share one type read, settings updates and privacy are reflected without remounting',async()=>{
  let calls=0
  const mounted: Array<()=>unknown> = []
  const settings=Vue.reactive({loaded:true,settings:{hide_hentai:true}})
  const isolated=createRendererLoader({vue:{...Vue,onMounted:(fn:()=>unknown)=>mounted.push(fn)},
    '@/stores/settings':{useSettingsStore:()=>settings},'@/composables/useToast':{useToast:()=>({error:assert.fail})},'@/utils':{errorMessage:String}},
    {window:{baoyi:{categories:{list:async()=>{calls++;return [{name:'电影'},{name:'里番'},{name:'音频'}]}}}}})
  const api=isolated('src/composables/useVideoTypes.ts')
  const cards=Array.from({length:100},()=>api.useVideoTypes())
  await Promise.all(mounted.splice(0).map(fn=>fn()))
  const dialog=api.useVideoTypes({excludeAudio:true})
  await Promise.all(mounted.splice(0).map(fn=>fn()))
  assert.equal(calls,1)
  assert.equal(dialog.types.value.map((row:any)=>row.name).join(','),'电影')
  settings.settings.hide_hentai=false
  assert.equal(cards[99].types.value.length,3)
  await api.setVideoTypes([{name:'电影'},{name:'课程'}])
  assert.equal(cards[0].types.value.at(-1).name,'课程')
  assert.equal(dialog.types.value.at(-1).name,'课程')
})
await test('a missing default category falls back to a visible type and submits that type',async()=>{
  const types=Vue.ref<Array<{name:string}>>([])
  const submitted:string[]=[], queries:string[]=[]
  const load=createRendererLoader({vue:{...Vue,onMounted:()=>{}},'lucide-vue-next':{},
    '@/composables/useVideoTypes':{useVideoTypes:()=>({types})},'@/stores/settings':{useSettingsStore:()=>({settings:{}})},
    '@/composables/useToast':{useToast:()=>({error:assert.fail})},'@/utils':{errorMessage:String}},
    {window:{baoyi:{video:{counts:async({category}:{category:string})=>{queries.push(category);return {}}}}}})
  const scope=Vue.effectScope()
  const dialog=scope.run(()=>load('src/components/video/VideoCollectDialog.vue').default.setup(
    {defaultCategory:'已删除类型',mode:'download',episodes:[{id:'first'}]},
    {expose:()=>{},emit:(event:string,choice:any)=>{if(event==='confirm')submitted.push(choice.category)}}))
  dialog.submit()
  types.value=[{name:'电影'},{name:'其他'}]
  await Vue.nextTick()
  dialog.submit()
  types.value=[{name:'电影'}]
  await Vue.nextTick()
  dialog.submit()
  assert.deepEqual(submitted,['其他','电影'])
  assert.deepEqual(queries,submitted)
  scope.stop()
})
await test('hentai is a type row and retired other-category entry stays hidden', async () => {
  const labels = await rows()
  assert.ok(labels.some(x => x.includes('里番')))
  assert.ok(labels.every(x => !x.includes('其他分类')))
  assert.ok(labels.some(x => x.includes('培训系列')))
  assert.ok(labels.every(x => !x.includes('站方系列')))
})
await test('hentai tags preserve explicit type and leaving scope clears it', async () => {
  store.select({ kind: 'tag', value: '站方标签', type: 'hentai' })
  await store.load()
  assert.equal(queries.at(-1).type, 'hentai')
  store.select({ kind: 'group', value: 'all' })
  await store.load()
  assert.equal(queries.at(-1).type, undefined)
})
await test('collections retain their scope in queries and headings', async () => {
  store.select({ kind: 'collection', value: '培训系列' })
  await store.load()
  assert.equal(queries.at(-1).collection, '培训系列')
  assert.equal(store.heading, '培训系列')
  store.select({ kind: 'collection', value: '站方系列', type: 'hentai' })
  await store.load()
  assert.equal(queries.at(-1).type, 'hentai')
  assert.ok((await rows()).some(x => x.includes('站方系列')))
})
await test('query changes hide old records while same-query refresh preserves current cards', async () => {
  let release: (rows: any[]) => void = () => {}
  const isolated = createRendererLoader({ vue: Vue, pinia: Pinia, '@/composables/useToast': { useToast: () => ({ error: () => {} }) } },
    { window: { baoyi: { video: { list: () => new Promise<any[]>(resolve => { release = resolve }), counts: async () => counts } } } }, true)
  Pinia.setActivePinia(Pinia.createPinia())
  const scoped = isolated('src/stores/video.ts').useVideoStore()
  scoped.select({kind:'type',value:'audio'})
  let pending = scoped.load(); await Promise.resolve()
  release([{id:'audio-cover'}]); await pending
  assert.deepEqual(scoped.currentItems.map((item:any)=>item.id),['audio-cover'])
  pending = scoped.load(); await Promise.resolve()
  assert.equal(scoped.currentItems.length,1,'refresh of the same query must keep its layout')
  release([{id:'audio-cover'}]); await pending
  scoped.select({kind:'type',value:'hentai'})
  pending=scoped.load(); await Promise.resolve()
  assert.equal(scoped.currentItems.length,0,'old audio records cannot be rendered as video posters')
  release([{id:'video-cover'}]); await pending
  assert.deepEqual(scoped.currentItems.map((item:any)=>item.id),['video-cover'])
  scoped.select({kind:'type',value:'audio'})
  pending=scoped.load(); await Promise.resolve()
  assert.equal(scoped.currentItems.length,0,'reverse switch cannot render old video records as audio')
  release([{id:'audio-cover'}]); await pending
})
await test('global hide removes the type row and resets an active hentai selection', async () => {
  counts.hentai_visible = false
  await store.reload()
  assert.equal(store.selection.kind, 'group')
  assert.ok((await rows()).every(x => !x.includes('里番') && !x.includes('站方')))
})
await test('tag filter stacks inside the selected type and audio clears video filters', async()=>{
  store.select({kind:'category',value:'电影'});await store.reload();store.toggleTag('科幻');await store.load()
  assert.equal(queries.at(-1).category,'电影');assert.equal(queries.at(-1).tag,'科幻')
  store.setFilters({...store.filters,storage:'remote',local:'missing'});await store.load()
  store.select({kind:'category',value:'音频'});await store.reload()
  assert.equal(store.filters.storage,'all');assert.equal(store.filters.local,'');assert.equal(store.tag,'')
})
console.log(`视频分组与类型界面回归：${passed} 通过 / ${failed} 失败`)
process.exitCode = failed ? 1 : 0
