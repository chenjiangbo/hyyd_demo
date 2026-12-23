import { randomUUID } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'
import type { FastifyBaseLogger } from 'fastify'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { getHuanyuWriterPool } from '../huanyuMysqlPush.js'
import { changeApplicationStatus } from './h5.js'
import { DajiaAudit, errorCode } from './audit.js'
import { DajiaError } from './protocol.js'

const statusMap = new Map<string, 'CANCEL' | 'ABNORMAL_CANCEL' | 'CONSUMED'>([
  ['无责取消', 'CANCEL'], ['已取消', 'CANCEL'],
  ['爽约(100%)', 'ABNORMAL_CANCEL'], ['爽约(80%)', 'ABNORMAL_CANCEL'], ['爽约(50%)', 'ABNORMAL_CANCEL'],
  ['已完成', 'CONSUMED']
])
type Source = 'ABI_REPORT' | 'PET_FILL' | 'SCHEDULED'
type Application = { id: string; abiOrderNo: string | null; applicationNo: string }

export async function dajiaStatusMonitoringAvailable(prisma: PrismaClient) {
  const [schema] = await prisma.$queryRaw<Array<{ ready: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('dajia_pension_callback_jobs')
        AND attname = 'used_date' AND NOT attisdropped
    ) AS ready
  `
  return Boolean(schema?.ready)
}

export async function findInFlightDajiaApplication(prisma: PrismaClient, abiOrderNo: string) {
  return prisma.dajiaApplication.findFirst({
    where: { abiOrderNo, abiConfirmedAt: { not: null }, status: 'SUBMITTED' },
    select: { id: true, abiOrderNo: true, applicationNo: true }
  })
}

export function latestAbiServiceDate(entries: Iterable<unknown>): string | null {
  let latest = ''
  for (const value of entries) {
    const parts = typeof value === 'string' && /^(\d{4})(\d{2})(\d{2}) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/.exec(value.trim())
    if (!parts) continue
    const date = parts.slice(1, 4).join('-')
    const parsed = new Date(date + 'T00:00:00Z')
    if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) continue
    if (date > latest) latest = date
  }
  return latest || null
}

async function readAbiOrders(orderNumbers: string[], pool = getHuanyuWriterPool()) {
  const placeholders = orderNumbers.map(() => '?').join(', ')
  const [orders] = await pool.execute<Array<RowDataPacket & { orderNo: string; applicationNo: string; status: string }>>({
    sql: `SELECT DDBH AS orderNo, TRIM(BDQD_DDBH) AS applicationNo, TRIM(DD_state) AS status
          FROM HY_FACT_DDCX_NEW WHERE DDBH IN (${placeholders})`, timeout: 5000
  }, orderNumbers)
  const completed = orders.filter(row => row.status === '已完成').map(row => row.orderNo)
  const serviceTimes = new Map<string, string[]>()
  if (completed.length) {
    const [dates] = await pool.execute<Array<RowDataPacket & { orderNo: string; serviceTime: string }>>({
      sql: `SELECT DDBH AS orderNo, TRIM(CAST(BBQ_FW AS CHAR)) AS serviceTime
            FROM fact_hy_pzrxx WHERE DDBH IN (${completed.map(() => '?').join(', ')}) AND BBQ_FW IS NOT NULL`, timeout: 5000
    }, completed)
    for (const row of dates) {
      const times = serviceTimes.get(row.orderNo) ?? []
      times.push(row.serviceTime)
      serviceTimes.set(row.orderNo, times)
    }
  }
  return new Map(orders.map(row => [row.orderNo, { ...row, usedDate: latestAbiServiceDate(serviceTimes.get(row.orderNo) ?? []) }]))
}

async function syncStatuses(prisma: PrismaClient, logger: FastifyBaseLogger, applications: Application[], source: Source, pool?: Pool) {
  if (!applications.length) return
  const orders = await readAbiOrders(applications.map(application => application.abiOrderNo!), pool)
  for (const application of applications) {
    const row = orders.get(application.abiOrderNo!)
    if (!row || row.applicationNo !== application.applicationNo) continue
    const status = statusMap.get(row.status)
    if (!status) continue
    const audit = new DajiaAudit(randomUUID(), 'ABI_STATUS_SYNC')
    Object.assign(audit.requestData, { applicationNo: application.applicationNo, abiOrderNo: row.orderNo, abiStatus: row.status, source })
    if (status === 'CONSUMED' && !row.usedDate) {
      const recent = source === 'SCHEDULED' && await prisma.dajiaAudit.findFirst({
        where: { event: 'ABI_STATUS_SYNC', code: '409', requestData: { path: ['applicationNo'], equals: application.applicationNo },
          createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) } }, select: { id: true }
      })
      if (!recent) await audit.save(prisma, logger, '409', 0, { reason: 'ABI_SERVICE_DATE_MISSING' })
      continue
    }
    try {
      const result = await audit.step('queue_terminal_status', () => changeApplicationStatus(prisma, application.id, status, audit,
        { orderNo: row.orderNo, applicationNo: row.applicationNo, usedDate: row.usedDate }))
      if (result.changed) await audit.save(prisma, logger, '200', 0, { status, usedDate: row.usedDate })
    } catch (error) {
      if (error instanceof DajiaError && error.reason === 'APPLICATION_STATUS_IS_FINAL') continue
      await audit.save(prisma, logger, '503', 0, { databaseCode: errorCode(error) ?? null })
    }
  }
}

export async function syncDajiaAbiOrder(
  prisma: PrismaClient, logger: FastifyBaseLogger, orderNo: string, source: 'ABI_REPORT' | 'PET_FILL', pool?: Pool
) {
  if (!await dajiaStatusMonitoringAvailable(prisma)) return
  const application = await findInFlightDajiaApplication(prisma, orderNo)
  if (application) await syncStatuses(prisma, logger, [application], source, pool)
}

export function startDajiaAbiStatusSync(prisma: PrismaClient, logger: FastifyBaseLogger) {
  let running: Promise<void> | undefined
  let stopped = false
  async function scan() {
    let after: string | undefined
    while (!stopped) {
      const page = await prisma.dajiaApplication.findMany({
        where: { status: 'SUBMITTED', abiOrderNo: { not: null }, abiConfirmedAt: { not: null }, id: { gt: after } },
        select: { id: true, abiOrderNo: true, applicationNo: true }, orderBy: { id: 'asc' }, take: 100
      })
      if (!page.length) return
      await syncStatuses(prisma, logger, page, 'SCHEDULED')
      after = page.at(-1)?.id
    }
  }
  function tick() {
    if (!running) running = scan().catch(error => logger.error({ databaseCode: errorCode(error) }, '大家养老 ABI 状态补查失败'))
      .finally(() => { running = undefined })
  }
  const timer = setInterval(tick, 120_000)
  timer.unref()
  tick()
  return async () => {
    stopped = true
    clearInterval(timer)
    await running
  }
}
