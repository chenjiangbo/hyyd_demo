import { z } from 'zod'

const text = z.string().trim().min(1)
const evidence = z.object({ image_id: text, quote: text }).strict()
const references = z.array(evidence).min(1)
const nullableText = text.nullable()
const resource = z.object({ type: z.enum(['医院', '科室', '医生']), name: text, role: nullableText, evidence: references }).strict()
const relatedCondition = z.object({ name: text, evidence: references }).strict()

export const medicalStructureSchema = z.object({
  medical_description: text,
  conditions: z.array(z.object({ name: text, type: z.enum(['疾病', '症状', '检查提示', '检查发现', '其他']), certainty: z.enum(['病历诊断', '术前诊断', '检查提示', '检查发现', '自述', '疑似', '待排除', '未明确']), time_context: z.enum(['本次', '既往', '未明确']), detail: nullableText, evidence: references }).strict()),
  medical_events: z.array(z.object({ type: z.enum(['检查', '手术', '治疗', '就诊', '急诊', '住院', '其他']), description: text, date: nullableText, related_conditions: z.array(relatedCondition), related_resources: z.array(resource), evidence: references }).strict()),
  medical_resources: z.array(resource),
  source_documents: z.array(z.object({ image_id: text, document_type: text, document_date: nullableText }).strict()).min(1),
  uncertain_items: z.array(z.object({ description: text, evidence: references }).strict())
}).strict()

export type MedicalStructure = z.infer<typeof medicalStructureSchema>
export interface MedicalTextSource { image_id: string; text: string }

/** 结构、图片覆盖和逐条引文必须与输入一致；引文匹配不等于医学判断已验证。 */
export function validateMedicalStructure(value: unknown, sources: MedicalTextSource[]): MedicalStructure {
  const parsed = medicalStructureSchema.safeParse(value)
  if (!parsed.success) throw new Error(`病历结构化结果格式不正确：${parsed.error.issues.map(i => i.path.join('.') + ' ' + i.message).join('；')}`)
  const sourceMap = new Map(sources.map(s => [s.image_id, s.text]))
  if (!sources.length || sourceMap.size !== sources.length || sources.some(s => !s.image_id.trim() || !s.text.trim())) throw new Error('病历来源为空或图片编号重复')
  const docs = parsed.data.source_documents
  if (docs.length !== sources.length || new Set(docs.map(d => d.image_id)).size !== sources.length || docs.some(d => !sourceMap.has(d.image_id))) throw new Error('病历来源资料未覆盖所有图片')
  const nested = parsed.data.medical_events.flatMap(e => [...e.related_conditions, ...e.related_resources])
  for (const item of [...parsed.data.conditions, ...parsed.data.medical_events, ...parsed.data.medical_resources, ...parsed.data.uncertain_items, ...nested]) {
    const normalized: z.infer<typeof evidence>[] = []
    for (const ref of item.evidence) {
      const original = sourceMap.get(ref.image_id)
      if (!original) throw new Error(`病历结构化资料的图片或原文证据不匹配：${ref.image_id}`)
      // 忽略 OCR 断行；模型用省略号连接的片段拆成独立引文，每段仍必须在原文中精确命中。
      const chars: string[] = [], positions: number[] = []
      for (let i = 0; i < original.length; i++) if (!/\s/.test(original[i])) { chars.push(original[i]); positions.push(i) }
      const compact = chars.join(''), quote = ref.quote.replace(/\s/g, '')
      const parts = compact.includes(quote) ? [quote] : quote.split(/(?:…+|\.{3,}|⋯+)/).filter(Boolean)
      if (!parts.length || (parts.length > 1 && parts.some(p => p.length < 2))) throw new Error(`病历结构化资料的原文片段无效：${ref.image_id}`)
      for (const part of parts) {
        const at = compact.indexOf(part)
        if (at < 0) throw new Error(`病历结构化资料的图片或原文证据不匹配：${ref.image_id}`)
        normalized.push({ image_id: ref.image_id, quote: original.slice(positions[at], positions[at + part.length - 1] + 1) })
      }
    }
    item.evidence = normalized
  }
  // 防止名称中新增原文证据没有的关键疾病限定词；不把字符串校验当作全面医学核验。
  for (const condition of parsed.data.conditions) {
    for (const modifier of ['急性', '慢性', '良性', '恶性', '复发', '早期', '晚期']) {
      if (condition.name.includes(modifier) && !condition.evidence.some(ref => ref.quote.includes(modifier))) throw new Error(`疾病名称的限定词缺少原文证据：${modifier}`)
    }
  }
  for (const resource of [...parsed.data.medical_resources, ...parsed.data.medical_events.flatMap(e => e.related_resources)]) {
    if (resource.type === '医生' && !resource.evidence.some(ref => /医师|医生|大夫|主任|教授|主治|医师签名/.test(ref.quote))) throw new Error('医生身份缺少原文依据')
  }
  for (const event of parsed.data.medical_events) {
    for (const related of event.related_conditions) {
      if (!related.evidence.some(ref => ref.quote.replace(/\s/g, '').includes(related.name.replace(/\s/g, '')))) throw new Error('事件与疾病关联缺少疾病原文依据')
    }
  }
  return parsed.data
}
