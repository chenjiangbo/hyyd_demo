import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { registerKnowledgeRoutes } from './routes.js'

test('接口逐段转发回答并保留会话标识', async () => {
  process.env.RAGFLOW_BASE_URL = 'http://127.0.0.1:19380'
  process.env.RAGFLOW_AGENT_ID = 'test-agent'
  process.env.RAGFLOW_API_KEY = 'test-key'
  const original = globalThis.fetch
  const encoder = new TextEncoder()
  globalThis.fetch = async () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(encoder.encode('data: {"event":"message","session_id":"session-1","data":{"content":"第一段"}}\n\n'))
    setTimeout(() => { controller.enqueue(encoder.encode('data: {"event":"message","session_id":"session-1","data":{"content":"第二段"}}\n\ndata: [DONE]\n\n')); controller.close() }, 80)
  } }))
  const app = Fastify()
  registerKnowledgeRoutes(app, '/test')
  try {
    const response = await app.inject({ method: 'POST', url: '/test/agent/stream', payload: { query: '问题' } })
    assert.equal(response.statusCode, 200)
    assert.match(String(response.headers['content-type']), /application\/x-ndjson/)
    assert.deepEqual(response.body.trim().split('\n').map(line => JSON.parse(line)), [
      { type: 'session', value: 'session-1' }, { type: 'text', value: '第一段' },
      { type: 'text', value: '第二段' }, { type: 'done', value: '' }
    ])
  } finally { globalThis.fetch = original; await app.close() }
})

test('HTTP 客户端在上游结束前收到第一段文本', async () => {
  process.env.RAGFLOW_BASE_URL = 'http://127.0.0.1:19380'
  process.env.RAGFLOW_AGENT_ID = 'test-agent'
  process.env.RAGFLOW_API_KEY = 'test-key'
  const original = globalThis.fetch
  const encoder = new TextEncoder()
  let upstream!: ReadableStreamDefaultController<Uint8Array>
  globalThis.fetch = async () => new Response(new ReadableStream({ start(controller) { upstream = controller } }))
  const app = Fastify()
  registerKnowledgeRoutes(app, '/test')
  try {
    const address = await app.listen({ port: 0, host: '127.0.0.1' })
    const request = original(`${address}/test/agent/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '问题' }) })
    while (!upstream) await new Promise(resolve => setImmediate(resolve))
    upstream.enqueue(encoder.encode('data: {"event":"message","session_id":"session-1","data":{"content":"先到"}}\n\n'))
    const response = await request
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let result = ''
    while (!result.includes('先到')) {
      const next = await reader.read()
      assert.equal(next.done, false)
      result += decoder.decode(next.value, { stream: true })
    }
    assert.match(result, /先到/)
    upstream.enqueue(encoder.encode('data: {"event":"message","session_id":"session-1","data":{"content":"后到"}}\n\ndata: [DONE]\n\n'))
    upstream.close()
    for (;;) { const next = await reader.read(); result += decoder.decode(next.value, { stream: !next.done }); if (next.done) break }
    assert.match(result, /后到/); assert.match(result, /\"type\":\"done\"/)
  } finally { globalThis.fetch = original; await app.close() }
})

test('完整回答接口返回回答与会话并在续问时复用会话', async () => {
  process.env.RAGFLOW_BASE_URL = 'http://127.0.0.1:19380'
  process.env.RAGFLOW_AGENT_ID = 'test-agent'
  process.env.RAGFLOW_API_KEY = 'test-key'
  const original = globalThis.fetch
  let requestBody: Record<string, unknown> = {}
  globalThis.fetch = async (_url, init) => {
    requestBody = JSON.parse(String(init?.body))
    return new Response('data: {"event":"message","session_id":"s1","data":{"content":"第一段"}}\n\ndata: {"event":"message","session_id":"s1","data":{"content":"第二段"}}\n\ndata: [DONE]\n\n')
  }
  const app = Fastify(); registerKnowledgeRoutes(app, '/test')
  try {
    const first = await app.inject({ method:'POST', url:'/test/agent/complete', payload:{ query:'问题' } })
    assert.equal(first.statusCode, 200)
    assert.deepEqual(first.json(), { data: { answer:'第一段第二段', sessionId:'s1' } })
    const second = await app.inject({ method:'POST', url:'/test/agent/complete', payload:{ query:'追问', sessionId:'s1' } })
    assert.equal(second.statusCode, 200)
    assert.equal(requestBody.session_id, 's1')
    globalThis.fetch = async () => new Response('data: {"event":"message","session_id":"s1","data":{"content":"未结束"}}\n\n')
    const interrupted = await app.inject({ method:'POST', url:'/test/agent/complete', payload:{ query:'问题' } })
    assert.equal(interrupted.statusCode, 502)
  } finally { globalThis.fetch = original; await app.close() }
})
