import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { _electron } from 'playwright'
import { expect } from 'playwright/test'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { DocumentLibrary } from '../electron/workspace/documents.ts'

const output = path.resolve(process.argv[3] || 'output/library-review')
await fs.mkdir(output, { recursive: true })
const profile = await fs.mkdtemp(path.join(output, 'novel-ui-'))
const file = path.join(profile, '章节与摘录.txt')
await fs.writeFile(file, Array.from({ length: 4 }, (_, chapter) =>
  `第${chapter + 1}章\r\n` + Array.from({ length: 40 }, (_, n) => `这是章节${chapter + 1}的正文${n}，用来验证滚动位置和摘录定位。`).join('\r\n'),
).join('\r\n'))
const db = new DatabaseSync(path.join(profile, 'baoyi.db'))
initSchema(db, KINDS)
for (const [key, value] of Object.entries({ onboarded: true, theme: 'light', hanime_builtin_hosts: false }))
  db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(key, JSON.stringify(value))
const docs = new DocumentLibrary(db), item = await docs.register(file, 'novel')
docs.savePosition(item.id, { page: 3, offset: 0.5 }, 4)
// Reuse the isolated-file outage and encoding fixtures from the 2026-12-03 audit.
const outageFile = path.join(profile, '三章试读.txt')
await fs.writeFile(outageFile, ['第一章 开始', '第二章 途中', '第三章 终点'].map((title, index) =>
  title + '\n' + Array.from({ length: 100 }, (_, n) => `你好世界，这是第${index + 1}章独有正文，段落${n}。`).join('\n'),
).join('\n'))
const outageDoc = await docs.register(outageFile, 'novel')
const encodingFile = path.join(profile, '编码试读.txt')
await fs.writeFile(encodingFile, ['1. One', '2. Two'].map(title =>
  title + '\n' + Array.from({ length: 100 }, () => '你好世界').join('\n'),
).join('\n'))
const encodingDoc = await docs.register(encodingFile, 'novel')
db.close()
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined))
delete env.ELECTRON_RUN_AS_NODE; delete env.VITE_DEV_SERVER_URL
const packagedExe = process.argv[2]
const app = await _electron.launch({ executablePath: path.resolve(packagedExe || 'node_modules/electron/dist/electron.exe'), args: [...(packagedExe ? [] : [path.resolve('.')]), '--user-data-dir=' + profile, '--disable-gpu'], env })
const page = await app.firstWindow(), errors: string[] = []
page.on('pageerror', e => errors.push(e.message))
page.setDefaultTimeout(10000)
const saved = () => page.evaluate(id => (window as any).baoyi.workspace.documents.get(id), item.id)
try {
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  if (packagedExe) assert.equal(await app.evaluate(({ app }) => app.isPackaged), true)
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.unmaximize(); w.setSize(1280, 900) })
  await page.locator('.app__view').waitFor()
  await page.evaluate(id => { location.hash = '/document/' + id }, item.id)
  await expect(page.locator('.novel-chapter-header')).toHaveText('第3章')
  await page.locator('.reader-viewport').evaluate(e => { e.scrollTop = (e.scrollHeight - e.clientHeight) * 0.6 })
  await expect.poll(async () => { const value = await saved(); return value.position.page === 3 && Math.abs(value.position.offset - 0.6) < 0.03 }, { timeout: 5000 }).toBe(true)
  await page.reload()
  await expect(page.locator('.novel-chapter-header')).toHaveText('第3章')
  await expect.poll(() => page.locator('.reader-viewport').evaluate(e => e.scrollTop / Math.max(1, e.scrollHeight - e.clientHeight))).toBeGreaterThan(0.5)
  const paragraph = page.locator('.novel-paragraph').filter({ hasText: '正文20，' })
  await paragraph.scrollIntoViewIfNeeded()
  await paragraph.evaluate(e => { const range = document.createRange(); range.selectNodeContents(e); const selection = getSelection()!; selection.removeAllRanges(); selection.addRange(range); e.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })
  await page.getByRole('button', { name: '高亮', exact: true }).click()
  await expect(page.locator('.annotation-highlight')).not.toHaveCount(0)
  const notes = await page.evaluate(id => (window as any).baoyi.workspace.documents.annotations(id), item.id)
  assert.equal(notes[0].location.page, 3, 'excerpt uses chapter number, not paragraph number')
  await page.locator('.header-reader-tools').getByRole('button', { name: '上一章', exact: true }).click()
  await expect(page.locator('.novel-chapter-header')).toHaveText('第2章')
  await expect(page.locator('.annotation-highlight')).toHaveCount(0)
  await page.locator('.annotation-card').first().click()
  await expect(page.locator('.novel-chapter-header')).toHaveText('第3章')
  await expect(page.locator('.annotation-highlight.active').first()).toBeVisible()
  await page.screenshot({ path: path.join(output, 'novel-reader.png') })

  await page.evaluate(id => { location.hash = '/document/' + id }, outageDoc.id)
  const prose = page.locator('.novel-prose'), viewport = page.locator('.reader-viewport')
  const outageSaved = () => page.evaluate(id => window.baoyi.workspace.documents.get(id), outageDoc.id)
  await expect(prose).toContainText('第1章独有正文')
  await viewport.evaluate(el => { el.scrollTop = 500 })
  await expect.poll(async () => (await outageSaved())?.position.offset || 0).toBeGreaterThan(0)
  const beforeFailure = (await outageSaved())!.position
  const scrollBeforeFailure = await viewport.evaluate(el => el.scrollTop)
  assert.equal(path.dirname(outageFile), profile)
  await fs.rename(outageFile, outageFile + '.offline')
  try {
    await page.locator('.reader-header').getByRole('button', { name: '下一章', exact: true }).click()
    await expect(page.locator('.reader-document [role=alert]')).toBeVisible()
    await expect(prose.locator('h2')).toHaveText('第一章 开始')
    await expect(prose).toContainText('第1章独有正文')
    assert.equal(await viewport.evaluate(el => el.scrollTop), scrollBeforeFailure)
    assert.deepEqual((await outageSaved())!.position, beforeFailure, 'failed chapter must not change the saved location')
    await viewport.evaluate(el => { el.scrollTop += 250 })
    await expect.poll(async () => (await outageSaved())!.position.offset).toBeGreaterThan(beforeFailure.offset)
    assert.equal((await outageSaved())!.position.page, 1, 'scrolling the retained text still saves chapter one')
  } finally { await fs.rename(outageFile + '.offline', outageFile) }
  await page.locator('.reader-header').getByRole('button', { name: '下一章', exact: true }).click()
  await expect(prose).toContainText('第2章独有正文')
  await expect(prose.locator('h2')).toHaveText('第二章 途中')
  await expect(page.locator('.reader-document [role=alert]')).toHaveCount(0)
  await expect.poll(async () => (await outageSaved())!.position.page).toBe(2)
  await page.reload()
  await expect(prose).toContainText('第2章独有正文')

  await page.evaluate(id => { location.hash = '/document/' + id }, encodingDoc.id)
  await expect(prose.locator('h2')).toHaveText('1. One')
  await expect(prose).toContainText('你好世界')
  await page.locator('.reader-header').getByRole('button', { name: '下一章', exact: true }).click()
  await expect(prose.locator('h2')).toHaveText('2. Two')
  await viewport.evaluate(el => { el.scrollTop = (el.scrollHeight - el.clientHeight) * 0.45 })
  await expect.poll(async () => (await page.evaluate(id => window.baoyi.workspace.documents.get(id), encodingDoc.id))!.position.offset).toBeGreaterThan(0.4)
  await page.getByTitle('阅读偏好（字号、配色、编码）', { exact: true }).click()
  await page.locator('.encoding-select').selectOption('gb18030')
  await expect(prose).not.toContainText('你好世界')
  await expect(prose.locator('h2')).toHaveText('2. Two')
  await page.locator('.encoding-select').selectOption('utf-8')
  await expect(prose).toContainText('你好世界')
  await expect(prose.locator('h2')).toHaveText('2. Two')
  await expect.poll(() => viewport.evaluate(el => el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight))).toBeGreaterThan(0.4)
  await page.reload()
  await expect(prose).toContainText('你好世界')
  await expect(prose.locator('h2')).toHaveText('2. Two')
  assert.deepEqual(errors, [])
  console.log('PASS: novel chapter/scroll restart, chapter-scoped excerpt, cross-chapter return and highlight, failed chapter retains location and retries without skipping, encoding refreshes the current chapter in place')
} catch (error) {
  await page.screenshot({ path: path.join(output, 'novel-reader-failure.png') }).catch(() => {})
  throw error
} finally { await app.close() }
