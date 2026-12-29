import type { Pool, RowDataPacket } from 'mysql2/promise'

export interface OrderSyncReadiness {
  total: number
  uniqueOrderIds: number
  missingOrderIds: number
  missingUpdatedAt: number
  futureUpdatedAt: number
}

/** Read-only preflight. A clean result is necessary but does not prove every writer maintains updated_at. */
export async function checkOrderSyncReadiness(pool: Pool): Promise<OrderSyncReadiness> {
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT COUNT(*) total, COUNT(DISTINCT DDBH) uniqueOrderIds, SUM(DDBH IS NULL OR TRIM(DDBH) = '') missingOrderIds, SUM(updated_at IS NULL) missingUpdatedAt, SUM(updated_at > NOW()) futureUpdatedAt FROM HY_FACT_DDCX_NEW",
  )
  const row = rows[0]
  if (!row) throw new Error('无法获取订单同步检查结果')
  const fields = ['total', 'uniqueOrderIds', 'missingOrderIds', 'missingUpdatedAt', 'futureUpdatedAt'] as const
  const result = {} as OrderSyncReadiness
  for (const key of fields) {
    const value = row[key] === null && key !== 'total' && key !== 'uniqueOrderIds' ? 0 : Number(row[key])
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`订单同步检查结果无效：${key}`)
    result[key] = value
  }
  return result
}

export function assertOrderSyncReady(result: OrderSyncReadiness): void {
  if (result.missingOrderIds || result.uniqueOrderIds !== result.total) throw new Error('订单号缺失或重复，不能开始订单同步')
  if (result.missingUpdatedAt) throw new Error(`存在 ${result.missingUpdatedAt} 条订单缺少更新时间，不能开始订单同步`)
  if (result.futureUpdatedAt) throw new Error(`存在 ${result.futureUpdatedAt} 条订单更新时间晚于数据源当前时间，不能开始订单同步`)
}
