export const PROJECT_CATEGORIES = ['软件项目', '参考项目', '调研写作', '资料处理', '其他'] as const
export const PROJECT_SOURCES = ['unknown', 'self', 'third-party', 'mixed'] as const
export const PROJECT_STATES = ['active', 'maintaining', 'paused', 'archived'] as const
export const PROJECT_TABS = ['timeline', 'graph', 'overview', 'notes', 'entries', 'info'] as const
export type ProjectSource = typeof PROJECT_SOURCES[number]
export type ProjectState = typeof PROJECT_STATES[number]
export interface ProjectEntry {
  id: string; label: string; type: 'path' | 'url' | 'command' | 'obsidian'; path: string
  role: string; args: string[]; cwd: string; resourceId: string
}
export interface ProjectCandidate {
  path: string; name: string; summary: string; category: string; source: ProjectSource
  version: string; entries: ProjectEntry[]; evidence: string; suggested: boolean; warnings: string[]
}
export interface WebProjectInput {
  url: string; name?: string; summary?: string; category?: string; source?: ProjectSource
  group?: string; tags?: string[]; notes?: string
}
export interface ProjectItem extends Omit<ProjectCandidate, 'suggested' | 'warnings'> {
  id: string; state: ProjectState; group: string; tags: string[]; pinned: boolean; notes: string
  repoUrl: string; isWebOnly: boolean
  contextPreview?:{current:string;next:string}
  git?:ProjectGitStatus
  defaultEntryId: string; createdAt: number; updatedAt: number; lastOpenedAt: number; available: boolean
}
export type ProjectPatch = Partial<Pick<ProjectItem,'name'|'summary'|'category'|'source'|'state'|'group'|'tags'|'pinned'|'notes'|'entries'|'defaultEntryId'|'repoUrl'>>
export interface ProjectImportPreview { token: string; root: string; items: ProjectCandidate[] }
export interface ProjectApplication {id:'vscode'|'cursor';name:string;path:string;available:boolean}
export interface ProjectApi {
  applications():Promise<ProjectApplication[]>
  selectApplication(id:ProjectApplication['id']):Promise<boolean>
  openApplication(projectId:string,id:ProjectApplication['id']):Promise<void>
  overview(id:string,options?:{refresh?:boolean;repoPath?:string}):Promise<ProjectOverview>
  git(id:string,options?:{refresh?:boolean;repoPath?:string}):Promise<ProjectGitStatus>
  preferences(value?:ProjectPreferences):Promise<ProjectPreferences>
  files(id:string,relative?:string,options?:{query?:string;cursor?:ProjectDirectoryCursor}):Promise<ProjectDirectoryPage>
  readFile(id:string,relative:string,cursor?:ProjectTextCursor):Promise<ProjectTextPage>
  openFile(id:string,relative:string):Promise<void>
  scripts(id:string,relative?:string):Promise<{scripts:ProjectScript[];warnings:string[]}>
  openTerminal(id:string,relative?:string):Promise<void>
  saveEntry(id:string,entry:ProjectEntry,expected?:ProjectEntry):Promise<ProjectItem>
  removeEntry(id:string,entryId:string,expected:ProjectEntry):Promise<ProjectItem>
  list(): Promise<ProjectItem[]>; get(id: string): Promise<ProjectItem|null>
  createWeb(input: WebProjectInput): Promise<ProjectItem>
  bindLocal(id: string): Promise<ProjectItem | null>
  update(id: string, patch: ProjectPatch): Promise<ProjectItem>; remove(id: string): Promise<void>
  prepareImport(mode:'single'|'discover'|'file', droppedRoots?: string[]): Promise<ProjectImportPreview|null>
  confirmImport(token:string, items:Array<{index:number;name:string;category:string;source:ProjectSource;mergeInto?:number;existingId?:string}>): Promise<{imported:number;errors:string[];warnings?:string[]}>
  rescan(id:string): Promise<ProjectCandidate>; pickPath(directory:boolean):Promise<string|null>
  addEntry(id:string,directory:boolean):Promise<ProjectItem|null>; resources():Promise<Array<{id:string;name:string;path:string;kind:string}>>
  open(id:string,entryId?:string):Promise<void>; reveal(id:string):Promise<void>
  relocate(id:string):Promise<ProjectItem|null>
  onChanged(callback:()=>void):()=>void
}
export interface ProjectDirectoryCursor {offset:number;version:string}
export interface ProjectDirectoryPage {files:Array<{path:string;directory:boolean}>;total:number;next:ProjectDirectoryCursor|null}
export interface ProjectTextCursor {offset:number;line:number;version:string}
export interface ProjectTextPage {startLine:number;next:ProjectTextCursor|null;size:number;reachedStart:boolean;text:string}
export interface ProjectScript {name:string;command:string;runCommand:string|null;source:string;cwd:string}
export interface ProjectGitStatus {available:boolean;branch:string;changed:number;status:string;message:string;readAt:number;head:string;repoPath:string;candidates:string[];truncated:boolean}
export interface ProjectOverview { files:Array<{path:string;directory:boolean}>;totalFiles:number;directory:boolean;scripts:ProjectScript[];warnings:string[];git:ProjectGitStatus }
export interface ProjectPreferences { defaultSource:ProjectSource; defaultState:ProjectState; defaultTab?:typeof PROJECT_TABS[number] }
