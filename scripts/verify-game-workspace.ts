import vm from 'node:vm'
import { tr } from '../src/i18n/core.ts'
import { transform } from 'esbuild'
import { compileScript, parse } from '@vue/compiler-sfc'
import * as Vue from 'vue'
import {createBackup,listBackups,previewRestore,restoreBackup,backupScope} from '../electron/kinds/game/backup.ts'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {initSchema,setSchemaVersion} from '../electron/services/storage/schema.ts'
import {KINDS} from '../electron/kinds/index.ts'
import {VIDEO_JOBS_SQL} from '../electron/kinds/video/download/jobs.ts'
import {insertGame,getGame,updateGame} from '../electron/kinds/game/db.ts'
import {listGameNotes,saveGameNote,removeGameNote} from '../electron/kinds/game/notes.ts'
import {patchGameLink,setDefaultGameEntry} from '../electron/kinds/game/workspace.ts'
import {previewGameLink} from '../electron/kinds/game/preview.ts'
import {buildLibraryBackup,restoreLibraryBackup,previewLibraryBackup} from '../electron/services/storage/library-backup.ts'
import {markdownLines,toggleMarkdownTask} from '../src/utils/game-notes.ts'
import {zipWorkbook} from './helpers/game-workbook.ts'

function fixture(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'baoyi-workspace-')),db=new DatabaseSync(':memory:');initSchema(db,KINDS);db.exec(VIDEO_JOBS_SQL);const write=(name:string,data:string|Buffer='fixture')=>{const file=path.join(root,name);fs.writeFileSync(file,data);return file};const id=insertGame(db,{exe_path:write('game.cmd'),name_zh:'隔离游戏',name_en:'Test',summary:'',description:'',category:'RPG',tags:[],official_url:'',source_dir:root,file_size:1,save_paths:[],linked_files:[]}).id;return {root,db,id,write,close(){db.close();fs.rmSync(root,{recursive:true,force:true})}}}
test('schema 30 migration preserves legacy text and does not resurrect deleted notes',()=>{const f=fixture();try{updateGame(f.db,f.id,{notes:'旧笔记\n原文'});setSchemaVersion(f.db,30);initSchema(f.db,KINDS);const notes=listGameNotes(f.db,f.id);assert.equal(notes.length,1);assert.equal(notes[0].body,'旧笔记\n原文');removeGameNote(f.db,f.id,notes[0].id,notes[0].updated_at);initSchema(f.db,KINDS);assert.equal(listGameNotes(f.db,f.id).length,0);assert.equal(getGame(f.db,f.id)!.notes,'旧笔记\n原文')}finally{f.close()}})
test('notes detect stale writes/deletes and enforce game ownership and sizes',()=>{const f=fixture();try{const n=saveGameNote(f.db,f.id,{title:'进度',body:'- [ ] 收集'});const next=saveGameNote(f.db,f.id,{id:n.id,title:n.title,body:'- [x] 收集',expectedUpdatedAt:n.updated_at});assert.ok(next.updated_at>n.updated_at);assert.throws(()=>saveGameNote(f.db,f.id,{id:n.id,title:'stale',body:'bad',expectedUpdatedAt:n.updated_at}),/其他位置/);assert.throws(()=>removeGameNote(f.db,f.id,n.id,n.updated_at),/变化/);assert.throws(()=>saveGameNote(f.db,'other',{id:n.id,title:'x',body:'x'}),/不存在/);assert.throws(()=>saveGameNote(f.db,f.id,{title:'x',body:'字'.repeat(400000)}),/1 MB/);assert.equal(listGameNotes(f.db,f.id)[0].body,'- [x] 收集')}finally{f.close()}})
test('full metadata backup restores notes, focus and trainer extras; schema 30 imports migrate notes',()=>{const f=fixture(),g=fixture();try{updateGame(f.db,f.id,{cover_focus:'12,80',notes:'旧内容',linked_files:[{path:f.write('tool.cmd'),label:'工具',type:'trainer',features:[{key:'F1',label:'示例'}],launch_with_game:true}]});saveGameNote(f.db,f.id,{title:'当前笔记',body:'## 路线\n\n内容'});const backup=buildLibraryBackup(f.db);previewLibraryBackup(g.db,backup);restoreLibraryBackup(g.db,backup);assert.equal(listGameNotes(g.db,f.id)[0].title,'当前笔记');assert.equal(getGame(g.db,f.id)!.cover_focus,'12,80');assert.equal(getGame(g.db,f.id)!.linked_files[0].launch_with_game,true);const old:any=structuredClone(backup);old.schema_version=30;delete old.tables.game_notes;for(const row of old.tables.game_meta)delete row.cover_focus;restoreLibraryBackup(g.db,old);assert.equal(listGameNotes(g.db,f.id)[0].body,'旧内容');assert.equal(getGame(g.db,f.id)!.cover_focus,'')}finally{f.close();g.close()}})
test('linked edits detect conflicts and default entry preserves all old launchers',()=>{const f=fixture();try{const target=f.write('alternate.cmd'),tool=f.write('tool.cmd');updateGame(f.db,f.id,{linked_files:[{path:target,label:'备用',type:'other',role:'launcher'},{path:tool,label:'工具',type:'trainer'}]});const old=getGame(f.db,f.id)!.linked_files[1];patchGameLink(f.db,f.id,tool,{features:[{key:'',label:'功能'}],read_progress:.5},JSON.stringify(old));assert.throws(()=>patchGameLink(f.db,f.id,tool,null,JSON.stringify(old)),/变化/);assert.throws(()=>setDefaultGameEntry(f.db,f.id,tool),/入口/);const original=getGame(f.db,f.id)!.path;const result=setDefaultGameEntry(f.db,f.id,target)!;assert.equal(result.path,target);assert.ok(result.linked_files.some(f=>f.path===original&&f.role==='launcher'));assert.throws(()=>updateGame(f.db,f.id,{cover_focus:'101,30'}),/超出/);assert.ok(fs.existsSync(original))}finally{f.close()}})
test('previews require a registered file, bound text bytes and handle missing/unsupported files',async()=>{const f=fixture();try{const target=f.write('large.md','中文'.repeat(100000));const links=[{path:target,label:'文档',type:'guide' as const}];assert.equal((await previewGameLink(links,target)).truncated,true);assert.ok((await previewGameLink(links,target)).text.length<210000);await assert.rejects(()=>previewGameLink([],target),/未关联/);const other=f.write('other.pdf');assert.equal((await previewGameLink([{...links[0],path:other}],other)).kind,'unsupported');fs.unlinkSync(target);await assert.rejects(()=>previewGameLink(links,target),/ENOENT/)}finally{f.close()}})
test('XLSX previews resolve workbook relations, shared/inline cells and fifty-row limit',async()=>{const f=fixture();try{const target=f.write('guide.xlsx',zipWorkbook(60));const p=await previewGameLink([{path:target,label:'表格',type:'guide'}],target);assert.equal(p.kind,'xlsx');assert.deepEqual(p.sheets,['路线']);assert.equal(p.rows?.length,50);assert.equal(p.rows?.[0][0],'第一章');assert.equal(p.rows?.[0][2],'物品');assert.equal(p.truncated,true);const bad=f.write('broken.xlsx','bad');await assert.rejects(()=>previewGameLink([{path:bad,label:'坏表',type:'guide'}],bad),/结构/)}finally{f.close()}})
test('task edits follow rendered markdown order, preserving fenced/indented code and raw HTML',()=>{const text='## 路线\n\n```\n- [ ] 代码\n```\n\n    - [ ] 缩进代码\n\n> - [ ] 引用任务\n\n- [ ] 一级\n  - [x] 子级\n\n<div>\n- [ ] HTML\n</div>\n\n### 备忘';const parsed=markdownLines(text);assert.equal(parsed.tasks.length,3);assert.equal(parsed.headings.length,2);const toggled=toggleMarkdownTask(text,1);assert.ok(toggled.includes('- [x] 一级'));assert.ok(toggled.includes('- [ ] 代码'));assert.ok(toggled.includes('- [ ] HTML'));assert.equal(toggleMarkdownTask(text,99),text)})


