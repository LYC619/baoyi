import { tr } from '../services/system/language.ts'
import { app, clipboard, dialog, shell, type BrowserWindow, type IpcMain } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import Database from 'better-sqlite3'
import { getDb } from '../services/storage/database.ts'
import { getSettings, patchSettings } from '../services/storage/settings-store.ts'
import { openWithPlayer } from '../kinds/video/service.ts'
import { recordVideoWatchHistory } from '../kinds/video/watch-history.ts'
import { libraryRestoreInProgress } from './library-backup.ts'
import { VideoPreviewService } from '../kinds/video/preview.ts'
import { VideoFrameCache } from '../kinds/video/frame-cache.ts'
import { openFrameIndex } from '../kinds/video/frame-index.ts'
import { removeProfileEntry } from '../services/storage/reset-files.ts'
import { optBool, optId, optString, reqId, reqString } from './validate.ts'

let service: VideoPreviewService | undefined
let frames: VideoFrameCache | undefined, frameDb: Database.Database | undefined, closing = Promise.resolve()
let frameGeneration = 0
let closed: (reason:'privacy'|'reset'|'shutdown') => void = () => {}

export function closeVideoPreview(discard = false, reason:'privacy'|'reset'|'shutdown' = discard ? 'reset' : 'shutdown') {
  frameGeneration++; service?.close(); closed(reason)
  const previous = frames, db = frameDb; frames = undefined; frameDb = undefined
  const cleanup = async () => {
    try { await previous?.close() } finally { db?.close() }
    if (discard) await removeProfileEntry(app.getPath('userData'), 'cache/video-frames')
  }
  closing = closing.then(cleanup, cleanup); return closing
}

export const videoPreviewResponse = (request: Request) => service?.response(request) ?? Promise.resolve(new Response(null, { status: 404 }))

export async function videoFrameResponse(request: Request) {
  try {
    if (request.method !== 'GET') return new Response(null, { status: 405 })
    const bytes = await frames?.readImage(new URL(request.url).pathname.slice(1))
    if (!bytes) return new Response(null, { status: 404 })
    return new Response(bytes, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } })
  } catch { return new Response(null, { status: 404 }) }
}

