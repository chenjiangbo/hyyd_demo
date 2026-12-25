import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Prisma, PrismaClient } from '@prisma/client'
import type { FastifyBaseLogger } from 'fastify'
import { DajiaAudit, errorCode } from './audit.js'
import { loadDajiaCallbackConfig } from './credentials.js'
import { serviceFor, shanghaiString } from './protocol.js'

const retryDelaySeconds = [60, 300, 900, 1800]
export const dajiaCallbackStatuses = ['SUBMITTED', 'CANCEL', 'ABNORMAL_CANCEL', 'CONSUMED'] as const
type CallbackStatus = typeof dajiaCallbackStatuses[number]
type CallbackConfig = NonNullable<Awaited<ReturnType<typeof loadDajiaCallbackConfig>>>
type Outcome = {
  state: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' | 'RETRY'
  error?: string
  httpStatus?: number
  partnerCode?: string
  recordId?: string
}

export async function enqueueSubmittedCallback(tx: Prisma.TransactionClient, applicationId: string) {
  await tx.$executeRaw`
    INSERT INTO dajia_pension_callback_jobs (application_id, event_status)
    VALUES (${applicationId}::uuid, 'SUBMITTED')
    ON CONFLICT (application_id, event_status) DO NOTHING
  `
}

export function buildCallbackRequest(config: CallbackConfig, payload: object) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', config.key, iv)
  const encryptData = Buffer.concat([
    iv, cipher.update(JSON.stringify({ ...payload, systemCode: config.systemCode }), 'utf8'), cipher.final(), cipher.getAuthTag()
  ]).toString('base64')
  const body = JSON.stringify({ encryptData })
  const noncestr = randomBytes(5).toString('hex')
  const timestamp = String(Date.now())
  const signature = createHash('sha256').update(config.ticket + noncestr + timestamp + body)
    .digest('base64').replaceAll('+', '-').replaceAll('/', '_')
  return {
    method: 'POST',
    redirect: 'manual' as const,
    signal: AbortSignal.timeout(10_000),
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      'X-System-Code': config.systemCode, openApiTicket: config.ticket, noncestr, timestamp, signature
    },
    body
  }
}

function failedBeforeSending(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string; errors?: unknown[] } } | undefined)?.cause
  const failures = cause?.errors?.length ? cause.errors : [cause]
  return failures.every(failure => ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']
    .includes((failure as { code?: string } | undefined)?.code ?? ''))
}

async function sendDajiaCallback(config: CallbackConfig, payload: object, request = fetch): Promise<Outcome> {
  let response: Response
  try {
    response = await request(config.url, buildCallbackRequest(config, payload))
  } catch (error) {
    return failedBeforeSending(error)
      ? { state: 'RETRY', error: 'CONNECTION_FAILED' }
      : { state: 'UNKNOWN', error: 'RESPONSE_NOT_CONFIRMED' }
  }
  const httpStatus = response.status
  if (httpStatus >= 500 || httpStatus === 408) {
    await response.body?.cancel().catch(() => {})
    return { state: 'UNKNOWN', httpStatus, error: 'PARTNER_RESPONSE_UNCERTAIN' }
  }
  const value = await response.json().catch(() => null) as {
    success?: boolean; code?: string; data?: string
  } | null
  const partnerCode = typeof value?.code === 'string' && /^[A-Z0-9-]{1,32}$/.test(value.code) ? value.code : undefined
  if (!response.ok) return { state: 'FAILED', httpStatus, partnerCode, error: 'PARTNER_HTTP_REJECTED' }
  if (value?.success === true && partnerCode === 'H-0001' &&
      typeof value.data === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value.data)) {
    return { state: 'SUCCEEDED', httpStatus, partnerCode, recordId: value.data }
  }
  if (value?.success === false && partnerCode && partnerCode !== 'H-0002') {
    return { state: 'FAILED', httpStatus, partnerCode, error: 'PARTNER_BUSINESS_REJECTED' }
  }
  return { state: 'UNKNOWN', httpStatus, partnerCode, error: 'PARTNER_RESPONSE_UNCERTAIN' }
}

