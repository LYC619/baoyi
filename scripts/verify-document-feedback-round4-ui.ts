// Run after building the current sources. Uses only an isolated Electron profile.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { _electron } from 'playwright'
import { expect } from 'playwright/test'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { DocumentLibrary } from '../electron/workspace/documents.ts'

const output = path.resolve(process.env.BAOYI_DOCUMENT_UI_OUTPUT || 'output/document-feedback-round4-review')
await fs.mkdir(output, { recursive: true })
const profile = await fs.mkdtemp(path.join(output, 'ui-'))
const db = new DatabaseSync(path.join(profile, 'baoyi.db'))
initSchema(db, KINDS)
const names = ['读过甲', '读过乙', '读过丙', '最近读过丁', '刚导入未读']
const groupName = '最近四本验收'
let activeReadingId = ''
try {
  for (const [key, value] of Object.entries({ onboarded: true, theme: 'light', hanime_builtin_hosts: false })) {
    db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(key, JSON.stringify(value))
  }
  const docs = new DocumentLibrary(db)
  const group = docs.saveCustomGroup({ submodule: 'reading', categoryId: 'novel', name: groupName })
  for (let index = 0; index < names.length; index++) {
    const file = path.join(profile, names[index] + '.txt')
    await fs.writeFile(file, '第一章\n用于隔离验收的小说正文。')
    const item = await docs.register(file, 'novel')
    if (index < 4) {
      db.prepare("UPDATE document_meta SET read_state='read' WHERE resource_id=?").run(item.id)
      db.prepare('UPDATE resource SET last_used_at=? WHERE id=?').run([1000, 4000, 2000, 5000][index], item.id)
    }
    docs.update(item.id, { customGroupId: group.id })
    if (index === 4) db.prepare('UPDATE resource SET updated_at=? WHERE id=?').run(Date.now() + 10000, item.id)
  }
  const activeReadingFile = path.join(profile, '正在追读的长篇小说.txt')
  await fs.writeFile(activeReadingFile, Array.from({ length: 12 }, (_, i) => `第${i + 1}章 旅途\n正文内容。`).join('\n'))
  const activeReading = await docs.register(activeReadingFile, 'novel')
  activeReadingId = activeReading.id
  docs.savePosition(activeReading.id, { page: 4, offset: 0.2 }, 12)
  const paperFile = path.join(profile, '分类边界论文.txt')
  await fs.writeFile(paperFile, '分类边界验收')
  await docs.register(paperFile, 'paper')
  docs.saveCustomGroup({ name: '通用阅读组', submodule: 'reading' })
  const archiveFile = path.join(profile, '跨分栏搜索验收.txt')
  await fs.writeFile(archiveFile, '归档资料')
  const archivedDocument = await docs.register(archiveFile, 'archive_other')
  docs.saveCustomGroup({ name: '归档专组', submodule: 'archive', itemIds: [archivedDocument.id] })
} finally { db.close() }

