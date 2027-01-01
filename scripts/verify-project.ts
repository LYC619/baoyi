import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { initSchema, SCHEMA_VERSION } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { VIDEO_JOBS_SQL } from '../electron/kinds/video/download/jobs.ts'

test('项目扫描识别用途、候选边界和多种入口，且不执行脚本', async () => {
  const { scanProjects } = await import('../electron/kinds/project/scanner.ts')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'baoyi-project-scan-'))
  try {
    const code = path.join(root, '工具'), report = path.join(root, '调研'), loose = path.join(root, '素材')
    await fs.mkdir(code); await fs.mkdir(report); await fs.mkdir(loose)
    await fs.writeFile(path.join(code, 'package.json'), JSON.stringify({ name:'arc',description:'写作工具',version:'1.2',scripts:{dev:'echo nope'} }))
    await fs.writeFile(path.join(code, 'README.md'), '# Arc\n\n写作工具说明。')
    await fs.writeFile(path.join(code, '启动.bat'), '@echo off\necho must not run')
    await fs.mkdir(path.join(report,'.git')); await fs.writeFile(path.join(report,'项目目录说明.md'),'# 要报\n\n正文草稿.docx：提交版。')
    await fs.writeFile(path.join(report,'正文草稿.docx'),'test'); await fs.writeFile(path.join(report,'图表.py'),'# helper')
    await fs.writeFile(path.join(loose,'photo.png'),'x'); await fs.writeFile(path.join(root,'诗词.md'),'# 诗词'); await fs.writeFile(path.join(root,'处理.py'),'# must not run')
    const candidates = await scanProjects(root,'discover')
    assert.equal(candidates.find(c=>c.path===code)?.category,'软件项目')
    assert.equal(candidates.find(c=>c.path===report)?.category,'调研写作')
    assert.equal(candidates.find(c=>c.path===loose)?.suggested,false)
    assert.ok(candidates.find(c=>c.path===code)?.entries.some(e=>e.path.endsWith('.bat')))
    assert.ok(candidates.some(c=>c.path.endsWith('诗词.md')))
    assert.ok(candidates.some(c=>c.path.endsWith('处理.py')))
    assert.equal((await scanProjects(code,'single')).length,1)
  } finally { await fs.rm(root,{recursive:true,force:true}) }
})

test('项目入库保留人工字段、备份关系和入口校验', async () => {
  const { ProjectLibrary } = await import('../electron/kinds/project/library.ts')
  const { scanProjects } = await import('../electron/kinds/project/scanner.ts')
  const db = new DatabaseSync(':memory:'); initSchema(db,KINDS)
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'baoyi-project-db-'))
  try {
    const library = new ProjectLibrary(db), [scan] = await scanProjects(root,'single')
    const item = library.register(scan)
    library.update(item.id,{name:'我的名字',pinned:true,source:'self',group:'工作'})
    assert.equal(library.register({...scan,name:'扫描名'}).name,'我的名字')
    assert.equal(library.get(item.id)?.pinned,true)
    assert.throws(()=>library.update(item.id,{defaultEntryId:'missing'}),/入口/)
    library.remove(item.id)
    assert.equal(library.list().length,0)
    assert.equal(await fs.stat(root).then(s=>s.isDirectory()),true)
  } finally { db.close(); await fs.rm(root,{recursive:true,force:true}) }
})

test('项目备份恢复包含入口，兼容 v13 且重置级联清空项目元数据',async()=>{
  const {ProjectLibrary}=await import('../electron/kinds/project/library.ts')
  const {scanProjects}=await import('../electron/kinds/project/scanner.ts')
  const {buildLibraryBackup,restoreLibraryBackup}=await import('../electron/services/storage/library-backup.ts')
  const db=new DatabaseSync(':memory:');initSchema(db,KINDS);db.exec(VIDEO_JOBS_SQL)
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'baoyi-project-backup-'))
  try{
    const lib=new ProjectLibrary(db),item=lib.register((await scanProjects(root,'single'))[0]);lib.update(item.id,{source:'third-party',group:'测试'})
    const backup=buildLibraryBackup(db);assert.equal(backup.tables.project_meta.length,1)
    lib.remove(item.id);restoreLibraryBackup(db,backup);assert.equal(lib.get(item.id)?.source,'third-party')
    const invalid=structuredClone(backup);invalid.tables.project_meta[0].default_entry='nonexistent';assert.throws(()=>restoreLibraryBackup(db,invalid),/entry/);assert.equal(lib.get(item.id)?.group,'测试')
    db.exec('DELETE FROM resource');assert.equal((db.prepare('SELECT count(*) n FROM project_meta').get() as any).n,0)
    const legacy:any=buildLibraryBackup(db);legacy.schema_version=13;delete legacy.tables.project_meta;restoreLibraryBackup(db,legacy);assert.equal(lib.list().length,0)
  }finally{db.close();await fs.rm(root,{recursive:true,force:true})}
})