export async function processDajiaCallback(prisma: PrismaClient, logger: FastifyBaseLogger, request = fetch) {
  const config = await loadDajiaCallbackConfig(prisma)
  await prisma.$executeRaw`
    UPDATE dajia_pension_callback_jobs
    SET state = 'UNKNOWN', last_error = 'SENDING_LEASE_EXPIRED', lease_id = NULL, lease_until = NULL,
        updated_at = CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'
    WHERE state = 'SENDING' AND lease_until <= CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'
  `
  if (!config) return

  const leaseId = randomUUID()
  const [job] = await prisma.$queryRaw<Array<{ applicationId: string; attempts: number; status: CallbackStatus; usedDate: string | null }>>`
    WITH candidate AS (
      SELECT j.application_id, j.event_status FROM dajia_pension_callback_jobs j
      WHERE j.state IN ('PENDING', 'RETRY')
        AND j.next_attempt_at <= CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'
        AND (j.event_status = 'SUBMITTED' OR (j.event_status IN ('CANCEL', 'ABNORMAL_CANCEL', 'CONSUMED') AND EXISTS (
          SELECT 1 FROM dajia_pension_callback_jobs submitted
          WHERE submitted.application_id = j.application_id AND submitted.event_status = 'SUBMITTED' AND submitted.state = 'SUCCEEDED'
        )))
      ORDER BY j.next_attempt_at, j.application_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
    )
    UPDATE dajia_pension_callback_jobs j
    SET state = 'SENDING', attempts = j.attempts + 1, next_attempt_at = NULL, lease_id = ${leaseId}::uuid,
        lease_until = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai') + INTERVAL '45 seconds',
        updated_at = CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'
    FROM candidate c WHERE j.application_id = c.application_id AND j.event_status = c.event_status
    RETURNING j.application_id AS "applicationId", j.attempts, j.event_status AS status, to_jsonb(j)->>'used_date' AS "usedDate"
  `
  if (!job) return
  const { status, usedDate } = job
  const audit = new DajiaAudit(leaseId, status === 'SUBMITTED' ? 'SUBMITTED_CALLBACK' : 'TERMINAL_CALLBACK')
  const application = await prisma.dajiaApplication.findUniqueOrThrow({
    where: { id: job.applicationId },
    include: { right: { select: { thirdUniqueId: true, pccId: true, idCardNo: true, idCardType: true, packageCode: true } } }
  })
  const right = application.right
  audit.thirdUniqueId = right.thirdUniqueId
  audit.pccId = right.pccId
  audit.requestData.applicationNo = application.applicationNo
  audit.requestData.status = status
  audit.requestData.serviceCode = application.serviceCode
  audit.requestData.attempt = job.attempts
  const service = serviceFor(right.packageCode, application.serviceCode)
  const outcome: Outcome = application.abiConfirmedAt && service && application.contactName && right.idCardNo && right.idCardType &&
      (status !== 'CONSUMED' || usedDate)
    ? await sendDajiaCallback(config, {
      rightsNo: right.thirdUniqueId, transNo: application.applicationNo,
      productDutyCode: application.serviceCode, status,
      ...(status === 'CONSUMED' ? { usedDate } : {}),
      customerInfo: { name: application.contactName, idType: right.idCardType, idNo: right.idCardNo },
      extJson: JSON.stringify({
        name: application.contactName, serviceName: service.name,
        applyServiceTime: shanghaiString(application.createdAt).slice(0, 19),
        ...(application.preferredTime ? { expectedServiceTime: shanghaiString(application.preferredTime).slice(0, 19) } : {})
      })
    }, request)
    : { state: 'FAILED', error: 'APPLICATION_DATA_INCOMPLETE' }
  const delay = outcome.state === 'RETRY' ? retryDelaySeconds[job.attempts - 1] : undefined
  const state = outcome.state === 'RETRY' && delay === undefined ? 'FAILED' : outcome.state
  const lastError = outcome.state === 'RETRY' && delay === undefined ? 'RETRIES_EXHAUSTED' : outcome.error ?? null
  const updated = await prisma.$executeRaw`
    UPDATE dajia_pension_callback_jobs
    SET state = ${state}, last_http_status = ${outcome.httpStatus ?? null},
        last_partner_code = ${outcome.partnerCode ?? null}, last_error = ${lastError},
        partner_record_id = ${outcome.recordId ?? null}, lease_id = NULL, lease_until = NULL,
        next_attempt_at = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai') + ${delay ?? null}::int * INTERVAL '1 second',
        updated_at = CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'
    WHERE application_id = ${job.applicationId}::uuid AND event_status = ${status} AND lease_id = ${leaseId}::uuid
  `
  if (updated) await audit.save(prisma, logger, outcome.partnerCode ?? state, outcome.httpStatus ?? 0, {
    state, error: lastError, partnerCode: outcome.partnerCode ?? null, recordId: outcome.recordId ?? null
  })
}

export function startDajiaCallbacks(prisma: PrismaClient, logger: FastifyBaseLogger) {
  let running: Promise<void> | undefined
  const timer = setInterval(() => {
    if (!running) running = processDajiaCallback(prisma, logger)
      .catch(error => logger.error({ code: errorCode(error) }, '大家养老回传任务处理失败'))
      .finally(() => { running = undefined })
  }, 5000)
  timer.unref()
  return async () => {
    clearInterval(timer)
    await running
  }
}
