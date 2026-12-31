import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { ImageLibrary } from '../electron/kinds/image/library.ts'
import { saveImageCollection,removeImageCollection,imageCollections } from '../electron/kinds/image/collections.ts'
import { imageFileTarget,planImageMove,moveImageItems,previewImageRemoval,removeImageFiles,removeImageItemsBatch } from '../electron/kinds/image/management.ts'
import { removeImageTagsBatch,renameImageTag } from '../electron/kinds/image/tags.ts'
import { validateDownloadRoot,resolveDownloadTargetRoot,sanitizeImageDirName,downloadTarget } from '../electron/kinds/image/download-target.ts'
import { isNoisyComicTag } from '../src/utils/image-tags.ts'
import { scanImageImport } from '../electron/kinds/image/scanner.ts'
import { readImagePage } from '../electron/kinds/image/files.ts'
import { pngImage } from './helpers/test-images.ts'
const root=await fs.mkdtemp(path.join(os.tmpdir(),'baoyi-image-management-')),db=new DatabaseSync(':memory:')
db.exec('PRAGMA foreign_keys=ON');initSchema(db,KINDS)
const library=new ImageLibrary(db)
try {
 const ids:string[]=[]
 for(const title of ['第一册','第二册']){const dir=path.join(root,'original',title);await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(dir,'1.png'),pngImage(20,30));await fs.writeFile(path.join(dir,'附带说明.txt'),'all contents');ids.push(library.register((await scanImageImport(dir,'comic',false))[0]).id)}
 const collection=saveImageCollection(db,'上下册',ids)
 assert.equal(library.list()[0].collectionId,collection.id)
 assert.throws(()=>saveImageCollection(db,'另一合集',[ids[0]]),/其他合集/)
 saveImageCollection(db,'合集重命名',ids.slice().reverse(),collection.id)
 assert.deepEqual(imageCollections(db)[0].members,ids.slice().reverse())
 const page=library.pages(ids[0])[0];library.saveProgress(ids[0],page.id,0.2)
 const target=path.join(root,'new');await fs.mkdir(target)
 const plan=await planImageMove(db,ids,target)
 await fs.mkdir(plan[0].destination)
 await assert.rejects(planImageMove(db,ids,target),/同名/)
 await fs.rmdir(plan[0].destination)
 const result=await moveImageItems(db,plan,async()=>{throw new Error('same-volume should not trash')})
 assert.equal(result.moved,2);assert.equal(library.get(ids[0])!.progress!.pageId,page.id)
 assert.equal((await readImagePage(db,page.id)).mime,'image/png')
 assert.equal(await fs.readFile(path.join(library.get(ids[0])!.path,'附带说明.txt'),'utf8'),'all contents')
 await assert.rejects(imageFileTarget(db,ids[0],[library.get(ids[0])!.path]),/根目录/)
 removeImageCollection(db,collection.id)
 assert.ok(library.get(ids[0]));assert.equal(imageCollections(db).length,0)
 const trash=path.join(root,'trash');await fs.mkdir(trash)
 const crossTarget=path.join(root,'cross-volume');await fs.mkdir(crossTarget)
 const crossPlan=await planImageMove(db,[ids[1]],crossTarget),rename=fs.rename
 fs.rename=async(source,destination)=>{if(String(source)===crossPlan[0].source&&String(destination)===crossPlan[0].destination)throw Object.assign(new Error('synthetic different volume'),{code:'EXDEV'});return rename(source,destination)}
 try{const copied=await moveImageItems(db,crossPlan,file=>rename(file,path.join(trash,'cross-original')));assert.equal(copied.moved,1);assert.deepEqual(copied.warnings,[]);assert.equal(await fs.readFile(path.join(copied.paths[0],'附带说明.txt'),'utf8'),'all contents');assert.ok((await readImagePage(db,library.pages(ids[1])[0].id)).data.length)}finally{fs.rename=rename}
 await removeImageFiles(db,ids[0],file=>fs.rename(file,path.join(trash,'removed')))
 assert.equal(library.get(ids[0]),null)
 assert.equal(await fs.readFile(path.join(trash,'removed','附带说明.txt'),'utf8'),'all contents')
 assert.ok(library.get(ids[1]))
  const shared=path.join(library.get(ids[1])!.path,'nested');await fs.mkdir(shared);await fs.writeFile(path.join(shared,'1.png'),pngImage(20,30))
  const nestedItem=library.register((await scanImageImport(shared,'comic',false))[0])
  await assert.rejects(imageFileTarget(db,ids[1]),/共享/)
  // Verify empty parent directory cleanup after moving the only item out of a category folder (including byCategory=true cross-root!)
  const emptyCat=path.join(root,'cat-to-empty'),onlyWork=path.join(emptyCat,'单册'),destCat=path.join(root,'cat-dest')
  await fs.mkdir(onlyWork,{recursive:true});await fs.mkdir(destCat,{recursive:true})
  await fs.writeFile(path.join(onlyWork,'1.png'),pngImage(20,30))
  const emptyGroup=library.saveGroup({name:'待清空分类',type:'comic',directory:emptyCat})
  const solo=library.register((await scanImageImport(onlyWork,'comic',false))[0])
  library.update(solo.id,{groupId:emptyGroup.id})
  // Ancestor of a protected path must also be refused by imageFileTarget
  await assert.rejects(imageFileTarget(db,solo.id,[path.join(onlyWork,'sub-vault')]),/受保护/)
  const preview=await previewImageRemoval(db,[ids[1],nestedItem.id,solo.id])
  assert.equal(preview.items.length,3)
  assert.equal(preview.items.find(i=>i.id===ids[1])!.canDeleteFiles,false)
  assert.equal(preview.items.find(i=>i.id===nestedItem.id)!.canDeleteFiles,false)
  assert.equal(preview.items.find(i=>i.id===solo.id)!.canDeleteFiles,true)
  // TOCTOU mismatch in expectedTargets must skip deleting files and return warning
  const toctouRes=await removeImageItemsBatch(db,[solo.id],true,async()=>{throw new Error('must not trash on TOCTOU mismatch')},[],new Map([[solo.id,path.join(root,'wrong-path')]]))
  assert.equal(toctouRes.removed,0)
  assert.equal(toctouRes.warnings.length,1)
  assert.match(toctouRes.warnings[0],/发生变化/)
  const soloPlan=await planImageMove(db,[solo.id],destCat,true)
  const soloMoved=await moveImageItems(db,soloPlan,async()=>{throw new Error('same-volume should not trash')})
  assert.equal(soloMoved.moved,1)
  assert.equal(await fs.access(emptyCat).then(()=>true,()=>false),false,'empty source category directory should be cleaned up even when byCategory=true')
  const batchRes=await removeImageItemsBatch(db,[solo.id,nestedItem.id],false,async()=>{throw new Error('record-only should not trash')})
  assert.equal(batchRes.removed,2)
  assert.equal(library.get(solo.id),null)
  // Verify comic noisy tag precision (0.20.29 + 0.20.30)
  for(const keep of ['FF7','FF14','SC2','draw','2024','【纯爱】','【中文翻译】','(三人组)','去码','无修正','中文翻译','猫天堂','绅士']){
    assert.equal(isNoisyComicTag(keep),false,`expected "${keep}" NOT to be flagged as noisy`)
  }
  for(const noisy of ['C100','C104','禁漫天堂','哔咔','[XX汉化组]','汉化组','空气系','空气系☆汉化','脸肿汉化组','123456']){
    assert.equal(isNoisyComicTag(noisy),true,`expected "${noisy}" to be flagged as noisy`)
  }
  // Verify removeImageTagsBatch & renameImageTag type/privacy isolation
  const comicDir=path.join(root,'tag-scope','comic-visible'),hiddenComicDir=path.join(root,'tag-scope','comic-hidden'),photoDir=path.join(root,'tag-scope','photo-visible')
  for(const d of [comicDir,hiddenComicDir,photoDir]){await fs.mkdir(d,{recursive:true});await fs.writeFile(path.join(d,'1.png'),pngImage(20,30))}
  const hiddenGroup=library.saveGroup({name:'私密漫画',type:'comic',hidden:false})
  const visComic=library.register((await scanImageImport(comicDir,'comic',false))[0])
  const hidComic=library.register((await scanImageImport(hiddenComicDir,'comic',false))[0])
  const visPhoto=library.register((await scanImageImport(photoDir,'photo',false))[0])
  library.update(visComic.id,{tags:['C100','纯爱']})
  library.update(hidComic.id,{groupId:hiddenGroup.id,tags:['C100','纯爱']})
  library.saveGroup({id:hiddenGroup.id,name:'私密漫画',type:'comic',hidden:true})
  library.update(visPhoto.id,{tags:['C100','风景']})
  const rmRes=removeImageTagsBatch(db,['C100','不存在标签'],{type:'comic',excludeHidden:true})
  assert.equal(rmRes.affectedWorks,1)
  assert.equal(rmRes.removedTags,1)
  assert.deepEqual(library.get(visComic.id)!.tags,['纯爱'])
  assert.deepEqual(JSON.parse((db.prepare('SELECT tags FROM resource WHERE id=?').get(hidComic.id) as any).tags),['C100','纯爱'],'hidden comic must stay untouched when excludeHidden=true')
  assert.deepEqual(library.get(visPhoto.id)!.tags,['C100','风景'],'photo must stay untouched when type=comic')
  const rnRes=renameImageTag(db,'纯爱','治愈',{type:'comic',excludeHidden:true})
  assert.equal(rnRes,1)
  assert.deepEqual(library.get(visComic.id)!.tags,['治愈'])
  assert.deepEqual(JSON.parse((db.prepare('SELECT tags FROM resource WHERE id=?').get(hidComic.id) as any).tags),['C100','纯爱'])
  // Verify removeImageTagsBatch exact matching on legacy untrimmed SQLite tags (no silent trim collision)
  db.prepare('UPDATE resource SET tags = ? WHERE id = ?').run(JSON.stringify(['治愈','治愈 ']),visComic.id)
  const exactRm=removeImageTagsBatch(db,['治愈 '],{type:'comic',excludeHidden:true})
  assert.equal(exactRm.affectedWorks,1)
  assert.deepEqual(library.get(visComic.id)!.tags,['治愈'],'removing untrimmed tag must not delete trimmed sibling')
  // Verify sanitizeImageDirName reserved/dot/macosx guards (0.20.30)
  assert.equal(sanitizeImageDirName('CON.1'),'_CON.1')
  assert.equal(sanitizeImageDirName('.baoyi-ingest'),'_.baoyi-ingest')
  assert.equal(sanitizeImageDirName('__MACOSX'),'___MACOSX')
  // Verify validateDownloadRoot & resolveDownloadTargetRoot guards (including arbitrary subdirs inside protectedBase!)
  const protectedBase=path.join(root,'internal-data'),protectedPosters=path.join(protectedBase,'posters'),protectedLocalStorage=path.join(protectedBase,'Local Storage'),comicRoot=path.join(root,'comic-root')
  await fs.mkdir(protectedPosters,{recursive:true});await fs.mkdir(protectedLocalStorage,{recursive:true});await fs.mkdir(comicRoot,{recursive:true})
  await assert.rejects(validateDownloadRoot(path.parse(root).root,[protectedBase]),/磁盘根目录/)
  await assert.rejects(validateDownloadRoot(protectedPosters,[protectedBase]),/内部数据目录/)
  await assert.rejects(validateDownloadRoot(protectedLocalStorage,[protectedBase]),/内部数据目录/)
  await assert.rejects(validateDownloadRoot(path.join(comicRoot,'..','escape'),[protectedBase]),/不存在|有效/)
  const legacyDir=path.join(root,'legacy-group-dir');await fs.mkdir(legacyDir,{recursive:true})
  const pubGroup=library.saveGroup({name:'同人',type:'comic',directory:legacyDir})
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('image_comic_root',?)").run(JSON.stringify(comicRoot))
  // Configured image_comic_root takes precedence over legacy group.directory (0.20.30)
  const dt=await downloadTarget(db,root,'pica','',pubGroup.id,[protectedBase])
  assert.equal(dt.root,path.join(comicRoot,'同人'))
  // Arbitrary non-matching subfolder under comicRoot must NOT be auto-created
  await assert.rejects(resolveDownloadTargetRoot(db,path.join(comicRoot,'arbitrary-dir'),[protectedBase],pubGroup.id),/不存在/)
  const expectedCatDir=path.join(comicRoot,'同人')
  const resolvedTarget=await resolveDownloadTargetRoot(db,expectedCatDir,[protectedBase],pubGroup.id)
  assert.equal(resolvedTarget,expectedCatDir)
  assert.equal(await fs.access(resolvedTarget).then(()=>true,()=>false),true)
  // Verify 0.20.31 unified image_library_root inheritance & per-type override
  const unifiedRoot=path.join(root,'unified-pictures')
  await fs.mkdir(unifiedRoot,{recursive:true})
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('image_library_root',?)").run(JSON.stringify(unifiedRoot))
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('image_comic_root',?)").run(JSON.stringify(''))
  const dtUnified=await downloadTarget(db,root,'pica','',pubGroup.id,[protectedBase])
  assert.equal(dtUnified.root,path.join(unifiedRoot,'漫画','同人'))
  const unifiedCatDir=path.join(unifiedRoot,'漫画','同人')
  assert.equal(await resolveDownloadTargetRoot(db,unifiedCatDir,[protectedBase],pubGroup.id),unifiedCatDir)
  const unifiedPlan=await planImageMove(db,[visComic.id],'',true,[],{},[protectedBase],unifiedRoot)
  assert.equal(unifiedPlan.length,1)
  assert.equal(path.dirname(unifiedPlan[0].destination),path.join(unifiedRoot,'漫画','未分类'))
  // Vault internal subdirs must also be rejected inside protectedBase
  const protectedIcons=path.join(protectedBase,'icons');await fs.mkdir(protectedIcons,{recursive:true})
  const protectedSnaps=path.join(protectedBase,'library-snapshots');await fs.mkdir(protectedSnaps,{recursive:true})
  await assert.rejects(validateDownloadRoot(protectedIcons,[protectedBase]),/内部数据目录/)
  await assert.rejects(validateDownloadRoot(protectedSnaps,[protectedBase]),/内部数据目录/)
  // Offline image_library_root must not block move when per-type override is online
  const offlineUnified=path.join(root,'offline-unified-does-not-exist')
  const overridePlan=await planImageMove(db,[visComic.id],'',true,[],{comic:comicRoot},[protectedBase],offlineUnified)
  assert.equal(overridePlan.length,1)
  assert.equal(path.dirname(overridePlan[0].destination),path.join(comicRoot,'未分类'))
  console.log('PASS collections, ordering, logical ungroup, whole-directory move/delete, empty-dir cleanup, TOCTOU guard, removal preview, tag scope, root guards and reading progress')
}finally{db.close();await fs.rm(root,{recursive:true,force:true})}
