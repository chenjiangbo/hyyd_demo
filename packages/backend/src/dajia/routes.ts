import type { Prisma, PrismaClient } from '@prisma/client'
import fastifyStatic from '@fastify/static'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { writeDajiaAbiOrder } from './abiOrder.js'
import { auditFailedAuthHeaders, auditH5Link, auditParams, DajiaAudit, H5_AUDIT_LINK_PATTERN } from './audit.js'
import { dajiaCallbackStatuses } from './callback.js'
import { credentialKeys, credentialPatchSchema, credentialStatus, loadDajiaCredentials, saveCredentialConfig } from './credentials.js'
import { allowedOrigins, changeApplicationStatus, exchangeTicket, h5Origin, issueLink, readForm, readVisitCities, setH5Origin, submitForm } from './h5.js'
import { confirmRight, type DajiaRemote } from './mysql.js'
import {
  credentialSchema, DAJIA_H5_API, DAJIA_H5_PATH, DAJIA_LINK, DAJIA_SYNC, DajiaError, decryptParams,
  envelope, formSchema, linkSchema, parse, reportSchema, SESSION_MS, verifySignature
} from './protocol.js'
import { saveReport } from './rights.js'

const SESSION_COOKIE = 'dajia_h5_session'
const MAX_BODY_SIZE = 20 * 1024
const ADMIN = '/api/v1/admin/dajia-pension'
const ABI_FIELD_LABELS: Record<string, string> = {
  name: '就诊人姓名', phone: '就诊人联系方式', secondContactName: '第二联系人姓名',
  secondContactPhone: '第二联系人联系方式', preferredHospital: '意向医院',
  preferredDepartment: '意向科室', requestDetails: '疾病描述、检查项目与需求备注的合计内容'
}
const browserMessage = (error: DajiaError) => {
  if (error.reason === 'DISEASE_DESCRIPTION_REQUIRED') return '请填写疾病描述'
  if (error.reason === 'INVALID_APPLICATION:phone') return '就诊人联系方式请输入 11 位手机号'
  if (error.reason === 'INVALID_APPLICATION:secondContactPhone') return '第二联系人联系方式请输入 11 位手机号'
  if (error.reason === 'INVALID_APPLICATION:preferredTime') return '意向时间格式不正确，请重新选择'
  if (error.reason === 'APPLICATION_PATIENT_NAME_REQUIRED') return '请填写就诊人姓名'
  if (error.reason === 'APPLICATION_ID_CARD_REQUIRED') return '权益报备缺少就诊人证件信息，请联系大家养老'
  if (error.reason === 'INVALID_VISIT_CITY') return '就诊城市不可用，请重新选择'
  if (error.reason === 'VISIT_CITIES_UNAVAILABLE') return '城市列表暂不可用，请稍后重试'
  if (error.reason === 'ABI_FIELD_TOO_LONG:idCardNo') return '权益报备的证件号码超出可受理长度，请联系大家养老'
  if (error.reason.startsWith('ABI_FIELD_TOO_LONG:')) {
    return (ABI_FIELD_LABELS[error.reason.split(':')[1]] ?? '填写内容') + '过长，请缩短后重试'
  }
  if (error.reason.startsWith('ABI_')) return '订单暂未确认，请稍后重试提交'
  if (error.code === '410') return '链接或会话已失效，请返回大家养老重新进入'
  if (error.code === '403') return '当前权益或服务次数不可用'
  if (error.code === '400') return '请检查填写的信息'
  return '暂时无法处理，请稍后重试'
}

