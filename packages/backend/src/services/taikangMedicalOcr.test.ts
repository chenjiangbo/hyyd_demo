import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { recognizeTaikangMedicalAttachment } from './taikangMedicalOcr.js'

const config = { baseUrl: 'https://ocr.example.test/v1', apiKey: 'test-key', model: 'test-model', timeoutMs: 5000 }
const input = { fileType: '41', mimeType: 'image/jpg', bytes: Buffer.from('image-bytes') }

test('病历 OCR 传递完整图片并保存识别文本、内容哈希和计费用量', async () => {
  let body: any
  const request: typeof fetch = async (_url, init) => {
    body = JSON.parse(String(init?.body))
    return new Response(JSON.stringify({ model: 'test-model', choices: [{ finish_reason: 'stop', message: { content: '可见原文' } }], usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } }))
  }
  const result = await recognizeTaikangMedicalAttachment(input, config, request)
  assert.equal(body.messages[0].content[0].image_url.url, `data:image/jpeg;base64,${input.bytes.toString('base64')}`)
  assert.equal(result.text, '可见原文')
  assert.equal(result.contentSha256, createHash('sha256').update(input.bytes).digest('hex'))
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 40, totalTokens: 140 })
})

test('拒绝其他附件类型及缺失配置，不能误送图片', async () => {
  let called = false
  const request: typeof fetch = async () => { called = true; throw new Error('unexpected request') }
  await assert.rejects(recognizeTaikangMedicalAttachment({ ...input, fileType: '40' }, config, request), /病历分类/)
  await assert.rejects(recognizeTaikangMedicalAttachment({ ...input, fileType: '5000' }, config, request), /病历分类/)
  await assert.rejects(recognizeTaikangMedicalAttachment(input, { ...config, apiKey: '' }, request), /配置不完整/)
  assert.equal(called, false)
})

test('模型截断或缺少计费用量时必须报错', async () => {
  const truncated: typeof fetch = async () => new Response(JSON.stringify({ model: 'test-model', choices: [{ finish_reason: 'length', message: { content: '不完整' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
  const noUsage: typeof fetch = async () => new Response(JSON.stringify({ model: 'test-model', choices: [{ finish_reason: 'stop', message: { content: '结果' } }] }))
  await assert.rejects(recognizeTaikangMedicalAttachment(input, config, truncated), /未返回完整/)
  await assert.rejects(recognizeTaikangMedicalAttachment(input, config, noUsage), /Token 用量/)
})

test('模型返回 JSON 摘要时不能作为病历逐字原文保存', async () => {
  const summary: typeof fetch = async () => new Response(JSON.stringify({ model: 'test-model', choices: [{ finish_reason: 'stop', message: { content: '```json\n{"诊断":"摘要"}\n```' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
  await assert.rejects(recognizeTaikangMedicalAttachment(input, config, summary), /结构化摘要/)
})
