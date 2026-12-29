import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Pool } from 'mysql2/promise'
import { readInitialOrderSnapshot } from './orderInitialSource'
function source(pages: unknown[][], total: number) {
 let i = 0, rolledBack = false, committed = false
 const connection = { query: async (sql: string) => sql.startsWith('SELECT COUNT') ? [[{ total, unique_ids: total }]] : [[]], execute: async () => [pages[i++] ?? []], commit: async () => { committed = true }, rollback: async () => { rolledBack = true }, release: () => {} }
 return { pool: { getConnection: async () => connection } as unknown as Pool, state: () => ({ rolledBack, committed }) }
}
test('完整分页后区分历史及近期，日期异常时不静默丢弃', async () => {
 const db = source([[{ DDBH: 'A', xtsj_: '202404130000' }], [{ DDBH: 'B', xtsj_: '20261009000000' }]], 2)
 const result = await readInitialOrderSnapshot(db.pool, '2026-10-09', 1)
 assert.equal(result.sourceCount, 2); assert.equal(result.historicalCount, 1); assert.equal(result.recentCount, 1); assert.equal(db.state().committed, true)
 const bad = source([[{ DDBH: 'A', xtsj_: '' }]], 1)
 await assert.rejects(readInitialOrderSnapshot(bad.pool, '2026-10-09'), /创建时间/); assert.equal(bad.state().rolledBack, true)
})
test('分页遗漏不能报告初始化清单完整', async () => {
 const db = source([[{ DDBH: 'A', xtsj_: '20240101000000' }]], 2)
 await assert.rejects(readInitialOrderSnapshot(db.pool, '2026-10-09'), /分页数量/); assert.equal(db.state().rolledBack, true)
})
