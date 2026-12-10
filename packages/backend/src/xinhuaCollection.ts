import { Prisma, type PrismaClient } from '@prisma/client'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { formatShanghaiDateTime, parseShanghaiDateTime } from './time/shanghaiTime.js'

const id = z.string().trim().min(1).max(120)
const json = z.record(z.unknown())
const account = z.object({ userId: id })
const operator = z.object({
  name: z.string().max(500).nullable(),
  loginName: z.string().max(500).nullable(),
  operatedAt: z.string().refine(value => {
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return false
    const date = parseShanghaiDateTime(value)
    return Number.isFinite(date.getTime()) && formatShanghaiDateTime(date) === value
  }).nullable()
}).nullable()
const order = account.extend({
  orderNo: id,
  intentBusiState: z.union([z.literal(3), z.literal(5)]),
  appointmentOperator: operator,
  completionOperator: operator,
  listJson: json,
  detailJson: z.object({ orderIntent: json }).passthrough(),
  operationLogs: z.array(json),
  collectedAt: z.string().datetime()
}).superRefine((row, ctx) => {
  const detail = row.detailJson.orderIntent
  if (row.listJson.orderNo !== row.orderNo || detail.orderNo !== row.orderNo ||
      Number(detail.intentBusiState) !== row.intentBusiState ||
      ![3, 5].includes(Number(row.listJson.intentBusiState)) || row.listJson.productOrderState) {
    ctx.addIssue({ code: 'custom', message: '新华订单单号或状态无效' })
  }
})

// Prisma serializes Date values as UTC. Encode the Shanghai wall clock in those fields for timestamp without time zone.
function wallTime(value: string | null | undefined): Date | null {
  return value ? new Date(value.replace(' ', 'T') + 'Z') : null
}

export function registerXinhuaCollectionRoutes(server: FastifyInstance, prisma: PrismaClient) {
  function route<S extends z.ZodTypeAny>(
    path: string, schema: S, handle: (body: z.output<S>, employeeId: number) => Promise<unknown>
  ) {
    server.post(`/api/v1/xinhua/${path}`, async (request, reply) => {
      const input = schema.safeParse(request.body)
      if (!input.success) return reply.code(400).send({ error: '新华采集参数无效' })
      try {
        const employee = await prisma.employee.findUnique({
          where: { xinhuaUserId: input.data.userId }, select: { id: true, enabled: true }
        })
        if (!employee?.enabled) {
          return reply.code(403).send({ error: '新华登录账号未绑定到启用的员工，请检查 employees.xinhua_user_id' })
        }
        return { data: await handle(input.data, employee.id) }
      } catch (error) {
        request.log.error({
          code: error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined
        }, '新华采集写入失败')
        return reply.code(500).send({ error: '新华采集写入失败' })
      }
    })
  }

  route('identify', account, async () => ({ matched: true }))
  route('orders', order, async (input, employeeId) => {
    const captured = new Date(input.collectedAt)
    const lastSeenAt = new Date(
      formatShanghaiDateTime(captured).replace(' ', 'T') + captured.toISOString().slice(19)
    )
    const { orderNo, appointmentOperator, completionOperator } = input
    const data = {
      intentBusiState: input.intentBusiState,
      collectorXinhuaUserId: input.userId,
      collectorEmployeeId: employeeId,
      appointmentOperatorName: appointmentOperator?.name ?? null,
      appointmentOperatorLoginName: appointmentOperator?.loginName ?? null,
      appointmentOperatedAt: wallTime(appointmentOperator?.operatedAt),
      completionOperatorName: completionOperator?.name ?? null,
      completionOperatorLoginName: completionOperator?.loginName ?? null,
      completionOperatedAt: wallTime(completionOperator?.operatedAt),
      listJson: input.listJson as Prisma.InputJsonObject,
      detailJson: input.detailJson as Prisma.InputJsonObject,
      operationLogs: input.operationLogs as Prisma.InputJsonArray,
      lastSeenAt
    }
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${'xinhua:' + orderNo}, 0))`
      const previous = await tx.xinhuaOrder.findUnique({ where: { orderNo }, select: { lastSeenAt: true } })
      if (previous && previous.lastSeenAt >= lastSeenAt) return
      await tx.xinhuaOrder.upsert({
        where: { orderNo },
        create: { orderNo, firstSeenAt: lastSeenAt, ...data },
        update: data
      })
    })
    return { saved: true }
  })
}
