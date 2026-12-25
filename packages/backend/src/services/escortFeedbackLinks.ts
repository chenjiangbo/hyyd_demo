import { randomBytes } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'

export interface EscortFeedbackLink {
  sourceOrderNo: string
  huanyuOrderNo: string
  sendYmd: string
  pzrDetailId: string
  pzrId: string
  feedbackType: 'pre_day' | 'same_day'
  serviceDate: string
}

export function isEscortFeedbackLinkCode(value: string): boolean {
  return /^E[0-9A-F]{19}$/.test(value)
}

export async function createEscortFeedbackLink(prisma: PrismaClient, link: EscortFeedbackLink): Promise<string> {
  const code = `E${randomBytes(10).toString('hex').slice(0, 19).toUpperCase()}`
  const rows = await prisma.$queryRawUnsafe<Array<{ link_code: string }>>(`
    UPDATE fact_hy_pz_sms_send_claims SET link_code = $1
    WHERE order_no = $2 AND huanyu_order_no = $3 AND batch_type = $4
      AND send_ymd = $5 AND pzr_detail_id = $6 AND pzr_id = $7 AND service_date = $8
      AND link_code IS NULL
    RETURNING link_code
  `, code, link.sourceOrderNo, link.huanyuOrderNo, link.feedbackType, link.sendYmd, link.pzrDetailId, link.pzrId, link.serviceDate)
  if (!rows[0]) throw new Error('未找到可绑定的陪诊短信发送记录')
  return code
}

export async function findEscortFeedbackLink(prisma: PrismaClient, code: string): Promise<EscortFeedbackLink | null> {
  const rows = await prisma.$queryRawUnsafe<Array<{
    order_no: string; huanyu_order_no: string; send_ymd: string; pzr_detail_id: string; pzr_id: string; batch_type: 'pre_day' | 'same_day'; service_date: string
  }>>(`SELECT order_no, huanyu_order_no, send_ymd, pzr_detail_id, pzr_id, batch_type, service_date
       FROM fact_hy_pz_sms_send_claims WHERE link_code = $1 LIMIT 1`, code)
  const row = rows[0]
  return row ? { sourceOrderNo: row.order_no, huanyuOrderNo: row.huanyu_order_no, sendYmd: row.send_ymd, pzrDetailId: row.pzr_detail_id, pzrId: row.pzr_id, feedbackType: row.batch_type, serviceDate: row.service_date } : null
}
