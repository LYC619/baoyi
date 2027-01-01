/**
 * 独立离线回归验证：覆盖 2026-11-28 代码审查确认的 4 项修复（BAOYI-001 ~ BAOYI-004）。
 * 全程使用内存 SQLite、模拟 fetch 与临时 WAV 文件，不触碰真实用户目录或网络。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { DatabaseSync } from 'node:sqlite'
import { transform } from 'esbuild'
import { compileScript, parse } from '@vue/compiler-sfc'
import * as Vue from 'vue'
import { tr } from '../src/i18n/core.ts'
import { markdownLines, toggleMarkdownTask } from '../src/utils/game-notes.ts'
import { GAME_NOTES_SQL, listGameNotes, removeGameNote, saveGameNote } from '../electron/kinds/game/notes.ts'
import { clearSearchCache, search, searchCached, testSearch } from '../electron/services/network/searchService.ts'
import { clearTmdbCache, testTmdb, tmdbDetail } from '../electron/kinds/video/tmdb.ts'
import { readContainerInfo } from '../electron/kinds/video/mediainfo.ts'
import { createRendererLoader } from './helpers/renderer-harness.ts'
import {
  cloneDefaultPrivacyRules,
  DEFAULT_PRIVACY_RULES,
  getPrivacyPolicy,
  isAdultVideoSourcesHidden,
  isOnlineComicsHidden,
  isResourceVisible,
  policyFingerprint,
  sanitizePrivacyRules
} from '../electron/services/privacy/policy.ts'
import { isPrivateOrLoopbackHost } from '../electron/services/network/url-policy.ts'
import { assertSafeUserDirectory, isSafeLocalExecutablePath } from '../electron/services/system/safe-dir.ts'
import { videoPatch } from '../electron/ipc/validate.ts'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { ALL_APP_MODULES, getEnabledModules, getSettings, patchSettings, sanitizeEnabledModules } from '../electron/services/storage/settings-store.ts'
import { ModulePreferences } from '../electron/workspace/preferences.ts'

async function verifyGameNotesFixes(): Promise<void> {
  const source = fs.readFileSync(new URL('../src/components/game/GameNotes.vue', import.meta.url), 'utf8')
  const compiled = compileScript(parse(source).descriptor, { id: 'audit-20261128-notes', inlineTemplate: false }).content
  const js = (await transform(compiled, { loader: 'ts', format: 'cjs' })).code

  const db = new DatabaseSync(':memory:')
  db.exec("CREATE TABLE resource(id TEXT PRIMARY KEY, kind TEXT); INSERT INTO resource VALUES('audit-game','game');")
  db.exec(GAME_NOTES_SQL)

  const mount = (storage: Map<string, string>, saves: string[]) => {
    const hooks: Array<() => void> = []
    const mocks: Record<string, unknown> = {
      vue: { ...Vue, onBeforeUnmount: (fn: () => void) => hooks.push(fn) },
      '../../i18n/index.ts': { tr },
      '@/composables/useDialog': { confirmDialog: async () => true },
      '@/composables/useToast': { useToast: () => ({ error: (m: string) => { throw new Error(m) } }) },
      '@/utils': { errorMessage: String, formatDateTime: String },
      '@/utils/game-notes': { markdownLines, toggleMarkdownTask },
      'lucide-vue-next': {},
      './GameMarkdown.vue': {},
      '@/components/library/LibraryToolbarMenu.vue': {}
    }
    const mod: { exports: { default?: any } } = { exports: {} }
    const ctx = {
      module: mod,
      exports: mod.exports,
      require: (name: string) => {
        if (name in mocks) return mocks[name]
        throw new Error(`Unexpected require: ${name}`)
      },
      Buffer,
      console,
      Error,
      AbortController,
      setTimeout,
      clearTimeout,
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k)
      },
      window: {
        baoyi: {
          game: {
            notes: {
              list: async (id: string) => listGameNotes(db, id),
              save: async (id: string, input: any) => {
                const saved = saveGameNote(db, id, input)
                saves.push(saved.body)
                return saved
              },
              remove: async (id: string, noteId: string, expectedUpdatedAt: number) =>
                removeGameNote(db, id, noteId, expectedUpdatedAt)
            }
          }
        }
      }
    }
    vm.runInNewContext(js, ctx, { filename: 'GameNotes.vue' })
    const scope = Vue.effectScope()
    const state = scope.run(() => mod.exports.default.setup({ gameId: 'audit-game' }, { expose() {}, emit() {} }))
    return { state, unmount: () => { for (const h of hooks) h(); scope.stop() } }
  }

  try {
    const noteA = saveGameNote(db, 'audit-game', { title: 'Note A', body: 'old text' })
    const noteB = saveGameNote(db, 'audit-game', { title: 'Note B', body: 'second note' })
    const storage = new Map<string, string>()
    const saves: string[] = []

    // BAOYI-001: 编辑后在 500ms 自动保存前点击当前笔记 + 离开页面，不回退编辑器也不覆盖数据库
    const m1 = mount(storage, saves)
    await new Promise(setImmediate)
    await Vue.nextTick()
    const clickedCurrent = m1.state.notes.value[0]
    assert.equal(m1.state.body.value, 'old text')
    m1.state.body.value = 'important new edit'
    m1.state.edited()
    await m1.state.choose(clickedCurrent)
    assert.equal(m1.state.body.value, 'important new edit')
    assert.equal(listGameNotes(db, 'audit-game').find((n) => n.id === noteA.id)!.body, 'important new edit')
    m1.unmount()
    await new Promise(setImmediate)
    assert.equal(listGameNotes(db, 'audit-game').find((n) => n.id === noteA.id)!.body, 'important new edit')
    assert.deepEqual(saves, ['important new edit'])
    assert.equal(storage.size, 0)

    // BAOYI-001 跨笔记切换：传入旧对象引用时，flush 后按稳定 id 从最新 notes 集合重新取值
    const m2 = mount(storage, saves)
    await new Promise(setImmediate)
    await Vue.nextTick()
    const staleA = m2.state.notes.value.find((n: any) => n.id === noteA.id)
    m2.state.body.value = 'edited before cross switch'
    m2.state.edited()
    await m2.state.choose(noteB)
    assert.equal(m2.state.selected.value, noteB.id)
    assert.equal(m2.state.body.value, 'second note')
    await m2.state.choose(staleA)
    assert.equal(m2.state.selected.value, noteA.id)
    assert.equal(m2.state.body.value, 'edited before cross switch')
    m2.unmount()
    await new Promise(setImmediate)
    console.log('PASS BAOYI-001 GameNotes current-note click, unmount and stale cross-switch')

    // BAOYI-002: 冲突后确认重新读取，清除活动草稿；再次点击或切换回来保持库内版本且不复发冲突
    const m3 = mount(storage, saves)
    await new Promise(setImmediate)
    await Vue.nextTick()
    const latestA = listGameNotes(db, 'audit-game').find((n) => n.id === noteA.id)!
    saveGameNote(db, 'audit-game', {
      id: latestA.id,
      title: latestA.title,
      body: 'new version saved elsewhere',
      expectedUpdatedAt: latestA.updated_at
    })
    m3.state.body.value = 'local conflicting draft'
    m3.state.edited()
    assert.equal(await m3.state.flush(), false)
    assert.equal(m3.state.conflict.value, true)
    await m3.state.reload()
    assert.equal(m3.state.body.value, 'new version saved elsewhere')
    assert.equal(m3.state.conflict.value, false)
    assert.equal(storage.get(`baoyi-game-note-draft:audit-game:${noteA.id}`), undefined)
    await m3.state.choose(m3.state.notes.value.find((n: any) => n.id === noteA.id))
    assert.equal(m3.state.body.value, 'new version saved elsewhere')
    assert.equal(m3.state.conflict.value, false)
    await m3.state.choose(noteB)
    await m3.state.choose(m3.state.notes.value.find((n: any) => n.id === noteA.id))
    assert.equal(m3.state.body.value, 'new version saved elsewhere')
    assert.equal(m3.state.conflict.value, false)
    m3.unmount()
    await new Promise(setImmediate)
    console.log('PASS BAOYI-002 GameNotes conflict reload clears active draft on reselect and switch-back')
  } finally {
    db.close()
  }
}

async function verifySearchAndTmdbCacheFixes(): Promise<void> {
  const originalFetch = globalThis.fetch
  const requests: string[] = []
  clearSearchCache()
  clearTmdbCache()
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      requests.push(url)
      if (url.startsWith('https://bad.example.invalid/')) return new Response('invalid endpoint', { status: 503 })
      if (url.includes('tmdb-bad.example.invalid') || url.includes('api_key=synthetic-bad')) {
        return new Response('invalid key', { status: 401 })
      }
      if (url.includes('/3/movie/278')) {
        return new Response(JSON.stringify({ id: 278, title: 'Fixture', release_date: '1994-01-01' }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ results: [{ title: 'Synthetic result', url: 'https://example.invalid/result', content: 'fixture' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    // 搜索连接测试：绕过缓存 + 常规搜索按端点与凭据摘要隔离
    const goodSearch = { enabled: true, provider: 'searxng' as const, api_key: '', endpoint: 'https://good.example.invalid' }
    const badSearch = { enabled: true, provider: 'searxng' as const, api_key: '', endpoint: 'https://bad.example.invalid' }
    assert.equal((await testSearch(goodSearch)).ok, true)
    assert.equal((await testSearch(badSearch)).ok, false)
    assert.equal((await testSearch(goodSearch)).ok, true)
    assert.equal(requests.length, 3)

    assert.equal((await search('7-Zip', goodSearch)).length, 1)
    assert.equal(searchCached('7-Zip', goodSearch), true)
    assert.equal(searchCached('7-Zip', badSearch), false)
    assert.equal(searchCached('7-Zip', { ...goodSearch, api_key: 'different-secret' }), false)
    await search('7-Zip', goodSearch)
    assert.equal(requests.length, 4)

    // TMDB 连接测试：绕过缓存 + 常规详情按域名与凭据摘要隔离
    const goodTmdb = { enabled: true, api_key: 'synthetic-good', api_domain: 'tmdb-good.example.invalid', image_domain: '' }
    const badTmdb = { enabled: true, api_key: 'synthetic-bad', api_domain: 'tmdb-bad.example.invalid', image_domain: '' }
    assert.equal((await testTmdb(goodTmdb)).ok, true)
    assert.equal((await testTmdb(badTmdb)).ok, false)
    assert.equal((await testTmdb(goodTmdb)).ok, true)
    assert.equal(requests.length, 7)

    assert.equal((await tmdbDetail(goodTmdb, 'movie', 278))?.id, 278)
    await tmdbDetail(goodTmdb, 'movie', 278)
    assert.equal(requests.length, 8)
    await assert.rejects(() => tmdbDetail(badTmdb, 'movie', 278), /401/)
    assert.equal(requests.length, 9)
    await assert.rejects(() => tmdbDetail({ ...goodTmdb, api_key: 'synthetic-bad' }, 'movie', 278), /401/)
    assert.equal(requests.length, 10)

    // 配置保存变更时主动失效对应缓存
    let searchClears = 0
    let tmdbClears = 0
    let settings: Record<string, any> = { language: 'zh-CN', hide_hentai: false }
    const handlers = new Map<string, (...args: any[]) => any>()
    const mocks: Record<string, unknown> = {}
    for (const dep of [
      '../archive/library.ts', '../kinds/software/aiService', '../services/storage/identify-records.ts',
      '../kinds/software/db.ts', '../services/taxonomy/taxonomy-store.ts', '../services/storage/task-records.ts',
      '../services/storage/portable', '../services/network/proxy', '../services/network/online-network.ts',
      '../services/network/proxy-rules.ts'
    ]) mocks[dep] = {}
    Object.assign(mocks, {
      electron: { app: { getPath: () => '/isolated-fixture', getPreferredSystemLanguages: () => ['zh-CN'] }, dialog: {} },
      '../kinds/video/tmdb': { clearTmdbCache: () => { tmdbClears++ }, testTmdb },
      '../services/network/searchService': { clearSearchCache: () => { searchClears++ }, testSearch },
      './library-backup.ts': { assertLibraryIdle() {} },
      '../services/system/lifecycle.ts': { stopServices: async () => {} },
      '../services/storage/reset-files.ts': { removeProfileEntry: async () => {} },
      '../services/storage/database': { getDb: () => ({}), resetData: () => 'ok' },
      '../services/storage/settings-store.ts': {
        ALL_APP_MODULES: ['project', 'software', 'game', 'video', 'image', 'document'],
        getSettings: () => settings,
        patchSettings: (_db: unknown, patch: Record<string, unknown>) => { settings = { ...settings, ...patch }; return settings }
      },
      '../services/privacy/policy.ts': {
        buildPrivacyPolicy: (enabled: boolean) => ({ enabled, rules: DEFAULT_PRIVACY_RULES, fingerprint: enabled ? 'p_mock' : 'all', hasPluginTable: false }),
        getPrivacyPolicy: () => ({ enabled: Boolean(settings.hide_hentai), rules: DEFAULT_PRIVACY_RULES, fingerprint: settings.hide_hentai ? 'p_mock' : 'all', hasPluginTable: false }),
        isAdultVideoSourcesHidden: (p: { enabled: boolean }) => p.enabled,
        isOnlineComicsHidden: (p: { enabled: boolean }) => p.enabled
      },
      '../kinds/image/protocol.ts': { clearImageThumbnailCache() {} },
      '../kinds/image/download-target.ts': { validateDownloadRoot: async () => '' },
      '../kinds/game/organize.ts': { validateGameOrganizeRoot: async () => '' },
      '../services/network/builtin-pool-updater.ts': { mergeCloudflarePool: (a: any) => a, mergeJmApiHosts: (a: any) => a, parseCustomIps: () => [], refreshBuiltinNetworkPool: async () => ({}) },
      '../services/hanime/hanime-browser.ts': { createHanimeBrowser: () => ({ close() {} }) },
      './archive.ts': { closeArchiveAssistant: async () => {} },
      './video-preview.ts': { closeVideoPreview() {} },
      './comic-ingest.ts': { reopenComicIngest() {}, stopComicIngest: async () => {} }
    })
    const load = createRendererLoader(mocks)
    load('electron/ipc/system.ts').registerSystemIpc(
      () => ({}),
      { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn), on() {} },
      { activity: { reset: (a: () => unknown) => a() }, send() {}, resetVideoHistory() {}, imageSource: { stop() {}, reset() {} }, resetComic: async () => {}, refreshLanPrivacy() {} }
    )
    await handlers.get('settings:patch')!(null, { search: badSearch })
    assert.equal(searchClears, 1)
    assert.equal(tmdbClears, 0)
    await handlers.get('settings:patch')!(null, { tmdb: badTmdb })
    assert.equal(searchClears, 1)
    assert.equal(tmdbClears, 1)
    console.log('PASS BAOYI-003 search and TMDB connection tests bypass cache, isolate config keys and clear on save')
  } finally {
    globalThis.fetch = originalFetch
    clearSearchCache()
    clearTmdbCache()
  }
}

async function verifyMediaInfoConcurrencyFix(): Promise<void> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'baoyi-mediainfo-audit-'))
  const wave = (seconds: number, rate: number) => {
    const n = seconds * rate * 2
    const b = Buffer.alloc(44 + n)
    b.write('RIFF', 0)
    b.writeUInt32LE(36 + n, 4)
    b.write('WAVEfmt ', 8)
    b.writeUInt32LE(16, 16)
    b.writeUInt16LE(1, 20)
    b.writeUInt16LE(1, 22)
    b.writeUInt32LE(rate, 24)
    b.writeUInt32LE(rate * 2, 28)
    b.writeUInt16LE(2, 32)
    b.writeUInt16LE(16, 34)
    b.write('data', 36)
    b.writeUInt32LE(n, 40)
    return b
  }
  try {
    const first = path.join(dir, 'one-second-8khz.wav')
    const second = path.join(dir, 'two-seconds-16khz.wav')
    const missing = path.join(dir, 'missing.wav')
    await fsp.writeFile(first, wave(1, 8000))
    await fsp.writeFile(second, wave(2, 16000))

    const serialFirst = await readContainerInfo(first)
    const serialSecond = await readContainerInfo(second)
    assert.equal(serialFirst?.duration_sec, 1)
    assert.equal(serialSecond?.duration_sec, 2)

    const concurrent = await Promise.all([
      readContainerInfo(first),
      readContainerInfo(second),
      readContainerInfo(missing),
      readContainerInfo(first),
      readContainerInfo(second)
    ])
    assert.deepEqual(concurrent[0], serialFirst)
    assert.deepEqual(concurrent[1], serialSecond)
    assert.equal(concurrent[2], null)
    assert.deepEqual(concurrent[3], serialFirst)
    assert.deepEqual(concurrent[4], serialSecond)
    console.log('PASS BAOYI-004 MediaInfo concurrent overlapping reads match serial baseline and survive errors')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

async function verify02035AuditFixes(): Promise<void> {
  // 1. Custom privacy policy rules, capping hidden_modules <= 4, SQL filtering & visibility
  const capped = sanitizePrivacyRules({
    hidden_modules: ['software', 'game', 'video', 'image', 'document'],
    video_categories: ['里番', '电影'],
    video_collections: ['私人分组'],
    show_titlebar_toggle: true
  })
  assert.equal(capped.hidden_modules.length, 4, 'at least one resource module must stay visible')
  assert.equal(capped.show_titlebar_toggle, true)
  assert.notEqual(policyFingerprint(true, capped), policyFingerprint(true, DEFAULT_PRIVACY_RULES))

  const db = new DatabaseSync(':memory:')
  try {
    initSchema(db as any, KINDS)
    const now = Date.now()
    db.prepare(`INSERT INTO resource(id,kind,path,created_at,updated_at,file_name,name_zh,category,tags) VALUES('v1','video','E:\\v1.mp4',?,?,'v1.mp4','片1','电影','[]')`).run(now, now)
    db.prepare(`INSERT INTO video_meta(resource_id,collection_name) VALUES('v1','常规')`).run()
    db.prepare(`INSERT INTO resource(id,kind,path,created_at,updated_at,file_name,name_zh,category,tags) VALUES('v2','video','E:\\v2.mp4',?,?,'v2.mp4','片2','电影','[]')`).run(now, now)
    db.prepare(`INSERT INTO video_meta(resource_id,collection_name) VALUES('v2','私人分组')`).run()
    db.prepare(`INSERT INTO resource(id,kind,path,created_at,updated_at,file_name,name_zh,category,tags) VALUES('g1','game','E:\\g1.exe',?,?,'g1.exe','游戏1','视觉小说','[]')`).run(now, now)
    db.prepare(`INSERT INTO game_meta(resource_id) VALUES('g1')`).run()

    patchSettings(db as any, {
      hide_hentai: true,
      privacy_rules: {
        ...DEFAULT_PRIVACY_RULES,
        video_categories: ['里番'],
        video_collections: ['私人分组'],
        game_categories: ['视觉小说'],
        hide_online_comics: false
      }
    })
    const policy = getPrivacyPolicy(db as any)
    assert.equal(policy.enabled, true)
    assert.equal(isResourceVisible(db as any, policy, 'v1'), true)
    assert.equal(isResourceVisible(db as any, policy, 'v2'), false, 'hidden video collection must be invisible')
    assert.equal(isResourceVisible(db as any, policy, 'g1'), false, 'hidden game category must be invisible')
    assert.equal(isAdultVideoSourcesHidden(policy), true)
    assert.equal(isOnlineComicsHidden(policy), false)

    // 2. Vault-persisted Document reader prefs (lineHeight, readerTheme: 'auto', pdfFit)
    const prefs = new ModulePreferences(db as any, () => ({ ai: { enabled: false, api_url: '', api_key: '', model: '' }, ai_profiles: [] }) as any)
    const saved = prefs.save('document', { fontSize: 19, lineHeight: 2.1, readerTheme: 'auto', pdfFit: 'page' })
    assert.equal(saved.fontSize, 19)
    assert.equal(saved.lineHeight, 2.1)
    assert.equal(saved.readerTheme, 'auto')
    assert.equal(saved.pdfFit, 'page')
    const reloaded = prefs.get('document')
    assert.equal(reloaded.readerTheme, 'auto')
    assert.equal(reloaded.pdfFit, 'page')

    // 2b. Independent enabled_modules setting: sanitization, canonical order, >=1 invariant & orthogonal to privacy
    assert.deepEqual(sanitizeEnabledModules(undefined), [...ALL_APP_MODULES])
    assert.deepEqual(sanitizeEnabledModules([]), [...ALL_APP_MODULES])
    assert.deepEqual(sanitizeEnabledModules(['personal', 'invalid']), [...ALL_APP_MODULES])
    assert.deepEqual(sanitizeEnabledModules(['document', 'project', 'document']), ['project', 'document'])
    patchSettings(db as any, { enabled_modules: ['video', 'project'] })
    assert.deepEqual(getEnabledModules(db as any), ['project', 'video'])
    assert.throws(() => patchSettings(db as any, { enabled_modules: [] }), /至少需要保留一个已启用的模块/)
    assert.throws(() => patchSettings(db as any, { enabled_modules: ['personal'] as any }), /至少需要保留一个已启用的模块/)
    assert.deepEqual(getEnabledModules(db as any), ['project', 'video'], 'failed patch must preserve prior enabled_modules')

    // 2c. R6 regression: disabling modules must never silently mutate or clear saved privacy_rules.hidden_modules
    patchSettings(db as any, {
      enabled_modules: ['project', 'game'],
      privacy_rules: { ...cloneDefaultPrivacyRules(), hidden_modules: ['game'] }
    })
    assert.throws(
      () => patchSettings(db as any, { enabled_modules: ['game'] }),
      /隐私隐藏/
    )
    const afterBlockedModulePatch = getSettings(db as any)
    assert.deepEqual(afterBlockedModulePatch.privacy_rules?.hidden_modules, ['game'], 'hidden_modules must stay untouched')
    assert.deepEqual(afterBlockedModulePatch.enabled_modules, ['project', 'game'], 'enabled_modules must stay untouched')

    // Also rejecting privacy_rules that would hide all enabled modules
    patchSettings(db as any, { enabled_modules: ['game', 'video'] })
    assert.throws(
      () => patchSettings(db as any, { privacy_rules: { ...cloneDefaultPrivacyRules(), hidden_modules: ['game', 'video'] } }),
      /至少保留一个/
    )
    assert.deepEqual(getSettings(db as any).privacy_rules?.hidden_modules, ['game'])
  } finally {
    db.close()
  }

  // 3. URL SSRF IPv4/IPv6/mapped/ULA/link-local/decimal blocking
  for (const blocked of [
    'localhost',
    'api.localhost',
    '127.0.0.1',
    '169.254.169.254',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    'fd12:3456:789a::1',
    'fc00::1',
    'fe80::1',
    'fe90::1',
    '2130706433',
    '0x7f000001'
  ]) {
    assert.equal(isPrivateOrLoopbackHost(blocked), true, `expected private/loopback blocked: ${blocked}`)
  }
  for (const allowed of ['example.com', '1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) {
    assert.equal(isPrivateOrLoopbackHost(allowed), false, `expected public host allowed: ${allowed}`)
  }

  // 4. Safe directory & executable anchoring
  assert.throws(() => assertSafeUserDirectory('C:\\', { label: '目标目录' }), /磁盘根目录/)
  assert.throws(() => assertSafeUserDirectory('C:\\Windows\\System32', { label: '目标目录' }), /系统目录/)
  assert.throws(() => assertSafeUserDirectory('\\\\evil-host\\share\\dir', { label: '目标目录' }), /网络共享/)
  assert.equal(isSafeLocalExecutablePath('\\\\evil\\share\\ffmpeg.exe', /^ffmpeg\.exe$/i), false)
  assert.equal(isSafeLocalExecutablePath('C:\\tools\\evil-ffmpeg.exe', /^ffmpeg\.exe$/i), false)

  // 5. videoPatch strips internal path/file columns
  const cleaned = videoPatch({
    name_zh: '安全片名',
    poster_path: 'C:\\Windows\\win.ini',
    thumbnail_path: 'C:\\evil.png',
    fanart_path: 'C:\\evil.jpg',
    parts: [{ path: 'C:\\evil.mp4' }],
    linked_files: [{ path: 'C:\\evil.txt' }],
    rating: 8.5,
    watch_status: 'watching'
  })
  assert.equal(cleaned.name_zh, '安全片名')
  assert.equal(cleaned.rating, 8.5)
  assert.equal('poster_path' in cleaned, false)
  assert.equal('thumbnail_path' in cleaned, false)
  assert.equal('fanart_path' in cleaned, false)
  assert.equal('parts' in cleaned, false)
  assert.equal('linked_files' in cleaned, false)
  console.log('PASS 0.20.35 custom privacy engine, Vault reader prefs, SSRF IPv6/mapped policy, safe-dir & videoPatch')
}

await verifyGameNotesFixes()
await verifySearchAndTmdbCacheFixes()
await verifyMediaInfoConcurrencyFix()
await verify02035AuditFixes()
