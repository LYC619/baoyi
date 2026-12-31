/**
 * 影视库同体双态与多源平台隐藏桌面隔离 UI 验收脚本（不触碰正式库）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {execFileSync} from 'node:child_process'
import { loadPlaywright, electronTestEnv } from './helpers/playwright.ts'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { insertVideo, upsertRemoteVideo, type VideoPayload } from '../electron/kinds/video/db.ts'
import { createDiscoveryCatalogue } from '../electron/kinds/video/discovery/catalogue.ts'

const { _electron } = loadPlaywright()
if (process.env.BAOYI_VIDEO_SOURCES_LIVE === '1') {
  await runLiveVideoSources()
  process.exit(process.exitCode || 0)
}
const packed = process.argv[2]
const output = path.resolve(process.argv[3] || 'output/video-sources-ui-verification')
fs.mkdirSync(output, { recursive: true })
const profile = fs.mkdtempSync(path.join(output, 'profile-'))
const mediaDir = path.join(profile, 'media')
fs.mkdirSync(mediaDir, { recursive: true })

// Seed isolated DB with local and online works, plus two archived types.
const db = new DatabaseSync(path.join(profile, 'baoyi.db'))
initSchema(db, KINDS)
for (const [k, v] of Object.entries({ onboarded: true, theme: 'light', hide_hentai: true })) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(k, JSON.stringify(v))
}

const localFile = path.join(mediaDir, 'local-film.mp4')
if (process.env.BAOYI_TEST_FFMPEG) {
  db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('ffmpeg_path',JSON.stringify(process.env.BAOYI_TEST_FFMPEG))
  execFileSync(process.env.BAOYI_TEST_FFMPEG,['-nostdin','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=10','-t','6','-c:v','libx264','-threads','2',localFile],{windowsHide:true,timeout:30000})
} else fs.writeFileSync(localFile, Buffer.alloc(512, 0x22))
const localPayload: VideoPayload = {
  path: localFile,
  video_type: 'movie',
  name_zh: '本地科幻示例',
  name_en: '',
  category:'电影',
  summary: '本地落盘作品',
  description: '',
  tags: ['科幻'],
  official_url: '',
  source_dir: mediaDir,
  file_size: 512,
  year: 2026,
  end_year: 0,
  rating: 8.5,
  duration_sec: 3600,
  resolution: '1080p',
  video_codec: '',
  source: '',
  release_group: '',
  audio_tracks: [],
  subtitle_tracks: [],
  parts: [{ path: localFile, label: '', file_size: 512, duration_sec: 3600 }],
  linked_files: [],
  tmdb_id: '',
  imdb_id: '',
  douban_id: '',
  douban_rating: 0,
  poster_path: '',
  fanart_path: '',
  episodes: []
}
const localSeed=insertVideo(db,localPayload)
db.prepare("UPDATE video_meta SET collection_name='本地清单',remote_source_id='catalogue:legacy-web-cat',remote_id='LOCAL-DEMO' WHERE resource_id=?").run(localSeed.id)
db.prepare("UPDATE resource SET official_url='https://legacy-cat.example/c1' WHERE id=?").run(localSeed.id)
const audioFile=path.join(mediaDir,'audio.mp3');fs.writeFileSync(audioFile,Buffer.alloc(512))
insertVideo(db,{...localPayload,path:audioFile,name_zh:'音频样本',category:'音频',media_kind:'audio',parts:[]})

for (const category of ['电影','剧集']) {
  const archived=upsertRemoteVideo(db,{sourceId:'fixture',remoteId:'archived-'+category,title:'归档'+category,category})
  db.prepare('UPDATE resource SET is_archived=1 WHERE id=?').run(archived.id)
}
upsertRemoteVideo(db, {
  sourceId: 'catalogue:legacy-web-cat',
  remoteId: 'DEMO-001',
  title: '在线收藏示例',
  description: '用于验证同体双态的纯在线记录',
  coverUrl: '',
  playUrl: 'https://cdn.example/demo.m3u8',
  category: '剧集', videoType:'series', episodes:Array.from({length:100},(_,i)=>({remoteId:`R${i+1}`,episode:i+1,title:`云端第${i+1}集`})),
  collectionName: '云端片单',
  tags: ['待看'],
  year: 2026
})

// Seed an old catalogue source to verify VF-01 deduplication & VF-02 removal
const catalogue = createDiscoveryCatalogue(db)
catalogue.importSource({
  schemaVersion: 1,
  id: 'legacy-web-cat',
  name: '旧网页目录测试源',
  homeUrl: 'https://legacy-cat.example/',
  entries: [
    { id: 'c1', code: 'CAT-001', title: '目录作品一', description: '', coverUrl: '', pageUrl: 'https://legacy-cat.example/c1', playUrl: '', tags: [], year: 2025, rankings: [], downloads: [] }
  ]
})
db.close()

// Create a temporary real crawler.v3 script for VF-10 workbench test
const uiCrawlerFile = path.join(profile, 'ui-demo-crawler.cjs')
fs.writeFileSync(uiCrawlerFile, `
const CRAWLER_NAME = "工作台测试爬虫";
const CRAWLER_PROTOCOL = "crawler.v3";
const CRAWLER_FEEDS = '[{"id":"top","label":"本月最热","default":true},{"id":"new","label":"最新"}]';
const fs = require("node:fs");
const readline = require("node:readline");
const jobIdx = process.argv.indexOf("--job");
const job = JSON.parse(fs.readFileSync(process.argv[jobIdx + 1], "utf8"));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  process.stderr.write("[crawler] feed=" + job.feed_id + " cmd=" + msg.type + "\\n");
  if (msg.type === "discover") {
    console.log(JSON.stringify({ type: "page", request_id: msg.request_id, items: [{ discovery_key: "ui-k1", source_id: "ui-k1", locator: { id: "ui-k1" } }], next_cursor: null }));
  } else if (msg.type === "resolve") {
    console.log(JSON.stringify({
      type: "item",
      request_id: msg.request_id,
      discovery_key: "ui-k1",
      source_id: "ui-k1",
      title: "爬虫采集入库示例片",
      description: "由 crawler.v3 工作台采集",
      media: { type: "url", url: "https://cdn.example/ui-k1.m3u8", headers: { Referer: "https://cdn.example/watch" } },
      tags: ["采集"]
    }));
  } else if (msg.type === "stop") {
    console.log(JSON.stringify({ type: "stopped", request_id: msg.request_id }));
    process.exit(0);
  }
});
`, 'utf8')

const app = await _electron.launch({
  executablePath: path.resolve(packed || 'node_modules/electron/dist/electron.exe'),
  args: [...(packed ? [] : [path.resolve('.')]), `--user-data-dir=${profile}`, '--disable-gpu'],
  env: electronTestEnv(),
  timeout: 30000
})

const errors: string[] = []
async function check(name: string, fn: () => Promise<void>) {
  await fn()
  console.log('PASS', name)
}

try {
  const actualProfile = await app.evaluate(({ app }: any) => app.getPath('userData'))
  assert.equal(path.resolve(actualProfile).toLowerCase(), path.resolve(profile).toLowerCase(), '必须是隔离 profile')

  const page = await app.firstWindow()
  page.setDefaultTimeout(20000)
  page.on('pageerror', (err: Error) => errors.push(err.message))
  const detailErrors:string[]=[]
  page.on('console',message=>{if(message.type()==='error' && /video|settings/.test(page.url()))detailErrors.push(message.text())})
  async function inspectLayout(name:string){
    for (const theme of ['dark','light']){
      await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme)
      await page.waitForTimeout(250)
      const issues=await page.evaluate(()=>Array.from(document.querySelectorAll<HTMLElement>('.detail .head,.detail .hero,.video-item,.video-item__actions,.detail-tabs,.detail button,.detail summary')).flatMap(el=>{
        if(!el.getClientRects().length)return []
        if(el.matches('button,summary') && (!el.title || !el.getAttribute('aria-label')))return ['label:'+el.outerHTML.slice(0,120)]
        if(el.scrollWidth>el.clientWidth+2)return ['overflow:'+el.className]
        return []
      }))
      assert.deepEqual(issues,[])
      await page.screenshot({path:path.join(output,`detail-${name}-${theme}.png`)})
    }
  }
  await page.waitForFunction(() => Boolean((window as any).baoyi?.video?.sources))

  // Only replace the external-network boundary in this offline UI suite.
  await app.evaluate(({ ipcMain }: any) => {
    ipcMain.removeHandler('video-source:probe-subscription-sites')
    ipcMain.handle('video-source:probe-subscription-sites', (_event: unknown, sites: any[]) => Promise.all(sites.map(async (site) => {
      await new Promise(resolve => setTimeout(resolve, site.apiUrl.includes('safe.example') ? 40 : 4000))
      return { id: site.id, ok: site.apiUrl.includes('safe.example'), playable: site.apiUrl.includes('safe.example'),
        ms: 12, reason: site.apiUrl.includes('safe.example') ? undefined : '片源受限 (403)' }
    })))
    ipcMain.removeHandler('video-source:browse')
    ipcMain.handle('video-source:browse', (_event: unknown, _id: string, params: any) => {
      ;(globalThis as any).__browseCount = ((globalThis as any).__browseCount || 0) + 1
      ;(globalThis as any).__categoryChosen = params?.category || ''
      return { items: [], page: 1, pages: 1, size: 20, total: 0, categories: [{ id: 'movie', label: '电影' }, { id: 'scifi', label: '科幻' }] }
    })
  })

  // Switch to Video module
  await page.getByRole('button', { name: /^影视\s*/ }).click()
  await page.locator('.wall .card').first().waitFor()

  await check('纵向侧栏、类型与标签、音频筛选清空和自建空类型',async()=>{
    assert.equal(await page.locator('.video-sidebar').evaluate(el=>Math.round(el.getBoundingClientRect().width)),220)
    assert.ok(await page.locator('.video-sidebar').getByRole('button',{name:'找视频',exact:true}).isVisible())
    await page.locator('.video-sidebar').getByRole('button',{name:'管理影视类型',exact:true}).click()
    await page.getByPlaceholder('新分类名').fill('课程验收')
    await page.getByRole('button',{name:'添加',exact:true}).click()
    const custom=page.locator('.cats li').filter({has:page.locator('input[value="课程验收"]')})
    await custom.getByRole('button',{name:'更换图标'}).click()
    await page.locator('.category-icons[open]').getByRole('button',{name:'机器人'}).waitFor()
    await page.screenshot({path:path.join(output,'type-icons.png')})
    await page.locator('.category-icons[open]').getByRole('button',{name:'机器人'}).click()
    await page.waitForFunction(async()=> (await window.baoyi.categories.list('video')).some(c=>c.name==='课程验收' && c.icon==='bot'))
    await custom.getByRole('button',{name:'更换图标'}).click()
    await page.locator('.category-icons[open]').getByRole('button',{name:'机器人',pressed:true}).waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.nav').getByRole('button',{name:'分组',exact:true}).click()
    await page.getByRole('combobox',{name:/管理范围/}).selectOption('audio')
    await page.getByRole('heading',{name:'音频歌单'}).waitFor()
    await page.locator('.nav').getByRole('button',{name:'标签',exact:true}).click()
    await page.getByRole('combobox',{name:/管理范围/}).selectOption('audio')
    await page.getByRole('heading',{name:'音频标签'}).waitFor()
    assert.ok(await page.getByText(/仅管理音频.*曲目标签/).isVisible())
    await page.getByRole('button',{name:'返回',exact:true}).click()
    await page.locator('.video-sidebar .row',{hasText:'课程验收'}).waitFor()
    assert.match(await page.locator('.video-sidebar .row',{hasText:'课程验收'}).innerText(),/0/)
    await page.locator('.video-sidebar .row',{hasText:'电影'}).click()
    await page.locator('.video-sidebar .row',{hasText:'已归档'}).filter({hasText:/1/}).click()
    await page.locator('.wall .card',{hasText:'归档电影'}).waitFor()
    assert.equal(await page.locator('.wall .card').count(),1)
    await page.locator('.video-sidebar .row',{hasText:'电影'}).click()
    await page.locator('.storage-pills').waitFor()
    await page.locator('.video-sidebar .row',{hasText:'科幻'}).waitFor()
    await page.locator('.video-sidebar .row',{hasText:'剧集'}).click()
    await page.waitForFunction(()=>!Array.from(document.querySelectorAll('.video-sidebar .row')).some(row=>row.textContent?.includes('科幻')))
    assert.ok(await page.locator('.video-sidebar .row',{hasText:'待看'}).isVisible())
    const style=await page.locator('.storage-pill').first().evaluate(el=>getComputedStyle(el).textDecorationLine)
    assert.equal(style,'none')
    await page.locator('.storage-pills').getByRole('button',{name:/在线收藏/}).click()
    await page.locator('.video-sidebar .row',{hasText:'音频'}).click()
    await page.waitForFunction(()=>!document.querySelector('.storage-pills'))
    assert.equal(await page.locator('.filter-chips').count(),0)
    await page.locator('.audio-library').waitFor()
    assert.equal(await page.locator('.library-summary,.bulk-panel').count(),0)
    assert.ok((await page.locator('.audio-library').innerText()).includes('音频样本'))
    await page.locator('.video-sidebar').getByRole('button',{name:/全部影视/}).click()
    await page.locator('.wall .card').first().waitFor()
    await page.screenshot({path:path.join(output,'video-ux-sidebar.png')})
  })

  await check('跨分组切换、批量分组候选、清空选择和菜单高度',async()=>{
    const sidebar=page.locator('.video-sidebar')
    await sidebar.locator('.row',{hasText:'本地清单'}).click()
    await page.waitForFunction(()=>document.querySelectorAll('.wall .card').length===1)
    await sidebar.locator('.row',{hasText:'云端片单'}).click()
    await page.locator('.wall .card',{hasText:'在线收藏示例'}).waitFor()
    await page.getByRole('button',{name:'批量管理',exact:true}).click()
    const panel=page.locator('.bulk-panel')
    await panel.getByRole('button',{name:'全选'}).click()
    await panel.getByRole('button',{name:/设分组/}).click()
    assert.deepEqual((await panel.locator('datalist option').evaluateAll(rows=>rows.map(row=>(row as HTMLOptionElement).value))).sort(),['云端片单','本地清单'])
    const height=await panel.evaluate(el=>el.getBoundingClientRect().height)
    await panel.getByRole('button',{name:'整理与移动',exact:true}).click()
    await panel.getByRole('button',{name:'统一移动'}).waitFor()
    assert.equal(await panel.evaluate(el=>el.getBoundingClientRect().height),height)
    await page.keyboard.press('Escape')
    await panel.getByRole('button',{name:'清空'}).click()
    assert.match(await panel.innerText(),/已选 0/)
    await panel.getByRole('button',{name:'退出'}).click()
    await sidebar.getByRole('button',{name:/全部影视/}).click()
    await page.waitForFunction(()=>document.querySelectorAll('.wall .card').length===2)
  })

  await check('影视库首页：全部 / 已存本地 / 在线收藏 胶囊筛选与卡片角标', async () => {
    const cardsAll = await page.locator('.wall .card').count()
    assert.equal(cardsAll, 2)
    assert.ok(await page.locator('.card__storage--remote', { hasText: '在线收藏' }).isVisible())

    const pills = page.getByRole('group', { name: '按保存状态筛选' })
    await pills.getByRole('button', { name: /在线收藏/ }).click()
    await page.waitForFunction(() => document.querySelectorAll('.wall .card').length === 1)
    assert.ok(await page.locator('.wall .card', { hasText: '在线收藏示例' }).isVisible())

    await pills.getByRole('button', { name: /已存本地/ }).click()
    await page.waitForFunction(() => document.querySelectorAll('.wall .card').length === 1)
    assert.ok(await page.locator('.wall .card', { hasText: '本地科幻示例' }).isVisible())

    await pills.getByRole('button', { name: /^全部/  }).click()
    await page.waitForFunction(() => document.querySelectorAll('.wall .card').length === 2)
  })

  await check('详情页：纯在线记录展示在线播放与下载弹窗（含分类/分组/标签）且不报失联与克隆错误（VF-04）', async () => {
    await page.locator('.collection-expand').click()
    const ep = page.locator('.collection-episodes .card').nth(1)
    await ep.locator('.card__open').click({button:'right'})
    const menu=page.locator('.ctx-popover:popover-open')
    assert.doesNotMatch(await menu.innerText(),/移除|改类型|归档/)
    await menu.getByRole('button',{name:'查看单集详情'}).click()
    await page.getByRole('button', { name: '在线播放',exact:true }).first().waitFor()
    assert.ok(await page.getByRole('button', { name: '下载到本地',exact:true }).isVisible())
    assert.equal(await page.getByRole('button', { name: '打开所在文件夹' }).count(), 0)

    await page.locator('.hero__text').getByText(/旧网页目录测试源/).waitFor()
    assert.equal(await page.locator('.hero > *').count(),2)
    const episodeHeading=page.locator('#video-panel-description .episode-reading__head h2')
    assert.match(await episodeHeading.innerText(),/第\s*2\s*集/)
    assert.ok(await episodeHeading.evaluate(el=>el.getBoundingClientRect().height<32))
    await page.locator('#video-tab-files').click()
    assert.match(await page.locator('#video-panel-files').textContent() || '',/旧网页目录测试源/)
    await page.locator('#video-tab-contents').click()
    assert.equal(await page.locator('.video-items__list .video-item').count(),100,'在线分集必须完整展示')
    await inspectLayout('online')
    assert.ok(!(await page.locator('.detail').innerText()).includes('remote://'),'详情不得显示内部路径')
    await app.evaluate(({ipcMain}:any)=>{
      const playback = ipcMain._invokeHandlers.get('video-source:playback')
      ipcMain.removeHandler('video-source:playback')
      ipcMain.handle('video-source:playback',(event:unknown,sid:string,id:string,ep?:string)=>id==='DEMO-001'
        ? {qualities:[{label:'720p'},{label:'1080p'}]} : playback(event,sid,id,ep))
      ipcMain.removeHandler('video-source:batch-download')
      ipcMain.handle('video-source:batch-download',(_event:unknown,input:any)=>{
        ;(globalThis as any).__quality=input.sourceLabel
        return {jobs:[{id:'ui-offline-download'}],failed:[]}
      })
    })
    await page.getByRole('button', { name: '下载到本地',exact:true }).click()
    const collectDlg = page.getByRole('dialog', { name: '下载到本地' })
    await collectDlg.waitFor()
    assert.ok(await collectDlg.getByText('目标类型').isVisible())
    assert.ok(await collectDlg.getByText('分组（可选）').isVisible())
    await collectDlg.getByRole('combobox',{name:'清晰度偏好'}).selectOption('1080p')
    const list=collectDlg.locator('.collect-dialog__list')
    assert.equal(await list.getByRole('checkbox').count(),100)
    assert.ok(await list.evaluate(el=>el.scrollHeight>el.clientHeight && el.scrollWidth<=el.clientWidth))
    await list.locator('label').last().scrollIntoViewIfNeeded()
    assert.ok(await collectDlg.evaluate(el=>el.querySelector('.collect-dialog__list label:last-child')!.getBoundingClientRect().bottom <= el.querySelector('footer')!.getBoundingClientRect().top))
    assert.ok(await collectDlg.evaluate(el=>el.getBoundingClientRect().bottom<=window.innerHeight && el.querySelector('footer')!.getBoundingClientRect().bottom<=el.getBoundingClientRect().bottom))
    await page.screenshot({path:path.join(output,'video-review-100-episodes.png')})

    // VF-04: submitting download from Detail.vue must NOT throw "An object could not be cloned."
    await collectDlg.getByRole('button', { name: /开始下载/  }).click()
    await page.locator('.task-panel__downloads').waitFor()
    assert.equal(await app.evaluate(()=>(globalThis as any).__quality),'1080p')
    assert.equal(await page.locator('.download-panel').count(),0,'统一源下载不得打开旧窗口')
    await page.keyboard.press('Escape')
    const dlgText = (await collectDlg.isVisible().catch(() => false)) ? (await collectDlg.textContent()) || '' : ''
    assert.ok(!/could not be cloned/i.test(dlgText), `不应出现对象克隆错误: ${dlgText}`)
    if (await collectDlg.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await collectDlg.waitFor({ state: 'detached' })
    }

    await page.getByRole('button', { name: '返回影视库' }).click()
    await page.locator('.wall .card').first().waitFor()
  })

  await check('本地自动横图、深浅主题、分类和分组、单集状态与三种清理预览',async()=>{
    await page.locator('.wall .card',{hasText:'本地科幻示例'}).locator('.card__open').click()
    await page.locator('.video-item').first().waitFor()
    assert.equal(await page.getByRole('button',{name:'管理集数'}).count(),0)
    if(process.env.BAOYI_TEST_FFMPEG)await page.waitForFunction(()=>document.querySelector<HTMLImageElement>('.video-item__cover img')?.naturalWidth===640)
    await page.locator('.hero__text').getByRole('button',{name:'打开来源页'}).filter({hasText:'旧网页目录测试源'}).waitFor()
    await inspectLayout('local')
    await page.getByRole('button',{name:'标记为已看',exact:true}).click()
    await page.locator('.states [aria-pressed=true]',{hasText:'已看'}).waitFor()
    await page.getByRole('button',{name:'编辑标题'}).click()
    await page.locator('.title-row input').fill('新标题')
    await page.locator('.title-row input').press('Escape')
    assert.equal(await page.locator('.title-row h1').innerText(),'本地科幻示例')
    await page.getByRole('button',{name:'编辑标题'}).click()
    await page.locator('.title-row input').fill('本地科幻新标题')
    await page.locator('.title-row input').press('Enter')
    await page.waitForFunction(async id=>(await window.baoyi.video.get(id))?.name_zh==='本地科幻新标题',localSeed.id)
    await page.locator('.classification select').last().selectOption({label:'＋ 新建分组…'})
    await page.locator('.app-dialog__input').fill('周末重看')
    await page.locator('[data-dialog-confirm]').click()
    await page.waitForFunction(async id=>(await window.baoyi.video.get(id))?.collection_name==='周末重看',localSeed.id)
    await page.locator('.classification select').last().selectOption('')
    await page.waitForFunction(async id=>!(await window.baoyi.video.get(id))?.collection_name,localSeed.id)
    await page.locator('.classification select').first().selectOption('课程验收')
    await page.waitForFunction(async id=>(await window.baoyi.video.get(id))?.category==='课程验收',localSeed.id)
    await page.getByRole('button',{name:'删除或清理',exact:true}).click()
    await page.locator('.video-removal').waitFor()
    const removal=page.locator('.video-removal')
    assert.equal(await removal.getByRole('radio').count(),3)
    await removal.locator('li',{hasText:'保留文件'}).first().waitFor()
    for(const name of ['仅删除本地文件','同时删除记录与本地文件']){
      await removal.getByRole('radio',{name}).check()
      await removal.locator('li',{hasText:'移入回收站'}).first().waitFor()
    }
    assert.ok(fs.existsSync(localFile))
    await page.screenshot({path:path.join(output,'removal-preview.png')})
    assert.ok(await page.locator('.video-removal .btn--danger').isVisible())
    await page.locator('.video-removal').getByRole('button',{name:'关闭',exact:true}).click()
    assert.deepEqual(detailErrors,[])
    await page.getByRole('button',{name:'返回影视库',exact:true}).click()
    await page.locator('.wall .card').first().waitFor()
  })

  await check('找视频页：隐私隔离 + 侧栏去重（VF-01）+ 删除旧目录源（VF-02）+ 智能导入 HGhubX（VF-06/09）+ 爬虫工作台（VF-10）', async () => {
    await page.getByRole('button', { name: '找视频' }).click()
    await page.getByRole('button', { name: '管理视频源' }).waitFor()

    // hide_hentai = true => Hanime must not appear in sidebar
    const sidebarText = (await page.locator('.discovery-sidebar').textContent()) || ''
    assert.ok(!sidebarText.includes('Hanime'), 'hide_hentai 开启时侧栏不得显示 Hanime')

    // VF-01: old catalogue source must appear ONCE (under 网页与目录源), NOT duplicated in 视频源平台
    const legacyBtnCount = await page.locator('.discovery-sidebar button.source-row', { hasText: '旧网页目录测试源' }).count()
    assert.equal(legacyBtnCount, 1, '旧网页目录源在侧栏只应出现一次，不得重复')

    await page.getByRole('button', { name: '管理视频源' }).click()
    const mgr = page.getByRole('dialog', { name: '管理视频源' })
    await mgr.waitFor()

    // VF-02: catalogue source shows 网页目录 badge and can be removed via native <dialog> confirmation
    const legacyRow = mgr.locator('.vsm-row', { hasText: '旧网页目录测试源' })
    await legacyRow.waitFor()
    assert.ok(await legacyRow.getByText('网页片单', { exact: true }).isVisible())
    await legacyRow.getByRole('button', { name: '移除来源' }).click()
    const confirmDlg = page.locator('dialog[open]', { hasText: '移除视频源' })
    await confirmDlg.waitFor()
    assert.ok(await confirmDlg.getByText(/已下载的本地文件和影视库中的收藏记录都会保留/).isVisible())
    await confirmDlg.getByRole('button', { name: '确认移除' }).click()
    await legacyRow.waitFor({ state: 'detached' })

    // VF-06 / VF-09: Unified Smart Import with HGhubX v1 JSON package
    await mgr.getByRole('button', { name: '添加视频源' }).click()
    const hgPkg = JSON.stringify({
      schemaVersion: 1,
      manifest: {
        schemaVersion: 1,
        id: 'com.ui.hghubx',
        name: '界面HGhubX示例源',
        version: '1.0.0',
        apiVersion: '1',
        runtime: { kind: 'quickjs', entry: 'inline' },
        network: { origins: ['https://hg-ui.example'] },
        capabilities: { home: true, search: true, detail: { episodes: true }, playback: { hls: true } }
      },
      code: 'module.exports = { home() { return { items: [], pagination: { page: 1, pages: 1, size: 20, total: 0 } }; }, detail(i) { return { id: i.id, title: "t", description: "", cover: "", tags: [], episodes: [] }; }, playback() { return { video_url: "https://hg-ui.example/1.m3u8" }; } };'
    })
    await mgr.locator('textarea').fill(hgPkg)
    await mgr.getByRole('button', { name: '自动识别并导入' }).click()
    await mgr.getByText('界面HGhubX示例源', { exact: true }).waitFor()
    await mgr.getByRole('button', { name: '添加视频源', exact: true }).click()
    await mgr.locator('textarea').fill(hgPkg)
    await mgr.getByRole('button', { name: '自动识别并导入', exact: true }).click()
    await mgr.getByText('界面HGhubX示例源', { exact: true }).waitFor()

    // 1. Import JS plugin via UI
    await mgr.getByRole('button', { name: '添加视频源' }).click()
    const sampleJs = `defineSource({
      manifest: {
        id: 'ui-demo-plugin',
        name: '界面测试插件',
        version: '1.0.0',
        apiVersion: '1',
        contentRating: 'general',
        capabilities: { home: true },
        network: { origins: ['https://demo.example'] }
      },
      async home() { return { items: [], page: 1, pages: 1 } },
      async detail() { return { id: '1', title: '1', description: '', coverUrl: '', tags: [], episodes: [] } },
      async playback() { return { title: '1', videoUrl: 'https://demo.example/1.mp4' } }
    })`
    await mgr.locator('textarea').fill(sampleJs)
    await mgr.getByRole('button', { name: '自动识别并导入' }).click()
    await mgr.getByText('界面测试插件', { exact: true }).waitFor()

    // Register crawler.v3 via IPC for VF-10 workbench test (before TVBox submit triggers @changed)
    await page.evaluate((scriptPath: string) => (window as any).baoyi.video.sources.registerCrawler({ scriptPath }), uiCrawlerFile)

    // 2. Import TVBox JSON with 1 safe JSON site + 1 unsafe JAR spider
    await mgr.getByRole('button', { name: '添加视频源' }).click()
    const sampleTvbox = JSON.stringify({
      spider: 'https://evil.example/spider.jar',
      sites: [
        { key: 'ok', name: '安全示例源', type: 1, api: 'https://safe.example/api.php/provide/vod/' },
        { key: 'blocked', name: '受限示例源', type: 1, api: 'https://blocked.example/api.php/provide/vod/' },
        { key: 'jar', name: '危险JAR爬虫', type: 3, api: 'csp_Danger' }
      ]
    })
    await mgr.locator('textarea').fill(sampleTvbox)
    await mgr.getByRole('button', { name: '自动识别并导入' }).click()
    await mgr.getByText('筛选并检测订阅站点').waitFor()
    await mgr.getByText(/已跳过 1 个不兼容或受限条目/).waitFor()
    assert.equal(await mgr.locator('.sub-picker input[type=checkbox]:enabled').count(), 2, '未测活的源也应可以直接加入')
    await mgr.getByRole('checkbox', { name: '受限示例源', exact: true }).check()
    await mgr.getByRole('button', { name: /导入已选（1 个）/ }).click()
    await mgr.getByText(/已导入 1 个已选视频源/).waitFor()
    await mgr.getByRole('button', { name: '添加视频源' }).click()
    await mgr.locator('textarea').fill(sampleTvbox)
    await mgr.getByRole('button', { name: '自动识别并导入' }).click()
    await mgr.getByText('筛选并检测订阅站点').waitFor()
    await mgr.locator('.sub-picker__row', { hasText: '安全示例源' }).locator('.sub-picker__name').click()
    assert.ok(await mgr.getByRole('checkbox', { name: '安全示例源', exact: true }).isChecked(), '点击源名称也能勾选')
    await mgr.getByRole('checkbox', { name: '安全示例源', exact: true }).uncheck()
    await mgr.getByRole('button', { name: '测试「安全示例源」', exact: true }).click()
    await mgr.getByText('可播放 · 12ms', { exact: true }).waitFor()
    assert.equal(await mgr.getByRole('checkbox', { name: '安全示例源', exact: true }).isChecked(), false, '测试按钮不会改变勾选')
    await mgr.getByRole('button', { name: '测试可用性', exact: true }).click()
    await mgr.getByRole('checkbox', { name: '安全示例源', exact: true }).check()
    assert.equal(await mgr.locator('.sub-picker .is-testing').count(), 1, '另一源仍在测试')
    assert.ok(await mgr.getByRole('button', { name: /导入已选（1 个）/ }).isEnabled(), '测试中可立即加入选中源')
    await mgr.getByRole('button', { name: /导入已选（1 个）/ }).click()
    await mgr.getByText(/已导入 1 个已选视频源/).waitFor()

    // Close dialog and verify sidebar state
    await mgr.locator('.vsm-row', { hasText: '工作台测试爬虫' }).getByRole('button', { name: '打开浏览', exact: true }).click()
    await mgr.waitFor({ state: 'detached' })
    await page.locator('.discovery-sidebar', { hasText: '界面HGhubX示例源' }).waitFor()
    await page.locator('.discovery-sidebar', { hasText: '界面测试插件' }).waitFor()
    await page.locator('.discovery-sidebar', { hasText: '安全示例源' }).waitFor()
    assert.equal(await page.locator('.discovery-sidebar button.source-row', { hasText: '旧网页目录测试源' }).count(), 0)

    await page.locator('.discovery-sidebar button.source-row', { hasText: '安全示例源' }).click()
    const sourceCategories = page.getByRole('tablist', { name: '视频分类' })
    await sourceCategories.getByRole('button', { name: '科幻', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.cat-pill.active')?.textContent === '科幻')
    assert.equal(await app.evaluate(() => (globalThis as any).__categoryChosen), 'scifi')

    const progressResource = await page.evaluate(async () => {
      const result = await (window as any).baoyi.video.sources.collect({ sourceId: 'ui-demo-plugin', itemId: 'saved-series', title: '已收藏剧集进度测试', episodes: [{ id: 'remote-episode-A', episode: 1, title: '第一集' }, {id:'2',episode:2,title:'第二集'}], skipDetailFetch: true })
      return result.resourceId
    })
    await page.waitForTimeout(100)
    const beforeProgress = await app.evaluate(() => (globalThis as any).__browseCount)
    const progressSaved = await page.evaluate(async (resourceId: string) => {
      const api = (window as any).baoyi.video
      let libraryEvents = 0
      const offLibrary = api.onLibraryChanged(() => libraryEvents++)
      let offProgress: () => void
      const notified = new Promise<void>(resolve => { offProgress = api.onProgressChanged(() => resolve()) })
      await api.sources.saveProgress({ resourceId, remoteEpisodeId: 'remote-episode-A', positionSec: 77, durationSec: 300 })
      await notified
      offProgress!(); offLibrary()
      return { libraryEvents, episodes: await api.episodes(resourceId) }
    }, progressResource)
    assert.equal(progressSaved.libraryEvents, 0, '保存进度不广播库内容变更')
    assert.equal(progressSaved.episodes[0].position_sec, 77, '远端集编号映射到本地剧集后保存进度')
    assert.equal(await app.evaluate(() => (globalThis as any).__browseCount), beforeProgress, '保存进度不重抓源站片单')

    await app.evaluate(({ipcMain}:any,resourceId:string)=>{
      const card={id:'saved-series',resourceId,sourceId:'ui-demo-plugin',title:'已收藏剧集进度测试',tags:[],coverUrl:''}
      const mock=(channel:string,handler:(...args:any[])=>unknown)=>{
        const original=ipcMain._invokeHandlers.get(channel)
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel,(event:unknown,sid:string,...args:any[])=>sid==='ui-demo-plugin'?handler(...args):original(event,sid,...args))
      }
      mock('video-source:browse',()=>({items:[card],page:1,pages:1,total:1,size:24}))
      mock('video-source:detail',()=>({...card,episodes:[{id:'remote-episode-A',episode:1,title:'第一集'},{id:'2',episode:2,title:'第二集'}]}))
      mock('video-source:playback',(_id:string,ep:string)=>({sourceId:card.sourceId,itemId:card.id,episodeId:ep,title:card.title,videoUrl:'',format:'direct',qualities:[]}))
    },progressResource)
    await page.locator('.discovery-sidebar button.source-row',{hasText:'界面测试插件'}).click()
    await page.locator('.source-card__title',{hasText:'已收藏剧集进度测试'}).click()
    await page.locator('.ep-row',{hasText:'第二集'}).getByRole('button',{name:'播放'}).click()
    const player=page.locator('dialog.unified-player[open]')
    await player.locator('h2',{hasText:'已收藏剧集进度测试'}).waitFor()
    assert.equal(await player.getByRole('combobox',{name:'切换剧集'}).inputValue(),'2')
    await player.locator('video').evaluate(el=>{
      Object.defineProperties(el,{currentTime:{value:123,configurable:true},duration:{value:300,configurable:true}})
      el.dispatchEvent(new Event('pause'))
    })
    await page.waitForFunction(async id=>(await window.baoyi.video.episodes(id))[1].position_sec===123,progressResource)
    const saved=await page.evaluate(id=>window.baoyi.video.episodes(id),progressResource)
    assert.deepEqual(saved.map(e=>e.position_sec),[77,123])
    await player.getByRole('button',{name:'关闭播放器'}).click()
    await page.locator('dialog.source-detail').getByRole('button',{name:'关闭',exact:true}).click()
    const resumed=await page.evaluate(id=>window.baoyi.video.sources.playResource(id),progressResource)
    assert.equal(resumed.localEpisodeId,saved[1].id)
    assert.equal(resumed.episodeId,'2')

    // VF-10: click crawler.v3 source -> opens dedicated workbench (no browse error!) and runs collection
    await page.locator('.discovery-sidebar button.source-row', { hasText: '工作台测试爬虫' }).click()
    await page.getByText('脚本工作台').waitFor()
    const mainText = (await page.locator('.discovery-main').textContent()) || ''
    assert.ok(!mainText.includes('未提供首页浏览能力'), 'crawler-v3 工作台不得触发首页浏览报错')
    await page.getByRole('button', { name: '开始采集' }).click()
    await page.locator('.crawler-wall--preview .crawler-card').first().waitFor()
    assert.ok(await page.getByText('已发现', { exact: true }).isVisible())
    const sourceId = await page.evaluate(async () => {
      const api = (window as any).baoyi.video
      const list = await api.list({ group: 'all' })
      return { rows: list.filter((item: any) => item.remote_id === 'ui-k1').length,
        sourceId: (await api.sources.list()).find((source: any) => source.name === '工作台测试爬虫').id }
    })
    assert.equal(sourceId.rows, 0, '开始采集只显示预览，不会入库')
    const previewCard = page.locator('.crawler-wall--preview .crawler-card', { hasText: '爬虫采集入库示例片' })
    assert.equal(await previewCard.getByText('待收藏', { exact:true }).count(),0)
    const playback = await page.evaluate(async (sourceId: string) => (window as any).baoyi.video.sources.playback(sourceId, 'ui-k1'), sourceId.sourceId)
    assert.ok(playback.proxyUrl.startsWith('baoyi://media-proxy/'), '未收藏作品也可经宿主媒体代理播放')
    assert.equal(playback.videoUrl, 'https://cdn.example/ui-k1.m3u8')
    assert.equal(playback.headers.Referer, 'https://cdn.example/watch')
    await previewCard.getByRole('button', { name: '收藏', exact: true }).click()
    const collectDialog = page.getByRole('dialog', { name: '加入影视库', exact: true })
    await collectDialog.getByRole('button', { name: '确认加入影视库', exact: true }).click()
    await collectDialog.waitFor({ state: 'detached' })
    await previewCard.getByRole('button', { name: '已收藏', exact: true }).waitFor()
    const stored = await page.evaluate(async () => (await (window as any).baoyi.video.list({ group: 'all' })).filter((item: any) => item.remote_id === 'ui-k1'))
    assert.equal(stored.length, 1, '点击收藏后才新增一条记录')
    await page.screenshot({ path: path.join(output, 'crawler-manual-collect.png') })
  })

  assert.deepEqual(errors, [], `存在页面错误: ${errors.join('; ')}`)
  console.log('ALL UI CHECKS PASSED')
} finally {
  await app.close().catch(() => { /* best-effort */ })
  try {
    fs.rmSync(profile, { recursive: true, force: true })
  } catch {
    /* best-effort */
  }
}


