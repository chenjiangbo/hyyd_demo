import { chat } from '../llm/gatewayClient.js'

type Field = { label: string; value: string }

/** Search using only the campus and address, never patient information. */
export async function researchRegistrationHospital(fields: Field[], search: typeof chat = chat): Promise<{ name: string; checkedAt: string } | null> {
  const value = (labels: string[]) => fields.find(f => labels.includes(f.label.trim()))?.value?.trim() ?? ''
  const hospital = value(['就诊医院', '医院', '医疗机构'])
  const address = value(['就诊地点', '医院地址', '就诊地址', '地址'])
  if (!hospital || /医院|卫生院|诊所|医疗中心/.test(hospital) || !address) return null
  // A road and street number are required; a campus name alone is not unique.
  const street = address.match(/[^\s，,；;]{2,30}?(?:路|街|大道|道)\s*\d+\s*号/)
  if (!street) return null
  const location = street[0].replace(/\s/g, '')
  const result = await search([
    { role: 'system', content: '联网查询院区和地址所属的实际就诊医院。仅当搜索结果明确且没有冲突时返回JSON：{"hospital":"医院名称"}；无法确认时返回{"hospital":null}。医院名称不带括号和院区后缀，不要猜测。' },
    { role: 'user', content: JSON.stringify({ campus: hospital, address: location }) }
  ], { enableSearch: true, timeoutMs: 25000, maxTokens: 400, temperature: 0 })
  let name = ''
  try {
    const raw = result.content.match(/\{[\s\S]*\}/)?.[0]
    const parsed = raw ? JSON.parse(raw) as { hospital?: unknown } : null
    name = typeof parsed?.hospital === 'string' ? parsed.hospital.trim().replace(/[（(][^()（）]*院区[^()（）]*[）)]\s*$/, '').trim() : ''
  } catch { return null }
  if (!name || !/医院|卫生院|医疗中心/.test(name)) return null
  return { name, checkedAt: new Date().toISOString() }
}
