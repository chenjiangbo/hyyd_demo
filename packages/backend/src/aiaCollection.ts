import { Prisma, type PrismaClient } from '@prisma/client'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { formatShanghaiDateTime } from './time/shanghaiTime.js'
import { enqueueAiaAbiOrder } from './services/aiaAbiWorker.js'

const context = z.object({
  userId: z.string().regex(/^[a-z\d][a-z\d._@-]{0,119}$/i),
  runId: z.string().uuid()
})
const snapshot = z.object({
  taskNo: z.string().regex(/^PT[0-9]{1,118}$/),
  caseNo: z.string().trim().min(1).max(120),
  status: z.enum(['01', '05', '12'])
}).passthrough()
const order = context.extend({ listJson: snapshot, detailJson: snapshot }).refine(({ listJson, detailJson }) =>
  listJson.taskNo === detailJson.taskNo && listJson.caseNo === detailJson.caseNo)
const finish = context.extend({
  state: z.enum(['completed', 'partial_failure', 'error', 'paused']),
  orderCount: z.number().int().nonnegative().max(2_147_483_647),
  errorCount: z.number().int().nonnegative().max(2_147_483_647)
})

function shanghaiNow(): Date {
  const now = new Date()
  // Prisma encodes Date values in UTC; these columns store the Shanghai wall clock.
  return new Date(formatShanghaiDateTime(now).replace(' ', 'T') + now.toISOString().slice(19))
}

class CollectionError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export function registerAiaCollectionRoutes(server: FastifyInstance, prisma: PrismaClient, abiJobsEnabled = false) {
  function route<S extends z.ZodTypeAny>(
    path: string, schema: S, handle: (body: z.output<S>, employeeId: number) => Promise<unknown>
  ) {
    server.post(`/api/v1/aia/${path}`, async (request, reply) => {
      const input = schema.safeParse(request.body)
      if (!input.success) return reply.code(400).send({ error: '友邦采集参数无效' })
      try {
        const employee = await prisma.employee.findUnique({
          where: { aiaUserId: input.data.userId }, select: { id: true, enabled: true }
        })
        if (!employee?.enabled) return reply.code(403).send({ error: '友邦账号未绑定到启用的员工，请检查 employees.aia_user_id' })
        return { data: await handle(input.data, employee.id) }
      } catch (error) {
        if (error instanceof CollectionError) return reply.code(error.status).send({ error: error.message })
        request.log.error({ code: error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined }, '友邦采集写入失败')
        return reply.code(500).send({ error: '友邦采集写入失败' })
      }
    })
  }

  route('runs/start', context, async ({ runId, userId }, employeeId) => {
    const now = shanghaiNow()
    const run = await prisma.$transaction(async tx => {
      await tx.aiaCollectionRun.updateMany({
        where: { employeeId, state: 'running', startedAt: { lt: new Date(now.getTime() - 3_600_000) } },
        data: { state: 'error', finishedAt: now, errorCount: { increment: 1 } }
      })
      return tx.aiaCollectionRun.upsert({
        where: { id: runId }, update: {}, create: { id: runId, employeeId, userId, startedAt: now, state: 'running' }
      })
    })
    if (run.employeeId !== employeeId || run.userId !== userId || run.state !== 'running') {
      throw new CollectionError(409, '友邦采集批次已结束或账号不匹配')
    }
    return { started: true }
  })

  route('runs/finish', finish, async ({ runId, userId, state, orderCount, errorCount }, employeeId) => {
    const result = await prisma.aiaCollectionRun.updateMany({
      where: { id: runId, employeeId, userId, state: 'running' },
      data: { state, orderCount, errorCount, finishedAt: shanghaiNow() }
    })
    if (!result.count) {
      const previous = await prisma.aiaCollectionRun.findFirst({ where: { id: runId, employeeId, userId, state, orderCount, errorCount } })
      if (!previous) throw new CollectionError(409, '友邦采集批次已结束或账号不匹配')
    }
    return { finished: true }
  })

  route('orders', order, async ({ runId, userId, listJson, detailJson }, employeeId) => {
    const { taskNo, caseNo, status } = detailJson
    await prisma.$transaction(async tx => {
      const [run] = await tx.$queryRaw<Array<{ startedAt: string }>>`
        SELECT started_at::text AS "startedAt" FROM aia_collection_runs
        WHERE id = ${runId}::uuid AND employee_id = ${employeeId} AND user_id = ${userId} AND state = 'running'
        FOR SHARE`
      if (!run) throw new CollectionError(409, '友邦采集批次已结束或账号不匹配')
      const written = await tx.$executeRaw`
        INSERT INTO aia_orders (task_no, case_no, status, last_run_id, list_json, detail_json, first_seen_at, last_seen_at)
        VALUES (${taskNo}, ${caseNo}, ${status}, ${runId}::uuid, ${JSON.stringify(listJson)}::jsonb,
                ${JSON.stringify(detailJson)}::jsonb, ${run.startedAt}::timestamp, ${run.startedAt}::timestamp)
        ON CONFLICT (task_no) DO UPDATE SET case_no = EXCLUDED.case_no, status = EXCLUDED.status,
          last_run_id = EXCLUDED.last_run_id, list_json = EXCLUDED.list_json, detail_json = EXCLUDED.detail_json,
          last_seen_at = EXCLUDED.last_seen_at
        WHERE "aia_orders"."last_seen_at" < EXCLUDED."last_seen_at"`
      if (written && abiJobsEnabled) await enqueueAiaAbiOrder(tx, taskNo)
    })
    return { saved: true }
  })
}
