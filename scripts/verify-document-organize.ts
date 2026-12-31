import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { VIDEO_JOBS_SQL } from '../electron/kinds/video/download/jobs.ts'
import { DocumentLibrary } from '../electron/workspace/documents.ts'
import { DocumentFiles, sanitizePathComponent } from '../electron/workspace/document-files.ts'

async function fixture(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'baoyi-doc-organize-'))
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys=ON')
  initSchema(db, KINDS)
  db.exec(VIDEO_JOBS_SQL)
  t.after(async () => {
    db.close()
    assert.ok(root.startsWith(os.tmpdir() + path.sep))
    await fs.rm(root, { recursive: true, force: true })
  })

  const sourceDir = path.join(root, 'source_files')
  const targetDir = path.join(root, 'library_target')
  await fs.mkdir(sourceDir, { recursive: true })
  await fs.mkdir(targetDir, { recursive: true })

  const docs = new DocumentLibrary(db as any)
  const files = new DocumentFiles(db as any)

  return { root, sourceDir, targetDir, db, docs, files }
}

test('filename and path component sanitization for windows safety', () => {
  assert.equal(sanitizePathComponent('Normal Name'), 'Normal Name')
  assert.equal(sanitizePathComponent('Bad:Name*With?Chars<>"|'), 'Bad_Name_With_Chars____')
  assert.equal(sanitizePathComponent('Trailing.Dots...   '), 'Trailing.Dots')
  assert.equal(sanitizePathComponent('aux.txt'), '_aux.txt')
  assert.equal(sanitizePathComponent('con'), '_con')
  assert.equal(sanitizePathComponent('com1'), '_com1')
})

test('preview organize categorizes items into submodules, categories, and custom groups', async (t) => {
  const { sourceDir, targetDir, docs, files } = await fixture(t)

  // Create custom group
  const group = docs.saveCustomGroup({
    submodule: 'reading',
    name: '硬核科幻',
    sortOrder: 0
  })

  // Create sample files
  const file1 = path.join(sourceDir, 'santi.txt')
  const file2 = path.join(sourceDir, 'cert.pdf')
  await fs.writeFile(file1, '三体小说')
  await fs.writeFile(file2, '%PDF-1.4 证书')

  // Register in DB
  const item1 = await docs.register(file1, 'novel', false, 'reading', group.id)
  const item2 = await docs.register(file2, 'certificate', false, 'archive')

  // Generate preview with custom groups
  const preview = await files.previewOrganize({
    rootDir: targetDir,
    mode: 'move',
    useCustomGroups: true
  })

  assert.equal(preview.total, 2)
  assert.equal(preview.ready, 2)
  assert.equal(preview.skip, 0)
  assert.equal(preview.conflict, 0)

  const p1 = preview.items.find((i) => i.id === item1.id)!
  assert.equal(p1.submodule, 'reading')
  assert.equal(p1.categoryName, '小说')
  assert.equal(p1.groupName, '硬核科幻')
  assert.equal(
    p1.destination,
    path.join(targetDir, '阅读', '小说', '硬核科幻', 'santi.txt')
  )

  const p2 = preview.items.find((i) => i.id === item2.id)!
  assert.equal(p2.submodule, 'archive')
  assert.equal(p2.categoryName, '证书')
  assert.equal(p2.groupName, '')
  assert.equal(
    p2.destination,
    path.join(targetDir, '资料', '证书', 'cert.pdf')
  )
})

test('organize detects already organized items and conflict states', async (t) => {
  const { sourceDir, targetDir, docs, files } = await fixture(t)

  const file1 = path.join(sourceDir, 'book1.txt')
  await fs.writeFile(file1, '书籍 1')
  const item1 = await docs.register(file1, 'book', false, 'reading')

  // Destination already has a conflicting file
  const conflictDest = path.join(targetDir, '阅读', '书籍', 'book1.txt')
  await fs.mkdir(path.dirname(conflictDest), { recursive: true })
  await fs.writeFile(conflictDest, '已存在同名冲突内容')

  const preview = await files.previewOrganize({
    rootDir: targetDir,
    mode: 'move',
    useCustomGroups: false
  })

  const p1 = preview.items.find((i) => i.id === item1.id)!
  assert.equal(p1.status, 'conflict')
  assert.equal(preview.conflict, 1)
})

