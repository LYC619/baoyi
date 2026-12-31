import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { initSchema, SCHEMA_VERSION, type SqlDb } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import * as video from '../electron/kinds/video/db.ts'
import { videoTaxonomy, editVideoTaxonomy } from '../electron/kinds/video/taxonomy-settings.ts'
import { fillVideoSystem } from '../electron/kinds/video/prompts.ts'
import { VIDEO_CATEGORIES } from '../electron/kinds/video/taxonomy.ts'
import { listCategories, upsertCategory } from '../electron/services/taxonomy/taxonomy-store.ts'
import { emptyFacts } from '../electron/kinds/video/facts.ts'
import { buildVideoTools } from '../electron/kinds/video/tools.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http, { type IncomingMessage } from 'node:http'
import { registerVideoAsset, reconcileVideoDirectoryMissing, upsertVideoDirectory } from '../electron/kinds/video/library.ts'
import { buildManagedReidentifyCandidate } from '../electron/kinds/video/local-sync.ts'
import { clearVideoWatchHistory, listVideoWatchHistory, recordVideoWatchHistory, removeVideoWatchHistory } from '../electron/kinds/video/watch-history.ts'
import { HANIME_TAG_GROUPS, itemMatchesHanimeTag } from '../src/utils/hanime-tag-groups.ts'
import { registerVideoContent } from '../electron/kinds/video/registration.ts'
import { previewVideoRemoval, applyVideoRemoval, bulkUpdateVideos } from '../electron/kinds/video/management.ts'
import { readVideoListState } from '../electron/kinds/video/list-state.ts'
import { VideoPreviewService } from '../electron/kinds/video/preview.ts'
import { previewVideoOrganize } from '../electron/kinds/video/organize.ts'
import { isRemoteVideoPath, makeRemoteVideoPath, parseRemoteVideoPath } from '../electron/kinds/video/remote-path.ts'
import { ArchiveLibrary } from '../electron/archive/library.ts'
import { createDiscoveryCatalogue } from '../electron/kinds/video/discovery/catalogue.ts'
import { LanMediaServer, assToWebVtt, parseByteRange, srtToWebVtt } from '../electron/services/network/lan-media-server.ts'
import { encodeQrMatrix, renderQrCodeSvg } from '../src/utils/qrcode-svg.ts'

