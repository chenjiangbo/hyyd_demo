/** 已可靠关联到一张 ABI 订单的原始文字；上游必须先确认归属。 */
export interface DiseaseEvidenceSource {
  orderNo: string
  sourceId: string
  kind: 'taikang_medical_ocr' | 'taikang_remark' | 'wechat' | 'wxwork' | 'call_asr'
  text: string
}

export interface DiseaseEvidenceFact {
  text: string
  kind: 'confirmed' | 'suspected' | 'symptom' | 'other'
  sourceId: string
  sourceQuote: string
}

export interface DiseaseEvidenceConfig {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs: number
}

/** 单次文本请求；调用方负责分段、去重、结果存储及失败重试，不允许静默截断。 */
export async function extractDiseaseEvidence(
  orderNo: string,
  sources: DiseaseEvidenceSource[],
  config: DiseaseEvidenceConfig,
  request: typeof fetch = fetch
): Promise<{ facts: DiseaseEvidenceFact[]; model: string; usage: { inputTokens: number; outputTokens: number; totalTokens: number } }> {
  if (!orderNo.trim() || sources.length === 0) throw new Error('病情提取缺少订单或资料')
  const sourceMap = new Map<string, DiseaseEvidenceSource>()
  for (const source of sources) {
    if (source.orderNo !== orderNo || !source.sourceId.trim() || !source.text.trim()) throw new Error('病情资料未唯一关联到目标订单或内容为空')
    if (sourceMap.has(source.sourceId)) throw new Error('病情资料来源标识重复')
    sourceMap.set(source.sourceId, source)
  }
  if (!config.baseUrl.trim() || !config.apiKey.trim() || !config.model.trim()) throw new Error('病情提取配置不完整')
  if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs <= 0) throw new Error('病情提取超时时间无效')
  let base: URL
  try { base = new URL(config.baseUrl) } catch { throw new Error('病情提取地址无效') }
  if (base.protocol !== 'https:') throw new Error('病情提取地址必须使用 HTTPS')
  const system = '从给定单张订单的资料中提取有明确原文依据的病情、症状、部位和就医需求。不得猜测，不得把疑似或客户自述改为确诊，不得把别人的病情当作就诊人病情。仅返回 JSON：{"facts":[{"text":"病情事实","kind":"confirmed|suspected|symptom|other","sourceId":"来源编号","sourceQuote":"原文连续摘录"}]}。没有明确相关内容时返回空数组。每条事实的 sourceQuote 必须是对应来源原文中可直接找到的连续文字。'
  const res = await request(`${config.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({ model: config.model, stream: false, temperature: 0, messages: [
      { role: 'system', content: system },
      { role: 'user', content: JSON.stringify({ orderNo, sources: sources.map(({ sourceId, kind, text }) => ({ sourceId, kind, text })) }) }
    ] }),
    signal: AbortSignal.timeout(config.timeoutMs)
  })
  if (!res.ok) throw new Error(`病情提取请求失败，HTTP ${res.status}`)
  const response: unknown = await res.json()
  if (!response || typeof response !== 'object') throw new Error('病情提取响应格式无效')
  const data = response as Record<string, unknown>
  const choice = Array.isArray(data.choices) ? data.choices[0] as Record<string, unknown> | undefined : undefined
  const message = choice?.message as Record<string, unknown> | undefined
  if (choice?.finish_reason !== 'stop' || typeof message?.content !== 'string' || !message.content.trim()) throw new Error('病情提取响应不完整')
  let decoded: unknown
  try { decoded = JSON.parse(message.content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) } catch { throw new Error('病情提取结果不是有效 JSON') }
  if (!decoded || typeof decoded !== 'object' || !Array.isArray((decoded as Record<string, unknown>).facts)) throw new Error('病情提取结果缺少事实数组')
  const facts: DiseaseEvidenceFact[] = []
  for (const item of (decoded as { facts: unknown[] }).facts) {
    if (!item || typeof item !== 'object') throw new Error('病情事实格式无效')
    const fact = item as Record<string, unknown>
    if (typeof fact.text !== 'string' || !fact.text.trim() || typeof fact.sourceId !== 'string' || typeof fact.sourceQuote !== 'string' || !fact.sourceQuote.trim()) throw new Error('病情事实缺少内容或原文证据')
    if (!['confirmed', 'suspected', 'symptom', 'other'].includes(String(fact.kind))) throw new Error('病情事实类型无效')
    const source = sourceMap.get(fact.sourceId)
    if (!source || !source.text.includes(fact.sourceQuote)) throw new Error('病情事实来源或原文证据不匹配')
    facts.push({ text: fact.text, kind: fact.kind as DiseaseEvidenceFact['kind'], sourceId: fact.sourceId, sourceQuote: fact.sourceQuote })
  }
  const usage = data.usage as Record<string, unknown> | undefined
  const values = [usage?.prompt_tokens, usage?.completion_tokens, usage?.total_tokens]
  if (!values.every(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) throw new Error('病情提取返回缺少有效的 Token 用量')
  if (typeof data.model !== 'string' || !data.model.trim()) throw new Error('病情提取返回缺少模型名称')
  return { facts, model: data.model, usage: { inputTokens: values[0] as number, outputTokens: values[1] as number, totalTokens: values[2] as number } }
}