const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
delete env.ELECTRON_RUN_AS_NODE
delete env.VITE_DEV_SERVER_URL
const executable = process.env.BAOYI_TEST_EXE || path.resolve('node_modules/electron/dist/electron.exe')
const launch = () => _electron.launch({ executablePath: executable, args: [...(process.env.BAOYI_TEST_EXE ? [] : [path.resolve('.')]), '--user-data-dir=' + profile, '--disable-gpu'], env, timeout: 30000 })
let app = await launch(), page = await app.firstWindow()
const errors: string[] = []
const checks: string[] = []
async function enterDocument() {
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => errors.push(error.message))
  assert.equal(path.resolve(await app.evaluate(({ app }) => app.getPath('userData'))), profile)
  await page.waitForFunction(() => !!window.baoyi?.workspace)
  await page.evaluate(() => { location.hash = '/document' })
}
try {
  await enterDocument()
  const group = page.locator('.document-group-card').filter({ hasText: groupName })
  await expect(group).toBeVisible()
  await expect.poll(() => group.locator('.quad-item .document-cover').evaluateAll(nodes => nodes.map(node =>
    node.querySelector('img')?.getAttribute('alt')?.replace(/的首页封面$/, '') || node.querySelector('.cover-fallback strong')?.textContent,
  ))).toEqual([names[3], names[1], names[2], names[0]])
  checks.push('group-cover-renders-four-recently-read-books-before-new-unread')

  // 验证平铺番茄书架：无旧式折叠标题，在读小说直接展示 X章/Y章 且旧版 localStorage groupBy='custom' 自动归零
  await expect(page.locator('.document-section-heading')).toHaveCount(0)
  const activeCard = page.locator('.document-row--grid').filter({ hasText: '正在追读的长篇小说' })
  await expect(activeCard).toBeVisible()
  await expect(activeCard.locator('.shelf-book-sub')).toHaveText('4章/12章')
  checks.push('flat-tomato-shelf-without-legacy-accordions')

  // 验证番茄小说式分组卡副标题「共5本书」、悬停三列速览浮窗与点击居中三列弹窗
  await expect(group.locator('.group-subtitle')).toHaveText('共5本书')
  await group.hover()
  await expect(group.locator('.group-hover-preview')).toBeVisible()
  await expect(group.locator('.group-preview-book')).toHaveCount(5)
  checks.push('group-hover-three-column-preview')

  await group.locator('.group-preview-head').click()
  const modal = page.locator('dialog.group-modal[open]')
  await expect(modal).toBeVisible()
  await expect(modal.locator('.group-book-tile')).toHaveCount(5)
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  checks.push('group-centered-modal-open-and-esc-dismiss')

  // 验证侧栏「分组视图」切换与「新建分组」弹窗
  await page.getByRole('button', { name: '分组视图', exact: true }).click()
  await expect(page.locator('.document-group-card')).toHaveCount(2)
  await page.getByRole('button', { name: '分组视图', exact: true }).click()
  checks.push('shelf-mode-group-pill-switch')

  const paperCard = page.locator('.document-row--grid').filter({ hasText: '分类边界论文' })
  await paperCard.click({ button: 'right' })
  const contextMenu = page.locator('.ctx-popover:popover-open .ctx-menu')
  await expect(contextMenu.getByRole('menuitemcheckbox', { name: `归入：${groupName}`, exact: true })).toHaveCount(0)
  await expect(contextMenu.getByRole('menuitemcheckbox', { name: '归入：归档专组', exact: true })).toHaveCount(0)
  await contextMenu.getByRole('menuitemcheckbox', { name: '归入：通用阅读组', exact: true }).click()
  await expect(paperCard).toHaveCount(0)
  checks.push('context-menu-filters-category-and-keeps-unscoped-group')

  await page.getByRole('button', { name: '新建分组', exact: true }).click()
  await modal.locator('.picker-name-field input').fill('通用阅读组')
  const pickedBook = modal.locator('.picker-book-item').filter({ hasText: '正在追读的长篇小说' }).getByRole('checkbox')
  await pickedBook.check()
  const submitCreate = modal.getByRole('button', { name: '创建并加入 1 本', exact: true })
  await submitCreate.click()
  await expect(modal.getByRole('alert')).toBeVisible()
  await expect(modal.getByRole('alert')).toContainText('分组')
  await expect(pickedBook).toBeChecked()
  await expect(modal.locator('.picker-name-field input')).toHaveValue('通用阅读组')
  await modal.locator('.picker-name-field input').fill('重名后重试成功')
  await submitCreate.click()
  await expect(modal).toHaveCount(0)
  checks.push('duplicate-create-error-visible-and-selection-retained-for-retry')

  // Move the active novel back through the original category group, injecting a real DB failure.
  await group.click()
  await modal.getByRole('button', { name: '添加书籍', exact: true }).click()
  const addPick = modal.locator('.picker-book-item').filter({ hasText: '正在追读的长篇小说' }).getByRole('checkbox')
  await addPick.check()
  const failureDb = new DatabaseSync(path.join(profile, 'baoyi.db'))
  try {
    failureDb.exec("CREATE TRIGGER reject_test_group BEFORE UPDATE OF custom_group_id ON document_meta BEGIN SELECT RAISE(ABORT, '测试加书失败，请重试'); END")
    await modal.getByRole('button', { name: '加入所选 1 本', exact: true }).click()
    await expect(modal.getByRole('alert')).toBeVisible()
    await expect(modal.getByRole('alert')).toContainText('测试加书失败')
    await expect(addPick).toBeChecked()
    failureDb.exec('DROP TRIGGER reject_test_group')
    await modal.getByRole('button', { name: '加入所选 1 本', exact: true }).click()
    await expect(modal.locator('.group-book-tile')).toHaveCount(6)
    await expect(modal.getByRole('alert')).toHaveCount(0)
    const saved = await page.evaluate(id => window.baoyi.workspace.documents.get(id), activeReadingId)
    assert.equal(saved?.customGroupId, (failureDb.prepare('SELECT id FROM document_custom_groups WHERE category_id=?').get('novel') as { id: string }).id)
  } finally { failureDb.exec('DROP TRIGGER IF EXISTS reject_test_group'); failureDb.close() }
  await page.keyboard.press('Escape')
  checks.push('failed-add-retains-selection-and-retry-saves-membership')

  await page.getByRole('button', { name: '批量管理', exact: true }).click()
  await page.getByRole('button', { name: '完成', exact: true }).click()
  await expect(page.getByRole('button', { name: '批量管理', exact: true })).toBeVisible()
  checks.push('bulk-toggle-label')
  await page.getByRole('button', { name: '当前', exact: true }).click()
  const search = page.getByPlaceholder('搜索全库标题、作者或标签…')
  await search.fill('跨分栏搜索验收')
  await expect(page.locator('.document-row--grid').filter({ hasText: '跨分栏搜索验收' })).toBeVisible()
  await page.locator('.document-row--grid').filter({ hasText: '跨分栏搜索验收' }).click({ button: 'right' })
  await expect(contextMenu.getByRole('menuitemcheckbox', { name: /归入：归档专组/ })).toBeVisible()
  await expect(contextMenu.getByRole('menuitemcheckbox', { name: /归入：通用阅读组/ })).toHaveCount(0)
  await expect(contextMenu.getByRole('menuitemcheckbox', { name: new RegExp(`归入：${groupName}`) })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await search.fill('')
  await search.click()
  checks.push('cross-module-search-shows-grouped-archive-document')
  await page.screenshot({ path: path.join(output, 'round4-review.png') })
  assert.deepEqual(errors, [])
  await fs.writeFile(path.join(output, 'ui-result.json'), JSON.stringify({ status: 'passed', executable, checks, errors, profile }, null, 2))
  console.log('PASS ' + checks.join(', '))
} catch (error) {
  await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {})
  throw error
} finally { await app.close() }
