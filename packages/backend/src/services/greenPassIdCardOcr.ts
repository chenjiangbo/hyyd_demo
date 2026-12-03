import type { Prisma, PrismaClient } from '@prisma/client'
import type * as Minio from 'minio'
import { getEnv } from '../env.js'
import { readRemoteOrderIdentity, updateRemoteOrderIdentity } from '../huanyuMysqlPush.js'
import { resolveVisionModel, visionChat } from '../llm/gatewayClient.js'
import { isValidMainlandIdCard } from './orderIdCardOcr.js'

let activeJobs = 0
const waiters: Array<() => void> = []

// 只记录状态和诊断元数据。时间由 Asia/Shanghai 数据库连接写入无时区列。
export async function ensureGreenPassIdCardJobs(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS green_pass_id_card_jobs (
    order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
    status VARCHAR(24) NOT NULL DEFAULT 'pending',
    updated_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`)
  await prisma.$executeRawUnsafe(`ALTER TABLE green_pass_id_card_jobs
    ADD COLUMN IF NOT EXISTS reason_code TEXT,
    ADD COLUMN IF NOT EXISTS model_name TEXT,
    ADD COLUMN IF NOT EXISTS model_attachment_ids JSONB
  `)
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS green_pass_sync_retries (
    order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
    updated_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`)
}

export function matchesMaskedId(masked: string, full: string): boolean {
  const value = masked.trim().toUpperCase().replace(/[＊●•]/g, '*')
  if (!value) return true
  if (!value.includes('*')) return value === full
  return value.length === full.length && [...value].every((c, i) => c === '*' || c === full[i])
}

function sourceCard(raw: unknown, detail: unknown): string {
  const obj = (x: unknown): Record<string, any> => x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, any> : {}
  const r = obj(raw), d = obj(obj(detail).recommendations), original = obj(r.taikangRawJson ?? r.rawJson)
  return String(d.cardId ?? r.cardId ?? original.cardId ?? '').trim()
}

export async function enqueueGreenPassIdCardOcr(prisma: PrismaClient | Prisma.TransactionClient, orderId: number): Promise<void> {
  // 只有存在实际图片时创建任务；无附件不消耗识别机会。
  await prisma.$executeRaw`
    INSERT INTO green_pass_id_card_jobs (order_id, status)
    SELECT ${orderId}, 'pending' WHERE EXISTS (SELECT 1 FROM orders WHERE id = ${orderId} AND detail_fingerprint IS NOT NULL) AND EXISTS (
      SELECT 1 FROM order_attachments WHERE order_id = ${orderId} AND file_type = '40'
        AND byte_size > 0 AND byte_size <= 10485760 AND mime_type LIKE 'image/%'
    ) ON CONFLICT (order_id) DO NOTHING
  `
}

export async function runGreenPassIdCardOcr(prisma: PrismaClient, minio: Minio.Client, orderId: number): Promise<void> {
  if (activeJobs >= 2) await new Promise<void>(resolve => waiters.push(resolve))
  else activeJobs++
  try { await runClaimedJob(prisma, minio, orderId) }
  finally {
    const next = waiters.shift()
    if (next) next()
    else activeJobs--
  }
}

type JobStatus = 'pending' | 'failed' | 'rejected' | 'existing' | 'saved'
type InspectionSummary = {
  status: JobStatus | 'validated'
  reasonCode: string | null
  modelName: string | null
  modelAttachmentIds: number[]
}

type WriteCandidate = {
  huanyuOrderNo: string
  sourceOrderNo: string
  remote: NonNullable<Awaited<ReturnType<typeof readRemoteOrderIdentity>>>
  documentNo: string
}

type Inspection = InspectionSummary & { candidate?: WriteCandidate }

