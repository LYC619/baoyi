import fs from 'node:fs/promises'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import type {SqlDb} from '../../services/storage/schema.ts'
import type {VideoFrameState} from '../../../src/types/video-preview.ts'
import {frameFingerprint,frameFfmpeg,generateFrames,portableFrameHash,type FrameGenerated} from './frame-generator.ts'
import {ensureHiddenInternalDir} from './bundle.ts'
interface Options {
  db:SqlDb;root:string;file:(token:string)=>Promise<string>;ffmpeg:()=>{file:string;roots:string[]};changed:(state:VideoFrameState)=>void
  limit?:number;generate?:typeof generateFrames;locate?:typeof frameFfmpeg
  /** Optional resolver returning a per-work hidden frames directory (e.g. `<workDir>/.baoyi/frames`) for local portability. */
  storageDir?:(filePath:string)=>string|null
}
interface Job {hash:string;file:string;targetRoot:string;controller:AbortController;subscribers:Set<string>;completed:number;preview?:FrameGenerated}
export class VideoFrameCache {
  private options:Options
  private subscriptions=new Map<string,{token:string;hash:string}>()
  private jobs=new Map<string,Job>()
  private queue:string[]=[]
  private active:Job|null=null
  private completion:Promise<void>=Promise.resolve()
  private stopped=false
  private clearing=false
  private initialized:Promise<void>
  constructor(options:Options){
    this.options=options
    options.db.exec("CREATE TABLE IF NOT EXISTS video_frame_cache(id TEXT PRIMARY KEY,state TEXT NOT NULL,bytes INTEGER NOT NULL DEFAULT 0,accessed INTEGER NOT NULL,error TEXT NOT NULL DEFAULT '',retry_at INTEGER NOT NULL DEFAULT 0,manifest TEXT NOT NULL DEFAULT '{}')")
    try{options.db.exec("ALTER TABLE video_frame_cache ADD COLUMN dir TEXT NOT NULL DEFAULT ''")}catch{/* column already exists */}
    options.db.prepare("DELETE FROM video_frame_cache WHERE state IN ('queued','running')").run()
    this.initialized=this.reconcile()
  }
  private async reconcile(){
    await fs.mkdir(this.options.root,{recursive:true})
    const known=new Set((this.options.db.prepare('SELECT id FROM video_frame_cache').all() as any[]).map(row=>row.id))
    for(const entry of await fs.readdir(this.options.root,{withFileTypes:true}))if(entry.isDirectory()&&!entry.isSymbolicLink()&&(entry.name==='.tmp'||/^[a-f0-9]{64}$/.test(entry.name)&&!known.has(entry.name)))await fs.rm(path.join(this.options.root,entry.name),{recursive:true,force:true})
  }
  private directory(hash:string,baseDir?:string){if(!/^[a-f0-9]{64}$/.test(hash))throw new Error('预览缓存编号无效');return path.join(baseDir||this.options.root,hash)}
  private resolveStorageRoot(filePath:string):string{
    try{const custom=this.options.storageDir?.(filePath);if(custom&&path.isAbsolute(custom))return custom}catch{/* fallback to default cache root */}
    return this.options.root
  }
  private row(hash:string){return this.options.db.prepare('SELECT * FROM video_frame_cache WHERE id=?').get(hash) as any}
  private state(id:string):VideoFrameState{
    const subscription=this.subscriptions.get(id),row=subscription&&this.row(subscription.hash),preview=subscription&&this.jobs.get(subscription.hash)?.preview,manifest:Partial<FrameGenerated>=row?.state==='running'?preview||{}:row?JSON.parse(row.manifest):{}
    return {id,status:row?.state||'failed',url:row?.state==='ready'?'baoyi://video-frame/'+id+'?stage=ready':preview&&row?.state==='running'?'baoyi://video-frame/'+id+'?stage=preview':'',times:manifest.times||[],duration:manifest.duration||0,partial:!!manifest.partial,message:row?.error||manifest.message||'',completed:subscription?this.jobs.get(subscription.hash)?.completed||manifest.times?.length||0:0,audioTracks:manifest.audioTracks??null,videoCodec:manifest.videoCodec||''}
  }
  private notify(hash:string){for(const [id,value]of this.subscriptions)if(value.hash===hash)this.options.changed(this.state(id))}
  async subscribe(token:string,retry=false):Promise<VideoFrameState>{
    await this.initialized
    if(this.stopped)throw new Error('预览服务已关闭')
    if(this.clearing)throw new Error('正在清理预览缓存，请稍后重试')
    const file=await this.options.file(token),fingerprint=await frameFingerprint(file);await this.options.file(token)
    if(this.stopped)throw new Error('预览服务已关闭')
    if(this.clearing)throw new Error('正在清理预览缓存，请稍后重试')
    const targetRoot=this.resolveStorageRoot(file)
    // 作品目录下便携缓存使用与路径/盘符无关的内容指纹，确保换机或移动目录后直接命中复用
    const hash=targetRoot!==this.options.root?await portableFrameHash(file):fingerprint.hash
    if(this.jobs.get(hash)?.controller.signal.aborted){await this.completion;return this.subscribe(token,retry)}
    const id=randomUUID();this.subscriptions.set(id,{token,hash})
    let row=this.row(hash)
    if(row?.state==='ready'){
      const storedBase=row.dir||this.options.root
      try{const stat=await fs.lstat(path.join(this.directory(hash,storedBase),'sprite.jpg'));if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==row.bytes||stat.size>4*1024**2)throw new Error('缓存大小变化')}
      catch{this.options.db.prepare('DELETE FROM video_frame_cache WHERE id=?').run(hash);row=undefined}
    }
    // 跨机或重绑作品目录时，若 <作品目录>/.baoyi/frames/<hash>/sprite.jpg 与 manifest.json 已在盘上，直接复用免重抽
    if(!row&&targetRoot!==this.options.root){
      try{
        const dir=this.directory(hash,targetRoot)
        const spritePath=path.join(dir,'sprite.jpg'),manifestPath=path.join(dir,'manifest.json')
        const [spriteStat,manifestStat]=await Promise.all([fs.lstat(spritePath),fs.lstat(manifestPath)])
        if(spriteStat.isFile()&&!spriteStat.isSymbolicLink()&&spriteStat.size>0&&spriteStat.size<=4*1024**2&&manifestStat.isFile()&&!manifestStat.isSymbolicLink()&&manifestStat.size>0&&manifestStat.size<=256*1024){
          const manifestRaw=await fs.readFile(manifestPath,'utf8')
          const parsed=JSON.parse(manifestRaw) as Partial<FrameGenerated>
          if(Array.isArray(parsed.times)&&parsed.times.length){
            this.options.db.prepare("INSERT OR REPLACE INTO video_frame_cache(id,state,bytes,accessed,manifest,error,retry_at,dir) VALUES(?,'ready',?,?,?,'',0,?)").run(hash,spriteStat.size,Date.now(),manifestRaw,targetRoot)
            row=this.row(hash)
          }
        }
      }catch{/* not present yet */}
    }
    if(this.stopped||!this.subscriptions.has(id))throw new Error('预览已关闭')
    if(this.clearing){this.unsubscribe(id);throw new Error('正在清理预览缓存，请稍后重试')}
    if(row?.state==='ready'||row?.state==='failed'&&!retry&&row.retry_at>Date.now()){this.options.db.prepare('UPDATE video_frame_cache SET accessed=? WHERE id=?').run(Date.now(),hash);return this.state(id)}
    const existing=this.jobs.get(hash)
    if(existing)existing.subscribers.add(id)
    else{
      const job={hash,file,targetRoot,controller:new AbortController(),subscribers:new Set([id]),completed:0};this.jobs.set(hash,job);this.queue.push(hash)
      this.options.db.prepare("INSERT INTO video_frame_cache(id,state,accessed,dir) VALUES(?,'queued',?,?) ON CONFLICT(id) DO UPDATE SET state='queued',accessed=excluded.accessed,error='',retry_at=0,dir=excluded.dir").run(hash,Date.now(),targetRoot);void this.pump()
    }
    return this.state(id)
  }
  unsubscribe(id:string){const subscription=this.subscriptions.get(id);if(!subscription)return;this.subscriptions.delete(id);const job=this.jobs.get(subscription.hash);if(job){job.subscribers.delete(id);if(!job.subscribers.size){job.controller.abort(new Error('已离开预览'));if(this.active!==job){this.queue=this.queue.filter(hash=>hash!==job.hash);this.jobs.delete(job.hash);this.options.db.prepare('DELETE FROM video_frame_cache WHERE id=?').run(job.hash)}}}}
  async image(id:string){
    const subscription=this.subscriptions.get(id);if(!subscription)throw new Error('预览已关闭')
    await this.options.file(subscription.token)
    if(this.stopped||!this.subscriptions.has(id))throw new Error('预览已关闭')
    const row=this.row(subscription.hash)
    const activeJob=this.jobs.get(subscription.hash)
    const baseDir=(activeJob?.targetRoot||row?.dir||this.options.root) as string
    if(row?.state==='running'&&activeJob?.preview)return path.join(baseDir,'.tmp',subscription.hash,'preview.jpg')
    if(row?.state!=='ready')throw new Error('预览尚未完成')
    this.options.db.prepare('UPDATE video_frame_cache SET accessed=? WHERE id=?').run(Date.now(),subscription.hash)
    return path.join(this.directory(subscription.hash,baseDir),'sprite.jpg')
  }
  async readImage(id:string,read:(file:string)=>Promise<Uint8Array<ArrayBuffer>>=file=>fs.readFile(file)){
    const file=await this.image(id),bytes=await read(file).catch(async error=>{if(error.code!=='ENOENT')throw error;return read(await this.image(id))})
    // A privacy change or unsubscribe can happen while the file read yields.
    await this.image(id)
    return bytes
  }
  stats(){const row=this.options.db.prepare("SELECT coalesce(sum(bytes),0) bytes,count(*) items FROM video_frame_cache WHERE state='ready'").get() as any;return {...row,limit:this.options.limit??1024**3}}
  private async evict(extra:number){
    let bytes=this.stats().bytes
    const pinned=new Set([...this.subscriptions.values()].map(value=>value.hash)),rows=this.options.db.prepare("SELECT id,bytes,dir FROM video_frame_cache WHERE state='ready' ORDER BY accessed").all() as any[]
    for(const row of rows){if(bytes+extra<=this.stats().limit)break;if(pinned.has(row.id))continue;await fs.rm(this.directory(row.id,row.dir||this.options.root),{recursive:true,force:true}).catch(()=>{/* 外置盘不可达时不阻塞其余缓存淘汰 */});this.options.db.prepare('DELETE FROM video_frame_cache WHERE id=?').run(row.id);bytes-=row.bytes}
    if(bytes+extra>this.stats().limit)throw new Error('预览缓存已满；关闭其他预览或清理缓存后重试')
  }
  private async pump(){
    if(this.active||this.stopped)return
    const hash=this.queue.shift(),job=hash&&this.jobs.get(hash);if(!job)return
    this.active=job;let completed!:()=>void;this.completion=new Promise(resolve=>completed=resolve)
    let targetRoot=job.targetRoot||this.options.root
    const ensureWritableRoot=async()=>{
      try{
        if(targetRoot!==this.options.root&&path.basename(path.dirname(targetRoot)).toLowerCase()==='.baoyi'){
          ensureHiddenInternalDir(path.dirname(path.dirname(targetRoot)))
        }
        await fs.mkdir(targetRoot,{recursive:true});return targetRoot
      }
      catch{targetRoot=this.options.root;job.targetRoot=targetRoot;await fs.mkdir(targetRoot,{recursive:true});return targetRoot}
    }
    let stage=path.join(targetRoot,'.tmp',job.hash)
    const db=this.options.db
    try{
      job.controller.signal.throwIfAborted();db.prepare("UPDATE video_frame_cache SET state='running' WHERE id=?").run(job.hash);this.notify(job.hash)
      targetRoot=await ensureWritableRoot()
      stage=path.join(targetRoot,'.tmp',job.hash)
      const disk=await fs.statfs(targetRoot);if(disk.bavail*disk.bsize<128*1024**2)throw new Error('磁盘可用空间不足，暂停生成预览')
      const settings=this.options.ffmpeg(),ffmpeg=await (this.options.locate||frameFfmpeg)(settings.file,settings.roots)
      job.controller.signal.throwIfAborted();if(!ffmpeg)throw new Error('未找到 FFmpeg；可直接试看，或在下载与缓存设置选择 ffmpeg.exe')
      await fs.rm(stage,{recursive:true,force:true})
      const expectedHash=async()=>targetRoot!==this.options.root?portableFrameHash(job.file):(await frameFingerprint(job.file)).hash
      const result=await (this.options.generate||generateFrames)({file:job.file,directory:stage,ffmpeg,duration:0,signal:job.controller.signal,progress:value=>{job.completed=value;this.notify(job.hash)},preview:async value=>{
        job.controller.signal.throwIfAborted();if(value.bytes>4*1024**2)throw new Error('预览超出单项 4 MiB 上限')
        if(await expectedHash()!==job.hash)throw new Error('视频文件在处理期间发生变化，请稍后重试')
        job.preview=value;this.notify(job.hash)
      }})
      job.controller.signal.throwIfAborted();if(await expectedHash()!==job.hash)throw new Error('视频文件在处理期间发生变化，请稍后重试')
      if(result.bytes>4*1024**2)throw new Error('预览超出单项 4 MiB 上限')
      await this.evict(result.bytes);job.controller.signal.throwIfAborted()
      const finalDir=this.directory(job.hash,targetRoot)
      await fs.rm(finalDir,{recursive:true,force:true})
      try{await fs.rename(stage,finalDir)}catch(err:any){
        if(err?.code==='EXDEV'){
          try{await fs.cp(stage,finalDir,{recursive:true})}
          catch(cpErr){await fs.rm(finalDir,{recursive:true,force:true}).catch(()=>{/* best-effort */});throw cpErr}
          await fs.rm(stage,{recursive:true,force:true})
        }
        else throw err
      }
      const manifestJson=JSON.stringify(result)
      if(targetRoot!==this.options.root){
        await fs.writeFile(path.join(finalDir,'manifest.json'),manifestJson,'utf8').catch(()=>{/* best-effort */})
      }
      job.controller.signal.throwIfAborted()
      db.prepare("UPDATE video_frame_cache SET state='ready',bytes=?,accessed=?,manifest=?,error='',dir=? WHERE id=?").run(result.bytes,Date.now(),manifestJson,targetRoot===this.options.root?'':targetRoot,job.hash)
      await fs.unlink(path.join(finalDir,'preview.jpg')).catch(error=>{if(error.code!=='ENOENT')throw error})
    }catch(error){
      if(job.controller.signal.aborted){await fs.rm(this.directory(job.hash,targetRoot),{recursive:true,force:true}).catch(() => { /* best-effort */ });db.prepare('DELETE FROM video_frame_cache WHERE id=?').run(job.hash)}
      else{db.prepare("UPDATE video_frame_cache SET state='failed',error=?,retry_at=? WHERE id=?").run((error as Error).message,Date.now()+600000,job.hash)}
    }finally{await fs.rm(stage,{recursive:true,force:true}).catch(() => { /* best-effort */ });this.jobs.delete(job.hash);this.active=null;completed();this.notify(job.hash);void this.pump()}
  }
  async clear(){
    if(this.clearing)throw new Error('正在清理预览缓存')
    this.clearing=true
    try{
    await this.initialized
    if(this.active||this.queue.length)throw new Error('请先关闭所有预览，再清理缓存')
    for(const id of [...this.subscriptions.keys()]){this.options.changed({...this.state(id),status:'failed',url:'',message:'预览缓存已清理，可重新预览'});this.unsubscribe(id)}
    for(const row of this.options.db.prepare('SELECT id,dir FROM video_frame_cache').all() as any[])await fs.rm(this.directory(row.id,row.dir||this.options.root),{recursive:true,force:true}).catch(()=>{/* 外置盘离线时仍允许清理索引 */})
    this.options.db.prepare('DELETE FROM video_frame_cache').run()
    }finally{this.clearing=false}
  }
  async close(){this.stopped=true;for(const id of [...this.subscriptions.keys()])this.unsubscribe(id);this.queue=[];await Promise.all([this.completion,this.initialized]);this.jobs.clear()}
}
