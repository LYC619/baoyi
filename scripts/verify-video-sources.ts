import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { initSchema, type SqlDb } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import * as video from '../electron/kinds/video/db.ts'
import { MediaProxyService } from '../electron/services/media/media-proxy.ts'
import { hostRequestHeaders } from '../electron/services/network/online-network-rules.ts'
import { applyHlsUnwrap, applyImageDecrypt } from '../electron/services/media/media-transforms.ts'
import {
  clearSourceCookies,
  listSourceCookieStatus,
  loadSourceCookies,
  saveSourceCookies
} from '../electron/services/network/source-cookies.ts'
import { collectOnlineVideo, collectOnlineVideosBatch, collectOnlineVideoWithDetail } from '../electron/kinds/video/sources/collect.ts'
import { VideoSourceError, type VideoSource } from '../electron/kinds/video/sources/contract.ts'
import { VideoSourceRegistry } from '../electron/kinds/video/sources/registry.ts'
import { createHanimeVideoSource } from '../electron/kinds/video/sources/builtin/hanime.ts'
import { createJavdbVideoSource } from '../electron/kinds/video/sources/builtin/javdb.ts'
import { verifyDecodableImageBuffer, verifyDecodableImageFile } from '../electron/services/media/artwork-files.ts'
import { clearCrawlerPreviewCache, loadCrawlerPreviewCache, mergeCrawlerPreviewCache } from '../electron/kinds/video/sources/runtime/crawler-preview-store.ts'
import { createDiscoveryCatalogue } from '../electron/kinds/video/discovery/catalogue.ts'
import { createJsPluginVideoSource, inspectJsPluginCode } from '../electron/kinds/video/sources/runtime/quickjs-sandbox.ts'
import {
  buildMacCmsManifest,
  createMacCmsVideoSource,
  parseMacCmsPlayUrls,
  probeMacCmsEndpoint,
  probeMacCmsSubscriptionSite
} from '../electron/kinds/video/sources/adapters/maccms.ts'
import { decodeBase58, parseTvBoxSubscriptionJson } from '../electron/kinds/video/sources/adapters/tvbox.ts'
import { decodeHghubxShareCode, unwrapHghubxDeepLink } from '../electron/kinds/video/sources/adapters/hghubx.ts'
import { executeSmartImport } from '../electron/kinds/video/sources/smart-import.ts'
import { buildCrawlerV3Manifest, parseCrawlerV3Header, runCrawlerV3 } from '../electron/kinds/video/sources/runtime/crawler-v3.ts'
import zlib from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { createUnifiedVideoDownloadWorkflow } from '../electron/kinds/video/download/unified-workflow.ts'
import { createVideoWorkflow } from '../electron/kinds/video/download/workflow.ts'
import { applyVideoRemoval, previewVideoRemoval } from '../electron/kinds/video/management.ts'
import { isRemoteVideoPath } from '../electron/kinds/video/remote-path.ts'
import { downloadHls } from '../electron/kinds/video/download/hls.ts'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { writePosterBuffer } from '../electron/services/media/artwork-files.ts'

let passed = 0
let failed = 0

await test('host HTTP requests: remove Fetch metadata without changing browser requests or credentials', () => {
  const headers = {
    'Sec-Fetch-Site': 'none', 'sec-fetch-mode': 'no-cors', 'SEC-FETCH-DEST': 'empty',
    Referer: 'https://source.example/', Authorization: 'Bearer fixture', Cookie: 'session=fixture'
  }
  const expected = { Referer: headers.Referer, Authorization: headers.Authorization, Cookie: headers.Cookie }
  assert.deepEqual(hostRequestHeaders(headers), expected)
  assert.deepEqual(hostRequestHeaders(headers, -1), expected)
  assert.strictEqual(hostRequestHeaders(headers, 42), headers)
  assert.strictEqual(hostRequestHeaders(headers, 0), headers)
  assert.equal(headers['Sec-Fetch-Site'], 'none', '不得改写调用方的请求头')
})

async function test(name: string, run: (db: SqlDb) => void | Promise<void>) {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON')
    initSchema(db, KINDS)
    await run(db)
    passed++
    console.log('PASS', name)
  } catch (err) {
    failed++
    console.error('FAIL', name, err instanceof Error ? err.stack || err.message : err)
  } finally {
    db.close()
  }
}

await test('media-proxy: SSRF block, whitelist, M3U8 rewrite, Range 206, 403 no-Referer fallback, adult privacy', async () => {
  let adultHidden = true
  const seenHeaders: Array<Record<string, string>> = []

  const proxy = new MediaProxyService({
    isHentaiHidden: () => adultHidden,
    fetcher: async (_sourceId, url, init) => {
      const hdrs: Record<string, string> = {}
      const raw = init?.headers as Record<string, string> | undefined
      if (raw) for (const [k, v] of Object.entries(raw)) hdrs[k.toLowerCase()] = v
      seenHeaders.push(hdrs)

      if (url.endsWith('/master.m3u8')) {
        const body = [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
          '#EXTINF:6.0,',
          'seg001.ts',
          '#EXT-X-ENDLIST'
        ].join('\n')
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
        })
      }
      if (url.endsWith('/cover.jpg')) {
        if (hdrs.referer) return new Response('forbidden', { status: 403 })
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' }
        })
      }
      if (url.endsWith('/movie.mp4')) {
        assert.equal(hdrs.range, 'bytes=0-3')
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 206,
          headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-3/100', 'Content-Length': '4' }
        })
      }
      return new Response('ok', { status: 200 })
    }
  })

  try {
    // SSRF blocking
    assert.throws(() => proxy.registerToken({ url: 'http://127.0.0.1:8080/a.mp4', kind: 'video' }), /内网/)
    assert.throws(() => proxy.registerToken({ url: 'http://192.168.1.5/a.mp4', kind: 'video' }), /内网/)
    assert.throws(() => proxy.registerToken({ url: 'http://localhost/a.mp4', kind: 'video' }), /内网/)

    // Whitelist enforcement
    assert.throws(
      () => proxy.registerToken({ url: 'https://evil.example/a.mp4', kind: 'video', allowedOrigins: ['https://cdn.example'] }),
      /白名单/
    )

    // M3U8 rewrite
    const hlsToken = proxy.registerToken({
      url: 'https://cdn.example/live/master.m3u8',
      kind: 'hls',
      allowedOrigins: ['https://cdn.example']
    })
    const m3u8Res = await proxy.handleProtocolRequest(new Request(hlsToken.url))
    assert.equal(m3u8Res.status, 200)
    const m3u8Text = await m3u8Res.text()
    assert.match(m3u8Text, /URI="baoyi:\/\/media-proxy\/[A-Za-z0-9_-]+"/)
    assert.match(m3u8Text, /baoyi:\/\/media-proxy\/[A-Za-z0-9_-]+/)
    assert.ok(!m3u8Text.includes('seg001.ts'), 'raw relative segment should be rewritten')

    // 403 no-Referer fallback
    const coverToken = proxy.registerToken({
      url: 'https://cdn.example/cover.jpg',
      kind: 'image',
      headers: { Referer: 'https://site.example/' },
      allowedOrigins: ['https://cdn.example']
    })
    const coverRes = await proxy.handleProtocolRequest(new Request(coverToken.url))
    assert.equal(coverRes.status, 200)
    assert.equal((await coverRes.arrayBuffer()).byteLength, 4)

    // Range 206 passthrough
    const videoToken = proxy.registerToken({
      url: 'https://cdn.example/movie.mp4',
      kind: 'video',
      allowedOrigins: ['https://cdn.example']
    })
    const rangeRes = await proxy.handleProtocolRequest(
      new Request(videoToken.url, { headers: { Range: 'bytes=0-3' } })
    )
    assert.equal(rangeRes.status, 206)
    assert.equal(rangeRes.headers.get('content-range'), 'bytes 0-3/100')

    // Adult privacy check (404 when hidden to avoid existence leak)
    const adultToken = proxy.registerToken({
      url: 'https://cdn.example/adult.mp4',
      kind: 'video',
      contentRating: 'adult'
    })
    const blocked = await proxy.handleProtocolRequest(new Request(adultToken.url))
    assert.equal(blocked.status, 404)
    adultHidden = false
    const allowed = await proxy.handleProtocolRequest(new Request(adultToken.url))
    assert.equal(allowed.status, 200)

    // On-demand loopback issuance
    const loopback = await proxy.issueLoopbackUrl({
      url: 'https://cdn.example/movie.mp4',
      kind: 'video',
      allowedOrigins: ['https://cdn.example']
    })
    assert.match(loopback.url, /^http:\/\/127\.0\.0\.1:\d+\/p\/[A-Za-z0-9_-]+$/)
  } finally {
    await proxy.stop()
  }
})

await test('encrypted WebP cover decodes and saves as a local PNG', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-cover-review-'))
  const canvas = createCanvas(128, 96)
  canvas.getContext('2d').fillRect(0, 0, 128, 96)
  const webp = canvas.toBuffer('image/webp')
  const key = '0123456789abcdef', iv = 'abcdef0123456789'
  const cipher = crypto.createCipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(iv))
  const encrypted = Buffer.concat([cipher.update(webp), cipher.final()])
  const proxy = new MediaProxyService({ isHentaiHidden: () => false, fetcher: async () => new Response(new Uint8Array(encrypted)) })
  try {
    const token = proxy.registerToken({ url: 'https://cover.example/image.webp', kind: 'image', imageDecrypt: { mode: 'aes-128-cbc', key, iv } })
    const response = await proxy.handleProtocolRequest(new Request(token.url))
    assert.equal(response.status, 200)
    const file = await writePosterBuffer(Buffer.from(await response.arrayBuffer()), root, root)
    assert.equal(fs.readFileSync(file).subarray(1, 4).toString(), 'PNG')
    const image = await loadImage(file)
    assert.equal(image.width, 128); assert.equal(image.height, 96)
  } finally { await proxy.stop(); assert.equal(path.dirname(root), path.resolve(os.tmpdir())); fs.rmSync(root, { recursive: true, force: true }) }
})

