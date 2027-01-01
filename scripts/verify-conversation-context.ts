import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import * as context from '../electron/services/agent/context.ts'
import type { ConversationMessage } from '../electron/services/agent/context.ts'
import { runAgent } from '../electron/services/agent/loop.ts'

const message = (id: string, text: string): ConversationMessage => ({ id, role: 'assistant', text, createdAt: 1, events: [] })

test('长会话以有来源的索引和显式摘录保持总预算，原始消息不变', () => {
  const messages = Array.from({ length: 104 }, (_, i) => ({
    ...message('m' + i, '答复 ' + i + '证据'.repeat(16000)),
    events: [{ label: 'read_project_history 结果', detail: JSON.stringify({ head: 'a'.repeat(40), next: { head: 'a'.repeat(40), offset: i + 1 }, commits: [] }) }]
  }))
  const before = JSON.stringify(messages)
  const result = context.conversationContext(messages, 30)
  assert.ok(JSON.stringify(result.history).length + result.archive.length <= 48000, '上下文总大小必须有界，而不是每条消息各裁 22000 字')
  assert.match(result.archive, /消息 0/)
  assert.match(JSON.stringify(result.history), /摘录|省略/, '省略必须明确告知，并给出可回读来源')
  assert.equal(JSON.stringify(messages), before)
  assert.ok(result.checkpoint)
  assert.equal(result.checkpoint.through, 74)
  assert.equal(result.checkpoint.lastMessageId, 'm73')
  assert.match(result.checkpoint.digest, /^[a-f0-9]{64}$/)
  assert.equal(context.conversationContext(messages, 30).checkpoint.digest, result.checkpoint.digest)
})

test('历史工具按 JSON 编码后预算分页，超长旧结果逐字可恢复且不递归读取自身', async () => {
  assert.equal(typeof context.createConversationHistoryTool, 'function', '需要共享的可续读历史工具')
  const messages = [message('m0', '开头' + '"\\\n\t'.repeat(18000) + '尾部关键证据')]
  const tool = context.createConversationHistoryTool('read_session_history', messages)
  const original = JSON.stringify(messages[0])
  messages[0].events.push({ label: 'read_session_history 结果', detail: '调用后的新结果不能进入同一快照' })
  let cursor: any = undefined
  let joined = ''
  let pages = 0
  do {
    const raw = await tool.execute(cursor ? { cursor } : { query: '尾部关键证据' })
    assert.ok(raw.length <= tool.maxOutput!, '不能在模型请求阶段再次裁坏 JSON')
    const page = JSON.parse(raw)
    joined += page.text
    cursor = page.next
    pages++
    if (cursor) assert.ok(cursor.start > 0)
    assert.ok(pages < 200)
  } while (cursor)
  assert.equal(joined, original)
  assert.ok(pages > 2)
  await assert.rejects(tool.execute({ message: 0, start: -1 }), /位置/)
  await assert.rejects(tool.execute({ cursor: { message: 0, start: 1, stamp: 'changed' } }), /变化|失效/)
})

test('运行中达到上下文预算先暂停，已执行结果原样保留而非静默裁掉', async (t) => {
  let calls = 0
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* consume */ }
    calls++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'one', type: 'function', function: { name: 'read', arguments: '{}' } }] } }] }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) }))
  const events: any[] = []
  const result = await runAgent({
    config: { enabled: true, api_key: 'fixture', api_url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, model: 'fixture' },
    system: 'test',
    user: 'read',
    maxTurns: 2,
    maxContextChars: 1000,
    tools: [{ name: 'read', description: 'read', parameters: { type: 'object' }, execute: async () => '完整证据'.repeat(1000), maxOutput: 6000 }],
    onEvent: (e) => events.push(e)
  })
  assert.equal(result.stopReason, 'max_turns')
  assert.match(result.error, /上下文.*预算/)
  assert.equal(calls, 1)
  assert.equal(events.find((e) => e.type === 'tool_result').text, '完整证据'.repeat(1000))
})
