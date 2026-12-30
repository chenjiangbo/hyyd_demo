import assert from 'node:assert/strict'
import test from 'node:test'
import Fastify from 'fastify'
import type { PrismaClient } from '@prisma/client'
import { registerPinganHealthCollectionRoutes } from './pinganHealthCollection.js'

test('preserves early orders and skips duplicate uploads from another collector with the same handler', async () => {
  const app = Fastify()
  const runId = '492ebbd7-8189-4453-91c1-d8ae9eadb04b'
  const run = { id: runId, userId: 'LOGIN', employeeId: 1,
    windowStart: new Date('2026-11-10T00:00:00+08:00'), windowEnd: new Date('2026-12-10T00:00:00+08:00') }
  const employee = { findUnique: async ({ where }: { where: { pinganHealthUserId: string } }) =>
    ['LOGIN', 'OTHER_LOGIN', 'ASSIGNED'].includes(where.pinganHealthUserId) ? { id: 1, enabled: true } : null }
  type Order = { userId: string; stage: string; listJson: { actualHandlerId: string }; lastFeedbackAt?: Date }
  const rows = new Map<string, Order>()
  let queued = 0
  const tx = {
    employee, $queryRaw: async () => [], $executeRaw: async () => { queued++; return 1 },
    pinganHealthOrder: {
      findUnique: async ({ where }: { where: { pahOrderNo: string } }) => {
        const row = rows.get(where.pahOrderNo)
        return row && { ...row, lastRun: run }
      },
      upsert: async ({ where, create, update }: { where: { pahOrderNo: string }; create: Order; update: Order }) =>
        rows.set(where.pahOrderNo, rows.has(where.pahOrderNo) ? update : create)
    }
  }
  registerPinganHealthCollectionRoutes(app, {
    employee, pinganHealthCollectionRun: {
      findUnique: async ({ where }: { where: { userId: string } }) => ({ ...run, userId: where.userId })
    },
    $transaction: async (action: (client: typeof tx) => unknown) => action(tx)
  } as unknown as PrismaClient, true)
  const order = async (pahOrderNo: string, stage: string, actualHandlerId: string,
    userId = run.userId, expectedStatus = 200) => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/pingan-health/orders', payload: {
      userId, runId, pahOrderNo, stage,
      ...(stage === 'feedback' ? { lastFeedbackAt: '2026-12-09 16:00:00' } : {}),
      listJson: { actualHandlerId, createdDate: '2026-12-09 15:00:00' }, feedbacks: [], errors: []
    } })
    assert.equal(response.statusCode, expectedStatus, response.body)
    return response.json().data?.saved
  }
  try {
    assert.equal(await order('G1', 'pending', 'UNKNOWN'), false)
    assert.equal(rows.size, 0)
    assert.equal(await order('G1', 'pending', ''), true)
    assert.equal(rows.get('G1')?.lastFeedbackAt, undefined)
    assert.equal(queued, 0)
    const pending = rows.get('G1')
    assert.equal(await order('G1', 'feedback', 'ASSIGNED'), false)
    assert.equal(rows.get('G1'), pending)
    assert.equal(queued, 0)
    assert.equal(await order('G1', 'working', 'ASSIGNED'), true)
    assert.equal(queued, 1)
    const working = rows.get('G1')
    assert.equal(await order('G1', 'feedback', 'ASSIGNED'), false)
    assert.equal(rows.get('G1'), working)
    assert.equal(queued, 1)
    assert.equal(await order('G1', 'working', 'ASSIGNED', 'OTHER_LOGIN'), false)
    assert.equal(await order('G1', 'working', 'LOGIN', 'OTHER_LOGIN', 409), undefined)
    assert.equal(rows.get('G1'), working)
    assert.equal(queued, 1)
    assert.equal(await order('G2', 'feedback', 'ASSIGNED'), true)
    assert.equal(queued, 2)
  } finally {
    await app.close()
  }
})