await test('nested HLS: inherit unwrap rules, preserve AES keys, and unwrap downloaded fragments', async () => {
  const key = Buffer.alloc(16, 7), iv = Buffer.alloc(16)
  const plain = Buffer.alloc(188 * 3, 0x47)
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv)
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
  const wrapped = Buffer.concat([Buffer.from('JUNK!!'), encrypted])
  const fetcher: typeof fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/master.m3u8')) return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nchild.m3u8')
    if (url.endsWith('/child.m3u8')) return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000000\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST')
    return new Response(new Uint8Array(url.endsWith('/key.bin') ? key : wrapped))
  }
  const proxy = new MediaProxyService({ fetcher: (_id, url, init) => fetcher(url, init), isHentaiHidden: () => false })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-hls-review-'))
  try {
    const token = proxy.registerToken({ url: 'https://hls.example/master.m3u8', kind: 'hls', hlsUnwrap: { mode: 'prefix-strip', bytes: 6 } })
    const master = await (await proxy.handleProtocolRequest(new Request(token.url))).text()
    const childUrl = master.split('\n').find(line => line.startsWith('baoyi:'))!
    const child = await (await proxy.handleProtocolRequest(new Request(childUrl))).text()
    const keyUrl = /URI="([^"]+)"/.exec(child)![1]
    const segmentUrl = child.split('\n').find(line => line.startsWith('baoyi:'))!
    assert.deepEqual(Buffer.from(await (await proxy.handleProtocolRequest(new Request(keyUrl))).arrayBuffer()), key, 'AES密钥不应用分片去头规则')
    assert.deepEqual(Buffer.from(await (await proxy.handleProtocolRequest(new Request(segmentUrl))).arrayBuffer()), encrypted, '二级清单保留分片去头规则')
    const downloaded = await downloadHls({ url: 'https://hls.example/master.m3u8', destination: path.join(root, 'video.ts'), headers: {}, signal: new AbortController().signal, fetch: fetcher, ffmpeg: '', hlsUnwrap: { mode: 'prefix-strip', bytes: 6 } })
    assert.deepEqual(fs.readFileSync(downloaded.destination), plain, '下载先去伪装头，再用完整AES密钥解密')
  } finally { await proxy.stop(); assert.equal(path.dirname(root), path.resolve(os.tmpdir())); fs.rmSync(root, { recursive: true, force: true }) }
})

await test('media-transforms: declarative imageDecrypt and hlsUnwrap rules', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

  // prefix-strip + magic-scan
  const junk = Buffer.concat([Buffer.from('BAOYI_FAKE_HEADER_123456'), jpeg])
  assert.deepEqual(applyImageDecrypt(junk, { mode: 'prefix-strip', bytes: 24 }), jpeg)
  assert.deepEqual(applyImageDecrypt(junk, { mode: 'magic-scan', maxOffset: 128 }), jpeg)

  // xor
  const xorKey = Buffer.from('k9')
  const xored = Buffer.from(jpeg.map((b, i) => b ^ xorKey[i % xorKey.length]))
  assert.deepEqual(applyImageDecrypt(xored, { mode: 'xor', key: 'k9' }), jpeg)

  // aes-128-cbc
  const key = Buffer.from('0123456789abcdef', 'utf8')
  const iv = Buffer.from('fedcba9876543210', 'utf8')
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv)
  const enc = Buffer.concat([cipher.update(jpeg), cipher.final()])
  assert.deepEqual(
    applyImageDecrypt(enc, { mode: 'aes-128-cbc', key: '0123456789abcdef', iv: 'fedcba9876543210' }),
    jpeg
  )

  // hlsUnwrap: png-chunk
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const iendChunk = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
  const tsPayload = Buffer.alloc(188 * 3, 0x11)
  tsPayload[0] = 0x47
  tsPayload[188] = 0x47
  tsPayload[376] = 0x47
  const disguisedPng = Buffer.concat([pngSig, iendChunk, tsPayload])
  assert.deepEqual(applyHlsUnwrap(disguisedPng, { mode: 'png-chunk' }), tsPayload)

  // hlsUnwrap: ts-sync
  const prefixedTs = Buffer.concat([Buffer.from('NOISE_BYTES_HERE'), tsPayload])
  assert.deepEqual(applyHlsUnwrap(prefixedTs, { mode: 'ts-sync', maxOffset: 64 }), tsPayload)
})

await test('source-cookies: isolated persistence per sourceId + origin', (db) => {
  saveSourceCookies(db, 'hanime', 'https://hanime1.me/watch?v=1', [
    { name: 'cf_clearance', value: 'secret-token-1', domain: '.hanime1.me', path: '/' }
  ], 'TestUA/1.0')
  saveSourceCookies(db, 'javdb', 'https://javdb.com/v/abc', [
    { name: 'over18', value: '1', domain: '.javdb.com', path: '/' }
  ])

  const h = loadSourceCookies(db, 'hanime', 'https://hanime1.me')
  assert.equal(h.cookies.length, 1)
  assert.equal(h.cookies[0].value, 'secret-token-1')
  assert.equal(h.userAgent, 'TestUA/1.0')

  const statusAll = listSourceCookieStatus(db)
  assert.equal(statusAll.length, 2)
  assert.equal(clearSourceCookies(db, 'hanime'), 1)
  assert.equal(loadSourceCookies(db, 'hanime', 'https://hanime1.me').cookies.length, 0)
  assert.equal(loadSourceCookies(db, 'javdb', 'https://javdb.com').cookies.length, 1)
})

