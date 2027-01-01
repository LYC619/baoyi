import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { createRendererLoader } from './helpers/renderer-harness.ts'
import { DocumentLibrary } from '../electron/workspace/documents.ts'
import { WorkspaceLinks } from '../electron/workspace/links.ts'
import { TimelineLibrary } from '../electron/workspace/timeline.ts'
import { workspaceOperation, workspaceBusy } from '../electron/workspace/activity.ts'
import { isWebProjectPath, ProjectLibrary } from '../electron/kinds/project/library.ts'

test('workspace IPC rejects other windows/frames and imports only approved preview files', async t => {
  assert.ok(fs.existsSync('electron/ipc/workspace.ts'), 'workspace IPC is required')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-workspace-ipc-'))
  const db = new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys=ON'); initSchema(db, KINDS)
  t.after(() => { db.close(); assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep)); fs.rmSync(root, {recursive:true,force:true}) })
  const selected = path.join(root, 'selected.md'), outside = path.join(root, 'outside.md')
  fs.writeFileSync(selected, '# selected'); fs.writeFileSync(outside, '# outside')
  const controls = { cancelled:false, busy:false, restoring:false }
  const contents = { mainFrame:{}, send:()=>{} }, win = {isDestroyed:()=>false,webContents:contents}
  const event = {sender:contents,senderFrame:contents.mainFrame}, handlers = new Map<string,Function>()
  const load = createRendererLoader({
    'node:fs/promises':{...fs.promises,default:fs.promises},'node:path':{...path,default:path},
    electron:{app:{on(){},getPath:(name:string)=>{assert.equal(name,'userData');return root}},dialog:{showOpenDialog:async()=>({canceled:controls.cancelled,filePaths:[selected]}),showSaveDialog:async()=>({canceled:false,filePath:selected})},shell:{}},
    '../services/storage/database.ts': { getDb:()=>db },
    '../services/storage/settings-store.ts': { getSettings:()=>({hide_hentai:true,ai:{}}) },
    './library-backup.ts':{assertLibraryIdle:()=>{if(controls.busy||workspaceBusy())throw new Error('busy')},libraryRestoreInProgress:()=>controls.restoring},
    './archive.ts':{startImportedInsights:async()=>''},
    '../workspace/documents.ts':{DocumentLibrary},'../workspace/links.ts':{WorkspaceLinks},
    '../kinds/project/library.ts':{isWebProjectPath},
    '../workspace/timeline.ts':{TimelineLibrary},
    '../workspace/activity.ts':{workspaceOperation},
    '../workspace/assistant.ts':{generateTimeline:async(_db:unknown,id:string)=>({id:'draft-'+id,status:'draft'})},
    '../workspace/evidence.ts':{collectEvidence:async()=>null},
    '../services/system/window-focus.ts':{restoreWindowFocus:()=>{}}
  },{setInterval:()=>({unref(){}}),clearInterval(){},Buffer,Uint8Array,Date,Set,URL,structuredClone})
  load('electron/ipc/workspace.ts').registerWorkspaceIpc(()=>win,{handle:(name:string,fn:Function)=>handlers.set(name,fn)})
  // A real app boundary also starts the recycle cleanup; wait for it to finish.
  const readyBy=Date.now()+5000
  while(workspaceBusy()&&Date.now()<readyBy)await new Promise(resolve=>setTimeout(resolve,5))
  assert.equal(workspaceBusy(),false,'startup cleanup must finish before import assertions')
  const invoke = (name:string,...args:any[])=>Promise.resolve().then(()=>handlers.get('workspace:'+name)!(event,...args))
  assert.equal((await invoke('timeline:generate','project-fixture')).id,'draft-project-fixture')
  assert.throws(()=>handlers.get('workspace:documents:list')!({...event,senderFrame:{} }), /主窗口/)
  for(const channel of ['documents:covers:get','documents:covers:source','documents:covers:put','links:project-references','links:graph'])assert.throws(()=>handlers.get('workspace:'+channel)!({...event,senderFrame:{} }),/主窗口/)
  const webProj = new ProjectLibrary(db).registerWeb({ url: 'https://github.com/example/web-ipc-ref' })
  // R5 IPC 复核：通过 workspace:links:graph 校验自定义隐私规则下的游戏节点被过滤
  const now = Date.now()
  db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category) VALUES('ipc-priv-game','game',?,?,?,'p.exe','私密游戏','私人')").run(now, now, path.join(root, 'p.exe'))
  db.prepare("INSERT INTO game_meta(resource_id) VALUES('ipc-priv-game')").run()
  new WorkspaceLinks(db).add('project', webProj.id, 'ipc-priv-game')
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('hide_hentai','true')").run()
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('privacy_rules',?)").run(JSON.stringify({ game_categories: ['私人'] }))
  const graphResult = await invoke('links:graph', webProj.id)
  assert.equal(graphResult.center.id, webProj.id)
  assert.equal(graphResult.center.isWebOnly, true)
  assert.equal(graphResult.nodes.length, 0, 'workspace:links:graph IPC must filter custom privacy hidden nodes')
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('hide_hentai','false')").run()
  assert.equal((await invoke('links:graph', webProj.id)).nodes.length, 1)
  const filePick = await invoke('files:choose', webProj.id)
  await assert.rejects(invoke('files:preview', filePick.token, 'copy', 'project', 'selected.md'), /纯网页参考项目/)
  const preview = await invoke('documents:prepare-import',false,'certificate')
  assert.equal(preview.categoryId,'certificate','预览应继承当前分类')
  await assert.rejects(invoke('documents:confirm-import',preview.token,[outside]),/预览/)
  assert.equal(new DocumentLibrary(db).list().length,0)
  assert.equal((await invoke('documents:confirm-import',preview.token,[selected])).imported,1)
  assert.equal(new DocumentLibrary(db).list()[0].type,'certificate','确认时仍使用预览绑定的分类')
  const doc=new DocumentLibrary(db).list()[0],annotation=new DocumentLibrary(db).annotate(doc.id,{kind:'excerpt',quote:'selected',note:'',location:{page:1,offset:0}})
  const reads=await Promise.all([invoke('documents:content',doc.id),invoke('documents:content',doc.id)])
  assert.ok(reads.every(value=>value.text==='# selected'),'快速切换或重复读取不应互相阻塞')
  await assert.rejects(invoke('documents:export',doc.id,[annotation.id]),/原文件/)
  assert.equal(fs.readFileSync(selected,'utf8'),'# selected')
  await assert.rejects(invoke('documents:confirm-import',preview.token,[selected]),/失效/)
  controls.cancelled=true;assert.equal(await invoke('documents:prepare-import',false),null)
  controls.busy=true
  await assert.rejects(invoke('documents:update',doc.id,{notes:'blocked-when-busy'}),/busy/)
  // lightWrite: reading position & annotations stay unblocked while other modules are busy, but still reject during full DB restore.
  await invoke('documents:position',doc.id,{page:2,offset:0.25},10)
  assert.equal(new DocumentLibrary(db).get(doc.id)?.position.page,2)
  controls.restoring=true
  await assert.rejects(invoke('documents:position',doc.id,{page:3,offset:0},10),/资料库正在恢复/)
  controls.restoring=false
  assert.equal(new DocumentLibrary(db).get(doc.id)?.notes,'')
})
