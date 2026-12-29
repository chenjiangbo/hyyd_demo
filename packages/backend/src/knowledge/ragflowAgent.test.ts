import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askRagflowAgent } from './ragflowAgent.js'

test('解析问答结果与引用，不把工具错误当作成功', async () => {
  const old = globalThis.fetch
  process.env.RAGFLOW_BASE_URL = 'http://127.0.0.1:19380'
  process.env.RAGFLOW_AGENT_ID = 'test-agent'
  process.env.RAGFLOW_API_KEY = 'test-key'
  try {
    globalThis.fetch = async () => new Response('data: {"event":"message_end","data":{"reference":{"chunks":[{"content":"资料"}]}}}\n\ndata: {"event":"workflow_finished","data":{"outputs":"回答"}}\n\ndata: [DONE]\n\n')
    assert.deepEqual(await askRagflowAgent({ query: '问题' }), { answer: '回答', references: [{ content: '资料' }] })
    globalThis.fetch = async () => new Response('data: {"event":"node_finished","data":{"error":"failed"}}\n\n')
    await assert.rejects(askRagflowAgent({ query: '问题' }), /知识库执行失败/)
  } finally { globalThis.fetch = old }
})