function responseLog(data: Record<string, string | number | boolean | null | undefined>): Prisma.InputJsonObject {
  const safe: Record<string, string | number | boolean | null> = {}
  const formDetails = new Set([
    'sessionRef', 'gender', 'familyName', 'familyPhone', 'visitCity', 'preferredHospital', 'preferredDepartment',
    'preferredTime', 'examinationItem', 'diseaseDescription', 'requestRemark'
  ])
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || formDetails.has(key)) continue
    if (key === 'url' && typeof value === 'string') safe.url = new URL(value).origin + DAJIA_H5_PATH
    else if (key === 'name' && typeof value === 'string') safe.name = [...value][0] + '***'
    else if (key === 'idCardNo' && typeof value === 'string') safe.idCardNo = '***'
    else if (key === 'phone' && typeof value === 'string') safe.phone = /^\d{11}$/.test(value)
      ? value.slice(0, 3) + '****' + value.slice(-4) : '***'
    else safe[key] = value
  }
  return safe
}

async function writeResponse(
  prisma: PrismaClient, request: FastifyRequest, reply: FastifyReply, audit: DajiaAudit, code: string,
  status: number, message: string, data: Record<string, string | number | boolean | null | undefined> | null
) {
  await audit.save(prisma, request.log, code, status, { code, message, data: data && responseLog(data) })
  return reply.status(status).send({ code, message, data })
}

export async function registerDajiaH5Page(server: FastifyInstance, prisma: PrismaClient, dist: string) {
  const index = join(dist, 'index.html')
  const assets = join(dist, 'assets')
  if (!existsSync(index) || !existsSync(assets)) return
  const html = readFileSync(index)
  await server.register(fastifyStatic, {
    root: assets, prefix: '/h5/dajia-pension/assets/', decorateReply: false
  })
  server.get(DAJIA_H5_PATH, async (request, reply) => {
    if (request.method === 'GET') {
      const audit = new DajiaAudit(request.id, 'H5_PAGE_OPEN')
      audit.requestData.path = DAJIA_H5_PATH
      auditH5Link(audit, (request.query as { ticket?: unknown }).ticket)
      await audit.save(prisma, request.log, '200', 200, { message: '已返回申请页面' })
    }
    return reply.type('text/html; charset=utf-8').header('Referrer-Policy', 'no-referrer')
      .header('Cache-Control', 'no-store').send(html)
  })
}

