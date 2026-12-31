import { tr } from '../services/system/language.ts'
import { app, dialog, safeStorage, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getDb, vaultDir } from '../services/storage/database.ts'
import { getPrivacyPolicy, isOnlineComicsHidden } from '../services/privacy/policy.ts'
import { PicacomicSource } from '../kinds/image/source.ts'
import { createImageSourceFetch } from '../kinds/image/network.ts'
import { createImageDownloads } from '../kinds/image/downloads.ts'
import { imageOperation } from '../kinds/image/activity.ts'
import { createImageUpdates } from '../kinds/image/updates.ts'
import { restoreWindowFocus } from '../services/system/window-focus.ts'
import {comicProvider,downloadTarget,rememberDownloadRoot,resolveDownloadTargetRoot,validateDownloadRoot} from '../kinds/image/download-target.ts'
import { optId, optNumber, optRecord, optString, reqEnum, reqId, reqString, reqStringArray } from './validate.ts'

export function registerImageSourceIpc(getWindow:()=>BrowserWindow|null,ipc:Pick<IpcMain,'handle'>){
  const credentialFile=path.join(app.getPath('userData'),'pica-auth.bin')
  let token=''
  let savedAccount=''
  let savedPassword=''
  let authGeneration=0
  let reloginPromise:Promise<boolean>|null=null

  function cleanupTempCredentials(){
    try{
      const dir=path.dirname(credentialFile),prefix=path.basename(credentialFile)+'.tmp'
      if(fs.existsSync(dir)){
        for(const entry of fs.readdirSync(dir)){
          if(entry===prefix||entry.startsWith(prefix+'.'))try{fs.rmSync(path.join(dir,entry),{force:true})}catch{/* best-effort */}
        }
      }
    }catch{/* best-effort */}
  }

  function persistAuth(){
    if(!safeStorage.isEncryptionAvailable())return
    const payload=JSON.stringify({v:2,token,account:savedAccount,password:savedPassword})
    const encrypted=safeStorage.encryptString(payload),temporary=`${credentialFile}.tmp.${randomUUID()}`
    try{
      fs.writeFileSync(temporary,encrypted)
      fs.renameSync(temporary,credentialFile)
    }finally{
      try{if(fs.existsSync(temporary))fs.rmSync(temporary,{force:true})}catch{/* best-effort */}
    }
  }

  try{
    if(safeStorage.isEncryptionAvailable()&&fs.existsSync(credentialFile)){
      const raw=safeStorage.decryptString(fs.readFileSync(credentialFile))
      if(raw.startsWith('{')){
        const parsed=JSON.parse(raw) as {token?:string;account?:string;password?:string}
        token=typeof parsed.token==='string'?parsed.token:''
        savedAccount=typeof parsed.account==='string'?parsed.account:''
        savedPassword=typeof parsed.password==='string'?parsed.password:''
      }else{
        token=raw
      }
    }
  }catch{/* A moved profile requires a new login on this machine. */}

  const source=new PicacomicSource({fetch:createImageSourceFetch(),token:()=>token})

  const isAuthExpiredError=(err:unknown):boolean=>{
    const msg=err instanceof Error?err.message:String(err??'')
    return /401|unauthori|登录已过期|登录失效|重新登录|invalid\s*token|token.*expired/i.test(msg)
  }
  async function tryAutoRelogin():Promise<boolean>{
    if(!savedAccount||!savedPassword)return false
    if(reloginPromise)return reloginPromise
    const gen=authGeneration
    const account=savedAccount,password=savedPassword
    reloginPromise=(async()=>{
      try{
        const next=await source.login(account,password)
        if(gen!==authGeneration)return false
        token=next
        try{persistAuth()}catch{/* best-effort */}
        return true
      }catch{return false}
      finally{reloginPromise=null}
    })()
    return reloginPromise
  }
  async function withAuth<T>(run:()=>Promise<T>):Promise<T>{
    if(!token&&savedAccount&&savedPassword)await tryAutoRelogin()
    if(!token)throw new Error('请先登录哔咔')
    try{return await run()}
    catch(err){
      if(isAuthExpiredError(err)&&await tryAutoRelogin())return await run()
      throw err
    }
  }

  const changed=()=>{const win=getWindow();if(win&&!win.isDestroyed())win.webContents.send('image:changed')}
  const jobsChanged=()=>{const win=getWindow();if(win&&!win.isDestroyed())win.webContents.send('image:jobs-changed')}
  const makeQueue=()=>createImageDownloads({db:getDb(),source,changed,jobsChanged,logDirectory:path.join(app.getPath('userData'),'comic-logs')})
  let queue=makeQueue(),updates=createImageUpdates({db:getDb(),source,queue})
  function handle(name:string,fn:(...args:any[])=>unknown){ipc.handle('image:'+name,(event:IpcMainInvokeEvent,...args)=>{const win=getWindow();if(!win||win.isDestroyed()||event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame)throw new Error('只允许主窗口操作图片来源');return fn(...args)})}
  const assertOnlineComicsVisible = () => {
    if (isOnlineComicsHidden(getPrivacyPolicy(getDb()))) {
      throw new Error('在线漫画源当前处于隐私隐藏状态，请先关闭隐私保护后再访问')
    }
  }
  handle('source-status',()=>Boolean(token||(savedAccount&&savedPassword)))
  handle('download-target',(provider,id,group)=>{
    const p=comicProvider(provider)
    assertOnlineComicsVisible()
    const safeId=optString(id,'id',{max:100})??''
    const safeGroup=optId(group,'group')??null
    return downloadTarget(getDb(),vaultDir(),p,safeId,safeGroup,[app.getPath('userData'),vaultDir()])
  })
  handle('choose-download-root',async(provider,current)=>{
    provider=comicProvider(provider)
    const selected=await dialog.showOpenDialog(getWindow()!,{title:tr("选择漫画存放根目录"),defaultPath:typeof current==='string'?current:undefined,properties:['openDirectory','createDirectory']})
    restoreWindowFocus(getWindow());if(selected.canceled||!selected.filePaths[0])return null
    const root=await validateDownloadRoot(selected.filePaths[0],[app.getPath('userData'),vaultDir()],'漫画存放目录',true);await rememberDownloadRoot(vaultDir(),provider,root);return root
  })
  handle('source-owned',(workIds:string[])=>{
    assertOnlineComicsVisible()
    if(!Array.isArray(workIds)||!workIds.length||workIds.length>200||workIds.some(id=>typeof id!=='string'||!id||id.length>100))throw new Error('来源作品标识无效')
    const ids=[...new Set(workIds)],marks=ids.map(()=>'?').join(',')
    const owned=(getDb().prepare("SELECT m.source_id FROM image_meta m LEFT JOIN image_groups g ON g.id=m.group_id WHERE m.source='pica' AND COALESCE(g.hidden,0)=0 AND m.source_id IN ("+marks+")").all(...ids) as Array<{source_id:string}>).map(row=>row.source_id)
    const chapters:Record<string,string[]>=Object.create(null)
    const rows=getDb().prepare("SELECT m.source_id AS work_id,c.source_id AS chapter_id FROM image_chapters c JOIN image_meta m ON m.resource_id=c.resource_id LEFT JOIN image_groups g ON g.id=m.group_id WHERE m.source='pica' AND COALESCE(g.hidden,0)=0 AND c.source_id!='' AND m.source_id IN ("+marks+")").all(...ids) as Array<{work_id:string;chapter_id:string}>
    for(const row of rows)(chapters[row.work_id]||=[]).push(row.chapter_id)
    const queued=[...new Set(queue.list().filter(job=>['queued','running','paused'].includes(job.status)&&ids.includes(job.work.id)).map(job=>job.work.id))]
    return {owned,queued,chapters}
  })
  handle('repair',(id:string)=>{assertOnlineComicsVisible();return withAuth(()=>imageOperation(()=>queue.repair(reqId(id))))})
  handle('check-updates',(id:string)=>{assertOnlineComicsVisible();return withAuth(()=>imageOperation(()=>updates.check(reqId(id))))})
  handle('download-updates',(id:string,chapters:string[])=>{assertOnlineComicsVisible();return withAuth(()=>imageOperation(()=>updates.download(reqId(id),reqStringArray(chapters,'chapters',{min:1,max:5000}))))})
  handle('source-login',async(account:string,password:string)=>{
    assertOnlineComicsVisible()
    account=reqString(account,'account',{max:256});password=reqString(password,'password',{max:256})
    if(!safeStorage.isEncryptionAvailable())throw new Error('系统加密服务不可用，无法安全保存登录状态')
    const gen=++authGeneration
    const next=await source.login(account,password)
    if(gen!==authGeneration)return
    token=next;savedAccount=account;savedPassword=password
    persistAuth()
  })
  handle('source-logout',()=>{authGeneration++;token='';savedAccount='';savedPassword='';if(fs.existsSync(credentialFile))fs.unlinkSync(credentialFile);cleanupTempCredentials()})
  handle('source-search',(query:string,page:number)=>{assertOnlineComicsVisible();return withAuth(()=>source.search(reqString(query,'query',{max:512}),optNumber(page,'page',{min:1,max:1000,integer:true})??1))})
  handle('source-favorites',(page,sort)=>{assertOnlineComicsVisible();return withAuth(()=>source.favorites(optNumber(page,'page',{min:1,max:1000,integer:true})??1,optString(sort,'sort',{max:64}) as any))})
  handle('source-ranking',period=>{assertOnlineComicsVisible();return withAuth(()=>source.ranking(reqString(period,'period',{max:64}) as any))})
  handle('source-cover',url=>{assertOnlineComicsVisible();return withAuth(()=>source.cover(reqString(url,'url',{max:4096})))})
  handle('source-detail',(id:string)=>{assertOnlineComicsVisible();return withAuth(()=>source.detail(reqId(id)))})
  handle('download',async(workId:string,selected:string[],groupId:string|null,root?:string)=>{
    assertOnlineComicsVisible()
    workId=reqId(workId,'workId');selected=reqStringArray(selected,'selected',{min:1,max:5000});groupId=optId(groupId,'groupId')??null;root=optString(root,'root',{max:4096})
    const {work,chapters}=await withAuth(()=>source.detail(workId)),chosen=chapters.filter(c=>selected.includes(c.id))
    if(!chosen.length)throw new Error('请选择有效章节')
    const protectedDirs=[app.getPath('userData'),vaultDir()]
    const target=await downloadTarget(getDb(),vaultDir(),'pica',workId,groupId,protectedDirs)
    if(target.locked){
      const destRoot=await validateDownloadRoot(target.root,protectedDirs)
      return queue.enqueue(work,chosen,destRoot,target.groupId)
    }
    if(root!==undefined){
      const destRoot=await resolveDownloadTargetRoot(getDb(),root,protectedDirs,groupId)
      return queue.enqueue(work,chosen,destRoot,groupId)
    }
    const result=await dialog.showOpenDialog(getWindow()!,{title:tr("选择漫画下载根目录（补章请选择原根目录）"),properties:['openDirectory','createDirectory']})
    restoreWindowFocus(getWindow())
    if(result.canceled||!result.filePaths[0])return null
    const destRoot=await validateDownloadRoot(result.filePaths[0],protectedDirs,'漫画存放目录',true)
    return queue.enqueue(work,chosen,destRoot,groupId)
  })
  handle('download-batch',async(workIds:string[],groupId:string|null,root?:string)=>{
    assertOnlineComicsVisible()
    workIds=reqStringArray(workIds,'workIds',{min:1,max:200})
    groupId=optId(groupId,'groupId')??null
    root=optString(root,'root',{max:4096})
    if(!token&&!(await tryAutoRelogin()))throw new Error('请先登录哔咔')
    const protectedDirs=[app.getPath('userData'),vaultDir()]
    if(root!==undefined)return queue.enqueueBatch(workIds,await resolveDownloadTargetRoot(getDb(),root,protectedDirs,groupId),groupId)
    const result=await dialog.showOpenDialog(getWindow()!,{title:tr("选择 {p0} 部漫画的下载根目录", {p0: (workIds.length)}),properties:['openDirectory','createDirectory']})
    restoreWindowFocus(getWindow())
    if(result.canceled||!result.filePaths[0])return null
    const destRoot=await validateDownloadRoot(result.filePaths[0],protectedDirs,'漫画存放目录',true)
    return queue.enqueueBatch(workIds,destRoot,groupId)
  })
  handle('jobs',()=>isOnlineComicsHidden(getPrivacyPolicy(getDb()))?[]:queue.list())
  handle('retry-job',async(id:string)=>{
    const safeId=reqId(id)
    if(!token&&!(await tryAutoRelogin()))throw new Error('请先登录哔咔')
    return queue.retry(safeId)
  })
  handle('cancel-job',(id:string)=>queue.cancel(reqId(id)))
  handle('dismiss-job',(id:string)=>queue.dismiss(reqId(id)))
  handle('pause-job',(id:string)=>queue.pause(reqId(id)))
  handle('job-logs',(id:string)=>queue.logs(reqId(id)))
  handle('resume-job',async(id:string)=>{
    const safeId=reqId(id)
    if(!token&&!(await tryAutoRelogin()))throw new Error('请先登录哔咔')
    return queue.resume(safeId)
  })
  handle('move-job',(id:string,direction:'up'|'down')=>queue.move(reqId(id),reqEnum(direction,['up','down'] as const,'direction')))
  handle('download-options',value=>queue.options(optRecord(value,'value') as any))
  return {stop:()=>queue.stop(), reset(all:boolean){
    if(all){authGeneration++;token='';savedAccount='';savedPassword='';fs.rmSync(credentialFile,{force:true});cleanupTempCredentials()}
    queue=makeQueue();updates=createImageUpdates({db:getDb(),source,queue});jobsChanged()
  }}
}
