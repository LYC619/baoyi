import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect } from 'playwright/test'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { initSchema, SCHEMA_KEY, SCHEMA_VERSION } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { DocumentLibrary } from '../electron/workspace/documents.ts'
import { DocumentFiles } from '../electron/workspace/document-files.ts'
import { ImageLibrary } from '../electron/kinds/image/library.ts'
import { scanImageImport } from '../electron/kinds/image/scanner.ts'
import { APP_VERSION_KEY } from '../electron/services/storage/library-snapshots.ts'
import { pngImage } from './helpers/test-images.ts'

const require = createRequire(import.meta.url), { _electron } = require('playwright')
const packed = process.argv[2], output = path.resolve(process.argv[3] || 'output/resource-reliability-2026-11-04/native-ui')
fs.mkdirSync(output, { recursive: true })
const profile = fs.mkdtempSync(path.join(output, 'profile-')), database = path.join(profile, 'baoyi.db')
const db = new DatabaseSync(database); initSchema(db, KINDS)
const softwareId = randomUUID(), softwareExe = path.join(profile, 'launch-fixture.exe')
fs.writeFileSync(softwareExe, 'Isolated launch boundary fixture; never execute.')
db.prepare('INSERT INTO resource(id,kind,created_at,updated_at,path,file_name,name_zh,ai_status,source_dir) VALUES(?,?,?,?,?,?,?,?,?)').run(softwareId,'software',Date.now(),Date.now(),softwareExe,'launch-fixture.exe','软件保存与启动验收','done',profile)
db.prepare('INSERT INTO software_meta(resource_id,launchers) VALUES(?,?)').run(softwareId,JSON.stringify([{path:softwareExe,label:'默认',kind:'main',is_default:true}]))
for (const [key, value] of Object.entries({ onboarded: true, theme: 'light', hanime_builtin_hosts: false, [APP_VERSION_KEY]: '0.17.8' })) db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(key, JSON.stringify(value))
const docs = new DocumentLibrary(db), files = new DocumentFiles(db), images = new ImageLibrary(db)
const source = path.join(profile, 'source.txt'), destination = path.join(profile, 'moved.txt')
fs.writeFileSync(source, 'original note')
const doc = await docs.register(source, 'novel'); docs.update(doc.id, { name: '恢复演练资料', tags: ['保留'] })
docs.savePosition(doc.id, { page: 2, offset: .3 }, 4)
const note = docs.annotate(doc.id, { kind: 'excerpt', quote: 'original', note: '人工想法', location: { page: 2, offset: .3 } })
const relocationSource = path.join(profile, 'relocation.txt'), relocationTarget = path.join(profile, 'relocated.txt'), ownedCopy = path.join(profile, 'owned-copy.txt')
fs.writeFileSync(relocationSource, 'relocation original')
const relocationDoc = await docs.register(relocationSource, 'novel')
await files.execute(await files.plan(undefined, source, 'copy', ownedCopy))
fs.renameSync(relocationSource, relocationTarget)
const op = await files.execute(await files.plan(undefined, source, 'move', destination))
const unlink = fsp.unlink
fsp.unlink = async file => { if (file === destination) throw new Error('验收：文件暂时被占用'); return unlink(file) }
try { await assert.rejects(files.undo(op.id), /暂时被占用/) } finally { fsp.unlink = unlink }
const photos = path.join(profile, 'photos'); fs.mkdirSync(photos)
const image1 = path.join(photos, '1.png'), image2 = path.join(photos, '2.png')
fs.writeFileSync(image1, pngImage(20, 30)); fs.writeFileSync(image2, pngImage(30, 20))
const photo = images.register((await scanImageImport(photos, 'photo', false))[0]), pages = images.pages(photo.id)
images.saveProgress(photo.id, pages[1].id, .2)
fs.writeFileSync(image2, '')
db.prepare('UPDATE settings SET value=? WHERE key=?').run('25', SCHEMA_KEY)
db.close()
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.VITE_DEV_SERVER_URL
const launch = () => _electron.launch({ executablePath: path.resolve(packed || 'node_modules/electron/dist/electron.exe'), args: [...(packed ? [] : [path.resolve('.')]), '--user-data-dir=' + profile, '--disable-gpu'], env })
let app: any, page: any
const checks: string[] = [], errors: string[] = []
async function open() {
  app = await launch(); page = await app.firstWindow(); page.setDefaultTimeout(15000)
  const documents = path.join(profile, 'documents'); fs.mkdirSync(documents, {recursive:true})
  await app.evaluate(({app}: any, directory: string) => app.setPath('documents', directory), documents)
  page.on('pageerror', (e: Error) => errors.push(e.message))
  assert.equal(path.resolve(await app.evaluate(({ app }: any) => app.getPath('userData'))), profile)
  await page.locator('.titlebar').waitFor()
}
async function check(name: string, run: () => Promise<void>) { await run(); checks.push(name); console.log('PASS ' + name) }
try {
  await open()
  await check('schema-25 upgrade creates verified pre-upgrade snapshot and retains records', async () => {
    const safety = await page.evaluate(() => (window as any).baoyi.data.snapshotInfo())
    assert.equal(safety.schema, SCHEMA_VERSION); assert.equal(safety.version, JSON.parse(fs.readFileSync('package.json', 'utf8')).version)
    const snapshot = safety.inventory.snapshots.find((s: any) => s.fromSchema === 25)
    assert.ok(snapshot)
    const old = new DatabaseSync(path.join(safety.inventory.directory, snapshot.file), { readOnly: true })
    try { assert.equal(old.prepare('SELECT value FROM settings WHERE key=?').get(SCHEMA_KEY)!.value, '25'); assert.ok(old.prepare('SELECT id FROM document_annotations WHERE id=?').get(note.id)) } finally { old.close() }
    const exported = path.join(profile, 'snapshot-export.db')
    await app.evaluate(({ dialog }: any, target: string) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: target }) }, exported)
    await page.evaluate((id: string) => (window as any).baoyi.data.exportSnapshot(id), snapshot.id)
    const restored = new DatabaseSync(exported, { readOnly: true })
    try { assert.ok(restored.prepare('SELECT id FROM resource WHERE id=?').get(doc.id)); assert.equal(restored.prepare('PRAGMA quick_check').get()!.quick_check, 'ok') } finally { restored.close() }
  })
  await check('incomplete rescan retains pages and position; complete rescan recovers', async () => {
    await assert.rejects(page.evaluate((id: string) => (window as any).baoyi.image.rescan(id), photo.id), /扫描不完整/)
    const before = await page.evaluate(async (id: string) => ({ item: await (window as any).baoyi.image.get(id), pages: await (window as any).baoyi.image.pages(id) }), photo.id)
    assert.equal(before.pages.length, 2); assert.equal(before.item.progress.pageId, pages[1].id)
    fs.writeFileSync(image2, pngImage(40, 20))
    await page.evaluate((id: string) => (window as any).baoyi.image.rescan(id), photo.id)
    assert.equal((await page.evaluate((id: string) => (window as any).baoyi.image.pages(id), photo.id)).length, 2)
  })
  await check('history UI resumes persisted undo after restart and keeps annotations', async () => {
    await page.evaluate(() => { location.hash = '/settings?module=document&tab=organize' })
    await page.getByRole('button', { name: '整理历史与撤销' }).click()
    await page.getByText('撤销待完成', { exact: true }).waitFor()
    await page.screenshot({ path: path.join(output, 'undo-pending.png') })
    await page.getByRole('button', { name: '继续完成撤销', exact: true }).click()
    await page.getByText('已撤销', { exact: true }).waitFor()
    assert.equal(fs.existsSync(destination), false); assert.equal(fs.readFileSync(source, 'utf8'), 'original note')
    assert.equal((await page.evaluate((id: string) => (window as any).baoyi.workspace.documents.annotations(id), doc.id))[0].id, note.id)
    await app.evaluate(({ BrowserWindow }: any) => BrowserWindow.getAllWindows()[0].setSize(1024, 768))
    await page.screenshot({ path: path.join(output, 'undo-complete-1024.png') })
  })
  await check('native relocation rejects another document copy then retains the original ID', async () => {
    await app.evaluate(({ dialog }: any, file: string) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, ownedCopy)
    await assert.rejects(page.evaluate((id: string) => (window as any).baoyi.workspace.documents.relocate(id), relocationDoc.id), /其他资料/)
    await app.evaluate(({ dialog }: any, file: string) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, relocationTarget)
    const relocated = await page.evaluate((id: string) => (window as any).baoyi.workspace.documents.relocate(id), relocationDoc.id)
    assert.equal(relocated.id, relocationDoc.id); assert.equal(relocated.path, relocationTarget)
  })
  await check('metadata export, actual restore handler and cold restart preserve IDs, notes, progress and files', async () => {
    const backup = path.join(profile, 'library-export.json')
    await app.evaluate(({ dialog }: any, file: string) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: file }) }, backup)
    await page.evaluate(() => (window as any).baoyi.data.exportJson())
    await page.evaluate((id: string) => (window as any).baoyi.workspace.documents.update(id, { name: '恢复前临时修改' }), doc.id)
    // Native file selection/confirmation and process-control boundaries only;
    // use the real restore handler and then explicitly close/relaunch this isolated app.
    await app.evaluate(({ dialog, app }: any, file: string) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
      dialog.showMessageBox = async () => ({ response: 1 })
      app.relaunch = () => {}; app.exit = () => {}
    }, backup)
    const result = await page.evaluate(() => (window as any).baoyi.data.restoreJson())
    assert.ok(fs.existsSync(result.backupPath))
    await app.close(); await open()
    const item = await page.evaluate((id: string) => (window as any).baoyi.workspace.documents.get(id), doc.id)
    assert.equal(item.name, '恢复演练资料'); assert.deepEqual(item.position, { page: 2, offset: .3 }); assert.deepEqual(item.tags, ['保留'])
    assert.equal(fs.readFileSync(source, 'utf8'), 'original note')
    assert.equal((await page.evaluate((id: string) => (window as any).baoyi.workspace.documents.annotations(id), doc.id))[0].note, '人工想法')
    assert.equal((await page.evaluate((id: string) => (window as any).baoyi.image.get(id), photo.id)).progress.pageId, pages[1].id)
    const recovery = new DatabaseSync(result.backupPath, { readOnly: true })
    try { assert.equal(recovery.prepare('SELECT name_zh FROM resource WHERE id=?').get(doc.id)!.name_zh, '恢复前临时修改') } finally { recovery.close() }
  })
  await check('save responses retain newer drafts and serialize overlapping blur saves', async () => {
    await page.evaluate((id: string) => { location.hash = '/detail/' + id }, softwareId)
    await page.getByRole('tab', { name: '使用心得', exact: true }).click()
    const input = page.getByPlaceholder('快捷键、配置位置、踩过的坑…', { exact: true })
    for (const { blurBeforeResponse, restoreOld } of [
      { blurBeforeResponse: false, restoreOld: false },
      { blurBeforeResponse: true, restoreOld: false },
      { blurBeforeResponse: false, restoreOld: true },
      { blurBeforeResponse: true, restoreOld: true },
    ]) {
      const first = blurBeforeResponse ? '第二轮先保存' : '第一轮先保存'
      const next = restoreOld ? await input.inputValue() : first + '，继续输入的新内容'
      await app.evaluate(({ ipcMain }: any, { id, first }: any) => {
        const original = ipcMain._invokeHandlers.get('software:update')
        const state: any = (globalThis as any).__saveRace = { original, release: null, held: false }
        ipcMain.removeHandler('software:update')
        ipcMain.handle('software:update', async (event: any, ...args: any[]) => {
          const result = await original(event, ...args)
          if (args[0] === id && args[1]?.notes === first && !state.held) {
            state.held = true
            await new Promise(resolve => { state.release = resolve })
          }
          return result
        })
      }, { id: softwareId, first })
      try {
        await input.fill(first); await input.press('Tab')
        await expect.poll(() => app.evaluate(() => !!(globalThis as any).__saveRace.release)).toBe(true)
        await input.fill(next)
        if (blurBeforeResponse) await input.press('Tab')
        await app.evaluate(() => (globalThis as any).__saveRace.release())
        if (!blurBeforeResponse) {
          await page.waitForTimeout(250)
          await expect(input).toHaveValue(next)
          await input.press('Tab')
        }
        await expect.poll(async () => (await page.evaluate((id: string) => window.baoyi.software.get(id), softwareId)).notes).toBe(next)
        await expect(input).toHaveValue(next)
      } finally {
        await app.evaluate(({ ipcMain }: any) => {
          const state = (globalThis as any).__saveRace; state.release?.()
          ipcMain.removeHandler('software:update'); ipcMain.handle('software:update', state.original)
        })
      }
    }
    await page.evaluate(() => { location.hash = '/' }); await expect(input).toHaveCount(0)
    await page.evaluate((id: string) => { location.hash = '/detail/' + id }, softwareId)
    await page.getByRole('tab', { name: '使用心得', exact: true }).click()
    await expect(input).toHaveValue('第二轮先保存，继续输入的新内容')
    await page.screenshot({ path: path.join(output, 'notes-retain-new-draft.png') })
  })
  await check('tag save acknowledges normalized text even when the normalized value is unchanged', async () => {
    await page.getByRole('tab', { name: '简介', exact: true }).click()
    const input = page.locator('.tag-editor__input').first()
    await app.evaluate(({ ipcMain }: any, id: string) => {
      const original = ipcMain._invokeHandlers.get('software:update')
      const state: any = (globalThis as any).__tagSaves = { original, count: 0 }
      ipcMain.removeHandler('software:update')
      ipcMain.handle('software:update', async (event: any, ...args: any[]) => {
        if (args[0] === id && args[1]?.tags) state.count++
        return original(event, ...args)
      })
    }, softwareId)
    try {
      await input.fill(' 甲 , 乙 '); await input.press('Enter')
      await expect.poll(async () => (await page.evaluate((id: string) => window.baoyi.software.get(id), softwareId)).tags.join('、')).toBe('甲、乙')
      await input.fill('甲， 乙'); await input.press('Enter')
      await expect.poll(async () => (await page.evaluate((id: string) => window.baoyi.software.get(id), softwareId)).tags.join('、')).toBe('甲、乙')
      await input.fill('丙'); await input.press('Enter')
      await expect.poll(async () => (await page.evaluate((id: string) => window.baoyi.software.get(id), softwareId)).tags.join('、')).toBe('甲、乙、丙')
      const saves = await app.evaluate(() => (globalThis as any).__tagSaves.count)
      assert.equal(saves, 2)
      await input.focus(); await input.press('Tab')
      await page.waitForTimeout(180)
      assert.equal(await app.evaluate(() => (globalThis as any).__tagSaves.count), saves, 'empty blur after acknowledged tags must not save again')
    } finally {
      await app.evaluate(({ ipcMain }: any) => {
        ipcMain.removeHandler('software:update')
        ipcMain.handle('software:update', (globalThis as any).__tagSaves.original)
      })
    }
  })
  await check('launch records only confirmed spawn or fallback success and reports double failure', async () => {
    await page.getByRole('tab', { name: '简介', exact: true }).click()
    await app.evaluate(({ shell }: any, target: string) => {
      const cp: any = process.getBuiltinModule('node:child_process'), { EventEmitter } = process.getBuiltinModule('node:events')
      const state: any = (globalThis as any).__launchProbe = { spawn: cp.spawn, openPath: shell.openPath, mode: 'failure', release: null, fallbackCalls: 0 }
      cp.spawn = (file: string, ...args: any[]) => {
        if (file !== target) return state.spawn(file, ...args)
        const child: any = new EventEmitter(); child.unref = () => child
        state.release = () => state.mode === 'spawn' ? child.emit('spawn') : child.emit('error', Object.assign(new Error('fixture EACCES'), { code: 'EACCES' }))
        return child
      }
      shell.openPath = async (file: string) => {
        if (file !== target) return state.openPath(file)
        state.fallbackCalls++
        return state.mode === 'fallback' ? '' : 'fixture permission denied'
      }
      process.getBuiltinModule('node:module').syncBuiltinESMExports()
    }, softwareExe)
    try {
      const read = () => page.evaluate((id: string) => window.baoyi.software.get(id), softwareId)
      for (const mode of ['failure', 'fallback', 'spawn']) {
        const before = await read()
        await app.evaluate((_electron: unknown, mode: string) => { const s = (globalThis as any).__launchProbe; s.mode = mode; s.release = null }, mode)
        await page.getByRole('button', { name: '启动', exact: true }).click()
        await expect.poll(() => app.evaluate(() => !!(globalThis as any).__launchProbe.release)).toBe(true)
        assert.equal((await read()).use_count, before.use_count, 'pending spawn must not count as use')
        await app.evaluate(() => (globalThis as any).__launchProbe.release())
        if (mode === 'failure') {
          await expect(page.locator('.toast--error')).toContainText('请检查运行权限')
          assert.equal((await read()).use_count, before.use_count)
          assert.equal((await read()).last_used_at, before.last_used_at)
          await page.screenshot({ path: path.join(output, 'launch-failure-visible.png') })
        } else {
          await expect.poll(async () => (await read()).use_count).toBe(before.use_count + 1)
        }
      }
      assert.equal(await app.evaluate(() => (globalThis as any).__launchProbe.fallbackCalls), 2)
      await check('software card, double-click and context menu report launch errors without recording use', async () => {
        await page.evaluate(() => { location.hash = '/' })
        const card = page.locator('article.card').filter({ hasText: '软件保存与启动验收' })
        await expect(card).toHaveCount(1)
        for (const entry of ['card', 'double-click', 'context']) {
          for (const close of await page.locator('.toast--error .toast__close').all()) await close.click()
          await expect(page.locator('.toast--error')).toHaveCount(0)
          const before = await read()
          await app.evaluate(() => { const s = (globalThis as any).__launchProbe; s.mode = 'failure'; s.release = null })
          if (entry === 'card') await card.getByRole('button', { name: '启动 软件保存与启动验收', exact: true }).click()
          else if (entry === 'double-click') await card.dblclick()
          else {
            await card.click({ button: 'right' })
            await page.locator('.ctx-menu[aria-label="软件卡片操作"]').getByRole('button', { name: '启动', exact: true }).click()
          }
          await expect.poll(() => app.evaluate(() => !!(globalThis as any).__launchProbe.release)).toBe(true)
          await app.evaluate(() => (globalThis as any).__launchProbe.release())
          await expect(page.locator('.toast--error')).toContainText('启动失败：无法启动软件，请检查运行权限或尝试直接打开程序')
          assert.equal((await read()).use_count, before.use_count)
          assert.equal((await read()).last_used_at, before.last_used_at)
          await expect(card).toBeVisible()
          await page.screenshot({ path: path.join(output, 'launch-' + entry + '-failure-visible.png') })
        }
      })
    } finally {
      await app.evaluate(({ shell }: any) => {
        const s = (globalThis as any).__launchProbe
        process.getBuiltinModule('node:child_process').spawn = s.spawn; shell.openPath = s.openPath
        process.getBuiltinModule('node:module').syncBuiltinESMExports()
      })
    }
  })
  assert.deepEqual(errors, [])
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ status: 'passed', checks, errors, profile, executable: packed || 'development', processRestartControlledByTest: true }, null, 2))
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: path.join(output, 'failure.png') })
  throw error
} finally { if (app) await app.close() }