test('跨库重定位更新结构化路径并保留路径形状的标签与备注',async()=>{
  const {ProjectLibrary}=await import('../electron/kinds/project/library.ts')
  const {scanProjects}=await import('../electron/kinds/project/scanner.ts')
  const {rebaseLibraryPaths}=await import('../electron/kinds/project/paths.ts')
  const db=new DatabaseSync(':memory:');initSchema(db,KINDS)
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'baoyi-project-paths-'))
  try{
    const source=path.join(base,'old'),target=path.join(base,'new');await fs.mkdir(source)
    const lib=new ProjectLibrary(db),item=lib.register((await scanProjects(source,'single'))[0])
    const entry={...item.entries[0],label:source,cwd:source,args:[source,path.join(base,'external')],role:'工具'}
    lib.update(item.id,{entries:[entry],notes:source})
    db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name) VALUES('s','software',1,1,?,'app.exe')").run(path.join(source,'app.exe'))
    db.prepare("INSERT INTO software_meta(resource_id,link_target) VALUES('s',?)").run(path.join(source,'app.exe'))
    rebaseLibraryPaths(db,source,target)
    const moved=lib.get(item.id)!
    assert.equal(moved.entries[0].label,source);assert.equal(moved.notes,source)
    assert.deepEqual(moved.entries[0].args,[target,path.join(base,'external')]);assert.equal(moved.entries[0].cwd,target)
    assert.equal((db.prepare("SELECT link_target FROM software_meta WHERE resource_id='s'").get() as any).link_target,path.join(target,'app.exe'))
  }finally{db.close();await fs.rm(base,{recursive:true,force:true})}
})


test('v13 库升级新增项目表并保留既有资源与自定义分类',()=>{
  const db=new DatabaseSync(':memory:');initSchema(db,KINDS.filter(k=>k.kind!=='project'))
  try{
    db.prepare("UPDATE settings SET value='13' WHERE key='_schema'").run()
    db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,notes) VALUES('old-resource','software',1,1,'D:\\fixture\\app.exe','app.exe','保留旧备注')").run()
    db.prepare("INSERT INTO software_meta(resource_id) VALUES('old-resource')").run()
    db.prepare("INSERT INTO categories(id,kind,name) VALUES('custom-before-upgrade','software','我的自定义类别')").run()
    initSchema(db,KINDS)
    assert.equal((db.prepare("SELECT value FROM settings WHERE key='_schema'").get() as any).value,String(SCHEMA_VERSION))
    assert.equal((db.prepare("SELECT notes FROM resource WHERE id='old-resource'").get() as any).notes,'保留旧备注')
    assert.ok(db.prepare("SELECT id FROM categories WHERE id='custom-before-upgrade'").get())
    assert.equal((db.prepare('SELECT COUNT(*) n FROM project_meta').get() as any).n,0)
    initSchema(db,KINDS)
    assert.equal((db.prepare('SELECT COUNT(*) n FROM resource').get() as any).n,1)
  }finally{db.close()}
})

test('外部 EXE 入口启动信任按路径/参数/工作目录哈希落库且受 500 条上限约束',async()=>{
  const {isProjectLaunchTrusted,projectLaunchTrustHash,readProjectLaunchTrust,recordProjectLaunchTrust}=await import('../electron/kinds/project/library.ts')
  const db=new DatabaseSync(':memory:');initSchema(db,KINDS)
  try{
    const h1=projectLaunchTrustHash('C:\\Tools\\App.exe',['--port','3000'],'C:\\Work\\Proj')
    const h1Case=projectLaunchTrustHash('c:\\tools\\app.exe',['--port','3000'],'c:\\work\\proj\\')
    const hArgs=projectLaunchTrustHash('C:\\Tools\\App.exe',['--port','4000'],'C:\\Work\\Proj')
    const hCwd=projectLaunchTrustHash('C:\\Tools\\App.exe',['--port','3000'],'C:\\Work\\Other')
    assert.equal(h1,h1Case,'路径与工作目录大小写和尾部斜杠应归一化')
    assert.notEqual(h1,hArgs,'修改参数应使旧信任失效')
    assert.notEqual(h1,hCwd,'修改工作目录应使旧信任失效')
    assert.equal(isProjectLaunchTrusted(db,h1),false)
    recordProjectLaunchTrust(db,h1)
    assert.equal(isProjectLaunchTrusted(db,h1),true)
    assert.equal(isProjectLaunchTrusted(db,hArgs),false)
    assert.equal(isProjectLaunchTrusted(db,hCwd),false)
    for(let i=0;i<510;i++)recordProjectLaunchTrust(db,'h-'+i)
    const all=readProjectLaunchTrust(db)
    assert.equal(all.length,500,'信任记录最多保留 500 条')
    assert.equal(all.includes(h1),false,'超限时应淘汰最早记录')
    assert.equal(all.includes('h-509'),true)
  }finally{db.close()}
})

