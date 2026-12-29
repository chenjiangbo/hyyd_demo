import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dueShanghaiDay, synchronizeRagflowOrders, type SyncDependencies } from './ragflowOrderSync'

test('北京时间凌晨两点之后允许当天任务', () => {
  assert.equal(dueShanghaiDay(new Date('2026-12-04T17:59:59Z')), null)
  assert.equal(dueShanghaiDay(new Date('2026-12-04T18:00:00Z')), '2026-12-05')
})
test('只更新变化的订单，全部核对后推进水位', async () => {
  const calls: string[] = []
  const deps: SyncDependencies = {
    acquire: async () => true, release: async () => { calls.push('release') }, verifiedCutoff: async () => '2026-01-01',
    readSnapshot: async () => ({ cutoff: '2026-01-02', sourceCount: 2, orders: [{ id: 'A', fingerprint: 'same', content: 'a' }, { id: 'B', fingerprint: 'new', content: 'b' }] }),
    findDocument: async id => id === 'A' ? { id: 'doc', fingerprint: 'same' } : null,
    upsertAndVerify: async order => { calls.push(order.id) }, commitCutoff: async () => { calls.push('commit') },
  }
  assert.equal((await synchronizeRagflowOrders(deps)).changed, 1)
  assert.deepEqual(calls, ['B', 'commit', 'release'])
})
test('目标写入失败不得推进水位', async () => {
  let committed = false, released = false
  const deps: SyncDependencies = { acquire: async () => true, release: async () => { released = true }, verifiedCutoff: async () => '1', readSnapshot: async () => ({ cutoff: '2', sourceCount: 1, orders: [{ id: 'A', fingerprint: 'x', content: 'x' }] }), findDocument: async () => null, upsertAndVerify: async () => { throw new Error('写入失败') }, commitCutoff: async () => { committed = true } }
  await assert.rejects(synchronizeRagflowOrders(deps), /写入失败/)
  assert.equal(committed, false); assert.equal(released, true)
})
test('增量快照有重复订单时，在任何目标写入前报错', async () => {
  let touched = false
  const order = { id: 'A', fingerprint: 'x', content: 'a' }
  const deps: SyncDependencies = { acquire: async () => true, release: async () => {}, verifiedCutoff: async () => '1', readSnapshot: async () => ({ cutoff: '2', sourceCount: 2, orders: [order, order] }), findDocument: async () => { touched = true; return null }, upsertAndVerify: async () => { touched = true }, commitCutoff: async () => { touched = true } }
  await assert.rejects(synchronizeRagflowOrders(deps), /重复订单|订单号或内容指纹无效/)
  assert.equal(touched, false)
})
