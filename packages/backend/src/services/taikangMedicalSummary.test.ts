import test from 'node:test'
import assert from 'node:assert/strict'
import { summarizeTaikangMedicalAttachments, type MedicalAttachment } from './taikangMedicalSummary.js'
import { validateMedicalStructure } from './taikangMedicalStructure.js'
const model = { baseUrl: 'https://example.test/v1', apiKey: 'key', model: 'model', timeoutMs: 5000 }
const config = { ocr: model, summary: model }
const attachments: MedicalAttachment[] = [
  { orderNo: 'order', fileId: '1', fileType: '41', mimeType: 'image/jpeg', bytes: Buffer.from('first') },
  { orderNo: 'order', fileId: '2', fileType: '41', mimeType: 'image/jpeg', bytes: Buffer.from('second') },
  { orderNo: 'order', fileId: '3', fileType: '41', mimeType: 'image/jpeg', bytes: Buffer.from('third') }
]
const response = (text: string, finish = 'stop') => new Response(JSON.stringify({ model: 'model', choices: [{ finish_reason: finish, message: { content: text } }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }))
const structure = (sources: Array<{ image_id: string; text: string }>) => JSON.stringify({ medical_description: '一段描述', conditions: [{ name: '示例疾病', type: '疾病', certainty: '病历诊断', time_context: '本次', detail: null, evidence: [{ image_id: sources[0].image_id, quote: sources[0].text }] }], medical_events: [], medical_resources: [], source_documents: sources.map(s => ({ image_id: s.image_id, document_type: '病历', document_date: null })), uncertain_items: [] })

test('逐张 OCR，一次汇总请求传入全部文字，结果为一段', async () => {
  const calls: any[] = []
  const request: typeof fetch = async (_url, init) => { calls.push(JSON.parse(String(init?.body))); return response(calls.length <= 3 ? `第${calls.length}张原文` : structure(JSON.parse(calls[3].messages[1].content).images)) }
  const result = await summarizeTaikangMedicalAttachments('order', attachments, config, request)
  assert.equal(calls.length, 4)
  assert.deepEqual(JSON.parse(calls[3].messages[1].content).images, attachments.map((a, i) => ({ image_id: a.fileId, text: `第${i + 1}张原文` })))
  assert.equal(result.summary, '一段描述')
  assert.equal(result.structure.conditions[0].evidence[0].image_id, '1')
})

test('证据不属于图片原文或缺失来源图片时明确失败', async () => {
  for (const bad of ['quote', 'coverage']) {
    let calls = 0
    const request: typeof fetch = async (_url, init) => {
      calls++
      if (calls <= 3) return response(`第${calls}张原文`)
      const value = JSON.parse(structure(JSON.parse(JSON.parse(String(init?.body)).messages[1].content).images))
      if (bad === 'quote') value.conditions[0].evidence[0].quote = '未出现的文字'
      else value.source_documents.pop()
      return response(JSON.stringify(value))
    }
    await assert.rejects(summarizeTaikangMedicalAttachments('order', attachments, config, request), /证据不匹配|未覆盖所有图片/)
  }
})

test('只把包含省略号的引文拆为独立真实原文片段', () => {
  const sources = [{ image_id: '1', text: '检查发现\n轻度异常。后续\n进行复查。' }]
  const value = JSON.parse(structure(sources))
  value.conditions[0].evidence[0].quote = '检查发现轻度异常……进行复查'
  const normalized = validateMedicalStructure(value, sources)
  assert.deepEqual(normalized.conditions[0].evidence.map(e => e.quote), ['检查发现\n轻度异常', '进行复查'])
  value.conditions[0].evidence[0].quote = '进行复查……不存在的片段'
  assert.throws(() => validateMedicalStructure(value, sources), /证据不匹配/)
})

test('模型返回格式错误时，原始响应仍可由调用方记录且不得当作成功结果', async () => {
  const sources = [{ image_id: '1', text: '病历原文' }]
  let recorded: any
  const { structureTaikangMedicalTexts } = await import('./taikangMedicalSummary.js')
  await assert.rejects(structureTaikangMedicalTexts(sources, model, async () => response('格式错误'), async value => { recorded = value }), /不是有效 JSON/)
  assert.equal(recorded.choices[0].message.content, '格式错误')
})

test('疾病名称不能额外添加原文证据没有的关键限定词', () => {
  const sources = [{ image_id: '1', text: '检查提示脑梗死。' }]
  const value = JSON.parse(structure(sources))
  value.conditions[0].name = '急性脑梗死'
  assert.throws(() => validateMedicalStructure(value, sources), /限定词缺少原文证据/)
})

test('收费经手人不能当作医生，事件和疾病关联需要疾病原文', () => {
  const sources = [{ image_id: '1', text: '经手人：王某。急诊就诊一次，输血支持。' }]
  const value = JSON.parse(structure(sources))
  value.conditions = []
  value.medical_resources = [{ type: '医生', name: '王某', role: '署名医师', evidence: [{ image_id: '1', quote: '经手人：王某' }] }]
  assert.throws(() => validateMedicalStructure(value, sources), /医生身份缺少原文依据/)
  value.medical_resources = []
  value.medical_events = [{ type: '急诊', description: '输血', date: null, related_conditions: [{ name: '白血病', evidence: [{ image_id: '1', quote: '急诊就诊一次' }] }], related_resources: [], evidence: [{ image_id: '1', quote: '急诊就诊一次' }] }]
  assert.throws(() => validateMedicalStructure(value, sources), /关联缺少疾病原文依据/)
})

test('OCR 失败不发起汇总，错误归属和分类不请求模型', async () => {
  let calls = 0
  const request: typeof fetch = async () => { calls++; return response('原文', calls === 2 ? 'length' : 'stop') }
  await assert.rejects(summarizeTaikangMedicalAttachments('order', attachments, config, request), /未返回完整/)
  assert.equal(calls, 2)
  await assert.rejects(summarizeTaikangMedicalAttachments('order', [attachments[0], { ...attachments[1], orderNo: 'other' }], config, request), /归属/)
  await assert.rejects(summarizeTaikangMedicalAttachments('order', [{ ...attachments[0], fileType: '5000' }], config, request), /未确认/)
  assert.equal(calls, 2)
})

test('重新处理时复用已核对内容哈希的 OCR，损坏的缓存必须报错', async () => {
  const saved = new Map<string, any>()
  const cache = { get: async (_o: string, id: string) => saved.get(id) ?? null, put: async (_o: string, id: string, _h: string, _m: string, value: any) => { saved.set(id, value) } }
  let ocrCalls = 0, textCalls = 0
  const request: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    if (Array.isArray(body.messages[0].content)) { ocrCalls++; return response(`第${ocrCalls}张原文`) }
    textCalls++; return response(structure(JSON.parse(body.messages[1].content).images))
  }
  await summarizeTaikangMedicalAttachments('order', attachments, config, request, cache)
  await summarizeTaikangMedicalAttachments('order', attachments, config, request, cache)
  assert.equal(ocrCalls, 3); assert.equal(textCalls, 2)
  saved.get('1').contentSha256 = 'invalid'
  await assert.rejects(summarizeTaikangMedicalAttachments('order', attachments, config, request, cache), /缓存无效/)
  assert.equal(ocrCalls, 3); assert.equal(textCalls, 2)
})