test('restore preview shows real byte differences, checks stale content and supports migration',async()=>{
  const f=fixture();try{
    const source=path.join(f.root,'original'),target=path.join(f.root,'moved'),backupRoot=path.join(f.root,'backups')
    fs.mkdirSync(source);fs.mkdirSync(target)
    fs.writeFileSync(path.join(source,'slot1'),'old');fs.writeFileSync(path.join(source,'slot2'),'new');fs.writeFileSync(path.join(source,'same'),'same')
    const made=await createBackup(f.db,getGame(f.db,f.id)!,source,{backupRoot});assert.ok(made.ok)
    fs.writeFileSync(path.join(target,'slot1'),'now');fs.writeFileSync(path.join(target,'extra'),'extra');fs.writeFileSync(path.join(target,'same'),'same')
    const p=await previewRestore(f.db,made.backup!.id,{backupRoot,target})
    assert.deepEqual(p.added,['slot2']);assert.deepEqual(p.changed,['slot1']);assert.deepEqual(p.removed,['extra']);assert.equal(p.unchanged,1)
    fs.writeFileSync(path.join(target,'slot1'),'xxx')
    assert.equal((await restoreBackup(f.db,made.backup!.id,getGame(f.db,f.id)!,{backupRoot,target,expected:p.expected})).ok,false)
    assert.equal(fs.readFileSync(path.join(target,'slot1'),'utf8'),'xxx')
    const fresh=await previewRestore(f.db,made.backup!.id,{backupRoot,target})
    const restored=await restoreBackup(f.db,made.backup!.id,getGame(f.db,f.id)!,{backupRoot,target,expected:fresh.expected})
    assert.ok(restored.ok,restored.message);assert.ok(restored.safety);assert.equal(fs.readFileSync(path.join(target,'slot1'),'utf8'),'old');assert.ok(!fs.existsSync(path.join(target,'extra')))
    assert.equal(fs.readFileSync(path.join(restored.safety!.backup_dir,'save','extra'),'utf8'),'extra')
    assert.equal(fs.readFileSync(path.join(source,'slot1'),'utf8'),'old')
  }finally{f.close()}
})
test('restore detects changed payload and rejects incompatible or linked destinations',async()=>{
  const f=fixture();try{
    const source=f.write('single.sav','original'),backupRoot=path.join(f.root,'backups'),target=path.join(f.root,'renamed.sav')
    const made=await createBackup(f.db,getGame(f.db,f.id)!,source,{backupRoot});assert.ok(made.ok)
    const p=await previewRestore(f.db,made.backup!.id,{backupRoot,target})
    fs.writeFileSync(path.join(made.backup!.backup_dir,'save','single.sav'),'modified')
    assert.equal((await restoreBackup(f.db,made.backup!.id,getGame(f.db,f.id)!,{backupRoot,target,expected:p.expected})).ok,false);assert.ok(!fs.existsSync(target))
    await assert.rejects(()=>previewRestore(f.db,made.backup!.id,{backupRoot,target:f.root}),/类型不同|备份根/)
    const p2=await previewRestore(f.db,made.backup!.id,{backupRoot,target})
    assert.ok((await restoreBackup(f.db,made.backup!.id,getGame(f.db,f.id)!,{backupRoot,target,expected:p2.expected})).ok)
    assert.equal(fs.readFileSync(target,'utf8'),'modified')
    const linked=path.join(f.root,'linked');fs.symlinkSync(backupRoot,linked,'junction')
    await assert.rejects(()=>previewRestore(f.db,made.backup!.id,{backupRoot,target:path.join(linked,'target')}),/链接/)
    fs.unlinkSync(linked)
  }finally{f.close()}
})