async function inspectOrder(
  prisma: PrismaClient, minio: Minio.Client, orderId: number, diagnoseOnly: boolean
): Promise<Inspection> {
  let modelName: string | null = null
  let modelAttachmentIds: number[] = []
  const result = (status: InspectionSummary['status'], reasonCode: string | null): Inspection => ({
    status, reasonCode, modelName, modelAttachmentIds
  })
  let failureReason = 'local_order_read_failed'
  try {
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: {
      source: true, sourceCategory: true, sourceOrderNo: true, huanyuOrderNo: true,
      customerName: true, rawJson: true, detailJson: true
    } })
    if (!order) return result('rejected', 'order_not_found')
    if (order.source !== 'taikang' || (diagnoseOnly && order.sourceCategory === 'taikang_register')) {
      return result('rejected', 'unsupported_order_source')
    }
    if (!order.huanyuOrderNo) return result('pending', 'huanyu_order_no_missing')

    failureReason = 'remote_order_read_failed'
    const remote = await readRemoteOrderIdentity(order.huanyuOrderNo, order.sourceOrderNo)
    if (!remote) return result('pending', 'remote_order_not_found')
    const existing = remote.documentNo.trim()
    if (!diagnoseOnly && existing && !/[*＊●•]/.test(existing)) {
      return result('existing', 'remote_document_already_present')
    }
    if (remote.documentType && !['身份证', '儿童身份证'].includes(remote.documentType)) {
      return result('rejected', 'unsupported_document_type')
    }
    failureReason = 'model_configuration_failed'
    if (!process.env.HYYD_VLM_API_KEY?.trim() && !getEnv().dashscopeApiKey) {
      return result('failed', 'model_credentials_missing')
    }

    failureReason = 'attachment_lookup_failed'
    const attachments = (await prisma.orderAttachment.findMany({ where: { orderId, fileType: '40' }, orderBy: { id: 'asc' } }))
      .filter(a => a.mimeType.startsWith('image/') && a.byteSize > 0 && a.byteSize <= 10 * 1024 * 1024)
    if (!attachments.length) return result('pending', 'no_eligible_attachments')

    failureReason = 'attachment_read_failed'
    const images: string[] = []
    const imageIds: number[] = []
    for (const attachment of attachments.slice(0, 4)) {
      const stream = await minio.getObject(attachment.minioBucket, attachment.minioKey)
      const chunks: Buffer[] = []
      for await (const chunk of stream) chunks.push(Buffer.from(chunk))
      const buffer = Buffer.concat(chunks)
      if (buffer.length && buffer.length <= 10 * 1024 * 1024) {
        images.push(`data:${attachment.mimeType};base64,${buffer.toString('base64')}`)
        imageIds.push(attachment.id)
      }
    }
    if (!images.length) return result('failed', 'no_readable_images')

    modelName = resolveVisionModel()
    modelAttachmentIds = imageIds
    failureReason = 'model_request_failed'
    const response = await visionChat(
      '你只提取中国居民身份证人像面上的姓名和18位公民身份号码。国徽面不含号码，必须忽略。看不清或没有人像面时返回空字符串；不得猜测或补全。只返回 JSON 对象 {"name":"","idNumber":""}。',
      '这些是同一订单的身份证附件，请仅根据清晰的人像面提取姓名和身份证号码。',
      images, { model: modelName, temperature: 0, maxTokens: 120 }
    )

    if (typeof response.content !== 'string') return result('rejected', 'model_output_invalid')
    const content = response.content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
    if (!content) return result('rejected', 'model_output_empty')
    let parsed: unknown
    try { parsed = JSON.parse(content) } catch { return result('rejected', 'model_output_invalid') }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return result('rejected', 'model_output_invalid')
    }
    const { name, idNumber } = parsed as Record<string, unknown>
    if ((name != null && typeof name !== 'string') || (idNumber != null && typeof idNumber !== 'string')) {
      return result('rejected', 'model_output_invalid')
    }
    const recognizedName = (name ?? '').replace(/\s/g, '')
    const documentNo = (idNumber ?? '').replace(/\s/g, '').toUpperCase()
    if (!recognizedName || !documentNo) return result('rejected', 'model_fields_missing')
    if (!isValidMainlandIdCard(documentNo)) return result('rejected', 'invalid_document_number')
    const expectedName = [remote.name, order.customerName].map(n => (n || '').replace(/\s/g, ''))
      .find(n => n && !n.includes('*')) || ''
    if (expectedName && recognizedName !== expectedName) return result('rejected', 'name_mismatch')
    if (!matchesMaskedId(existing, documentNo)) return result('rejected', 'remote_document_mismatch')
    if (!matchesMaskedId(sourceCard(order.rawJson, order.detailJson), documentNo)) {
      return result('rejected', 'source_document_mismatch')
    }

    return {
      ...result('validated', null),
      candidate: { huanyuOrderNo: order.huanyuOrderNo, sourceOrderNo: order.sourceOrderNo, remote, documentNo }
    }
  } catch {
    return result('failed', failureReason)
  }
}

