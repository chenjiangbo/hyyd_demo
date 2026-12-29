import { test } from 'node:test'
import assert from 'node:assert/strict'
import { streamRagflowAgent } from './ragflowStream.js'

test('流式输出先于结束事件，继续对话传递会话标识，截断不能视为完成', async () => {
  const original = globalThis.fetch
  process.env.RAGFLOW_BASE_URL = 'http://127.0.0.1:19380'
  process.env.RAGFLOW_AGENT_ID = 'test-agent'
  process.env.RAGFLOW_API_KEY = 'test-key'
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let posted: Record<string, unknown> = {}
  const encoder = new TextEncoder()
  globalThis.fetch = async (_url, init) => {
    posted = JSON.parse(String(init?.body))
    return new Response(new ReadableStream({ start(value) { controller = value } }))
  }
  try {
    const stream = streamRagflowAgent({ query: '问题', sessionId: 'session-1' })
    const first = stream.next()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(posted.session_id, 'session-1')
    controller.enqueue(encoder.encode('data: {"event":"message","session_id":"session-1","data":{"content":"你好"}}\n\n'))
    assert.deepEqual((await first).value, { type: 'text', value: '你好' })
    controller.enqueue(encoder.encode('data: [DONE]\n\n'))
    controller.close()
    assert.deepEqual((await stream.next()).value, { type: 'done', value: '' })
    const broken = streamRagflowAgent({ query: '问题' })
    const pending = broken.next()
    await new Promise(resolve => setImmediate(resolve))
    controller.enqueue(encoder.encode('data: {"event":"message","session_id":"s","data":{"content":"部分"}}\n\n'))
    controller.close()
    assert.equal((await pending).value?.type, 'session')
    assert.equal((await broken.next()).value?.type, 'text')
    await assert.rejects(broken.next(), /未完成/)
  } finally { globalThis.fetch = original }
})

test('思考阶段不输出，正式回答按原顺序转发', async () => {
  const original = globalThis.fetch
  process.env.RAGFLOW_BASE_URL = 'http://127.0.0.1:19380'
  process.env.RAGFLOW_AGENT_ID = 'test-agent'
  process.env.RAGFLOW_API_KEY = 'test-key'
  globalThis.fetch = async () => new Response([
    'data: {"event":"message","session_id":"s","data":{"content":"","start_to_think":true}}',
    'data: {"event":"message","session_id":"s","data":{"content":"内部内容"}}',
    'data: {"event":"message","session_id":"s","data":{"content":"","end_to_think":true}}',
    'data: {"event":"message","session_id":"s","data":{"content":"正式"}}',
    'data: {"event":"message","session_id":"s","data":{"content":"答案"}}',
    'data: {"event":"workflow_finished","data":{"outputs":"正式答案"}}',
    'data: [DONE]'
  ].join('\n\n') + '\n\n')
  try {
    const events = []
    for await (const event of streamRagflowAgent({ query: '问题' })) events.push(event)
    assert.deepEqual(events, [{ type:'session',value:'s' },{ type:'text',value:'正式' },{ type:'text',value:'答案' },{ type:'done',value:'' }])
  } finally { globalThis.fetch = original }
})