test('项目列表异步可用性校验并发排队不丢弃并及时反映路径失效',async()=>{
  const {ProjectLibrary,projectAvailability}=await import('../electron/kinds/project/library.ts')
  const {scanProjects}=await import('../electron/kinds/project/scanner.ts')
  const db=new DatabaseSync(':memory:');initSchema(db,KINDS)
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'baoyi-project-avail-'))
  const prevOnChanged=projectAvailability.onChanged
  let notified=0
  projectAvailability.clear()
  projectAvailability.onChanged=()=>{notified++}
  try{
    const dirA=path.join(base,'alpha'),dirB=path.join(base,'beta')
    await fs.mkdir(dirA);await fs.mkdir(dirB)
    const lib=new ProjectLibrary(db)
    const a=lib.register((await scanProjects(dirA,'single'))[0])
    const b=lib.register((await scanProjects(dirB,'single'))[0])
    // 第一次触发后台检查的同时立刻删除 dirB 并再次 list()，确保新列表排队不被丢弃
    lib.list()
    await fs.rm(dirB,{recursive:true,force:true})
    lib.list()
    await projectAvailability.idle()
    const items=lib.list()
    assert.equal(items.find(x=>x.id===a.id)?.available,true)
    assert.equal(items.find(x=>x.id===b.id)?.available,false)
    assert.ok(notified>=1,'目录状态变化后应推送变更通知')
  }finally{
    projectAvailability.onChanged=prevOnChanged
    projectAvailability.clear()
    db.close()
    await fs.rm(base,{recursive:true,force:true})
  }
})