test('execute organize moves files, updates resource paths, and allows undo', async (t) => {
  const { sourceDir, targetDir, docs, files } = await fixture(t)

  const file1 = path.join(sourceDir, 'novel.txt')
  await fs.writeFile(file1, '小说正文内容12345')
  const item1 = await docs.register(file1, 'novel', false, 'reading')
  const origId = item1.id

  // Execute organize
  const result = await files.executeOrganize({
    rootDir: targetDir,
    mode: 'move',
    useCustomGroups: false
  })

  assert.equal(result.succeeded, 1)
  assert.equal(result.failed, 0)

  const expectedDest = path.join(targetDir, '阅读', '小说', 'novel.txt')
  assert.ok(existsSync(expectedDest), '目标文件应该存在')
  assert.ok(!existsSync(file1), '源文件应该已移动删除')

  // Check database updated
  const updatedDoc = docs.get(origId)!
  assert.equal(updatedDoc.path, expectedDest)
  assert.equal(updatedDoc.id, origId, '资源 ID 必须保持不变')

  // Test Undo
  const opId = result.items[0].operationId!
  assert.ok(opId)

  const undoResult = await files.undo(opId)
  assert.equal(undoResult.undone, true)

  assert.ok(existsSync(file1), '撤销后源文件应该恢复')
  assert.ok(!existsSync(expectedDest), '撤销后目标文件应该清除')

  const restoredDoc = docs.get(origId)!
  assert.equal(restoredDoc.path, file1)
})

test('undo is blocked if target file was modified externally', async (t) => {
  const { sourceDir, targetDir, docs, files } = await fixture(t)

  const file1 = path.join(sourceDir, 'paper.txt')
  await fs.writeFile(file1, '学术论文原版')
  await docs.register(file1, 'paper', false, 'reading')

  const result = await files.executeOrganize({
    rootDir: targetDir,
    mode: 'move',
    useCustomGroups: false
  })
  assert.equal(result.succeeded, 1)

  const expectedDest = path.join(targetDir, '阅读', '论文', 'paper.txt')
  // User modifies destination file
  await fs.writeFile(expectedDest, '用户在外部篡改了论文内容')

  const opId = result.items[0].operationId!
  const undoResult = await files.undo(opId)
  assert.equal(undoResult.undone, false)
  assert.ok(undoResult.reason?.includes('外部修改'))
})

test('execute organize succeeds with legacy "other" category (no reading_other) and cleans empty dirs on failure', async (t) => {
  const { sourceDir, targetDir, db, docs, files } = await fixture(t)

  // Simulate legacy DB migrated from older schema where only "other" exists instead of "reading_other"
  db.prepare("DELETE FROM document_categories WHERE id = 'reading_other'").run()
  db.prepare(
    "INSERT OR REPLACE INTO document_categories(id,submodule,name,description,behavior,sort_order) VALUES('other','reading','其他','','reading',99)"
  ).run()

  const file1 = path.join(sourceDir, 'legacy-novel.txt')
  await fs.writeFile(file1, '旧库分类下的小说正文')
  const item1 = await docs.register(file1, 'novel', false, 'reading')

  const result = await files.executeOrganize({
    rootDir: targetDir,
    mode: 'move',
    useCustomGroups: false
  })
  assert.equal(result.succeeded, 1, `Expected legacy DB organize to succeed, got: ${JSON.stringify(result)}`)
  assert.equal(result.failed, 0)
  const expectedDest = path.join(targetDir, '阅读', '小说', 'legacy-novel.txt')
  assert.ok(existsSync(expectedDest))
  assert.equal(docs.get(item1.id)!.path, expectedDest)

  // Failure cleanup: if source file vanishes between preview and execute (or fails), no empty directory should be left behind
  const file2 = path.join(sourceDir, 'ghost.txt')
  await fs.writeFile(file2, 'ghost content')
  const item2 = await docs.register(file2, 'book', false, 'reading')
  const failTarget = path.join(targetDir, 'clean-check')
  await fs.mkdir(failTarget, { recursive: true })
  // Monkey-patch plan to fail after mkdir so we verify newly created nested dirs are removed cleanly
  const origPlan = files.plan.bind(files)
  files.plan = async () => { throw new Error('模拟执行失败') }
  try {
    const failedRes = await files.executeOrganize({
      rootDir: failTarget,
      mode: 'move',
      useCustomGroups: false,
      selectedIds: [item2.id]
    })
    assert.equal(failedRes.failed, 1)
    assert.equal(failedRes.items[0].error, '模拟执行失败')
    assert.equal(existsSync(path.join(failTarget, '阅读')), false, '失败时不应留下新建的空目录')
  } finally {
    files.plan = origPlan
  }
})

