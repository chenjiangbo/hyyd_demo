import assert from 'node:assert/strict'
import { normalizeCandidates, type OrderAiSourceMessage } from './orderAiExtraction.js'

const order = 'HYYD2026120510558852'
const other = 'HYYD2026120510558853'
const allowed = new Map([['escort_records', { code: 'escort_records', label: '陪诊明细' }]])
function check(contentText: string, date: string, orders = [order], evidenceAt = '2026-12-14T06:02:16Z'): string {
  const messages: OrderAiSourceMessage[] = [{ id: 1, sourceRef: '原生消息#1', channel: 'wechat', senderName: null, contentText, occurredAt: new Date(evidenceAt) }]
  const raw = [{ huanyu_order_no: order, field_code: 'escort_records', value: '陪诊', normalized_value: [{ service_date: date, escort_name: '陪诊员', escort_phone: '13800000000' }], evidence: [{ source_id: '原生消息#1' }] }]
  const result = normalizeCandidates(raw, allowed, new Set(orders), messages)
  return (result[0].normalizedValue as Array<{ service_date: string }>)[0].service_date
}
const header = `订单号：${order}\n渠道订单号：COD123456\n就诊人：客户\n医院：医院\n陪诊人：陪诊员\n`
assert.equal(check(`${header}检查日期：2026年12月17日 08:00`, '2026-12-17 08:00:00'), '2026-12-17 08:00:00')
assert.equal(check(`${header}就诊日期：12月15日8：30`, '2026-12-15 08:30:00'), '2026-12-15 08:30:00')
assert.equal(check(`${header}就诊日期：12月15日8：30`, '2025-12-15 08:30:00'), '')
assert.equal(check(`${header}就诊日期：2025年 12月15日8：30`, '2026-12-15 08:30:00'), '')
const notice = '服务项目：全程门诊\n就诊人：客户\n医院：医院\n就诊日期：2026年12月18日 09:00\n陪诊人：陪诊员\n陪诊人电话：13800000000'
assert.equal(check(notice, '2026-12-18 09:00:00'), '2026-12-18 09:00:00')
assert.equal(check(notice, '2026-12-18 00:00:00'), '2026-12-18 09:00:00')
assert.equal(check(`${notice}\n就诊日期：2026年12月18日 15:00`, '2026-12-18 00:00:00'), '2026-12-18 00:00:00')
assert.equal(check(notice, '2026-12-18 09:00:00', [order, other]), '2026-12-18 09:00:00')
assert.equal(check('陪诊人：陪诊员\n您好，周日下午到医院', '2026-12-18 00:00:00'), '')
assert.equal(check(`${header}就诊日期：2026年12月17日`, '2026-12-17 08:00:00'), '2026-12-17 00:00:00')
console.log('陪诊日期证据校验通过')