export function registerVideoPreviewIpc(getWindow: () => BrowserWindow | null, ipc: Pick<IpcMain, 'handle'>) {
  closed = reason => { const win = getWindow(); if (win && !win.isDestroyed()) win.webContents.send('video-preview:closed',reason) }
  service = new VideoPreviewService({ db: getDb, hidden: () => getSettings(getDb()).hide_hentai, blocked: libraryRestoreInProgress })
  const frameService = async () => {
    const generation = frameGeneration
    await closing; if (libraryRestoreInProgress()) throw new Error('资料库正在恢复')
    if (generation !== frameGeneration) throw new Error('预览范围已变化，请重新打开')
    if (!frames) {
      const root = path.join(app.getPath('userData'), 'cache', 'video-frames'); await fs.mkdir(root, { recursive: true })
      if (generation !== frameGeneration || libraryRestoreInProgress()) throw new Error('预览范围已变化，请重新打开')
      if (frames) return frames
      const db = openFrameIndex(root, file => new Database(file)); frameDb = db
      const resolveWorkFramesDir = (videoFile: string): string | null => {
        try {
          const resolved = path.resolve(videoFile)
          const lower = resolved.toLowerCase()
          const d = getDb()
          const s = getSettings(d)
          const protectedRoots = new Set(
            [...(s.video_scan_dirs || []), s.video_organize_root || '', s.video_download_root || '', s.music_download_root || '']
              .filter(Boolean)
              .map(r => path.resolve(r).toLowerCase())
          )
          const isExclusiveDir = (base: string, ownerId: string): boolean => {
            const baseLow = base.toLowerCase()
            if (protectedRoots.has(baseLow) || baseLow === path.parse(base).root.toLowerCase()) return false
            const otherDir = d.prepare('SELECT resource_id, directory_path FROM video_directories WHERE resource_id != ?').all(ownerId) as Array<{ resource_id: string; directory_path: string }>
            if (otherDir.some(r => path.resolve(r.directory_path).toLowerCase() === baseLow)) return false
            return true
          }
          // 按目录深度从长到短匹配，优先命中内层受管作品目录，且延迟到实际写入帧时再建 .baoyi
          const dirs = (d.prepare('SELECT resource_id, directory_path FROM video_directories').all() as Array<{ resource_id: string; directory_path: string }>)
            .map(row => ({ id: row.resource_id, base: path.resolve(row.directory_path) }))
            .sort((a, b) => b.base.length - a.base.length)
          for (const row of dirs) {
            const baseLow = row.base.toLowerCase()
            if (lower.startsWith(baseLow.endsWith(path.sep) ? baseLow : baseLow + path.sep) && isExclusiveDir(row.base, row.id)) {
              return path.join(row.base, '.baoyi', 'frames')
            }
          }
          const resDirs = (d.prepare("SELECT id, path FROM resource WHERE kind = 'video' AND is_archived = 0").all() as Array<{ id: string; path: string }>)
            .filter(row => row.path && !row.path.startsWith('remote://'))
            .map(row => ({ id: row.id, base: path.resolve(row.path) }))
            .sort((a, b) => b.base.length - a.base.length)
          for (const row of resDirs) {
            const baseLow = row.base.toLowerCase()
            if (lower.startsWith(baseLow.endsWith(path.sep) ? baseLow : baseLow + path.sep) && isExclusiveDir(row.base, row.id)) {
              return path.join(row.base, '.baoyi', 'frames')
            }
          }
        } catch { /* fallback to default cache root */ }
        return null
      }
      frames = new VideoFrameCache({ db, root, storageDir: resolveWorkFramesDir, file: token => service!.file(token), ffmpeg: () => ({ file: getSettings(getDb()).ffmpeg_path || '', roots: getSettings(getDb()).software_scan_dirs }), changed: state => { const win = getWindow(); if (win && !win.isDestroyed()) win.webContents.send('video-preview:frames', state) } })
    }
    return frames
  }
  const handle = (name: string, action: (...args: any[]) => unknown) => ipc.handle('video-preview:' + name, (event, ...args) => {
    const win = getWindow(); if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('只允许主窗口使用视频试看')
    return action(...args)
  })
  handle('choices', (id, episodeId) => service!.choices(reqId(id), optId(episodeId, 'episodeId')))
  handle('open', async (id, key, recordHistory) => {
    const safeId = reqId(id)
    const session = await service!.open(safeId, optString(key, 'key', { max: 512 }) ?? '')
    if (optBool(recordHistory, 'recordHistory') === true) {
      try {
        recordVideoWatchHistory(getDb(), {
          entryKind: 'library',
          resourceId: safeId,
          episodeId: session.asset.episodeId || undefined,
          durationSec: session.asset.duration || undefined
        })
      } catch { /* best-effort */ }
    }
    return session
  })
  handle('release', token => service!.release(reqString(token, 'token', { max: 256 })))
  handle('frames', async (token, retry) => (await frameService()).subscribe(reqString(token, 'token', { max: 256 }), optBool(retry, 'retry') === true))
  handle('release-frames', id => frames?.unsubscribe(reqId(id)))
  handle('frame-cache', async () => (await frameService()).stats())
  handle('clear-frames', async () => { await (await frameService()).clear() })
  handle('copy', async token => clipboard.writeText(await service!.file(reqString(token, 'token', { max: 256 }))))
  handle('reveal', async token => shell.showItemInFolder(await service!.file(reqString(token, 'token', { max: 256 }))))
  handle('pick-player', async () => {
    const result = await dialog.showOpenDialog(getWindow()!, { title: tr("选择本地视频播放器（如 PotPlayer、VLC、mpv）"), properties: ['openFile'], filters: [{ name: tr("播放器程序"), extensions: ['exe'] }] })
    if (result.canceled || !result.filePaths[0]) return null
    const file = result.filePaths[0]
    if (!/\.exe$/i.test(file) || !(await fs.stat(file)).isFile()) throw new Error('请选择有效的播放器 .exe 程序')
    patchSettings(getDb(), { video_player_path: file })
    getDb().prepare("DELETE FROM settings WHERE key='_video_preview_player'").run()
    return file
  })
  handle('external', async (token, custom) => {
    const file = await service!.file(reqString(token, 'token', { max: 256 })), useCustom = optBool(custom, 'custom') === true
    const error = await openWithPlayer(file, !useCustom)
    if (error) throw new Error('播放器打开失败；可使用“在文件夹中显示”定位文件')
  })
}
