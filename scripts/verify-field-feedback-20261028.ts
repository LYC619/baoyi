import test from 'node:test'
import assert from 'node:assert/strict'
import { createRendererLoader } from './helpers/renderer-harness.ts'
import * as Vue from 'vue'

test('R6：标准网页请求区分验证页、拒绝、限流和服务器错误，不用 Range 代表网页可用', async () => {
  let code = 200, html = '<title>Just a moment</title>', init: RequestInit | undefined
  const load = createRendererLoader({ electron: { session: { fromPartition: () => ({
    setUserAgent: () => {}, setProxy: async () => {}, resolveProxy: async () => 'PROXY fixture:1234',
    fetch: async (_url: string, options: RequestInit) => { init = options; return new Response(html, { status: code, headers: { 'content-type': 'text/html' } }) }
  }) } }, '../storage/database.ts': { getDb: () => ({}) },
    '../storage/settings-store.ts': { getSettings: () => ({ video_online_proxy: 'system://' }) } }, { URL, Response, AbortSignal, TextDecoder, Uint8Array })
  const network = load('electron/services/network/online-network.ts')
  for (const [status, body, outcome] of [[200, html, 'verification_required'], [403, 'Forbidden', 'restricted'], [429, 'Rate limited', 'rate_limited'], [500, 'Error', 'server_error'], [200, '<title>正常页面</title>', 'response_received']] as const) {
    code = status; html = body
    const result = await network.probeOnlineNetwork('https://fixture.invalid/')
    assert.equal(result.outcome, outcome)
    assert.equal((init!.headers as any).Range, undefined)
  }
})

test('R6 界面：未保存配置禁止诊断，检查期间展示状态，HTTP 拒绝不显示成功', async () => {
  const scope = Vue.effectScope(), settings = Vue.reactive({ settings: { video_online_proxy: 'system://' }, patch: async (value: any) => { Object.assign(settings.settings, value) } })
  let release!: (value: any) => void, calls = 0
  const load = createRendererLoader({ vue: { ...Vue, onMounted: () => {} }, '@/styles/workspace.css': {}, '@/stores/settings': { useSettingsStore: () => settings } }, { window: { baoyi: { video: { discovery: { online: { probe: async () => { calls++; return new Promise(resolve => { release = resolve }) } } } } } } })
  try {
    const state = scope.run(() => load('src/components/settings/OnlineSourceSettings.vue').default.setup({}, { expose() {} }))
    state.rule.value = ''; assert.equal(state.unsaved.value, true); await state.probe(); assert.equal(calls, 0)
    await state.save(); assert.equal(state.unsaved.value, false)
    const pending = state.probe(); assert.equal(state.busy.value, true); assert.match(state.activity.value, /检查网页/)
    release({ status: 403, resolved: 'DIRECT', outcome: 'restricted' }); await pending
    assert.equal(state.busy.value, false); assert.equal(state.probeProblem.value, true); assert.match(state.status.value, /403/); assert.doesNotMatch(state.status.value, /连接成功/)
  } finally { scope.stop() }
})