await test('VideoSourceRegistry + collect + unified download + release-local full loop', async (db) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-vs-loop-'))
  try {
    let adultHidden = true
    let challengeCount = 0
    let passedChallenge = false

    const adultStub: VideoSource = {
      manifest: {
        id: 'stub-adult',
        name: 'Adult Stub',
        version: '1.0.0',
        apiVersion: '1',
        kind: 'builtin',
        contentRating: 'adult',
        capabilities: { home: true, search: true, playback: { mp4: true }, download: true },
        network: { origins: ['https://adult.example'] }
      },
      async home() {
        return { items: [], page: 1, pages: 1, size: 24, total: 0 }
      },
      async detail({ id }) {
        return { sourceId: 'stub-adult', id, title: 'Adult', description: '', coverUrl: '', tags: [], episodes: [] }
      },
      async playback({ id }) {
        return { sourceId: 'stub-adult', itemId: id, title: 'Adult', videoUrl: 'https://adult.example/a.mp4', format: 'direct', qualities: [] }
      }
    }

    const generalStub: VideoSource = {
      manifest: {
        id: 'stub-general',
        name: 'General Stub',
        version: '1.0.0',
        apiVersion: '1',
        kind: 'builtin',
        contentRating: 'general',
        homeUrl: 'https://general.example',
        capabilities: { home: true, search: true, playback: { mp4: true }, download: true },
        network: { origins: ['https://general.example'], mediaOrigins: ['https://cdn.general.example'] }
      },
      async home() {
        if (!passedChallenge) {
          throw new VideoSourceError('SRC_SITE_VERIFY', '需要过盾', { sourceId: 'stub-general', verifyUrl: 'https://general.example/check' })
        }
        return {
          items: [
            {
              sourceId: 'stub-general',
              id: 'film-42',
              title: '星际漫游',
              coverUrl: 'https://cdn.general.example/poster.jpg',
              pageUrl: 'https://general.example/v/film-42',
              year: 2026,
              tags: ['科幻'],
              videoType: 'movie'
            }
          ],
          page: 1,
          pages: 1,
          size: 24,
          total: 1
        }
      },
      async detail({ id }) {
        return {
          sourceId: 'stub-general',
          id,
          title: '星际漫游',
          description: '一部测试影片',
          coverUrl: 'https://cdn.general.example/poster.jpg',
          pageUrl: 'https://general.example/v/film-42',
          year: 2026,
          tags: ['科幻'],
          videoType: 'movie',
          episodes: id === 'empty' ? [] : [{ id: 'ep1', season: 0, episode: 1, title: '正片' }]
        }
      },
      async playback({ id }) {
        return {
          sourceId: 'stub-general',
          itemId: id,
          title: '星际漫游',
          videoUrl: 'https://cdn.general.example/film-42.mp4',
          format: 'direct',
          qualities: [{ label: '720p', url: 'https://cdn.general.example/film-42.mp4', format: 'direct', extension: 'mp4' }, { label: '1080p', url: 'https://cdn.general.example/high.mp4', format: 'direct', extension: 'mp4' }]
        }
      }
    }

    const proxy = new MediaProxyService({
      isHentaiHidden: () => adultHidden,
      fetcher: async () => new Response('ok', { status: 200 })
    })
    const registry = new VideoSourceRegistry({
      db,
      isHentaiHidden: () => adultHidden,
      builtins: [adultStub, generalStub],
      mediaProxy: proxy,
      openChallenge: async () => {
        challengeCount++
        passedChallenge = true
        return true
      }
    })

    // 1. Privacy isolation: adult source is hidden when hide_hentai = true
    assert.deepEqual(registry.list().map((s) => s.id), ['stub-general'])
    await assert.rejects(() => registry.browse('stub-adult'), /隐私设置/)

    // 2. Browse triggers challenge retry once and enriches coverProxyUrl
    const page = await registry.browse('stub-general')
    assert.equal(challengeCount, 1)
    assert.equal(page.items.length, 1)
    assert.match(page.items[0].coverProxyUrl || '', /^baoyi:\/\/media-proxy\//)
    assert.equal(page.items[0].resourceId, undefined)

    // 3. Collect online into remote state with custom category, collection, tags
    const collected = collectOnlineVideo(db, {
      sourceId: 'stub-general',
      itemId: 'film-42',
      title: '星际漫游',
      coverUrl: 'https://cdn.general.example/poster.jpg',
      category: '科幻片',
      collectionName: '2026 必看',
      tags: ['太空', 'IMAX']
    })
    assert.equal(collected.created, true)
    assert.equal(collected.storageState, 'remote')
    const remoteItem = video.getVideo(db, collected.resourceId)!
    assert.ok(isRemoteVideoPath(remoteItem.path))
    assert.equal(remoteItem.category, '科幻片')
    assert.equal(remoteItem.collection_name, '2026 必看')
    assert.ok(remoteItem.tags.includes('太空'))
    video.updateVideo(db, collected.resourceId, { notes: '留着周末看', position_sec: 321 })

    // Re-collecting is idempotent and keeps same resourceId
    const batchRes = collectOnlineVideosBatch(db, [
      { sourceId: 'stub-general', itemId: 'film-42', title: '星际漫游' }
    ], { tags: ['复看'] })
    assert.equal(batchRes.collected[0].resourceId, collected.resourceId)
    assert.equal(batchRes.collected[0].created, false)

    // Card now reflects remote storage state
    const pageAfterCollect = await registry.browse('stub-general')
    assert.equal(pageAfterCollect.items[0].resourceId, collected.resourceId)
    assert.equal(pageAfterCollect.items[0].storageState, 'remote')

    // Playback returns proxied baoyi://media-proxy/ URL
    const playInfo = await registry.playback('stub-general', 'film-42')
    assert.match(playInfo.proxyUrl || '', /^baoyi:\/\/media-proxy\//)
    const looseRegistry = new VideoSourceRegistry({ db, isHentaiHidden: () => false, mediaProxy: proxy,
      builtins: [{ ...generalStub, manifest: { ...generalStub.manifest, id: 'stub-loose', network: { origins: ['https://general.example'] } } }] })
    const external = await looseRegistry.playbackLoopback('stub-loose', 'film-42')
    assert.match(external.url, /^http:\/\/127\.0\.0\.1:/, '外部播放器与内置播放器均允许合法的第三方公网CDN')

    // 4. Unified download upgrades remote -> local IN PLACE (preserving resource.id, notes, tags, collection)
    let finishedJob: any = null
    let finishedPromiseResolve!: () => void
    const finishedPromise = new Promise<void>((resolve) => { finishedPromiseResolve = resolve })
    const requestedUrls: string[] = []
    const mockTransfer = async ({ destination, url }: { destination: string; url: string }) => {
      requestedUrls.push(url)
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.writeFileSync(destination, Buffer.alloc(1024, 0xaa))
      return { destination, receivedBytes: 1024, totalBytes: 1024, phase: 'finalizing' as const, bytesPerSecond: 0, warnings: [] }
    }
    const workflow = createUnifiedVideoDownloadWorkflow({
      db,
      registry,
      downloadsDirectory: () => tempRoot,
      transferDirect: mockTransfer,
      transferHanime: mockTransfer,
      transferHls: async ({ destination }) => ({ destination, warnings: [] }),
      savePoster: async () => '',
      onChange: (job) => {
        if (job.status === 'success' || job.status === 'partial' || job.status === 'failed' || job.status === 'cancelled') {
          finishedJob = job
          finishedPromiseResolve()
        }
      }
    })

    db.prepare("INSERT OR IGNORE INTO categories(id,kind,name,description,icon,sort_order) VALUES ('fixture-scifi','video','科幻片','','',10)").run()
    const enqueued = await workflow.enqueueBatch({
      items: [{ sourceId: 'stub-general', itemId: 'film-42', title: '星际漫游' }],
      category: '科幻片',
      collectionName: '2026 必看',
      tags: ['已下载'],
      sourceLabel: '1080p'
    })
    assert.equal(enqueued.failed.length, 0)
    assert.equal(enqueued.jobs.length, 1)
    await finishedPromise
    assert.equal(finishedJob?.status, 'success', `download failed: ${finishedJob?.message} / ${finishedJob?.items?.[0]?.error}`)

    const localItem = video.getVideo(db, collected.resourceId)!
    assert.equal(requestedUrls[0], 'https://cdn.general.example/high.mp4', '选择画质使用对应上游地址')
    assert.equal(localItem.storage_state, 'local')
    assert.ok(!isRemoteVideoPath(localItem.path), 'resource.path should now be local path')
    assert.ok(fs.existsSync(localItem.path), 'downloaded file should exist on disk')
    assert.equal(localItem.notes, '留着周末看', 'notes preserved across remote -> local')
    assert.equal(localItem.position_sec, 321, 'watch position preserved across remote -> local')
    assert.equal(localItem.collection_name, '2026 必看', 'collection preserved')

    // 5. Release local file reverts SAME resource.id back to remote while keeping notes & progress
    const preview = previewVideoRemoval(db, {
      resourceIds: [collected.resourceId],
      action: 'release-local',
      deleteLocal: true
    })
    await applyVideoRemoval(db, preview, async (target) => {
      fs.rmSync(target, { force: true })
    })

    const reverted = video.getVideo(db, collected.resourceId)!
    assert.equal(reverted.storage_state, 'remote')
    assert.ok(isRemoteVideoPath(reverted.path))
    assert.equal(reverted.notes, '留着周末看')
    assert.equal(reverted.position_sec, 321)
    assert.ok(!fs.existsSync(localItem.path), 'local video file removed')

    const single = await workflow.enqueueBatch({ items: [{ sourceId: 'stub-general', itemId: 'empty', title: '无剧集的爬虫作品', playUrl: 'https://cdn.general.example/remember.mp4' }] })
    assert.equal(single.jobs[0].items.length, 1, '空剧集列表仍创建一个下载项')
    assert.equal(video.getVideo(db, single.jobs[0].resourceId!)?.remote_play_url, 'https://cdn.general.example/remember.mp4', '直接下载预登记保留播放地址')
    for (let n = 0; n < 100 && ['queued', 'running'].includes(workflow.list().find(j => j.id === single.jobs[0].id)!.status); n++) await new Promise(resolve => setTimeout(resolve, 20))
    const savedSingle = workflow.list().find(j => j.id === single.jobs[0].id)!
    assert.equal(savedSingle.status, 'success')
    assert.ok(fs.statSync(savedSingle.items[0].path).size > 0, '单集下载实际生成文件')
    const legacy = createVideoWorkflow({ db } as Parameters<typeof createVideoWorkflow>[0])
    assert.equal(legacy.list().length,0,'旧下载器不得接管统一源记录')
    assert.equal(workflow.dismiss(savedSingle.id),true)
    assert.equal(workflow.list().some(job=>job.id===savedSingle.id),false)
    assert.ok(fs.existsSync(savedSingle.items[0].path))
    let attempts = 0
    let began!: () => void
    const started = new Promise<void>(resolve => { began = resolve })
    const retryWorkflow = createUnifiedVideoDownloadWorkflow({db,registry,downloadsDirectory:()=>tempRoot,
      transferHanime:mockTransfer,transferHls:async({destination})=>({destination,warnings:[]}),
      transferDirect:async options=>{
        if (++attempts === 1) {
          began()
          return new Promise((_resolve,reject) => options.signal!.addEventListener('abort',()=>reject(new Error('模拟中止')),{once:true}))
        }
        if (attempts === 2) throw new Error('模拟断线')
        return mockTransfer(options)
      }})
    const retryId = (await retryWorkflow.enqueueBatch({items:[{sourceId:'stub-general',itemId:'retry-fixture',title:'重试'}],sourceLabel:'2160p'})).jobs[0].id
    const waitForJob = async () => {
      for (let n=0;n<100;n++) {
        const job = retryWorkflow.list().find(j=>j.id===retryId)!
        if (!['queued','running'].includes(job.status)) return job
        await new Promise(resolve=>setTimeout(resolve,10))
      }
      throw new Error('等待任务超时')
    }
    await started
    assert.equal(legacy.list().length,0)
    assert.equal(retryWorkflow.cancel(retryId),true)
    assert.equal((await waitForJob()).status,'cancelled')
    retryWorkflow.retry(retryId,'remaining')
    assert.equal((await waitForJob()).status,'failed')
    db.exec("CREATE TEMP TRIGGER fail_registration BEFORE INSERT ON video_assets BEGIN SELECT RAISE(ABORT,'模拟登记失败'); END")
    retryWorkflow.retry(retryId,'remaining')
    const pending = await waitForJob()
    assert.equal(pending.items[0].transfer,'complete')
    assert.equal(pending.items[0].registration,'failed')
    db.exec('DROP TRIGGER fail_registration')
    retryWorkflow.retry(retryId,'registration')
    const retried = await waitForJob()
    assert.equal(retried.status,'success', retried.items[0].error)
    assert.ok(retried.warnings.some(w=>w.includes('2160p') && w.includes('720p')))
    assert.equal(attempts,3,'仅重试入库不重复下载')
    await retryWorkflow.stop()
    await workflow.stop()
    await proxy.stop()
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
})

await test('QuickJS Worker sandbox: isolation, host.* APIs, SSRF/whitelist guard, infinite loop kill, OOM guard, challenge retry', async (db) => {
  const pluginCode = `
    defineSource({
      manifest: {
        id: 'demo-sandbox-src',
        name: '沙箱测试源',
        version: '1.0.0',
        apiVersion: '1',
        kind: 'js-plugin',
        contentRating: 'general',
        homeUrl: 'https://demo.example',
        capabilities: { home: true, search: true, playback: { hls: true }, download: true },
        network: { origins: ['https://demo.example'], mediaOrigins: ['https://cdn.demo.example'] }
      },
      async home(params) {
        if (typeof process !== 'undefined' || typeof require !== 'undefined' || typeof window !== 'undefined') {
          throw new Error('SANDBOX_LEAK');
        }
        const prev = await host.storage.get('seen');
        if (!prev) {
          await host.storage.set('seen', 'yes');
          throw new Error('SRC_SITE_VERIFY: 需要人机验证');
        }
        const res = await host.fetch({ url: 'https://demo.example/list?p=' + params.page });
        const cards = host.htmlQuery(res.text, 'a.item').map(function(n) {
          return {
            id: n.attrs['data-id'],
            title: n.text + '-' + host.crypto.md5('abc').slice(0, 4),
            coverUrl: 'https://cdn.demo.example/c.jpg',
            tags: ['测试']
          };
        });
        return { items: cards, page: params.page, pages: 1, size: 24, total: cards.length };
      },
      async search(params) {
        if (params.q === '__ssrf__') {
          await host.fetch({ url: 'http://127.0.0.1:8080/secret' });
        }
        if (params.q === '__evil__') {
          await host.fetch({ url: 'https://evil.example/data' });
        }
        if (params.q === '__loop__') {
          while (true) {}
        }
        if (params.q === '__oom__') {
          var buf = new Uint8Array(40 * 1024 * 1024);
          return { items: [], page: 1, pages: 1, size: 24, total: buf.length };
        }
        return { items: [], page: 1, pages: 1, size: 24, total: 0 };
      },
      async detail(params) {
        const enc = host.crypto.aesEncrypt({ algorithm: 'aes-128-cbc', key: '0123456789abcdef', iv: 'fedcba9876543210', data: 'hello' });
        const dec = host.crypto.aesDecrypt({ algorithm: 'aes-128-cbc', key: '0123456789abcdef', iv: 'fedcba9876543210', data: enc });
        return { id: params.id, title: '详情-' + dec, description: 'ok', coverUrl: '', tags: [], episodes: [] };
      },
      async playback(params) {
        return { title: params.id, videoUrl: 'https://cdn.demo.example/play.m3u8', format: 'hls' };
      }
    });
  `

  const manifest = await inspectJsPluginCode(pluginCode)
  assert.equal(manifest.id, 'demo-sandbox-src')
  assert.equal(manifest.kind, 'js-plugin')

  const kv = new Map<string, string>()
  const src = createJsPluginVideoSource({
    manifest,
    code: pluginCode,
    bridge: {
      fetch: async (_sid, req) => ({
        status: 200,
        ok: true,
        url: req.url,
        headers: { 'content-type': 'text/html' },
        text: '<div class="list"><a class="item" data-id="v1">片名一</a></div>',
        body: '<div class="list"><a class="item" data-id="v1">片名一</a></div>'
      }),
      storageGet: (k) => kv.get(k) ?? null,
      storageSet: (k, v) => { kv.set(k, v) },
      storageDelete: (k) => { kv.delete(k) }
    }
  })

  // Test automatic challenge retry via VideoSourceRegistry
  let challenges = 0
  const reg = new VideoSourceRegistry({
    db,
    isHentaiHidden: () => false,
    builtins: [src],
    openChallenge: async () => { challenges++; return true }
  })
  const page = await reg.browse('demo-sandbox-src')
  assert.equal(challenges, 1)
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].id, 'v1')
  assert.equal(page.items[0].title, '片名一-9001')

  // Crypto roundtrip inside QuickJS
  const det = await src.detail({ id: 'v1' })
  assert.equal(det.title, '详情-hello')

  // SSRF and domain whitelist guards
  await assert.rejects(() => src.search!({ q: '__ssrf__', page: 1, size: 24 }), /内网/)
  await assert.rejects(() => src.search!({ q: '__evil__', page: 1, size: 24 }), /白名单/)

  // OOM guard under 32 MiB limit
  await assert.rejects(() => src.search!({ q: '__oom__', page: 1, size: 24 }), /memory|out of memory|内存|异常/i)

  // Infinite loop interrupt / watchdog
  const fastTimeoutSrc = createJsPluginVideoSource({
    manifest,
    code: pluginCode,
    timeoutMs: 800
  })
  await assert.rejects(() => fastTimeoutSrc.search!({ q: '__loop__', page: 1, size: 24 }), /interrupted|超时|终止/i)
})

