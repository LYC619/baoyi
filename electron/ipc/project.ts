import { tr } from '../services/system/language.ts'
import { dialog, shell, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { getDb } from '../services/storage/database.ts'
import { getSettings } from '../services/storage/settings-store.ts'
import { assertLibraryIdle } from './library-backup.ts'
import { HENTAI_CATEGORY } from '../kinds/video/taxonomy.ts'
import { restoreWindowFocus } from '../services/system/window-focus.ts'
import {
  ProjectLibrary,
  isProjectLaunchTrusted,
  projectAvailability,
  projectLaunchTrustHash,
  projectPreferences,
  recordProjectLaunchTrust
} from '../kinds/project/library.ts'
import { inspectProject, projectEntry, scanProjects } from '../kinds/project/scanner.ts'
import { assertProjectIdle, projectOperation } from '../kinds/project/activity.ts'
import { ProjectApplications } from '../kinds/project/applications.ts'
import { projectGitCache } from '../kinds/project/git-status.ts'
import { rebaseLibraryPaths } from '../kinds/project/paths.ts'
import {
  projectOverview,
  listProjectFilesPage,
  readProjectTextPage,
  resolveProjectFile,
  discoverProjectScripts
} from '../kinds/project/workspace.ts'
import { projectTerminalLaunch } from '../kinds/project/terminal.ts'
import type { ProjectCandidate, ProjectSource } from '../../src/types/project.ts'
import { optRecord, optString, optStringArray, reqId, reqRecord, reqString } from './validate.ts'

export function registerProjectIpc(getWindow: () => BrowserWindow | null, ipc: Pick<IpcMain, 'handle'>) {
  const library = () => new ProjectLibrary(getDb())
  let preview: { token: string; at: number; items: ProjectCandidate[] } | null = null
  const changed = () => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send('project:changed')
  }
  projectAvailability.onChanged = changed

  const confirmLaunch = async (p: string, args: unknown, cwd: unknown): Promise<boolean> => {
    const hash = projectLaunchTrustHash(p, args, cwd)
    if (isProjectLaunchTrusted(getDb(), hash)) return true
    const cleanCwd = typeof cwd === 'string' ? cwd.trim() : ''
    const detail = [
      p,
      ...(Array.isArray(args) && args.length ? [String(args.join(' '))] : []),
      ...(cleanCwd ? [`${tr('工作目录')}: ${cleanCwd}`] : [])
    ].join('\n')
    const options = {
      type: 'warning' as const,
      title: tr('运行外部程序'),
      message: tr('首次运行此程序（或入口已被修改），确认要启动吗？'),
      detail,
      buttons: [tr('取消'), tr('运行')],
      defaultId: 0,
      cancelId: 0
    }
    const win = getWindow()
    const result = win && !win.isDestroyed() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
    restoreWindowFocus(win)
    if (result.response !== 1) return false
    recordProjectLaunchTrust(getDb(), hash)
    return true
  }

  const pathsChanged = () => {
    changed()
    const win = getWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send('image:changed')
      win.webContents.send('video:library-changed', '')
    }
  }

  const handle = (name: string, action: (...args: any[]) => unknown) =>
    ipc.handle('project:' + name, (event: IpcMainInvokeEvent, ...args: any[]) => {
      const win = getWindow()
      if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
        throw new Error('只允许主窗口操作项目库')
      }
      return action(...args)
    })

  const pick = async (directory: boolean) => {
    const result = await dialog.showOpenDialog(getWindow()!, { properties: directory ? ['openDirectory'] : ['openFile'] })
    restoreWindowFocus(getWindow())
    return result.canceled ? null : result.filePaths[0] || null
  }
  handle('pick-path', (directory) => pick(!!directory))

  let gitDb = getDb()
  const cardGit = new Map<string, { root: string; git: import('../../src/types/project.ts').ProjectGitStatus }>()
  const checkGitDb = () => {
    if (gitDb !== getDb()) {
      gitDb = getDb()
      cardGit.clear()
      projectGitCache.clear()
    }
  }
  const gitOptions = (id: string, root: string, options: { repoPath?: string; refresh?: boolean } = {}) => {
    checkGitDb()
    if (options.repoPath !== undefined && typeof options.repoPath !== 'string') throw new Error('仓库相对目录无效')
    let selected = ''
    const repositoryJson = (getDb().prepare('SELECT value FROM settings WHERE key=?').get('project_repository:' + id) as { value: string })?.value || 'null'
    try {
      const saved = JSON.parse(repositoryJson)
      if (saved?.root === root) selected = saved.repoPath || ''
    } catch { /* 无效仓库偏好使用项目根目录。 */ }
    return { ...options, repoPath: options.repoPath ?? selected }
  }
  const rememberGit = (id: string, root: string, git: import('../../src/types/project.ts').ProjectGitStatus) => {
    cardGit.set(id, { root, git })
    if (git.available) {
      getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(
        'project_repository:' + id,
        JSON.stringify({ root, repoPath: git.repoPath })
      )
    }
    changed()
    return git
  }

  const projectRoot = (id: string) => {
    const item = library().get(id)
    if (!item) throw new Error('项目不存在')
    if (item.isWebOnly || !item.path) throw new Error('纯网页参考项目尚未绑定本地目录，请先绑定本地目录再操作')
    return item.path
  }
  const webOnlyGit = () => ({
    available: false,
    branch: '',
    changed: 0,
    status: '',
    message: '纯网页参考项目尚未绑定本地源码目录',
    readAt: Date.now(),
    head: '',
    repoPath: '',
    candidates: [],
    truncated: false
  })

  handle('list', () => {
    checkGitDb()
    return library().list().map((item) => ({
      ...item,
      git: !item.isWebOnly && cardGit.get(item.id)?.root === item.path ? cardGit.get(item.id)!.git : undefined
    }))
  })
  handle('get', (id) => library().get(reqId(id)))
  handle('create-web', (input) => {
    assertProjectIdle()
    const created = library().registerWeb(reqRecord(input, 'input') as any, projectPreferences(getDb()).defaultState)
    changed()
    return created
  })
  handle('bind-local', async (id) => {
    assertLibraryIdle()
    const safeId = reqId(id)
    const item = library().get(safeId)
    if (!item) throw new Error('项目不存在')
    if (!item.isWebOnly) throw new Error('此项目已绑定本地目录；如需更改位置请使用重新定位')
    const picked = await pick(true)
    if (!picked) return null
    return projectOperation(async () => {
      const stat = await fs.lstat(picked)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('请选择实际的本地项目文件夹')
      const scan = await inspectProject(picked)
      const updated = library().bindLocalPath(safeId, scan)
      changed()
      return updated
    })
  })
  handle('overview', async (id, options = {}) => {
    const safeId = reqId(id)
    const item = library().get(safeId)
    if (!item) throw new Error('项目不存在')
    if (item.isWebOnly || !item.path) {
      return { files: [], totalFiles: 0, directory: false, scripts: [], warnings: [], git: webOnlyGit() }
    }
    const result = await projectOverview(item.path, gitOptions(safeId, item.path, optRecord(options, 'options') ?? {}))
    rememberGit(safeId, item.path, result.git)
    return result
  })
  handle('git', async (id, options = {}) => {
    const safeId = reqId(id)
    const item = library().get(safeId)
    if (!item) throw new Error('项目不存在')
    if (item.isWebOnly || !item.path) return webOnlyGit()
    return rememberGit(safeId, item.path, await projectGitCache.read(item.path, gitOptions(safeId, item.path, optRecord(options, 'options') ?? {})))
  })
  handle('applications', () => new ProjectApplications(getDb()).list())
  handle('select-application', async (id) => {
    if (!['vscode', 'cursor'].includes(id)) throw new Error('未知应用')
    const answer = await dialog.showOpenDialog(getWindow()!, {
      title: tr('选择已安装的 ') + (id === 'vscode' ? 'VS Code' : 'Cursor'),
      properties: ['openFile'],
      filters: [{ name: tr('Windows 应用'), extensions: ['exe'] }]
    })
    restoreWindowFocus(getWindow())
    if (answer.canceled || !answer.filePaths[0]) return false
    await new ProjectApplications(getDb()).select(id, answer.filePaths[0])
    return true
  })
  handle('open-application', async (id, application) => {
    assertProjectIdle()
    const safeId = reqId(id)
    await new ProjectApplications(getDb()).open(reqString(application, 'application', { max: 64 }) as any, projectRoot(safeId))
    library().opened(safeId)
    changed()
  })
  handle('files', (id, relative = '', options = {}) =>
    listProjectFilesPage(projectRoot(reqId(id)), optString(relative, 'relative', { max: 2048 }) ?? '', optRecord(options, 'options') ?? {})
  )
  handle('read-file', (id, relative, cursor) =>
    readProjectTextPage(projectRoot(reqId(id)), reqString(relative, 'relative', { max: 2048 }), 1, optRecord(cursor, 'cursor') as any)
  )
  handle('scripts', (id, relative = '') =>
    discoverProjectScripts(projectRoot(reqId(id)), optString(relative, 'relative', { max: 2048 }) ?? '')
  )

  const openFile = async (target: string) => {
    if (/\.(bat|cmd|ps1|vbs|js|mjs|py|sh|lnk|exe|com|msi|scr)$/i.test(target)) {
      const answer = await dialog.showMessageBox(getWindow()!, {
        type: 'question',
        title: tr('打开项目文件'),
        message: tr('按系统关联打开此程序、脚本或快捷方式？'),
        detail: target,
        buttons: [tr('取消'), tr('打开')],
        defaultId: 0,
        cancelId: 0
      })
      restoreWindowFocus(getWindow())
      if (answer.response !== 1) return false
    }
    const error = await shell.openPath(target)
    if (error) throw new Error(error)
    return true
  }
  handle('open-file', async (id, relative) => {
    assertProjectIdle()
    const safeId = reqId(id)
    const target = await resolveProjectFile(projectRoot(safeId), reqString(relative, 'relative', { max: 2048 }))
    if (await openFile(target)) {
      library().opened(safeId)
      changed()
    }
  })
  handle('open-terminal', async (id, relative = '') => {
    assertProjectIdle()
    if (process.platform !== 'win32') throw new Error('当前仅支持 Windows PowerShell，请通过项目入口打开你的终端')
    const safeId = reqId(id)
    const target = await resolveProjectFile(projectRoot(safeId), optString(relative, 'relative', { max: 2048 }) ?? '')
    const cwd = (await fs.stat(target)).isDirectory() ? target : path.dirname(target)
    const launch = projectTerminalLaunch(cwd, process.env.SystemRoot || 'C:\\Windows')
    await new Promise<void>((resolve, reject) => {
      execFile(launch.executable, launch.args, { cwd, windowsHide: true, timeout: 10000, maxBuffer: 32 * 1024 }, (error) =>
        error ? reject(error) : resolve()
      )
    })
    library().opened(safeId)
    changed()
  })
  handle('preferences', (value) => {
    if (value) assertProjectIdle()
    return projectPreferences(getDb(), optRecord(value, 'value') as any)
  })
  handle('update', (id, patch) => {
    assertProjectIdle()
    const value = library().update(reqId(id), reqRecord(patch, 'patch') as any)
    changed()
    return value
  })
  handle('save-entry', (id, entry, expected) => {
    assertProjectIdle()
    const value = library().saveEntry(reqId(id), reqRecord(entry, 'entry') as any, optRecord(expected, 'expected') as any)
    changed()
    return value
  })
  handle('remove-entry', (id, entryId, expected) => {
    assertProjectIdle()
    const value = library().removeEntry(reqId(id), reqId(entryId, 'entryId'), reqRecord(expected, 'expected') as any)
    changed()
    return value
  })
  handle('remove', (id) => {
    assertProjectIdle()
    library().remove(reqId(id))
    changed()
  })

  const resourceSelect = `SELECT r.id,r.kind,r.path,COALESCE(NULLIF(r.name_zh,''),r.file_name) AS name FROM resource r
    WHERE r.kind!='project'
    AND NOT EXISTS(SELECT 1 FROM image_meta m JOIN image_groups g ON g.id=m.group_id WHERE m.resource_id=r.id AND g.hidden=1)
    AND NOT(r.kind='video' AND COALESCE(r.category,'')=? AND ?=1)`
  const availableResources = () =>
    getDb().prepare(resourceSelect + ' ORDER BY r.name_zh LIMIT 5000').all(HENTAI_CATEGORY, Number(getSettings(getDb()).hide_hentai))
  handle('resources', availableResources)

  handle('prepare-import', async (mode, droppedRoots?: string[]) => {
    if (!['single', 'discover', 'file'].includes(mode)) throw new Error('导入方式无效')
    assertProjectIdle()
    const provided = optStringArray(droppedRoots, 'droppedRoots', { max: 200 })
    let roots: string[]
    if (provided && provided.length > 0) {
      for (const p of provided) {
        if (!path.isAbsolute(p)) throw new Error('仅支持拖入本地项目文件或文件夹')
        await fs.lstat(p).catch(() => {
          throw new Error('未找到拖入的项目路径')
        })
      }
      roots = provided
    } else {
      const picked = await pick(mode !== 'file')
      if (!picked) return null
      roots = [picked]
    }
    return projectOperation(async () => {
      const items = []
      for (const r of roots) {
        items.push(...(await scanProjects(r, mode === 'discover' ? 'discover' : 'single')))
      }
      const rootLabel = roots.length === 1 ? roots[0] : `${roots[0]} 等 ${roots.length} 个位置`
      preview = { token: randomUUID(), at: Date.now(), items }
      return { token: preview.token, root: rootLabel, items }
    })
  })

  handle('confirm-import', async (token: string, selected: Array<{ index: number; name: string; category: string; source: ProjectSource; mergeInto?: number; existingId?: string }>) => {
    assertProjectIdle()
    if (!preview || preview.token !== token || Date.now() - preview.at > 30 * 60_000) throw new Error('导入预览已失效，请重新扫描')
    if (
      !Array.isArray(selected) ||
      !selected.length ||
      selected.length > 200 ||
      selected.some((s) => !s || typeof s !== 'object') ||
      new Set(selected.map((s) => s.index)).size !== selected.length ||
      selected.some((s) => !Number.isInteger(s.index) || !preview!.items[s.index])
    ) {
      throw new Error('选择的项目无效')
    }
    if (
      selected.some(
        (s) =>
          typeof s.name !== 'string' ||
          typeof s.category !== 'string' ||
          (s.existingId !== undefined && typeof s.existingId !== 'string') ||
          (s.mergeInto !== undefined &&
            (!Number.isInteger(s.mergeInto) ||
              s.mergeInto === s.index ||
              !selected.some((target) => target.index === s.mergeInto && target.mergeInto === undefined)))
      )
    ) {
      throw new Error('候选名称或合并目标无效，请重新选择')
    }
    return projectOperation(async () => {
      const current = preview!
      preview = null
      let imported = 0
      const errors: string[] = []
      const warnings: string[] = []
      for (const item of selected.filter((s) => s.mergeInto === undefined)) {
        try {
          const scan = { ...current.items[item.index], name: item.name, category: item.category, source: item.source }
          const associated = selected.filter((s) => s.mergeInto === item.index)
          scan.entries = [...scan.entries, ...associated.flatMap((s) => current.items[s.index].entries)].filter(
            (e, i, a) => a.findIndex((x) => x.path === e.path && x.type === e.type) === i
          )
          if (item.existingId) {
            const existing = library().get(item.existingId)
            if (!existing) throw new Error('关联目标项目不存在')
            const entries = [...existing.entries, ...scan.entries].filter(
              (e, i, a) => a.findIndex((x) => x.path.toLowerCase() === e.path.toLowerCase() && x.type === e.type) === i
            )
            library().update(existing.id, { entries })
          } else {
            library().register(scan, projectPreferences(getDb()).defaultState)
          }
          imported++
        } catch (error) {
          errors.push(`${item.name}：${(error as Error).message}`)
        }
      }
      for (const item of selected.filter((s) => s.mergeInto !== undefined)) {
        if (!selected.some((s) => s.index === item.mergeInto && s.mergeInto === undefined)) {
          errors.push(`${item.name}：合并目标未选中`)
        }
      }
      changed()
      return { imported, errors, warnings }
    })
  })

  handle('rescan', (id) =>
    projectOperation(async () => {
      const root = projectRoot(reqId(id))
      return inspectProject(root)
    })
  )
  handle('add-entry', async (id, directory) => {
    assertProjectIdle()
    const safeId = reqId(id)
    const file = await pick(!!directory)
    if (!file) return null
    const item = library().get(safeId)
    if (!item) throw new Error('项目不存在')
    const updated = library().update(safeId, { entries: [...item.entries, projectEntry(file)] })
    changed()
    return updated
  })
  handle('open', async (id: string, entryId?: string) => {
    assertProjectIdle()
    const safeId = reqId(id)
    const item = library().get(safeId)
    if (!item) throw new Error('项目不存在')
    const entry = item.entries.find((e) => e.id === (entryId || item.defaultEntryId))
    if (!entry) {
      if (!entryId && item.repoUrl) {
        await shell.openExternal(item.repoUrl)
        library().opened(safeId)
        changed()
        return
      }
      throw new Error('请先设置打开入口')
    }
    if (entry.resourceId) {
      const linked = getDb().prepare(resourceSelect + ' AND r.id=?').get(HENTAI_CATEGORY, Number(getSettings(getDb()).hide_hentai), entry.resourceId) as { path: string } | undefined
      if (!linked) throw new Error('关联资源已移除或隐藏，请重新选择入口')
      entry.path = linked.path
    }
    if (entry.type === 'url') await shell.openExternal(entry.path)
    else {
      await fs.access(entry.path)
      if (entry.type === 'obsidian') await shell.openExternal('obsidian://open?path=' + encodeURIComponent(entry.path))
      else if (entry.type === 'command') {
        if (!/\.exe$/i.test(entry.path)) throw new Error('外部工具请选择 EXE 程序；脚本可使用文件入口')
        if (!(await confirmLaunch(entry.path, entry.args, entry.cwd))) return
        const root = await fs.stat(item.path).catch((cause) => {
          if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') return null
          throw cause
        })
        await new Promise<void>((resolve, reject) => {
          const child = spawn(entry.path, entry.args, {
            cwd: entry.cwd || (root?.isDirectory() ? item.path : path.dirname(item.path)),
            shell: false,
            detached: true,
            stdio: 'ignore',
            windowsHide: true
          })
          child.once('error', reject)
          child.once('spawn', () => {
            child.unref()
            resolve()
          })
        })
      } else {
        if (/\.(bat|cmd|ps1|vbs|js|mjs|py|sh|lnk)$/i.test(entry.path)) {
          const result = await dialog.showMessageBox(getWindow()!, {
            type: 'question',
            title: tr('打开项目脚本'),
            message: tr('按系统关联打开此脚本或快捷方式？'),
            detail: entry.path,
            buttons: [tr('取消'), tr('打开')],
            defaultId: 0,
            cancelId: 0
          })
          if (result.response !== 1) return
        } else if (/\.(exe|com|scr|msi)$/i.test(entry.path) && !(await confirmLaunch(entry.path, [], ''))) return
        const error = await shell.openPath(entry.path)
        if (error) throw new Error(error)
      }
    }
    library().opened(safeId)
    changed()
  })
  handle('reveal', async (id: string) => {
    const root = projectRoot(reqId(id))
    await fs.access(root).catch(() => {
      throw new Error('未找到项目位置，请确认所在磁盘已连接或重新定位项目')
    })
    shell.showItemInFolder(root)
  })
  handle('relocate', async (id: string) => {
    assertLibraryIdle()
    const safeId = reqId(id)
    const item = library().get(safeId)
    if (!item) throw new Error('项目不存在')
    if (item.isWebOnly || !item.path) throw new Error('纯网页参考项目请直接绑定本地目录')
    const oldExists = await fs.lstat(item.path).catch((cause) => {
      if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') return null
      throw cause
    })
    if (oldExists) throw new Error('原位置仍存在，无需重新定位；如需移动目录，请在文件资源管理器移动后再重新定位')
    const kind = await dialog.showMessageBox(getWindow()!, {
      type: 'question',
      title: tr('重新定位项目'),
      message: tr('项目的新主位置是文件夹还是文件？'),
      detail: item.path,
      buttons: [tr('文件夹'), tr('文件'), tr('取消')],
      defaultId: 0,
      cancelId: 2,
      noLink: true
    })
    restoreWindowFocus(getWindow())
    if (kind.response === 2) return null
    const target = await pick(kind.response === 0)
    if (!target) return null
    return projectOperation(async () => {
      const current = library().get(safeId)
      if (!current || current.path !== item.path || (await fs.lstat(item.path).catch((cause) => {
        if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') return null
        throw cause
      }))) {
        throw new Error('项目位置已变化，请重新操作')
      }
      const stat = await fs.lstat(target)
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error('请选择实际项目文件或目录')
      getDb().exec('SAVEPOINT project_relocate')
      try {
        rebaseLibraryPaths(getDb(), item.path, target)
        getDb().prepare('UPDATE resource SET file_name=?,source_dir=?,updated_at=? WHERE id=?').run(path.basename(target), path.dirname(target), Date.now(), safeId)
        getDb().exec('RELEASE project_relocate')
      } catch (error) {
        getDb().exec('ROLLBACK TO project_relocate; RELEASE project_relocate')
        throw error
      }
      pathsChanged()
      return library().get(safeId)
    })
  })

  return { stop: async () => {} }
}
