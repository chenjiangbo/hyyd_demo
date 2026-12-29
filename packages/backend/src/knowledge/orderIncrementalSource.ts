import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise'

export interface OrderSourceConfig {
  host: string
  port: number
  database: string
  user: string
  password: string
  ssl: boolean
}

export interface IncrementalSourceSnapshot {
  /** Beijing local time, with microseconds; advance only after target verification. */
  cutoff: string
  replayFrom: string
  sourceCount: number
  rows: ReadonlyArray<Record<string, unknown>>
}

const TIME_FORMAT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/

/** Dedicated pool: numeric identifiers and dates must not pass through JS floats or timezone conversion. */
export function createOrderSourcePool(config: OrderSourceConfig): Pool {
  if (!config.host || !config.database || !config.user || !config.password ||
      !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw new Error('订单数据源配置不完整或端口无效')
  }
  return mysql.createPool({
    host: config.host, port: config.port, database: config.database,
    user: config.user, password: config.password,
    dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
    timezone: '+08:00', multipleStatements: false,
    ssl: config.ssl ? { rejectUnauthorized: true } : undefined,
    connectionLimit: 2,
  })
}

/**
 * Read an inclusive replay window from one repeatable-read source snapshot.
 * Caller must persist a verified cutoff separately and deduplicate replayed orders
 * against an authoritative destination; no target writes occur here.
 */
export async function readIncrementalOrderSnapshot(
  pool: Pool,
  verifiedCutoff: string,
  replaySeconds: number,
  pageSize = 1000,
): Promise<IncrementalSourceSnapshot> {
  if (!TIME_FORMAT.test(verifiedCutoff)) throw new Error('已确认同步水位格式错误')
  if (!Number.isSafeInteger(replaySeconds) || replaySeconds < 1) throw new Error('增量回读秒数无效')
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 10000) throw new Error('分页大小无效')
  const connection = await pool.getConnection()
  let transactionStarted = false
  try {
    await connection.query("SET time_zone = '+08:00'")
    await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
    transactionStarted = true
    const [window] = await connection.execute<RowDataPacket[]>(
      "SELECT DATE_FORMAT(NOW(6), '%Y-%m-%d %H:%i:%s.%f') cutoff, DATE_FORMAT(DATE_SUB(?, INTERVAL ? SECOND), '%Y-%m-%d %H:%i:%s.%f') replay_from",
      [verifiedCutoff, replaySeconds],
    )
    const cutoff = window[0]?.cutoff
    const replayFrom = window[0]?.replay_from
    if (typeof cutoff !== 'string' || !TIME_FORMAT.test(cutoff) || typeof replayFrom !== 'string' || !TIME_FORMAT.test(replayFrom) || cutoff < verifiedCutoff) {
      throw new Error('数据源时间窗口无效或水位超前')
    }
    const [missing] = await connection.query<RowDataPacket[]>('SELECT COUNT(*) n FROM HY_FACT_DDCX_NEW WHERE updated_at IS NULL OR DDBH IS NULL OR DDBH = \'\'')
    if (Number(missing[0]?.n) !== 0) throw new Error('订单更新时间或订单号存在缺失，停止同步')
    const [count] = await connection.execute<RowDataPacket[]>(
      'SELECT COUNT(*) n FROM HY_FACT_DDCX_NEW WHERE updated_at >= ? AND updated_at <= ?', [replayFrom, cutoff],
    )
    const sourceCount = Number(count[0]?.n)
    if (!Number.isSafeInteger(sourceCount) || sourceCount < 0) throw new Error('源订单数量无效')
    const rows: Record<string, unknown>[] = []
    const ids = new Set<string>()
    let lastTime: string | null = null
    let lastId: string | null = null
    for (;;) {
      const predicate = lastTime === null ? '' : ' AND (updated_at > ? OR (updated_at = ? AND DDBH > ?))'
      const params: (string | number)[] = [replayFrom, cutoff]
      if (lastTime !== null && lastId !== null) params.push(lastTime, lastTime, lastId)
      params.push(pageSize)
      const [page] = await connection.execute<RowDataPacket[]>(
        "SELECT *, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s.%f') AS __sync_updated_at FROM HY_FACT_DDCX_NEW WHERE updated_at >= ? AND updated_at <= ?" + predicate + ' ORDER BY updated_at, DDBH LIMIT ?', params,
      )
      if (!page.length) break
      for (const row of page) {
        const id = row.DDBH
        const timestamp = row.__sync_updated_at
        if (typeof id !== 'string' || !id || ids.has(id) || typeof timestamp !== 'string' || !TIME_FORMAT.test(timestamp) || timestamp < replayFrom || timestamp > cutoff) {
          throw new Error('增量订单号重复或更新时间无效')
        }
        ids.add(id)
        rows.push(row)
      }
      const final = page[page.length - 1]!
      if (lastTime === final.__sync_updated_at && lastId === final.DDBH) throw new Error('订单分页游标未前进')
      lastTime = final.__sync_updated_at as string
      lastId = final.DDBH as string
      if (rows.length > sourceCount) throw new Error('分页数量超过源订单数量')
    }
    if (rows.length !== sourceCount) throw new Error('增量分页数量与源订单数量不一致')
    await connection.commit()
    transactionStarted = false
    return { cutoff, replayFrom, sourceCount, rows }
  } catch (error) {
    if (transactionStarted) await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}
