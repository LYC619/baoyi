import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { readSnapshotInventory } from '../electron/services/storage/library-snapshots.ts'
import { migrateArtworkIntoLibrary } from '../electron/services/media/artwork-migration.ts'
import { archiveLibrarySnapshots, exportLibrarySnapshot } from '../electron/services/storage/snapshot-archive.ts'
import { readStorageUsage, clearBrowserCacheSessions, readModuleFoldersUsage } from '../electron/services/storage/storage-usage.ts'
import {
  applyPathRemap,
  bindExistingVault,
  healCrossMachineVaultAssetPaths,
  migrateVaultToDirectory,
  previewPathRemap,
  pruneUpgradeSnapshots,
  remapPathValue,
  resetVaultToDefault,
  resolveVaultDirectory
} from '../electron/services/storage/vault.ts'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { getSettings, patchSettings } from '../electron/services/storage/settings-store.ts'
import { applyVideoBundleNormalization, previewVideoBundleNormalization } from '../electron/kinds/video/normalize-bundles.ts'

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
function fixture() { return fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-storage-')) }
function snapshotFixture(root: string, createdAt: number, reason: 'upgrade' | 'manual' = 'upgrade') {
  const directory = path.join(root, 'library-snapshots'), id = `${createdAt}-${randomUUID()}`, file = id + '.db'
  fs.mkdirSync(directory, { recursive: true })
  const db = new DatabaseSync(path.join(directory, file))
  db.exec('CREATE TABLE records(value TEXT); CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)')
  db.prepare('INSERT INTO records VALUES(?)').run('local data '.repeat(12000))
  db.close()
  const bytes = fs.readFileSync(path.join(directory, file))
  const item = { format: 'baoyi-database-snapshot' as const, version: 1 as const, id, file, createdAt, reason, fromSchema: 25, targetSchema: 25, fromVersion: '0.17.4', targetVersion: '0.17.5', size: bytes.length, sha256: digest(bytes) }
  fs.writeFileSync(path.join(directory, id + '.json'), JSON.stringify(item))
  return item
}

test('compressed snapshots stay discoverable with their original recovery identity', () => {
  const root = fixture(), directory = path.join(root, 'library-snapshots')
  try {
    fs.mkdirSync(directory)
    const original = Buffer.alloc(8192, 7), compressed = gzipSync(original)
    const id = `${Date.now()}-${randomUUID()}`
    const snapshot = { format: 'baoyi-database-snapshot', version: 1, id, file: id + '.db.gz', createdAt: Date.now(), reason: 'upgrade', fromSchema: 25, targetSchema: 25, fromVersion: '0.17.4', targetVersion: '0.17.5', size: original.length, sha256: digest(original), compression: 'gzip', storedSize: compressed.length }
    fs.writeFileSync(path.join(directory, snapshot.file), compressed)
    fs.writeFileSync(path.join(directory, id + '.json'), JSON.stringify(snapshot))
    const inventory = readSnapshotInventory(root)
    assert.equal(inventory.total, 1, 'compressed history must remain visible and recoverable')
    assert.equal(inventory.snapshots[0].state, 'available')
    assert.equal(inventory.snapshots[0].sha256, snapshot.sha256)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('startup keeps unreferenced artwork without traversing the media library', () => {
  const root = fixture(), db = new DatabaseSync(':memory:')
  const cache = path.join(root, 'posters'), library = path.join(root, 'library'), artwork = path.join(library, 'film', '.baoyi', 'artwork')
  try {
    fs.mkdirSync(cache, { recursive: true }); fs.mkdirSync(artwork, { recursive: true })
    const bytes = Buffer.alloc(128 * 1024, 5), source = path.join(cache, 'orphan.jpg')
    fs.writeFileSync(source, bytes); fs.writeFileSync(path.join(artwork, 'twin.jpg'), bytes)
    const options = { cacheDirs: [cache], fallbackDir: cache, recoveryRoot: root, scanRoots: [library], orphanStrategy: 'count' as const }
    const result = migrateArtworkIntoLibrary(db, options)
    assert.ok(fs.existsSync(source), 'startup must preserve the orphan and avoid deep deduplication')
    assert.equal(result.orphans, 1)
    assert.equal(result.removed, 0)
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('older upgrades compress losslessly, newest three and manual copies remain, repeated requests are safe', async () => {
  const root = fixture(), stamp = Date.now()
  try {
    const originals = Array.from({ length: 6 }, (_, i) => snapshotFixture(root, stamp + i))
    const manual = snapshotFixture(root, stamp - 10, 'manual')
    const [first, second] = await Promise.all([archiveLibrarySnapshots(root), archiveLibrarySnapshots(root)])
    assert.equal(first.archived, 3); assert.ok(first.reclaimedBytes > 300000); assert.deepEqual(first.warnings, [])
    assert.equal(second.archived, 0); assert.equal(second.reclaimedBytes, 0)
    const inventory = readSnapshotInventory(root)
    assert.equal(inventory.total, 7)
    assert.equal(inventory.snapshots.filter(item => item.compression === 'gzip').length, 3)
    for (const item of [...originals.slice(3), manual]) assert.ok(fs.existsSync(path.join(root, 'library-snapshots', item.file)))
    for (const item of originals) {
      const exported = await exportLibrarySnapshot(root, item.id, path.join(root, 'export-' + item.id + '.db'))
      assert.equal(digest(fs.readFileSync(exported.file)), item.sha256)
      const db = new DatabaseSync(exported.file, { readOnly: true })
      assert.equal(db.prepare('PRAGMA quick_check').get()?.quick_check, 'ok')
      assert.equal((db.prepare('SELECT value FROM records').get() as { value: string }).value.length, 132000)
      db.close()
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('same-sized changed originals are retained and reported instead of compressed', async () => {
  const root = fixture(), stamp = Date.now()
  try {
    const older = snapshotFixture(root, stamp)
    snapshotFixture(root, stamp + 1)
    const original = path.join(root, 'library-snapshots', older.file), bytes = fs.readFileSync(original)
    bytes[bytes.length - 1] ^= 1; fs.writeFileSync(original, bytes)
    const result = await archiveLibrarySnapshots(root, 1)
    assert.equal(result.archived, 0); assert.equal(result.warnings.length, 1)
    assert.deepEqual(fs.readFileSync(original), bytes)
    assert.ok(!fs.existsSync(original + '.gz'))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('archive publication and raw-duplicate interruptions can resume without losing a recovery point', async () => {
  const root = fixture(), stamp = Date.now()
  try {
    const older = snapshotFixture(root, stamp)
    snapshotFixture(root, stamp + 1)
    const original = path.join(root, 'library-snapshots', older.file), bytes = fs.readFileSync(original)
    fs.writeFileSync(original + '.gz', gzipSync(bytes))
    assert.equal((await archiveLibrarySnapshots(root, 1)).archived, 1)
    fs.writeFileSync(original, bytes)
    const resumed = await archiveLibrarySnapshots(root, 1)
    assert.equal(resumed.reclaimedBytes, bytes.length)
    assert.ok(!fs.existsSync(original))
    const exported = await exportLibrarySnapshot(root, older.id, path.join(root, 'recovered.db'))
    assert.equal(digest(fs.readFileSync(exported.file)), older.sha256)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('damaged gzip and existing export targets cannot destroy user files', async () => {
  const root = fixture(), stamp = Date.now()
  try {
    const older = snapshotFixture(root, stamp)
    snapshotFixture(root, stamp + 1)
    await archiveLibrarySnapshots(root, 1)
    const destination = path.join(root, 'user.db')
    fs.writeFileSync(destination, 'keep me')
    await assert.rejects(exportLibrarySnapshot(root, older.id, destination), /已存在/)
    assert.equal(fs.readFileSync(destination, 'utf8'), 'keep me')
    const gzip = path.join(root, 'library-snapshots', older.file + '.gz'), bytes = fs.readFileSync(gzip)
    bytes[bytes.length - 6] ^= 1; fs.writeFileSync(gzip, bytes)
    await assert.rejects(exportLibrarySnapshot(root, older.id, path.join(root, 'damaged.db')))
    assert.ok(!fs.existsSync(path.join(root, 'damaged.db')))
    assert.ok(!fs.readdirSync(root).some(name => name.endsWith('.tmp')))
    assert.ok(fs.existsSync(gzip))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('linked snapshot directories are rejected and out-of-directory manifest paths are ignored', async () => {
  const root = fixture(), external = fixture(), stamp = Date.now()
  try {
    const older = snapshotFixture(external, stamp)
    snapshotFixture(external, stamp + 1)
    fs.symlinkSync(path.join(external, 'library-snapshots'), path.join(root, 'library-snapshots'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(archiveLibrarySnapshots(root, 1), /不能是链接/)
    assert.ok(fs.existsSync(path.join(external, 'library-snapshots', older.file)))
    fs.writeFileSync(path.join(external, 'library-snapshots', older.id + '.json'), JSON.stringify({ ...older, file: '../outside.db' }))
    assert.equal(readSnapshotInventory(external).total, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(external, { recursive: true, force: true }) }
})

test('archiving includes older entries beyond the UI hundred-row window', async () => {
  const root = fixture(), stamp = Date.now()
  try {
    for (let i = 0; i < 103; i++) snapshotFixture(root, stamp + i)
    const result = await archiveLibrarySnapshots(root)
    assert.equal(result.archived, 100)
    assert.deepEqual(result.warnings, [])
    assert.equal(readSnapshotInventory(root, 1000).snapshots.length, 103)
    assert.equal(readSnapshotInventory(root).snapshots.length, 100)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('whole-profile usage includes caches and backups, and does not follow external directory links', async () => {
  const root = fixture(), external = fixture()
  try {
    const inputs = [
      ['baoyi.db', 111, 'database'], ['baoyi.db-wal', 13, 'database'], ['library-snapshots/old.db', 221, 'snapshots'],
      ['Cache/Cache_Data/cache', 33, 'browser-cache'], ['Partitions/hanime-network/Code Cache/js/cache', 44, 'browser-cache'],
      ['cache/novel-index/a', 25, 'derived-cache'], ['Partitions/hanime-network/Network/Cookies', 17, 'site-data'],
      ['posters/manual.jpg', 99, 'assets'], ['save-backups/game/save', 88, 'assets'], ['unknown.data', 7, 'other']
    ] as const
    for (const [relative, size] of inputs) { const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.alloc(size)) }
    fs.writeFileSync(path.join(external, 'user-media.bin'), Buffer.alloc(5000))
    fs.symlinkSync(external, path.join(root, 'external-library'), process.platform === 'win32' ? 'junction' : 'dir')
    const result = await readStorageUsage(root)
    assert.equal(result.totalBytes, inputs.reduce((total, entry) => total + entry[1], 0))
    assert.equal(result.files, inputs.length)
    for (const item of result.items) assert.equal(item.bytes, inputs.filter(entry => entry[2] === item.category).reduce((total, entry) => total + entry[1], 0), item.category)
    assert.ok(result.warnings.some(warning => warning.includes('external-library')))
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(external, { recursive: true, force: true }) }
})

test('cache cleanup reports partial failures and continues without requesting cookie or site-data deletion', async () => {
  const calls: string[] = [], make = (name: string, fail = false) => ({
    clearCache: async () => { calls.push(name + ':http'); if (fail) throw new Error('locked') },
    clearCodeCaches: async ({ urls }: { urls: string[] }) => { assert.deepEqual(urls, []); calls.push(name + ':code') },
    clearStorageData: async () => { throw new Error('site data must be preserved') }
  })
  const warnings = await clearBrowserCacheSessions([{ name: 'one', session: make('one', true) }, { name: 'two', session: make('two') }])
  assert.deepEqual(calls, ['one:http', 'one:code', 'two:http', 'two:code'])
  assert.equal(warnings.length, 1); assert.match(warnings[0], /one/)
})

test('Obsidian-style Vault migration, binding, isolation and rolling snapshot pruning', () => {
  const userData = fixture(), targetVault = fixture(), otherVault = fixture()
  const dbPath = path.join(userData, 'baoyi.db')
  const db = new DatabaseSync(dbPath)
  try {
    initSchema(db, KINDS)
    fs.mkdirSync(path.join(userData, 'posters'), { recursive: true })
    fs.writeFileSync(path.join(userData, 'posters', 'p1.png'), Buffer.alloc(128, 3))
    const verify = (file: string) => {
      const probe = new DatabaseSync(file, { readOnly: true })
      try { assert.ok(probe.prepare("SELECT 1 FROM sqlite_master WHERE name='settings'").get()) }
      finally { probe.close() }
    }
    const migrated = migrateVaultToDirectory(db, userData, targetVault, userData, verify)
    assert.equal(migrated.vaultDir, targetVault)
    assert.ok(fs.existsSync(path.join(targetVault, 'baoyi.db')))
    assert.ok(fs.existsSync(path.join(targetVault, 'posters', 'p1.png')))
    assert.ok(fs.existsSync(dbPath), 'original vault files stay intact')
    assert.equal(resolveVaultDirectory(userData).vaultDir, targetVault)
    assert.equal(resolveVaultDirectory(userData).isCustomVault, true)
    assert.equal(resolveVaultDirectory(userData, { explicitUserData: true }).vaultDir, userData, 'isolated tests stay isolated')
    assert.equal(resolveVaultDirectory(userData, { portable: true }).vaultDir, userData, 'portable mode stays in data/')

    // Bind another existing vault
    fs.copyFileSync(path.join(targetVault, 'baoyi.db'), path.join(otherVault, 'baoyi.db'))
    const bound = bindExistingVault(otherVault, targetVault, userData, verify)
    assert.equal(bound.existingDb, true)
    assert.equal(resolveVaultDirectory(userData).vaultDir, otherVault)

    // Rolling snapshot prune keeps all manual snapshots and newest N upgrade snapshots
    const stamp = Date.now()
    for (let i = 0; i < 6; i++) snapshotFixture(otherVault, stamp + i, 'upgrade')
    const manual = snapshotFixture(otherVault, stamp - 100, 'manual')
    const pruned = pruneUpgradeSnapshots(otherVault, 3)
    assert.equal(pruned.removed, 3)
    assert.equal(pruned.kept, 4)
    assert.ok(pruned.reclaimedBytes > 0)
    const remaining = readSnapshotInventory(otherVault).snapshots
    assert.ok(remaining.some(s => s.id === manual.id), 'manual snapshot must never be auto-pruned')
    assert.equal(remaining.filter(s => s.reason === 'upgrade').length, 3)

    resetVaultToDefault(userData)
    assert.equal(resolveVaultDirectory(userData).isCustomVault, false)
  } finally {
    db.close()
    fs.rmSync(userData, { recursive: true, force: true })
    fs.rmSync(targetVault, { recursive: true, force: true })
    fs.rmSync(otherVault, { recursive: true, force: true })
  }
})

test('path remap replaces exact directory prefixes across tables/settings and scans module folders', async () => {
  assert.equal(remapPathValue('E:\\视频\\动画\\ep1.mp4', 'E:\\视频', 'F:\\影音'), 'F:\\影音\\动画\\ep1.mp4')
  assert.equal(remapPathValue('E:\\视频2\\ep1.mp4', 'E:\\视频', 'F:\\影音'), null, 'must respect directory boundary')
  assert.equal(remapPathValue('remote://hanime/123', 'E:\\视频', 'F:\\影音'), null)

  const root = fixture(), videoDir = path.join(root, 'videos')
  fs.mkdirSync(videoDir, { recursive: true })
  fs.writeFileSync(path.join(videoDir, 'a.mp4'), Buffer.alloc(1024, 1))
  const db = new DatabaseSync(':memory:')
  try {
    initSchema(db, KINDS)
    db.prepare("INSERT INTO resource(id,kind,path,source_dir,file_name,name_zh,category,tags,created_at,updated_at) VALUES('r1','video','E:\\视频\\作品A\\1.mp4','E:\\视频','1.mp4','作品A','其他','[]',1,1)").run()
    db.prepare("INSERT INTO resource(id,kind,path,source_dir,file_name,name_zh,category,tags,created_at,updated_at) VALUES('r2','video','E:\\视频2\\作品B\\1.mp4','E:\\视频2','1.mp4','作品B','其他','[]',1,1)").run()
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('video_scan_dirs',?)").run(JSON.stringify(['E:\\视频', videoDir]))
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('video_organize_root',?)").run(JSON.stringify('E:\\视频'))

    const preview = previewPathRemap(db, 'E:\\视频', 'G:\\影音')
    assert.equal(preview.totalMatches, 4)
    const applied = applyPathRemap(db, 'E:\\视频', 'G:\\影音')
    assert.equal(applied.updated, 4)
    const r1 = db.prepare("SELECT path, source_dir FROM resource WHERE id='r1'").get() as any
    const r2 = db.prepare("SELECT path, source_dir FROM resource WHERE id='r2'").get() as any
    assert.equal(r1.path, 'G:\\影音\\作品A\\1.mp4')
    assert.equal(r2.path, 'E:\\视频2\\作品B\\1.mp4')
    const scanDirs = JSON.parse((db.prepare("SELECT value FROM settings WHERE key='video_scan_dirs'").get() as any).value)
    assert.deepEqual(scanDirs, ['G:\\影音', videoDir])

    const moduleUsage = await readModuleFoldersUsage(db)
    const hit = moduleUsage.find(m => m.path === videoDir)
    assert.ok(hit && hit.exists && hit.files === 1 && hit.bytes === 1024)
  } finally {
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Vault review regressions: DB path rewrite on migration, offline detection, non-empty/nesting rejection, JSON remap & >100 snapshot prune', () => {
  const userData = fixture(), targetVault = fixture(), nestedChild = path.join(userData, 'sub-vault')
  const dbPath = path.join(userData, 'baoyi.db')
  const db = new DatabaseSync(dbPath)
  try {
    initSchema(db, KINDS)
    const oldPoster = path.join(userData, 'posters', 'p1.png')
    fs.mkdirSync(path.dirname(oldPoster), { recursive: true })
    fs.writeFileSync(oldPoster, Buffer.alloc(64, 9))
    db.prepare("INSERT INTO resource(id,kind,path,source_dir,file_name,name_zh,category,tags,created_at,updated_at) VALUES('v1','video','E:\\视频\\作品1\\1.mp4','E:\\视频','1.mp4','作品1','电影','[]',1,1)").run()
    db.prepare("INSERT INTO video_meta(resource_id,video_type,poster_path,parts,linked_files) VALUES('v1','movie',?,?,?)").run(
      oldPoster,
      JSON.stringify([{ path: 'E:\\视频\\作品1\\1.mp4', label: 'P1', file_size: 10, duration_sec: 5 }]),
      JSON.stringify([{ path: 'E:\\视频\\作品1\\extra.srt', label: 'sub' }])
    )
    db.prepare('INSERT INTO video_discovery_artwork(url_hash,path) VALUES(?,?)').run('h1', oldPoster)

    const verify = (file: string) => {
      const probe = new DatabaseSync(file, { readOnly: true })
      try { assert.ok(probe.prepare("SELECT 1 FROM sqlite_master WHERE name='settings'").get()) }
      finally { probe.close() }
    }

    // Rejects nested target and non-empty target
    assert.throws(() => migrateVaultToDirectory(db, userData, nestedChild, userData, verify), /子目录|嵌套/)
    const nonEmpty = fixture()
    try {
      fs.writeFileSync(path.join(nonEmpty, 'keep.txt'), 'hi')
      assert.throws(() => migrateVaultToDirectory(db, userData, nonEmpty, userData, verify), /为空文件夹/)
    } finally { fs.rmSync(nonEmpty, { recursive: true, force: true }) }

    // Migrate with openWritableDb rewrites old Vault paths inside destDb
    const migrated = migrateVaultToDirectory(db, userData, targetVault, userData, verify, file => new DatabaseSync(file))
    assert.equal(migrated.vaultDir, targetVault)
    const destProbe = new DatabaseSync(path.join(targetVault, 'baoyi.db'), { readOnly: true })
    try {
      const movedMeta = destProbe.prepare("SELECT poster_path FROM video_meta WHERE resource_id='v1'").get() as { poster_path: string }
      const movedArt = destProbe.prepare("SELECT path FROM video_discovery_artwork WHERE url_hash='h1'").get() as { path: string }
      assert.equal(movedMeta.poster_path, path.join(targetVault, 'posters', 'p1.png'))
      assert.equal(movedArt.path, path.join(targetVault, 'posters', 'p1.png'))
    } finally { destProbe.close() }

    // Offline Vault detection when external Vault disappears
    fs.rmSync(targetVault, { recursive: true, force: true })
    const offline = resolveVaultDirectory(userData)
    assert.equal(offline.offlineVaultPath, targetVault)

    // Invalid prefix rejected; JSON columns remapped
    assert.throws(() => previewPathRemap(db, 'E', 'F:\\影音'), /完整盘符/)
    const preview = previewPathRemap(db, 'E:\\视频', 'G:\\影音')
    assert.ok(preview.totalMatches >= 4)
    const applied = applyPathRemap(db, 'E:\\视频', 'G:\\影音')
    assert.ok(applied.updated >= 4)
    const metaAfter = db.prepare("SELECT parts, linked_files FROM video_meta WHERE resource_id='v1'").get() as { parts: string; linked_files: string }
    assert.equal(JSON.parse(metaAfter.parts)[0].path, 'G:\\影音\\作品1\\1.mp4')
    assert.equal(JSON.parse(metaAfter.linked_files)[0].path, 'G:\\影音\\作品1\\extra.srt')

    // Cross-machine Vault asset self-healing (simulating missing path from old device)
    const newMachineVault = fixture()
    try {
      db.prepare("UPDATE video_meta SET poster_path = ? WHERE resource_id = 'v1'").run('Z:\\OldMachine\\Vault\\posters\\p1.png')
      fs.mkdirSync(path.join(newMachineVault, 'posters'), { recursive: true })
      fs.writeFileSync(path.join(newMachineVault, 'posters', 'p1.png'), Buffer.alloc(64, 9))
      const healed = healCrossMachineVaultAssetPaths(db, newMachineVault)
      assert.ok(healed >= 1)
      const healedMeta = db.prepare("SELECT poster_path FROM video_meta WHERE resource_id='v1'").get() as { poster_path: string }
      assert.equal(healedMeta.poster_path, path.join(newMachineVault, 'posters', 'p1.png'))
    } finally { fs.rmSync(newMachineVault, { recursive: true, force: true }) }

    // Prune >100 upgrade snapshots cleanly
    const snapVault = fixture()
    try {
      const stamp = Date.now()
      for (let i = 0; i < 105; i++) snapshotFixture(snapVault, stamp + i, 'upgrade')
      snapshotFixture(snapVault, stamp - 50, 'manual')
      const res = pruneUpgradeSnapshots(snapVault, 8)
      assert.equal(res.removed, 97)
      assert.equal(res.kept, 9)
    } finally { fs.rmSync(snapVault, { recursive: true, force: true }) }
  } finally {
    db.close()
    fs.rmSync(userData, { recursive: true, force: true })
    fs.rmSync(targetVault, { recursive: true, force: true })
  }
})

test('settings store validates yt_dlp_path/ffmpeg_path and normalize-bundles protects user 简介.md', async () => {
  const normRoot = fixture()
  const db = new DatabaseSync(':memory:')
  try {
    initSchema(db, KINDS)
    const updatedSettings = patchSettings(db, { yt_dlp_path: 'C:\\Tools\\yt-dlp.exe', ffmpeg_path: 'C:\\Tools\\ffmpeg.exe' })
    assert.equal(updatedSettings.yt_dlp_path, 'C:\\Tools\\yt-dlp.exe')
    assert.equal(getSettings(db).ffmpeg_path, 'C:\\Tools\\ffmpeg.exe')
    assert.throws(() => patchSettings(db, { yt_dlp_path: 'C:\\Windows\\System32\\cmd.exe' }), /yt-dlp/)
    patchSettings(db, { yt_dlp_path: '', ffmpeg_path: '' })

    const workDir = path.join(normRoot, 'UserWork')
    fs.mkdirSync(workDir, { recursive: true })
    fs.writeFileSync(path.join(workDir, 'ep1.mp4'), Buffer.alloc(64, 1))
    const userNotes = '# 我自己写的学习笔记，绝不能被删除'
    fs.writeFileSync(path.join(workDir, '简介.md'), userNotes, 'utf8')
    const managedHash = createHash('sha256').update('old-generated-content').digest('hex')
    const bundleId = '11111111-2222-3333-4444-555555555555'
    fs.writeFileSync(path.join(workDir, 'baoyi.json'), JSON.stringify({
      schema_version: 1, bundle_id: bundleId, work: { title: 'UserWork', type: 'movie', sources: [] },
      items: [], managed_files: { '简介.md': managedHash }
    }), 'utf8')
    db.prepare("INSERT INTO resource (id, kind, path, file_name, name_zh, category, created_at, updated_at) VALUES ('norm-1', 'video', ?, 'UserWork', 'UserWork', '其他', 1, 1)").run(workDir)
    db.prepare("INSERT INTO video_meta (resource_id, video_type, media_kind) VALUES ('norm-1', 'movie', 'video')").run()
    db.prepare("INSERT INTO video_directories (resource_id, directory_path, root, relative_path, bundle_id, created_at, updated_at) VALUES ('norm-1', ?, ?, 'UserWork', ?, 1, 1)").run(workDir, normRoot, bundleId)
    const prev = previewVideoBundleNormalization(db, ['norm-1'])
    assert.equal(prev.needsWork, 0, 'user-modified 简介.md must NOT be flagged for deletion')
    assert.equal(fs.readFileSync(path.join(workDir, '简介.md'), 'utf8'), userNotes)

    // Replace with BaoYi-managed exact hash and confirm safe cleanup after manifest persist
    fs.writeFileSync(path.join(workDir, '简介.md'), 'old-generated-content', 'utf8')
    const prev2 = previewVideoBundleNormalization(db, ['norm-1'])
    assert.equal(prev2.needsWork, 1)
    const appliedNorm = await applyVideoBundleNormalization(db, ['norm-1'])
    assert.equal(appliedNorm.legacyCleaned, 1)
    assert.equal(fs.existsSync(path.join(workDir, '简介.md')), false)

    // Verify 0.20.29 settings hardening: ink themes, image_*_root guards & video_ignored_issues prototype guard
    const inkLight = patchSettings(db, { theme: 'ink-light' })
    assert.equal(inkLight.theme, 'ink-light')
    const inkDark = patchSettings(db, { theme: 'ink-dark' })
    assert.equal(inkDark.theme, 'ink-dark')
    assert.throws(() => patchSettings(db, { image_comic_root: path.parse(normRoot).root }), /磁盘根目录/)
    assert.throws(() => patchSettings(db, { image_photo_root: 'C:\\Photos\\..\\Secret' }), /绝对路径/)
    const validComicRoot = path.join(normRoot, 'comics')
    fs.mkdirSync(validComicRoot, { recursive: true })
    assert.equal(patchSettings(db, { image_comic_root: validComicRoot }).image_comic_root, validComicRoot)
    const rawIgnored = JSON.parse('{"__proto__":["poster"],"constructor":["poster"],"prototype":["poster"],"v1":["poster","poster","files","invalid_key","*"]}')
    const ignored = patchSettings(db, { video_ignored_issues: rawIgnored }).video_ignored_issues
    assert.ok(ignored)
    assert.equal(Object.prototype.hasOwnProperty.call(ignored, '__proto__'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(ignored, 'constructor'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(ignored, 'prototype'), false)
    assert.deepEqual(ignored.v1, ['poster', 'files', '*'])
    // Verify image_library_root + image_comic_root participate in path remap & instant bound folder list
    const validUnifiedImgRoot = path.join(normRoot, 'pictures')
    fs.mkdirSync(validUnifiedImgRoot, { recursive: true })
    assert.equal(patchSettings(db, { image_library_root: validUnifiedImgRoot }).image_library_root, validUnifiedImgRoot)
    const { collectModuleFolders } = await import('../electron/services/storage/storage-usage.ts')
    const instantBound = collectModuleFolders(db)
    assert.ok(instantBound.some(m => m.path === validUnifiedImgRoot && m.module === 'image' && m.role.includes('图库总根目录')))
    const usage = await readModuleFoldersUsage(db)
    assert.ok(usage.some(m => m.path === validComicRoot && m.module === 'image' && m.label === '图片 / 漫画'))
    const remapped = applyPathRemap(db, normRoot, path.join(normRoot, 'moved'))
    assert.ok(remapped.updated >= 2)
    assert.equal(getSettings(db).image_comic_root, path.join(normRoot, 'moved', 'comics'))
    assert.equal(getSettings(db).image_library_root, path.join(normRoot, 'moved', 'pictures'))

    // Verify 0.20.32 hardening: image_library_root validation, drive-root remap normalization, hidden/recycled exclusion
    assert.throws(() => patchSettings(db, { image_library_root: path.parse(normRoot).root }), /磁盘根目录/)
    assert.throws(() => patchSettings(db, { image_library_root: 'C:\\Pictures\\..\\Escape' }), /绝对路径/)
    assert.equal(remapPathValue('E:\\图库', 'E:\\图库', 'F:\\'), 'F:\\')
    const hiddenDir = path.join(normRoot, 'hidden-comic-group')
    const recycledDocDir = path.join(normRoot, 'recycled-doc-dir')
    db.prepare(`INSERT INTO image_groups (id, name, sort_order, hidden, item_type, directory) VALUES (?, ?, 0, 1, 'comic', ?)`).run('g-hidden', 'Secret', hiddenDir)
    db.prepare(`INSERT INTO resource (id, kind, path, file_name, source_dir, created_at, updated_at) VALUES (?, 'document', ?, 'a.pdf', ?, ?, ?)`).run('doc-recycled', path.join(recycledDocDir, 'a.pdf'), recycledDocDir, Date.now(), Date.now())
    db.prepare(`INSERT INTO document_recycle (id, resource_id, state, created_at, expires_at, payload) VALUES (?, 'doc-recycled', 'recycled', ?, ?, '{}')`).run('00000000-0000-4000-8000-000000000001', Date.now(), Date.now() + 1000)
    const filteredBound = collectModuleFolders(db)
    assert.equal(filteredBound.some(m => m.path === hiddenDir), false)
    assert.equal(filteredBound.some(m => m.path === recycledDocDir), false)
  } finally {
    db.close()
    fs.rmSync(normRoot, { recursive: true, force: true })
  }
})