export function registerDajiaRoutes(
  server: FastifyInstance, prisma: PrismaClient, remote: DajiaRemote, writeAbiOrder = writeDajiaAbiOrder
): void {
  server.register(async scope => {
    scope.addHook('onRequest', async (_, reply) => {
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer')
    })

    scope.setErrorHandler(async (error, request, reply) => {
      const audit = new DajiaAudit(request.id, 'MALFORMED_REQUEST')
      audit.requestData.path = request.routeOptions.url ?? null
      audit.steps.push({ step: 'parse_request', success: false, reason: error.statusCode === 413 ? 'BODY_TOO_LARGE' : 'INVALID_HTTP_BODY' })
      const browser = request.routeOptions.url?.startsWith(DAJIA_H5_API) ?? false
      const validClientError = error.statusCode !== undefined && error.statusCode < 500
      const failure = validClientError ? new DajiaError('400', 'INVALID_HTTP_BODY') : new DajiaError('500', 'UNEXPECTED_ERROR')
      return writeResponse(prisma, request, reply, audit, failure.code, browser ? Number(failure.code) : 200,
        browser ? browserMessage(failure) : failure.message, null)
    })

    for (const [path, event] of [[DAJIA_SYNC, 'RIGHTS_SYNC'], [DAJIA_LINK, 'H5_LINK']] as const) {
      scope.post(path, { bodyLimit: MAX_BODY_SIZE }, async (request, reply) => {
        const audit = new DajiaAudit(request.id, event)
        audit.requestData.path = path
        const timestamp = request.headers.timestamp
        if (typeof timestamp === 'string' && /^\d{13}$/.test(timestamp)) audit.requestData.timestamp = timestamp
        try {
          const keys = await audit.step('load_credentials', () => loadDajiaCredentials(prisma))
          const { params } = await audit.step('parse_request', () => parse(envelope, request.body, 'INVALID_ENVELOPE'))
          audit.requestData.paramsLength = params.length
          const nonce = await audit.step('verify_signature', () => verifySignature(request, path, params, keys))
          await audit.step('reserve_nonce', async () => {
            const { count } = await prisma.dajiaNonce.createMany({ data: nonce, skipDuplicates: true })
            if (count !== 1) throw new DajiaError('300', 'NONCE_REPLAY')
          })
          const payload = await audit.step('decrypt_params', () => decryptParams(params, keys.aesKey))
          auditParams(audit, payload)
          if (path === DAJIA_SYNC) {
            const input = await audit.step('validate_report', () => parse(reportSchema, payload, 'INVALID_REPORT'))
            audit.thirdUniqueId = input.rightsNo
            const right = await audit.step('postgres_write', () => saveReport(prisma, input))
            audit.pccId = right.pccId
            audit.requestData.revision = right.revision.toString()
            await confirmRight(prisma, remote, right, audit)
            return writeResponse(prisma, request, reply, audit, '200', 200, '报备成功', {
              pccId: right.pccId, rightsNo: right.thirdUniqueId
            })
          }
          const input = await audit.step('validate_link_request', () => parse(linkSchema, payload, 'INVALID_LINK_REQUEST'))
          audit.thirdUniqueId = input.rightsNo
          const link = await audit.step('issue_ticket', () => issueLink(prisma, input, audit))
          return writeResponse(prisma, request, reply, audit, '200', 200, '跳转地址签发成功', link)
        } catch (error) {
          const failure = error instanceof DajiaError ? error : new DajiaError('500', 'UNEXPECTED_ERROR')
          if (failure.code === '300') auditFailedAuthHeaders(audit, request.headers)
          audit.steps.push({ step: 'result', success: false, reason: failure.reason })
          const message = path === DAJIA_LINK && failure.code === '500' ? '跳转地址生成失败，请稍后重试' : failure.message
          return writeResponse(prisma, request, reply, audit, failure.code, 200, message, null)
        }
      })
    }

    const browserRoutes = [
      ['POST', '/exchange', 'H5_EXCHANGE'], ['GET', '/session', 'H5_SESSION'],
      ['GET', '/visit-cities', 'H5_SESSION'], ['POST', '/applications', 'H5_SUBMIT']
    ] as const
    for (const [method, path, event] of browserRoutes) {
      scope.route({
        method, url: DAJIA_H5_API + path, bodyLimit: MAX_BODY_SIZE, handler: async (request, reply) => {
          const audit = new DajiaAudit(request.id, event)
          try {
            if (method === 'POST' || request.headers.origin !== undefined) {
              await audit.step('verify_origin', async () => {
                if (request.headers.origin !== await h5Origin(prisma)) throw new DajiaError('403', 'INVALID_ORIGIN')
              })
            }
            if (path === '/exchange') {
              const { ticket } = await audit.step('parse_ticket', () =>
                parse(z.object({ ticket: credentialSchema }).strict(), request.body, 'INVALID_TICKET'))
              const token = await audit.step('exchange_ticket', () => exchangeTicket(prisma, ticket, audit))
              reply.setCookie(SESSION_COOKIE, token, {
                httpOnly: true, secure: request.headers.origin?.startsWith('https:') ?? true,
                sameSite: 'lax', path: DAJIA_H5_API, maxAge: SESSION_MS / 1000
              })
              return writeResponse(prisma, request, reply, audit, '200', 200, '页面已打开', null)
            }
            const token = request.cookies[SESSION_COOKIE]
            if (path === '/visit-cities') {
              const data = await audit.step('load_visit_cities', () => readVisitCities(prisma, token))
              return { code: '200', message: '成功', data }
            }
            if (path === '/session') {
              const session = await audit.step('load_form', () => readForm(prisma, token, audit))
              return writeResponse(prisma, request, reply, audit, '200', 200, '成功', session)
            }
            auditParams(audit, request.body)
            const input = await audit.step('validate_application', () => parse(formSchema, request.body, 'INVALID_APPLICATION'))
            const result = await submitForm(prisma, token, input, audit, writeAbiOrder)
            return writeResponse(prisma, request, reply, audit, '200', 200, '申请已提交', result)
          } catch (error) {
            const failure = error instanceof DajiaError ? error : new DajiaError('500', 'UNEXPECTED_ERROR')
            audit.steps.push({ step: 'result', success: false, reason: failure.reason })
            const prefix = 'PREFERRED_TIME_TOO_EARLY:'
            if (failure.reason.startsWith(prefix)) {
              const preferredTimeMin = failure.reason.slice(prefix.length)
              return writeResponse(prisma, request, reply, audit, failure.code, 400,
                '意向时间最早可选 ' + preferredTimeMin.slice(0, 10) + '（北京时间）', { preferredTimeMin })
            }
            return writeResponse(prisma, request, reply, audit, failure.code, Number(failure.code), browserMessage(failure), null)
          }
        }
      })
    }
  })
}

