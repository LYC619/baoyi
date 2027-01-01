import fs from 'node:fs'
import path from 'node:path'
import { app, dialog, shell, type BrowserWindow, type IpcMain } from 'electron'
import { getDb, vaultDir } from '../services/storage/database.ts'
import { getSettings } from '../services/storage/settings-store.ts'
import { tr } from '../services/system/language.ts'
import {
  createSampleExternalPlugin,
  importExternalPluginFromFile,
  listAllToolPlugins,
  pluginsDirectory,
  removeExternalPlugin,
  setPluginEnabled
} from '../services/plugins/registry.ts'
import { ToolPluginService } from '../services/plugins/runner.ts'
import {
  optBool,
  optRecord,
  optString,
  optStringArray,
  reqBool,
  reqEnum,
  reqId,
  reqRecord,
  reqString
} from './validate.ts'
import type { ToolPluginListResult, ToolPluginRunRequest } from '../../src/types/tool-plugin.ts'

export function registerPluginsIpc(
  getWindow: () => BrowserWindow | null,
  ipc: Pick<IpcMain, 'handle'>,
  send: (channel: string, payload: unknown) => void
): () => void {
  const service = new ToolPluginService({
    getDb,
    getVaultDir: vaultDir,
    getFfmpegConfig: () => String(getSettings(getDb()).ffmpeg_path || ''),
    getProtectedRoots: () => [app.getPath('userData'), vaultDir(), app.getAppPath(), path.dirname(app.getPath('exe'))],
    onProgress: (job) => send('plugins:progress', job),
    trashFile: (filePath) => shell.trashItem(filePath)
  })

  const buildList = (): ToolPluginListResult => ({
    plugins: listAllToolPlugins(getDb(), vaultDir()),
    env: service.getEnvironment()
  })

  ipc.handle('plugins:list', () => buildList())

  ipc.handle('plugins:toggle', (_event, rawId, rawEnabled) => {
    const id = reqId(rawId, 'id')
    const enabled = reqBool(rawEnabled, 'enabled')
    setPluginEnabled(getDb(), id, enabled)
    return buildList()
  })

  ipc.handle('plugins:import', async (_event, rawFilePath) => {
    let sourcePath = optString(rawFilePath, 'filePath', { max: 4096 })
    if (!sourcePath) {
      const win = getWindow()
      const res = await dialog.showOpenDialog(win ?? undefined as any, {
        title: tr('选择工具插件清单（plugin.json）'),
        properties: ['openFile'],
        filters: [{ name: tr('抱一插件清单'), extensions: ['json'] }]
      })
      if (res.canceled || !res.filePaths[0]) {
        return { imported: null, list: buildList() }
      }
      sourcePath = res.filePaths[0]
    }
    const imported = importExternalPluginFromFile(getDb(), vaultDir(), sourcePath)
    return { imported, list: buildList() }
  })

  ipc.handle('plugins:create-sample', () => {
    const { plugin, created } = createSampleExternalPlugin(getDb(), vaultDir())
    return { plugin, created, list: buildList() }
  })

  ipc.handle('plugins:remove', (_event, rawId) => {
    const id = reqId(rawId, 'id')
    removeExternalPlugin(getDb(), vaultDir(), id)
    return buildList()
  })

  ipc.handle('plugins:open-dir', async () => {
    const dir = pluginsDirectory(vaultDir())
    fs.mkdirSync(dir, { recursive: true })
    const err = await shell.openPath(dir)
    if (err) throw new Error(`打开插件目录失败：${err}`)
    return true
  })

  ipc.handle('plugins:pick-file', async (_event, rawOptions) => {
    const opts = optRecord(rawOptions, 'options') || {}
    const directory = optBool(opts.directory, 'directory') ?? false
    const title = optString(opts.title, 'title', { max: 120 }) || (directory ? tr('选择输出文件夹') : tr('选择本地文件'))
    const accept = optStringArray(opts.accept, 'accept', { max: 32, itemMax: 16 })
    const win = getWindow()
    const filters =
      !directory && accept?.length
        ? [
            {
              name: tr('支持的文件'),
              extensions: accept.map((ext) => ext.replace(/^\./, '')).filter(Boolean)
            },
            { name: tr('所有文件'), extensions: ['*'] }
          ]
        : undefined
    const res = await dialog.showOpenDialog(win ?? undefined as any, {
      title,
      properties: [directory ? 'openDirectory' : 'openFile'],
      ...(filters ? { filters } : {})
    })
    return res.canceled ? null : res.filePaths[0] ?? null
  })

  ipc.handle('plugins:run', (_event, rawReq) => {
    const rec = reqRecord(rawReq, 'request')
    const pluginId = reqId(rec.pluginId, 'pluginId')
    const inputPath = reqString(rec.inputPath, 'inputPath', { max: 4096, trim: true })
    const outputDir = optString(rec.outputDir, 'outputDir', { max: 4096, allowEmpty: true, trim: true })
    const rawParams = optRecord(rec.params, 'params') || {}
    const params: Record<string, string | number | boolean> = {}
    for (const [k, v] of Object.entries(rawParams)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        params[k] = v
      }
    }
    const req: ToolPluginRunRequest = {
      pluginId,
      inputPath,
      ...(outputDir ? { outputDir } : {}),
      params
    }
    const { job, done } = service.start(req)
    // 后台执行失败状态已通过 plugins:progress 实时回传给界面，这里消化未捕获拒绝
    done.catch(() => {})
    return { job }
  })

  ipc.handle('plugins:cancel', (_event, rawJobId) => {
    const jobId = reqId(rawJobId, 'jobId')
    return { cancelled: service.cancel(jobId) }
  })

  ipc.handle('plugins:jobs', () => service.listJobs())

  ipc.handle('plugins:undo-output', (_event, rawJobId) => {
    const jobId = reqId(rawJobId, 'jobId')
    return service.undoOutput(jobId)
  })

  ipc.handle('plugins:open-output', async (_event, rawJobId, rawMode) => {
    const jobId = reqId(rawJobId, 'jobId')
    const mode = reqEnum(rawMode, ['reveal', 'open'] as const, 'mode')
    const job = service.getJob(jobId)
    if (!job || !job.outputPath || job.outputRemoved || !fs.existsSync(job.outputPath)) {
      throw new Error('生成的文件已不存在，可能已被移动或移除')
    }
    if (mode === 'reveal') {
      shell.showItemInFolder(job.outputPath)
      return true
    }
    const err = await shell.openPath(job.outputPath)
    if (err) throw new Error(`打开文件失败：${err}`)
    return true
  })

  return () => service.shutdown()
}
