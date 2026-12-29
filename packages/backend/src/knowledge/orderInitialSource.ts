import type { Pool, RowDataPacket } from 'mysql2/promise'
import { isHistoricalOrder } from './orderInitialScope'

export type InitialSourceSnapshot = {
  cutoffDay: string
  sourceCount: number
  historicalCount: number
  recentCount: number
  orders: ReadonlyArray<Record<string, unknown>>
}

/** Count and page the complete source under one repeatable-read snapshot. */
export async function readInitialOrderSnapshot(pool: Pool, cutoffDay: string, pageSize = 500): Promise<InitialSourceSnapshot> {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 10000) throw new Error('初始化分页大小无效')
  // Validate the fixed boundary before beginning the transaction.
  isHistoricalOrder('20000101000000', cutoffDay)
  const c = await pool.getConnection()
  let transaction = false
  try {
    await c.query("SET time_zone = '+08:00'")
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
    transaction = true
    const [counts] = await c.query<RowDataPacket[]>('SELECT COUNT(*) AS total, COUNT(DISTINCT DDBH) AS unique_ids FROM HY_FACT_DDCX_NEW')
    const sourceCount = Number(counts[0]?.total)
    if (!Number.isSafeInteger(sourceCount) || sourceCount < 0 || Number(counts[0]?.unique_ids) !== sourceCount) throw new Error('源订单数量无效或订单号缺失、重复')
    const orders: Record<string, unknown>[] = []
    let seen = 0, last: string | null = null
    for (;;) {
      const [rows]: [RowDataPacket[], unknown] = await c.execute<RowDataPacket[]>(
        `SELECT * FROM HY_FACT_DDCX_NEW${last === null ? '' : ' WHERE DDBH > ?'} ORDER BY DDBH LIMIT ?`,
        last === null ? [pageSize] : [last, pageSize],
      )
      if (!rows.length) break
      for (const row of rows) {
        if (typeof row.DDBH !== 'string' || !row.DDBH.trim()) throw new Error('源订单号缺失')
        if (isHistoricalOrder(row.xtsj_, cutoffDay)) orders.push(row)
      }
      seen += rows.length
      const next: unknown = rows[rows.length - 1]!.DDBH
      if (typeof next !== 'string' || next === last) throw new Error('源订单分页游标未前进')
      last = next
      if (seen > sourceCount) throw new Error('源订单分页数量超出总数')
    }
    if (seen !== sourceCount) throw new Error('源订单分页数量与总数不一致')
    await c.commit(); transaction = false
    return { cutoffDay, sourceCount, historicalCount: orders.length, recentCount: seen - orders.length, orders }
  } catch (error) {
    if (transaction) await c.rollback()
    throw error
  } finally { c.release() }
}
