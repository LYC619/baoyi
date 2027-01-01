import { createHash, randomUUID } from 'node:crypto'
import { existsSync, promises as fsp } from 'node:fs'
import path from 'node:path'
import {ensureResourceCategory} from '../../services/taxonomy/resource-taxonomy.ts'
import { addLockedFields } from '../../services/storage/field-locks.ts'
import type { SqlDb } from '../../services/storage/schema.ts'
import { PROJECT_SOURCES, PROJECT_STATES, PROJECT_TABS, type ProjectCandidate,type ProjectEntry,type ProjectItem,type ProjectPatch,type ProjectPreferences,type WebProjectInput } from '../../../src/types/project.ts'

export const isWebProjectPath = (value: string): boolean => /^https?:\/\//i.test((value || '').trim())

export function normalizeProjectUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('网址格式无效')
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048 || trimmed.includes('\0')) throw new Error('请输入有效的 HTTP/HTTPS 网址')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('请输入完整的 HTTP 或 HTTPS 网址')
  }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || !parsed.hostname) {
    throw new Error('仅支持不含账号密码的 HTTP/HTTPS 网址')
  }
  // Remove trailing slash on non-root paths so GitHub URLs deduplicate consistently.
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '')
  }
  return parsed.toString()
}

function canonicalUrlKey(raw: string): string {
  try {
    const u = new URL(raw.trim())
    const port =
      (u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443') ? '' : u.port
    const host = `${u.hostname.toLowerCase()}${port ? ':' + port : ''}`
    return `${u.protocol.toLowerCase()}//${host}${u.pathname}${u.search}${u.hash}`
  } catch {
    return raw.trim()
  }
}

const CODE_HOSTS = new Set(['github.com', 'gitlab.com', 'gitee.com', 'codeberg.org', 'bitbucket.org'])

export function deriveWebProjectName(normalizedUrl: string): string {
  try {
    const parsed = new URL(normalizedUrl)
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
    const segments = parsed.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s))
    if (CODE_HOSTS.has(host) && segments.length >= 2) {
      return `${segments[0]}/${segments[1].replace(/\.git$/i, '')}`.slice(0, 160)
    }
    if (segments.length >= 1) {
      return segments[segments.length - 1].replace(/\.git$/i, '').slice(0, 160) || host
    }
    return host.slice(0, 160)
  } catch {
    return normalizedUrl.slice(0, 160)
  }
}

