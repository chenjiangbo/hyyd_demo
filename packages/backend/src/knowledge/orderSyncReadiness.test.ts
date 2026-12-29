import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Pool } from 'mysql2/promise'
import { assertOrderSyncReady, checkOrderSyncReadiness } from './orderSyncReadiness'

test('核对源订单数量、唯一性及更新时间', async () => {
  const pool = { query: async () => [[{ total: 10, uniqueOrderIds: 10, missingOrderIds: '0', missingUpdatedAt: '0', futureUpdatedAt: '0' }]] } as unknown as Pool
  const result = await checkOrderSyncReadiness(pool)
  assert.doesNotThrow(() => assertOrderSyncReady(result))
  assert.throws(() => assertOrderSyncReady({ ...result, missingUpdatedAt: 1 }), /缺少更新时间/)
  assert.throws(() => assertOrderSyncReady({ ...result, uniqueOrderIds: 9 }), /缺失或重复/)
  assert.throws(() => assertOrderSyncReady({ ...result, futureUpdatedAt: 1 }), /晚于/)
})
