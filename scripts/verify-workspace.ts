import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { ProjectLibrary } from '../electron/kinds/project/library.ts'
import { DocumentLibrary } from '../electron/workspace/documents.ts'
import { WorkspaceLinks } from '../electron/workspace/links.ts'
import { TimelineLibrary } from '../electron/workspace/timeline.ts'
import { buildLibraryBackup, restoreLibraryBackup } from '../electron/services/storage/library-backup.ts'
import { VIDEO_JOBS_SQL } from '../electron/kinds/video/download/jobs.ts'
import { collectEvidence } from '../electron/workspace/evidence.ts'

async function fixture(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'baoyi-workspace-'))
  const db = new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys=ON'); initSchema(db, KINDS); db.exec(VIDEO_JOBS_SQL)
  t.after(async () => { db.close(); await fs.rm(root, { recursive: true, force: true }) })
  const file = path.join(root, '参考.md'); await fs.writeFile(file, '# 参考\n\n事务是一个逻辑单元。\n\n用于项目记录。')
  const project = new ProjectLibrary(db).register({ path: root, name: '研究项目', summary: '', category: '调研写作', source: 'self', version: '', entries: [], evidence: '', suggested: true, warnings: [] })
  return { db, root, file, project, docs: new DocumentLibrary(db), links: new WorkspaceLinks(db), timeline: new TimelineLibrary(db) }
}

test('资料重复导入和重新定位保留人工内容、摘录与稳定引用', async t => {
  const { docs, links, project, file, root } = await fixture(t)
  const item = await docs.register(file)
  docs.update(item.id, { name: '自己的标题', type: 'paper', author: '作者', tags: ['事务'] })
  const annotation = docs.annotate(item.id, { kind: 'excerpt', quote: '事务是一个逻辑单元。', note: '我的理解', location: { page: 1, offset: .3 } })
  const link = links.add('project', project.id, item.id, annotation.id)
  assert.equal(links.add('project', project.id, item.id, annotation.id).id, link.id)
  assert.equal((await docs.register(file)).name, '自己的标题')
  docs.savePosition(item.id, { page: 2, offset: .4 }, 3)
  const moved = path.join(root, '改名.md'); await fs.rename(file, moved)
  assert.equal(docs.get(item.id)?.available, false)
  await docs.relocate(item.id, moved)
  assert.equal(docs.get(item.id)?.position.page, 2)
  assert.equal(links.list('project', project.id)[0].path, moved)
  assert.equal(docs.annotations(item.id)[0].note, '我的理解')
  docs.remove(item.id)
  assert.equal(links.list('project', project.id)[0].quote, '事务是一个逻辑单元。')
  assert.equal(links.list('project', project.id)[0].missing, true)
  assert.equal(await fs.readFile(moved, 'utf8'), '# 参考\n\n事务是一个逻辑单元。\n\n用于项目记录。')
})

test('资料类型、位置和摘录归属校验，扫描排除依赖和执行文件', async t => {
  const { docs, links, project, file, root } = await fixture(t)
  const a = await docs.register(file)
  const other = path.join(root, '合同.txt'); await fs.writeFile(other, '租赁合同')
  const contract=docs.saveCategory({name:'合同',description:'协议',behavior:'contract',order:8})
  const b = await docs.register(other); docs.update(b.id, { type: contract.id, counterpart: '出租方', expiresOn: '2027-01-01' })
  assert.equal(docs.get(b.id)?.readable, false)
  assert.throws(() => docs.savePosition(a.id, { page: -1, offset: 0 }, 2))
  assert.throws(() => docs.update(b.id, { expiresOn: '2026-02-30' }))
  const mark = docs.annotate(a.id, { kind: 'bookmark', quote: '', note: '位置', location: { page: 1, offset: 0 } })
  assert.throws(() => links.add('project', project.id, b.id, mark.id))
  await fs.mkdir(path.join(root, 'node_modules')); await fs.writeFile(path.join(root, 'node_modules', 'hidden.md'), 'hidden')
  await fs.writeFile(path.join(root, 'danger.ps1'), 'exit')
  const scan = await docs.scan([root]); assert.equal(scan.items.length, 2)
  assert.ok(scan.items.every(x => !x.path.includes('node_modules')))
})

