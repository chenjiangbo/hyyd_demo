import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Pool } from 'mysql2/promise'
import { readIncrementalOrderSnapshot } from './orderIncrementalSource.js'

function source(pages: Array<Array<Record<string, unknown>>>, count: number, missing = 0) {
  const calls: Array<{ sql: string; params?: unknown[] }> = []
  let committed = false
  let rolledBack = false
  let released = false
  const connection = {
    async query(sql: string) {
      calls.push({ sql })
      return sql.startsWith('SELECT COUNT(*)') ? [[{ n: missing }]] : [[]]
    },
    async execute(sql: string, params: unknown[]) {
      calls.push({ sql, params })
      if (sql.startsWith('SELECT DATE_FORMAT')) return [[{ cutoff: '2026-11-28 12:00:00.000000', replay_from: '2026-11-27 11:55:00.000000' }]]
      if (sql.startsWith('SELECT COUNT')) return [[{ n: count }]]
      return [pages.shift() ?? []]
    },
    async commit() { committed = true },
    async rollback() { rolledBack = true },
    release() { released = true },
  }
  return { pool: { getConnection: async () => connection } as unknown as Pool, calls, status: () => ({ committed, rolledBack, released }) }
}

test('同一更新时间的多页订单不丢失，并以源计数校验', async () => {
  const time = '2026-11-28 10:00:00.000000'
  const db = source([[{ DDBH: 'A', __sync_updated_at: time }], [{ DDBH: 'B', __sync_updated_at: time }]], 2)
  const result = await readIncrementalOrderSnapshot(db.pool, '2026-11-27 12:00:00.000000', 300, 1)
  assert.deepEqual(result.rows.map((row) => row.DDBH), ['A', 'B'])
  assert.equal(result.sourceCount, 2)
  const pages = db.calls.filter((call) => call.sql.startsWith('SELECT *'))
  assert.deepEqual(pages[1]?.params, ['2026-11-27 11:55:00.000000', '2026-11-28 12:00:00.000000', time, time, 'A', 1])
  assert.deepEqual(db.status(), { committed: true, rolledBack: false, released: true })
})

test('源字段缺失和分页漏数均停止，回滚只读快照', async () => {
  const missing = source([], 0, 1)
  await assert.rejects(readIncrementalOrderSnapshot(missing.pool, '2026-11-27 12:00:00.000000', 300), /存在缺失/)
  assert.deepEqual(missing.status(), { committed: false, rolledBack: true, released: true })
  const incomplete = source([], 2)
  await assert.rejects(readIncrementalOrderSnapshot(incomplete.pool, '2026-11-27 12:00:00.000000', 300), /数量不一致/)
  assert.deepEqual(incomplete.status(), { committed: false, rolledBack: true, released: true })
})

test('重复订单号不进入同步结果', async () => {
  const row = { DDBH: 'A', __sync_updated_at: '2026-11-28 10:00:00.000000' }
  const db = source([[row], [row]], 2)
  await assert.rejects(readIncrementalOrderSnapshot(db.pool, '2026-11-27 12:00:00.000000', 300, 1), /订单号重复/)
})
