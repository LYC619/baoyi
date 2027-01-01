import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { registerVideoContent } from '../electron/kinds/video/registration.ts'

const require = createRequire(import.meta.url)
const { _electron } = require('playwright')
const packed = process.argv[2] || process.env.BAOYI_TEST_EXE || ''
const output = path.resolve(process.argv[3] || 'output/tool-plugins-ui')
fs.mkdirSync(output, { recursive: true })

const profile = fs.mkdtempSync(path.join(output, 'profile-'))
const sampleVideo = path.join(profile, 'demo-clip.mp4')
fs.writeFileSync(sampleVideo, Buffer.alloc(1024))
const db = new DatabaseSync(path.join(profile, 'baoyi.db'))
initSchema(db, KINDS)
for (const [k, v] of Object.entries({ onboarded: true, theme: 'dark', language: 'zh-CN', hanime_builtin_hosts: false })) {
  db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(k, JSON.stringify(v))
}
registerVideoContent(db, {
  title: '工具箱验证影片',
  category: '其他',
  videoType: 'movie',
  items: [{ title: '第 1 集', order: 1, files: [{ path: sampleVideo }] }]
})
db.close()

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
delete env.VITE_DEV_SERVER_URL

let app: any
let page: any
const errors: string[] = []
const checks: string[] = []

async function check(name: string, fn: () => Promise<void>) {
  await fn()
  checks.push(name)
  console.log('PASS ' + name)
}

try {
  app = await _electron.launch({
    executablePath: path.resolve(packed || 'node_modules/electron/dist/electron.exe'),
    args: [...(packed ? [] : [path.resolve('.')]), '--user-data-dir=' + profile, '--disable-gpu'],
    env
  })
  page = await app.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', (e: Error) => errors.push(e.message))
  await page.waitForFunction(() => !!(window as any).baoyi?.plugins)

  await check('titlebar opens local toolbox and lists 4 built-in media plugins', async () => {
    await page.getByRole('button', { name: '工具箱', exact: true }).click()
    await page.locator('.tools-page').waitFor()
    assert.equal(await page.locator('.tools-item').count(), 4)
    const navText = await page.locator('.tools-list').innerText()
    assert.match(navText, /提取音频/)
    assert.match(navText, /视频压缩瘦身/)
    assert.match(navText, /视频加字幕/)
    assert.match(navText, /视频片段截取/)
  })

  await check('dynamic parameter form switches showWhen fields cleanly on subtitle plugin', async () => {
    await page.locator('.tools-item').filter({ hasText: '视频加字幕' }).click()
    await page.getByLabel('软字幕封装容器', { exact: true }).waitFor()
    await page.getByLabel('合成方式', { exact: true }).selectOption('hard')
    await page.getByLabel(/烧录字号/).waitFor()
    assert.equal(await page.getByLabel('软字幕封装容器', { exact: true }).count(), 0)
  })

  await check('one-click DIY sample plugin creation mounts live and persists in settings plugins tab', async () => {
    await page.getByRole('button', { name: '生成 DIY 示例（转 GIF）', exact: true }).click()
    await page.locator('.tools-item').filter({ hasText: '视频转 GIF 动图' }).waitFor()
    assert.equal(await page.locator('.tools-item').count(), 5)
    await page.locator('.tools-card__title h2').filter({ hasText: '视频转 GIF 动图' }).waitFor()

    // Check dark screenshots at 1360px and 960px + zero overflow
    for (const width of [1360, 960]) {
      await app.evaluate(({ BrowserWindow }: any, w: number) => BrowserWindow.getAllWindows()[0].setSize(w, 850), width)
      await page.waitForTimeout(150)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false)
      await page.screenshot({ path: path.join(output, width === 1360 ? 'tools-dark.png' : 'tools-960-dark.png') })
    }

    // Check light theme screenshot too
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
    await app.evaluate(({ BrowserWindow }: any) => BrowserWindow.getAllWindows()[0].setSize(1360, 850))
    await page.waitForTimeout(100)
    await page.screenshot({ path: path.join(output, 'tools-light.png') })

    // Navigate to Settings -> 工具插件, toggle plugin disabled and capture screenshot
    await page.getByRole('button', { name: '插件与引擎设置', exact: true }).click()
    await page.getByRole('heading', { name: '本地实用工具与 DIY 插件', exact: true }).waitFor()
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
    await page.waitForTimeout(100)
    await page.screenshot({ path: path.join(output, 'settings-plugins-dark.png') })
    const gifToggle = page.getByRole('checkbox', { name: /启用插件 视频转 GIF 动图/ })
    await gifToggle.uncheck()
    await page.getByRole('button', { name: '打开工具箱', exact: true }).click()
    await page.locator('.tools-item').filter({ hasText: '视频转 GIF 动图' }).locator('.tools-badge-off').waitFor()
  })

  await check('video detail opens in-place utility dialog with local episode prefilled', async () => {
    await page.getByRole('button', { name: /^影视\s/ }).click()
    await page.locator('article.card').filter({ hasText: '工具箱验证影片' }).click()
    await page.getByRole('button', { name: '实用工具', exact: true }).waitFor()
    await page.getByRole('button', { name: '实用工具', exact: true }).click()
    const dialog = page.locator('dialog[open]')
    await dialog.waitFor()
    assert.equal(await dialog.locator('.prd-tab').count(), 4)
    const inputVal = await dialog.locator('input.prf-control--mono').first().inputValue()
    assert.equal(path.resolve(inputVal), path.resolve(sampleVideo))
    await page.screenshot({ path: path.join(output, 'video-detail-dialog-dark.png') })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
  })

  assert.deepEqual(errors, [])
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ status: 'passed', checks, errors }, null, 2))
} finally {
  await app?.close().catch(() => {})
}
