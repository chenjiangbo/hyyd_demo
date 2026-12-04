import { Prisma, type PrismaClient } from '@prisma/client'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { formatShanghaiDateTime, parseShanghaiDateTime } from './time/shanghaiTime.js'
import { enqueueHealthAbiOrder } from './services/pinganHealthAbiWorker.js'
import { healthActualHandlerId } from './services/pinganHealthAbiMapping.js'

const id = z.string().trim().min(1).max(120)
const runId = z.string().uuid()
const count = z.number().int().min(0).max(2_147_483_647)
const json = z.record(z.unknown())
const wallTime = z.string().transform((value, ctx) => {
  const date = parseShanghaiDateTime(value)
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ||
      !Number.isFinite(date.getTime()) ||
      formatShanghaiDateTime(date) !== value) {
    ctx.addIssue({ code: 'custom', message: '北京时间无效' })
    return z.NEVER
  }
  return date
})
const scope = z.object({ userId: id, runId })
const runStart = scope.extend({ windowStart: wallTime, windowEnd: wallTime })
const runEnd = scope.extend({
  state: z.enum(['completed', 'partial_failure', 'error', 'paused']),
  orderCount: count, errorCount: count, error: z.string().max(500).optional()
})
const pageBody = scope.extend({
  pageNum: count.min(1), totalPages: count.optional(), totalCount: count.optional(),
  rowCount: count.optional(), error: z.string().max(500).optional(),
  handlerIds: z.array(id).max(100).optional()
})
const orderBody = scope.extend({
  pahOrderNo: id, ordId: id.optional(), sopTaskId: id.optional(),
  lastFeedbackAt: wallTime, listJson: json, detailJson: json.optional(), tasksJson: z.array(json).optional(),
  feedbacks: z.array(z.object({
    segmentId: id, taskId: id, segmentName: z.string().max(200), feedbackId: id, feedbackJson: json
  })).max(500),
  errors: z.array(z.string().max(500)).max(100)
})

class CollectionError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export function registerPinganHealthCollectionRoutes(server: FastifyInstance, prisma: PrismaClient, abiJobsEnabled = false) {
  async function employeeFor(userId: string) {
    const employee = await prisma.employee.findUnique({
      where: { pinganHealthUserId: userId }, select: { id: true, enabled: true }
    })
    if (!employee) throw new CollectionError(403, '当前平安健康险账号未配置到员工表的 pingan_health_user_id')
    if (!employee.enabled) throw new CollectionError(403, '平安健康险账号对应的员工已停用')
    return employee.id
  }

  async function activeRun(input: z.infer<typeof scope>) {
    const employeeId = await employeeFor(input.userId)
    const run = await prisma.pinganHealthCollectionRun.findUnique({
      where: { id: input.runId, userId: input.userId, employeeId, state: 'running' }
    })
    if (!run) throw new CollectionError(404, '平安健康险采集批次未运行或账号不匹配')
    return run
  }

