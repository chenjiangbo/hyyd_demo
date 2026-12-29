import { createHash } from 'node:crypto'

/** 只负责识别已明确属于泰康病历分类的单个附件；调用方负责持久化、重试和关联。 */
export interface MedicalOcrInput {
  fileType: string
  mimeType: string
  bytes: Buffer
}

export interface MedicalOcrConfig {
  /** 明确配置的百炼兼容 API 基础地址。 */
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs: number
}

export interface MedicalOcrResult {
  text: string
  contentSha256: string
  model: string
  usage: { inputTokens: number; outputTokens: number; totalTokens: number }
}

const OCR_INSTRUCTION = '请按照自然阅读顺序逐字完整转录图片中的所有可见文字，仅输出转录原文，不要提取字段、总结或使用JSON。看不清的字写[不清晰]。'

export async function recognizeTaikangMedicalAttachment(
  input: MedicalOcrInput,
  config: MedicalOcrConfig,
  request: typeof fetch = fetch
): Promise<MedicalOcrResult> {
  return requestMedicalImage(input, config, OCR_INSTRUCTION, request)
}

async function requestMedicalImage(
  input: MedicalOcrInput,
  config: MedicalOcrConfig,
  instruction: string,
  request: typeof fetch
): Promise<MedicalOcrResult> {
  if (input.fileType !== '41') throw new Error('附件不是已核实的泰康病历分类 41')
  if (!Buffer.isBuffer(input.bytes) || input.bytes.length === 0) throw new Error('病历图片内容为空')
  const mimeType = ['image/jpg', 'image/jpe'].includes(input.mimeType.toLowerCase())
    ? 'image/jpeg' : input.mimeType.toLowerCase()
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) throw new Error('病历图片格式不支持')
  if (!config.baseUrl.trim() || !config.apiKey.trim() || !config.model.trim()) throw new Error('病历 OCR 配置不完整')
  if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs <= 0) throw new Error('病历 OCR 超时时间无效')
  let base: URL
  try { base = new URL(config.baseUrl) } catch { throw new Error('病历 OCR 地址无效') }
  if (base.protocol !== 'https:') throw new Error('病历 OCR 地址必须使用 HTTPS')
  const res = await request(`${config.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({
      model: config.model,
      stream: false,
      messages: [{ role: 'user', content: [
        { type: 'image_url', image_url: { url: `data:${mimeType};base64,${input.bytes.toString('base64')}` } },
        { type: 'text', text: instruction }
      ] }]
    }),
    signal: AbortSignal.timeout(config.timeoutMs)
  })
  if (!res.ok) throw new Error(`病历 OCR 请求失败，HTTP ${res.status}`)
  const response: unknown = await res.json()
  if (!response || typeof response !== 'object') throw new Error('病历 OCR 响应格式无效')
  const data = response as Record<string, unknown>
  const choice = Array.isArray(data.choices) ? data.choices[0] as Record<string, unknown> | undefined : undefined
  const message = choice?.message as Record<string, unknown> | undefined
  if (choice?.finish_reason !== 'stop' || typeof message?.content !== 'string' || !message.content.trim()) {
    throw new Error('病历 OCR 未返回完整识别结果')
  }
  // 本接口要求逐字文本；试跑中旧 OCR 模型曾返回 JSON 摘要并遗漏大量正文。
  // 这只能发现明显的格式违例，不代表纯文本结果已通过完整性或准确性验证。
  if (/^```\s*json\b/i.test(message.content.trim())) throw new Error('病历 OCR 返回了结构化摘要，无法作为原文')
  const usage = data.usage as Record<string, unknown> | undefined
  const inputTokens = usage?.prompt_tokens
  const outputTokens = usage?.completion_tokens
  const totalTokens = usage?.total_tokens
  if (![inputTokens, outputTokens, totalTokens].every(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) {
    throw new Error('病历 OCR 返回缺少有效的 Token 用量')
  }
  if (typeof data.model !== 'string' || !data.model.trim()) throw new Error('病历 OCR 返回缺少模型名称')
  return {
    text: message.content,
    contentSha256: createHash('sha256').update(input.bytes).digest('hex'),
    model: data.model,
    usage: { inputTokens: inputTokens as number, outputTokens: outputTokens as number, totalTokens: totalTokens as number }
  }
}
