import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import {
  addLockedFields,
  backfillLockedFieldsFromLegacy,
  parseLockedFields,
  readLockedFields,
  removeLockedFields,
  restoreFieldLocks,
  setLockedFields,
  snapshotFieldLocks
} from '../electron/services/storage/field-locks.ts'
import { updateSoftware } from '../electron/kinds/software/db.ts'
import { updateGame } from '../electron/kinds/game/db.ts'
import { restoreScrapedFields, updateVideo } from '../electron/kinds/video/db.ts'
import { ImageLibrary } from '../electron/kinds/image/library.ts'
import { DocumentLibrary } from '../electron/workspace/documents.ts'
import { ProjectLibrary } from '../electron/kinds/project/library.ts'
import { listUnifiedTaxonomy } from '../electron/services/base/taxonomy.ts'
import { queryBaseResources } from '../electron/services/base/query.ts'
import { sortTableRows } from '../src/components/library/library-table-sort.ts'
import { buildPrivacyPolicy, getPrivacyPolicy } from '../electron/services/privacy/policy.ts'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-base-engine-'))
let passed = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  passed++
  console.log('PASS ' + name)
}

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  initSchema(db, KINDS)
  return db
}

try {
  await check('field-locks CRUD, normalization, snapshot/restore and legacy backfill', () => {
    const db = makeDb()
    db.prepare(
      "INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category) VALUES('r1','software',1,1,'D:/sw/a.exe','a.exe','甲软件','效率')"
    ).run()
    db.prepare("INSERT INTO software_meta(resource_id,category_locked) VALUES('r1',0)").run()

    assert.deepEqual(parseLockedFields('["name","name","  ","tags"]'), ['name', 'tags'])
    assert.deepEqual(readLockedFields(db, 'r1'), [])

    addLockedFields(db, 'r1', ['name', 'category'])
    assert.deepEqual(readLockedFields(db, 'r1'), ['category', 'name'])

    const snap = snapshotFieldLocks(db, 'r1', 'software')
    removeLockedFields(db, 'r1', ['name'])
    assert.deepEqual(readLockedFields(db, 'r1'), ['category'])

    setLockedFields(db, 'r1', ['notes', 'summary'])
    assert.deepEqual(readLockedFields(db, 'r1'), ['notes', 'summary'])

    restoreFieldLocks(db, 'r1', 'software', snap)
    assert.deepEqual(readLockedFields(db, 'r1'), ['category', 'name'])

    // Legacy backfill merges software/document/video legacy lock columns cleanly
    db.prepare(
      "INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,locked_fields) VALUES('sw2','software',1,1,'D:/sw/b.exe','b.exe','乙软件','[]')"
    ).run()
    db.prepare("INSERT INTO software_meta(resource_id,category_locked) VALUES('sw2',1)").run()
    db.prepare(
      "INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,locked_fields) VALUES('doc2','document',1,1,'D:/doc/b.md','b.md','乙文档','[]')"
    ).run()
    db.prepare("INSERT INTO document_meta(resource_id,document_type,category_id,format,type_locked,edited_fields) VALUES('doc2','other',NULL,'md',1,'[\"author\"]')").run()
    db.prepare(
      "INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,locked_fields) VALUES('vid2','video',1,1,'D:/vid/b.mp4','b.mp4','乙影片','[]')"
    ).run()
    db.prepare("INSERT INTO video_meta(resource_id,user_edited) VALUES('vid2','[\"summary\"]')").run()

    backfillLockedFieldsFromLegacy(db)
    assert.deepEqual(readLockedFields(db, 'sw2'), ['category'])
    assert.deepEqual(readLockedFields(db, 'doc2'), ['author', 'type'])
    assert.deepEqual(readLockedFields(db, 'vid2'), ['summary'])
    db.close()
  })

  await check('all six kind writers automatically record unified resource.locked_fields', async () => {
    const db = makeDb()
    const docFile = path.join(root, 'note.md')
    fs.writeFileSync(docFile, '# 笔记\n内容')
    const imgDir = path.join(root, 'album')
    fs.mkdirSync(imgDir, { recursive: true })
    const projDir = path.join(root, 'proj')
    fs.mkdirSync(projDir, { recursive: true })

    db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category) VALUES('sw','software',1,1,'D:/app.exe','app.exe','软件甲','其他')").run()
    db.prepare("INSERT INTO software_meta(resource_id) VALUES('sw')").run()
    updateSoftware(db, 'sw', { category: '工具', summary: '手工简介' })
    assert.ok(readLockedFields(db, 'sw').includes('category'))
    assert.ok(readLockedFields(db, 'sw').includes('summary'))

    db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category) VALUES('gm','game',1,1,'D:/game.exe','game.exe','游戏甲','动作')").run()
    db.prepare("INSERT INTO game_meta(resource_id) VALUES('gm')").run()
    updateGame(db, 'gm', { category: '角色扮演', rating: 4.5 })
    assert.ok(readLockedFields(db, 'gm').includes('category'))
    assert.ok(readLockedFields(db, 'gm').includes('rating'))

    db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category) VALUES('vd','video',1,1,'D:/film.mp4','film.mp4','影片甲','电影')").run()
    db.prepare("INSERT INTO video_meta(resource_id) VALUES('vd')").run()
    updateVideo(db, 'vd', { summary: '手工影评', category: '剧集' })
    assert.ok(readLockedFields(db, 'vd').includes('summary'))
    assert.ok(readLockedFields(db, 'vd').includes('category'))
    restoreScrapedFields(db, 'vd', ['summary'])
    assert.ok(!readLockedFields(db, 'vd').includes('summary'))
    assert.ok(readLockedFields(db, 'vd').includes('category'))

    const images = new ImageLibrary(db)
    const img = images.register({ path: imgDir, name: '相册甲', sourceDir: root, type: 'photo', chapters: [], warnings: [] })
    images.update(img.id, { description: '手工图集说明' })
    assert.ok(readLockedFields(db, img.id).includes('description'))

    const docs = new DocumentLibrary(db)
    const doc = await docs.register(docFile)
    docs.update(doc.id, { author: '张三', notes: '核心摘要' })
    assert.ok(readLockedFields(db, doc.id).includes('author'))
    assert.ok(readLockedFields(db, doc.id).includes('notes'))

    const projects = new ProjectLibrary(db)
    const proj = projects.register({ path: projDir, name: '项目甲', summary: '', category: '软件项目', source: 'self', version: '', entries: [], evidence: '' } as any)
    projects.update(proj.id, { summary: '手工维护', group: '主力' })
    assert.ok(readLockedFields(db, proj.id).includes('summary'))
    assert.ok(readLockedFields(db, proj.id).includes('group'))
    db.close()
  })

  await check('base taxonomy and cross-kind query unify 6 kinds, enforce enabled_modules, privacy, recycle and zh search', async () => {
    const db = makeDb()
    const docFile = path.join(root, 'book.md')
    const recycledFile = path.join(root, 'trash.md')
    fs.writeFileSync(docFile, '# 简体與繁體測試')
    fs.writeFileSync(recycledFile, '# 已回收资料')
    const imgDir = path.join(root, 'comic-a')
    const hiddenImgDir = path.join(root, 'comic-hidden')
    fs.mkdirSync(imgDir, { recursive: true })
    fs.mkdirSync(hiddenImgDir, { recursive: true })
    const projDir = path.join(root, 'dev-proj')
    fs.mkdirSync(projDir, { recursive: true })

    db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category,tags,file_size) VALUES('s1','software',10,100,'D:/s1.exe','s1.exe','效率工具箱','效率','[\"开发\",\"常用\"]',2048)").run()
    db.prepare("INSERT INTO software_meta(resource_id,favorite,is_portable) VALUES('s1',1,1)").run()

    db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category,tags,file_size) VALUES('g1','game',20,200,'D:/g1.exe','g1.exe','星际旅人','角色扮演','[\"科幻\"]',8192)").run()
    db.prepare("INSERT INTO game_meta(resource_id,favorite,rating,play_status) VALUES('g1',1,4.8,'playing')").run()

    db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category,tags,file_size) VALUES('v1','video',30,300,'D:/v1.mp4','v1.mp4','普通电影','电影','[\"科幻\"]',4096)").run()
    db.prepare("INSERT INTO video_meta(resource_id,rating,collection_name,watch_status) VALUES('v1',8.6,'科幻合集','watched')").run()

    db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,category,tags,file_size) VALUES('v-priv','video',31,310,'D:/vp.mp4','vp.mp4','隐私番剧','里番','[]',1024)").run()
    db.prepare("INSERT INTO video_meta(resource_id,rating,watch_status) VALUES('v-priv',7.0,'unwatched')").run()

    const images = new ImageLibrary(db)
    const visibleGroup = images.saveGroup({ name: '公开画集', type: 'comic' })
    const secretGroup = images.saveGroup({ name: '私密画集', type: 'comic' })
    const img1 = images.register({ path: imgDir, name: '繁體漫畫冊', sourceDir: root, type: 'comic', chapters: [], warnings: [] })
    images.update(img1.id, { groupId: visibleGroup.id, tags: ['漫画'] })
    const imgPriv = images.register({ path: hiddenImgDir, name: '私密漫画', sourceDir: root, type: 'comic', chapters: [], warnings: [] })
    images.update(imgPriv.id, { groupId: secretGroup.id })

    const docs = new DocumentLibrary(db)
    const doc1 = await docs.register(docFile)
    docs.update(doc1.id, { name: '设计文档', author: '作者甲', notes: '系统架构笔记', tags: ['开发'] })
    const docTrashed = await docs.register(recycledFile)
    db.prepare("INSERT INTO document_recycle(id,resource_id,state,created_at,expires_at,payload) VALUES('rec1',?,'recycled',1,9999999999,'{}')").run(docTrashed.id)

    const projects = new ProjectLibrary(db)
    const localProj = projects.register({ path: projDir, name: '抱一内核', summary: '本地项目', category: '软件项目', source: 'self', version: '', entries: [], evidence: '' } as any)
    projects.update(localProj.id, { group: '主力项目', pinned: true, tags: ['开发'] })
    const webProj = projects.registerWeb({ url: 'https://github.com/antfu/ni', summary: '命令行参考' })

    const openPolicy = getPrivacyPolicy(db)
    const allTax = listUnifiedTaxonomy(db, openPolicy)
    assert.equal(allTax.counts.software, 1)
    assert.equal(allTax.counts.game, 1)
    assert.equal(allTax.counts.video, 2)
    assert.equal(allTax.counts.image, 2)
    assert.equal(allTax.counts.document, 1, 'recycled document must be excluded from taxonomy counts')
    assert.equal(allTax.counts.project, 2)
    assert.equal(allTax.total, 9)
    assert.ok(allTax.groups.some((g) => g.kind === 'project' && g.name === '主力项目' && g.count === 1))
    assert.ok(allTax.groups.some((g) => g.kind === 'video' && g.name === '科幻合集' && g.count === 1))
    assert.ok(allTax.groups.some((g) => g.kind === 'image' && g.name === '公开画集' && g.count === 1))

    // Privacy policy hides 里番 video and secret image group in BOTH taxonomy and query
    const strictPolicy = buildPrivacyPolicy(true, {
      video_categories: ['里番'],
      image_group_ids: [secretGroup.id]
    })
    const privTax = listUnifiedTaxonomy(db, strictPolicy)
    assert.equal(privTax.counts.video, 1)
    assert.equal(privTax.counts.image, 1)
    assert.ok(!privTax.groups.some((g) => g.id === secretGroup.id))

    const privAll = queryBaseResources(db, strictPolicy, { sort: 'name', sortDir: 'asc' })
    assert.equal(privAll.total, 7)
    assert.ok(!privAll.items.some((i) => i.id === 'v-priv' || i.id === imgPriv.id || i.id === docTrashed.id))

    // Web-only project normalization
    const webRec = privAll.items.find((i) => i.id === webProj.id)!
    assert.equal(webRec.path, '')
    assert.equal(webRec.officialUrl, 'https://github.com/antfu/ni')
    assert.equal(webRec.meta.isWebOnly, true)

    // Traditional/Simplified Chinese search across kinds
    const zhHit = queryBaseResources(db, strictPolicy, { keyword: '繁体漫画' })
    assert.deepEqual(zhHit.items.map((i) => i.id), [img1.id])

    // Cross-kind tag filter + facets + pagination
    const devTagged = queryBaseResources(db, strictPolicy, { tag: '开发', sort: 'size', sortDir: 'desc', limit: 2, offset: 0 })
    assert.equal(devTagged.total, 3)
    assert.equal(devTagged.items.length, 2)
    assert.equal(devTagged.next, 2)
    assert.equal(devTagged.items[0].id, 's1')
    assert.equal(devTagged.facets.kinds.length, 3)
    const devPage2 = queryBaseResources(db, strictPolicy, { tag: '开发', sort: 'size', sortDir: 'desc', limit: 2, offset: 2 })
    assert.equal(devPage2.items.length, 1)
    assert.equal(devPage2.next, null)

    // enabled_modules enforcement
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('enabled_modules',?)").run(JSON.stringify(['project', 'document']))
    const narrowedTax = listUnifiedTaxonomy(db, openPolicy)
    assert.equal(narrowedTax.counts.software, 0)
    assert.equal(narrowedTax.counts.project, 2)
    assert.equal(narrowedTax.counts.document, 1)
    const narrowedQuery = queryBaseResources(db, openPolicy, {})
    assert.equal(narrowedQuery.total, 3)
    assert.ok(narrowedQuery.items.every((i) => i.kind === 'project' || i.kind === 'document'))
    assert.ok(narrowedQuery.items.some((i) => i.id === doc1.id))
    db.close()
  })

  await check('R7 cross-page table sorting orders full filtered lists before pagination across game, video, document and software', () => {
    // 模拟 pageSize = 2，原序第 1 页是 Z/Y，第 2 页是 A/B；按名称升序后第 1 页必须是 A/B，而不是 Y/Z
    const nameCol = { key: 'name', label: '名称', kind: 'title' as const, sortable: true, value: (r: any) => r.name }
    const ratingCol = { key: 'rating', label: '评分', kind: 'rating' as const, sortable: true, sortValue: (r: any) => r.rating }
    const sizeCol = { key: 'size', label: '大小', kind: 'size' as const, sortable: true, sortValue: (r: any) => r.size }
    const cols = [nameCol, ratingCol, sizeCol]
    const rows = [
      { id: '1', name: 'Zelda', rating: 4, size: 1000 },
      { id: '2', name: 'Yakuza', rating: 5, size: 5000 },
      { id: '3', name: 'Alan Wake', rating: 3, size: 3000 },
      { id: '4', name: 'Balatro', rating: 5, size: 2000 }
    ]
    const sortedAsc = sortTableRows(rows, cols, { key: 'name', dir: 'asc' }, 'en')
    assert.deepEqual(sortedAsc.slice(0, 2).map((x) => x.id), ['3', '4'])
    assert.deepEqual(sortedAsc.slice(2, 4).map((x) => x.id), ['2', '1'])

    const sortedSizeDesc = sortTableRows(rows, cols, { key: 'size', dir: 'desc' }, 'en')
    assert.deepEqual(sortedSizeDesc.slice(0, 2).map((x) => x.id), ['2', '3'])

    // 空排序返回原顺序
    assert.deepEqual(sortTableRows(rows, cols, null, 'en').map((x) => x.id), ['1', '2', '3', '4'])

    // 确认四个分页资源库页面均接入 sortTableRows + external-sort + total-count（避免退回仅排当前页）
    for (const pageFile of [
      'src/pages/game/Home.vue',
      'src/pages/video/Home.vue',
      'src/pages/document/Home.vue',
      'src/pages/software/Home.vue'
    ]) {
      const src = fs.readFileSync(path.resolve(pageFile), 'utf8')
      assert.match(src, /sortTableRows\(/, `${pageFile} must sort full filtered rows before pagination`)
      assert.match(src, /external-sort/, `${pageFile} must disable secondary local page-only sort in LibraryTableView`)
      assert.match(src, /tableSort\.value\?\.key/, `${pageFile} must reset page to 1 when tableSort changes`)
    }
  })

  console.log(`Base engine verification: ${passed} passed, 0 failed`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