test('项目草稿确认、重复来源去重和人工修订保护', async t => {
  const { timeline, project } = await fixture(t)
  timeline.updateContext(project.id, { ...timeline.context(project.id), current: '整理文献', next: '写研究方法' })
  const draft = timeline.suggest(project.id, { title: '文献更新', body: '新增两份资料', source: 'directory', sourceKey: 'change-1', evidence: ['参考.md'] })
  assert.equal(draft.status, 'draft')
  assert.equal(timeline.events(project.id).filter(x => x.status === 'published').length, 0)
  timeline.publish(project.id, draft.id)
  timeline.save(project.id, { id: draft.id, title: '人工说明', body: '确认研究范围', occurredAt: Date.now(), milestone: true, version: '' })
  timeline.suggest(project.id, { title: '再次生成', body: '不该覆盖', source: 'directory', sourceKey: 'change-1', evidence: [] })
  assert.equal(timeline.events(project.id)[0].body, '确认研究范围')
  assert.equal(timeline.events(project.id)[0].revised, true)
  assert.equal(timeline.events(project.id).length, 1)
  assert.match(timeline.export(project.id), /确认研究范围/)
  assert.throws(() => timeline.publish('wrong-project', draft.id))
})

test('资料、事件和引用包含在备份中并完整恢复', async t => {
  const { db, docs, links, project, file, timeline } = await fixture(t)
  const doc = await docs.register(file)
  const annotation = docs.annotate(doc.id, { kind: 'excerpt', quote: '事务', note: '保留笔记', location: { page: 1, offset: 0 } })
  const event = timeline.save(project.id, { title: '研究记录', body: '得到结论', occurredAt: Date.now(), milestone: true, version: '' })
  links.add('event', event.id, doc.id, annotation.id)
  links.add('project', project.id, doc.id)
  const backup = buildLibraryBackup(db)
  assert.equal((backup.tables as any).document_annotations.length, 1)
  assert.equal((backup.tables as any).project_events.length, 1)
  const target = new DatabaseSync(':memory:'); target.exec('PRAGMA foreign_keys=ON'); initSchema(target, KINDS); target.exec(VIDEO_JOBS_SQL); t.after(() => target.close())
  restoreLibraryBackup(target, backup)
  assert.equal(new DocumentLibrary(target).annotations(doc.id)[0].note, '保留笔记')
  assert.equal(new WorkspaceLinks(target).list('event', event.id)[0].quote, '事务')
  assert.equal(new WorkspaceLinks(target).list('project', project.id).length, 1)
})

test('非代码目录首次建立基线，后续变化建议不因查看而丢失', async t => {
  const { db, project, root } = await fixture(t)
  const first = await collectEvidence(db, project.id); assert.equal(first.key, '')
  await fs.writeFile(path.join(root, '新增资料.md'), '# 新资料')
  await fs.writeFile(path.join(root, '.env'), 'secret=hidden')
  const changed = await collectEvidence(db, project.id)
  assert.match(changed.text, /新增资料/); assert.doesNotMatch(changed.text, /secret=hidden|\.env/)
  assert.equal((await collectEvidence(db, project.id)).key, changed.key)
})

test('五库计数不会被资源选择器的一万项上限截断', async t => {
  const { db, links } = await fixture(t)
  db.exec("WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<10001) INSERT INTO resource(id,kind,path,file_name,created_at,updated_at) SELECT 'count-'||x,'document','/count/'||x,'sample',1,1 FROM n")
  assert.equal(links.counts().document, 10001)
})

