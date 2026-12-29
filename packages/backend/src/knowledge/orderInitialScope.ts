/** Determine scope from a fixed Beijing calendar date. Unparseable source dates must be resolved explicitly. */
export function orderCreatedDay(value: unknown): string {
  if (typeof value !== 'string') throw new Error('订单创建时间缺失')
  const text = value.trim()
  let year: number, month: number, day: number
  const compact = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?$/.exec(text)
  if (compact) {
    year = Number(compact[1]); month = Number(compact[2]); day = Number(compact[3])
    if (Number(compact[4]) > 23 || Number(compact[5]) > 59 || Number(compact[6] ?? 0) > 59) throw new Error('订单创建时间无效')
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    const source = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(text)!
    const check = new Date(Date.UTC(Number(source[1]), Number(source[2]) - 1, Number(source[3])))
    if (check.getUTCFullYear() !== Number(source[1]) || check.getUTCMonth() !== Number(source[2]) - 1 || check.getUTCDate() !== Number(source[3]) || Number(source[4]) > 23 || Number(source[5]) > 59 || Number(source[6]) > 59) throw new Error('订单创建时间无效')
    const date = new Date(text)
    if (!Number.isFinite(date.getTime())) throw new Error('订单创建时间无效')
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date)
    year = Number(parts.find(p => p.type === 'year')?.value); month = Number(parts.find(p => p.type === 'month')?.value); day = Number(parts.find(p => p.type === 'day')?.value)
  } else throw new Error('订单创建时间格式无法识别')
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new Error('订单创建日期无效')
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** Cutoff is exclusive: orders created on cutoff day belong to the later import. */
export function isHistoricalOrder(createdAt: unknown, cutoffDay: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cutoffDay) || orderCreatedDay(cutoffDay.replaceAll('-', '') + '0000') !== cutoffDay) throw new Error('历史订单截止日期无效')
  return orderCreatedDay(createdAt) < cutoffDay
}