export const DEFAULT_PROJECT_PREFERENCES: ProjectPreferences = { defaultSource: 'unknown', defaultState: 'active', defaultTab: 'timeline' }
export function projectPreferences(db: SqlDb, value?: ProjectPreferences): ProjectPreferences {
  if (value) {
    if (value.defaultTab !== undefined && !PROJECT_TABS.includes(value.defaultTab)) throw new Error('默认栏目无效')
    if (!PROJECT_SOURCES.includes(value.defaultSource) || !PROJECT_STATES.includes(value.defaultState)) throw new Error('项目偏好无效')
    const clean: ProjectPreferences = { defaultSource: value.defaultSource, defaultState: value.defaultState, defaultTab: value.defaultTab || 'timeline' }
    db.prepare("INSERT INTO settings(key,value) VALUES('project_preferences',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(clean))
  }
  const stored = (db.prepare("SELECT value FROM settings WHERE key='project_preferences'").get() as { value: string } | undefined)?.value || '{}'
  try {
    const parsed = JSON.parse(stored)
    const tab = PROJECT_TABS.includes(parsed.defaultTab) ? parsed.defaultTab : 'timeline'
    const source = PROJECT_SOURCES.includes(parsed.defaultSource) ? parsed.defaultSource : 'unknown'
    const state = PROJECT_STATES.includes(parsed.defaultState) ? parsed.defaultState : 'active'
    return { defaultSource: source, defaultState: state, defaultTab: tab }
  } catch {
    return { ...DEFAULT_PROJECT_PREFERENCES } /* 无效 JSON 使用默认偏好。 */
  }
}

type Row=Record<string,any>
const str=(v:unknown,max:number,name:string):string=>{if(typeof v!=='string'||v.length>max||v.includes('\0'))throw new Error(name+'无效');return v.trim()}
export function validateProjectEntries(value:unknown):ProjectEntry[]{
  if(!Array.isArray(value)||value.length>100)throw new Error('最多添加 100 个入口')
  const ids=new Set<string>()
  return value.map(e=>{
    if(!e||typeof e!=='object')throw new Error('入口无效')
    const id=str(e.id,128,'入口编号'),label=str(e.label,160,'入口名称'),target=str(e.path,4096,'入口路径')
    if(!id||ids.has(id)||!label||!target)throw new Error('入口编号重复或内容为空');ids.add(id)
    if(!['path','url','command','obsidian'].includes(e.type))throw new Error('入口类型无效')
    if(e.type==='url'){const url=new URL(target);if(!['https:','http:'].includes(url.protocol)||url.username||url.password)throw new Error('仅支持 HTTP/HTTPS 网址')}
    else if(!path.isAbsolute(target))throw new Error('入口必须使用完整路径')
    if(!Array.isArray(e.args)||e.args.length>30||e.args.some((x:unknown)=>typeof x!=='string'||x.length>4096||x.includes('\0')))throw new Error('启动参数无效')
    const cwd=str(e.cwd,4096,'工作目录');if(cwd&&!path.isAbsolute(cwd))throw new Error('工作目录必须使用完整路径')
    return {id,label,type:e.type,path:target,role:str(e.role,60,'用途'),args:e.args,cwd,resourceId:str(e.resourceId,128,'关联资源')}
  })
}
/** 外部 EXE 入口启动信任记录：存进 settings 内部键（不升 _schema，也不随元数据 JSON 备份跨机带入）。 */
export const PROJECT_LAUNCH_TRUST_KEY = '_project_launch_trust'
export function projectLaunchTrustHash(executablePath: string, args: unknown, cwd: unknown): string {
  const normalizedCwd = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()).toLowerCase() : ''
  return createHash('sha256')
    .update(JSON.stringify([path.resolve(executablePath).toLowerCase(), Array.isArray(args) ? args : [], normalizedCwd]))
    .digest('hex')
}
export function readProjectLaunchTrust(db: SqlDb): string[] {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get(PROJECT_LAUNCH_TRUST_KEY) as { value: string } | undefined
    const v = row ? JSON.parse(row.value) : []
    return Array.isArray(v) ? v.filter((x: unknown): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}
export function isProjectLaunchTrusted(db: SqlDb, hash: string): boolean {
  return readProjectLaunchTrust(db).includes(hash)
}
export function recordProjectLaunchTrust(db: SqlDb, hash: string): void {
  const next = [...readProjectLaunchTrust(db).filter((h) => h !== hash), hash].slice(-500)
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(PROJECT_LAUNCH_TRUST_KEY, JSON.stringify(next))
}

/** 项目目录存在状态缓存：列表不做同步磁盘 IO，后台异步校验，变化时经 onChanged 推送（ipc 接 project:changed）。 */
const availKey = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p)
const availability = new Map<string, boolean>()
let checking: Promise<void> | null = null
let queuedPaths: string[] | null = null
export const projectAvailability = {
  onChanged: null as null | (() => void),
  /** 仅测试/调试用：等待当前及排队中的后台校验全部结束 */
  idle: async (): Promise<void> => {
    while (checking) await checking
  },
  clear: () => {
    availability.clear()
    queuedPaths = null
  }
}
function scheduleAvailabilityCheck(paths: string[]): void {
  if (checking) {
    queuedPaths = paths
    return
  }
  const run = (targetPaths: string[]) => {
    checking = (async () => {
      let changed = false
      const activeKeys = new Set<string>()
      for (let i = 0; i < targetPaths.length; i += 32) {
        const batch = targetPaths.slice(i, i + 32)
        const states = await Promise.all(batch.map((p) => fsp.access(p).then(() => true, () => false)))
        batch.forEach((p, j) => {
          const key = availKey(p)
          activeKeys.add(key)
          if (availability.get(key) !== states[j]) {
            if (availability.has(key) || !states[j]) changed = true
            availability.set(key, states[j])
          }
        })
      }
      for (const key of availability.keys()) {
        if (!activeKeys.has(key)) availability.delete(key)
      }
      if (changed) {
        try { projectAvailability.onChanged?.() } catch { /* 推送失败不影响列表 */ }
      }
    })().finally(() => {
      checking = null
      const next = queuedPaths
      queuedPaths = null
      if (next) run(next)
    })
  }
  run(paths)
}
const LIST_COLUMNS="r.id,r.path,r.official_url,r.name_zh,r.summary,r.category,r.tags,r.notes,r.created_at,r.updated_at,r.last_used_at,p.origin,p.status,p.group_name,p.pinned,p.version,p.entries,p.default_entry,p.evidence,substr(c.current_text,1,90) AS context_current,substr(c.next_text,1,90) AS context_next"
const FROM_PROJECT="FROM resource r JOIN project_meta p ON p.resource_id=r.id LEFT JOIN project_context c ON c.resource_id=r.id"
export class ProjectLibrary {
  db:SqlDb
  constructor(db:SqlDb){this.db=db}
  private item(r:Row,available:boolean,entries:ProjectEntry[]):ProjectItem{
    const webOnly = isWebProjectPath(r.path || '')
    const repoUrl = String(r.official_url || (webOnly ? r.path : '') || '').trim()
    return {id:r.id,path:webOnly?'':r.path,repoUrl,isWebOnly:webOnly,name:r.name_zh,summary:r.summary||'',category:r.category,source:r.origin,state:r.status,group:r.group_name,tags:JSON.parse(r.tags||'[]'),pinned:!!r.pinned,notes:r.notes||'',version:r.version,entries,defaultEntryId:r.default_entry,evidence:r.evidence,createdAt:r.created_at,updatedAt:r.updated_at,lastOpenedAt:r.last_used_at||0,available:webOnly?true:available,contextPreview:{current:r.context_current||'',next:r.context_next||''}}
  }
  list():ProjectItem[]{
    const rows=this.db.prepare(`SELECT ${LIST_COLUMNS} ${FROM_PROJECT} WHERE r.kind='project' ORDER BY p.pinned DESC,r.last_used_at DESC,r.updated_at DESC`).all() as Row[]
    // 入口写入时已校验；列表只解析，坏数据退回空数组而不是让整个列表失败
    const items=rows.map(r=>{let entries:ProjectEntry[]=[];try{const v=JSON.parse(r.entries||'[]');if(Array.isArray(v))entries=v}catch{/* 坏 JSON 视为无入口 */}const webOnly=isWebProjectPath(r.path||'');return this.item(r,webOnly?true:(availability.get(availKey(r.path))??true),entries)})
    scheduleAvailabilityCheck(rows.map(r=>r.path).filter((p:string)=>!isWebProjectPath(p)))
    return items
  }
  get(id:string):ProjectItem|null{const r=this.db.prepare(`SELECT ${LIST_COLUMNS} ${FROM_PROJECT} WHERE r.id=? AND r.kind='project'`).get(id) as Row|undefined;if(!r)return null;const webOnly=isWebProjectPath(r.path||'');const ok=webOnly?true:existsSync(r.path);if(!webOnly)availability.set(availKey(r.path),ok);return this.item(r,ok,validateProjectEntries(JSON.parse(r.entries)))}
  registerWeb(input:WebProjectInput,defaultState:ProjectItem['state']='active'):ProjectItem{
    if(!input||typeof input!=='object')throw new Error('参考项目信息无效')
    const url=normalizeProjectUrl(input.url)
    const dup=this.db.prepare("SELECT id,kind,name_zh FROM resource WHERE path=? COLLATE NOCASE OR (kind='project' AND official_url=? COLLATE NOCASE)").get(url,url) as Row|undefined
    if(dup){
      if(dup.kind==='project')throw new Error(`这个网址已登记在项目「${dup.name_zh || url}」中`)
      throw new Error('这个网址已登记在其他品类')
    }
    if(!PROJECT_STATES.includes(defaultState))throw new Error('默认项目状态无效')
    const name=str(input.name||'',160,'名称')||deriveWebProjectName(url)
    const summary=str(input.summary||'',4000,'简介')
    const category=str(input.category||'',80,'分类')||'参考项目'
    const source=input.source&&PROJECT_SOURCES.includes(input.source)?input.source:'third-party'
    const group=str(input.group||'',100,'分组')
    const notes=str(input.notes||'',20000,'备注')
    if(input.tags!==undefined&&(!Array.isArray(input.tags)||input.tags.length>50))throw new Error('标签无效')
    const tags=[...new Set((input.tags||[]).map(t=>str(t,80,'标签')).filter(Boolean))]
    const host=new URL(url).hostname.toLowerCase().replace(/^www\./,'')
    const entry:ProjectEntry={id:randomUUID(),label:CODE_HOSTS.has(host)?'打开仓库主页':'打开参考网页',type:'url',path:url,role:'参考网页',args:[],cwd:'',resourceId:''}
    const entries=validateProjectEntries([entry]),id=randomUUID(),now=Date.now()
    this.db.exec('SAVEPOINT project_register_web')
    try{
      ensureResourceCategory(this.db,'project',category)
      for(const tag of tags)this.db.prepare("INSERT OR IGNORE INTO tags(kind,name,source,created_at) VALUES('project',?,'user',?)").run(tag,now)
      this.db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,source_dir,name_zh,summary,category,tags,notes,official_url,ai_status) VALUES(?,'project',?,?,?,?,?,?,?,?,?,?,?,'done')").run(id,now,now,url,host,'',name,summary,category,JSON.stringify(tags),notes,url)
      this.db.prepare('INSERT INTO project_meta(resource_id,origin,status,group_name,version,entries,default_entry,evidence) VALUES(?,?,?,?,?,?,?,?)').run(id,source,defaultState,group,'',JSON.stringify(entries),entry.id,'网页参考登记')
      this.db.exec('RELEASE project_register_web');return this.get(id)!
    }catch(error){this.db.exec('ROLLBACK TO project_register_web; RELEASE project_register_web');throw error}
  }
  bindLocalPath(id:string,scan:ProjectCandidate):ProjectItem{
    const current=this.get(id);if(!current)throw new Error('项目不存在')
    if(!current.isWebOnly)throw new Error('此项目已绑定本地目录；如需更改位置请使用重新定位')
    if(!path.isAbsolute(scan.path))throw new Error('项目路径无效')
    const resolved=path.resolve(scan.path)
    const conflict=this.db.prepare('SELECT id,kind,name_zh FROM resource WHERE path=? COLLATE NOCASE AND id!=?').get(resolved,id) as Row|undefined
    if(conflict)throw new Error(conflict.kind==='project'?`这个目录已登记为项目「${conflict.name_zh || resolved}」`:'这个位置已登记在其他品类，可通过入口关联')
    const scannedEntries=validateProjectEntries(scan.entries)
    const mergedEntries=[...scannedEntries,...current.entries].filter((e,i,arr)=>arr.findIndex(x=>x.path.toLowerCase()===e.path.toLowerCase()&&x.type===e.type)===i).slice(0,100)
    const defaultEntryId=scannedEntries[0]?.id||current.defaultEntryId||mergedEntries[0]?.id||''
    const now=Date.now()
    this.db.exec('SAVEPOINT project_bind_local')
    try{
      this.db.prepare('UPDATE resource SET path=?,file_name=?,source_dir=?,updated_at=? WHERE id=?').run(resolved,path.basename(resolved),path.dirname(resolved),now,id)
      this.db.prepare('UPDATE project_meta SET entries=?,default_entry=?,version=CASE WHEN version=\'\' THEN ? ELSE version END,evidence=CASE WHEN evidence=\'\' OR evidence=\'网页参考登记\' THEN ? ELSE evidence END WHERE resource_id=?').run(JSON.stringify(mergedEntries),defaultEntryId,str(scan.version,80,'版本'),str(scan.evidence,2000,'识别依据'),id)
      this.db.exec('RELEASE project_bind_local');return this.get(id)!
    }catch(error){this.db.exec('ROLLBACK TO project_bind_local; RELEASE project_bind_local');throw error}
  }
  register(scan:ProjectCandidate,defaultState:ProjectItem['state']='active'):ProjectItem{
    if(!path.isAbsolute(scan.path))throw new Error('项目路径无效')
    const existing=this.db.prepare('SELECT id,kind FROM resource WHERE path=? COLLATE NOCASE').get(scan.path) as Row|undefined
    if(existing){if(existing.kind!=='project')throw new Error('这个位置已登记在其他品类，可通过入口关联');return this.get(existing.id)!}
    if(!PROJECT_STATES.includes(defaultState))throw new Error('默认项目状态无效')
    const entries=validateProjectEntries(scan.entries),id=randomUUID(),now=Date.now()
    this.db.exec('SAVEPOINT project_register')
    try{
      ensureResourceCategory(this.db,'project',str(scan.category,80,'分类'))
      this.db.prepare("INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,source_dir,name_zh,summary,category,ai_status) VALUES(?,'project',?,?,?,?,?,?,?,?,'done')").run(id,now,now,path.resolve(scan.path),path.basename(scan.path),path.dirname(scan.path),str(scan.name,160,'名称')||path.basename(scan.path),str(scan.summary,4000,'简介'),str(scan.category,80,'分类'))
      this.db.prepare('INSERT INTO project_meta(resource_id,origin,status,version,entries,default_entry,evidence) VALUES(?,?,?,?,?,?,?)').run(id,PROJECT_SOURCES.includes(scan.source)?scan.source:'unknown',defaultState,str(scan.version,80,'版本'),JSON.stringify(entries),entries[0]?.id||'',str(scan.evidence,2000,'识别依据'))
      this.db.exec('RELEASE project_register');return this.get(id)!
    }catch(error){this.db.exec('ROLLBACK TO project_register; RELEASE project_register');throw error}
  }
  update(id:string,patch:ProjectPatch):ProjectItem{
    const current=this.get(id);if(!current)throw new Error('项目不存在')
    if(!patch||typeof patch!=='object'||Object.keys(patch).some(k=>!['name','summary','category','source','state','group','tags','pinned','notes','entries','defaultEntryId','repoUrl'].includes(k)))throw new Error('项目修改内容无效')
    const next={...current,...patch}
    next.name=str(next.name,160,'名称');if(!next.name)throw new Error('名称不能为空')
    next.summary=str(next.summary,4000,'简介');next.category=str(next.category,80,'分类');next.group=str(next.group,100,'分组');next.notes=str(next.notes,20000,'备注')
    let nextRepoUrl=current.repoUrl
    if(patch.repoUrl!==undefined){
      const rawUrl=typeof patch.repoUrl==='string'?patch.repoUrl.trim():''
      if(!rawUrl){
        if(current.isWebOnly)throw new Error('纯网页参考项目必须保留网页地址，或先绑定本地目录')
        nextRepoUrl=''
      }else{
        nextRepoUrl=normalizeProjectUrl(rawUrl)
        const dup=this.db.prepare("SELECT id,name_zh FROM resource WHERE id!=? AND (path=? COLLATE NOCASE OR (kind='project' AND official_url=? COLLATE NOCASE))").get(id,nextRepoUrl,nextRepoUrl) as Row|undefined
        if(dup)throw new Error(`这个网址已登记在项目「${dup.name_zh || nextRepoUrl}」中`)
      }
    }
    if(!PROJECT_SOURCES.includes(next.source)||!PROJECT_STATES.includes(next.state)||typeof next.pinned!=='boolean')throw new Error('来源、状态或置顶值无效')
    if(!Array.isArray(next.tags)||next.tags.length>50)throw new Error('标签无效')
    next.tags=[...new Set(next.tags.map(t=>str(t,80,'标签')).filter(Boolean))]
    if(current.repoUrl&&nextRepoUrl!==current.repoUrl&&patch.entries===undefined){
      const oldKey=canonicalUrlKey(current.repoUrl)
      if(nextRepoUrl){
        const nextKey=canonicalUrlKey(nextRepoUrl)
        const alreadyHasNext=current.entries.some(e=>e.type==='url'&&canonicalUrlKey(e.path)===nextKey&&canonicalUrlKey(e.path)!==oldKey)
        const synced:ProjectEntry[]=[]
        for(const e of current.entries){
          if(e.type==='url'&&canonicalUrlKey(e.path)===oldKey){
            if(!alreadyHasNext)synced.push({...e,path:nextRepoUrl})
          }else{
            synced.push(e)
          }
        }
        next.entries=synced
      }else{
        next.entries=current.entries.filter(e=>!(e.type==='url'&&canonicalUrlKey(e.path)===oldKey))
      }
      if(next.defaultEntryId&&!next.entries.some(e=>e.id===next.defaultEntryId)){
        next.defaultEntryId=next.entries[0]?.id||''
      }
    }
    next.entries=validateProjectEntries(next.entries)
    if(next.defaultEntryId&&!next.entries.some(e=>e.id===next.defaultEntryId))throw new Error('默认入口不存在')
    this.db.exec('SAVEPOINT project_update')
    try{
      ensureResourceCategory(this.db,'project',next.category)
      for(const tag of next.tags)this.db.prepare("INSERT OR IGNORE INTO tags(kind,name,source,created_at) VALUES('project',?,'user',?)").run(tag,Date.now())
      if(current.isWebOnly&&nextRepoUrl!==current.repoUrl){
        const host=new URL(nextRepoUrl).hostname.toLowerCase().replace(/^www\./,'')
        this.db.prepare('UPDATE resource SET path=?,file_name=?,official_url=?,name_zh=?,summary=?,category=?,tags=?,notes=?,updated_at=? WHERE id=?').run(nextRepoUrl,host,nextRepoUrl,next.name,next.summary,next.category,JSON.stringify(next.tags),next.notes,Date.now(),id)
      }else{
        this.db.prepare('UPDATE resource SET official_url=?,name_zh=?,summary=?,category=?,tags=?,notes=?,updated_at=? WHERE id=?').run(nextRepoUrl,next.name,next.summary,next.category,JSON.stringify(next.tags),next.notes,Date.now(),id)
      }
      this.db.prepare('UPDATE project_meta SET origin=?,status=?,group_name=?,pinned=?,entries=?,default_entry=? WHERE resource_id=?').run(next.source,next.state,next.group,Number(next.pinned),JSON.stringify(next.entries),next.defaultEntryId,id)
      const lockedKeys=Object.keys(patch).filter(k=>['name','summary','category','source','state','group','tags','notes','repoUrl'].includes(k))
      if(lockedKeys.length)addLockedFields(this.db,id,lockedKeys)
      this.db.exec('RELEASE project_update');return this.get(id)!
    }catch(error){this.db.exec('ROLLBACK TO project_update; RELEASE project_update');throw error}
  }
  opened(id:string):void{this.db.prepare("UPDATE resource SET last_used_at=?,use_count=COALESCE(use_count,0)+1 WHERE id=? AND kind='project'").run(Date.now(),id)}
  saveEntry(id:string,entry:ProjectEntry,expected?:ProjectEntry):ProjectItem {
    const current=this.get(id);if(!current)throw new Error('项目不存在')
    const next=validateProjectEntries([entry])[0],old=current.entries.find(e=>e.id===next.id)
    if(expected){
      const original=validateProjectEntries([expected])[0]
      if(original.id!==next.id||!old||JSON.stringify(old)!==JSON.stringify(original))throw new Error('此入口已变化，请关闭编辑框后重新打开；你的输入仍保留')
    }else if(old)throw new Error('此入口已存在，请刷新后编辑')
    return this.update(id,{entries:old?current.entries.map(e=>e.id===next.id?next:e):[...current.entries,next],defaultEntryId:current.defaultEntryId||next.id})
  }
  removeEntry(id:string,entryId:string,expected:ProjectEntry):ProjectItem {
    const current=this.get(id);if(!current)throw new Error('项目不存在')
    const old=current.entries.find(e=>e.id===entryId),original=validateProjectEntries([expected])[0]
    if(!old||original.id!==entryId||JSON.stringify(old)!==JSON.stringify(original))throw new Error('此入口已变化，请刷新后再移除')
    const entries=current.entries.filter(e=>e.id!==entryId)
    return this.update(id,{entries,defaultEntryId:current.defaultEntryId===entryId?entries[0]?.id||'':current.defaultEntryId})
  }
  remove(id:string):void{this.db.prepare("DELETE FROM resource WHERE id=? AND kind='project'").run(id)}
}