test('项目日志导出包括资料、摘录和原文位置', async t => {
  const { docs, links, timeline, project, file } = await fixture(t)
  const doc = await docs.register(file),annotation=docs.annotate(doc.id,{kind:'excerpt',quote:'事务是一个逻辑单元。',note:'',location:{page:2,offset:0}})
  const event=timeline.save(project.id,{title:'采用研究依据',body:'记录结果',occurredAt:Date.now(),milestone:false,version:''})
  links.add('event',event.id,doc.id,annotation.id)
  assert.match(timeline.export(project.id),/事务是一个逻辑单元/)
  assert.match(timeline.export(project.id),/第 2 页/)
  docs.remove(doc.id)
  assert.match(timeline.export(project.id),/事务是一个逻辑单元/)
})

test('单跳项目关系图谱汇总正向参考、反向引用、日志资料与纯网页参考可用态', async t => {
  const { db, docs, links, timeline, project, file, root } = await fixture(t)
  const lib = new ProjectLibrary(db)
  const otherDir = path.join(root, '上游项目'); await fs.mkdir(otherDir)
  const parentProject = lib.register({ path: otherDir, name: '上游总工程', summary: '', category: '软件项目', source: 'self', version: '', entries: [], evidence: '', suggested: true, warnings: [] })
  const webRef = lib.registerWeb({ url: 'https://github.com/example/design-system', name: '设计规范参考' })
  const doc = await docs.register(file)
  const excerpt = docs.annotate(doc.id, { kind: 'excerpt', quote: '事务是一个逻辑单元。', note: '关键摘录', location: { page: 1, offset: 0.2 } })
  const ev = timeline.save(project.id, { title: '完成架构对比', body: '参考了设计规范与事务论文', occurredAt: Date.now(), milestone: true, version: 'v0.2' })

  // Guard against self-link on project and its own timeline event
  assert.throws(() => links.add('project', project.id, project.id), /自身/)
  assert.throws(() => links.add('event', ev.id, project.id), /自身/)

  // Outgoing links: direct web ref, direct doc, event doc excerpt
  const webLink = links.add('project', project.id, webRef.id)
  assert.equal(webLink.missing, false, '纯网页参考项目关联不应被误判为位置失效')
  links.add('project', project.id, doc.id)
  links.add('event', ev.id, doc.id, excerpt.id)
  // Incoming backlink: parentProject references project
  links.add('project', parentProject.id, project.id)

  const graph = links.projectGraph(project.id)
  assert.equal(graph.center.id, project.id)
  assert.equal(graph.center.isWebOnly, false)
  assert.equal(graph.stats.outgoingProjects, 1)
  assert.equal(graph.stats.incomingProjects, 1)
  assert.equal(graph.stats.documents, 1)
  assert.equal(graph.stats.otherResources, 0)
  assert.equal(graph.stats.totalLinks, 4)

  const webNode = graph.nodes.find(n => n.id === webRef.id && n.direction === 'outgoing')!
  assert.equal(webNode.isWebOnly, true)
  assert.equal(webNode.missing, false)
  assert.equal(webNode.repoUrl, 'https://github.com/example/design-system')

  const docNode = graph.nodes.find(n => n.id === doc.id && n.direction === 'outgoing')!
  assert.equal(docNode.linkCount, 2, '同一资料的直接关联和日志摘录应合并为一个节点并保留两条出处')
  assert.ok(docNode.links.some(l => l.ownerType === 'event' && l.ownerName === '完成架构对比' && l.quote === '事务是一个逻辑单元。'))

  const backNode = graph.nodes.find(n => n.id === parentProject.id && n.direction === 'incoming')!
  assert.equal(backNode.name, '上游总工程')

  // Web-only project can also be center of graph and see who references it, and evidence check returns clean empty
  const webGraph = links.projectGraph(webRef.id)
  assert.equal(webGraph.center.isWebOnly, true)
  assert.equal(webGraph.stats.incomingProjects, 1)
  assert.equal(webGraph.nodes[0].id, project.id)
  const webEv = await collectEvidence(db, webRef.id)
  assert.equal(webEv.key, '')
})

