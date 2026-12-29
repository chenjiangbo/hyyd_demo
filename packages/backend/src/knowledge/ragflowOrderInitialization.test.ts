import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initializeRagflowOrders, type InitialEntry, type InitializationStore, type InitializationTarget } from './ragflowOrderInitialization'
const item = { orderId: 'A', fingerprint: 'sha', content: '病情资料', metadata: {} }
function fixture(entry: InitialEntry, existing: string[] = []) {
 const events: string[] = []
 const store: InitializationStore = { acquire: async () => true, release: async () => { events.push('release') }, entries: async () => [entry], save: async (_id, state, doc) => { events.push(`${state}:${doc}`) }, markComplete: async () => { events.push('complete') } }
 const target: InitializationTarget = { findByOrderId: async () => existing.map(id => ({ id })), upload: async () => { events.push('upload'); return 'doc' }, verifySource: async () => { events.push('source') }, setMetadata: async () => { events.push('metadata') }, ensureParsed: async () => { events.push('parse') }, verifyIndexed: async () => { events.push('index') } }
 return { store, target, events }
}
test('上传前记录意图，完成核验后才标记完成', async () => {
 const x = fixture({ order: item, state: 'pending', documentId: null }); await initializeRagflowOrders(x.store, x.target)
 assert.deepEqual(x.events, ['uploading:null','upload','source','uploaded:doc','metadata','parsing:doc','parse','index','verified:doc','complete','release'])
})
test('上传后网络中断恢复时检查已存在文档，不重复上传', async () => {
 const x = fixture({ order: item, state: 'uploading', documentId: null }, ['doc']); await initializeRagflowOrders(x.store, x.target)
 assert.equal(x.events.includes('upload'), false); assert.equal(x.events.filter(x => x === 'source').length, 2)
})
test('目标有重复订单时立即停止，不标记成功', async () => {
 const x = fixture({ order: item, state: 'pending', documentId: null }, ['one','two']); await assert.rejects(initializeRagflowOrders(x.store, x.target), /重复/); assert.deepEqual(x.events, ['release'])
})
test('核验失败不能标记成功', async () => {
 const x = fixture({ order: item, state: 'pending', documentId: null }); x.target.verifyIndexed = async () => { throw Error('索引未完成') }
 await assert.rejects(initializeRagflowOrders(x.store, x.target), /索引未完成/); assert.equal(x.events.includes('complete'), false); assert.equal(x.events.at(-1), 'release')
})