test('网页参考项目支持自动命名、网址校验、编辑、一键绑定本地目录与备份恢复', async () => {
  const { ProjectLibrary, deriveWebProjectName, isWebProjectPath, normalizeProjectUrl } = await import('../electron/kinds/project/library.ts')
  const { scanProjects } = await import('../electron/kinds/project/scanner.ts')
  const { buildLibraryBackup, restoreLibraryBackup } = await import('../electron/services/storage/library-backup.ts')
  const db = new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys=ON'); initSchema(db, KINDS); db.exec(VIDEO_JOBS_SQL)
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'baoyi-project-web-'))
  try {
    assert.equal(isWebProjectPath('https://github.com/octocat/hello-world'), true)
    assert.equal(isWebProjectPath('D:\\work\\demo'), false)
    assert.equal(normalizeProjectUrl('https://github.com/octocat/hello-world/'), 'https://github.com/octocat/hello-world')
    assert.equal(deriveWebProjectName('https://github.com/octocat/hello-world.git'), 'octocat/hello-world')
    assert.throws(() => normalizeProjectUrl('ftp://example.com/repo'), /HTTP/i)
    assert.throws(() => normalizeProjectUrl('https://user:pass@github.com/a/b'), /账号密码/)

    const lib = new ProjectLibrary(db)
    const web = lib.registerWeb({
      url: 'https://github.com/vuejs/core/',
      summary: 'Vue 3 响应式源码参考',
      group: '前端参考',
      tags: ['Vue', '源码']
    })
    assert.equal(web.isWebOnly, true)
    assert.equal(web.available, true)
    assert.equal(web.path, '')
    assert.equal(web.repoUrl, 'https://github.com/vuejs/core')
    assert.equal(web.name, 'vuejs/core')
    assert.equal(web.category, '参考项目')
    assert.equal(web.source, 'third-party')
    assert.equal(web.entries.length, 1)
    assert.equal(web.entries[0].type, 'url')
    assert.equal(web.defaultEntryId, web.entries[0].id)

    // Duplicate web URL rejected
    assert.throws(() => lib.registerWeb({ url: 'https://github.com/vuejs/core' }), /已登记/)
    // Cannot clear repoUrl on web-only project
    assert.throws(() => lib.update(web.id, { repoUrl: '' }), /必须保留网页地址/)

    // Edit repoUrl updates canonical path & default URL entry
    const edited = lib.update(web.id, { repoUrl: 'https://github.com/vuejs/core/tree/main', notes: '重点看 reactivity 模块' })
    assert.equal(edited.isWebOnly, true)
    assert.equal(edited.repoUrl, 'https://github.com/vuejs/core/tree/main')
    assert.equal(edited.entries[0].path, 'https://github.com/vuejs/core/tree/main')
    assert.equal(edited.notes, '重点看 reactivity 模块')

    // Backup & restore round-trip preserves web-only project and repoUrl
    const backup = buildLibraryBackup(db)
    const targetDb = new DatabaseSync(':memory:'); targetDb.exec('PRAGMA foreign_keys=ON'); initSchema(targetDb, KINDS); targetDb.exec(VIDEO_JOBS_SQL)
    try {
      restoreLibraryBackup(targetDb, backup)
      const restored = new ProjectLibrary(targetDb).get(web.id)!
      assert.equal(restored.isWebOnly, true)
      assert.equal(restored.available, true)
      assert.equal(restored.repoUrl, 'https://github.com/vuejs/core/tree/main')
      assert.deepEqual(restored.tags, ['Vue', '源码'])
    } finally { targetDb.close() }

    // Bind local directory upgrades project in place while preserving id, repoUrl, tags, notes, and URL entry
    const localDir = path.join(base, 'vue-core-local')
    await fs.mkdir(localDir)
    await fs.writeFile(path.join(localDir, 'README.md'), '# Vue Core Local')
    const [scan] = await scanProjects(localDir, 'single')
    const bound = lib.bindLocalPath(web.id, scan)
    assert.equal(bound.id, web.id)
    assert.equal(bound.isWebOnly, false)
    assert.equal(bound.available, true)
    assert.equal(bound.path, localDir)
    assert.equal(bound.repoUrl, 'https://github.com/vuejs/core/tree/main')
    assert.equal(bound.name, 'vuejs/core')
    assert.equal(bound.notes, '重点看 reactivity 模块')
    assert.deepEqual(bound.tags, ['Vue', '源码'])
    assert.ok(bound.entries.some(e => e.type === 'url' && e.path === 'https://github.com/vuejs/core/tree/main'))
    assert.ok(bound.entries.some(e => e.path === localDir))

    // Already local cannot bind again
    assert.throws(() => lib.bindLocalPath(web.id, scan), /已绑定本地目录/)

    // R8 / R8-A / R8-B regression: after binding locally, updating or clearing repoUrl must sync only the exact auto URL entry
    // while preserving independent custom URL entries (including case-sensitive paths and trailing-slash variants like /old vs /old/)
    lib.saveEntry(web.id, {
      id: 'custom-doc-url-upper',
      label: '官方文档（大写路径）',
      type: 'url',
      path: 'https://docs.example.com/Guide',
      role: '参考文档',
      args: [],
      cwd: '',
      resourceId: ''
    })
    lib.saveEntry(web.id, {
      id: 'custom-doc-url-lower',
      label: '官方文档（小写路径）',
      type: 'url',
      path: 'https://docs.example.com/guide',
      role: '参考文档',
      args: [],
      cwd: '',
      resourceId: ''
    })
    const withCustomDocUrls = lib.saveEntry(web.id, {
      id: 'custom-slash',
      label: '独立带斜杠文档',
      type: 'url',
      path: 'https://github.com/vuejs/core/tree/main/',
      role: '参考文档',
      args: [],
      cwd: '',
      resourceId: ''
    })
    assert.equal(withCustomDocUrls.entries.filter(e => e.type === 'url').length, 4)

    const updatedAfterBind = lib.update(web.id, { repoUrl: 'https://github.com/vuejs/core-next' })
    assert.equal(updatedAfterBind.isWebOnly, false)
    assert.equal(updatedAfterBind.repoUrl, 'https://github.com/vuejs/core-next')
    const urlPathsAfterUpdate = updatedAfterBind.entries.filter(e => e.type === 'url').map(e => e.path)
    assert.ok(urlPathsAfterUpdate.includes('https://github.com/vuejs/core-next'), 'auto URL entry must update to new repoUrl after local bind')
    assert.ok(!urlPathsAfterUpdate.includes('https://github.com/vuejs/core/tree/main'), 'old repoUrl entry must not linger after update')
    assert.ok(urlPathsAfterUpdate.includes('https://docs.example.com/Guide'), 'case-sensitive custom URL /Guide must not be merged or lost')
    assert.ok(urlPathsAfterUpdate.includes('https://docs.example.com/guide'), 'case-sensitive custom URL /guide must not be merged or lost')
    assert.equal(
      updatedAfterBind.entries.find(e => e.id === 'custom-slash')?.path,
      'https://github.com/vuejs/core/tree/main/',
      'independent trailing-slash URL entry must not be overwritten when repoUrl changes'
    )

    // Clearing repoUrl on local project removes only the auto-matched URL entry while keeping all independent URL entries intact
    const clearedUrl = lib.update(web.id, { repoUrl: '' })
    assert.equal(clearedUrl.repoUrl, '')
    assert.equal(clearedUrl.isWebOnly, false)
    assert.deepEqual(clearedUrl.entries.filter(e => e.type === 'url').map(e => e.path), [
      'https://docs.example.com/Guide',
      'https://docs.example.com/guide',
      'https://github.com/vuejs/core/tree/main/'
    ])
  } finally {
    db.close()
    await fs.rm(base, { recursive: true, force: true })
  }
})
