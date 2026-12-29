import { recognizeTaikangMedicalAttachment, type MedicalOcrConfig, type MedicalOcrResult } from './taikangMedicalOcr.js'
import { validateMedicalStructure, type MedicalStructure, type MedicalTextSource } from './taikangMedicalStructure.js'
import { createHash } from 'node:crypto'

export interface MedicalAttachment { orderNo: string; fileId: string; fileType: string; mimeType: string; bytes: Buffer }
export interface MedicalSummaryConfig { ocr: MedicalOcrConfig; summary: MedicalOcrConfig }
export interface MedicalTextResult { structure: MedicalStructure; rawStructure: unknown; model: string; usage: { inputTokens: number; outputTokens: number; totalTokens: number } }
export interface MedicalOcrCache {
  get(orderNo: string, imageId: string, hash: string, modelRequested: string): Promise<MedicalOcrResult | null>
  put(orderNo: string, imageId: string, hash: string, modelRequested: string, result: MedicalOcrResult): Promise<void>
}

const INSTRUCTION = [
  '你是病历资料整理助手。输入是同一订单多张图片各自的OCR原文。一次返回完整可读病情描述和结构化资料，供未来查找相似病情和推荐医生；不要为每张图片另写独立总结，也不要遗漏任何图片来源。',
  'medical_description保留疾病、症状、检查结果、治疗及手术、医院科室、医师姓名和角色、日期等细节；同一患者可有多个疾病，包括本次和既往病史。不要只提取疾病名称。非病情图片说明资料类型，不编造病情。',
  '涉及病情的内容原则上直接使用原文表述，包括疾病名称及其限定词、确诊或疑似、症状、检查所见与数值、用药、手术、医生角色和时间。可以调整语序、去除重复、加连接词使其通顺，但不得改写、缩写、扩大、合并或改变医学事实；例如原文写出具体病名时，不要把它替换成范围更宽的上位病名。',
  '条件的诊断确定性certainty与时间性质time_context分别给出；没有依据时使用未明确。患者自述不能当成病历确诊。医生仅有签名时role写署名医师，不能推断是手术或主治医生。事件的related_conditions及related_resources仅在原文明确事件与疾病、医院、科室或医生关系时填写，并为每个关联提供原文证据；不能确定时返回空数组。跨图信息只能在有原文依据时关联，不得推断数值指标单位、手术部位或用药用途。',
  '收费单的经手人、收款人不能仅凭姓名归类为医生。医生的证据必须明确出现医生、医师、主任、教授或主治等身份；事件关联疾病的name必须逐字出现在该关联的证据中，不得缩写或改写。如果无法提供同时包含该疾病名称并支持事件关联的原文，related_conditions必须返回空数组；保留事件本身，不要为了填满关联而猜测。',
  '只允许结合上下文修正明显OCR错字和不通顺，以恢复原意；若无法确定修正后的词，保留OCR原始文字，不用知识推断新的病情。不确定、冲突、识别困难信息写入uncertain_items。描述不讨论OCR过程。',
  '不要给疾病自行增加急性、慢性、复发等限定词，原文没有这些限定时不得补充。原文没有说明本次还是既往时，time_context使用未明确，不得自行根据一般知识判断。检查影像的提示、术前诊断和病历最终诊断分别表达，不要互相替换。',
  '严格返回JSON对象且不返回其他文字，字段全部必填，数组无内容返回[]，不能确定的可空字段返回null。每一条condition、medical_event、medical_resource和uncertain_item必须提供非空evidence数组，每个证据含image_id及quote。quote只复制该图片OCR中的一段简短连续原文，尽量少于30字；禁止自行添加“诊断：”等标签或省略号，不要将不相邻的句子拼成一条引文；需要多处证据时分别添加多个evidence。source_documents必须覆盖每个输入image_id恰好一次。',
  'JSON结构：{"medical_description":"完整病情描述","conditions":[{"name":"疾病或症状名称","type":"疾病|症状|检查提示|检查发现|其他","certainty":"病历诊断|术前诊断|检查提示|检查发现|自述|疑似|待排除|未明确","time_context":"本次|既往|未明确","detail":null,"evidence":[{"image_id":"图片ID","quote":"原文连续摘录"}]}],"medical_events":[{"type":"检查|手术|治疗|就诊|急诊|住院|其他","description":"原文明确事件详情","date":null,"related_conditions":[{"name":"相关疾病","evidence":[{"image_id":"图片ID","quote":"原文连续摘录"}]}],"related_resources":[{"type":"医院|科室|医生","name":"名称","role":null,"evidence":[{"image_id":"图片ID","quote":"原文连续摘录"}]}],"evidence":[{"image_id":"图片ID","quote":"原文连续摘录"}]}],"medical_resources":[{"type":"医院|科室|医生","name":"名称","role":null,"evidence":[{"image_id":"图片ID","quote":"原文连续摘录"}]}],"source_documents":[{"image_id":"图片ID","document_type":"材料类型","document_date":null}],"uncertain_items":[{"description":"不确定或冲突事项","evidence":[{"image_id":"图片ID","quote":"原文连续摘录"}]}]}。'
].join('\n')