test('关系图谱、关联选择器与反向引用遵循自定义隐私策略和启用模块范围（R5）', async t => {
  const { db, docs, project, file, root, timeline } = await fixture(t)
  const now = Date.now()
  // 插入私密游戏、普通游戏、软件、以及带分类与摘录的文库资料
  db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category) VALUES('g-priv','game',?,?,?,'priv.exe','私密游戏','私人')").run(now, now, path.join(root, 'priv.exe'))
  db.prepare("INSERT INTO game_meta(resource_id) VALUES('g-priv')").run()
  db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category) VALUES('g-pub','game',?,?,?,'pub.exe','公开游戏','角色扮演')").run(now, now, path.join(root, 'pub.exe'))
  db.prepare("INSERT INTO game_meta(resource_id) VALUES('g-pub')").run()
  db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category) VALUES('sw-1','software',?,?,?,'tool.exe','测试工具','效率')").run(now, now, path.join(root, 'tool.exe'))
  db.prepare("INSERT INTO software_meta(resource_id) VALUES('sw-1')").run()

  const secretCat = docs.saveCategory({ name: '私密文档', description: '', behavior: 'other', order: 9 })
  const secretDoc = await docs.register(file)
  docs.update(secretDoc.id, { type: secretCat.id })
  const secretMark = docs.annotate(secretDoc.id, { kind: 'excerpt', quote: '私密摘录内容', note: '', location: { page: 1, offset: 0 } })
  const ev = timeline.save(project.id, { title: '关联日志', body: '正文', occurredAt: now, milestone: false, version: '' })

  const openLinks = new WorkspaceLinks(db)
  openLinks.add('project', project.id, 'g-priv')
  openLinks.add('project', project.id, 'g-pub')
  openLinks.add('project', project.id, 'sw-1')
  openLinks.add('event', ev.id, secretDoc.id, secretMark.id)

  // 开启隐私保护（隐藏游戏分类“私人”与文库分类 secretCat）并停用 software 模块
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('hide_hentai', 'true')").run()
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('privacy_rules', ?)").run(
    JSON.stringify({
      hidden_modules: [],
      game_categories: ['私人'],
      document_category_ids: [secretCat.id]
    })
  )
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('enabled_modules', ?)").run(
    JSON.stringify(['project', 'game', 'video', 'image', 'document'])
  )

  const strictLinks = new WorkspaceLinks(db)
  const pickerIds = strictLinks.resources().map(r => r.id)
  assert.ok(!pickerIds.includes('g-priv'), '自定义隐藏分类的游戏不应出现在关联选择器')
  assert.ok(!pickerIds.includes('sw-1'), '已停用模块的软件不应出现在关联选择器')
  assert.ok(!pickerIds.includes(secretDoc.id), '自定义隐藏分类的文库不应出现在关联选择器')
  assert.ok(pickerIds.includes('g-pub'))
  assert.equal(strictLinks.counts().software, 0)
  assert.equal(strictLinks.counts().game, 1)

  const graph = strictLinks.projectGraph(project.id)
  assert.deepEqual(graph.nodes.map(n => n.id), ['g-pub'])
  assert.equal(graph.stats.documents, 0)
  assert.equal(graph.stats.otherResources, 1)
  assert.equal(graph.stats.totalLinks, 1)
  assert.equal(strictLinks.list('event', ev.id).length, 0)
  assert.equal(strictLinks.backlinks('g-priv').length, 0)
  assert.equal(strictLinks.projectReferences([secretDoc.id]).length, 0)
  assert.throws(() => strictLinks.add('project', project.id, 'g-priv'), /不存在或已隐藏/)
  assert.throws(() => strictLinks.add('project', project.id, 'sw-1'), /不存在或已隐藏/)

  // 整模块隐藏游戏后，即使原游戏已删仅留快照也不得在图谱/清单泄露
  db.prepare("DELETE FROM resource WHERE id='g-pub'").run()
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('privacy_rules', ?)").run(
    JSON.stringify({ hidden_modules: ['game'], game_categories: ['私人'], document_category_ids: [secretCat.id] })
  )
  const hideGameLinks = new WorkspaceLinks(db)
  assert.equal(hideGameLinks.projectGraph(project.id).nodes.length, 0)
  assert.equal(hideGameLinks.list('project', project.id).length, 0)
})
