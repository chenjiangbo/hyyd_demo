import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Prisma, PrismaClient } from '@prisma/client'
import Fastify from 'fastify'
import { isEmployeeAuthExemptPath } from './employeeRequestAuth.js'
import { registerXinhuaCollectionRoutes } from './xinhuaCollection.js'

test('新华入库校验采集账号，保存北京时间并拒绝旧快照覆盖完成订单', async t => {
  let stored: Prisma.XinhuaOrderUncheckedCreateInput | undefined
  const tx = {
    $queryRaw: async () => [{ locked: 1 }],
    xinhuaOrder: {
      findUnique: async () => stored,
      upsert: async (args: { create: Prisma.XinhuaOrderUncheckedCreateInput; update: typeof stored }) => {
        stored = stored ? { ...stored, ...args.update } : args.create
      }
    }
  }
  const prisma = {
    employee: {
      findUnique: async ({ where }: { where: { xinhuaUserId: string } }) => {
        if (where.xinhuaUserId === 'disabled') return { id: 23, enabled: 0 }
        return where.xinhuaUserId === 'collector' ? { id: 22, enabled: 1 } : null
      }
    },
    $transaction: async (fn: (client: typeof tx) => Promise<void>) => fn(tx)
  } as unknown as PrismaClient
  const server = Fastify()
  t.after(() => server.close())
  server.addHook('preHandler', async (request, reply) => {
    if (!isEmployeeAuthExemptPath(request.url)) return reply.code(401).send()
  })
  registerXinhuaCollectionRoutes(server, prisma)
  const submit = (path: string, payload: object) =>
    server.inject({ method: 'POST', url: '/api/v1/xinhua/' + path, payload })

  assert.equal((await submit('identify', { userId: 'unknown' })).statusCode, 403)
  assert.equal((await submit('identify', { userId: 'disabled' })).statusCode, 403)
  assert.deepEqual((await submit('identify', { userId: 'collector' })).json(), { data: { matched: true } })

  const orderNo = 'XH-01'
  const snapshot = (status: 3 | 5, collectedAt: string) => ({
    userId: 'collector', orderNo, intentBusiState: status, collectedAt,
    listJson: { orderNo, intentBusiState: status },
    detailJson: { orderIntent: { orderNo, intentBusiState: status }, formData: [] },
    operationLogs: [{ actionType: 'change_business_state' }],
    appointmentOperator: { name: '预约员', loginName: 'booking', operatedAt: '2026-12-08 08:01:00' },
    completionOperator: status === 5
      ? { name: '完成人', loginName: 'completion', operatedAt: '2026-12-08 09:01:00' }
      : null
  })
  const appointment = snapshot(3, '2026-12-08T00:02:03.123Z')
  assert.equal((await submit('orders', { ...appointment, listJson: { orderNo, intentBusiState: 1 } })).statusCode, 400)
  assert.deepEqual((await submit('orders', appointment)).json(), { data: { saved: true } })
  const completion = snapshot(5, '2026-12-08T01:02:03.456Z')
  assert.deepEqual((await submit('orders', completion)).json(), { data: { saved: true } })
  assert.deepEqual((await submit('orders', appointment)).json(), { data: { saved: true } })
  assert.equal(stored?.collectorEmployeeId, 22)
  assert.equal(stored?.collectorXinhuaUserId, 'collector')
  assert.equal(stored?.intentBusiState, 5)
  assert.equal(stored?.appointmentOperatorLoginName, 'booking')
  assert.equal(stored?.completionOperatorLoginName, 'completion')
  assert.equal((stored?.appointmentOperatedAt as Date).toISOString(), '2026-12-08T08:01:00.000Z')
  assert.equal((stored?.completionOperatedAt as Date).toISOString(), '2026-12-08T09:01:00.000Z')
  assert.equal((stored?.firstSeenAt as Date).toISOString(), '2026-12-08T08:02:03.123Z')
  assert.equal((stored?.lastSeenAt as Date).toISOString(), '2026-12-08T09:02:03.456Z')
})