await test('long HLS playlists retain both ends across reloads and drop as a session', async () => {
  const playlist = '#EXTM3U\n' + Array.from({length:2100},(_,i)=>`#EXTINF:4,\n${i+1}.ts`).join('\n')
  const proxy = new MediaProxyService({ maxTokens:1, isHentaiHidden:()=>false,
    fetcher:async (_id,url)=>new Response(url.endsWith('.m3u8') ? playlist : new URL(url).pathname) })
  try {
    const master = proxy.registerToken({url:'https://cdn.example/movie.m3u8',kind:'hls'})
    const read = async (url:string) => (await proxy.handleProtocolRequest(new Request(url))).text()
    const text = await read(master.url)
    const urls = text.split('\n').filter(row => row.startsWith('baoyi:'))
    assert.equal(urls.length,2100)
    assert.equal(await read(master.url),text)
    for (const n of [1,52,53,2100]) assert.equal(await read(urls[n-1]),`/${n}.ts`)
    proxy.registerToken({url:'https://cdn.example/new.mp4'})
    assert.equal((await proxy.handleProtocolRequest(new Request(urls[0]))).status,404)
  } finally { await proxy.stop() }
})
await test('MacCMS matches numbered episodes despite embedded, omitted or out-of-order lines', async db => {
  const apiUrl = 'https://vod.example/api.php/provide/vod/'
  const manifest = buildMacCmsManifest({kind:'maccms',name:'错位测试',apiUrl})
  const source = createMacCmsVideoSource(manifest,{apiUrl},async () => new Response(JSON.stringify({list:[{
    vod_id:1,vod_name:'多线路',vod_play_from:'高清$$$标清$$$备用',
    vod_play_url:'第1集$https://cdn.example/1.m3u8#第2集$https://cdn.example/embed#第3集$https://cdn.example/3.m3u8$$$第1集$https://cdn.example/1.mp4#第2集$https://cdn.example/2.mp4#第3集$https://cdn.example/3.mp4$$$03$https://backup.example/3.mp4#01$https://backup.example/1.mp4'
  }]})))
  const registry = new VideoSourceRegistry({db,builtins:[source],isHentaiHidden:()=>false})
  collectOnlineVideo(db,{sourceId:manifest.id,itemId:'800',title:'另一部',episodes:[{id:'1',episode:1,title:'第一集'}]})
  const detail = await registry.detail(manifest.id,'1')
  assert.equal(detail.resourceId,undefined)
  assert.deepEqual(detail.episodes.map(e=>e.id),['1','2','3'])
  const second = await source.playback({id:'1',ep:'2'})
  assert.deepEqual(second.qualities.map(q=>q.url),['https://cdn.example/2.mp4'])
  const third = await source.playback({id:'1',ep:'3'})
  assert.equal(third.videoUrl,'https://cdn.example/3.m3u8')
  assert.equal(third.qualities[1].label,second.qualities[0].label)
  assert.ok(third.qualities.every(q=>q.url.includes('/3.')))
  await assert.rejects(source.playback({id:'1',ep:'4'}),/暂无可用/)
})
await test('MacCMS v10 & TVBox JSON adapters: safe parsing and JAR/spider rejection', async () => {
  // 1. MacCMS v10 adapter
  const apiUrl = 'https://vod.example/api.php/provide/vod/'
  const manifest = buildMacCmsManifest({ kind: 'maccms', name: '示例片库', apiUrl })
  const maccms = createMacCmsVideoSource(manifest, { apiUrl }, async (url) => {
    const u = new URL(url)
    if (u.searchParams.get('ac') === 'list') {
      return new Response(JSON.stringify({ class: [
        { type_id: 1, type_name: '电影', type_pid: 0 }, { type_id: 2, type_name: '科幻', type_pid: 1 }
      ], list: [] }))
    }
    if (u.searchParams.get('ids') === '101') {
      return new Response(JSON.stringify({
        list: [{
          vod_id: 101,
          vod_name: '太空漫游',
          vod_pic: 'https://img.example/101.jpg',
          vod_year: '2025',
          vod_remarks: '全2集',
          vod_content: '<p>高清无删减</p>',
          vod_play_from: '超清M3U8$$$直链MP4',
          vod_play_url: '第1集$https://cdn.example/1.m3u8#第2集$https://cdn.example/2.m3u8$$$第1集$https://cdn.example/1.mp4#第2集$https://cdn.example/2.mp4'
        }]
      }), { status: 200 })
    }
    return new Response(JSON.stringify({
      page: 1,
      pagecount: 2,
      limit: 20,
      total: 1,
      list: [{ vod_id: 101, vod_name: '太空漫游', vod_pic: 'https://img.example/101.jpg', vod_year: '2025', vod_remarks: '全2集', type_name: '科幻' }]
    }), { status: 200 })
  })

  const home = await maccms.home!({ page: 1, size: 20 })
  assert.equal(home.items.length, 1)
  assert.equal(home.items[0].videoType, 'series')
  assert.deepEqual(home.categories, [{ id: '2', label: '科幻' }], '无需导入前测活也能从接口获取叶子分类')

  const categoryDb = new DatabaseSync(':memory:')
  initSchema(categoryDb, KINDS)
  let selectedCategory = ''
  const registry = new VideoSourceRegistry({ db: categoryDb, builtins: [], isHentaiHidden: () => false,
    pluginFactory: (row) => createMacCmsVideoSource(JSON.parse(row.manifest_json), JSON.parse(row.code_or_config), async (url) => {
      selectedCategory = new URL(url).searchParams.get('t') || ''
      return new Response(JSON.stringify({ class: [{ type_id: 2, type_name: '科幻', type_pid: 0 }], list: [] }))
    })
  })
  registry.savePlugin({ manifest: buildMacCmsManifest({ kind: 'tvbox', name: '直接加入的源', apiUrl }), codeOrConfig: JSON.stringify({ apiUrl }) })
  const sourceId = registry.list()[0].id
  await registry.browse(sourceId, { category: '2' })
  assert.equal(selectedCategory, '2')
  await registry.search(sourceId, { q: '太空', category: '2' })
  assert.equal(selectedCategory, '2', '分类下搜索也应把分类传给接口')
  assert.deepEqual(registry.list()[0].categories, [{ id: '2', label: '科幻' }], '打开后分类应持久保存供下次显示')
  categoryDb.close()

  const detail = await maccms.detail({ id: '101' })
  assert.equal(detail.episodes.length, 2)
  assert.equal(detail.description, '高清无删减')

  const playEp2 = await maccms.playback({ id: '101', ep: '2' })
  assert.equal(playEp2.format, 'hls')
  assert.equal(playEp2.videoUrl, 'https://cdn.example/2.m3u8')
  assert.equal(playEp2.qualities.length, 2)

  assert.deepEqual(await maccms.probeLine!({ baseUrl: new URL(apiUrl).origin }), { ok: true })
  const subscriptionSource = createMacCmsVideoSource(manifest, { apiUrl }, async () =>
    new Response(JSON.stringify({ api_site: { site: { name: '多站订阅', api: apiUrl } } }))
  )
  assert.deepEqual(await subscriptionSource.probeLine!({ baseUrl: new URL(apiUrl).origin }), { ok: false })
  const htmlSource = createMacCmsVideoSource(manifest, { apiUrl }, async () => new Response('<html>站点维护</html>'))
  await assert.rejects(() => htmlSource.probeLine!({ baseUrl: new URL(apiUrl).origin }), /网页 HTML/)
  const wrappedApi = 'https://proxy.example/?url=' + encodeURIComponent(apiUrl)
  let probedUrl = ''
  const wrappedSource = createMacCmsVideoSource(
    buildMacCmsManifest({ kind: 'maccms', name: '包装接口', apiUrl: wrappedApi }), { apiUrl: wrappedApi },
    async (url) => { probedUrl = url; return new Response('{"list":[]}') }
  )
  await wrappedSource.probeLine!({ baseUrl: 'https://proxy.example' })
  assert.equal(new URL(new URL(probedUrl).searchParams.get('url')!).searchParams.get('ac'), 'list')

  // 2. TVBox JSON subscription security filter
  const tvboxRaw = JSON.stringify({
    spider: 'https://untrusted.example/custom.jar;md5;1234',
    sites: [
      { key: 'good1', name: '标准影视JSON', type: 1, api: 'https://cms.example/api.php/provide/vod/' },
      { key: 'bad_jar', name: '豆瓣JAR爬虫', type: 3, api: 'csp_Douban', ext: 'custom.jar' },
      { key: 'bad_js', name: 'JS脚本爬虫', type: 1, api: 'https://evil.example/spider.js' },
      { key: 'bad_ssrf', name: '内网探测', type: 1, api: 'http://127.0.0.1:9000/api' },
      { key: 'bad_file', name: '本地路径', type: 0, api: 'file:///C:/Windows/win.ini' }
    ]
  })
  const parsed = parseTvBoxSubscriptionJson(tvboxRaw)
  assert.equal(parsed.accepted.length, 1)
  assert.equal(parsed.accepted[0].manifest.name, '标准影视JSON')
  assert.equal(parsed.rejected.length, 4)
})

