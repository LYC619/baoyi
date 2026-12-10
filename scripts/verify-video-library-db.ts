import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { initSchema, type SqlDb } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import * as video from '../electron/kinds/video/db.ts'
import { emptyFacts } from '../electron/kinds/video/facts.ts'
import { buildVideoTools } from '../electron/kinds/video/tools.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http, { type IncomingMessage } from 'node:http'
import { registerVideoAsset } from '../electron/kinds/video/library.ts'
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
  for (const q of [{}, { keyword: '样本' }, { type: 'movie' }, { status: 'unwatched' }, { tag: '共同' }, { category: '里番' }]) {
    assert.ok(video.listVideos(db, q as any).every(x => x.category !== '里番'))
  }
  const counts = video.videoCounts(db) as any
  assert.equal(counts.all, 1); assert.equal(counts.type.movie, 1); assert.equal(counts.status.unwatched, 1)
  assert.equal(counts.hentai, 1)
  assert.ok(counts.categories.every((c: any) => c.name !== '里番'))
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
console.log(`视频分组与筛选回归：${passed} 通过 / ${failed} 失败`)
process.exitCode = failed ? 1 : 0
