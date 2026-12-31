import { tr } from '../services/system/language.ts'
import fs from 'node:fs/promises'
import { app, dialog, shell, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { existsSync, statSync } from 'node:fs'
import { getDb, vaultDir } from '../services/storage/database.ts'
import { getSettings } from '../services/storage/settings-store.ts'
import { imageCollections, saveImageCollection, removeImageCollection } from '../kinds/image/collections.ts'
import {
  assertImageFilesIdle,
  assertNoActiveDownload,
  imageFileTarget,
  planImageMove,
  moveImageItems,
  previewImageRemoval,
  removeImageFiles,
  removeImageItemsBatch,
  rememberedImageDirectory
} from '../kinds/image/management.ts'
import { resolveImagePageFile } from '../kinds/image/files.ts'
import { clearImageThumbnailCache, setImageThumbCacheDir } from '../kinds/image/protocol.ts'
import { ImageLibrary } from '../kinds/image/library.ts'
import { imageTagCounts, removeImageTagsBatch, renameImageTag } from '../kinds/image/tags.ts'
import { IMAGE_TYPE_FOLDER, validateDownloadRoot, validatePlannedDirectory } from '../kinds/image/download-target.ts'
import { isArchive, scanImageImport } from '../kinds/image/scanner.ts'
import { imageOperation } from '../kinds/image/activity.ts'
import { auditImage, imagePageInfo } from '../kinds/image/integrity.ts'
import { ImageReaderState } from '../kinds/image/reader-state.ts'
import { restoreWindowFocus } from '../services/system/window-focus.ts'
import { libraryRestoreInProgress } from './library-backup.ts'
import type { ImageImportPreview, ImagePreferences, ImageType, ScannedImage } from '../../src/types/image.ts'
import { optBool, optEnum, optId, optNumber, optRecord, optString, optStringArray, reqArray, reqBool, reqEnum, reqId, reqNumber, reqRecord, reqString, reqStringArray } from './validate.ts'

const REMOVAL_PREVIEW_TTL_MS = 10 * 60 * 1000

export function registerImageIpc(getWindow: () => BrowserWindow | null, ipc: Pick<IpcMain, 'handle'>): void {
  setImageThumbCacheDir(path.join(app.getPath('userData'), 'cache', 'image-thumbs'))
  const library = () => new ImageLibrary(getDb())
  const reader = () => new ImageReaderState(getDb())
  let preview: { token: string; at: number; items: ScannedImage[] } | null = null
  const removalPreviews = new Map<string, { at: number; ids: string[]; targets: Map<string, string> }>()
  const pruneRemovalPreviews = () => {
    const now = Date.now()
    for (const [k, v] of removalPreviews) {
      if (now - v.at > REMOVAL_PREVIEW_TTL_MS) removalPreviews.delete(k)
    }
  }
  const changed = () => { const win = getWindow(); if (win && !win.isDestroyed()) win.webContents.send('image:changed') }
  const focusBack = () => restoreWindowFocus(getWindow())
  const main = (event: IpcMainInvokeEvent) => {
    const win = getWindow()
    if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('只允许主窗口操作图片库')
  }
  const handle = (name: string, action: (...args: any[]) => unknown) => ipc.handle('image:' + name, (event, ...args) => { main(event); return action(...args) })
  handle('list', query => library().list(optRecord(query, 'query') as any))
  handle('get', id => library().get(reqId(id)))
  handle('gallery', (ids, offset, limit, sort) => library().gallery(reqStringArray(ids, 'ids', { max: 5000 }), optNumber(offset, 'offset', { min: 0, integer: true }), optNumber(limit, 'limit', { min: 1, max: 5000, integer: true }), optString(sort, 'sort', { max: 32 })))
  handle('reveal', async (id: string) => {
    id = reqId(id)
    const item = library().get(id)
    if (!item?.path || !existsSync(item.path)) return false
    try { if (!isArchive(item.path) && statSync(item.path).isDirectory()) { if (await shell.openPath(item.path)) return false } else shell.showItemInFolder(item.path) }
    catch { return false }
    focusBack()
    return true
  })
  handle('reveal-page', async (pageId: string) => {
    pageId = reqId(pageId, 'pageId')
    const resolved = await resolveImagePageFile(getDb(), pageId, false)
    if (!existsSync(resolved.file)) throw new Error('图片文件不存在或已移动，请先重新定位相册')
    shell.showItemInFolder(resolved.file)
    focusBack()
    return true
  })
  handle('page-path', async (pageId: string) => {
    pageId = reqId(pageId, 'pageId')
    const resolved = await resolveImagePageFile(getDb(), pageId, false)
    return resolved.file
  })
  handle('page-info', id => imageOperation(() => imagePageInfo(getDb(), reqId(id))))
  handle('audit', id => imageOperation(() => auditImage(getDb(), reqId(id))))
  handle('pages', (id, chapter) => library().pages(reqId(id), optString(chapter, 'chapter', { max: 256 })).map(({ id, resourceId, chapterId, ordinal, size, missing }) => ({ id, resourceId, chapterId, ordinal, size, missing })))
  handle('save-chapter', (id, chapterId, title, move) => { library().saveChapter(reqId(id), reqId(chapterId, 'chapterId'), reqString(title, 'title', { max: 300 }), reqNumber(move, 'move', { integer: true, min: -10000, max: 10000 })); changed() })
  handle('groups', () => library().groups())
  handle('tag-counts', () => imageTagCounts(getDb(), Boolean(getSettings(getDb()).hide_hentai)))
  handle('rename-tag', (from: string, to: string | null, type?: ImageType) => {
    if (libraryRestoreInProgress()) throw new Error('资料库正在恢复，请稍后再试')
    const safeType = optEnum(type, ['photo', 'comic', 'misc'] as const, 'type')
    const count = renameImageTag(getDb(), reqString(from, 'from', { max: 200 }), to === null ? null : reqString(to, 'to', { max: 200 }), {
      type: safeType,
      excludeHidden: Boolean(safeType) || Boolean(getSettings(getDb()).hide_hentai)
    })
    if (count > 0) changed()
    return count
  })
  handle('remove-tags-batch', (names: string[], type?: ImageType) => {
    if (libraryRestoreInProgress()) throw new Error('资料库正在恢复，请稍后再试')
    const safeNames = reqStringArray(names, 'names', { min: 1, max: 5000, itemMax: 200 })
    const safeType = optEnum(type, ['photo', 'comic', 'misc'] as const, 'type')
    const result = removeImageTagsBatch(getDb(), safeNames, {
      type: safeType,
      excludeHidden: Boolean(safeType) || Boolean(getSettings(getDb()).hide_hentai)
    })
    if (result.affectedWorks > 0) changed()
    return result
  })
  handle('pick-root', async (type: ImageType | 'all') => {
    const safeType = reqEnum(type, ['all', 'photo', 'comic', 'misc'] as const, 'type')
    const s = getSettings(getDb())
    const current = safeType === 'all' ? s.image_library_root : safeType === 'comic' ? s.image_comic_root : safeType === 'misc' ? s.image_misc_root : s.image_photo_root
    const rootLabel = safeType === 'all' ? '图库总根目录' : safeType === 'comic' ? '漫画库根目录' : safeType === 'misc' ? '杂图库根目录' : '照片库根目录'
    const dialogTitle = safeType === 'all'
      ? tr('选择图库总根目录')
      : tr('选择{p0}根目录', { p0: safeType === 'comic' ? tr('漫画库') : safeType === 'misc' ? tr('杂图库') : tr('照片库') })
    const result = await dialog.showOpenDialog(getWindow()!, {
      title: dialogTitle,
      defaultPath: current || s.image_library_root || undefined,
      properties: ['openDirectory', 'createDirectory']
    })
    focusBack()
    if (result.canceled || !result.filePaths[0]) return null
    return validateDownloadRoot(result.filePaths[0], [app.getPath('userData'), vaultDir()], rootLabel, true)
  })
  handle('update', (id, patch) => { const item = library().update(reqId(id), reqRecord(patch, 'patch') as any); changed(); return item })
  handle('bulk-update', (ids, patch) => { const count = library().bulkUpdate(reqStringArray(ids, 'ids', { min: 1, max: 5000 }), reqRecord(patch, 'patch') as any); changed(); return count })
  const safePath = (name: Parameters<typeof app.getPath>[0]) => { try { return app.getPath(name) } catch { return '' } }
  const protectedPaths = () => {
    const s = getSettings(getDb())
    const libraryRoot = (s.image_library_root || '').trim()
    const docDirRow = getDb().prepare("SELECT value FROM settings WHERE key = 'document_data_dir'").get() as { value?: string } | undefined
    let docDataDir = ''
    if (docDirRow?.value) {
      try { const parsed = JSON.parse(docDirRow.value); if (typeof parsed === 'string') docDataDir = parsed } catch { /* ignore */ }
    }
    return [
      safePath('home'),
      safePath('userData'),
      vaultDir(),
      safePath('desktop'),
      safePath('downloads'),
      safePath('documents'),
      safePath('pictures'),
      safePath('videos'),
      safePath('music'),
      app.getAppPath(),
      path.dirname(safePath('exe') || ''),
      s.organize_root,
      s.game_organize_root,
      s.save_backup_root,
      s.video_organize_root,
      s.video_download_root,
      s.music_download_root,
      libraryRoot,
      ...(libraryRoot
        ? [
            path.join(libraryRoot, IMAGE_TYPE_FOLDER.photo),
            path.join(libraryRoot, IMAGE_TYPE_FOLDER.misc),
            path.join(libraryRoot, IMAGE_TYPE_FOLDER.comic)
          ]
        : []),
      s.image_photo_root,
      s.image_misc_root,
      s.image_comic_root,
      docDataDir,
      ...s.software_scan_dirs,
      ...s.game_scan_dirs,
      ...s.video_scan_dirs
    ].filter((v): v is string => typeof v === 'string' && Boolean(v))
  }
  handle('collections', () => imageCollections(getDb()))
  handle('save-collection', (name, members, id) => { const result = saveImageCollection(getDb(), reqString(name, 'name', { max: 200 }), reqStringArray(members, 'members', { max: 5000 }), optId(id)); changed(); return result })
  handle('remove-collection', id => { removeImageCollection(getDb(), reqId(id)); changed() })
  handle('move', async (ids: string[], byCategory = false, chooseTarget = false) => {
    if (Array.isArray(ids) && ids.length === 0) throw new Error('请选择需要整理的作品')
    ids = reqStringArray(ids, 'ids', { min: 1, max: 5000 })
    byCategory = optBool(byCategory, 'byCategory') ?? false
    chooseTarget = optBool(chooseTarget, 'chooseTarget') ?? false
    const s = getSettings(getDb())
    const configuredRoots: Partial<Record<ImageType, string>> = {
      photo: s.image_photo_root || '',
      misc: s.image_misc_root || '',
      comic: s.image_comic_root || ''
    }
    const libraryRoot = (s.image_library_root || '').trim()
    const internalProtectedDirs = [app.getPath('userData'), vaultDir()]
    let needsPicker = chooseTarget || !byCategory
    if (!needsPicker) {
      let libraryRootChecked = false
      const checkedTypes = new Set<ImageType>()
      for (const id of ids) {
        const item = library().get(id)
        if (!item) { needsPicker = true; break }
        const cfg = configuredRoots[item.type]?.trim()
        if (cfg) {
          if (!checkedTypes.has(item.type)) {
            await validateDownloadRoot(cfg, internalProtectedDirs, '图库根目录')
            checkedTypes.add(item.type)
          }
          continue
        }
        if (libraryRoot) {
          if (!libraryRootChecked) {
            await validateDownloadRoot(libraryRoot, internalProtectedDirs, '图库总根目录')
            libraryRootChecked = true
          }
          continue
        }
        const remembered = rememberedImageDirectory(getDb(), item.groupId || null)
        if (!remembered) { needsPicker = true; break }
        await validatePlannedDirectory(remembered, internalProtectedDirs, '分类存放目录')
      }
    }
    let root = ''
    if (needsPicker) {
      const selected = await dialog.showOpenDialog(getWindow()!, { title: tr("选择整理目标目录"), properties: ['openDirectory', 'createDirectory'] })
      focusBack()
      if (selected.canceled || !selected.filePaths[0]) return null
      root = selected.filePaths[0]
    }
    return imageOperation(async () => {
      const plan = await planImageMove(getDb(), ids, root, byCategory, protectedPaths(), configuredRoots, internalProtectedDirs, libraryRoot)
      if (!plan.length) return { moved: 0, paths: [], warnings: [] }
      const confirmed = await dialog.showMessageBox(getWindow()!, { type: 'question', title: tr("确认整理和移动"), message: byCategory ? tr('移动 {p0} 个作品目录，按分类存放', { p0: plan.length }) : tr('移动 {p0} 个作品目录', { p0: plan.length }), detail: plan.slice(0, 30).map(row => row.source + '\n→ ' + row.destination).join('\n\n') + (plan.length > 30 ? tr("\n另有 {p0} 项", { p0: (plan.length - 30) }) : '') + tr("\n\n保留全部内容、分类、合集及阅读进度；同名目录不会覆盖。"), buttons: [tr("取消"), tr("确认移动")], defaultId: 0, cancelId: 0 })
      focusBack()
      if (confirmed.response !== 1) return null
      const result = await moveImageItems(getDb(), plan, file => shell.trashItem(file), protectedPaths()); changed(); return result
    })
  })
  handle('remove-preview', async (ids: string[]) => {
    ids = reqStringArray(ids, 'ids', { min: 1, max: 5000 })
    pruneRemovalPreviews()
    const result = await previewImageRemoval(getDb(), ids, protectedPaths())
    const token = randomUUID()
    removalPreviews.set(token, { at: Date.now(), ids: result.items.map(i => i.id), targets: result.resolvedTargets })
    while (removalPreviews.size > 32) {
      const oldest = removalPreviews.keys().next().value
      if (!oldest) break
      removalPreviews.delete(oldest)
    }
    return { token, items: result.items, canDeleteAnyFiles: result.canDeleteAnyFiles }
  })
  handle('remove-batch', async (token: string, deleteFiles = false) => {
    token = reqString(token, 'token', { max: 256 })
    deleteFiles = optBool(deleteFiles, 'deleteFiles') ?? false
    pruneRemovalPreviews()
    const snapshot = removalPreviews.get(token)
    if (!snapshot) throw new Error('删除预览已过期，请关闭弹窗后重新操作')
    removalPreviews.delete(token)
    const result = await imageOperation(() =>
      removeImageItemsBatch(getDb(), snapshot.ids, deleteFiles, file => shell.trashItem(file), protectedPaths(), deleteFiles ? snapshot.targets : undefined)
    )
    if (result.removed > 0) changed()
    return result
  })
  handle('remove', async (id: string, deleteFiles = false) => {
    id = reqId(id); deleteFiles = optBool(deleteFiles, 'deleteFiles') ?? false
    assertImageFilesIdle(id)
    if (deleteFiles) {
      const target = await imageFileTarget(getDb(), id, protectedPaths())
      const confirmed = await dialog.showMessageBox(getWindow()!, { type: 'warning', title: tr("删除原文件及全部内容"), message: tr("将此作品的原文件夹及全部内容送入回收站？"), detail: target + tr("\n\n包含图片、附带文件和子文件夹；同时移除库中记录。"), buttons: [tr("取消"), tr("删除原文件")], defaultId: 0, cancelId: 0 })
      focusBack()
      if (confirmed.response !== 1) return false
      await imageOperation(() => removeImageFiles(getDb(), id, file => shell.trashItem(file), protectedPaths(), target))
    } else {
      await imageOperation(async () => {
        assertNoActiveDownload(getDb(), id)
        library().remove(id)
      })
    }
    changed(); return true
  })
  handle('save-group', async group => {
    const patch = reqRecord(group, 'group') as any
    if (typeof patch.directory === 'string' && patch.directory.trim()) {
      patch.directory = await validatePlannedDirectory(patch.directory.trim(), [app.getPath('userData'), vaultDir()], '分类存放目录')
    }
    const result = library().saveGroup(patch)
    if (result.hidden) void clearImageThumbnailCache()
    changed()
    return result
  })
  handle('remove-group', id => { library().removeGroup(reqId(id)); changed() })
  handle('progress', (id, pageId, offset) => library().saveProgress(reqId(id), reqId(pageId, 'pageId'), reqNumber(offset, 'offset', { min: 0 })))
  handle('preferences', (value?: ImagePreferences) => reader().preferences(optRecord(value, 'value') as ImagePreferences | undefined))
  handle('reader-preferences', (id: string, value?: ImagePreferences | null) => reader().forWork(reqId(id), value === null ? null : optRecord(value, 'value') as ImagePreferences | undefined))
  handle('bookmarks', (id: string) => reader().bookmarks(reqId(id)))
  handle('save-bookmark', (id: string, pageId: string, offset: number, label?: string) => reader().saveBookmark(reqId(id), reqId(pageId, 'pageId'), reqNumber(offset, 'offset', { min: 0 }), optString(label, 'label', { max: 200 })))
  handle('remove-bookmark', (id: string, bookmarkId: string) => reader().removeBookmark(reqId(id), reqId(bookmarkId, 'bookmarkId')))
  handle('prepare-import', async (type: ImageType, multiple: boolean, archive: boolean, droppedPaths?: string[]): Promise<ImageImportPreview | null> => {
    type = reqEnum(type, ['photo', 'comic', 'misc'] as const, 'type'); multiple = reqBool(multiple, 'multiple'); archive = reqBool(archive, 'archive')
    const provided = optStringArray(droppedPaths, 'droppedPaths', { max: 500 })
    let targets: string[]
    if (provided && provided.length > 0) {
      for (const p of provided) {
        if (!path.isAbsolute(p)) throw new Error('仅支持拖入本地文件夹或归档文件')
        const st = await fs.lstat(p).catch(() => null)
        if (!st) throw new Error('未找到拖入的文件夹或归档文件')
        if (st.isSymbolicLink()) throw new Error('暂不支持直接导入符号链接，请拖入实际文件夹或归档包')
        if (!st.isDirectory() && !/\.(zip|cbz)$/i.test(p)) {
          throw new Error('请拖入相册或漫画文件夹，或 ZIP／CBZ 归档包；单张图片请放入文件夹后导入')
        }
      }
      targets = provided
    } else {
      const result = await dialog.showOpenDialog(getWindow()!, { title: archive ? tr("选择 ZIP／CBZ") : multiple ? tr("选择包含多个相册／作品的父目录") : tr("选择一个相册／漫画目录"),
        properties: archive ? ['openFile'] : ['openDirectory'], ...(archive ? { filters: [{ name: tr("漫画归档"), extensions: ['zip', 'cbz'] }] } : {}) })
      focusBack()
      if (result.canceled || !result.filePaths[0]) return null
      targets = [result.filePaths[0]]
    }
    return imageOperation(async () => {
      const items = []
      for (const t of targets) {
        const isZip = /\.(zip|cbz)$/i.test(t)
        items.push(...(await scanImageImport(t, type, multiple && !archive && !isZip)))
      }
      preview = { token: randomUUID(), at: Date.now(), items }
      return { token: preview.token, items: items.map((i, index) => ({ index, path: i.path, name: i.name, pages: i.chapters.reduce((n, c) => n + c.pages.length, 0), chapters: type === 'comic' ? i.chapters.length : 0, warnings: i.warnings })) }
    })
  })
  handle('confirm-import', (token: string, selected: Array<{ index: number; name: string }>, folderCategories = false) => {
    token = reqString(token, 'token', { max: 256 }); selected = reqArray(selected, 'selected', { max: 5000 }); folderCategories = optBool(folderCategories, 'folderCategories') ?? false
    if (!preview || token !== preview.token || Date.now() - preview.at > 1800000) throw new Error('导入预览已过期，请重新选择')
    const snapshot = preview; preview = null
    let imported = 0
    const errors: string[] = []
    for (const selection of selected) {
      const item = snapshot.items[selection.index]
      if (!item || !item.chapters.some(c => c.pages.length)) continue
      getDb().exec('SAVEPOINT image_import_item')
      try {
        const lib = library(), registered = lib.register({ ...item, name: selection.name.trim().slice(0, 300) || item.name })
        if (folderCategories && item.type !== 'comic' && !registered.groupId) {
          const name = path.basename(item.path).slice(0, 80)
          const group = lib.groups().find(g => g.type === item.type && g.name === name) || lib.saveGroup({ name, type: item.type, directory: isArchive(item.path) ? path.dirname(item.path) : item.path })
          lib.update(registered.id, { groupId: group.id })
        }
        getDb().exec('RELEASE image_import_item'); imported++
      }
      catch (cause) { getDb().exec('ROLLBACK TO image_import_item; RELEASE image_import_item'); errors.push(item.name + '：' + (cause as Error).message) }
    }
    changed()
    return { imported, errors }
  })
  handle('rescan', (id: string) => imageOperation(async () => {
    id = reqId(id)
    assertImageFilesIdle(id)
    const item = library().get(id)
    if (!item) throw new Error('资源不可用')
    const scanned = (await scanImageImport(item.path, item.type, false))[0]
    assertImageFilesIdle(id)
    if (library().get(id)?.path !== item.path) throw new Error('作品位置已改变，请重新扫描')
    if (!scanned.chapters.some(c => c.pages.length)) throw new Error(scanned.warnings.join('；') || '没有找到图片')
    const result = library().register(scanned); changed(); return result
  }))
  handle('relocate', async (id: string) => {
    id = reqId(id)
    assertImageFilesIdle(id)
    const item = library().get(id)
    if (!item) throw new Error('资源不可用')
    const result = await dialog.showOpenDialog(getWindow()!, { title: tr("重新定位相册／漫画"), properties: isArchive(item.path) ? ['openFile'] : ['openDirectory'],
      ...(isArchive(item.path) ? { filters: [{ name: tr("漫画归档"), extensions: ['zip', 'cbz'] }] } : {}) })
    focusBack()
    if (result.canceled || !result.filePaths[0]) return null
    return imageOperation(async () => {
      const scanned = (await scanImageImport(result.filePaths[0], item.type, false))[0]
      assertImageFilesIdle(id)
      if (library().get(id)?.path !== item.path) throw new Error('作品位置已改变，请重新定位')
      if (!scanned.chapters.some(c => c.pages.length)) throw new Error('新位置没有可读图片')
      const updated = library().register(scanned, id); changed(); return updated
    })
  })
}