test('0.20.34 document safety: register validates before touching inactive rows, alias category FK safety, and intra-batch preview conflict', async (t) => {
  const { sourceDir, targetDir, db, docs, files } = await fixture(t)

  // 1. Registering with invalid categoryId must NOT disturb an existing inactive/recycled record at the same path
  const recycledPath = path.join(sourceDir, 'recycled-doc.txt')
  await fs.writeFile(recycledPath, '回收站里的文档')
  const first = await docs.register(recycledPath, 'novel', false, 'reading')
  db.prepare(
    "INSERT INTO document_recycle(id, resource_id, state, payload, created_at, expires_at) VALUES('rec-guard-1', ?, 'indexed', '{}', 1, 9999999999999)"
  ).run(first.id)
  await assert.rejects(() => docs.register(recycledPath, 'nonexistent_cat_id', false, 'reading'), /分类不存在/)
  const stillRow = db.prepare('SELECT id, path FROM resource WHERE id = ?').get(first.id) as { id: string; path: string } | undefined
  assert.ok(stillRow, 'recycled resource must not be deleted when register validation fails')
  assert.equal(stillRow.path, recycledPath)

  // 2. Intra-batch filename collision in previewOrganize marks second item as conflict
  const subA = path.join(sourceDir, 'batchA')
  const subB = path.join(sourceDir, 'batchB')
  await fs.mkdir(subA, { recursive: true })
  await fs.mkdir(subB, { recursive: true })
  const dupA = path.join(subA, 'same-name.txt')
  const dupB = path.join(subB, 'same-name.txt')
  await fs.writeFile(dupA, 'file A')
  await fs.writeFile(dupB, 'file B')
  const dA = await docs.register(dupA, 'book', false, 'reading')
  const dB = await docs.register(dupB, 'book', false, 'reading')
  const preview = await files.previewOrganize({
    rootDir: targetDir,
    mode: 'move',
    submodule: 'reading',
    useCustomGroups: false
  })
  const pA = preview.items.find((i) => i.id === dA.id)!
  const pB = preview.items.find((i) => i.id === dB.id)!
  assert.deepEqual([pA.status, pB.status].sort(), ['conflict', 'ready'])

  // 3. Auto-ensure missing archive_other on legacy DB and safely transfer on removeCategory under FK=ON
  db.prepare("DELETE FROM document_categories WHERE id = 'archive_other'").run()
  const customArchiveCat = docs.saveCategory({
    submodule: 'archive',
    name: '临时档案类',
    description: '',
    behavior: 'other',
    order: 5
  })
  const archFile = path.join(sourceDir, 'temp-archive.txt')
  await fs.writeFile(archFile, 'archive content')
  const archDoc = await docs.register(archFile, customArchiveCat.id, false, 'archive')
  // Deleting customArchiveCat with default fallback ('other' / archive_other) must succeed without FK error
  docs.removeCategory(customArchiveCat.id, 'other')
  const afterRemove = docs.get(archDoc.id)!
  assert.equal(afterRemove.type, 'archive_other')
  assert.equal(afterRemove.submodule, 'archive')
})