test('full backup scope counts over 500 files; simultaneous reservations remain independent',async()=>{
  const f=fixture();try{
    const source=path.join(f.root,'many'),backupRoot=path.join(f.root,'backups');fs.mkdirSync(source)
    for(let i=0;i<501;i++)fs.writeFileSync(path.join(source,String(i)),'x')
    const p=await backupScope(source);assert.equal(p.files,501);assert.equal(p.bytes,501)
    const opts={backupRoot,now:1234567890000};const results=await Promise.all([createBackup(f.db,getGame(f.db,f.id)!,source,opts),createBackup(f.db,getGame(f.db,f.id)!,source,opts)])
    assert.ok(results.every(r=>r.ok),JSON.stringify(results));assert.notEqual(results[0].backup!.backup_dir,results[1].backup!.backup_dir)
    for(const r of results)assert.equal((await backupScope(path.join(r.backup!.backup_dir,'save'))).files,501)
  }finally{f.close()}
})


test('leaving a game cancels pending save confirmations and stale retention prompts',async()=>{
  const source=fs.readFileSync(new URL('../src/pages/game/Detail.vue',import.meta.url),'utf8')
  const extract=async(name:string,endMarker:string)=>{const start=source.indexOf('async function '+name+'('),end=source.indexOf(endMarker,start);return (await transform(source.slice(start,end),{loader:'ts',format:'esm'})).code}
  const backup=await extract('backupSave','\n/**'),restore=await extract('restore','\nasync function dropBackup')
  const lifecycle=(await transform(source.slice(source.indexOf('let saveAction:'),source.indexOf('async function loadBackups')),{loader:'ts',format:'esm'})).code
  const make=()=>{const calls:string[]=[],unmount:Array<()=>void>=[];const context={tr,AbortController,confirmDialog:async()=>{calls.push('confirm');return true},onBeforeUnmount:(fn:()=>void)=>unmount.push(fn),unmount:()=>unmount.forEach(fn=>fn()),calls,item:{value:{id:'A'}},props:{id:'A'},backingUp:{value:''},restoring:{value:''},restoreTargets:{value:{}},formatBytes:String,formatDateTime:String,refreshBackups:async()=>{},success:()=>{},pruneOver:async()=>{calls.push('prune')},error:()=>{},errorMessage:String,window:{confirm:()=>{calls.push('confirm');return true},baoyi:{game:{previewBackup:async(..._args:any[])=>({files:1,bytes:1}),backupSave:async(id:string)=>{calls.push('backup '+id);return {ok:true,backup:{size_bytes:1},over:[{}]}},previewRestore:async(..._args:any[])=>({added:[],changed:[],removed:[],unchanged:0}),restoreBackup:async()=>{calls.push('restore');return {ok:true}}}}}};vm.createContext(context);vm.runInContext(lifecycle,context);return context}
  for(const method of ['backup','restore']){
    const c=make();let release!:(value:any)=>void;const gate=new Promise<any>(r=>release=r)
    c.window.baoyi.game[method==='backup'?'previewBackup':'previewRestore']=async()=>gate
    const pending=vm.runInContext((method==='backup'?backup:restore)+(method==='backup'?'\nbackupSave("shared")':'\nrestore({id:"old",save_path:"shared"})'),c)
    c.unmount();release({files:1,bytes:1,added:[],changed:[],removed:[]});await pending;assert.deepEqual(c.calls,[])
  }
  const c=make();let release!:()=>void,arrived!:()=>void;const gate=new Promise<void>(r=>release=r),waiting=new Promise<void>(r=>arrived=r)
  c.refreshBackups=async()=>{arrived();await gate};const pending=vm.runInContext(backup+'\nbackupSave("shared")',c)
  await waiting;c.unmount();release();await pending;assert.deepEqual(c.calls,['confirm','backup A'])
})

