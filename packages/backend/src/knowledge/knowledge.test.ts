import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { retrieve } from './bailianKnowledgeClient.js'
import { search, ask } from './service.js'

const originalFetch = globalThis.fetch
Object.assign(process.env, { BAILIAN_KB_WORKSPACE_ID: 'llm-test', BAILIAN_KB_BASE_URL: 'https://llm-test.cn-beijing.maas.aliyuncs.com', BAILIAN_KB_API_KEY: 'secret', BAILIAN_KB_DOCS_INDEX_ID: 'docs-id', BAILIAN_KB_BD_INDEX_ID: 'bd-id' })
after(() => { globalThis.fetch = originalFetch })
test('双库分组、请求参数以及空结果问答', async () => {
  const indices: string[] = []
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body)); indices.push(body.index_id)
    return Response.json({ code: 'Success', data: { nodes: body.index_id === 'docs-id' ? [] : [{ text: 'BD案例', metadata: { doc_name: '案例.md' }, score: 0.8 }] } })
  }) as typeof fetch
  const response = await search({ query: '案例', scope: 'all', topK: 5 })
  assert.deepEqual(indices.sort(), ['bd-id', 'docs-id'])
  assert.equal(response.groups[0].results.length, 0)
  assert.equal(response.groups[1].results[0].text, 'BD案例')
  const empty = await ask({ query: '案例', scope: 'docs' })
  assert.equal(empty.answer, '知识库未找到足够资料')
})
test('业务错误和缺失切片不能冒充空结果', async () => {
  globalThis.fetch = (async () => Response.json({ code: 'InvalidApiKey', status: 400, message: 'secret' })) as typeof fetch
  await assert.rejects(retrieve('docs', '查询', 5), e => e instanceof Error && e.message.includes('InvalidApiKey') && !e.message.includes('secret'))
  globalThis.fetch = (async () => Response.json({ code: 'Success', data: {} })) as typeof fetch
  await assert.rejects(retrieve('docs', '查询', 5), /缺少有效切片/)
})

test('接口处理参数错误和上游鉴权错误', async () => {
  const { default: Fastify } = await import('fastify')
  const { registerKnowledgeRoutes } = await import('./routes.js')
  const app = Fastify()
  registerKnowledgeRoutes(app, '/api/v1/knowledge')
  const invalid = await app.inject({ method: 'POST', url: '/api/v1/knowledge/search', payload: { query: '', scope: 'all' } })
  assert.equal(invalid.statusCode, 400)
  globalThis.fetch = (async () => Response.json({ code: 'InvalidApiKey', status: 400 })) as typeof fetch
  const failed = await app.inject({ method: 'POST', url: '/api/v1/knowledge/search', payload: { query: '测试', scope: 'docs' } })
  assert.equal(failed.statusCode, 502)
  assert.match(failed.json().error, /InvalidApiKey/)
  await app.close()
})
