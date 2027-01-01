import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { registerVideoContent } from '../electron/kinds/video/registration.ts'
import { listVideos, updateVideo } from '../electron/kinds/video/db.ts'
import { ImageLibrary } from '../electron/kinds/image/library.ts'

test('照片不允许写入漫画分类，历史错分照片不会随漫画隐藏',()=>{
  const db=new DatabaseSync(':memory:');initSchema(db,KINDS)
  try {
    const library=new ImageLibrary(db),group=library.saveGroup({name:'漫画独有'})
    db.prepare("INSERT INTO resource(id,kind,path,file_name,created_at,updated_at) VALUES('photo','image','D:/photos','photos',1,1)").run()
    db.prepare("INSERT INTO image_meta(resource_id,item_type) VALUES('photo','photo')").run()
    assert.throws(()=>library.update('photo',{groupId:group.id}),/分类/)
    db.prepare('UPDATE image_meta SET group_id=?').run(group.id)
    library.saveGroup({...group,hidden:true})
    initSchema(db,KINDS)
    assert.equal(library.get('photo')?.groupId,null)
  }finally{db.close()}
})

test('hanime 来源不能因传入普通分类而出现在普通列表',()=>{
  const db=new DatabaseSync(':memory:');initSchema(db,KINDS)
  try {
    registerVideoContent(db,{title:'来源隔离',directory:'D:/fixture/hanime',category:'其他',sources:[{provider:'hanime',externalId:'123456',scope:'episode',pageUrl:'https://hanime1.me/watch?v=123456',evidence:'playlist'}],items:[{title:'第一集',order:1,files:[]}]})
    assert.equal(listVideos(db).length,0)
    assert.equal(listVideos(db,{type:'hentai'}).length,1)
    const hentai=listVideos(db,{type:'hentai'})[0]
    updateVideo(db,hentai.id,{category:'剧集'})
    assert.equal(listVideos(db).length,0)
    db.prepare("UPDATE resource SET category='剧集' WHERE kind='video'").run()
    initSchema(db,KINDS)
    assert.equal(listVideos(db,{type:'hentai'}).length,1)
    assert.equal(listVideos(db,{type:'movie'}).length,0)
  } finally {db.close()}
})
