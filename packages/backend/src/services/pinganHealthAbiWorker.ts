import { createHash, randomUUID } from 'node:crypto'
import type { Prisma, PrismaClient } from '@prisma/client'
import type { FastifyBaseLogger } from 'fastify'
import type { PoolConnection, RowDataPacket } from 'mysql2/promise'
import { findHuanyuChannelById, listHuanyuChannelProducts } from '../db/remoteDictionary.js'
import { createHuanyuOrderOnMysql, findHuanyuOrderNoOnMysqlByChannelOrderNo, getHuanyuWriterPool } from '../huanyuMysqlPush.js'
import { generateDdbh } from '../huanyuOrderSync.js'
import { healthActualHandlerId, healthCancelled, healthChannel, healthPatient, selectHealthProduct } from './pinganHealthAbiMapping.js'

type Job = { pah_order_no: string; candidate_ddbh: string }
type Outcome = { state: 'created' | 'skipped' | 'pending'; orderNo?: string; note?: string }

export async function healthAbiJobsAvailable(prisma: PrismaClient) {
  const [result] = await prisma.$queryRaw<{ available: boolean }[]>`
    SELECT to_regclass('pingan_health_abi_jobs') IS NOT NULL AS available
  `
  return result?.available === true
}

export async function enqueueHealthAbiOrder(tx: Prisma.TransactionClient, orderNo: string) {
  await tx.$executeRaw`
    INSERT INTO pingan_health_abi_jobs (pah_order_no, candidate_ddbh)
    VALUES (${orderNo}, ${generateDdbh()}) ON CONFLICT (pah_order_no) DO NOTHING
  `
}

async function findExistingHealthOrder(ordId: string, pahOrderNo: string, connection?: PoolConnection) {
  const byOrdId = await findHuanyuOrderNoOnMysqlByChannelOrderNo(ordId, connection)
  if (byOrdId || ordId === pahOrderNo) return byOrdId
  // 部分历史订单把健康险工单号存入了 B 端渠道订单编号。
  return findHuanyuOrderNoOnMysqlByChannelOrderNo(pahOrderNo, connection)
}

async function createOnce(ordId: string, pahOrderNo: string, row: Record<string, unknown>): Promise<Outcome> {
  const lock = createHash('sha256').update('pingan-health:' + ordId.toUpperCase()).digest('hex')
  const connection = await getHuanyuWriterPool().getConnection()
  let locked = false
  try {
    const [locks] = await connection.execute<RowDataPacket[]>('SELECT GET_LOCK(?, 5) AS locked', [lock])
    locked = Number(locks[0]?.locked) === 1
    if (!locked) return { state: 'pending', note: '等待 B 端订单号写入锁' }
    const orderNo = await findExistingHealthOrder(ordId, pahOrderNo, connection)
    if (orderNo) {
      return { state: orderNo === row.DDBH ? 'created' : 'skipped', orderNo }
    }
    await createHuanyuOrderOnMysql(row, connection)
    const note = row.BDQD_FWXM == null
      ? '服务项目未唯一匹配，项目留空' + (row.DDJE == null ? '，金额留空' : '')
      : undefined
    return { state: 'created', orderNo: String(row.DDBH), note }
  } finally {
    if (locked) {
      try { await connection.execute('SELECT RELEASE_LOCK(?)', [lock]) }
      catch { connection.destroy() }
    }
    connection.release()
  }
}

