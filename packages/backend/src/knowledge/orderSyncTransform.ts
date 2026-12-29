/** Field rules are supplied by the reviewed dataset schema, not inferred from data. */
export type OrderFieldRule = {
  source: string
  target: string
  type: 'string' | 'number'
  mapping?: Readonly<Record<string, string>>
}

export type OrderTransformIssue = { field: string; reason: 'unmapped' }

export function normalizeOrderText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
}

function canonicalDecimal(value: string): string {
  const negative = value.startsWith('-')
  const [integer, fraction = ''] = (negative ? value.slice(1) : value).split('.')
  const whole = integer!.replace(/^0+(?=\d)/, '')
  const decimal = fraction.replace(/0+$/, '')
  const magnitude = whole + (decimal ? `.${decimal}` : '')
  return negative && magnitude !== '0' ? `-${magnitude}` : magnitude
}

/**
 * Transform every configured field. Unknown codes stay unchanged and are reported.
 * A missing source property is an error, including when all values would be null.
 */
export function transformOrder(
  source: Readonly<Record<string, unknown>>,
  rules: readonly OrderFieldRule[],
): { row: Record<string, string | number | null>; issues: OrderTransformIssue[] } {
  if (!rules.length) throw new Error('订单同步字段配置为空')
  const row: Record<string, string | number | null> = Object.create(null)
  const issues: OrderTransformIssue[] = []
  const sources = new Set<string>()
  for (const rule of rules) {
    if (!rule.source || !/^[A-Za-z][A-Za-z0-9_]*$/.test(rule.target) || sources.has(rule.source) || Object.hasOwn(row, rule.target)) {
      throw new Error(`订单同步字段配置无效或重复：${rule.source}`)
    }
    sources.add(rule.source)
    if (!Object.hasOwn(source, rule.source)) throw new Error(`订单源字段缺失：${rule.source}`)
    const value = source[rule.source]
    if (value === null || value === '') { row[rule.target] = null; continue }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
      throw new Error(`订单字段类型不支持：${rule.source}`)
    }
    const raw = String(value)
    if (rule.type === 'number') {
      if (rule.mapping || !/^-?\d+(?:\.\d+)?$/.test(raw)) throw new Error(`订单数值字段格式无效：${rule.source}`)
      const number = Number(raw)
      if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number)) ||
          !/^-?\d+(?:\.\d+)?$/.test(String(number)) || canonicalDecimal(raw) !== canonicalDecimal(String(number))) {
        throw new Error(`订单数值字段超出安全精度：${rule.source}`)
      }
      row[rule.target] = number
      continue
    }
    let result = raw
    if (rule.mapping) {
      if (Object.hasOwn(rule.mapping, raw)) result = rule.mapping[raw]!
      else issues.push({ field: rule.source, reason: 'unmapped' })
    }
    row[rule.target] = normalizeOrderText(result)
  }
  return { row, issues }
}