await test('crawler.v3 subprocess: real CRAWLER_PROTOCOL (--job, ISO deadline_at, Python CRAWLER_FEEDS, locator, heartbeat, stop)', async (db) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-crawler-v3-'))
  try {
    // 1. Standard crawler.v3 2-phase script matching CRAWLER_PROTOCOL.md verbatim
    const crawlerFile = path.join(dir, 'demo-crawler.cjs')
    fs.writeFileSync(crawlerFile, `
const CRAWLER_NAME = "示例爬虫V3";
const CRAWLER_PROTOCOL = "crawler.v3";
const CRAWLER_FEEDS = '[{"id":"top","label":"本月最热","default":true},{"id":"new","label":"最新"}]';

const fs = require("node:fs");
const readline = require("node:readline");
const jobIdx = process.argv.indexOf("--job");
if (jobIdx < 0 || !process.argv[jobIdx + 1]) {
  process.stderr.write("missing --job\\n");
  process.exit(2);
}
const job = JSON.parse(fs.readFileSync(process.argv[jobIdx + 1], "utf8"));
if (job.protocol !== "crawler.v3" || job.feed_id !== "top" || job.network.proxy_url !== "http://127.0.0.1:7890") {
  process.stderr.write("bad job.json: " + JSON.stringify(job) + "\\n");
  process.exit(3);
}
if (process.env.HTTP_PROXY !== "http://127.0.0.1:7890" || process.env.HTTPS_PROXY !== "http://127.0.0.1:7890") {
  process.stderr.write("missing proxy env\\n");
  process.exit(4);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  process.stderr.write("[log] received " + msg.type + "\\n");
  if (!msg.deadline_at || !/T.*Z$/.test(msg.deadline_at)) {
    process.stderr.write("bad ISO deadline_at: " + msg.deadline_at + "\\n");
    process.exit(5);
  }
  if (msg.type === "discover") {
    console.log(JSON.stringify({ type: "heartbeat", request_id: msg.request_id }));
    console.log(JSON.stringify({
      type: "page",
      request_id: msg.request_id,
      items: [
        { discovery_key: "detail:k1", source_id: "k1", locator: { id: "k1", token: "loc-1" } },
        { discovery_key: "detail:k2", source_id: "k2", locator: { id: "k2", token: "loc-2" } },
        { discovery_key: "detail:k3", source_id: "k3", locator: { id: "k3", token: "loc-3" } }
      ],
      next_cursor: job.config.preview ? "more" : null
    }));
  } else if (msg.type === "resolve") {
    const key = msg.candidate.discovery_key;
    if (key === "detail:k1") {
      process.stderr.write("BUG: k1 should have been deduped!\\n");
      process.exit(9);
    }
    if (msg.candidate.locator.token !== "loc-2" && msg.candidate.locator.token !== "loc-3") {
      process.stderr.write("BUG: locator was not forwarded verbatim!\\n");
      process.exit(10);
    }
    if (key === "detail:k3") {
      console.log(JSON.stringify({ type: "error", request_id: msg.request_id, scope: "item", code: "not_found", message: "视频已下架", retryable: false }));
      return;
    }
    console.log(JSON.stringify({ type: "heartbeat", request_id: msg.request_id }));
    console.log(JSON.stringify({
      type: "item",
      request_id: msg.request_id,
      discovery_key: key,
      source_id: "k2",
      title: "新发现作品-完整版",
      description: "外部爬虫解析内容",
      author: "创作者A",
      duration_seconds: 1234,
      detail_url: "https://site.crawler.example/v/k2",
      media: { type: "url", url: "https://cdn.crawler.example/k2.m3u8", headers: { Referer: "https://site.crawler.example/v/k2" } },
      thumbnail: job.config.preview ? { type: "url", url: "http://127.0.0.1/bad.jpg" } : { type: "url", url: "https://cdn.crawler.example/k2.jpg" },
      tags: ["动作"]
    }));
  } else if (msg.type === "stop") {
    console.log(JSON.stringify({ type: "stopped", request_id: msg.request_id }));
    process.exit(0);
  }
});
`, 'utf8')

    const header = parseCrawlerV3Header(crawlerFile)
    assert.equal(header.name, '示例爬虫V3')
    assert.equal(header.protocol, 'crawler.v3')
    assert.equal(header.feeds.length, 2)
    assert.equal(header.feeds[0].id, 'top')
    assert.equal(header.feeds[0].label, '本月最热')
    const manifest = buildCrawlerV3Manifest(header)

    // Pre-collect detail:k1 so host dedupe MUST skip resolving k1
    collectOnlineVideo(db, {
      sourceId: manifest.id,
      itemId: 'detail:k1',
      title: '已存在作品'
    })

    const beforePreview = db.prepare("SELECT COUNT(*) AS n FROM resource").get() as { n: number }
    const preview = await runCrawlerV3({
      db, sourceId: manifest.id, scriptPath: crawlerFile, feed: 'top', limit: 1,
      timeoutMs: 10_000, proxyUrl: 'http://127.0.0.1:7890', config: { preview: true }
    })
    assert.equal(preview.resolved, 1, '目标数量限制已解析结果，不依赖入库数量')
    assert.equal(preview.discovered, 3, '达到解析目标后不再抓下一页')
    assert.equal(preview.collected, 0, '采集默认不收藏入库')
    assert.equal(preview.items.length, 1)
    assert.equal(preview.items[0].thumbnail, undefined, '封面无效时仍保留已解析作品')
    assert.equal(preview.itemErrors.length, 1)
    assert.equal(preview.items[0].discovery_key, 'detail:k2')
    assert.equal(preview.items[0].media.headers?.Referer, 'https://site.crawler.example/v/k2')
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM resource").get(), beforePreview, '预览不得新增库记录')

    const res = await runCrawlerV3({
      db,
      sourceId: manifest.id,
      scriptPath: crawlerFile,
      feed: 'top',
      limit: 10,
      collectToLibrary: true,
      timeoutMs: 10_000,
      category: '动作片',
      collectionName: '爬虫新片',
      proxyUrl: 'http://127.0.0.1:7890'
    })
    assert.equal(res.discovered, 3)
    assert.equal(res.deduped, 1)
    assert.equal(res.resolved, 1)
    assert.equal(res.collected, 1)
    assert.equal(res.nextCursor, '')
    assert.equal(res.circuitBroken, false)
    assert.equal(res.itemErrors.length, 1)
    assert.equal(res.itemErrors[0].code, 'not_found')
    assert.ok(res.stderrTail.some((l) => l.includes('[log] received discover')))
    assert.ok(res.stderrTail.some((l) => l.includes('[log] received stop')))

    // Verify k2 is stored as remote with playUrl, duration, detail_url, and collection
    const list = video.listVideos(db, { storage: 'remote' })
    const k2 = list.find((v) => v.remote_id === 'detail:k2')
    assert.ok(k2)
    assert.equal(k2.remote_play_url, 'https://cdn.crawler.example/k2.m3u8')
    assert.equal(k2.collection_name, '爬虫新片')
    assert.equal(k2.duration_sec, 1234)
    assert.equal(k2.official_url, 'https://site.crawler.example/v/k2')

    // 2. Reject local file media output (forbid script self-downloading)
    const badFileCrawler = path.join(dir, 'bad-file-crawler.cjs')
    fs.writeFileSync(badFileCrawler, `
const CRAWLER_NAME = "非法本地文件爬虫";
const CRAWLER_PROTOCOL = "crawler.v3";
const CRAWLER_FEEDS = '[{"id":"default","label":"默认","default":true}]';
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.type === "discover") {
    console.log(JSON.stringify({ type: "page", request_id: m.request_id, items: [{ discovery_key: "x1", source_id: "x1", locator: { id: "x1" } }], next_cursor: null }));
  } else if (m.type === "resolve") {
    console.log(JSON.stringify({ type: "item", request_id: m.request_id, discovery_key: "x1", source_id: "x1", title: "X", media: { type: "file", path: "C:\\\\downloaded.mp4" } }));
  }
});
`, 'utf8')
    await assert.rejects(
      () => runCrawlerV3({ db, sourceId: 'bad-file-src', scriptPath: badFileCrawler, timeoutMs: 5000 }),
      /禁止爬虫自行下载本地文件/
    )

    // 3. Source-level circuit breaker (rate_limited)
    const breakerCrawler = path.join(dir, 'breaker-crawler.cjs')
    fs.writeFileSync(breakerCrawler, `
const CRAWLER_NAME = "熔断测试爬虫";
const CRAWLER_PROTOCOL = "crawler.v3";
const CRAWLER_FEEDS = '[{"id":"default","label":"默认","default":true}]';
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.type === "discover") {
    console.log(JSON.stringify({ type: "error", request_id: m.request_id, scope: "source", code: "rate_limited", message: "触发频率限制", retryable: true }));
  }
});
`, 'utf8')
    const breakerRes = await runCrawlerV3({ db, sourceId: 'breaker-src', scriptPath: breakerCrawler, timeoutMs: 5000 })
    assert.equal(breakerRes.circuitBroken, true)
    assert.match(breakerRes.circuitReason || '', /频率限制/)

    // 4. Deadline enforcement kills hung subprocess
    const hungCrawler = path.join(dir, 'hung-crawler.cjs')
    fs.writeFileSync(hungCrawler, `
const CRAWLER_NAME = "超时爬虫";
const CRAWLER_PROTOCOL = "crawler.v3";
const CRAWLER_FEEDS = '[{"id":"default","label":"默认","default":true}]';
setInterval(() => {}, 1000);
`, 'utf8')
    await assert.rejects(
      () => runCrawlerV3({ db, sourceId: 'hung-src', scriptPath: hungCrawler, timeoutMs: 2000 }),
      /时限|强制终止/
    )

    // 5. Real reference SpiderFor91 91Porn.py static header check (if present locally)
    const ref91 = path.resolve('reference/2026.12.13 视频库参考/SpiderFor91-main/91Porn/91Porn.py')
    if (fs.existsSync(ref91)) {
      const h91 = parseCrawlerV3Header(ref91)
      assert.equal(h91.name, '91Porn')
      assert.equal(h91.protocol, 'crawler.v3')
      assert.equal(h91.feeds[0].id, 'top')
      assert.equal(h91.feeds[0].label, '本月最热')
      assert.equal(h91.feeds[1].id, 'new')
    }

    // 6. CLI verify-source smoke test on crawler + JS plugin
    const cliOut1 = execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/verify-source.ts', crawlerFile], { encoding: 'utf8' })
    assert.match(cliOut1, /PASS crawler\.v3/)

    const samplePlugin = path.join(dir, 'sample-plugin.js')
    fs.writeFileSync(samplePlugin, `
defineSource({
  manifest: {
    id: 'cli-smoke-src',
    name: 'CLI 验收示例',
    version: '1.0.0',
    apiVersion: '1',
    contentRating: 'general',
    capabilities: { home: true },
    network: { origins: ['https://example.com'] }
  },
  async home() { return { items: [], page: 1, pages: 1 } },
  async detail() { return { id: '1', title: '1', description: '', coverUrl: '', tags: [], episodes: [] } },
  async playback() { return { title: '1', videoUrl: 'https://example.com/1.mp4' } }
});
`, 'utf8')
    const cliOut2 = execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/verify-source.ts', samplePlugin], { encoding: 'utf8' })
    assert.match(cliOut2, /PASS manifest/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('VF-01/VF-02: catalogue source kind=catalogue, toggle & remove sync with video_discovery_sources', (db) => {
  const cat = createDiscoveryCatalogue(db)
  cat.importSource({
    schemaVersion: 1,
    id: 'demo-web-cat',
    name: '测试网页目录',
    homeUrl: 'https://webcat.example/',
    entries: [
      { id: 'e1', code: 'ABC-001', title: '目录影片', description: 'desc', coverUrl: '', pageUrl: 'https://webcat.example/e1', playUrl: '', tags: ['测试'], year: 2026, rankings: [], downloads: [] }
    ]
  })
  const registry = new VideoSourceRegistry({ db, isHentaiHidden: () => false, builtins: [], catalogue: cat })
  const listed = registry.list(true)
  const catSummary = listed.find((s) => s.id === 'catalogue:demo-web-cat')
  assert.ok(catSummary)
  assert.equal(catSummary.kind, 'catalogue', 'catalogue source must NOT be marked builtin')
  assert.equal(catSummary.enabled, true)

  assert.equal(registry.togglePlugin('catalogue:demo-web-cat', false), true)
  assert.equal(registry.list(false).some((s) => s.id === 'catalogue:demo-web-cat'), false)
  assert.equal(registry.list(true).find((s) => s.id === 'catalogue:demo-web-cat')?.enabled, false)

  assert.equal(registry.removePlugin('catalogue:demo-web-cat'), true)
  assert.equal(cat.sources().length, 0)
  assert.equal(registry.list(true).some((s) => s.id === 'catalogue:demo-web-cat'), false)
})

await test('VF-03/VF-05: Hanime collect enriches full detail & playback proxies all qualities', async (db) => {
  const detailHtml = `<!doctype html><html><head>
    <meta property="og:url" content="https://hanime1.me/watch?v=408317" />
    <meta property="og:image" content="https://cdn.hanime1.me/image/cover/408317.jpg" />
    <meta property="article:published_time" content="2025-06-15" />
    <meta property="og:video:duration" content="PT20M30S" />
  </head><body>
    <h3 id="shareBtn-title">オリジナル原名</h3>
    <div class="video-details-wrapper">
      <div>中文译名示例</div>
      <div class="video-caption-text">这是完整的里番简介内容</div>
      <a id="video-artist-name">测试厂牌社</a>
      <div class="single-video-tag"><a href="/t/1">#中文字幕 (120)</a></div>
      <div class="single-video-tag"><a href="/t/2">#纯爱 (88)</a></div>
    </div>
    <video id="player" poster="https://cdn.hanime1.me/image/thumbnail/408317.jpg">
      <source src="https://vdownload.hembed.com/408317-1080p.mp4" size="1080" type="video/mp4" />
      <source src="https://1497203185.rsc.cdn77.org/408317-720p.mp4" size="720" type="video/mp4" />
    </video>
    <div id="video-playlist-wrapper">
      <div id="playlist-top-block"><h4><a>示例系列名</a></h4></div>
      <div id="playlist-scroll">
        <div class="playlist-hover-wrap" data-href="https://hanime1.me/watch?v=408317"><h4 class="video-title"><a>第 1 集</a></h4><img class="main-thumb" src="https://cdn.hanime1.me/t1.jpg" /></div>
        <div class="playlist-hover-wrap" data-href="https://hanime1.me/watch?v=408318"><h4 class="video-title"><a>第 2 集</a></h4><img class="main-thumb" src="https://cdn.hanime1.me/t2.jpg" /></div>
      </div>
    </div>
  </body></html>`

  const hanime = createHanimeVideoSource({
    fetcher: async () => new Response(detailHtml, { status: 200, headers: { 'Content-Type': 'text/html' } })
  })
  const proxy = new MediaProxyService({
    isHentaiHidden: () => false,
    fetcher: async () => new Response('ok', { status: 200 })
  })
  const registry = new VideoSourceRegistry({ db, isHentaiHidden: () => false, builtins: [hanime], mediaProxy: proxy })

  // VF-03: collecting with minimal card fields auto-enriches full metadata
  const outcome = await collectOnlineVideoWithDetail(db, registry, {
    sourceId: 'hanime',
    itemId: '408317',
    title: '列表简略标题'
  })
  assert.equal(outcome.detailEnriched, true)
  const saved = video.getVideo(db, outcome.resourceId)!
  assert.equal(saved.hanime_id, '408317')
  assert.equal(saved.name_zh, '示例系列名')
  assert.equal(saved.name_en, 'オリジナル原名')
  assert.equal(saved.original_description, '这是完整的里番简介内容')
  assert.ok(saved.hanime_tags.includes('中文字幕'))
  assert.ok(saved.hanime_tags.includes('纯爱'))
  assert.equal(saved.year, 2025)
  assert.equal(saved.poster_source, 'https://cdn.hanime1.me/image/cover/408317.jpg')
  assert.equal(saved.thumbnail_source, 'https://cdn.hanime1.me/image/thumbnail/408317.jpg')
  const eps = video.listEpisodes(db, outcome.resourceId)
  assert.equal(eps.length, 2)
  assert.equal(eps[0].studio, '测试厂牌社')

  // VF-03 graceful degrade when detail fails
  const failingHanime = createHanimeVideoSource({
    fetcher: async () => new Response('fail', { status: 502 })
  })
  const failReg = new VideoSourceRegistry({ db, isHentaiHidden: () => false, builtins: [failingHanime] })
  const degraded = await collectOnlineVideoWithDetail(db, failReg, {
    sourceId: 'hanime',
    itemId: '999999',
    title: '降级测试里番'
  })
  assert.equal(degraded.detailEnriched, false)
  assert.ok(degraded.detailWarning && degraded.detailWarning.length > 0)

  // VF-05: playback registers baoyi://media-proxy/ on EVERY quality
  const play = await registry.playback('hanime', '408317')
  assert.match(play.proxyUrl || '', /^baoyi:\/\/media-proxy\//)
  assert.equal(play.qualities.length, 2)
  for (const q of play.qualities) {
    assert.match(q.url, /^baoyi:\/\/media-proxy\//)
    assert.match(q.proxyUrl || '', /^baoyi:\/\/media-proxy\//)
  }
  await proxy.stop()
})

await test('VF-06/VF-08/VF-09: Base58 format=2, MoonTV config, bad MacCMS guard, HGhubX deep link/share code/QuickJS host.* runtime', async (db) => {
  // 1. Base58 encode helper for testing MoonTV/LunaTV format=2
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
  const encodeBase58 = (buf: Buffer): string => {
    let x = BigInt('0x' + (buf.toString('hex') || '0'))
    let out = ''
    while (x > 0n) {
      out = ALPHABET[Number(x % 58n)] + out
      x /= 58n
    }
    for (const b of buf) {
      if (b === 0) out = '1' + out
      else break
    }
    return out
  }

  const moonConfig = JSON.stringify({
    cache_time: 7200,
    api_site: {
      demo1: { api: 'https://vod1.example/api.php/provide/vod', name: '示例站一' },
      bad1: { api: 'http://127.0.0.1:8080/api', name: '内网坏站' }
    }
  })
  const b58Text = encodeBase58(Buffer.from(moonConfig, 'utf8'))
  assert.equal(decodeBase58(b58Text).toString('utf8'), moonConfig)

  const parsedB58 = parseTvBoxSubscriptionJson(b58Text)
  assert.equal(parsedB58.accepted.length, 1)
  assert.equal(parsedB58.accepted[0].manifest.name, '示例站一')
  assert.equal(parsedB58.rejected.length, 1)

  // 2. probeMacCmsEndpoint rejects bad HTML and detects subscription payloads
  await assert.rejects(
    () => probeMacCmsEndpoint('https://bad.example/api', async () => new Response('<html>not json</html>', { status: 200 })),
    /HTML|标准 MacCMS/
  )
  const probedSub = await probeMacCmsEndpoint('https://pz.example/?format=2', async () => new Response(b58Text, { status: 200 }))
  assert.equal(probedSub.kind, 'subscription')

  // 3. inspectJsPluginCode gives clear Chinese guidance when pasted URL or JSON
  await assert.rejects(() => inspectJsPluginCode('https://raw.githubusercontent.com/666zmy/MoonTV/refs/heads/main/config.json'), /智能导入/)
  await assert.rejects(() => inspectJsPluginCode('{"api_site":{}}'), /智能导入/)

  // 4. HGhubX v1 package: deep link unwrap, share code gzip+b64url, smart import & QuickJS sync host.* execution
  const targetUrl = unwrapHghubxDeepLink('hghubx://import?url=https%3A%2F%2Ffastly.jsdelivr.net%2Fnpm%2Fhghg-src%40latest%2Fhg.json')
  assert.equal(targetUrl, 'https://fastly.jsdelivr.net/npm/hghg-src@latest/hg.json')

  const hghubxPkg = {
    schemaVersion: 1,
    manifest: {
      schemaVersion: 1,
      id: 'com.demo.hghubx',
      name: 'HGhubX 示例源',
      version: '1.2.0',
      apiVersion: '1',
      description: '用于验证 HGhubX v1 兼容层',
      author: 'Tester',
      runtime: { kind: 'quickjs', entry: 'inline' },
      network: {
        origins: ['https://api.hghubx.example'],
        mediaOrigins: ['https://cdn.hghubx.example'],
        mode: 'http'
      },
      capabilities: {
        home: true,
        search: true,
        catalog: { categories: true },
        detail: { episodes: true },
        playback: { hls: true, mp4: true, qualities: true }
      },
      catalog: {
        channels: [{ id: 'drama', label: '剧集' }]
      }
    },
    code: `
      module.exports = {
        home(input, h) {
          h.storage.set('temp', 'abc');
          var v = h.storage.get('temp');
          h.storage.set('temp', null);
          var afterDel = h.storage.get('temp');
          if (v !== 'abc' || afterDel !== null) throw new Error('storage mismatch');
          var kp1 = h.crypto.ecdhP256Create();
          var kp2 = h.crypto.ecdhP256Create();
          var keys1 = h.crypto.ecdhP256Derive(kp1.handle, kp2.publicKeyB64Url, h.crypto.base64Encode('salt').b64url, ['k1']);
          var keys2 = h.crypto.ecdhP256Derive(kp2.handle, kp1.publicKeyB64Url, h.crypto.base64Encode('salt').b64url, ['k1']);
          if (keys1[0] !== keys2[0]) throw new Error('ecdh mismatch');
          var enc = h.crypto.aes256GcmEncrypt({ keyB64: keys1[0], nonceB64: h.crypto.randomBytes(12).b64, plaintextUtf8: 'secret-ok' });
          var res = h.fetch({ url: h.info.baseUrl + '/home?p=' + input.page });
          var data = JSON.parse(res.text);
          return {
            items: [{ id: 10001, title: data.title + ':' + enc.ciphertextB64.length, cover: 'https://cdn.hghubx.example/c.jpg', tags: ['高清'], score: 9.1, episode_count: 2, total_episodes: 2, is_finished: true }],
            pagination: { page: input.page, pages: 3, size: input.size, total: 50 }
          };
        },
        detail(input) {
          return {
            id: input.id,
            title: 'HG影片#' + input.id,
            description: '完整简介',
            cover: 'https://cdn.hghubx.example/c.jpg',
            tags: ['剧情'],
            author: { id: 1, name: '作者X' },
            episodes: [{ ep_num: 1, title: '第1集', duration: 1800 }, { ep_num: 2, title: '第2集', duration: 1900 }]
          };
        },
        playback(input) {
          return {
            id: input.id,
            ep: input.ep,
            title: 'HG影片 第' + input.ep + '集',
            video_url: 'https://cdn.hghubx.example/' + input.id + '/' + input.ep + '.m3u8',
            headers: { Referer: 'https://api.hghubx.example/' }
          };
        }
      };
    `
  }

  // Test hghubx-src:// share code decode
  const shareCode = 'hghubx-src://' + zlib.gzipSync(Buffer.from(JSON.stringify(hghubxPkg), 'utf8')).toString('base64url')
  const decodedPkgs = decodeHghubxShareCode(shareCode)
  assert.equal(decodedPkgs.length, 1)
  assert.equal(decodedPkgs[0].manifest.id, 'com.demo.hghubx')

  // Test executeSmartImport with hghubx://import?url=...
  const kv = new Map<string, string>()
  const registry = new VideoSourceRegistry({
    db,
    isHentaiHidden: () => false,
    builtins: [],
    pluginFactory: (row) => {
      const m = JSON.parse(row.manifest_json)
      return createJsPluginVideoSource({
        manifest: m,
        code: row.code_or_config,
        bridge: {
          fetch: async (_sid, req) => ({
            status: 200,
            ok: true,
            url: req.url,
            headers: { 'content-type': 'application/json' },
            text: JSON.stringify({ title: '同步拉取成功' }),
            body: JSON.stringify({ title: '同步拉取成功' })
          }),
          storageGet: (k) => kv.get(k) ?? null,
          storageSet: (k, v) => { kv.set(k, v) },
          storageDelete: (k) => { kv.delete(k) }
        }
      })
    }
  })

  const imported = await executeSmartImport(
    { input: 'hghubx://import?url=https%3A%2F%2Fcdn.example%2Fhg.json' },
    {
      registry,
      isHentaiHidden: () => false,
      fetcher: async () => new Response(JSON.stringify(hghubxPkg), { status: 200 })
    }
  )
  assert.equal(imported.detectedKind, 'hghubx-plugin')
  assert.equal(imported.imported.length, 1)
  assert.equal(imported.imported[0].id, 'com.demo.hghubx')

  const page = await registry.browse('com.demo.hghubx', { page: 1, size: 20 })
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].id, '10001')
  assert.match(page.items[0].title, /^同步拉取成功:\d+$/)
  assert.equal(page.items[0].coverUrl, 'https://cdn.hghubx.example/c.jpg')
  assert.equal(page.pages, 3)

  const det = await registry.detail('com.demo.hghubx', '10001')
  assert.equal(det.episodes.length, 2)
  assert.equal(det.artist, '作者X')

  const play = await registry.playback('com.demo.hghubx', '10001', '2')
  assert.equal(play.videoUrl, 'https://cdn.hghubx.example/10001/2.m3u8')
  assert.equal(play.format, 'hls')
})

await test('MediaProxy CORS + MacCMS embed-line filtering + Pre-import subscription playability probe', async () => {
  // 1. MediaProxy returns CORS headers + handles OPTIONS 204 + rejects non-M3U8 HTML
  const proxy = new MediaProxyService({
    isHentaiHidden: () => false,
    fetcher: async (_sid, url) => {
      if (url.endsWith('/bad.m3u8')) {
        return new Response('<html>not m3u8</html>', { status: 200, headers: { 'content-type': 'text/html' } })
      }
      return new Response('#EXTM3U\n#EXTINF:6,\nseg0.ts\n#EXT-X-ENDLIST\n', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' }
      })
    }
  })
  const okTok = proxy.registerToken({ url: 'https://cdn.example/live/index.m3u8', kind: 'hls' })
  const badTok = proxy.registerToken({ url: 'https://cdn.example/bad.m3u8', kind: 'hls' })
  const optRes = await proxy.handleProtocolRequest(new Request(okTok.url, { method: 'OPTIONS' }))
  assert.equal(optRes.status, 204)
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*')
  const m3u8Res = await proxy.handleProtocolRequest(new Request(okTok.url, { method: 'GET' }))
  assert.equal(m3u8Res.status, 200)
  assert.equal(m3u8Res.headers.get('access-control-allow-origin'), '*')
  const badRes = await proxy.handleProtocolRequest(new Request(badTok.url, { method: 'GET' }))
  assert.equal(badRes.status, 502)
  assert.equal(badRes.headers.get('access-control-allow-origin'), '*')
  await proxy.stop()

  // 2. MacCMS strips HTML share/embed lines and orders HLS ahead of direct
  const parsedLines = parseMacCmsPlayUrls(
    'feifan$$$ffmp4$$$ffm3u8',
    '第1集$https://vod.example/share/abc123$$$第1集$https://vod.example/v1.mp4$$$第1集$https://vod.example/index.m3u8'
  )
  assert.deepEqual([...parsedLines.keys()], ['ffm3u8', 'ffmp4'])
  assert.equal(parsedLines.get('ffm3u8')?.[0].format, 'hls')

  // 3. probeMacCmsSubscriptionSite end-to-end verification (playable / embed-only / 403 CDN)
  const okProbe = await probeMacCmsSubscriptionSite(
    { id: 's1', name: '可用站', apiUrl: 'https://ok.example/api.php/provide/vod/' },
    async (u) => {
      if (u.includes('ac=detail')) {
        return new Response(
          JSON.stringify({
            class: [{ type_id: 1, type_name: '电影', type_pid: 0 }],
            list: [{ vod_id: 1, vod_name: '片', vod_play_from: 'share$$$m3u8', vod_play_url: '正片$https://ok.example/share/1$$$正片$https://cdn.ok.example/1.m3u8' }]
          }),
          { status: 200 }
        )
      }
      return new Response('#EXTM3U\n#EXTINF:5,\n0.ts\n', { status: 200 })
    }
  )
  assert.equal(okProbe.ok, true)
  assert.equal(okProbe.playable, true)
  assert.equal(okProbe.categories?.[0]?.label, '电影')

  const embedOnlyProbe = await probeMacCmsSubscriptionSite(
    { id: 's2', name: '纯嵌套站', apiUrl: 'https://embed.example/api.php/provide/vod/' },
    async () =>
      new Response(
        JSON.stringify({
          list: [{ vod_id: 1, vod_name: '片', vod_play_from: 'yun', vod_play_url: '正片$https://embed.example/share/12345' }]
        }),
        { status: 200 }
      )
  )
  assert.equal(embedOnlyProbe.ok, false)
  assert.match(embedOnlyProbe.reason || '', /无直链片源/)

  const blockedCdnProbe = await probeMacCmsSubscriptionSite(
    { id: 's3', name: '受限CDN站', apiUrl: 'https://geo.example/api.php/provide/vod/' },
    async (u) => {
      if (u.includes('ac=detail')) {
        return new Response(
          JSON.stringify({
            list: [{ vod_id: 1, vod_name: '片', vod_play_from: 'm3u8', vod_play_url: '正片$https://geo-cdn.example/1.m3u8' }]
          }),
          { status: 200 }
        )
      }
      return new Response('forbidden', { status: 403 })
    }
  )
  assert.equal(blockedCdnProbe.ok, false)
  assert.match(blockedCdnProbe.reason || '', /片源受限 \(403\)/)
})

await test('VF-01: verifyDecodableImageBuffer/File rejects encrypted ciphertext and accepts valid PNG', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-vf01-'))
  try {
    const fakeCiphertext = crypto.randomBytes(4096)
    const badPath = path.join(dir, 'encrypted.jpg')
    fs.writeFileSync(badPath, fakeCiphertext)
    assert.equal((await verifyDecodableImageBuffer(fakeCiphertext)).ok, false)
    assert.equal((await verifyDecodableImageFile(badPath)).ok, false)

    const canvas = createCanvas(120, 180)
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#336699'
    ctx.fillRect(0, 0, 120, 180)
    const validPng = canvas.toBuffer('image/png')
    const goodPath = path.join(dir, 'valid.png')
    fs.writeFileSync(goodPath, validPng)
    const okBuf = await verifyDecodableImageBuffer(validPng)
    assert.equal(okBuf.ok, true)
    assert.equal(okBuf.width, 120)
    assert.equal(okBuf.height, 180)
    assert.equal((await verifyDecodableImageFile(goodPath)).ok, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('VF-19: probeLines rejects HTTP 451/403/404 with clear Chinese diagnostics and passes 200', async (db) => {
  const javdb = createJavdbVideoSource({
    fetcher: async (input) => {
      const u = String(input)
      if (u.includes('javdb.com')) return new Response('blocked', { status: 451 })
      if (u.includes('missav.ws')) return new Response('<html><title>OK</title></html>', { status: 200 })
      return new Response('forbidden', { status: 403 })
    }
  })
  const registry = new VideoSourceRegistry({ db, isHentaiHidden: () => false, builtins: [javdb] })
  const res = await registry.probeLines('javdb', ['https://javdb.com', 'https://missav.ws'])
  const jRow = res.find((r) => r.baseUrl === 'https://javdb.com')!
  const mRow = res.find((r) => r.baseUrl === 'https://missav.ws')!
  assert.equal(jRow.ok, false)
  assert.match(jRow.error || '', /451/)
  assert.equal(mRow.ok, true)
})

await test('VF-24: crawler-preview-store persists, deduplicates incrementally, strips proxy token, and clears', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-vf24-'))
  try {
    const first = mergeCrawlerPreviewCache(dir, {
      sourceId: 'crawler:demo',
      feed: 'top',
      discovered: 2,
      deduped: 0,
      resolved: 2,
      collected: 0,
      items: [
        { discovery_key: 'k1', source_id: 'k1', title: '作品1', media: { type: 'url', url: 'https://cdn.example/1.m3u8' }, coverProxyUrl: 'baoyi://media-proxy/ephemeral-1' },
        { discovery_key: 'k2', source_id: 'k2', title: '作品2', media: { type: 'url', url: 'https://cdn.example/2.m3u8' }, coverProxyUrl: 'baoyi://media-proxy/ephemeral-2' }
      ],
      nextCursor: 'p2',
      circuitBroken: false,
      itemErrors: [],
      stderrTail: []
    })
    assert.equal(first.items.length, 2)
    assert.equal(first.items[0].coverProxyUrl, undefined)

    // Incremental append merges new item at front, deduplicates k1, keeps k2
    const second = mergeCrawlerPreviewCache(dir, {
      sourceId: 'crawler:demo',
      feed: 'top',
      discovered: 2,
      deduped: 1,
      resolved: 2,
      collected: 0,
      items: [
        { discovery_key: 'k3', source_id: 'k3', title: '作品3', media: { type: 'url', url: 'https://cdn.example/3.m3u8' } },
        { discovery_key: 'k1', source_id: 'k1', title: '作品1-新版', media: { type: 'url', url: 'https://cdn.example/1-new.m3u8' } }
      ],
      nextCursor: 'p3',
      circuitBroken: false,
      itemErrors: [],
      stderrTail: []
    })
    assert.deepEqual(second.items.map((it) => it.discovery_key), ['k3', 'k1', 'k2'])
    assert.equal(second.items[1].title, '作品1-新版')

    const reloaded = loadCrawlerPreviewCache(dir, 'crawler:demo')
    assert.ok(reloaded)
    assert.deepEqual(reloaded!.items.map((it) => it.discovery_key), ['k3', 'k1', 'k2'])

    assert.equal(clearCrawlerPreviewCache(dir, 'crawler:demo'), true)
    assert.equal(loadCrawlerPreviewCache(dir, 'crawler:demo'), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\nverify-video-sources: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