/** Explicit real-network mode, launched only by the hidden desktop runner. */
async function runLiveVideoSources(): Promise<void> {
  const evidence = path.resolve(process.env.BAOYI_VIDEO_EVIDENCE_DIR || (process.env.BAOYI_VIDEO_FEEDBACK_LIVE === '1'
    ? 'output/video-feedback-2026-12-14/live' : 'output/video-subscription-takeover-2026-12-14/live'))
  fs.mkdirSync(evidence, { recursive: true })
  const liveProfile = fs.mkdtempSync(path.join(evidence, 'profile-'))
  const seed = new DatabaseSync(path.join(liveProfile, 'baoyi.db'))
  initSchema(seed, KINDS)
  for (const [key, value] of Object.entries({ onboarded: true, theme: 'light', hide_hentai: false,
    video_online_proxy: 'system://', ffmpeg_path: process.env.BAOYI_TEST_FFMPEG,
    video_download_root: path.join(liveProfile, 'downloads') })) {
    seed.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(key, JSON.stringify(value))
  }
  seed.close()
  const { createServer } = await import('vite')
  const { default: vue } = await import('@vitejs/plugin-vue')
  const server = await createServer({ configFile: false, root: path.resolve('.'), cacheDir: path.join(evidence, 'vite-cache'),
    plugins: [vue()], resolve: { alias: { '@': path.resolve('src') } }, optimizeDeps: { entries: ['index.html'] }, server: { host: '127.0.0.1', port: 0, watch: { ignored: ['**/reference/**', '**/release/**', '**/output/**', '**/.user/**', '**/archive/**', '**/data/**', '**/dist/**', '**/dist-electron/**', '**/site/**', '**/website/**'] } } })
  await server.listen()
  const rendererUrl = 'http://127.0.0.1:' + (server.httpServer!.address() as any).port + '/'
  await server.warmupRequest('/src/main.ts')
  const liveApp = await _electron.launch({ executablePath: path.resolve('node_modules/electron/dist/electron.exe'),
    args: [path.resolve('.'), '--user-data-dir=' + liveProfile, '--disable-gpu', '--mute-audio', '--autoplay-policy=no-user-gesture-required'],
    env: { ...electronTestEnv(), VITE_DEV_SERVER_URL: rendererUrl }, timeout: 30000 })
  const cases: any[] = [], pageErrors: string[] = []
  async function liveCheck(name: string, action: () => Promise<unknown>) {
    const started = Date.now()
    try { const result = await action(); cases.push({ name, passed: true, ms: Date.now() - started, result }); console.log('PASS', name, JSON.stringify(result)) }
    catch (cause) { const error = cause instanceof Error ? cause.message : String(cause); cases.push({ name, passed: false, ms: Date.now() - started, error }); console.log('FAIL', name, error) }
    fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify({ cases, pageErrors }, null, 2))
  }
  try {
    assert.equal(path.resolve(await liveApp.evaluate(({ app }: any) => app.getPath('userData'))).toLowerCase(), liveProfile.toLowerCase())
    let livePage: any
    for (let i = 0; i < 100; i++) { livePage = liveApp.windows().find((p: any) => p.url().startsWith(rendererUrl)); if (livePage) break; await new Promise(resolve => setTimeout(resolve, 200)) }
    assert.ok(livePage, '未找到开发态主窗口')
    livePage.setDefaultTimeout(25000)
    livePage.on('pageerror', (error: Error) => pageErrors.push(error.message))
    await livePage.waitForFunction(() => Boolean((window as any).baoyi?.video?.sources))
    await liveApp.evaluate(({ BrowserWindow }: any) => { for (const window of BrowserWindow.getAllWindows()) window.webContents.closeDevTools() })
    console.log('LIVE_DEV_RENDERER', rendererUrl)
    await liveCheck('插件引用报错说明仍保留不可用标识符', async () => {
      const message = await livePage.evaluate(async () => {
        const modulePath = '/src/utils/index.ts'
        const utils = await import(modulePath)
        return utils.errorMessage(new Error('ReferenceError: reviewMissing is not defined'))
      })
      assert.ok(message.includes('reviewMissing') && message.includes('不可用'), message)
      return { message }
    })
    await livePage.getByRole('button', { name: /^影视\s*/ }).click()
    await livePage.getByRole('button', { name: '找视频', exact: true }).click()
    const manager = livePage.getByRole('dialog', { name: '管理视频源', exact: true })
    async function importPreview(input: string) {
      if (!await manager.count()) await livePage.getByRole('button', { name: '管理视频源', exact: true }).click()
      await manager.getByRole('button', { name: '添加视频源', exact: true }).click()
      await manager.locator('textarea').fill(input)
      await manager.getByRole('button', { name: '自动识别并导入', exact: true }).click()
      await livePage.waitForFunction(() => Boolean(document.querySelector('.sub-picker') || document.querySelector('.vsm-error')), null, { timeout: 40000 })
      const error = await manager.locator('.vsm-error').count() ? await manager.locator('.vsm-error').textContent() : ''
      assert.ok(!error, error)
    }
    await liveCheck('MoonTV 真实界面预览、测活、只导入可播放源', async () => {
      await importPreview('https://raw.githubusercontent.com/666zmy/MoonTV/refs/heads/main/config.json')
      const candidates = await manager.locator('.sub-picker__row').count(); assert.ok(candidates > 50)
      assert.equal(await manager.locator('.sub-picker input[type=checkbox]:enabled').count(), candidates)
      await manager.locator('.sub-picker__searchInput').fill('无尽')
      await manager.getByRole('button', { name: '测试可用性', exact: true }).click()
      await livePage.waitForFunction(() => !document.querySelector('.sub-picker .is-testing') && Boolean(document.querySelector('.sub-picker__stats')), null, { timeout: 40000 })
      const available = await manager.locator('.sub-picker input[type=checkbox]:enabled').count(); assert.ok(available > 0, await manager.locator('.sub-picker').textContent())
      await manager.getByRole('button', { name: /^勾选可用源/ }).click()
      const selected = await manager.locator('.sub-picker input[type=checkbox]:checked').count(); assert.equal(selected, available)
      await manager.screenshot({ path: path.join(evidence, 'subscription-picker.png') })
      await manager.getByRole('button', { name: /^导入已选/ }).click()
      await manager.locator('.vsm-notice').waitFor()
      return { candidates, testedAvailable: available, imported: selected }
    })
    if (await manager.count()) await manager.getByRole('button', { name: '关闭', exact: true }).click()
    await liveCheck('PZ Base58 真实界面识别候选列表', async () => {
      await importPreview('https://pz.v88.qzz.io?format=2')
      const candidates = await manager.locator('.sub-picker__row').count(); assert.ok(candidates > 50)
      await manager.getByRole('button', { name: '关闭', exact: true }).click(); return { candidates }
    })
    if (await manager.count()) await manager.getByRole('button', { name: '关闭', exact: true }).click()
    if (process.env.BAOYI_VIDEO_FEEDBACK_LIVE === '1') {
      await liveCheck('直接加入未测源并自动读取分类', async () => {
        await importPreview(JSON.stringify({ sites: [{ key: 'untested-wujin', name: '无需测活的无尽', type: 1, api: 'https://api.wujinapi.com/api.php/provide/vod' }] }))
        assert.equal(await manager.locator('.sub-picker__stats').count(), 0, '导入前未运行测活')
        await manager.getByRole('checkbox', { name: '无需测活的无尽', exact: true }).check()
        await manager.getByRole('button', { name: /^导入已选/ }).click()
        await manager.locator('.vsm-notice').waitFor()
        await manager.getByRole('button', { name: '关闭', exact: true }).click()
        await livePage.locator('.discovery-sidebar button.source-row', { hasText: '无需测活的无尽' }).click()
        const tabs = livePage.getByRole('tablist', { name: '视频分类' })
        await tabs.getByRole('button', { name: '全部', exact: true }).waitFor({ timeout: 35000 })
        await livePage.locator('.source-card__title').first().waitFor()
        const added = await livePage.evaluate(async () => {
          const api = (window as any).baoyi.video.sources
          const summaries = await api.list()
          const source = summaries.find((s: any) => s.name === '无需测活的无尽')
          return { id: source.id, categories: source.categories }
        })
        assert.ok(added.categories?.length, '打开源后分类应写入源配置')
        assert.equal(await tabs.getByRole('button').count(), added.categories.length + 1)
        const before = await livePage.locator('.source-card__title').allTextContents()
        const cat = added.categories.find((category: any) => category.label === '动作片')
        assert.ok(cat, '无尽应提供动作片分类；顶级电影分类没有直接片单')
        await tabs.getByRole('button', { name: cat.label, exact: true }).click()
        await livePage.waitForFunction((before: string[]) => {
          const titles = Array.from(document.querySelectorAll('.source-card__title'), el => el.textContent)
          return titles.length > 0 && JSON.stringify(titles) !== JSON.stringify(before)
        }, before, { timeout: 30000 })
        assert.equal(await livePage.locator('.source-browser__error').count(), 0)
        assert.equal(await tabs.locator('.cat-pill.active').textContent(), cat.label)
        await livePage.screenshot({ path: path.join(evidence, 'source-categories.png') })
        return { categoryCount: added.categories.length, selectedCategory: cat.label }
      })
      await liveCheck('91Porn真实采集预览与手动收藏（隔离库）', async () => {
        const scriptPath = process.env.BAOYI_CRAWLER_TEST_SCRIPT!
        assert.ok(scriptPath)
        const result = await livePage.evaluate(async (scriptPath: string) => {
          const api = (window as any).baoyi.video.sources
          const source = await api.registerCrawler({ scriptPath })
          const run = await api.crawlerRun({ sourceId: source.id, feed: 'top', limit: 1 })
          const before = (await (window as any).baoyi.video.list({ group: 'all', type: 'hentai' })).filter((v: any) => v.remote_source_id === source.id).length
          if (!run.items.length) return { ...run, before }
          const item = run.items[0]
          const playback = await api.playback(source.id, item.discovery_key)
          const collected = await api.collect({ sourceId: source.id, itemId: item.discovery_key, title: item.title,
            description: item.description, coverUrl: item.thumbnail?.url, playUrl: item.media.url,
            pageUrl: item.detail_url, category: '里番', skipDetailFetch: true })
          const after = (await (window as any).baoyi.video.list({ group: 'all', type: 'hentai' })).filter((v: any) => v.remote_source_id === source.id).length
          return { ...run, before, after, resourceId: collected.resourceId, proxyUrl: playback.proxyUrl }
        }, scriptPath)
        assert.equal(result.circuitBroken, false, result.circuitReason)
        assert.equal(result.resolved, 1)
        assert.equal(result.items.length, 1)
        assert.equal(result.collected, 0)
        assert.equal(result.before, 0, '真实采集不会自动入库')
        assert.equal(result.after, 1, '真实采集结果手动收藏后入库')
        assert.ok(result.resourceId)
        assert.ok(result.proxyUrl.startsWith('baoyi://media-proxy/'))
        return { discovered: result.discovered, resolved: result.resolved, autoCollected: result.collected, manualCollected: result.after }
      })
      return
    }
    await liveCheck('MacCMS页签遇到多站订阅先显示候选，不全量入库', async () => {
      const before = await livePage.evaluate(async () => (await (window as any).baoyi.video.sources.list()).length)
      await livePage.getByRole('button', { name: '管理视频源', exact: true }).click()
      await manager.getByRole('button', { name: '添加 MacCMS 接口', exact: true }).click()
      await manager.locator('input[type=url]').fill('https://pz.v88.qzz.io?format=2')
      await manager.getByRole('button', { name: '添加 MacCMS 视频源', exact: true }).click()
      await manager.locator('.sub-picker').waitFor({ timeout: 40000 })
      const candidates = await manager.locator('.sub-picker__row').count()
      assert.ok(candidates > 50)
      const after = await livePage.evaluate(async () => (await (window as any).baoyi.video.sources.list()).length)
      assert.equal(after, before, '候选源尚未选择时不得入库')
      await manager.getByRole('button', { name: '关闭', exact: true }).click()
      return { candidates, imported: after - before }
    })
    await liveCheck('HGhubX 深链真实界面导入', async () => {
      await livePage.getByRole('button', { name: '管理视频源', exact: true }).click()
      await manager.getByRole('button', { name: '添加视频源', exact: true }).click()
      await manager.locator('textarea').fill('hghubx://import?url=https://fastly.jsdelivr.net/npm/hghg-src@latest/hg.json')
      await manager.getByRole('button', { name: '自动识别并导入', exact: true }).click()
      await livePage.waitForFunction(() => Boolean(document.querySelector('.vsm-notice') || document.querySelector('.vsm-error')), null, { timeout: 40000 })
      const error = await manager.locator('.vsm-error').count() ? await manager.locator('.vsm-error').textContent() : ''
      assert.ok(!error, error); const notice = await manager.locator('.vsm-notice').textContent()
      await manager.getByRole('button', { name: '关闭', exact: true }).click(); return { notice }
    })
    if (await manager.count()) await manager.getByRole('button', { name: '关闭', exact: true }).click()
    await liveCheck('JAVDB 真实网络访问结果', async () => {
      const result = await liveApp.evaluate(async ({ session }: any) => {
        const ses = session.fromPartition('persist:source-javdb'); await ses.setProxy({ mode: 'system' })
        const response = await ses.fetch('https://javdb.com/rankings/movies?p=daily&t=censored&page=1', { signal: AbortSignal.timeout(15000) })
        const html = await response.text(); return { status: response.status, bytes: html.length, accessible: response.ok }
      }); return result
    })
    await liveCheck('黄果真实接口、卡片与详情（不覆写网络适配）', async () => {
      await livePage.locator('.discovery-sidebar button.source-row', { hasText: '黄果短剧' }).click()
      await livePage.locator('.source-card').first().waitFor({ timeout: 35000 })
      const cards = await livePage.locator('.source-card').count(); await livePage.locator('.source-card__title').first().click()
      await livePage.locator('.source-detail__epHead').waitFor({ timeout: 35000 })
      const episodes = await livePage.locator('.source-detail__epHead h3').textContent()
      await livePage.locator('dialog.source-detail').getByRole('button', { name: '关闭', exact: true }).click(); return { cards, episodes }
    })
    await liveCheck('黄果真实播放器起播与视频帧解码', async () => {
      await livePage.locator('.source-card').first().getByRole('button', { name: '播放', exact: true }).click()
      await livePage.waitForFunction(() => { const v = document.querySelector('.unified-player__video') as HTMLVideoElement | null; return Boolean(v && v.currentTime > 0.2 && v.readyState >= 2) || Boolean(document.querySelector('.unified-player__error')?.textContent) }, null, { timeout: 40000 })
      const state = await livePage.evaluate(() => { const v = document.querySelector('.unified-player__video') as any; return { readyState: v?.readyState, currentTime: v?.currentTime, frames: v?.webkitDecodedFrameCount, error: document.querySelector('.unified-player__error')?.textContent } })
      assert.ok(!state.error, state.error); assert.ok(state.frames > 0)
      await livePage.getByRole('button', { name: '关闭播放器', exact: true }).click(); return state
    })
    let collectedId = ''
    await liveCheck('黄果真实界面加入影视库并复用作品记录', async () => {
      await livePage.locator('.source-card').first().getByRole('button', { name: '收藏', exact: true }).click()
      const collect = livePage.locator('dialog.collect-dialog[open]'); await collect.waitFor()
      await collect.getByRole('button', { name: '确认加入影视库', exact: true }).click(); await collect.waitFor({ state: 'detached' })
      const card = await livePage.evaluate(async () => (await (window as any).baoyi.video.sources.browse('com.hghubx.huangguo', { page: 1, size: 3 })).items[0])
      collectedId = card.resourceId; assert.ok(collectedId); return { resourceId: collectedId, storage: card.storageState }
    })
    await liveCheck('黄果仅首集真实下载、FFmpeg 封装与完整解码', async () => {
      await livePage.locator('.source-card__title').first().click(); await livePage.locator('.source-detail__epHead').waitFor()
      const detail = livePage.locator('dialog.source-detail[open]'); await detail.getByRole('button', { name: '全不选', exact: true }).click()
      await detail.locator('.ep-row input[type=checkbox]').first().check()
      await detail.getByRole('button', { name: '下载到本地', exact: true }).click()
      const download = livePage.locator('dialog.collect-dialog[open]'); await download.getByRole('button', { name: '开始下载并入库', exact: true }).click()
      await download.waitFor({ state: 'detached' })
      let job: any
      for (let i = 0; i < 120; i++) {
        const jobs = await livePage.evaluate(async () => (window as any).baoyi.video.sources.jobs())
        job = jobs[0]; if (job && !['running', 'queued'].includes(job.status)) break
        if (i % 15 === 0) console.log('LIVE_DOWNLOAD', job?.status, job?.message)
        await new Promise(resolve => setTimeout(resolve, 750))
      }
      assert.ok(job, '未创建下载任务'); assert.equal(job.items.length, 1, '只能下载所选首集')
      assert.equal(job.status, 'success', JSON.stringify({ status: job.status, message: job.message, errors: job.items.map((item: any) => item.error) }))
      assert.equal(job.resourceId, collectedId); const destination = job.items[0].path; assert.ok(fs.statSync(destination).size > 0)
      assert.ok(job.posterPath && fs.existsSync(job.posterPath), '加密封面应解密并落盘为有效图片')
      const { execFileSync } = await import('node:child_process')
      execFileSync(process.env.BAOYI_TEST_FFMPEG!, ['-hide_banner', '-loglevel', 'error', '-xerror', '-i', destination, '-map', '0:v:0', '-map', '0:a?', '-f', 'null', '-'], { windowsHide: true, timeout: 60000, stdio: ['ignore', 'ignore', 'pipe'] })
      return { status: job.status, resourceId: job.resourceId, destination, bytes: fs.statSync(destination).size, decoded: true }
    })
    assert.deepEqual(pageErrors, [])
  } finally {
    await liveApp.close().catch(() => { /* best-effort */ }); await server.close()
    fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify({ cases, pageErrors }, null, 2))
    process.exitCode = cases.some(test => !test.passed) || pageErrors.length ? 1 : 0
  }
}