let passed = 0; let failed = 0
async function test(name: string, run: (db: SqlDb) => void | Promise<void>) {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON'); initSchema(db, KINDS)
    await run(db); passed++
  } catch (error) { failed++; console.error('FAIL', name, error instanceof Error ? error.message : error) }
  finally { db.close() }
}
function payload(name: string, extra: Record<string, unknown> = {}): video.VideoPayload {
  return {
    path: `D:\\fixture\\${name}.mp4`, video_type: 'movie', name_zh: name, name_en: '', summary: '',
    description: '', category: '其他', tags: ['共同'], official_url: '', source_dir: 'D:\\fixture', file_size: 100,
    year: 0, end_year: 0, rating: 0, duration_sec: 0, resolution: '', video_codec: '', source: '', release_group: '',
    audio_tracks: [], subtitle_tracks: [], parts: [], linked_files: [], tmdb_id: '', imdb_id: '', douban_id: '', douban_rating: 0,
    poster_path: '', fanart_path: '', episodes: [], ...extra
  }
}
await test('default views, searches, watch states and counts exclude hentai', db => {
  video.insertVideo(db, payload('普通'))
  video.insertVideo(db, payload('里番样本', { category: '里番', hanime_tags: ['站方'] }))
  for (const q of [{}, { keyword: '样本' }, { type: 'movie' }, { status: 'unwatched' }, { tag: '共同' }]) {
    assert.ok(video.listVideos(db, q as any).every(x => x.category !== '里番'))
  }
  const counts = video.videoCounts(db) as any
  assert.equal(counts.all, 1); assert.equal(counts.type.movie, 1); assert.equal(counts.status.unwatched, 1)
  assert.equal(counts.hentai, 1)
  assert.equal(counts.categories.find((c:any)=>c.name==='里番').count,1)
})
await test('explicit hentai type and its site tags work; hide setting still wins', db => {
  video.insertVideo(db, payload('普通'))
  video.insertVideo(db, payload('样本', { category: '里番', hanime_tags: ['站方'] }))
  assert.deepEqual(video.listVideos(db, { type: 'hentai' } as any).map(x => x.name_zh), ['样本'])
  assert.equal(video.listVideos(db, { type: 'hentai', tag: '站方' } as any).length, 1)
  assert.equal(video.listVideos(db, { type: 'hentai' } as any, true).length, 0)
  assert.equal((video.videoCounts(db, true) as any).hentai, 0)
})
await test('collection membership is persisted, queried, scoped and user-protected', db => {
  const item = video.insertVideo(db, payload('普通', { collection_name: '  系列合集  ' }))
  video.insertVideo(db, payload('其他作品', { collection_name: '另一个分组' }))
  video.insertVideo(db, payload('样本', { collection_name: '系列合集', category: '里番' }))
  assert.equal((video.getVideo(db, item.id) as any).collection_name, '')
  video.updateVideo(db,item.id,{collection_name:'系列合集'})
  assert.equal(video.listVideos(db, { collection: '系列合集' } as any).length, 1)
  assert.deepEqual((video.videoCounts(db) as any).collections.find((x: any) => x.name === '系列合集'), { name: '系列合集', count: 1 })
  assert.equal((video.videosUnder(db, 'D:\\fixture')[0] as any).collection_name, '系列合集')
  video.updateVideo(db, item.id, { collection_name: '用户分组' } as any)
  video.insertVideo(db, payload('普通', { collection_name: '模型分组' }))
  assert.equal((video.getVideo(db, item.id) as any).collection_name, '用户分组')
  video.updateVideo(db, item.id, { collection_name: '' } as any)
  assert.equal((video.getVideo(db, item.id) as any).collection_name, '')
})
await test('agent can register a recording with a collection without database IDs', async db => {
  const facts = { ...emptyFacts(), path: 'D:\\fixture\\培训录屏.mp4', dir: 'D:\\fixture', title_zh: '培训录屏' }
  const tools = buildVideoTools({ facts, db, tagPool: [], searchConfig: {} as any, tmdbConfig: {} as any }, ['其他'], false, false)
  const register = tools.find(x => x.name === 'register_video')!
  assert.ok(!(register.parameters as any).properties.collection_name)
  assert.doesNotMatch((register.parameters as any).properties.category.description,/按地区和形态/)
  await register.execute({ name_zh: '培训录屏', category: '其他', collection_name: '培训', summary: '培训录像' })
  const [item] = video.listVideos(db)
  assert.equal(item.name_zh, '培训录屏'); assert.equal((item as any).collection_name, ''); assert.equal(item.tmdb_id, '')
})
await test('remote poster source survives local caching and future rescans', db => {
  const item = video.insertVideo(db, payload('普通', { poster_path: '/original.jpg' }))
  video.updateVideo(db, item.id, { poster_path: 'C:\\cache\\poster.jpg' })
  assert.equal((video.getVideo(db, item.id) as any).poster_source, '/original.jpg')
  video.insertVideo(db, payload('普通', { poster_path: '/fresh.jpg' }))
  assert.equal(video.getVideo(db, item.id)?.poster_path, 'C:\\cache\\poster.jpg')
  assert.equal((video.getVideo(db, item.id) as any).poster_source, '/fresh.jpg')
})
await test('adding another work to an owned folder keeps the original identity and watch state', db => {
  const original = payload('Alpha', { path: 'D:\\fixture', parts: [{ path: 'D:\\fixture\\Alpha.mp4', label: '', file_size: 100, duration_sec: 1 }] })
  const first = video.insertVideo(db, original)
  video.updateVideo(db, first.id, { watch_status: 'watched', collection_name: '用户分组' } as any)
  const rescanned = video.insertVideo(db, { ...original, path: 'D:\\fixture\\Alpha.mp4' })
  assert.equal(rescanned.id, first.id); assert.equal(rescanned.created, false)
  video.insertVideo(db, payload('Beta'))
  assert.equal(video.listVideos(db).length, 2)
  assert.equal(video.getVideo(db, first.id)?.watch_status, 'watched')
  assert.equal(video.getVideo(db, first.id)?.collection_name, '用户分组')
})
await test('adding an earlier episode preserves the series identity and episode progress', db => {
  const ep2 = { season: 1, episode: 2, title: '', path: 'D:\\fixture\\Alpha.S01E02.mp4', file_size: 100, duration_sec: 1, air_date: 0 }
  const original = payload('Alpha', { path: ep2.path, video_type: 'series', episodes: [ep2] })
  const first = video.insertVideo(db, original)
  video.updateEpisode(db, video.listEpisodes(db, first.id)[0].id, { position_sec: 5 })
  const ep1 = { ...ep2, episode: 1, path: 'D:\\fixture\\Alpha.S01E01.mp4' }
  const rescanned = video.insertVideo(db, { ...original, path: ep1.path, episodes: [ep1, ep2] })
  assert.equal(rescanned.id, first.id)
  assert.equal(video.listVideos(db).length, 1)
  assert.equal(video.listEpisodes(db, first.id).find(e => e.episode === 2)?.position_sec, 5)
})
await test('new metadata migration is idempotent and keeps library data', db => {
  const item = video.insertVideo(db, payload('已有条目'))
  db.exec('DROP VIEW video; ALTER TABLE video_meta DROP COLUMN collection_name; ALTER TABLE video_meta DROP COLUMN poster_source;')
  initSchema(db, KINDS); initSchema(db, KINDS)
  assert.equal(video.getVideo(db, item.id)?.name_zh, '已有条目')
  assert.equal((video.getVideo(db, item.id) as any).collection_name, '')
})
await test('a failed episode transfer rolls back the new resource and preserves the old episode', db => {
  const episode = { season: 1, episode: 2, title: '', path: 'D:\\fixture\\Beta.S01E02.mp4', file_size: 100, duration_sec: 1, air_date: 0 }
  const first = video.insertVideo(db, payload('Merged', { path: 'D:\\fixture', video_type: 'series', episodes: [episode] }))
  const stored = video.listEpisodes(db, first.id)[0]
  video.updateEpisode(db, stored.id, { position_sec: 65 })
  db.exec("CREATE TEMP TRIGGER reject_episode_transfer BEFORE UPDATE OF resource_id ON episode BEGIN SELECT RAISE(ABORT, 'fixture failure'); END")
  assert.throws(() => video.insertVideo(db, payload('Beta', { path: episode.path, video_type: 'series', episodes: [episode] }), first.id), /fixture failure/)
  assert.equal(video.listVideos(db).length, 1)
  assert.equal(video.getEpisode(db, stored.id)?.resource_id, first.id)
  assert.equal(video.getEpisode(db, stored.id)?.position_sec, 65)
})
await test('LAN mobile watch server enforces token, PIN, hentai isolation, HTTP 206 byte ranges, SRT subtitles, and progress sync', async db => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-lan-test-'))
  try {
    const moviePath = path.join(tmpDir, 'SciFi.2026.mp4')
    const subPath = path.join(tmpDir, 'SciFi.2026.zh.srt')
    const hentaiPath = path.join(tmpDir, 'SecretEp1.mp4')
    const sampleBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz')
    fs.writeFileSync(moviePath, sampleBytes)
    fs.writeFileSync(subPath, '1\r\n00:00:01,250 --> 00:00:03,500\r\n你好，局域网同看\r\n')
    fs.writeFileSync(hentaiPath, sampleBytes)

    const movie = video.insertVideo(db, payload('星际漫游', { path: moviePath, category: '电影', file_size: sampleBytes.length }))
    const hentaiSeries = video.insertVideo(db, payload('私密番剧', {
      path: tmpDir,
      video_type: 'series',
      category: '里番',
      episodes: [{ season: 1, episode: 1, title: '第一话', path: hentaiPath, file_size: sampleBytes.length, duration_sec: 1200, air_date: 0 }]
    }))

    let hideHentaiSetting = false
    let changedId = ''
    const lan = new LanMediaServer({
      getDb: () => db,
      getSettings: () => ({ hide_hentai: hideHentaiSetting }),
      notifyLibraryChanged: (id) => { changedId = id ?? '' }
    })

    const st = await lan.start({ selectedIp: '127.0.0.1', allowHentai: false, pin: '246813' })
    try {
      assert.equal(st.running, true)
      assert.equal(st.hasPin, true)
      assert.equal(st.selectedIp, '127.0.0.1')
      await assert.rejects(lan.configure({ selectedIp: '0.0.0.0' }))
      assert.equal(lan.status().port, st.port)
      assert.match(assToWebVtt('[Events]\nFormat: Start, End, Text\nDialogue: 0:00:01.25,0:00:02.00,{\\i1}hello,world\\Nsecond'), /00:00:01\.250 --> 00:00:02\.000\nhello,world\nsecond/)
      const base = `http://127.0.0.1:${st.port}/s/${st.token}`

      // QR code matrix & SVG generation check
      const matrix = encodeQrMatrix(base)
      assert.ok(matrix.length >= 29 && matrix.length === matrix[0].length)
      assert.match(renderQrCodeSvg(base), /^<svg /)

      // Invalid token -> 404
      const badTokenRes = await fetch(`http://127.0.0.1:${st.port}/s/wrong-token/api/videos`)
      assert.equal(badTokenRes.status, 404)

      // Locked before PIN -> 401
      const lockedRes = await fetch(`${base}/api/videos`)
      assert.equal(lockedRes.status, 401)

      // Unlock with wrong PIN -> 401, right PIN -> 200 + auth proof
      const wrongPin = await fetch(`${base}/api/unlock`, { method: 'POST', body: JSON.stringify({ pin: '0000' }) })
      assert.equal(wrongPin.status, 401)
      const unlockRes = await fetch(`${base}/api/unlock`, { method: 'POST', body: JSON.stringify({ pin: '246813' }) })
      assert.equal(unlockRes.status, 200)
      const unlockJson = (await unlockRes.json()) as { ok: boolean; auth?: string }
      assert.ok(unlockJson.ok && unlockJson.auth === undefined, '会话凭证不再出现在响应体里')
      const setCookie = unlockRes.headers.get('set-cookie') ?? ''
      assert.match(setCookie, /HttpOnly/)
      assert.match(setCookie, /Max-Age=86400/)
      const cookie = setCookie.split(';')[0]
      const authed = { headers: { Cookie: cookie } }
      // 旧式 ?auth= 不再被接受
      assert.equal((await fetch(`${base}/api/videos?auth=x`)).status, 401)

      // List videos with allowHentai=false excludes hentai
      const list1 = (await (await fetch(`${base}/api/videos`, authed)).json()) as { items: Array<{ id: string }> }
      assert.deepEqual(list1.items.map((i) => i.id), [movie.id])

      // Enable allowHentai -> includes hentai unless global hide_hentai=true
      await lan.configure({ allowHentai: true })
      const list2 = (await (await fetch(`${base}/api/videos`, authed)).json()) as { items: Array<{ id: string }> }
      assert.equal(list2.items.length, 2)
      hideHentaiSetting = true
      const listHidden = (await (await fetch(`${base}/api/videos`, authed)).json()) as { items: Array<{ id: string }> }
      assert.deepEqual(listHidden.items.map((i) => i.id), [movie.id])
      hideHentaiSetting = false

      // Work detail, HTTP 206 Range byte slicing (for MX Player HW+ scrubbing), and SRT->VTT subtitle serving
      const detail = (await (await fetch(`${base}/api/videos/${movie.id}`, authed)).json()) as any
      // 外部播放器路径：签名地址不带 Cookie 也可访问；签名被篡改或挪到别的路径则拒绝
      assert.match(detail.targets[0].streamPath, /[?&]sig=/)
      const tampered = detail.targets[0].streamPath.replace(/sig=[^&]+/, 'sig=AAAA')
      assert.equal((await fetch(`http://127.0.0.1:${st.port}${tampered}`)).status, 401)
      assert.equal(detail.ok, true)
      assert.equal(detail.targets.length, 1)
      assert.equal(detail.targets[0].subtitles.length, 1)

      const rangeRes = await fetch(`http://127.0.0.1:${st.port}${detail.targets[0].streamPath}`, {
        headers: { Range: 'bytes=10-19' }
      })
      assert.equal(rangeRes.status, 206)
      assert.equal(rangeRes.headers.get('content-range'), `bytes 10-19/${sampleBytes.length}`)
      assert.equal(await rangeRes.text(), 'ABCDEFGHIJ')

      const vttRes = await fetch(`http://127.0.0.1:${st.port}${detail.targets[0].subtitles[0].vttUrl}`)
      assert.equal(vttRes.status, 200)
      const vttText = await vttRes.text()
      assert.match(vttText, /^WEBVTT/)
      assert.match(vttText, /00:00:01\.250 --> 00:00:03\.500/)

      // Two-way watch status & position sync back to SQLite
      const epId = video.listEpisodes(db, hentaiSeries.id)[0].id
      const syncRes = await fetch(`${base}/api/progress`, {
        method: 'POST',
        headers: { Cookie: cookie },
        body: JSON.stringify({ resourceId: hentaiSeries.id, episodeId: epId, watchStatus: 'watched', positionSec: 420 })
      })
      assert.equal(syncRes.status, 200)
      assert.equal(changedId, hentaiSeries.id)
      assert.equal(video.getEpisode(db, epId)?.watch_status, 'watched')
      assert.equal(video.getEpisode(db, epId)?.position_sec, 420)
      assert.equal(video.getVideo(db, hentaiSeries.id)?.watch_status, 'watched')

      assert.deepEqual(parseByteRange('bytes=0-9', 100), { start: 0, end: 9 })
      assert.equal(parseByteRange('bytes=200-300', 100), 'invalid')
      assert.match(srtToWebVtt('1\n00:01:02,345 --> 00:01:05,000\nHi'), /00:01:02\.345/)
    } finally {
      await lan.stop()
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
for (const change of ['privacy', 'token', 'pin', 'global'] as const) await test(`LAN revokes an active transfer after ${change} changes`, async db => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-lan-revoke-'))
  const clients: IncomingMessage[] = []
  let hideHentai = false
  const lan = new LanMediaServer({ getDb: () => db, getSettings: () => ({ hide_hentai: hideHentai }) })
  try {
    const file = path.join(root, 'private.mp4'), size = 32 * 1024 * 1024
    const fd = fs.openSync(file, 'w')
    try { fs.ftruncateSync(fd, size) } finally { fs.closeSync(fd) }
    const item = video.insertVideo(db, payload('Private fixture', { path: file, category: '里番', file_size: size }))
    const publicFile = path.join(root, 'public.mp4'), publicFd = fs.openSync(publicFile, 'w')
    try { fs.ftruncateSync(publicFd, size) } finally { fs.closeSync(publicFd) }
    const ordinary = video.insertVideo(db, payload('Public fixture', { path: publicFile, category: '电影', file_size: size }))
    const status = await lan.start({ selectedIp: '127.0.0.1', allowHentai: true })
    const origin = new URL(status.url).origin
    const detail = async (id: string) => (await (await fetch(`${status.url}/api/videos/${id}`)).json()) as any
    const pausedDownload = (url: string) => new Promise<{ response: IncomingMessage; finished: Promise<{ complete: boolean; bytes: number }> }>((resolve, reject) => {
      const req = http.get(url, { headers: change === 'global' ? { Range: 'bytes=0-' } : {} }, response => {
        clients.push(response)
        let bytes = 0
        const finished = new Promise<{ complete: boolean; bytes: number }>(done => response.once('close', () => done({ complete: response.complete, bytes })))
        response.on('error', () => { /* expected when access is revoked during a response */ })
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes === chunk.length) { response.pause(); resolve({ response, finished }) }
        })
      })
      req.on('error', reject)
      req.setTimeout(5000, () => req.destroy(new Error('fixture transfer timed out')))
    })
    const privateUrl = origin + (await detail(item.id)).targets[0].streamPath
    const active = await pausedDownload(privateUrl)
    const publicDownload = change === 'privacy' || change === 'global' ? await pausedDownload(origin + (await detail(ordinary.id)).targets[0].streamPath) : null
    if (change === 'privacy') await lan.configure({ allowHentai: false })
    if (change === 'token') await lan.configure({ rotateToken: true })
    if (change === 'pin') await lan.configure({ pin: '246813' })
    if (change === 'global') { hideHentai = true; lan.refreshPrivacy() }
    const deniedStatus = await new Promise<number | undefined>((resolve, reject) => {
      http.get(privateUrl, { agent: false }, response => {
        response.on('error', reject)
        response.on('end', () => resolve(response.statusCode))
        response.resume()
      }).on('error', reject)
    })
    assert.equal(deniedStatus, change === 'pin' ? 401 : 404)
    active.response.resume()
    const stopped = await active.finished
    assert.equal(stopped.complete, false, 'revocation must interrupt an already authorized response')
    assert.ok(stopped.bytes < size, 'the remaining private file must not be sent')
    if (publicDownload) {
      publicDownload.response.resume()
      assert.deepEqual(await publicDownload.finished, { complete: true, bytes: size }, 'ordinary videos remain available when private sharing is disabled')
    }
  } finally {
    for (const response of clients) response.destroy()
    await lan.stop()
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('baoyi-lan-revoke-'))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await test('LAN uses online episode copies and writes playback progress to the same episode', async db => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-lan-copies-'))
  const lan = new LanMediaServer({ getDb: () => db, getSettings: () => ({ hide_hentai: false }) })
  try {
    const first = path.join(root, 'first.mp4'), backup = path.join(root, 'second-copy.mp4')
    fs.writeFileSync(first, 'episode one'); fs.writeFileSync(backup, 'episode two copy')
    const item = video.insertVideo(db, payload('Series fixture', { path: root, video_type: 'series', episodes: [
      { season: 1, episode: 1, title: 'First', path: first, file_size: 11, duration_sec: 1200, air_date: 0 },
      { season: 1, episode: 2, title: 'Second', path: path.join(root, 'offline.mp4'), file_size: 16, duration_sec: 1200, air_date: 0 }
    ] }))
    const [ep1, ep2] = video.listEpisodes(db, item.id)
    registerVideoAsset(db, { resourceId: item.id, episodeId: ep2.id, path: backup })
    const status = await lan.start({ selectedIp: '127.0.0.1' })
    const detail = async () => (await (await fetch(`${status.url}/api/videos/${item.id}`)).json()) as any
    const mixed = await detail()
    assert.deepEqual(mixed.targets.map((t: any) => t.episodeId), [ep1.id, ep2.id])
    db.prepare('UPDATE episode SET path = ? WHERE id = ?').run(path.join(root, 'first-offline.mp4'), ep1.id)
    const offline = await detail()
    assert.equal(offline.targets.length, 1)
    const target = offline.targets[0]
    assert.equal(target.episodeId, ep2.id)
    assert.equal(target.title, 'Second')
    const stream = await fetch(new URL(target.streamPath, status.url), { headers: { Range: 'bytes=0-6' } })
    assert.equal(stream.status, 206); assert.equal(await stream.text(), 'episode')
    const sync = await fetch(`${status.url}/api/progress`, { method: 'POST', body: JSON.stringify({ resourceId: item.id, episodeId: target.episodeId, watchStatus: 'watched', positionSec: 420 }) })
    assert.equal(sync.status, 200); await sync.arrayBuffer()
    assert.equal(video.getEpisode(db, ep2.id)?.position_sec, 420)
    assert.equal(video.getEpisode(db, ep2.id)?.watch_status, 'watched')
    assert.equal(video.getEpisode(db, ep1.id)?.watch_status, 'unwatched')
    assert.notEqual(video.getVideo(db, item.id)?.watch_status, 'watched')
    // No request may bypass episode association through an old work-level asset key.
    const legacy = await fetch(`${status.url}/stream/${item.id}/asset-0/second-copy.mp4`)
    assert.equal(legacy.status, 404); await legacy.arrayBuffer()
    // The default remains preferred when it is available again.
    const restored = path.join(root, 'restored-default.mp4'); fs.writeFileSync(restored, 'preferred copy')
    db.prepare('UPDATE episode SET path = ? WHERE id = ?').run(restored, ep2.id)
    assert.equal((await detail()).targets[0].fileName, 'restored-default.mp4')
  } finally {
    await lan.stop()
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('baoyi-lan-copies-'))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await test('LAN PIN failure table prunes expired entries, caps size, and enforces global throttling', async () => {
  const lan = new LanMediaServer({ getDb: () => null as any, getSettings: () => ({ hide_hentai: false }) })
  const now = 1_000_000
  lan.recordPinFailureForTest('10.0.0.1', now - 1)
  lan.recordPinFailureForTest('10.0.0.2', now + 60_000)
  lan.prunePinFailures(now)
  assert.equal(lan.pinFailureCount, 1, '过期失败记录应被清理')
  for (let i = 0; i < 5000; i++) lan.recordPinFailureForTest('192.168.' + Math.floor(i / 256) + '.' + (i % 256), now + 60_000)
  lan.prunePinFailures(now, 1024)
  assert.ok(lan.pinFailureCount < 1024, '失败记录表应受上限约束')

  const throttled = new LanMediaServer({ getDb: () => null as any, getSettings: () => ({ hide_hentai: false }) })
  for (let i = 0; i < 8; i++) throttled.recordPinFailure('10.0.0.1', now)
  assert.equal(throttled.unlockThrottled('10.0.0.1', now), true, '单 IP 超限')
  assert.equal(throttled.unlockThrottled('10.0.0.2', now), false)
  for (let i = 0; i < 30; i++) throttled.recordPinFailure('10.1.' + i + '.1', now)
  assert.equal(throttled.unlockThrottled('10.9.9.9', now), true, '全局超限，换 IP 也拒绝')
  assert.equal(throttled.unlockThrottled('10.9.9.9', now + 61_000), false, '窗口滑过后恢复')
})

await test('LAN PIN policy, session proof TTL, and signed media paths tolerate URL re-encoding', async () => {
  const lan = new LanMediaServer({ getDb: () => null as any, getSettings: () => ({ hide_hentai: false }) }) as any
  assert.throws(() => lan.applyOptions({ pin: '1234' }), /至少 6 位/)
  lan.applyOptions({ pin: '' })
  lan.applyOptions({ pin: '135790' })
  assert.equal(lan.status().hasPin, true)

  const t0 = Date.now()
  const proof = lan.computeAuthProof(t0)
  assert.equal(lan.verifyAuthProof(proof, t0 + 1000), true)
  assert.equal(lan.verifyAuthProof(proof, t0 + LanMediaServer.SESSION_TTL_MS + 1), false, '过期拒绝')
  assert.equal(lan.verifyAuthProof('garbage', t0), false)

  const fileName = "[字幕组] 示例 (2026) O'Brien!.mp4"
  const p = `/s/${lan.status().token}/stream/a/b/${encodeURIComponent(fileName)}`
  const u = (pathname: string, q: string) => new URL('http://h' + pathname + '?' + q)
  const q = lan.signMediaPath(p, t0)
  assert.equal(lan.verifyMediaSignature(p, u(p, q), t0), true)
  // 外部播放器按 RFC 3986 重编码保留字符或使用小写十六进制百分号时仍应放行
  const rfcPath = p.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/'/g, '%27').replace(/!/g, '%21')
  const lowerHexPath = p.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())
  assert.equal(lan.verifyMediaSignature(rfcPath, u(rfcPath, q), t0), true, 'RFC 3986 重编码应通过')
  assert.equal(lan.verifyMediaSignature(lowerHexPath, u(lowerHexPath, q), t0), true, '小写百分号编码应通过')
  assert.equal(lan.verifyMediaSignature(`/s/${lan.status().token}/stream/a/b/other.mp4`, u(p, q), t0), false, '换路径拒绝')
  assert.equal(lan.verifyMediaSignature(p, u(p, q), t0 + LanMediaServer.MEDIA_SIG_TTL_MS + 1), false, '过期拒绝')
  assert.equal(lan.verifyMediaSignature(p, u(p, q.replace(/sig=[^&]+/, 'sig=AAAA')), t0), false, '篡改拒绝')

  for (let i = 0; i < 8; i++) lan.recordPinFailure('10.0.0.9', t0)
  assert.equal(lan.unlockThrottled('10.0.0.9', t0), true)
  lan.applyOptions({ rotateToken: true })
  assert.equal(lan.verifyAuthProof(proof, t0 + 1000), false, '轮换后旧凭证失效')
  assert.equal(lan.verifyMediaSignature(p, u(p, q), t0), false, '轮换后签名失效')
  assert.equal(lan.unlockThrottled('10.0.0.9', t0), false, '轮换后重置旧限流状态')
})

await test('v34 dual-state lifecycle: remote -> partial -> local -> release-local -> remote keeps resource.id, progress, notes and sources', async db => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-dual-state-'))
  try {
    // 1. 虚拟路径工具校验
    const vp = makeRemoteVideoPath('Hanime', '408317')
    assert.equal(vp, 'remote://hanime/408317')
    assert.equal(isRemoteVideoPath(vp), true)
    assert.deepEqual(parseRemoteVideoPath(vp), { sourceId: 'hanime', remoteId: '408317' })

    // 2. 收藏在线剧集入库 -> remote 态（可带分类、收藏分组、标签与笔记）
    const collected = video.upsertRemoteVideo(db, {
      sourceId: 'demo-src',
      remoteId: 'series-100',
      title: '双态演示剧集',
      description: '在线简介',
      coverUrl: 'https://img.example.invalid/cover.jpg',
      playUrl: 'https://video.example.invalid/play/100',
      category: '剧集',
      collectionName: '追更清单',
      tags: ['科幻', '待看'],
      videoType: 'series',
      notes: '用户珍贵笔记',
      episodes: [
        { remoteId: 'ep-1', season: 1, episode: 1, title: '第一集' },
        { remoteId: 'ep-2', season: 1, episode: 2, title: '第二集' }
      ]
    })
    assert.equal(collected.created, true)
    assert.equal(collected.item.storage_state, 'remote')
    assert.equal(collected.item.path, 'remote://demo-src/series-100')
    assert.equal(collected.item.collection_name, '追更清单')
    assert.equal(collected.item.notes, '用户珍贵笔记')
    assert.deepEqual(collected.item.tags, ['科幻', '待看'])

    // 幂等二次收藏不产生重复记录，保持原 ID
    const again = video.upsertRemoteVideo(db, {
      sourceId: 'demo-src', remoteId: 'series-100', title: '双态演示剧集', tags: ['高分']
    })
    assert.equal(again.created, false)
    assert.equal(again.id, collected.id)
    assert.deepEqual(again.item.tags.sort(), ['待看', '科幻', '高分'].sort())

    // 按 storage 筛选与 counts 统计
    video.insertVideo(db, payload('纯本地电影'))
    assert.deepEqual(video.listVideos(db, { storage: 'remote' }).map(v => v.id), [collected.id])
    assert.equal(video.listVideos(db, { storage: 'local' }).length, 1)
    assert.deepEqual(video.videoCounts(db).storage, { all: 2, local: 1, partial: 0, remote: 1 })

    // 记录第一集的在线观看进度
    const epsBefore = video.listEpisodes(db, collected.id)
    assert.equal(epsBefore.length, 2)
    video.updateEpisode(db, epsBefore[0].id, { watch_status: 'watching', position_sec: 321 })

    // 3. 下载第 1 集落盘 -> 原地回填路径并升级为 partial，resource.id 不变
    const workDir = path.join(root, '双态演示剧集')
    fs.mkdirSync(workDir, { recursive: true })
    const file1 = path.join(workDir, 'ep1.mp4')
    const file2 = path.join(workDir, 'ep2.mp4')
    fs.writeFileSync(file1, 'video-bytes-1')
    fs.writeFileSync(file2, 'video-bytes-2')

    const reg1 = registerVideoContent(db, {
      resourceId: collected.id,
      videoType: 'series',
      directory: workDir,
      root,
      title: '双态演示剧集',
      sources: [{ provider: 'demo-src', externalId: 'series-100', scope: 'work', pageUrl: 'https://video.example.invalid/play/100', evidence: 'confirmed' }],
      items: [{
        season: 1, number: 1, order: 1, title: '第一集',
        sources: [{ provider: 'demo-src', externalId: 'ep-1', scope: 'episode', pageUrl: '', evidence: 'confirmed' }],
        files: [{ path: file1, size: 13, quality: '1080p' }]
      }]
    })
    assert.equal(reg1.resourceId, collected.id)
    const afterPartial = video.getVideo(db, collected.id)!
    assert.equal(afterPartial.storage_state, 'partial')
    assert.equal(afterPartial.path, workDir)
    assert.equal(afterPartial.notes, '用户珍贵笔记')
    assert.equal(video.getEpisode(db, epsBefore[0].id)?.position_sec, 321)
    assert.equal(video.listVideos(db, { storage: 'local' }).some(v => v.id === collected.id), true)

    // 4. 下载第 2 集落盘 -> 升级为 local
    registerVideoContent(db, {
      resourceId: collected.id,
      videoType: 'series',
      directory: workDir,
      root,
      title: '双态演示剧集',
      items: [{
        season: 1, number: 2, order: 2, title: '第二集',
        sources: [{ provider: 'demo-src', externalId: 'ep-2', scope: 'episode', pageUrl: '', evidence: 'confirmed' }],
        files: [{ path: file2, size: 13, quality: '1080p' }]
      }]
    })
    assert.equal(video.getVideo(db, collected.id)?.storage_state, 'local')

    // 5. 仅删除第 2 集本地文件退回 -> partial，第 2 集行和来源保留
    const ep2Id = video.listEpisodes(db, collected.id).find(e => e.episode === 2)!.id
    video.updateEpisode(db, ep2Id, { watch_status: 'watched', position_sec: 900 })
    const trashed: string[] = []
    const epPreview = previewVideoRemoval(db, { resourceIds: [collected.id], episodeId: ep2Id, action: 'release-local', deleteLocal: true })
    await applyVideoRemoval(db, epPreview, async f => { trashed.push(f); fs.rmSync(f, { force: true }) })
    assert.equal(video.getVideo(db, collected.id)?.storage_state, 'partial')
    assert.equal(video.getEpisode(db, ep2Id)?.path, '')
    assert.equal(video.getEpisode(db, ep2Id)?.position_sec, 900)
    assert.equal(video.getEpisode(db, ep2Id)?.watch_status, 'watched')

    // 6. 整部作品释放本地文件 -> 退回 remote，resource.id / 笔记 / 进度 / video_sources 完整保留
    const fullPreview = previewVideoRemoval(db, { resourceIds: [collected.id], action: 'release-local', deleteLocal: true })
    await applyVideoRemoval(db, fullPreview, async f => { trashed.push(f); fs.rmSync(f, { force: true }) })
    const afterRelease = video.getVideo(db, collected.id)!
    assert.equal(afterRelease.storage_state, 'remote')
    assert.equal(afterRelease.path, 'remote://demo-src/series-100')
    assert.equal(afterRelease.notes, '用户珍贵笔记')
    assert.equal(video.getEpisode(db, epsBefore[0].id)?.position_sec, 321)
    assert.equal(video.getEpisode(db, ep2Id)?.position_sec, 900)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM video_assets WHERE resource_id = ?').get(collected.id) && (db.prepare('SELECT COUNT(*) AS n FROM video_assets WHERE resource_id = ?').get(collected.id) as any).n, 0)
    assert.equal(db.prepare('SELECT resource_id FROM video_directories WHERE resource_id = ?').get(collected.id), undefined)
    assert.ok((db.prepare('SELECT COUNT(*) AS n FROM video_sources WHERE resource_id = ?').get(collected.id) as any).n >= 1)
    assert.ok(trashed.includes(file1) && trashed.includes(file2))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await test('v34 migration migrates marked video_discovery_marks to remote records without losing discovery data', db => {
  const cat = createDiscoveryCatalogue(db)
  cat.importSource({
    schemaVersion: 1,
    id: 'demo-cat',
    name: '测试清单',
    homeUrl: 'https://cat.example.invalid',
    entries: [
      { id: 'fav-1', code: 'FAV-1', title: '收藏影片', description: '简介A', coverUrl: 'https://cat.example.invalid/1.jpg', pageUrl: 'https://cat.example.invalid/v/1', playUrl: '', mediaUrl: '', tags: ['悬疑'], year: 2025, rankings: [], downloads: [] },
      { id: 'unmarked-2', code: 'UNM-2', title: '未标记影片', description: '', coverUrl: '', pageUrl: '', playUrl: '', mediaUrl: '', tags: [], year: 2024, rankings: [], downloads: [] }
    ]
  })
  cat.mark('demo-cat', 'fav-1', { favorite: true, watched: true, notes: '旧发现页笔记', userRating: 4 })
  cat.mark('demo-cat', 'unmarked-2', { favorite: false, watched: false, notes: '', userRating: 0 })

  // 模拟从 v33 升级到 v34
  db.prepare("UPDATE settings SET value = '33' WHERE key = '_schema'").run()
  initSchema(db, KINDS)

  const list = video.listVideos(db, { storage: 'remote' })
  assert.equal(list.length, 1)
  assert.equal(list[0].name_zh, '收藏影片')
  assert.equal(list[0].storage_state, 'remote')
  assert.equal(list[0].watch_status, 'watched')
  assert.equal(list[0].notes, '旧发现页笔记')
  assert.equal(list[0].rating, 8)
  assert.equal(list[0].remote_source_id, 'catalogue:demo-cat')
  assert.equal(list[0].remote_id, 'fav-1')
  // 原发现页源清单与标记完整保留
  assert.equal(cat.sources().length, 1)
  assert.equal(cat.entry('demo-cat', 'fav-1').mark.favorite, true)
  assert.equal(cat.entry('demo-cat', 'fav-1').resourceId, list[0].id)
})

await test('remote:// boundaries: archive_check, list-state, preview, organize and LAN safely handle pure-online videos', async db => {
  const { id, item } = video.upsertRemoteVideo(db, {
    sourceId: 'demo-src', remoteId: 'movie-42', title: '仅在线电影',
    coverUrl: 'https://img.example.invalid/42.jpg', playUrl: 'https://video.example.invalid/42.m3u8'
  })

  // 1. archive_check 不报 ENOENT
  const archive = new ArchiveLibrary({ db, hideHentai: () => false, assets: os.tmpdir() })
  const checked = await archive.check([id])
  assert.equal(checked.items[0].available, true)
  assert.equal((checked.items[0] as any).remote, true)

  // 2. list-state 不误报文件失联
  const states = await readVideoListState(db, [item])
  assert.equal(states.get(id)?.missing_files, 0)
  assert.equal(states.get(id)?.available_files, 0)

  // 3. VideoPreviewService 不崩且返回空本地副本
  const preview = new VideoPreviewService({ db: () => db, hidden: () => false, blocked: () => false })
  const choices = await preview.choices(id)
  assert.deepEqual(choices.assets, [])

  // 4. organize 拒绝纯在线作品并给清晰中文说明
  assert.throws(() => previewVideoOrganize(db, { resourceIds: [id], survivorId: id }), /在线收藏的作品尚未下载本地文件/)

  // 5. LAN 服务跳过纯在线作品的本地流化
  const lan = new LanMediaServer({ getDb: () => db, getSettings: () => ({ hide_hentai: false }) })
  const status = await lan.start({ selectedIp: '127.0.0.1' })
  try {
    const res = await fetch(`${status.url}/api/videos/${id}`)
    const data = (await res.json()) as any
    assert.deepEqual(data.targets, [])
  } finally {
    await lan.stop()
  }
})
await test('v34 region types migrate to tags without losing resources or paths', db => {
  const movie=video.insertVideo(db,payload('旧电影',{category:'华语',tags:['华语','科幻']}))
  const series=video.insertVideo(db,payload('旧剧集',{category:'欧美',video_type:'series'}))
  const audio=video.insertVideo(db,payload('旧音频',{category:'日韩',media_kind:'audio'}))
  const adult=video.insertVideo(db,payload('里番原样',{category:'里番'}))
  db.prepare("INSERT INTO categories(id,kind,name,description,icon,sort_order) VALUES ('legacy-cn','video','华语','','',8)").run()
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('_schema','34')").run()
  const before=db.prepare("SELECT id,path FROM resource WHERE kind='video' ORDER BY id").all()
  initSchema(db,KINDS)
  assert.deepEqual(db.prepare("SELECT id,path FROM resource WHERE kind='video' ORDER BY id").all(),before)
  assert.equal(video.getVideo(db,movie.id)?.category,'电影');assert.deepEqual(video.getVideo(db,movie.id)?.tags,['华语','科幻'])
  assert.equal(video.getVideo(db,series.id)?.category,'剧集');assert.equal(video.getVideo(db,audio.id)?.category,'音频');assert.equal(video.getVideo(db,adult.id)?.category,'里番')
  assert.equal(db.prepare("SELECT 1 FROM categories WHERE kind='video' AND name='华语'").get(),undefined)
  assert.equal((db.prepare("SELECT value FROM settings WHERE key='_schema'").get() as {value:string})?.value, String(SCHEMA_VERSION))
  initSchema(db,KINDS);assert.deepEqual(video.getVideo(db,movie.id)?.tags,['华语','科幻'])
})
await test('zero-item custom type remains visible and scope tags do not mix',db=>{
  db.prepare("INSERT INTO categories(id,kind,name,description,icon,sort_order) VALUES ('course','video','课程','','',8)").run()
  const movie=video.insertVideo(db,payload('电影类型',{category:'电影',tags:['科幻'],hanime_tags:['不应混入']}))
  video.insertVideo(db,payload('剧集类型',{category:'剧集',video_type:'series',tags:['悬疑']}))
  const counts=video.videoCounts(db,false,{category:'电影'})
  assert.equal(counts.categories.find(row=>row.name==='课程')?.count,0)
  assert.deepEqual(counts.scoped_tags,[{name:'科幻',count:1}])
  assert.deepEqual(video.listVideos(db,{category:'电影',tag:'科幻'}).map(item=>item.id),[movie.id])
  assert.equal(video.listVideos(db,{category:'剧集',tag:'科幻'}).length,0)
  assert.equal(video.listVideos(db,{tag:'不应混入'}).length,0)
  assert.ok(video.videoCounts(db,true).categories.every(row=>row.name!=='里番'))
})
await test('bulk type change links media shape and tag removal cleans episodes',db=>{
  const item=video.insertVideo(db,payload('批量样本',{category:'电影',tags:['去掉','保留'],episodes:[{season:1,episode:1,title:'首集',path:'D:/fixture/bulk-1.mp4',file_size:10,tags:['去掉','单集']}]}))
  bulkUpdateVideos(db,[item.id],{category:'音频',removeTags:['去掉']})
  assert.equal(video.getVideo(db,item.id)?.category,'音频');assert.equal(video.getVideo(db,item.id)?.media_kind,'audio')
  assert.ok(video.listEpisodes(db,item.id).every(episode=>!episode.tags?.includes('去掉')))
  bulkUpdateVideos(db,[item.id],{category:'剧集'})
  assert.equal(video.getVideo(db,item.id)?.media_kind,'video');assert.equal(video.getVideo(db,item.id)?.video_type,'series')
})
await test('storage counts follow type, group and archive scope',db=>{
  const local=video.insertVideo(db,payload('本地电影',{category:'电影'}))
  const remote=video.upsertRemoteVideo(db,{sourceId:'fixture',remoteId:'remote',title:'在线电影',category:'电影'})
  video.upsertRemoteVideo(db,{sourceId:'fixture',remoteId:'series',title:'在线剧集',category:'剧集',videoType:'series'})
  video.updateVideo(db,local.id,{collection_name:'重看'})
  assert.deepEqual(video.videoCounts(db,false,{category:'电影'}).storage,{all:2,local:1,partial:0,remote:1})
  assert.equal(video.videoCounts(db,false,{category:'电影',collection:'重看'}).storage?.all,1)
  video.updateVideo(db,remote.id,{is_archived:true})
  assert.equal(video.videoCounts(db,false,{group:'archived',category:'电影'}).storage?.remote,1)
})
await test('sibling groups stay available but counts and deduplicated tags follow the selected group', db => {
  for (const category of ['电影','音频','里番']) {
    const media_kind = category === '音频' ? 'audio' : 'video'
    for (const group of ['甲','乙','']) {
      const name = category + group
      const item = video.insertVideo(db, payload(name, {category,media_kind,tags:[name],
        episodes:[{season:1,episode:1,path:`D:/fixture/${name}.mp4`}]}))
      video.updateVideo(db,item.id,{collection_name:group})
      db.prepare('UPDATE episode SET tags=? WHERE resource_id=?').run(JSON.stringify([name,'单集']),item.id)
    }
    for (const collection of ['甲','']) {
      const c = video.videoCounts(db,false,{category,collection,storage:'remote',tag:'不存在'})
      assert.deepEqual(c.scoped_collections?.map(row=>row.name).sort(),['','乙','甲'])
      assert.deepEqual(c.scoped_tags?.map(row=>[row.name,row.count]).sort(),[[category+collection,1],['单集',1]].sort())
      assert.equal(c.storage?.all,1)
    }
  }
  const hidden = video.videoCounts(db,true,{category:'里番'})
  assert.deepEqual(hidden.scoped_collections,[])
  assert.deepEqual(hidden.scoped_tags,[])
})
await test('archive badge counts just the selected type regardless of current group', db => {
  for (const category of ['电影','剧集','里番','音频']) {
    const item = video.insertVideo(db,payload(category,{category,media_kind:category==='音频'?'audio':'video'}))
    video.updateVideo(db,item.id,{is_archived:true})
  }
  for (const category of ['电影','剧集','里番','音频','其他',undefined]) {
    const c = video.videoCounts(db,false,{category,collection:'分组甲'})
    assert.equal(c.scoped_archived,video.listVideos(db,{category,group:'archived'}).length)
    assert.equal(c.archived,2)
  }
  assert.equal(video.videoCounts(db,true,{category:'里番'}).scoped_archived,0)
})
await test('sidebar and taxonomy reads use a fixed number of statements for 1 and 100 works',db=>{
  function measure() {
    let queries = 0
    const counted = {prepare(sql:string){queries++;return db.prepare(sql)}} as SqlDb
    video.videoCounts(counted,false,{category:'电影'})
    videoTaxonomy(counted,'video')
    return queries
  }
  const add = (n:number) => video.insertVideo(db,payload('计数'+n,{category:'电影',episodes:[{season:1,episode:1,path:`D:/fixture/count-${n}.mp4`}]}))
  add(0)
  const initial = measure()
  for (let i=1;i<100;i++) add(i)
  const expanded = measure()
  assert.equal(expanded,initial)
  console.log(`侧栏和标签管理合计：1 部准备 ${initial} 条 SQL，100 部准备 ${expanded} 条 SQL`)
})
await test('only the private scope reads and renames site tags',db=>{
  for (const scope of ['video','audio','hentai'] as const) {
    const adult = scope==='hentai'
    const item = video.insertVideo(db,payload(scope,{category:adult?'里番':scope==='audio'?'音频':'电影',media_kind:scope==='audio'?'audio':'video',tags:['同名'],hanime_tags:['站方','同名']}))
    assert.equal(videoTaxonomy(db,scope).tags.some(t=>t.name==='站方'),adult)
    assert.equal(editVideoTaxonomy(db,{scope,hentai:adult,field:'tags',from:'同名',to:'改名'}),1)
    assert.deepEqual(video.getVideo(db,item.id)?.hanime_tags,['站方',adult?'改名':'同名'])
  }
})
await test('identification uses the current type table and assigns regions to tags',()=>{
  const prompt = fillVideoSystem([...VIDEO_CATEGORIES,{...VIDEO_CATEGORIES[0],id:'custom',name:'课程'}],[])
  assert.match(prompt,/课程/)
  assert.match(prompt,/地区.*标签/)
  assert.doesNotMatch(prompt,/按地区和形态分|归「动画」|「日韩」是真人影视|华语包括/)
})
await test('online episode placeholders contribute to card totals without missing files',async db=>{
  const remote=video.upsertRemoteVideo(db,{sourceId:'fixture',remoteId:'online-list',title:'在线合集',category:'剧集',episodes:[{remoteId:'one',episode:1,title:'第一集',tags:['共同命中']},{remoteId:'two',episode:2,title:'第二集',tags:['共同命中']}]})
  const state=(await readVideoListState(db,[remote.item])).get(remote.id)!
  assert.equal(state.episode_total,2);assert.equal(state.available_files,0);assert.equal(state.missing_files,0)
  assert.equal(video.listVideos(db,{category:'剧集',tag:'共同命中'})[0].matched_episode_count,2)
  assert.equal(video.listVideos(db,{category:'剧集',keyword:'第一集'})[0].matched_episode_count,1)
})
await test('audio sidebar includes legacy custom categories and matches its count', db => {
  db.prepare("INSERT INTO categories(id,kind,name,description,icon,sort_order) VALUES ('recordings','video','我的录音','','',40)").run()
  for (const category of ['其他', '我的录音', '音频']) video.insertVideo(db, payload(category, { category, media_kind: 'audio' }))
  const query = { category: '音频', type: 'audio' } as const
  const counts = video.videoCounts(db, false, query)
  assert.equal(video.listVideos(db, query).length, 3)
  assert.equal(counts.categories.find(row => row.name === '音频')?.count, 3)
  assert.equal(counts.categories.find(row => row.name === '我的录音')?.count, 0)
  assert.ok(video.listVideos(db, query).some(item => item.category === '我的录音'))
})
await test('remote work numbers never match local episode numbers from another series', db => {
  const ids = ['800', '1', '2', '900'].map(remoteId => video.upsertRemoteVideo(db, {
    sourceId:'fixture', remoteId, title: remoteId, videoType:'series',
    episodes:[{remoteId:'1',episode:1,title:'第一集'},{remoteId:'2',episode:2,title:'第二集'}]
  }).id)
  assert.equal(new Set(ids).size, 4)
  for (const [i, id] of ids.entries()) {
    const owner = registerVideoContent(db, { resourceId: id, title: '分集', videoType:'series',
      sources:[{provider:'fixture',externalId:['800','1','2','900'][i],scope:'work',pageUrl:'',evidence:'confirmed'}],
      items:[{title:'第一集',order:1,number:1,files:[{path:path.resolve(os.tmpdir(),id,'1.mp4')}],
        sources:[{provider:'fixture',externalId:'1',scope:'episode',pageUrl:'',evidence:'confirmed'}]}] })
    assert.equal(owner.resourceId, id)
    assert.equal(video.listEpisodes(db,id).length, 2)
  }
})
await test('release-local checks all remote conflicts before touching any files', async db => {
  const local = video.insertVideo(db, payload('本地副本'))
  db.prepare("UPDATE video_meta SET remote_source_id='fixture',remote_id='900' WHERE resource_id=?").run(local.id)
  const request = { resourceIds: [local.id], action: 'release-local' as const, deleteLocal: true }
  const before = previewVideoRemoval(db,request)
  video.insertVideo(db, payload('重复收藏',{path:makeRemoteVideoPath('fixture','900')}))
  assert.throws(() => previewVideoRemoval(db,request), /已有对应在线收藏/)
  let called = false
  await assert.rejects(applyVideoRemoval(db,before,async () => {called = true}), /已有对应在线收藏/)
  assert.equal(called,false)
  assert.equal(video.getVideo(db,local.id)?.path,payload('本地副本').path)
})
await test('track selection is checked as one batch before trash or database changes', async db => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'baoyi-track-selection-'))
  try {
    const items = ['晨光','晚风','来信'].map((title,i) => {
      const file = path.join(root,`${i}.wav`); fs.writeFileSync(file,'audio')
      return { title, order:i+1, files:[{path:file}] }
    })
    const { resourceId } = registerVideoContent(db,{ title:'专辑', mediaKind:'audio',items })
    assert.equal(video.getVideo(db,resourceId)?.category,'音频')
    const rows = video.listEpisodes(db,resourceId)
    const request = { resourceIds:[resourceId], entries:rows.slice(0,2).map(e => ({resourceId,episodeId:e.id})),action:'remove' as const,deleteLocal:true }
    const preview = previewVideoRemoval(db,request)
    assert.deepEqual(preview.titles,['晨光','晚风'])
    assert.ok(!preview.files.some(f=>f.path===rows[2].path))
    assert.throws(()=>previewVideoRemoval(db,{...request,entries:[{resourceId}]}),/曲目/)
    fs.appendFileSync(rows[1].path,'changed')
    const moved: string[] = []
    await assert.rejects(applyVideoRemoval(db,preview,async file => { moved.push(file) }), /已变化/)
    assert.equal(moved.length,0)
    await assert.rejects(applyVideoRemoval(db,previewVideoRemoval(db,request),async file => {
      if (moved.length) throw new Error('测试文件被占用')
      moved.push(file)
    }), /回收站还原/)
    assert.equal(video.listEpisodes(db,resourceId).length,3)
    await applyVideoRemoval(db,previewVideoRemoval(db,{...request,deleteLocal:false}))
    assert.deepEqual(video.listEpisodes(db,resourceId).map(e=>e.title),['来信'])
    assert.ok(rows.every(e=>fs.existsSync(e.path)))
  } finally { assert.equal(path.dirname(root),path.resolve(os.tmpdir())); fs.rmSync(root,{recursive:true,force:true}) }
})
await test('record, files and combined removal have separate previews and a local-only file can be restored',async db=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'baoyi-removal-'))
  const file=path.join(root,'demo.mp4')
  fs.writeFileSync(file,'sample')
  const {resourceId}=registerVideoContent(db,{title:'Demo',items:[{order:1,title:'Demo',files:[{path:file}]}]})
  const request={resourceIds:[resourceId],action:'remove' as const,deleteLocal:false}
  const record=previewVideoRemoval(db,request),both=previewVideoRemoval(db,{...request,deleteLocal:true})
  const files=previewVideoRemoval(db,{...request,action:'files-only',deleteLocal:true})
  assert.equal(new Set([record.fingerprint,both.fingerprint,files.fingerprint]).size,3)
  assert.deepEqual(files.files.map(f=>f.path),[file])
  await applyVideoRemoval(db,files,async target=>{assert.equal(target,file);fs.renameSync(target,file+'.recycled')})
  assert.ok(video.getVideo(db,resourceId))
  assert.equal(video.listEpisodes(db,resourceId)[0].path,file)
  fs.renameSync(file+'.recycled',file)
  assert.ok(previewVideoRemoval(db,request).files.some(f=>f.present))
})
await test('video categories can toggle show_in_all without hiding explicit category views', db => {
  upsertCategory(db, { id: '', name: 'NSFW', description: '成人影视', icon: 'shield', sort_order: 6, show_in_all: true }, 'video')
  video.insertVideo(db, { ...payload('普通电影'), category: '电影' })
  const nsfwId = video.insertVideo(db, { ...payload('成人片A'), category: 'NSFW', tags: ['私密标签'] }).id
  video.updateVideo(db, nsfwId, { collection_name: '私密组' })
  video.insertVideo(db, { ...payload('里番A'), category: '里番', hanime_id: '9999' })

  assert.deepEqual(video.listVideos(db, {}, false).map(v => v.name_zh).sort(), ['成人片A', '普通电影'])
  assert.equal(video.videoCounts(db, false).all, 2)

  const nsfw = listCategories(db, 'video').find(c => c.name === 'NSFW')!
  upsertCategory(db, { ...nsfw, show_in_all: false }, 'video')
  assert.deepEqual(video.listVideos(db, {}, false).map(v => v.name_zh), ['普通电影'])
  assert.equal(video.videoCounts(db, false).all, 1)
  assert.deepEqual(video.listVideos(db, { category: 'NSFW' }, false).map(v => v.name_zh), ['成人片A'])
  assert.equal(video.videoCounts(db, false, { category: 'NSFW' }).scoped_collections?.[0]?.name, '私密组')

  // hideHentai=true 始终优先生效，哪怕用户把里番设为 show_in_all=true
  const hentai = listCategories(db, 'video').find(c => c.name === '里番')!
  assert.equal(hentai.show_in_all, false)
  upsertCategory(db, { ...hentai, show_in_all: true }, 'video')
  assert.deepEqual(video.listVideos(db, {}, false).map(v => v.name_zh).sort(), ['普通电影', '里番A'])
  assert.deepEqual(video.listVideos(db, {}, true).map(v => v.name_zh), ['普通电影'])
})
await test('VF-03: buildManagedReidentifyCandidate keeps managed multi-episode work intact without splitting', db => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-vf03-'))
  try {
    const ep1 = path.join(root, '第一集.mp4')
    const ep2 = path.join(root, '第二集.mp4')
    fs.writeFileSync(ep1, 'v1')
    fs.writeFileSync(ep2, 'v2')
    const reg = registerVideoContent(db, {
      title: '受管短剧',
      videoType: 'series',
      directory: root,
      root,
      items: [
        { title: '第1集', order: 1, season: 0, number: 1, files: [{ path: ep1 }] },
        { title: '第2集', order: 2, season: 0, number: 2, files: [{ path: ep2 }] }
      ]
    })
    const cand = buildManagedReidentifyCandidate(db, reg.resourceId)
    assert.ok(cand)
    assert.equal(cand!.video_type, 'series')
    assert.equal(cand!.episodes.length, 2)
    assert.deepEqual(cand!.episodes.map((e) => [e.season, e.episode]), [[0, 1], [0, 2]])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
await test('VF-10: VideoPreviewService allows media_kind=other while rejecting audio', async db => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-vf10-'))
  try {
    const courseFile = path.join(root, 'lecture1.mp4')
    fs.writeFileSync(courseFile, 'mp4-bytes')
    const course = video.insertVideo(db, payload('大学物理', { path: courseFile, category: '其他', media_kind: 'other' }))
    const song = video.insertVideo(db, payload('曲目A', { path: path.join(root, 'a.mp3'), category: '音频', media_kind: 'audio' }))
    const preview = new VideoPreviewService({ db: () => db, hidden: () => false, blocked: () => false })
    const res = await preview.choices(course.id)
    assert.equal(res.assets.length, 1)
    await assert.rejects(() => preview.choices(song.id), /不可用/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
await test('VF-16: readVideoListState checks episode descriptions and reconcileVideoDirectoryMissing clears stale missing flag', async db => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-vf16-'))
  try {
    const epFile = path.join(root, 'ep1.mp4')
    fs.writeFileSync(epFile, 'vid')
    const inserted = video.insertVideo(db, payload('有简介作品', { path: epFile, description: '', episodes: [{ season: 0, episode: 1, title: 'Vol.1', path: epFile, file_size: 3 }] }))
    const ep = video.listEpisodes(db, inserted.id)[0]
    video.updateEpisode(db, ep.id, { description: '单集简介内容' })
    const item = video.getVideo(db, inserted.id)!
    upsertVideoDirectory(db, { resourceId: item.id, root, directory: root, metadataState: 'pending', missing: ['description'] })
    const state = (await readVideoListState(db, [item])).get(item.id)!
    assert.equal(state.hasEpisodeDescription, true)
    reconcileVideoDirectoryMissing(db, item.id)
    const dirRow = db.prepare('SELECT metadata_state, missing FROM video_directories WHERE resource_id = ?').get(item.id) as { metadata_state: string; missing: string }
    assert.equal(dirRow.metadata_state, 'complete')
    assert.equal(dirRow.missing, '[]')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
await test('VF-26: video_watch_history records library and discover playback, enforces privacy, deduplicates, and clears', db => {
  const movie = video.insertVideo(db, payload('普通影片', { category: '电影' }))
  const hentai = video.insertVideo(db, payload('私密作品', { category: '里番' }))
  const r1 = recordVideoWatchHistory(db, { entryKind: 'library', resourceId: movie.id, positionSec: 120, durationSec: 600, watchedAt: 1000 })
  const r2 = recordVideoWatchHistory(db, { entryKind: 'library', resourceId: hentai.id, positionSec: 30, durationSec: 300, watchedAt: 2000 })
  const r3 = recordVideoWatchHistory(db, { entryKind: 'discover', sourceId: 'maccms-demo', remoteId: 'v-99', title: '未收藏片', coverUrl: 'https://img.example/99.jpg', contentRating: 'general', watchedAt: 3000 })
  const r4 = recordVideoWatchHistory(db, { entryKind: 'discover', sourceId: 'hanime', remoteId: 'h-77', title: '未收藏里番', contentRating: 'adult', watchedAt: 4000 })
  assert.ok(r1 && r2 && r3 && r4)

  // Dedup update on same library work
  recordVideoWatchHistory(db, { entryKind: 'library', resourceId: movie.id, positionSec: 240, durationSec: 600, watchedAt: 5000 })
  const allVisible = listVideoWatchHistory(db, { scope: 'all', hideHentai: false })
  assert.equal(allVisible.length, 4)
  assert.equal(allVisible[0].resource_id, movie.id)
  assert.equal(allVisible[0].position_sec, 240)

  // hideHentai=true strictly hides both library hentai and adult discover history
  const safeList = listVideoWatchHistory(db, { scope: 'all', hideHentai: true })
  assert.deepEqual(safeList.map(r => r.title), ['普通影片', '未收藏片'])

  // Scope filters & single remove
  assert.equal(listVideoWatchHistory(db, { scope: 'discover', hideHentai: true }).length, 1)
  assert.equal(removeVideoWatchHistory(db, r3!.id), true)
  assert.equal(listVideoWatchHistory(db, { scope: 'discover', hideHentai: true }).length, 0)

  // Clear visible preserves hidden adult entries when hideHentai=true
  assert.equal(clearVideoWatchHistory(db, { scope: 'all', hideHentai: true }), 1)
  assert.equal(listVideoWatchHistory(db, { scope: 'all', hideHentai: false }).length, 2)

  // Adult plugin source isolation, non-downgrade on conflict, and deleteVideo cleanup
  db.prepare(
    "INSERT INTO video_source_plugins(id,kind,name,version,enabled,content_rating,manifest_json,code_or_config,storage_json,updated_at,created_at) VALUES('adult-plug','maccms','成人源','1.0',1,'adult','{}','{}','{}',1,1)"
  ).run()
  const adultPlugWork = video.insertVideo(db, payload('成人源作品', { category: '其他', remote_source_id: 'adult-plug', remote_id: 'ap-1' }))
  recordVideoWatchHistory(db, { entryKind: 'library', resourceId: adultPlugWork.id, positionSec: 15, watchedAt: 6000 })
  // Attempt to overwrite with contentRating='general' must NOT downgrade adult rating
  recordVideoWatchHistory(db, { entryKind: 'library', resourceId: adultPlugWork.id, contentRating: 'general', positionSec: 45, watchedAt: 7000 })
  assert.equal(listVideoWatchHistory(db, { scope: 'all', hideHentai: true }).length, 0)
  assert.equal(listVideoWatchHistory(db, { scope: 'all', hideHentai: false }).some(r => r.resource_id === adultPlugWork.id && r.content_rating === 'adult'), true)
  video.deleteVideo(db, adultPlugWork.id)
  assert.equal(listVideoWatchHistory(db, { scope: 'all', hideHentai: false }).some(r => r.resource_id === adultPlugWork.id), false)
})
await test('VF-12: HANIME_TAG_GROUPS exposes 7 groups / 235 tags and matches simplified & traditional aliases', () => {
  assert.equal(HANIME_TAG_GROUPS.length, 7)
  assert.equal(HANIME_TAG_GROUPS.reduce((sum, g) => sum + g.tags.length, 0), 235)
  const uncensored = HANIME_TAG_GROUPS[0].tags.find((t) => t.zhCN === '无码')!
  assert.ok(uncensored)
  assert.equal(itemMatchesHanimeTag(['無碼', '中文字幕'], uncensored), true)
  assert.equal(itemMatchesHanimeTag(['无码'], uncensored), true)
  assert.equal(itemMatchesHanimeTag(['無修正'], uncensored), false) // ja not in zh/en/searchKey, zhTW is 無碼
})
console.log(`视频分组与筛选回归：${passed} 通过 / ${failed} 失败`)
process.exitCode = failed ? 1 : 0