// 在现有管理后台鉴权插件内注册。
export function registerDajiaAdminRoutes(server: FastifyInstance, prisma: PrismaClient): void {
  server.get(ADMIN + '/config', async () => ({
    data: { allowedOrigins: allowedOrigins(), origin: await h5Origin(prisma).catch(() => null), path: DAJIA_H5_PATH }
  }))
  server.get(ADMIN + '/credentials', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (request.headers['x-dajia-admin'] !== 'credentials') {
      return reply.status(403).send({ error: '请从管理后台查看密钥配置' })
    }
    return { data: await credentialStatus(prisma) }
  })
  server.put(ADMIN + '/credentials', { bodyLimit: 4096 }, async (request, reply) => {
    const audit = new DajiaAudit(request.id, 'CREDENTIAL_UPDATE')
    reply.header('Cache-Control', 'no-store')
    try {
      // 同源后台请求附加此头。现有跨域预检白名单不允许该请求头。
      if (request.headers['x-dajia-admin'] !== 'credentials') throw new DajiaError('403', 'INVALID_ADMIN_HEADER')
      const patch = parse(credentialPatchSchema, request.body, 'INVALID_CREDENTIAL_FORMAT')
      for (const key of credentialKeys) {
        if (patch[key] !== undefined) audit.requestData[key + 'Provided'] = true
      }
      const data = await audit.step('save_credentials', () => saveCredentialConfig(prisma, patch))
      await audit.save(prisma, request.log, '200', 200, { message: '密钥配置已保存' })
      return { data }
    } catch (error) {
      const failure = error instanceof DajiaError ? error : new DajiaError('500', 'UNEXPECTED_ERROR')
      const messages: Record<string, string> = {
        INVALID_ADMIN_HEADER: '请从管理后台保存密钥配置',
        CREDENTIAL_MASTER_KEY_MISSING: '请设置原保护主密钥以读取并转换旧版密钥配置',
        CREDENTIAL_CONFIG_UNREADABLE: '当前密钥配置无法读取，请核对配置或原保护主密钥',
        NO_CREDENTIAL_CHANGES: '请至少填写一项需要修改的配置',
        INCOMPLETE_CREDENTIALS: '首次配置大家养老调用寰宇的接口时，需要填写渠道访问标识、签名密钥和接口 AES 密钥'
      }
      const message = failure.reason.includes(':callbackUrl')
        ? '请输入大家养老文档提供的测试或生产 HTTPS 回传地址'
        : failure.reason.includes(':callbackSystemCode')
        ? '回传系统编码须为 1 至 128 位字母、数字、点、下划线或连字符'
        : failure.reason.startsWith('INVALID_CREDENTIAL_FORMAT')
        ? '请核对渠道标识和密钥的格式或长度'
        : messages[failure.reason] ?? '保存失败，请稍后重试'
      audit.steps.push({ step: 'result', success: false, reason: failure.reason })
      await audit.save(prisma, request.log, failure.code, Number(failure.code), { message })
      return reply.status(Number(failure.code)).send({ error: message })
    }
  })
  server.put(ADMIN + '/config', async (request, reply) => {
    const audit = new DajiaAudit(request.id, 'CONFIG_UPDATE')
    try {
      if (request.headers['x-dajia-admin'] !== 'address') throw new DajiaError('403', 'INVALID_ADMIN_HEADER')
      const { origin } = parse(z.object({ origin: z.string().max(300) }).strict(), request.body, 'INVALID_CONFIG')
      const savedOrigin = await audit.step('save_config', () => setH5Origin(prisma, origin))
      audit.requestData.origin = savedOrigin
      return writeResponse(prisma, request, reply, audit, '200', 200, '配置已保存', { origin: savedOrigin, path: DAJIA_H5_PATH })
    } catch (error) {
      const failure = error instanceof DajiaError ? error : new DajiaError('500', 'UNEXPECTED_ERROR')
      const message = failure.reason === 'H5_ORIGIN_NOT_ALLOWED' ? '该域名不在部署环境允许范围内'
        : failure.code === '400' ? '请输入域名或 HTTPS 地址，域名后无需填写路径和参数'
        : failure.code === '403' ? '请从管理后台保存地址' : '地址保存失败，请稍后重试'
      audit.steps.push({ step: 'result', success: false, reason: failure.reason })
      await audit.save(prisma, request.log, failure.code, Number(failure.code), { message })
      return reply.status(Number(failure.code)).send({ error: message })
    }
  })
  server.get(ADMIN + '/callbacks', async (request, reply) => {
    const query = z.object({
      applicationNo: z.string().max(50).optional(), page: z.coerce.number().int().positive().safe().optional()
    }).safeParse(request.query)
    if (!query.success) return reply.status(400).send({ error: '回传任务查询条件不正确' })
    const [schema] = await prisma.$queryRaw<Array<{ available: boolean }>>`
      SELECT to_regclass('dajia_pension_callback_jobs') IS NOT NULL AS available
    `
    if (!schema.available) return reply.status(503).send({ error: '回传任务表尚未部署' })
    const number = query.data.applicationNo || null
    const pageSize = query.data.page === undefined ? 50 : 10
    const offset = BigInt((query.data.page ?? 1) - 1) * BigInt(pageSize)
    const rows = await prisma.$queryRaw<unknown[]>`
      SELECT a.application_no AS "applicationNo", j.event_status AS "eventStatus", j.state, j.attempts,
             j.next_attempt_at AS "nextAttemptAt",
             (j.event_status <> 'SUBMITTED' AND COALESCE(s.state, '') <> 'SUCCEEDED') AS "waitingForSubmitted",
             j.last_http_status AS "httpStatus", j.last_partner_code AS "partnerCode",
             j.last_error AS "lastError", j.partner_record_id AS "recordId"
      FROM dajia_pension_callback_jobs j JOIN dajia_pension_applications a ON a.id = j.application_id
      LEFT JOIN dajia_pension_callback_jobs s ON s.application_id = j.application_id AND s.event_status = 'SUBMITTED'
      WHERE (${number}::text IS NULL OR a.application_no = ${number})
      ORDER BY j.updated_at DESC, j.application_id, j.event_status
      LIMIT ${pageSize + 1} OFFSET ${offset}
    `
    return { data: rows.slice(0, pageSize), hasNextPage: rows.length > pageSize }
  })
  server.post(ADMIN + '/callbacks/retry', { bodyLimit: 1024 }, async (request, reply) => {
    if (request.headers['x-dajia-admin'] !== 'callback') {
      return reply.status(403).send({ error: '请从管理后台操作回传任务' })
    }
    const parsed = z.object({ applicationNo: z.string().min(1).max(50),
      eventStatus: z.enum(dajiaCallbackStatuses).default('SUBMITTED'),
      state: z.enum(['FAILED', 'UNKNOWN']), confirmedNotReceived: z.boolean().optional()
    }).strict().safeParse(request.body)
    if (!parsed.success) return reply.status(400).send({ error: '回传任务参数不正确' })
    const { applicationNo, eventStatus, state, confirmedNotReceived } = parsed.data
    if (state === 'UNKNOWN' && !confirmedNotReceived) {
      return reply.status(409).send({ error: '请先和大家养老确认该笔记录未入库' })
    }
    const updated = await prisma.$executeRaw`
      UPDATE dajia_pension_callback_jobs j
      SET state = 'PENDING', next_attempt_at = CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai',
          updated_at = CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'
      FROM dajia_pension_applications a
      WHERE j.application_id = a.id AND a.application_no = ${applicationNo}
        AND j.event_status = ${eventStatus} AND j.state = ${state}
    `
    if (!updated) return reply.status(409).send({ error: '任务状态已变化，请刷新后查看' })
    const audit = new DajiaAudit(request.id, 'CALLBACK_RETRY')
    audit.requestData.applicationNo = applicationNo
    audit.requestData.eventStatus = eventStatus
    audit.requestData.previousState = state
    return writeResponse(prisma, request, reply, audit, '200', 200, '已安排重发', { applicationNo })
  })
  server.get(ADMIN + '/logs', async (request, reply) => {
    const validated = z.object({
      event: z.string().max(32).optional(), code: z.string().max(8).optional(), thirdUniqueId: z.string().max(128).optional(),
      pccId: z.string().max(64).optional(), linkId: z.string().regex(H5_AUDIT_LINK_PATTERN).optional(),
      from: z.string().datetime({ offset: true }).optional(),
      to: z.string().datetime({ offset: true }).optional(), beforeId: z.string().regex(/^[0-9]{1,18}$/).optional()
    }).safeParse(request.query)
    if (!validated.success) return reply.status(400).send({ error: '查询条件不正确' })
    const { event, code, thirdUniqueId, pccId, linkId, from, to, beforeId } = validated.data
    const rows = await prisma.dajiaAudit.findMany({
      where: {
        event, code, thirdUniqueId, pccId, id: beforeId ? { lt: BigInt(beforeId) } : undefined,
        requestData: linkId ? { path: ['linkId'], equals: linkId } : undefined,
        createdAt: { gte: from ? new Date(from) : undefined, lt: to ? new Date(to) : undefined }
      },
      orderBy: { id: 'desc' }, take: 51
    })
    return {
      data: rows.slice(0, 50).map(row => ({ ...row, id: row.id.toString() })),
      nextBeforeId: rows.length > 50 ? rows[49].id.toString() : null
    }
  })
  server.put(ADMIN + '/applications/:id/status', async (request, reply) => {
    const audit = new DajiaAudit(request.id, 'APPLICATION_STATUS')
    try {
      const { id } = parse(z.object({ id: z.string().uuid() }), request.params, 'INVALID_APPLICATION_ID')
      const { status } = parse(z.object({ status: z.enum(['CANCEL', 'ABNORMAL_CANCEL', 'CONSUMED']) }).strict(),
        request.body, 'INVALID_APPLICATION_STATUS')
      Object.assign(audit.requestData, { applicationId: id, applicationStatus: status })
      const result = await audit.step('change_application_status', () => changeApplicationStatus(prisma, id, status, audit))
      return writeResponse(prisma, request, reply, audit, '200', 200, '状态已更新', { applicationId: result.applicationId, status: result.status })
    } catch (error) {
      const failure = error instanceof DajiaError ? error : new DajiaError('500', 'UNEXPECTED_ERROR')
      const message = failure.reason === 'ABI_ORDER_PENDING' ? '寰宇订单尚未确认，暂时无法更新申请状态' : failure.message
      return writeResponse(prisma, request, reply, audit, failure.code, Number(failure.code), message, null)
    }
  })
}

