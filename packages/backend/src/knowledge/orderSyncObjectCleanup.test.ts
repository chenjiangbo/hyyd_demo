import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanupVerifiedImportObject, type ImportObjectRecord } from './orderSyncObjectCleanup.js'

test('百炼尚未确认完成时不删除中转文件', async () => {
  let deleted = false
  const record: ImportObjectRecord = { batchId: 'b1', objectKey: 'order-import/b1.xlsx', status: 'submitted' }
  await assert.rejects(cleanupVerifiedImportObject('b1', {
    load: async () => record,
    transition: async () => { throw new Error('不应推进') },
  }, { deleteObject: async () => { deleted = true } }), /尚未完成核对/)
  assert.equal(deleted, false)
})

test('核对完成后先记录待清理，再删除并记录完成', async () => {
  const steps: string[] = []
  const record: ImportObjectRecord = { batchId: 'b1', objectKey: 'order-import/b1.xlsx', status: 'verified', verification: { dataset: true, knowledgeBase: true } }
  await cleanupVerifiedImportObject('b1', {
    load: async () => record,
    transition: async (_id, from, to) => { steps.push(`${from}:${to}`) },
  }, { deleteObject: async (key) => { steps.push(`delete:${key}`) } })
  assert.deepEqual(steps, ['verified:cleanup_pending', 'delete:order-import/b1.xlsx', 'cleanup_pending:cleaned'])
})

test('删除失败保留待清理状态，不能记录清理成功', async () => {
  const steps: string[] = []
  await assert.rejects(cleanupVerifiedImportObject('b1', {
    load: async () => ({ batchId: 'b1', objectKey: 'order-import/b1.xlsx', status: 'verified', verification: { dataset: true, knowledgeBase: true } }),
    transition: async (_id, from, to) => { steps.push(`${from}:${to}`) },
  }, { deleteObject: async () => { throw new Error('OSS 访问失败') } }), /OSS 访问失败/)
  assert.deepEqual(steps, ['verified:cleanup_pending'])
})
