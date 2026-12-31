import assert from 'node:assert/strict'
import test from 'node:test'
import type { PrismaClient } from '@prisma/client'
import Fastify from 'fastify'
import { registerAiaCollectionRoutes } from './aiaCollection.js'
import { isEmployeeAuthExemptPath } from './employeeRequestAuth.js'

test('友邦只写入已绑定员工的有效批次和匹配的任务快照', async t => {
  const runId = '35f13ec0-c1c2-49d4-9c2e-7118f66d5023'
  let running = false
  let upsertCount = 0
  let enqueued = 0
  const run = {
    upsert: async () => { running = true; return { employeeId: 1, userId: 'collector', state: 'running' } },
    updateMany: async (args: { where: { id?: string } }) => {
      if (args.where.id !== runId || !running) return { count: 0 }
      running = false
      return { count: 1 }
    },
    findFirst: async () => null
  }
  const tx = {
    aiaCollectionRun: run,
    $queryRaw: async (_query: TemplateStringsArray, id: string, employeeId: number, userId: string) => {
      assert.equal(id, runId)
      assert.equal(employeeId, 1)
      assert.equal(userId, 'collector')
      return running ? [{ startedAt: '2026-12-30 10:00:00' }] : []
    },
    $executeRaw: async (query: TemplateStringsArray, taskNo: string, caseNo: string, status: string) => {
      assert.equal(taskNo, 'PT001')
      if (query.join('').includes('INSERT INTO aia_abi_jobs')) {
        assert.equal(upsertCount, 1)
        enqueued++
        return 1
      }
      assert.equal(caseNo, 'SIC001')
      assert.equal(status, '12')
      upsertCount++
      return upsertCount === 1 ? 1 : 0
    }
  }
  const prisma = {
    employee: { findUnique: async ({ where }: { where: { aiaUserId: string } }) =>
      where.aiaUserId === 'collector' ? { id: 1, enabled: 1 } : null },
    aiaCollectionRun: run,
    $transaction: (fn: (client: typeof tx) => unknown) => fn(tx)
  } as unknown as PrismaClient
  const app = Fastify()
  t.after(() => app.close())
  registerAiaCollectionRoutes(app, prisma, true)
  const post = (path: string, body: object = {}) => app.inject({ method: 'POST', url: `/api/v1/aia/${path}`,
    payload: { runId, userId: 'collector', ...body } })
  const listJson = { taskNo: 'PT001', caseNo: 'SIC001', status: '01' }
  const detailJson = { ...listJson, status: '12' }

  assert.equal(isEmployeeAuthExemptPath('/api/v1/aia/orders'), true)
  assert.equal(isEmployeeAuthExemptPath('/api/v1/aia/unrelated'), false)
  assert.equal((await post('runs/start', { userId: 'unknown' })).statusCode, 403)
  assert.equal((await post('orders', { listJson, detailJson })).statusCode, 409)
  assert.equal((await post('runs/start')).statusCode, 200)
  assert.equal((await post('orders', { listJson, detailJson: { ...detailJson, status: '11' } })).statusCode, 400)
  assert.equal((await post('orders', { listJson, detailJson: { ...detailJson, caseNo: 'SIC002' } })).statusCode, 400)
  assert.deepEqual((await post('orders', { listJson, detailJson })).json(), { data: { saved: true } })
  assert.deepEqual((await post('orders', { listJson, detailJson })).json(), { data: { saved: true } })
  assert.equal((await post('runs/finish', { state: 'completed', orderCount: 1, errorCount: 0 })).statusCode, 200)
  assert.equal((await post('orders', { listJson, detailJson })).statusCode, 409)
  assert.equal(upsertCount, 2)
  assert.equal(enqueued, 1)
})