test('PDF header preview, bounded local markdown images, multi-sheet workbook and backup notes',async()=>{
  const f=fixture(),outside=fs.mkdtempSync(path.join(os.tmpdir(),'baoyi-outside-'))
  try{
    const pdf=f.write('real.pdf',Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n'))
    const pdfPreview=await previewGameLink([{path:pdf,label:'攻略PDF',type:'guide'}],pdf,[f.root])
    assert.equal(pdfPreview.kind,'pdf');assert.ok(pdfPreview.data&&pdfPreview.data.byteLength>8)
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
    f.write('map.png',png);fs.writeFileSync(path.join(outside,'secret.png'),png)
    const md=f.write('walkthrough.md','![地图](./map.png)\n![越界](../'+path.basename(outside)+'/secret.png)\n')
    const mdPreview=await previewGameLink([{path:md,label:'图文攻略',type:'guide'}],md,[f.root])
    assert.equal(mdPreview.kind,'md');assert.ok(mdPreview.images?.['./map.png']?.startsWith('data:image/png;base64,'))
    assert.equal(Object.keys(mdPreview.images||{}).length,1,'outside image must not be resolved')
    const save=f.write('slot.sav','progress'),backupRoot=path.join(f.root,'backups')
    const made=await createBackup(f.db,getGame(f.db,f.id)!,save,{backupRoot,note:'打最终Boss前'})
    assert.equal(made.ok,true);assert.equal(made.backup?.note,'打最终Boss前')
    assert.equal(listBackups(f.db,f.id)[0]?.note,'打最终Boss前')
  }finally{f.close();fs.rmSync(outside,{recursive:true,force:true})}
})

test('GameNotes preserves pending edits on current-note click/switch and clears active draft on conflict reload',async()=>{
  const source=fs.readFileSync(new URL('../src/components/game/GameNotes.vue',import.meta.url),'utf8')
  const compiled=compileScript(parse(source).descriptor,{id:'game-notes-regression',inlineTemplate:false}).content
  const js=(await transform(compiled,{loader:'ts',format:'cjs'})).code
  const mountNotes=(db:DatabaseSync,gameId:string,storage:Map<string,string>,saves:string[])=>{
    const hooks:Array<()=>void>=[]
    const mocks:Record<string,unknown>={
      vue:{...Vue,onBeforeUnmount:(fn:()=>void)=>hooks.push(fn)},
      '../../i18n/index.ts':{tr},
      '@/composables/useDialog':{confirmDialog:async()=>true},
      '@/composables/useToast':{useToast:()=>({error:(message:string)=>{throw new Error(message)}})},
      '@/utils':{errorMessage:String,formatDateTime:String},
      '@/utils/game-notes':{markdownLines,toggleMarkdownTask},
      'lucide-vue-next':{},
      './GameMarkdown.vue':{},
      '@/components/library/LibraryToolbarMenu.vue':{}
    }
    const mod:{exports:{default?:any}}={exports:{}}
    const context={
      module:mod,exports:mod.exports,require:(name:string)=>{if(name in mocks)return mocks[name];throw new Error('Unexpected require: '+name)},
      Buffer,console,Error,AbortController,setTimeout,clearTimeout,
      localStorage:{getItem:(k:string)=>storage.get(k)??null,setItem:(k:string,v:string)=>storage.set(k,v),removeItem:(k:string)=>storage.delete(k)},
      window:{baoyi:{game:{notes:{
        list:async(id:string)=>listGameNotes(db,id),
        save:async(id:string,input:any)=>{const saved=saveGameNote(db,id,input);saves.push(saved.body);return saved},
        remove:async(id:string,noteId:string,expectedUpdatedAt:number)=>removeGameNote(db,id,noteId,expectedUpdatedAt)
      }}}}
    }
    vm.runInNewContext(js,context,{filename:'GameNotes.vue'})
    const scope=Vue.effectScope()
    const state=scope.run(()=>mod.exports.default.setup({gameId},{expose(){},emit(){}}))
    return {state,unmount:()=>{for(const hook of hooks)hook();scope.stop()}}
  }
  const f=fixture()
  try{
    const noteA=saveGameNote(f.db,f.id,{title:'Note A',body:'old text'})
    const noteB=saveGameNote(f.db,f.id,{title:'Note B',body:'second note'})
    const storage=new Map<string,string>(),saves:string[]=[]
    const m1=mountNotes(f.db,f.id,storage,saves)
    await new Promise(setImmediate);await Vue.nextTick()
    const staleNoteA=m1.state.notes.value[0]
    assert.equal(m1.state.body.value,'old text')
    // BAOYI-001: clicking the currently selected note before autosave flushes without reverting editor or DB on unmount
    m1.state.body.value='important new edit';m1.state.edited()
    await m1.state.choose(staleNoteA)
    assert.equal(m1.state.body.value,'important new edit')
    assert.equal(listGameNotes(f.db,f.id).find(n=>n.id===noteA.id)!.body,'important new edit')
    m1.unmount();await new Promise(setImmediate)
    assert.equal(listGameNotes(f.db,f.id).find(n=>n.id===noteA.id)!.body,'important new edit')
    assert.deepEqual(saves,['important new edit'])
    assert.equal(storage.size,0)

    // BAOYI-001 cross-note switch: passing a stale note object resolves latest content by id after flush
    const m2=mountNotes(f.db,f.id,storage,saves)
    await new Promise(setImmediate);await Vue.nextTick()
    const staleBeforeEdit=m2.state.notes.value.find((n:any)=>n.id===noteA.id)
    m2.state.body.value='edited before switching';m2.state.edited()
    await m2.state.choose(noteB)
    assert.equal(m2.state.selected.value,noteB.id)
    assert.equal(m2.state.body.value,'second note')
    await m2.state.choose(staleBeforeEdit)
    assert.equal(m2.state.selected.value,noteA.id)
    assert.equal(m2.state.body.value,'edited before switching')
    m2.unmount();await new Promise(setImmediate)

    // BAOYI-002: conflict reload clears active draft so re-clicking or switching back never resurrects conflict
    const m3=mountNotes(f.db,f.id,storage,saves)
    await new Promise(setImmediate);await Vue.nextTick()
    const latestA=listGameNotes(f.db,f.id).find(n=>n.id===noteA.id)!
    saveGameNote(f.db,f.id,{id:latestA.id,title:latestA.title,body:'new version saved elsewhere',expectedUpdatedAt:latestA.updated_at})
    m3.state.body.value='local conflicting draft';m3.state.edited()
    assert.equal(await m3.state.flush(),false)
    assert.equal(m3.state.conflict.value,true)
    await m3.state.reload()
    assert.equal(m3.state.body.value,'new version saved elsewhere')
    assert.equal(m3.state.conflict.value,false)
    assert.equal(storage.get('baoyi-game-note-draft:'+f.id+':'+noteA.id),undefined)
    await m3.state.choose(m3.state.notes.value.find((n:any)=>n.id===noteA.id))
    assert.equal(m3.state.body.value,'new version saved elsewhere')
    assert.equal(m3.state.conflict.value,false)
    await m3.state.choose(noteB)
    await m3.state.choose(m3.state.notes.value.find((n:any)=>n.id===noteA.id))
    assert.equal(m3.state.body.value,'new version saved elsewhere')
    assert.equal(m3.state.conflict.value,false)
    m3.unmount();await new Promise(setImmediate)
  }finally{f.close()}
})

test('0.20.31 game favorite/rating/review, software favorite and v37 unarchive migration',async()=>{
  const { listGames, gameCounts, updateGame } = await import('../electron/kinds/game/db.ts')
  const { listSoftware, counts: softwareCounts, updateSoftware } = await import('../electron/kinds/software/db.ts')
  const f=fixture()
  try{
    const updated=updateGame(f.db,f.id,{favorite:true,rating:4.3,review:'通关后回味无穷'})!
    assert.equal(updated.favorite,true)
    assert.equal(updated.rating,4.5)
    assert.equal(updated.review,'通关后回味无穷')
    assert.equal(updateGame(f.db,f.id,{rating:9.9})!.rating,5)
    assert.equal(updateGame(f.db,f.id,{rating:-2})!.rating,0)
    updateGame(f.db,f.id,{rating:4.5,last_played_at:Date.now()})
    assert.equal(gameCounts(f.db).favorite,1)
    assert.equal(gameCounts(f.db).recent,1)
    assert.equal(listGames(f.db,{favorite:true}).length,1)
    assert.equal(listGames(f.db,{recent:true,sort:'rating'}).length,1)
    f.db.prepare("INSERT INTO resource (id, kind, path, file_name, source_dir, name_zh, name_en, category, created_at, updated_at) VALUES ('sw-fav-1', 'software', 'C:\\Tools\\demo.exe', 'demo.exe', 'C:\\Tools', '演示工具', 'Demo', '其他', 1, 1)").run()
    f.db.prepare("INSERT INTO software_meta (resource_id) VALUES ('sw-fav-1')").run()
    const swFav=updateSoftware(f.db,'sw-fav-1',{favorite:true,last_used_at:Date.now()})!
    assert.equal(swFav.favorite,true)
    assert.equal(softwareCounts(f.db,60).favorite,1)
    assert.equal(softwareCounts(f.db,60).recent,1)
    assert.equal(listSoftware(f.db,{favorite:true}).length,1)
    assert.equal(listSoftware(f.db,{recent:true}).length,1)
    // Verify v37 migration unarchives legacy archived software & game rows
    f.db.prepare("UPDATE resource SET is_archived = 1 WHERE id IN (?, 'sw-fav-1')").run(f.id)
    f.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('_schema', '36')").run()
    initSchema(f.db,KINDS)
    assert.equal(listGames(f.db,{group:'all'}).some(g=>g.id===f.id),true)
    assert.equal(listSoftware(f.db,{group:'all'}).some(s=>s.id==='sw-fav-1'),true)
  }finally{f.close()}
})

test('0.20.33 game directory organize, undo, safety protection and bulk delete with local files preserving save backups',async()=>{
  const { previewGameOrganize, applyGameOrganize, undoGameOrganize, readGameOrganizePlans, previewGameRemoval, applyGameRemovalBatch } = await import('../electron/kinds/game/organize.ts')
  const { deleteGame, insertGame } = await import('../electron/kinds/game/db.ts')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-game-org-'))
  const db = new DatabaseSync(':memory:')
  initSchema(db, KINDS)
  try {
    const scanRoot = path.join(root, 'ScanRoot')
    const orgRoot = path.join(root, 'OrganizedGames')
    const vaultBackupRoot = path.join(root, 'Vault', 'save-backups')
    const historyFile = path.join(root, 'Vault', 'library-layout', 'game-organize-history.json')
    fs.mkdirSync(scanRoot, { recursive: true })
    fs.mkdirSync(orgRoot, { recursive: true })

    // Game 1: independent directory with internal save + internal linked guide + external save
    const g1Dir = path.join(scanRoot, 'ChronoDemo')
    const g1Exe = path.join(g1Dir, 'Chrono.exe')
    const g1Save = path.join(g1Dir, 'saves')
    const g1Guide = path.join(g1Dir, 'guide.txt')
    const extSave = path.join(root, 'ExternalSaves', 'Chrono')
    fs.mkdirSync(g1Save, { recursive: true })
    fs.mkdirSync(extSave, { recursive: true })
    fs.writeFileSync(g1Exe, 'MZ')
    fs.writeFileSync(path.join(g1Save, 'slot1.sav'), 'save-data')
    fs.writeFileSync(g1Guide, 'walkthrough')
    const { id: g1Id } = insertGame(db as any, {
      exe_path: g1Exe,
      name_zh: '时空演示',
      name_en: 'ChronoDemo',
      summary: '',
      description: '',
      category: '角色扮演',
      tags: [],
      official_url: '',
      source_dir: g1Dir,
      file_size: 2,
      save_paths: [{ path: g1Save, verified_at: 12345 }, { path: extSave, verified_at: 99999 }],
      linked_files: [{ path: g1Guide, label: '攻略', type: 'guide' }]
    })

    // Game 2 & Game 3 share the same directory -> must be protected from whole-folder move/delete
    const sharedDir = path.join(scanRoot, 'SharedPack')
    fs.mkdirSync(sharedDir, { recursive: true })
    const g2Exe = path.join(sharedDir, 'Alpha.exe')
    const g3Exe = path.join(sharedDir, 'Beta.exe')
    fs.writeFileSync(g2Exe, 'MZ')
    fs.writeFileSync(g3Exe, 'MZ')
    const { id: g2Id } = insertGame(db as any, {
      exe_path: g2Exe, name_zh: '共用A', name_en: 'Alpha', summary: '', description: '', category: '动作',
      tags: [], official_url: '', source_dir: sharedDir, file_size: 2, save_paths: [], linked_files: []
    })
    insertGame(db as any, {
      exe_path: g3Exe, name_zh: '共用B', name_en: 'Beta', summary: '', description: '', category: '动作',
      tags: [], official_url: '', source_dir: sharedDir, file_size: 2, save_paths: [], linked_files: []
    })

    // Preview organize
    const preview = await previewGameOrganize(db as any, orgRoot, {
      protectedPaths: [scanRoot, vaultBackupRoot]
    })
    assert.equal(preview.ready, 1)
    assert.equal(preview.blocked, 2)
    const p1 = preview.items.find((i) => i.id === g1Id)!
    assert.equal(p1.status, 'ready')
    assert.equal(p1.to, path.join(orgRoot, '角色扮演', 'ChronoDemo'))
    assert.equal(preview.items.find((i) => i.id === g2Id)!.status, 'blocked')

    // Running game is blocked
    const runningPreview = await previewGameOrganize(db as any, orgRoot, {
      ids: [g1Id],
      protectedPaths: [scanRoot],
      isRunning: (id) => id === g1Id
    })
    assert.equal(runningPreview.items[0].status, 'blocked')

    // Apply organize
    const applied = await applyGameOrganize(db as any, [g1Id, g2Id], orgRoot, historyFile, {
      protectedPaths: [scanRoot, vaultBackupRoot]
    })
    assert.equal(applied.moved, 1)
    assert.equal(applied.failed, 1)
    const movedG1 = getGame(db as any, g1Id)!
    const movedDir = path.join(orgRoot, '角色扮演', 'ChronoDemo')
    assert.equal(movedG1.source_dir, movedDir)
    assert.equal(movedG1.path, path.join(movedDir, 'Chrono.exe'))
    assert.equal(movedG1.linked_files[0].path, path.join(movedDir, 'guide.txt'))
    assert.equal(movedG1.save_paths[0].path, path.join(movedDir, 'saves'))
    assert.equal(movedG1.save_paths[0].verified_at, 0)
    assert.equal(movedG1.save_paths[1].path, extSave)
    assert.equal(movedG1.save_paths[1].verified_at, 99999)
    assert.equal(fs.existsSync(g1Dir), false)
    assert.equal(fs.existsSync(path.join(movedDir, 'Chrono.exe')), true)

    // Undo organize
    const plans = readGameOrganizePlans(historyFile)
    assert.equal(plans.length, 1)
    const undone = await undoGameOrganize(db as any, plans[0].id, historyFile)
    assert.equal(undone.restored, 1)
    assert.equal(undone.failed, 0)
    assert.equal(fs.existsSync(g1Exe), true)
    assert.equal(fs.existsSync(movedDir), false)
    assert.equal(getGame(db as any, g1Id)!.source_dir, g1Dir)

    // Create a save backup for g1, then test previewGameRemoval + applyGameRemovalBatch
    const backup = await createBackup(db as any, getGame(db as any, g1Id)!, g1Save, { backupRoot: vaultBackupRoot, note: '保留验证' })
    assert.equal(backup.ok, true)
    const removePrev = await previewGameRemoval(db as any, [g1Id, g2Id], { protectedPaths: [scanRoot, vaultBackupRoot] })
    const r1 = removePrev.items.find((i) => i.id === g1Id)!
    const r2 = removePrev.items.find((i) => i.id === g2Id)!
    assert.equal(r1.canDeleteFiles, true)
    assert.equal(r1.targetPath, g1Dir)
    assert.equal(r1.backupCount, 1)
    assert.equal(r2.canDeleteFiles, false)

    const trashedPaths: string[] = []
    const batchRes = await applyGameRemovalBatch(db as any, [g1Id, g2Id], true, {
      expectedTargets: removePrev.targets,
      protectedPaths: [scanRoot, vaultBackupRoot],
      trash: async (target) => {
        trashedPaths.push(target)
        fs.rmSync(target, { recursive: true, force: true })
      },
      removeRecord: (id) => deleteGame(db as any, id)
    })
    assert.equal(batchRes.removed, 2)
    assert.equal(batchRes.trashed, 1)
    assert.deepEqual(trashedPaths, [g1Dir])
    assert.equal(fs.existsSync(sharedDir), true, 'shared directory must never be deleted')
    assert.equal(fs.existsSync(g3Exe), true)
    assert.equal(listBackups(db as any, g1Id).length, 1, 'save_backups record must be preserved')
    assert.equal(fs.existsSync(backup.backup!.backup_dir), true, 'save backup files on disk must be preserved')
  } finally {
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('0.20.34 game organize security hardening: apk single-file, path guards, save_backups rebasing, partial undo and removal safety', async () => {
  const {
    validateGameOrganizeRoot,
    previewGameOrganize,
    applyGameOrganize,
    undoGameOrganize,
    readGameOrganizePlans,
    previewGameRemoval,
    applyGameRemovalBatch
  } = await import('../electron/kinds/game/organize.ts')
  const { insertGame, deleteGame } = await import('../electron/kinds/game/db.ts')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-game-org-sec-'))
  const db = new DatabaseSync(':memory:')
  initSchema(db, KINDS)
  try {
    const internalDir = path.join(root, 'InternalVault')
    const orgRoot = path.join(root, 'OrgTarget')
    fs.mkdirSync(internalDir, { recursive: true })
    fs.mkdirSync(orgRoot, { recursive: true })

    // 1. validateGameOrganizeRoot rejects device prefixes, UNC, drive root, system dir, internal dir, and junction
    await assert.rejects(() => validateGameOrganizeRoot('\\\\?\\C:\\Games', [internalDir]), /盘符|本地绝对路径/)
    await assert.rejects(() => validateGameOrganizeRoot('\\\\.\\C:\\Games', [internalDir]), /盘符|本地绝对路径/)
    await assert.rejects(() => validateGameOrganizeRoot('\\\\server\\share\\Games', [internalDir]), /盘符|本地绝对路径/)
    await assert.rejects(() => validateGameOrganizeRoot('C:\\', [internalDir]), /根目录/)
    if (process.env.SystemRoot) {
      await assert.rejects(() => validateGameOrganizeRoot(process.env.SystemRoot!, [internalDir]), /系统目录/)
    }
    if (process.env.APPDATA) {
      await assert.rejects(() => validateGameOrganizeRoot(process.env.APPDATA!, [internalDir]), /系统目录/)
    }
    await assert.rejects(() => validateGameOrganizeRoot(os.tmpdir(), []), /系统目录/)
    await assert.rejects(() => validateGameOrganizeRoot(internalDir, [internalDir]), /内部目录/)
    const junctionRoot = path.join(root, 'OrgJunction')
    fs.symlinkSync(orgRoot, junctionRoot, 'junction')
    try {
      await assert.rejects(() => validateGameOrganizeRoot(junctionRoot, [internalDir]), /符号链接/)
    } finally {
      fs.unlinkSync(junctionRoot)
    }

    // 2. .apk game ALWAYS uses single-file scope and NEVER moves or deletes sibling files
    const apkFolder = path.join(root, 'Downloads')
    fs.mkdirSync(apkFolder, { recursive: true })
    const apkPath = path.join(apkFolder, 'PocketQuest.apk')
    const siblingNote = path.join(apkFolder, 'unrelated-sibling.txt')
    fs.writeFileSync(apkPath, 'PK-apk-payload')
    fs.writeFileSync(siblingNote, 'keep-me-safe')
    const { id: apkId } = insertGame(db as any, {
      exe_path: apkPath,
      name_zh: '口袋冒险',
      name_en: 'PocketQuest',
      summary: '',
      description: '',
      category: '安卓',
      tags: [],
      official_url: '',
      source_dir: apkFolder,
      file_size: 14,
      save_paths: [],
      linked_files: []
    })

    const apkPrev = await previewGameOrganize(db as any, orgRoot, {
      ids: [apkId],
      internalProtectedDirs: [internalDir]
    })
    assert.equal(apkPrev.items[0].scope, 'file')
    assert.equal(apkPrev.items[0].status, 'ready')
    assert.equal(apkPrev.items[0].to, path.join(orgRoot, '安卓', 'PocketQuest.apk'))

    const historyFile = path.join(internalDir, 'game-organize-history.json')
    const apkMoved = await applyGameOrganize(db as any, [apkId], orgRoot, historyFile, {
      internalProtectedDirs: [internalDir]
    })
    assert.equal(apkMoved.moved, 1)
    assert.equal(fs.existsSync(siblingNote), true, 'sibling file in apk parent folder must stay untouched')
    assert.equal(fs.existsSync(path.join(orgRoot, '安卓', 'PocketQuest.apk')), true)

    // Removal preview for apk also scopes to single file only
    const apkRemPrev = await previewGameRemoval(db as any, [apkId], { internalProtectedDirs: [internalDir] })
    assert.equal(apkRemPrev.items[0].targetType, 'file')
    assert.equal(apkRemPrev.items[0].targetPath, path.join(orgRoot, '安卓', 'PocketQuest.apk'))

    // 3. applyGameRemovalBatch with deleteFiles=true and missing expectedTargets must throw
    await assert.rejects(
      () => applyGameRemovalBatch(db as any, [apkId], true, { trash: async () => {}, removeRecord: (id) => deleteGame(db as any, id) }),
      /安全预览/
    )

    // 4. Two games organized together -> partial undo (one running) marks first undone, then second retry succeeds cleanly & marks plan undone_at
    const gADir = path.join(root, 'Scan', 'GameA')
    const gBDir = path.join(root, 'Scan', 'GameB')
    const gASave = path.join(gADir, 'saves')
    fs.mkdirSync(gASave, { recursive: true })
    fs.mkdirSync(gBDir, { recursive: true })
    const gAExe = path.join(gADir, 'A.exe')
    const gBExe = path.join(gBDir, 'B.exe')
    fs.writeFileSync(gAExe, 'MZ')
    fs.writeFileSync(path.join(gASave, 'slot.sav'), 'saveA')
    fs.writeFileSync(gBExe, 'MZ')
    const { id: gAId } = insertGame(db as any, {
      exe_path: gAExe, name_zh: '游戏甲', name_en: 'GameA', summary: '', description: '', category: '策略',
      tags: [], official_url: '', source_dir: gADir, file_size: 2,
      save_paths: [{ path: gASave, verified_at: 111 }], linked_files: []
    })
    const { id: gBId } = insertGame(db as any, {
      exe_path: gBExe, name_zh: '游戏乙', name_en: 'GameB', summary: '', description: '', category: '策略',
      tags: [], official_url: '', source_dir: gBDir, file_size: 2, save_paths: [], linked_files: []
    })
    const backupRoot = path.join(internalDir, 'save-backups')
    const made = await createBackup(db as any, getGame(db as any, gAId)!, gASave, { backupRoot })
    assert.equal(made.ok, true)

    const dualApply = await applyGameOrganize(db as any, [gAId, gBId], orgRoot, historyFile, {
      protectedPaths: [path.join(root, 'Scan'), backupRoot],
      internalProtectedDirs: [internalDir]
    })
    assert.equal(dualApply.moved, 2)
    // Verify save_backups.save_path was rebased to new organized path
    const rebasedBackups = listBackups(db as any, gAId)
    assert.equal(rebasedBackups[0].save_path, path.join(orgRoot, '策略', 'GameA', 'saves'))

    // First undo attempt: GameB is running -> GameA restores & marks step.undone=true, GameB stays moved
    const firstUndo = await undoGameOrganize(db as any, dualApply.planId, historyFile, (id) => id === gBId)
    assert.equal(firstUndo.restored, 1)
    assert.equal(firstUndo.failed, 1)
    assert.equal(fs.existsSync(gAExe), true)
    assert.equal(listBackups(db as any, gAId)[0].save_path, gASave, 'save_backups.save_path restored on undo')
    const afterPartial = readGameOrganizePlans(historyFile).find((p) => p.id === dualApply.planId)!
    assert.equal(Boolean(afterPartial.undone_at), false, 'plan must stay retryable until all moved steps are undone')
    assert.equal(afterPartial.steps.find((s) => s.gameId === gAId)!.undone, true)

    // Second undo attempt: GameB stopped -> skips already-undone GameA, restores GameB, sets undone_at
    const secondUndo = await undoGameOrganize(db as any, dualApply.planId, historyFile)
    assert.equal(secondUndo.restored, 1)
    assert.equal(secondUndo.failed, 0)
    assert.equal(fs.existsSync(gBExe), true)
    const afterFull = readGameOrganizePlans(historyFile).find((p) => p.id === dualApply.planId)!
    assert.ok(afterFull.undone_at, 'plan marked undone_at once every moved step is undone')

    // 5. Overlap with save_backups.backup_dir blocks move/delete
    const overlapGameDir = path.join(root, 'Scan', 'OverlapBackup')
    const nestedBackup = path.join(overlapGameDir, 'backups', 'snap1')
    fs.mkdirSync(nestedBackup, { recursive: true })
    const ovExe = path.join(overlapGameDir, 'ov.exe')
    fs.writeFileSync(ovExe, 'MZ')
    const { id: ovId } = insertGame(db as any, {
      exe_path: ovExe, name_zh: '重叠备份', name_en: 'Overlap', summary: '', description: '', category: '策略',
      tags: [], official_url: '', source_dir: overlapGameDir, file_size: 2, save_paths: [], linked_files: []
    })
    db.prepare(
      'INSERT INTO save_backups (id, resource_id, save_path, backup_dir, size_bytes, file_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run('bk-overlap-1', ovId, path.join(overlapGameDir, 's'), nestedBackup, 10, 1, Date.now())
    const ovPrev = await previewGameOrganize(db as any, orgRoot, {
      ids: [ovId],
      protectedPaths: [path.join(root, 'Scan')],
      internalProtectedDirs: [internalDir]
    })
    assert.equal(ovPrev.items[0].status, 'blocked')
  } finally {
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