/** 复用正常识别和校验，只返回可公开给运维的诊断元数据。 */
export async function diagnoseGreenPassIdCardOcr(
  prisma: PrismaClient, minio: Minio.Client, orderId: number
): Promise<InspectionSummary> {
  const { status, reasonCode, modelName, modelAttachmentIds } = await inspectOrder(prisma, minio, orderId, true)
  return { status, reasonCode, modelName, modelAttachmentIds }
}

async function runClaimedJob(prisma: PrismaClient, minio: Minio.Client, orderId: number): Promise<void> {
  const [claim] = await prisma.$queryRaw<Array<{ claimed_at: string }>>`
    UPDATE green_pass_id_card_jobs SET status = 'running', updated_at = CURRENT_TIMESTAMP,
      reason_code = NULL, model_name = NULL, model_attachment_ids = NULL
    WHERE order_id = ${orderId} AND (status = 'pending' OR (status = 'failed' AND updated_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes') OR
      (status = 'running' AND updated_at < CURRENT_TIMESTAMP - INTERVAL '15 minutes'))
    RETURNING updated_at::text AS claimed_at
  `
  if (!claim) return

  const { status: inspectedStatus, reasonCode: inspectedReason, modelName, modelAttachmentIds, candidate } =
    await inspectOrder(prisma, minio, orderId, false)
  let status: JobStatus = inspectedStatus === 'validated' ? 'failed' : inspectedStatus
  let reasonCode = inspectedReason
  if (candidate) {
    try {
      const updated = await updateRemoteOrderIdentity(
        candidate.huanyuOrderNo, candidate.sourceOrderNo, candidate.remote, candidate.documentNo
      )
      status = updated ? 'saved' : 'pending'
      reasonCode = updated ? null : 'remote_order_changed'
    } catch {
      status = 'failed'
      reasonCode = 'remote_order_write_failed'
    }
  }
  if (status === 'failed') console.warn('[green-pass-id-ocr] 任务失败', { orderId, reasonCode })
  const attachmentIds = modelName === null ? null : JSON.stringify(modelAttachmentIds)
  await prisma.$executeRaw`
    UPDATE green_pass_id_card_jobs SET status = ${status}, updated_at = CURRENT_TIMESTAMP,
      reason_code = ${reasonCode}, model_name = ${modelName}, model_attachment_ids = ${attachmentIds}::jsonb
    WHERE order_id = ${orderId} AND status = 'running' AND updated_at = ${claim.claimed_at}::timestamp
  `
}

/** 只重试已经由采集流程创建的任务，不扫描历史订单。 */
export function startGreenPassIdCardRetries(prisma: PrismaClient, minio: Minio.Client): () => void {
  let running = false
  const tick = async (): Promise<void> => {
    if (running) return
    running = true
    try {
      const rows = await prisma.$queryRaw<Array<{ order_id: number }>>`
        SELECT order_id FROM green_pass_id_card_jobs
        WHERE (status IN ('pending', 'failed') AND updated_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes')
           OR (status = 'running' AND updated_at < CURRENT_TIMESTAMP - INTERVAL '15 minutes')
        ORDER BY updated_at LIMIT 20`
      for (const row of rows) await runGreenPassIdCardOcr(prisma, minio, row.order_id)
    } catch (error) { console.warn('[green-pass-id-ocr] 重试扫描失败', error instanceof Error ? error.name : 'Error') }
    finally { running = false }
  }
  const timer = setInterval(() => { void tick() }, 60_000)
  timer.unref()
  return () => clearInterval(timer)
}
