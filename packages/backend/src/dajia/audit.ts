import type { Prisma, PrismaClient } from '@prisma/client'
import type { FastifyBaseLogger, FastifyRequest } from 'fastify'
import { credentialSchema, DajiaError, digest } from './protocol.js'

export const H5_AUDIT_LINK_PATTERN = /^DL-[a-f0-9]{32}$/

export function errorCode(error: unknown): string | undefined {
  if (error instanceof DajiaError) return error.databaseCode
  const details = error as { code?: unknown; meta?: { code?: unknown } } | null
  const code = details?.meta?.code ?? details?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,48}$/.test(code) ? code : undefined
}

export class DajiaAudit {
  readonly started = Date.now()
  readonly steps: Prisma.InputJsonObject[] = []
  readonly requestData: Record<string, Prisma.InputJsonValue | null> = {}
  thirdUniqueId?: string
  pccId?: string

  constructor(readonly traceId: string, readonly event: string) {}

  async step<T>(step: string, action: () => T | Promise<T>): Promise<T> {
    const start = Date.now()
    try {
      const result = await action()
      this.steps.push({ step, success: true, elapsedMs: Date.now() - start })
      return result
    } catch (error) {
      this.steps.push({
        step, success: false, elapsedMs: Date.now() - start,
        reason: error instanceof DajiaError ? error.reason : 'UNEXPECTED_ERROR',
        databaseCode: errorCode(error) ?? null,
        ...(error instanceof DajiaError && error.conflictFields
          ? { conflictFields: [...error.conflictFields] } : {})
      })
      throw error
    }
  }

  async save(prisma: PrismaClient, logger: FastifyBaseLogger, code: string, httpStatus: number, responseData: Prisma.InputJsonObject) {
    try {
      await prisma.dajiaAudit.create({
        data: {
          traceId: this.traceId, event: this.event, thirdUniqueId: this.thirdUniqueId, pccId: this.pccId,
          code, httpStatus, elapsedMs: Date.now() - this.started, requestData: this.requestData,
          responseData, steps: this.steps
        }
      })
    } catch (error) {
      logger.error({ traceId: this.traceId, event: this.event, databaseCode: errorCode(error) }, '大家养老对接日志写入失败')
    }
  }
}

export function auditH5Link(audit: DajiaAudit, ticket: unknown) {
  const parsed = credentialSchema.safeParse(ticket)
  if (parsed.success) audit.requestData.linkId = 'DL-' + digest('dajia-h5-audit:' + parsed.data).slice(0, 32)
}

export function auditFailedAuthHeaders(audit: DajiaAudit, headers: FastifyRequest['headers']) {
  function describe(value: string | string[] | undefined, format: RegExp) {
    if (value === undefined) return '未传'
    if (typeof value !== 'string') return '格式不正确'
    if (!format.test(value)) return '格式不正确（长度 ' + value.length + '）'
    return value
  }

  audit.requestData.authHeaders = {
    accessKey: headers.accesskey ?? '未传',
    timestamp: describe(headers.timestamp, /^\d{1,20}$/),
    noncestr: describe(headers.noncestr, /^[A-Za-z0-9]{10}$/),
    signature: headers.signature ?? '未传'
  }
}

export function auditParams(audit: DajiaAudit, value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const data = value as Record<string, unknown>
  for (const name of ['rightsNo', 'packageCode', 'serviceCode', 'serviceStartTime', 'serviceEndTime', 'idCardType']) {
    const field = data[name]
    if (typeof field === 'string' && /^[A-Za-z0-9_ .:/+-]{1,128}$/.test(field)) audit.requestData[name] = field
    if (typeof field === 'number' && Number.isSafeInteger(field)) audit.requestData[name] = field
  }
  if (data.status === 0 || data.status === 1) audit.requestData.status = data.status
  if (typeof data.name === 'string' && data.name.length > 0) audit.requestData.name = [...data.name][0] + '***'
  if (typeof data.phone === 'string') audit.requestData.phone = /^\d{11}$/.test(data.phone)
    ? data.phone.slice(0, 3) + '****' + data.phone.slice(-4) : '***'
  if (typeof data.idCardNo === 'string') audit.requestData.idCardNo =
    /^[0-9]{17}[0-9Xx]$/.test(data.idCardNo) ? data.idCardNo.slice(0, 4) + '**********' + data.idCardNo.slice(-4) : '***'
}