  function route<S extends z.ZodTypeAny>(
    path: string, schema: S, handle: (body: z.output<S>) => Promise<unknown>
  ) {
    server.post(`/api/v1/pingan-health/${path}`, async (request, reply) => {
      const body = schema.safeParse(request.body)
      if (!body.success) return reply.code(400).send({ error: '平安健康险采集参数无效' })
      try {
        return { data: await handle(body.data) }
      } catch (error) {
        if (error instanceof CollectionError) return reply.code(error.status).send({ error: error.message })
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          return reply.code(409).send({ error: '工单或批次已关联到另一个平安健康险账号' })
        }
        request.log.error({ code: error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined },
          '平安健康险采集写入失败')
        return reply.code(500).send({ error: '平安健康险采集写入失败' })
      }
    })
  }

  route('runs/start', runStart, async ({ userId, runId, windowStart, windowEnd }) => {
    const employeeId = await employeeFor(userId)
    if (windowStart >= windowEnd) throw new CollectionError(400, '反馈时间范围无效')
    await prisma.pinganHealthCollectionRun.upsert({
      where: { id: runId, userId, employeeId, state: 'running' },
      create: { id: runId, userId, employeeId, windowStart, windowEnd, startedAt: new Date(), state: 'running' },
      update: {}
    })
    return { id: runId }
  })

  route('runs/finish', runEnd, async ({ runId, userId, ...result }) => {
    const employeeId = await employeeFor(userId)
    await prisma.pinganHealthCollectionRun.updateMany({
      where: { id: runId, userId, employeeId, state: 'running' },
      data: { ...result, completedAt: new Date() }
    })
    return { id: runId }
  })

  route('pages', pageBody, async ({ userId, runId, pageNum, handlerIds, ...result }) => {
    await activeRun({ userId, runId })
    const employees = handlerIds?.length ? await prisma.employee.findMany({
      where: { pinganHealthUserId: { in: handlerIds } },
      select: { pinganHealthUserId: true }
    }) : []
    const data = { ...result, capturedAt: new Date() }
    await prisma.pinganHealthCollectionPage.upsert({
      where: { runId_pageNum: { runId, pageNum } },
      create: { runId, pageNum, ...data },
      update: data
    })
    return { saved: true, matchedHandlerIds: employees.map(employee => employee.pinganHealthUserId) }
  })

  route('orders', orderBody, async (input) => {
    const run = await activeRun(input)
    const { pahOrderNo, lastFeedbackAt, ordId, sopTaskId, feedbacks } = input
    if (lastFeedbackAt < run.windowStart || lastFeedbackAt > run.windowEnd) {
      throw new CollectionError(400, '订单最新反馈时间超出本轮采集范围')
    }
    const handlerId = healthActualHandlerId(input.listJson)
    if (!handlerId) return { saved: false }
    const capturedAt = new Date()
    const data = {
      employeeId: run.employeeId,
      lastRunId: run.id,
      lastSeenAt: capturedAt,
      lastFeedbackAt,
      ordId,
      sopTaskId,
      listJson: input.listJson as Prisma.InputJsonObject,
      detailJson: input.detailJson as Prisma.InputJsonObject | undefined,
      tasksJson: input.tasksJson as Prisma.InputJsonArray | undefined,
      errors: input.errors
    }
    const saved = await prisma.$transaction(async (tx) => {
      const handler = await tx.employee.findUnique({
        where: { pinganHealthUserId: handlerId }, select: { id: true }
      })
      if (!handler) return false
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${pahOrderNo}, 0))`
      const previous = await tx.pinganHealthOrder.findUnique({
        where: { pahOrderNo },
        select: { userId: true, lastFeedbackAt: true, lastRun: { select: { windowEnd: true } } }
      })
      if (previous && previous.userId !== run.userId) {
        throw new CollectionError(409, '工单已关联到另一个平安健康险账号')
      }
      if (previous && (previous.lastFeedbackAt > lastFeedbackAt ||
          (+previous.lastFeedbackAt === +lastFeedbackAt && previous.lastRun.windowEnd > run.windowEnd))) {
        return true
      }
      await tx.pinganHealthOrder.upsert({
        where: { pahOrderNo },
        create: { pahOrderNo, userId: run.userId, firstSeenAt: capturedAt, ...data },
        update: data
      })
      for (const { segmentId, feedbackId, taskId, segmentName, feedbackJson } of feedbacks) {
        const feedback = { taskId, segmentName, capturedAt, feedbackJson: feedbackJson as Prisma.InputJsonObject }
        await tx.pinganHealthOrderFeedback.upsert({
          where: { pahOrderNo_segmentId_feedbackId: { pahOrderNo, segmentId, feedbackId } },
          create: { pahOrderNo, segmentId, feedbackId, ...feedback },
          update: feedback
        })
      }
      if (abiJobsEnabled && !previous) await enqueueHealthAbiOrder(tx, pahOrderNo)
      return true
    })
    return { saved }
  })
}
