import test from 'node:test'
import assert from 'node:assert/strict'
import { extractDiseaseEvidence, type DiseaseEvidenceSource } from './diseaseEvidenceExtraction.js'

const config = { baseUrl: 'https://model.example.test/v1', apiKey: 'test-key', model: 'test-model', timeoutMs: 5000 }
const sources: DiseaseEvidenceSource[] = [
  { orderNo: 'ORDER-1', sourceId: 'call-1', kind: 'call_asr', text: '客户表示膝关节疼痛，尚未确诊。' },
  { orderNo: 'ORDER-1', sourceId: 'wechat-1', kind: 'wechat', text: '客户希望到北京就诊。' }
]
function reply(facts: unknown[], finishReason = 'stop'): typeof fetch {
  return async () => new Response(JSON.stringify({ model: 'test-model', choices: [{ finish_reason: finishReason, message: { content: JSON.stringify({ facts }) } }], usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } }))
}

test('完整传入各来源并核验原文及来源编号', async () => {
  let requestBody: any
  const request: typeof fetch = async (_url, init) => { requestBody = JSON.parse(String(init?.body)); return reply([{ text: '膝关节疼痛', kind: 'symptom', sourceId: 'call-1', sourceQuote: '膝关节疼痛' }])(_url, init) }
  const result = await extractDiseaseEvidence('ORDER-1', sources, config, request)
  const sent = JSON.parse(requestBody.messages[1].content)
  assert.deepEqual(sent.sources.map((s: any) => s.text), sources.map(s => s.text))
  assert.equal(result.facts[0].sourceQuote, '膝关节疼痛')
  assert.equal(result.usage.totalTokens, 140)
})

test('跨订单资料及不存在的来源或原文必须报错', async () => {
  await assert.rejects(extractDiseaseEvidence('OTHER', sources, config, reply([])), /未唯一关联/)
  await assert.rejects(extractDiseaseEvidence('ORDER-1', sources, config, reply([{ text: '事实', kind: 'symptom', sourceId: 'other', sourceQuote: '膝关节疼痛' }])), /来源或原文证据不匹配/)
  await assert.rejects(extractDiseaseEvidence('ORDER-1', sources, config, reply([{ text: '事实', kind: 'confirmed', sourceId: 'call-1', sourceQuote: '已经确诊' }])), /来源或原文证据不匹配/)
})

test('无病情事实可返回空数组；输出截断必须报错', async () => {
  assert.deepEqual((await extractDiseaseEvidence('ORDER-1', sources, config, reply([]))).facts, [])
  await assert.rejects(extractDiseaseEvidence('ORDER-1', sources, config, reply([], 'length')), /响应不完整/)
})