/** 对已取得的完整 OCR 文本调用一次模型；格式、来源与原文证据不符时失败。 */
export async function structureTaikangMedicalTexts(sources: MedicalTextSource[], c: MedicalOcrConfig, request: typeof fetch = fetch, recordResponse?: (value: unknown) => Promise<void>): Promise<MedicalTextResult> {
  if (!sources.length || new Set(sources.map(s => s.image_id)).size !== sources.length || sources.some(s => !s.image_id.trim() || !s.text.trim())) throw new Error('病历来源为空或图片编号重复')
  if (!c.baseUrl.trim() || !c.apiKey.trim() || !c.model.trim()) throw new Error('病历描述模型配置不完整')
  if (!Number.isSafeInteger(c.timeoutMs) || c.timeoutMs <= 0) throw new Error('病历描述模型超时时间无效')
  let url: URL
  try { url = new URL(c.baseUrl) } catch { throw new Error('病历描述模型地址无效') }
  if (url.protocol !== 'https:') throw new Error('病历描述模型地址必须使用 HTTPS')
  const res = await request(`${c.baseUrl.replace(/\/+$/, '')}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.apiKey}` }, body: JSON.stringify({ model: c.model, stream: false, enable_thinking: false, temperature: 0, messages: [
    { role: 'system', content: INSTRUCTION }, { role: 'user', content: JSON.stringify({ images: sources }) }
  ] }), signal: AbortSignal.timeout(c.timeoutMs) })
  if (!res.ok) throw new Error(`病历描述模型请求失败，HTTP ${res.status}`)
  const data: any = await res.json()
  if (recordResponse) await recordResponse(data)
  const choice = data?.choices?.[0]
  if (choice?.finish_reason !== 'stop' || typeof choice?.message?.content !== 'string' || !choice.message.content.trim()) throw new Error('病历描述未返回完整结果')
  let parsed: unknown
  try { parsed = JSON.parse(choice.message.content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) } catch { throw new Error('病历结构化结果不是有效 JSON') }
  const structure = validateMedicalStructure(parsed, sources)
  const usage = data.usage
  if (![usage?.prompt_tokens, usage?.completion_tokens, usage?.total_tokens].every(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) throw new Error('病历描述模型返回缺少有效的 Token 用量')
  if (typeof data.model !== 'string' || !data.model.trim()) throw new Error('病历描述模型返回缺少模型名称')
  return { structure, rawStructure: parsed, model: data.model, usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens, totalTokens: usage.total_tokens } }
}

/** 逐张 OCR 后仅调用一次模型，同时产出可读描述和结构化资料。 */
export async function summarizeTaikangMedicalAttachments(orderNo: string, attachments: MedicalAttachment[], config: MedicalSummaryConfig, request: typeof fetch = fetch, cache?: MedicalOcrCache, recordResponse?: (value: unknown) => Promise<void>) {
  if (!orderNo.trim() || !attachments.length) throw new Error('缺少订单号或病历附件')
  const ids = new Set<string>()
  for (const a of attachments) {
    if (a.orderNo !== orderNo || !a.fileId.trim() || ids.has(a.fileId)) throw new Error('病历附件订单归属不一致或文件编号重复')
    if (a.fileType !== '41') throw new Error('存在未确认的病历附件分类')
    if (!Buffer.isBuffer(a.bytes) || !a.bytes.length) throw new Error('病历图片内容为空')
    ids.add(a.fileId)
  }
  const images: Array<{ fileId: string; ocr: MedicalOcrResult }> = []
  for (const a of attachments) {
    const hash = createHash('sha256').update(a.bytes).digest('hex')
    let ocr = cache ? await cache.get(orderNo, a.fileId, hash, config.ocr.model) : null
    if (ocr) {
      const values = [ocr.usage?.inputTokens, ocr.usage?.outputTokens, ocr.usage?.totalTokens]
      if (ocr.contentSha256 !== hash || typeof ocr.text !== 'string' || !ocr.text.trim() || typeof ocr.model !== 'string' || !ocr.model.trim() || !values.every(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) throw new Error(`病历 OCR 缓存无效：${a.fileId}`)
    } else {
      ocr = await recognizeTaikangMedicalAttachment(a, config.ocr, request)
      if (cache) await cache.put(orderNo, a.fileId, hash, config.ocr.model, ocr)
    }
    images.push({ fileId: a.fileId, ocr })
  }
  const result = await structureTaikangMedicalTexts(images.map(({ fileId, ocr }) => ({ image_id: fileId, text: ocr.text })), config.summary, request, recordResponse)
  return { ...result, images, summary: result.structure.medical_description }
}
