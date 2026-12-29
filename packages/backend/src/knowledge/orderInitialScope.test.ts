import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isHistoricalOrder, orderCreatedDay } from './orderInitialScope'

test('识别源库已出现的创建时间并按北京时间划分', () => {
  assert.equal(orderCreatedDay('202404130000'), '2024-04-13')
  assert.equal(orderCreatedDay('20261008235959'), '2026-10-08')
  assert.equal(orderCreatedDay('2026-10-08T16:01:00.000Z'), '2026-10-09')
  assert.equal(isHistoricalOrder('20261008235959', '2026-10-09'), true)
  assert.equal(isHistoricalOrder('20261009000000', '2026-10-09'), false)
  assert.throws(() => orderCreatedDay('20260230000000'), /无效/)
  assert.throws(() => orderCreatedDay(''), /无法识别/)
})
