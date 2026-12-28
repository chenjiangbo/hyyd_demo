import type { Prisma, PrismaClient } from '@prisma/client'
import type { FastifyBaseLogger } from 'fastify'
import type { RowDataPacket } from 'mysql2/promise'
import { getHuanyuWriterPool } from '../huanyuMysqlPush.js'
import { errorCode } from './audit.js'

const recipientKey = 'dajia_pension_reminder_employee_ids'
type Db = Prisma.TransactionClient

export async function getDajiaReminderEmployees(db: Db): Promise<number[]> {
  const [row] = await db.$queryRaw<Array<{ value: unknown }>>`SELECT value FROM sys_settings WHERE key = ${recipientKey}`
  return Array.isArray(row?.value)
    ? row.value.filter((id): id is number => Number.isSafeInteger(id) && id > 0 && id <= 2147483647)
    : []
}

export async function saveDajiaReminderEmployees(db: PrismaClient, input: unknown): Promise<number[]> {
  if (!Array.isArray(input) || input.some(id => !Number.isSafeInteger(id) || id <= 0 || id > 2147483647)) {
    throw new Error('请选择有效的员工')
  }
  const ids = [...new Set<number>(input)]
  return db.$transaction(async tx => {
    const count = await tx.employee.count({ where: { id: { in: ids }, enabled: 1 } })
    if (count !== ids.length) throw new Error('所选员工不存在或已停用，请刷新后重试')
    await tx.$executeRaw`
      INSERT INTO sys_settings (key, value, updated_at)
      VALUES (${recipientKey}, ${JSON.stringify(ids)}::jsonb, CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    `
    return ids
  })
}

type Order = { abiOrderNo: string; applicationNo: string }

async function insertReminder(db: Db, order: Order, event: string, content: string, employeeIds: number[]) {
  if (!employeeIds.length) return
  const keyPrefix = `auto:dajia:${order.abiOrderNo}:${event}:`
  await db.$executeRaw`
    INSERT INTO order_reminders (order_no, huanyu_order_no, employee_id, type, content, remind_time, extra_data, created_at, updated_at)
    SELECT ${order.applicationNo}, ${order.abiOrderNo}, e.id, 'system', ${content},
           CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai',
           jsonb_build_object('dedupe_key', ${keyPrefix}::text || e.id::text, 'reminderType', 'dajia_pension'),
           CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai', CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'
    FROM employees e
    WHERE e.id = ANY(${employeeIds}::int[]) AND e."ENABLED" = 1
    ON CONFLICT DO NOTHING
  `
}

export async function remindDajiaOrderCreated(db: Db, order: Order) {
  await insertReminder(db, order, 'created', '提醒内容：大家养老来单了，请尽快处理。', await getDajiaReminderEmployees(db))
}

export async function readDajiaAccountManager(order: Order, logger: FastifyBaseLogger): Promise<string> {
  try {
    const [[row]] = await getHuanyuWriterPool().execute<Array<RowDataPacket & { manager: string | null }>>({
      sql: 'SELECT TRIM(KHJL) AS manager FROM HY_FACT_DDCX_NEW WHERE DDBH = ? AND BDQD_DDBH = ? LIMIT 1',
      timeout: 3000
    }, [order.abiOrderNo, order.applicationNo])
    const manager = row?.manager ?? ''
    return manager === '无' ? '' : manager
  } catch (error) {
    logger.warn({ databaseCode: errorCode(error) }, '读取大家养老 ABI 客户经理失败，使用配置的提醒人员')
    return ''
  }
}

const statusNames: Record<string, string> = {
  SUBMITTED: '已提交', CANCEL: '正常取消', ABNORMAL_CANCEL: '异常取消', CONSUMED: '已完成'
}

const failureReasons: Record<string, string> = {
  APPLICATION_DATA_INCOMPLETE: '申请或服务数据不完整',
  PARTNER_HTTP_REJECTED: '大家养老接口拒绝请求',
  PARTNER_BUSINESS_REJECTED: '大家养老拒绝接收该状态',
  RETRIES_EXHAUSTED: '多次连接大家养老接口失败',
  RESPONSE_NOT_CONFIRMED: '未收到可确认的回执',
  PARTNER_RESPONSE_UNCERTAIN: '大家养老返回的结果无法确认',
  SENDING_LEASE_EXPIRED: '发送中断，未能确认是否送达'
}

export async function remindDajiaCallbackAnomaly(db: Db, order: Order, manager: string, failure: {
  status: string
  attempts: number
  state: 'FAILED' | 'UNKNOWN'
  error: string | null
  httpStatus?: number
  partnerCode?: string
}) {
  const matches = manager ? await db.$queryRaw<Array<{ id: number }>>`
    SELECT id FROM employees WHERE "ENABLED" = 1 AND TRIM(name) = ${manager} LIMIT 2
  ` : []
  const recipients = matches.length === 1 ? [matches[0].id] : await getDajiaReminderEmployees(db)
  const status = statusNames[failure.status] ?? failure.status
  const uncertain = failure.state === 'UNKNOWN'
  const reason = failureReasons[failure.error ?? ''] ?? '回传任务处理异常'
  const codes = [failure.httpStatus && `HTTP ${failure.httpStatus}`, failure.partnerCode].filter(Boolean).join(' / ')
  const action = uncertain
    ? '请联系技术人员与大家养老核实。确认该记录未入库后，由管理员在「大家养老对接 → 状态回传任务」重发。'
    : '请联系技术人员排查。问题修复后，由管理员在「大家养老对接 → 状态回传任务」重发。'
  const content = [
    `提醒内容：回传大家养老「${status}」${uncertain ? '结果待确认' : '失败'}`,
    `异常原因：${reason}${codes ? `（${codes}）` : ''}`,
    `处理方式：${action}`
  ].join('\n')
  await insertReminder(db, order, `callback:${failure.status}:${failure.attempts}`, content, recipients)
}