async function processOrder(prisma: PrismaClient, job: Job): Promise<Outcome> {
  const order = await prisma.pinganHealthOrder.findUniqueOrThrow({
    where: { pahOrderNo: job.pah_order_no },
    include: {
      feedbacks: { where: { segmentName: '服务反馈' }, orderBy: [{ capturedAt: 'desc' }, { feedbackId: 'desc' }],
        select: { feedbackJson: true } }
    }
  })
  if (!order.ordId || !order.detailJson) return { state: 'pending', note: '等待工单详情和 ordId' }
  if (order.ordId.length > 50 || order.pahOrderNo.length > 50) return { state: 'pending', note: '订单号长度超出 ABI 字段范围' }
  const existing = await findExistingHealthOrder(order.ordId, order.pahOrderNo)
  if (existing) return { state: existing === job.candidate_ddbh ? 'created' : 'skipped', orderNo: existing }
  const handlerId = healthActualHandlerId(order.listJson)
  const handler = handlerId ? await prisma.employee.findUnique({
    where: { pinganHealthUserId: handlerId }, select: { name: true }
  }) : null
  const managerName = handler?.name.trim()
  if (!managerName) return { state: 'pending', note: '等待配置平安健康险实际处理人及员工姓名' }
  const feedback = order.feedbacks.find(entry => {
    const value = entry.feedbackJson
    return value && typeof value === 'object' && !Array.isArray(value) && value.reports
  })
  const source = { ...order, feedback: order.stage === 'feedback' ? feedback?.feedbackJson : undefined }
  const key = healthChannel(source)
  if (!key) return { state: 'pending', note: '暂未配置该服务类型的建单规则' }
  const [config] = await prisma.$queryRaw<{ id: string | null }[]>`
    SELECT huanyu_channel_id AS id FROM taikang_huanyu_channel_mappings
    WHERE business_key=${key} AND enabled=true
  `
  const channel = config?.id ? await findHuanyuChannelById(config.id) : null
  if (!channel) return { state: 'pending', note: '对应平安健康险 B 端渠道未配置或已停用' }
  const project = selectHealthProduct(source, await listHuanyuChannelProducts(channel.id, '', undefined, 'all'))
  const cancelled = healthCancelled(source)
  return createOnce(order.ordId, order.pahOrderNo, {
    DDBH: job.candidate_ddbh,
    DD_state: cancelled ? '已取消' : '待跟进',
    BDQD: channel.id,
    BDQD_DDBH: order.ordId,
    BDQD_DDBH2: order.pahOrderNo,
    BDQD_FWXM: project?.id ?? null,
    DDJE: cancelled ? 0 : (project?.price ?? null),
    KHJL: managerName,
    ...healthPatient(order.detailJson)
  })
}

export function startHealthAbiWorker(prisma: PrismaClient, log: FastifyBaseLogger) {
  let running = false
  let stopped = false
  async function tick() {
    if (running || stopped) return
    running = true
    try {
      for (let n = 0; n < 8 && !stopped; n++) {
        const lease = randomUUID()
        const [job] = await prisma.$queryRaw<Job[]>`
          WITH candidate AS (
            SELECT pah_order_no FROM pingan_health_abi_jobs
            WHERE state='pending' AND next_attempt_at <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')
            ORDER BY next_attempt_at, pah_order_no LIMIT 1 FOR UPDATE SKIP LOCKED
          )
          UPDATE pingan_health_abi_jobs j SET lease_id=${lease}::uuid,
            next_attempt_at=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai') + interval '15 minutes'
          FROM candidate WHERE j.pah_order_no=candidate.pah_order_no
          RETURNING j.pah_order_no,j.candidate_ddbh
        `
        if (!job) break
        let result: Outcome
        let candidate = job.candidate_ddbh
        try {
          result = await processOrder(prisma, job)
        } catch (error) {
          const code = (error as { code?: unknown })?.code
          if (code === 'ER_DUP_ENTRY') candidate = generateDdbh()
          const safeCode = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : '写入失败'
          result = { state: 'pending', note: safeCode }
          log.warn({ orderNo: job.pah_order_no, code: safeCode }, '平安健康险 ABI 建单重试')
        }
        await prisma.$executeRaw`
          UPDATE pingan_health_abi_jobs SET state=${result.state}, abi_order_no=${result.orderNo ?? null},
            note=${result.note ?? null}, candidate_ddbh=${candidate}, lease_id=NULL,
            next_attempt_at=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai') + interval '1 minute'
          WHERE pah_order_no=${job.pah_order_no} AND lease_id=${lease}::uuid
        `
      }
    } catch (error) {
      log.warn({ type: error instanceof Error ? error.name : 'Error' }, '平安健康险 ABI 建单队列扫描失败')
    } finally { running = false }
  }
  const timer = setInterval(() => void tick(), 5000)
  timer.unref()
  void tick()
  return () => { stopped = true; clearInterval(timer) }
}
