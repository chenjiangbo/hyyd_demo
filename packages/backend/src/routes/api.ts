import { registerKnowledgeRoutes } from '../knowledge/routes.js'
import { lookupSpecialPrice, resolveExactDictionaryName, cleanIntentText, readTaikangIntent } from '../services/specialPrice.js'
import { findTaikangHuanyuChannelMapping } from '../taikangHuanyuChannelMapping.js'
import { ORDER_AI_FIELD_PROMPT_VERSION } from '../llm/orderAiExtraction.js'
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { PrismaClient, Prisma } from '@prisma/client'
import * as Minio from 'minio'
import { scheduleTranscription } from '../asr/transcribeScheduler.js'
import { broadcastAdmin } from './adminBus.js'
import { getEnv } from '../env.js'
import { extractOrderCandidate, resolveOrder, type OrderNoEntry } from '../lib/orderNoMatch.js'
import { dajiaStatusMonitoringAvailable, findInFlightDajiaApplication, syncDajiaAbiOrder } from '../dajia/abiStatus.js'
import { errorCode as dajiaErrorCode } from '../dajia/audit.js'
import { parseEscortDispatchTemplate } from '../lib/escortTemplateMatch.js'
import { parseChatTime } from '../lib/chatTimeParser.js'
import { getNativeChatCollectionConfig, getDisabledNativeChatEmployees } from '../services/nativeChatCollectionConfig.js'
import { registerNativeChatIngestRoutes } from './nativeChatIngest.js'
import { registerNativeChatDiscoveryRoutes } from './nativeChatDiscovery.js'
import { registerNativeChatAttachmentRoutes } from './nativeChatAttachments.js'
import { parseTaikangPoolEnteredAt } from '../taikangPoolTime.js'
import { extractKeyInfo, type KeyInfoMessage, type KeyInfoContext } from '../llm/keyInfoService.js'
import { structureMessages, type StructInput } from '../lib/messageStructure.js'
import { triggerOrderAiAnalysis } from '../jobs/orderAiSchedule.js'
import { storePetAnalysisImage } from '../services/petImageAnalysisStorage.js'
import { getRecordingPlaybackInfo } from '../audioTranscode.js'
import { ensureBOrderFormInstance } from '../bOrderForms.js'
import { saveCallAsBOrderCommunication } from '../callCommunicationRecord.js'
import {
  findHuanyuChannelProductById,
  findHuanyuChannelProductsByIds,
  findHuanyuHospitalById,
  findHuanyuDepartmentById,
  findHuanyuDoctorById,
  findHuanyuEscortById,
  findHuanyuDoctorIdsByName,
  findHuanyuDepartmentIdsByName,
  findHuanyuHospitalIdsByName,
  findHuanyuProductIdsByName,
  findHuanyuHospitalsByIds,
  findHuanyuDepartmentsByIds,
  findHuanyuDoctorsByIds,
  listHuanyuBdUsers,
  listHuanyuChannelProducts,
  listHuanyuChannels,
  listHuanyuEscorts,
  listHuanyuHospitalAddresses,
  listHuanyuHospitalDepartments,
  listHuanyuHospitalDoctors,
  listHuanyuHospitals,
  listHuanyuOrderStatuses
} from '../db/remoteDictionary.js'
import { huanyuBookingChannelTypes, huanyuDocumentTypes, huanyuExpertLevels, huanyuMedicareTypes } from '../dictionaries/huanyuOrder.js'
import { registerDictionaryManageRoutes } from './dictionaryManage.js'
import { registerEscortFeedbackRoutes } from './escortFeedbackRoutes.js'
import { applyOrderWorkflowEvent, getOrderWorkflow, initializeOrderWorkflow, type WorkflowEventInput } from '../workflow/serviceWorkflow.js'
import {
  pullHuanyuOrderFromMysqlByChannelOrderNo,
  pushHuanyuOrderToMysql,
  huanyuOrderExistsOnMysql,
  readRemoteOrderDocumentNo,
  readRemotePetOrder,
  updateHuanyuOrderDirectlyOnMysql,
  validatePetOrderFinancial,
  refreshRegistrationAssistFieldsFromMysql,
  REGISTRATION_ASSIST_REMOTE_AUTHORITATIVE_COLUMNS
} from '../huanyuMysqlPush.js'
import { previewHuanyuMasterSave, commitHuanyuMasterSave, type MasterSaveCreation, type MasterSaveResolution } from '../services/huanyuMasterSave.js'
import { buildMasterReview } from '../services/huanyuMasterResearch.js'
import { requestAbiRefund } from '../services/abiRefundService.js'
import { getHyhomeOrderSite } from '../services/hyhomeOrderSites.js'
import { scheduleOrderIdCardOcr } from '../services/orderIdCardOcr.js'
import { analyzeRegistrationProof, matchNativeRegistrationProofToOrders } from '../services/registrationProofService.js'
import { understandImage } from '../services/imageUnderstanding.js'
import { confirmPetImageOrder, dismissPetImage } from '../services/petImageConfirmation.js'
import { getOrderAiAutomationConfig, isImageAiEnabled } from '../services/orderAiAutomationConfig.js'
import { originalMedicalInfo, pinganMedicalSource } from '../services/pinganMedicalMatching.js'
import { readHealthMedical } from '../services/pinganHealthMedical.js'
import { readAiaMedical } from '../services/aiaAbiWorker.js'
import { createHash, randomUUID } from 'node:crypto'
import { formatShanghaiDateTime, parseShanghaiDateTime, shanghaiDateKey } from '../time/shanghaiTime.js'
import { isEmployeeAuthExemptPath } from '../employeeRequestAuth.js'
import {
  CreateOrderPayload,
  ClaimOrderPayload, 
  CreateMessagePayload, 
  CreateCallPayload, 
  CreateRecordingPayload, 
  CommandDonePayload,
  ApiResponse,
  Order,
  Message,
  Call,
  Command,
  OrderAggregate
} from '@huanyu/shared-types'

// 将 employee 挂载到 Fastify 实例请求上
declare module 'fastify' {
  interface FastifyRequest {
    employee?: {
      id: number
      name: string
      phone: string
      wechatId: string | null
      taikangAccount: string | null
      token: string
    }
  }
}

// 内存中维护的员工与其对应的 WebSocket 连接
// 员工ID -> { ext?: Socket, tray?: Socket }
export const activeConnections = new Map<number, { ext?: any; tray?: any }>()

// 内存中维护的员工 presence 状态（由插件 PRESENCE 心跳更新）
// 员工ID -> { taikangTabOpen, lastSeenAt }
// 注：原 mode 字段（pool_reader / worker）已无意义——插件现在只读个人池，
// 不再下发 mode，所以从类型里删掉。
export interface PresenceInfo {
  taikangTabOpen: boolean
  trackingPoolPageActive: boolean
  lastSeenAt: number
  // 泰康 token 保活状态（由插件 content script 定时探测后上报）
  tokenOk?: boolean | null
  tokenReason?: string | null
  tokenLastCheckAt?: number | null
}
export const presenceMap = new Map<number, PresenceInfo>()
export const extPresenceMap = new Map<number, Map<string, PresenceInfo>>()
export const EXT_HEARTBEAT_TIMEOUT_MS = 30_000

function latestPresence(infos: PresenceInfo[]): PresenceInfo | null {
  if (infos.length === 0) return null
  return infos.reduce((best, cur) => cur.lastSeenAt > best.lastSeenAt ? cur : best)
}

export function aggregateExtPresence(employeeId: number, now = Date.now()): PresenceInfo | null {
  const instances = [...(extPresenceMap.get(employeeId)?.values() ?? [])]
  if (instances.length === 0) return presenceMap.get(employeeId) ?? null

  const fresh = instances.filter((info) => now - info.lastSeenAt <= EXT_HEARTBEAT_TIMEOUT_MS)
  const scope = fresh.length > 0 ? fresh : instances
  const latest = latestPresence(scope)
  if (!latest) return null

  const tokenOkInstance = fresh.find((info) => info.tokenOk === true)
  const tokenFailInstances = fresh.filter((info) => info.tokenOk === false)
  const latestTokenFail = latestPresence(tokenFailInstances)
  const latestTokenInfo = latestPresence(fresh.filter((info) => info.tokenOk !== undefined && info.tokenOk !== null))

  return {
    taikangTabOpen: scope.some((info) => info.taikangTabOpen),
    trackingPoolPageActive: scope.some((info) => info.trackingPoolPageActive),
    lastSeenAt: latest.lastSeenAt,
    tokenOk: tokenOkInstance ? true : tokenFailInstances.length > 0 ? false : null,
    tokenReason: tokenOkInstance ? null : latestTokenFail?.tokenReason ?? null,
    tokenLastCheckAt: tokenOkInstance?.tokenLastCheckAt ?? latestTokenInfo?.tokenLastCheckAt ?? null
  }
}

export function setExtPresenceInstance(employeeId: number, instanceId: string, patch: Partial<PresenceInfo>): PresenceInfo {
  const byInstance = extPresenceMap.get(employeeId) ?? new Map<string, PresenceInfo>()
  const prev = byInstance.get(instanceId)
  const next: PresenceInfo = {
    taikangTabOpen: patch.taikangTabOpen ?? prev?.taikangTabOpen ?? false,
    trackingPoolPageActive: patch.trackingPoolPageActive ?? prev?.trackingPoolPageActive ?? false,
    lastSeenAt: patch.lastSeenAt ?? prev?.lastSeenAt ?? Date.now(),
    tokenOk: patch.tokenOk !== undefined ? patch.tokenOk : prev?.tokenOk ?? null,
    tokenReason: patch.tokenReason !== undefined ? patch.tokenReason : prev?.tokenReason ?? null,
    tokenLastCheckAt: patch.tokenLastCheckAt !== undefined ? patch.tokenLastCheckAt : prev?.tokenLastCheckAt ?? null
  }
  byInstance.set(instanceId, next)
  extPresenceMap.set(employeeId, byInstance)
  const aggregate = aggregateExtPresence(employeeId)
  if (aggregate) presenceMap.set(employeeId, aggregate)
  return next
}

export function deleteExtPresenceInstance(employeeId: number, instanceId: string): void {
  const byInstance = extPresenceMap.get(employeeId)
  if (!byInstance) return
  byInstance.delete(instanceId)
  if (byInstance.size === 0) {
    extPresenceMap.delete(employeeId)
    presenceMap.delete(employeeId)
    return
  }
  const aggregate = aggregateExtPresence(employeeId)
  if (aggregate) presenceMap.set(employeeId, aggregate)
}

// Tray 桌面端没有 WebSocket（纯 REST），靠它每 5s 轮询 /api/v1/me/presence 当心跳。
// 这里记录每个员工最近一次该轮询的时间戳，给管理后台判断"Tray 是否在线"。
// 员工ID -> 最近一次 /me/presence 命中的毫秒时间戳
export const trayRestSeenMap = new Map<number, number>()

// 移动端 App 没有可靠常驻 WS：前台服务高频上报，WorkManager 至少每 15 分钟执行一次。
// Android/厂商系统可能暂停后台任务，因此这里表达“状态建议”，不把短暂断心跳直接当故障。
export const mobileSeenMap = new Map<number, { lastSeenAt: number; source: string }>()
const MOBILE_ACTIVE_WINDOW_MS = 2 * 60_000
const MOBILE_BACKGROUND_WINDOW_MS = 30 * 60_000
const MOBILE_RUNTIME_FRESH_MS = 90_000

class MobileHeartbeatValidationError extends Error {}

function markMobileSeen(employeeId: number, source: string) {
  mobileSeenMap.set(employeeId, { lastSeenAt: Date.now(), source })
}

type MatchedOrderPhone = {
  id: number
  source_order_no: string
  customer_name: string | null
  status: string | null
  updated_at: Date
  application_no: string | null
}

type ApplicationMatch = {
  applicationNo: string | null
  orderId: number | null
}

type WorkbenchLane = 'todo' | 'doing' | 'await_backfill' | 'done'
type ServiceStage = 'claimed' | 'communicating' | 'delivering' | 'settlement' | 'closing'

// 工作台只认寰宇订单详情 HY_FACT_DDCX_NEW.DD_state 的这四个状态。
// 不再把泰康/B 端原始状态映射到工作台泳道，其他寰宇状态也不挤进这四列。
const HUANYU_WORKBENCH_LANES: Readonly<Record<string, WorkbenchLane>> = {
  '待跟进': 'todo',
  '待预约': 'doing',
  '待交付': 'await_backfill',
  '预约完成待支付': 'done'
}

function stringOrNull(value: unknown): string | null {
  if (value == null) return null
  const text = String(value).trim()
  return text || null
}

function taikangOrderStateNameOf(raw: Record<string, unknown>, fallback: unknown): string {
  return (
    stringOrNull(raw.taikangOrderStateName) ??
    stringOrNull(raw.orderStateName) ??
    stringOrNull(raw.status) ??
    stringOrNull(fallback) ??
    '未知'
  )
}

function taikangOrderStateOf(raw: Record<string, unknown>, fallback: unknown): string | null {
  return stringOrNull(raw.taikangOrderState) ?? stringOrNull(raw.orderState) ?? stringOrNull(fallback)
}

function deriveWorkbenchLane(huanyuOrderStatus: string | null): WorkbenchLane | null {
  return huanyuOrderStatus ? HUANYU_WORKBENCH_LANES[huanyuOrderStatus] ?? null : null
}

function deriveServiceStage(lane: WorkbenchLane | null): ServiceStage | null {
  switch (lane) {
    case 'todo':
      return 'communicating'
    case 'doing':
      return 'delivering'
    case 'await_backfill':
      return 'settlement'
    case 'done':
      return 'closing'
    default:
      return null
  }
}

export function normalizeEmployeeCode(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.trim()
}

function normalizeConversationNameForDedupe(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim()
}

function normalizeMessageContentForDedupe(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/[，。！？；：、,.!?;:"'“”‘’（）()【】[\]《》<>…~·]/g, '')
}

function hashDedupePart(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export async function ensureEmployeeByCode(prisma: PrismaClient, employeeCode: string) {
  const code = normalizeEmployeeCode(employeeCode)
  if (!code) throw new Error('员工 ID 为空')
  return prisma.employee.upsert({
    where: { token: code },
    update: {},
    create: {
      name: code,
      phone: '',
      token: code
    }
  })
}

export function normalizeTaikangAccount(raw: unknown): string {
  const account = typeof raw === 'string' ? raw.trim() : ''
  if (!/^[A-Za-z0-9_.@-]{1,64}$/.test(account)) return ''
  return account
}

export async function findEmployeeByTaikangAccount(prisma: PrismaClient, taikangAccount: string) {
  const account = normalizeTaikangAccount(taikangAccount)
  if (!account) return { status: 'invalid' as const, employee: null }

  const employees = await prisma.employee.findMany({
    where: { taikangAccount: account },
    take: 2,
  })
  if (employees.length === 1) return { status: 'ok' as const, employee: employees[0] }
  if (employees.length === 0) return { status: 'not_found' as const, employee: null }
  return { status: 'ambiguous' as const, employee: null }
}

export function registerApiRoutes(
  fastify: FastifyInstance,
  prisma: PrismaClient,
  minioClient: Minio.Client,
  minioPublicClient: Minio.Client = minioClient
) {
  registerKnowledgeRoutes(fastify, '/api/v1/knowledge')
  const env = getEnv()

  function applicationNosForConversationMatch(rawJson: unknown): string[] {
    const raw = (rawJson ?? {}) as Record<string, unknown>
    // 客户会话只匹配泰康界面的"申请号"字段：rawJson.crmApplyNo（OD... / fwyy...）。
    // COD/sourceOrderNo 是订单生命周期粒度，CCOD/applyNo 不是现场备注使用的申请号，均不参与客户会话自动匹配。
    return [raw.crmApplyNo].filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
  }

  async function matchOrderByPhone(phone: string): Promise<MatchedOrderPhone | null> {
    const normPhone = (phone ?? '').replace(/\D/g, '')
    if (!normPhone) return null

    const matched = await prisma.$queryRaw<MatchedOrderPhone[]>`
      SELECT
             id,
             source_order_no,
             customer_name,
             status,
             updated_at,
             raw_json->>'crmApplyNo' AS application_no
        FROM orders
       WHERE (
           regexp_replace(COALESCE(customer_phone, ''), '\D', '', 'g') = ${normPhone}
           OR EXISTS (
             SELECT 1
               FROM jsonb_each_text(COALESCE(detail_json->'recommendations', '{}'::jsonb)) AS rec(key, value)
              WHERE rec.key ~* '(phone|mobile)'
                AND regexp_replace(COALESCE(rec.value, ''), '\D', '', 'g') = ${normPhone}
           )
         )
       ORDER BY updated_at DESC
       LIMIT 1
    `
    return matched[0] ?? null
  }

  async function resolveConfirmedApplication(
    employeeId: number,
    candidate: string
  ): Promise<ApplicationMatch | null> {
    const confirmedRef = await prisma.unmatchedOrderRef.findUnique({
      where: { employee_candidate: { employeeId, candidate } },
      select: { status: true, resolvedOrderId: true, resolvedApplicationNo: true }
    })
    if (confirmedRef?.status !== 'confirmed') return null
    const applicationNo = confirmedRef.resolvedApplicationNo
    if (applicationNo) {
      const appOrders = await prisma.order.findMany({
        where: { rawJson: { path: ['crmApplyNo'], equals: applicationNo } },
        select: { id: true }
      })
      return { applicationNo, orderId: appOrders.length === 1 ? appOrders[0].id : null }
    }
    if (!confirmedRef.resolvedOrderId) return null
    const order = await prisma.order.findFirst({
      where: { id: confirmedRef.resolvedOrderId },
      select: { id: true, rawJson: true }
    })
    if (!order) return null
    const legacyApplicationNo = applicationNosForConversationMatch(order.rawJson)[0] ?? null
    if (!legacyApplicationNo) return { applicationNo: null, orderId: order.id }
    const appOrderCount = await prisma.order.count({
      where: { rawJson: { path: ['crmApplyNo'], equals: legacyApplicationNo } }
    })
    return { applicationNo: legacyApplicationNo, orderId: appOrderCount === 1 ? order.id : null }
  }

  async function resolveApplicationForCandidate(
    employeeId: number,
    channel: string,
    conversationName: string,
    candidateRaw: string,
    candidateKind: string,
    screenshotOssKey: string | null,
    capturedAt: Date
  ): Promise<ApplicationMatch | null> {
    const confirmed = await resolveConfirmedApplication(employeeId, candidateRaw)
    if (confirmed) {
      fastify.log.info(`申请号候选已人工确认: “${candidateRaw}” → application=${confirmed.applicationNo ?? '-'} order=${confirmed.orderId ?? '-'}`)
      return confirmed
    }

    const orders = await prisma.order.findMany({
      select: { id: true, rawJson: true, customerName: true }
    })
    const appToOrders = new Map<string, typeof orders>()
    for (const order of orders) {
      for (const appNo of applicationNosForConversationMatch(order.rawJson)) {
        const arr = appToOrders.get(appNo) ?? []
        arr.push(order)
        appToOrders.set(appNo, arr)
      }
    }

    let fakeId = 1
    const fakeIdToApp = new Map<number, string>()
    const entries: OrderNoEntry[] = Array.from(appToOrders.entries()).map(([appNo, appOrders]) => {
      const id = fakeId++
      fakeIdToApp.set(id, appNo)
      return {
        orderId: id,
        nos: [appNo],
        name: appOrders.map((o) => o.customerName).find(Boolean) ?? null
      }
    })

    const r = resolveOrder(candidateRaw, entries, 2, conversationName)
    if (r.status === 'matched') {
      const applicationNo = fakeIdToApp.get(r.orderId) ?? null
      if (!applicationNo) return null
      const appOrders = appToOrders.get(applicationNo) ?? []
      const orderId = appOrders.length === 1 ? appOrders[0].id : null
      fastify.log.info(
        `申请号解析命中: “${candidateRaw}” → ${applicationNo}（订单数 ${appOrders.length}，距离 ${r.dist}）`
      )
      return { applicationNo, orderId }
    }

    const reason = r.status === 'ambiguous' ? 'ambiguous' : r.status === 'name_mismatch' ? 'name_mismatch' : 'no_match'
    const bestDist = r.status === 'name_mismatch' ? r.dist : r.bestDist
    const candidateOrderIds =
      r.status === 'ambiguous'
        ? r.orderIds.flatMap((id) => appToOrders.get(fakeIdToApp.get(id) ?? '')?.map((o) => o.id) ?? [])
        : undefined

    await prisma.unmatchedOrderRef.upsert({
      where: { employee_candidate: { employeeId, candidate: candidateRaw } },
      create: {
        employeeId,
        channel,
        conversationName,
        candidate: candidateRaw,
        candidateKind,
        reason,
        bestDist,
        candidateOrderIds,
        screenshotOssKey,
        capturedAt
      },
      update: {
        seenCount: { increment: 1 },
        conversationName,
        reason,
        bestDist,
        candidateOrderIds: candidateOrderIds ?? Prisma.JsonNull,
        screenshotOssKey,
        capturedAt
      }
    })
    return null
  }
  
  // 1. 鉴权 Hook
  fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    // 平安采集单独依据订单里的当前处理人 ID 归属，不使用员工请求头体系。
    if (isEmployeeAuthExemptPath(request.url)) {
      return
    }

    const employeeCode = normalizeEmployeeCode(request.headers['x-employee-code'])
    if (!employeeCode) {
      reply.status(401).send({ error: '缺少 X-Employee-Code 请求头' })
      return
    }

    request.employee = await ensureEmployeeByCode(prisma, employeeCode)
  })

  registerNativeChatIngestRoutes(fastify, prisma)
  registerNativeChatDiscoveryRoutes(fastify, prisma)
  registerNativeChatAttachmentRoutes(fastify, prisma, minioClient, minioPublicClient)

  // 2. 健康检查接口
  fastify.get('/health', async () => {
    return { status: 'OK', timestamp: new Date().toISOString() }
  })

  // 2.1 员工登录接口（用工号密码换取身份会话）
  fastify.post('/api/v1/login', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body ?? {}) as { username?: string; employeeCode?: string; account?: string; password?: string }
    const user = (body.username || body.employeeCode || body.account || '').trim()
    const pwd = (body.password || '').trim()

    if (!user || !pwd) {
      return reply.status(400).send({ error: '工号和密码不能为空' })
    }

    const emp = await prisma.employee.findUnique({
      where: { token: user }
    })

    if (!emp) {
      return reply.status(401).send({ error: '用户名或密码错误' })
    }

    if (emp.enabled === 0) {
      return reply.status(403).send({ error: '账号已被停用，请联系管理员' })
    }

    // 前台登录强制输入明文：现场计算 MD5（彻底杜绝拿 MD5 密文直接登录的哈希传递漏洞）
    const inputMd5 = createHash('md5').update(pwd).digest('hex').toLowerCase()

    const storedPwd = (emp.password || '').trim()
    // 数据库中必须严格是 32 位 MD5 密文，拒绝任何明文存储或非合规数据
    if (!storedPwd || !/^[a-f0-9]{32}$/i.test(storedPwd)) {
      request.log.warn(`[Auth] 员工 ${emp.token} 数据库密码未加密或格式不合规，已拒绝登录`)
      return reply.status(401).send({ error: '用户名或密码错误' })
    }

    if (inputMd5 !== storedPwd.toLowerCase()) {
      return reply.status(401).send({ error: '用户名或密码错误' })
    }

    return reply.send({
      data: {
        id: emp.id,
        employeeCode: emp.token,
        displayName: emp.name || emp.token,
        token: emp.token
      }
    })
  })

  // 2.2 修改密码接口
  fastify.post('/api/v1/me/password', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = (request.body ?? {}) as any
    const empCode = request.headers['x-employee-code'] || parsed.employeeCode || request.employee?.token
    if (!empCode) {
      return reply.status(401).send({ error: '未登录或缺少工号信息' })
    }

    const { oldPassword, newPassword } = parsed
    const oldPwd = String(oldPassword || '').trim()
    const newPwd = String(newPassword || '').trim()

    if (!oldPwd || !newPwd) {
      return reply.status(400).send({ error: '旧密码和新密码不能为空' })
    }

    const emp = await prisma.employee.findUnique({
      where: { token: String(empCode).trim() }
    })

    if (!emp) {
      return reply.status(401).send({ error: '未找到当前登录用户' })
    }

    // 旧密码强制视为明文输入，现场计算 MD5
    const inputOldMd5 = createHash('md5').update(oldPwd).digest('hex').toLowerCase()

    const storedPwd = (emp.password || '').trim()
    if (!storedPwd || !/^[a-f0-9]{32}$/i.test(storedPwd)) {
      return reply.status(400).send({ error: '原账号密码未加密或未设置，请联系管理员重置' })
    }

    if (inputOldMd5 !== storedPwd.toLowerCase()) {
      return reply.status(400).send({ error: '旧密码输入不正确' })
    }

    // 新密码强制视为明文输入，计算 MD5 入库，确保数据库保存严格为 32 位密文
    const newMd5 = createHash('md5').update(newPwd).digest('hex').toLowerCase()

    if (newMd5 === storedPwd.toLowerCase()) {
      return reply.status(400).send({ error: '新密码不能与旧密码相同' })
    }

    await prisma.employee.update({
      where: { id: emp.id },
      data: { password: newMd5 }
    })

    return reply.send({ ok: true, message: '密码修改成功' })
  })

  fastify.get('/api/v1/me', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({
      data: {
        id: request.employee.id,
        employeeCode: request.employee.token,
        displayName: request.employee.name
      }
    })
  })

  fastify.get('/api/v1/pet/order-site-config', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: { site: await getHyhomeOrderSite(prisma) } })
  })

  // 订单业务轨迹：页面只读取订单实例，首次读取会依据服务类型初始化必选步骤。
  fastify.get<{ Params: { id: string } }>('/api/v1/orders/:id/workflow', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderId = Number(request.params.id)
    if (!Number.isInteger(orderId) || orderId <= 0) return reply.status(400).send({ error: '订单 ID 无效' })
    const workflow = await getOrderWorkflow(prisma, orderId)
    if (!workflow) return reply.status(404).send({ error: '订单不存在' })
    return reply.send({ data: workflow })
  })

  // B 端阶段表单：每个订单按服务类型绑定一个不可变模板快照，阶段数据按 Tab 独立存入 JSONB。
  fastify.get<{ Params: { id: string } }>('/api/v1/orders/:id/forms', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderId = Number(request.params.id)
    if (!Number.isInteger(orderId) || orderId <= 0) return reply.status(400).send({ error: '订单 ID 无效' })
    const workflow = await getOrderWorkflow(prisma, orderId)
    if (!workflow) return reply.status(404).send({ error: '订单不存在' })
    const formInstance = await ensureBOrderFormInstance(prisma, workflow, request.employee.id)
    if (!formInstance) return reply.send({ data: { operationId: workflow.operationId, templateId: null, tabs: [] } })
    const tabData = await prisma.$queryRaw<Array<{ tab_code: string; tab_name: string; data_json: unknown; status: string; updated_at: Date }>>`
      SELECT tab_code, tab_name, data_json, status, updated_at
      FROM b_order_form_tab_data WHERE form_instance_id = ${formInstance.instanceId} ORDER BY id
    `
    return reply.send({ data: { operationId: workflow.operationId, templateId: Number(formInstance.templateId), instanceId: Number(formInstance.instanceId), tabs: tabData } })
  })

  fastify.get<{ Params: { id: string } }>('/api/v1/orders/:id/forms/communication', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderId = Number(request.params.id)
    if (!Number.isInteger(orderId) || orderId <= 0) return reply.status(400).send({ error: '订单 ID 无效' })
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true } })
    if (!order) return reply.status(404).send({ error: '订单不存在' })
    const rows = await prisma.$queryRaw<Array<{ records: unknown }>>`
      SELECT d.data_json->'communication.records' AS records
      FROM b_order_operations o
      JOIN b_order_form_instances i ON i.operation_id = o.id AND i.status <> 'void'
      JOIN b_order_form_tab_data d ON d.form_instance_id = i.id AND d.tab_code = 'communication'
      WHERE o.order_id = ${orderId}
      ORDER BY i.updated_at DESC, i.id DESC
      LIMIT 1
    `
    return reply.send({ data: Array.isArray(rows[0]?.records) ? rows[0]!.records : [] })
  })

  fastify.patch<{ Params: { id: string }; Body: { tabCode?: string; data?: Record<string, unknown>; action?: 'save' | 'submit' } }>('/api/v1/orders/:id/forms', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderId = Number(request.params.id)
    const { tabCode, data, action = 'save' } = request.body ?? {}
    if (!Number.isInteger(orderId) || orderId <= 0) return reply.status(400).send({ error: '订单 ID 无效' })
    if (!tabCode || !data || typeof data !== 'object' || Array.isArray(data)) return reply.status(400).send({ error: '表单阶段数据无效' })
    if (!['save', 'submit'].includes(action)) return reply.status(400).send({ error: '保存操作无效' })
    const workflow = await getOrderWorkflow(prisma, orderId)
    if (!workflow) return reply.status(404).send({ error: '订单不存在' })
    const instanceRows = await prisma.$queryRaw<Array<{ instance_id: bigint }>>`
      SELECT i.id AS instance_id
      FROM b_order_form_instances i
      WHERE i.operation_id = ${workflow.operationId} AND i.status <> 'void'
      ORDER BY i.updated_at DESC, i.id DESC LIMIT 1
    `
    if (!instanceRows.length) return reply.status(409).send({ error: '表单实例尚未初始化，请重新打开订单后再保存' })
    const formInstanceId = instanceRows[0]!.instance_id
    const tabRows = await prisma.$queryRaw<Array<{ id: bigint }>>`
      SELECT id FROM b_order_form_tab_data WHERE form_instance_id = ${formInstanceId} AND tab_code = ${tabCode}
    `
    if (!tabRows.length) return reply.status(400).send({ error: '当前服务类型没有此表单阶段' })
    const result = await prisma.$transaction(async (tx) => {
      const current = await tx.$queryRaw<Array<{ id: bigint }>>`
        SELECT id FROM b_order_form_instances WHERE id = ${formInstanceId} FOR UPDATE
      `
      if (!current.length) throw new Error('表单实例不存在')
      let dataToSave = data
      if (tabCode === 'communication' && Array.isArray(data['communication.records'])) {
        const currentTab = await tx.$queryRaw<Array<{ data_json: Record<string, unknown> }>>`
          SELECT data_json FROM b_order_form_tab_data
          WHERE form_instance_id = ${formInstanceId} AND tab_code = 'communication' FOR UPDATE
        `
        const currentRecords = currentTab[0]?.data_json?.['communication.records']
        const submittedRecords = data['communication.records'] as Array<Record<string, unknown>>
        const mergedByCallId = new Map<number, Record<string, unknown>>()
        for (const record of submittedRecords) {
          const callId = Number(record.sourceCallId)
          if (callId > 0) mergedByCallId.set(callId, record)
        }
        if (Array.isArray(currentRecords)) {
          for (const record of currentRecords as Array<Record<string, unknown>>) {
            const callId = Number(record.sourceCallId)
            if (callId > 0 && record.aiGenerated === true) mergedByCallId.set(callId, record)
          }
        }
        const manualRecords = submittedRecords.filter((record) => {
          const callId = Number(record.sourceCallId)
          return !Number.isFinite(callId) || callId <= 0
        })
        const mergedRecords = [...manualRecords, ...mergedByCallId.values()]
          .sort((a, b) => String(a.time ?? '').localeCompare(String(b.time ?? '')))
        dataToSave = { ...data, 'communication.records': mergedRecords }
      }
      const savedRows = await tx.$queryRaw<Array<{ id: bigint; tab_data_id: bigint; data_json: Record<string, unknown> }>>`
        UPDATE b_order_form_tab_data
        SET data_json = data_json || ${JSON.stringify(dataToSave)}::jsonb,
            status = ${action === 'submit' ? 'completed' : 'draft'},
            last_edited_by_employee_id = ${request.employee!.id}, updated_at = now()
        WHERE form_instance_id = ${formInstanceId} AND tab_code = ${tabCode}
        RETURNING id, id AS tab_data_id, data_json
      `
      if (!savedRows.length) return null
      const savedData = savedRows[0]!.data_json
      const tabMetaRows = await tx.$queryRaw<Array<{ id: bigint; template_id: bigint }>>`
        SELECT t.id, t.template_id FROM b_order_form_tabs t
        JOIN b_order_form_instances i ON i.template_id = t.template_id
        WHERE i.id = ${formInstanceId} AND t.code = ${tabCode}
      `
      for (const [fieldCode, fieldValue] of Object.entries(dataToSave)) {
        const isRows = Array.isArray(fieldValue)
        await tx.$executeRaw`
          INSERT INTO b_order_form_fields (tab_id, code, label, data_type, storage_kind, sort_order, status)
          VALUES (${tabMetaRows[0]!.id}, ${fieldCode}, ${fieldCode}, ${isRows ? 'json' : 'json'}, ${isRows ? 'row_group' : 'scalar'}, 10, 'active')
          ON CONFLICT (tab_id, code) DO UPDATE SET storage_kind = EXCLUDED.storage_kind, data_type = EXCLUDED.data_type
        `
        if (isRows) {
          const rows = fieldValue as unknown[]
          await tx.$executeRaw`
            UPDATE b_order_form_rows SET row_status = 'void', updated_by_employee_id = ${request.employee!.id}, updated_at = now()
            WHERE tab_data_id = ${savedRows[0]!.tab_data_id} AND row_group_code = ${fieldCode} AND row_no > ${rows.length}
          `
          for (let index = 0; index < rows.length; index += 1) {
            await tx.$executeRaw`
              INSERT INTO b_order_form_rows (tab_data_id, row_group_code, row_no, row_status, row_data_json, created_by_employee_id, updated_by_employee_id)
              VALUES (${savedRows[0]!.tab_data_id}, ${fieldCode}, ${index + 1}, 'active', ${JSON.stringify(rows[index])}::jsonb, ${request.employee!.id}, ${request.employee!.id})
              ON CONFLICT (tab_data_id, row_group_code, row_no) DO UPDATE
                SET row_status = 'active', row_data_json = EXCLUDED.row_data_json,
                    updated_by_employee_id = EXCLUDED.updated_by_employee_id, updated_at = now()
            `
          }
        }
      }
      const revisionRows = await tx.$queryRaw<Array<{ next_no: number }>>`
        SELECT COALESCE(MAX(revision_no), 0)::int + 1 AS next_no
        FROM b_order_form_revisions WHERE form_instance_id = ${formInstanceId}
      `
      const snapshotRows = await tx.$queryRaw<Array<{ tab_code: string; data_json: Record<string, unknown> }>>`
        SELECT tab_code, data_json FROM b_order_form_tab_data
        WHERE form_instance_id = ${formInstanceId} ORDER BY id
      `
      const snapshot = Object.fromEntries(snapshotRows.map((row) => [row.tab_code, row.data_json]))
      await tx.$executeRaw`
        INSERT INTO b_order_form_revisions (form_instance_id, revision_no, action, snapshot_json, changed_fields_json, operated_by_employee_id)
        VALUES (${formInstanceId}, ${revisionRows[0]!.next_no}, ${action}, ${JSON.stringify(snapshot)}::jsonb,
                ${JSON.stringify(Object.keys(data))}::jsonb, ${request.employee!.id})
      `
      if (action === 'submit') {
        const incompleteRows = await tx.$queryRaw<Array<{ has_incomplete: boolean }>>`
          SELECT EXISTS (
            SELECT 1 FROM b_order_form_tab_data d
            JOIN b_order_form_tabs t ON t.id = d.tab_id
            WHERE d.form_instance_id = ${formInstanceId}
              AND t.is_required = true AND d.status <> 'completed'
          ) AS has_incomplete
        `
        if (!incompleteRows[0]!.has_incomplete) {
          await tx.$executeRaw`
            UPDATE b_order_form_instances SET status = 'submitted', submitted_by_employee_id = ${request.employee!.id}, submitted_at = now(), updated_at = now()
            WHERE id = ${formInstanceId}
          `
        }
      } else {
        await tx.$executeRaw`
          UPDATE b_order_form_instances SET status = 'draft', submitted_by_employee_id = NULL, submitted_at = NULL, updated_at = now()
          WHERE id = ${formInstanceId}
        `
      }
      return savedData
    })
    if (!result) return reply.status(404).send({ error: '表单阶段不存在' })
    return reply.send({ data: { tabCode, data: result, status: action === 'submit' ? 'completed' : 'draft' } })
  })

  // 仅接收已被表单、AI 或人工确认的事实事件；不允许客户端直接创建任意服务包。
  fastify.post<{ Params: { id: string } }>('/api/v1/orders/:id/workflow/events', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderId = Number(request.params.id)
    if (!Number.isInteger(orderId) || orderId <= 0) return reply.status(400).send({ error: '订单 ID 无效' })
    const body = (request.body ?? {}) as Partial<WorkflowEventInput>
    if (typeof body.code !== 'string' || !body.code.trim()) return reply.status(400).send({ error: '缺少业务事件 code' })
    if (!['form', 'ai', 'manual'].includes(String(body.source))) return reply.status(400).send({ error: '业务事件 source 无效' })
    const source = body.source as WorkflowEventInput['source']
    const huanyuOrderNo = typeof body.huanyuOrderNo === 'string' && body.huanyuOrderNo.trim() ? body.huanyuOrderNo.trim() : null
    if (body.confidence != null && (typeof body.confidence !== 'number' || body.confidence < 0 || body.confidence > 1)) {
      return reply.status(400).send({ error: '置信度必须在 0 到 1 之间' })
    }
    if (body.occurrenceNo != null && (!Number.isInteger(body.occurrenceNo) || body.occurrenceNo < 1)) {
      return reply.status(400).send({ error: '服务包序号无效' })
    }
    try {
      const workflow = await applyOrderWorkflowEvent(prisma, orderId, {
        code: body.code.trim(),
        source,
        huanyuOrderNo,
        sourceRef: typeof body.sourceRef === 'string' ? body.sourceRef : null,
        confidence: body.confidence ?? null,
        evidence: body.evidence,
        note: typeof body.note === 'string' ? body.note : null,
        occurrenceNo: body.occurrenceNo,
        occurredAt: typeof (body as any).occurredAt === 'string' ? (body as any).occurredAt : null,
        plannedAt: typeof (body as any).plannedAt === 'string' ? (body as any).plannedAt : null
      })
      if (!workflow) return reply.status(404).send({ error: '订单不存在' })
      return reply.send({ data: workflow })
    } catch (error) {
      const message = error instanceof Error ? error.message : '业务步骤更新失败'
      return reply.status(400).send({ error: message })
    }
  })

  // 寰宇订单下拉字典：仅调用 remoteDictionary 中固定的参数化 SELECT。
  fastify.get<{ Querystring: { q?: string; currentId?: string } }>('/api/v1/dictionaries/huanyu/channels', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const options = await listHuanyuChannels(request.query.q, request.query.currentId)
    return reply.send({ data: options })
  })

  fastify.get<{ Querystring: { channelId?: string; q?: string; currentId?: string } }>('/api/v1/dictionaries/huanyu/channel-products', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const options = await listHuanyuChannelProducts(request.query.channelId, request.query.q, request.query.currentId)
    return reply.send({ data: options })
  })

  // 寰宇订单预约渠道类型为后端固定字典，不连接远端数据库。
  fastify.get('/api/v1/dictionaries/huanyu/booking-channel-types', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: huanyuBookingChannelTypes() })
  })

  fastify.get('/api/v1/dictionaries/huanyu/order-statuses', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: await listHuanyuOrderStatuses() })
  })

  // 寰宇订单证件类型为后端固定字典，id 与展示名称一致。
  fastify.get('/api/v1/dictionaries/huanyu/document-types', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: huanyuDocumentTypes() })
  })

  // 寰宇订单医保类型为后端固定字典，id 与展示名称一致。
  fastify.get('/api/v1/dictionaries/huanyu/medicare-types', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: huanyuMedicareTypes() })
  })

  fastify.get<{ Querystring: { q?: string; currentId?: string } }>('/api/v1/dictionaries/huanyu/bd-users', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const options = await listHuanyuBdUsers(request.query.q, request.query.currentId)
    return reply.send({ data: options })
  })

  fastify.get<{ Querystring: { q?: string; currentId?: string } }>('/api/v1/dictionaries/huanyu/hospitals', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: await listHuanyuHospitals(request.query.q, request.query.currentId) })
  })

  fastify.get<{ Params: { id: string } }>('/api/v1/dictionaries/huanyu/hospitals/:id', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const item = await findHuanyuHospitalById(request.params.id)
    return reply.send({ data: item })
  })

  fastify.get<{ Querystring: { hospitalId?: string; q?: string; currentId?: string } }>('/api/v1/dictionaries/huanyu/hospital-addresses', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: await listHuanyuHospitalAddresses(request.query.hospitalId, request.query.q, request.query.currentId) })
  })

  fastify.get<{ Querystring: { hospitalId?: string; q?: string; currentId?: string } }>('/api/v1/dictionaries/huanyu/hospital-departments', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: await listHuanyuHospitalDepartments(request.query.hospitalId, request.query.q, request.query.currentId) })
  })

  fastify.get<{ Params: { id: string } }>('/api/v1/dictionaries/huanyu/departments/:id', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const item = await findHuanyuDepartmentById(request.params.id)
    return reply.send({ data: item })
  })

  fastify.get<{ Querystring: { hospitalId?: string; departmentId?: string; q?: string; currentId?: string } }>('/api/v1/dictionaries/huanyu/hospital-doctors', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: await listHuanyuHospitalDoctors(request.query.hospitalId, request.query.departmentId, request.query.q, request.query.currentId) })
  })

  fastify.get<{ Params: { id: string } }>('/api/v1/dictionaries/huanyu/doctors/:id', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const item = await findHuanyuDoctorById(request.params.id)
    return reply.send({ data: item })
  })

  fastify.get<{ Querystring: { q?: string } }>('/api/v1/dictionaries/huanyu/expert-levels', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: huanyuExpertLevels(request.query.q) })
  })

  fastify.get<{ Querystring: { q?: string; currentId?: string } }>('/api/v1/dictionaries/huanyu/escorts', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: await listHuanyuEscorts(request.query.q, request.query.currentId) })
  })

  fastify.get<{ Params: { id: string } }>('/api/v1/dictionaries/huanyu/escorts/:id', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const item = await findHuanyuEscortById(request.params.id)
    return reply.send({ data: item })
  })

  // 2.5 当前员工 presence 状态查询（给 Tray App 显示警告 banner 用）
  fastify.get('/api/v1/me/presence', async (request, reply) => {
    if (!request.employee) {
      return reply.status(401).send({ error: '未登录' })
    }
    // Tray 桌面端心跳：记录本次轮询时间，供管理后台判断 tray 在线
    trayRestSeenMap.set(request.employee.id, Date.now())

    const info = aggregateExtPresence(request.employee.id)

    // 新版以持久化心跳和服务状态为准；旧版只按其真实上报的心跳判断。
    // 通话记录代表业务数据，不作为 App 在线证据。
    const mobileClient = await prisma.mobileClientState.findFirst({
      where: { employeeId: request.employee.id },
      orderBy: { lastHeartbeatAt: 'desc' }
    })
    const mobileSeen = mobileSeenMap.get(request.employee.id)
    const mobileAge = mobileSeen ? Date.now() - mobileSeen.lastSeenAt : Number.POSITIVE_INFINITY
    const legacyWorkerHeartbeat = mobileSeen?.source === 'work_manager'
    const legacyState: 'active' | 'background' | 'needs_open' =
      mobileAge <= MOBILE_ACTIVE_WINDOW_MS && !legacyWorkerHeartbeat
        ? 'active'
        : mobileAge <= MOBILE_BACKGROUND_WINDOW_MS
          ? 'background'
          : 'needs_open'
    const runtimeFresh = mobileClient !== null && Date.now() - mobileClient.lastHeartbeatAt.getTime() <= MOBILE_RUNTIME_FRESH_MS
    const mobileOnline = mobileClient
      ? runtimeFresh && (mobileClient.serviceRunning || mobileClient.syncRunning)
      : legacyState !== 'needs_open'
    const mobileState: 'active' | 'background' | 'needs_open' = mobileClient
      ? mobileOnline
        ? mobileClient.appVisibility === 'foreground' ? 'active' : 'background'
        : 'needs_open'
      : legacyState
    const mobileOnlineReason: 'heartbeat' | null = mobileOnline ? 'heartbeat' : null
    const mobileLastSeenAt = mobileClient?.lastHeartbeatAt.toISOString()
      ?? (mobileSeen ? new Date(mobileSeen.lastSeenAt).toISOString() : null)
    const mobileHeartbeatSource = mobileClient?.heartbeatSource ?? mobileSeen?.source ?? null
    const mobileTelemetryVersion = mobileClient ? 'current' : mobileSeen ? 'legacy' : 'none'

    if (!info) {
      // 插件从未上报过 presence
      return reply.send({
        data: {
          extConnected: false,
          taikangTabOpen: false,
          trackingPoolPageActive: false,
          mobileOnline,
          mobileState,
          mobileOnlineReason,
          mobileLastSeenAt,
          mobileHeartbeatSource,
          mobileTelemetryVersion,
          stale: true,
          lastSeenAt: null
        }
      })
    }

    const stale = Date.now() - info.lastSeenAt > EXT_HEARTBEAT_TIMEOUT_MS
    return reply.send({
      data: {
        extConnected: !stale,
        taikangTabOpen: info.taikangTabOpen,
        trackingPoolPageActive: info.trackingPoolPageActive,
        mobileOnline,
        mobileState,
        mobileOnlineReason,
        mobileLastSeenAt,
        mobileHeartbeatSource,
        mobileTelemetryVersion,
        stale,
        lastSeenAt: new Date(info.lastSeenAt).toISOString(),
        tokenOk: info.tokenOk ?? null,
        tokenReason: info.tokenReason ?? null,
        tokenLastCheckAt: info.tokenLastCheckAt
          ? new Date(info.tokenLastCheckAt).toISOString()
          : null
      }
    })
  })

  // 2.6 移动端 App 在线心跳：移动端没有 WS，定时 POST 这里上报在线（建议 20~30s 一次）。
  fastify.post<{ Body: Record<string, unknown> }>('/api/v1/me/mobile-heartbeat', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const source = String(request.body?.source ?? 'heartbeat').trim().slice(0, 50) || 'heartbeat'
    const body = request.body ?? {}
    if (body.installationId === undefined) {
      markMobileSeen(request.employee.id, source)
      return reply.send({ data: { ok: true, persisted: false, telemetry: 'legacy' } })
    }

    try {
      const requiredString = (key: string, maxLength: number): string => {
        const value = body[key]
        if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
          throw new MobileHeartbeatValidationError(`${key} 格式无效`)
        }
        return value.trim()
      }
      const requiredBoolean = (key: string): boolean => {
        if (typeof body[key] !== 'boolean') throw new MobileHeartbeatValidationError(`${key} 格式无效`)
        return body[key] as boolean
      }
      const count = (key: string): number => {
        const value = body[key]
        if (!Number.isSafeInteger(value) || (value as number) < 0) throw new MobileHeartbeatValidationError(`${key} 必须是非负整数`)
        return value as number
      }
      const timestamp = (key: string): Date | null => {
        const value = body[key]
        if (value === null || value === undefined) return null
        if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new MobileHeartbeatValidationError(`${key} 格式无效`)
        const date = new Date(value as number)
        if (!Number.isFinite(date.getTime())) throw new MobileHeartbeatValidationError(`${key} 格式无效`)
        return date
      }

      const installationId = requiredString('installationId', 80)
      const appVersion = requiredString('appVersion', 40)
      const appVisibility = requiredString('appVisibility', 20)
      const serviceRunning = requiredBoolean('serviceRunning')
      const syncRunning = requiredBoolean('syncRunning')
      const syncStage = requiredString('syncStage', 120)
      if (!['foreground', 'background', 'unknown'].includes(appVisibility)) {
        throw new MobileHeartbeatValidationError('appVisibility 不受支持')
      }
      const serviceStartedAt = timestamp('serviceStartedAtMs')
      const backgroundSince = timestamp('backgroundSinceMs')
      const syncStartedAt = timestamp('syncStartedAtMs')
      const recordingsTotal = count('recordingsTotal')
      const recordingsProcessed = count('recordingsProcessed')
      const recordingsUploaded = count('recordingsUploaded')
      const recordingsFailed = count('recordingsFailed')
      if (serviceRunning && !serviceStartedAt) {
        throw new MobileHeartbeatValidationError('采集服务运行时必须提供启动时间')
      }
      if (syncRunning && !syncStartedAt) {
        throw new MobileHeartbeatValidationError('同步任务运行时必须提供开始时间')
      }
      if (
        recordingsProcessed > recordingsTotal ||
        recordingsUploaded > recordingsProcessed ||
        recordingsFailed > recordingsProcessed ||
        recordingsUploaded + recordingsFailed > recordingsProcessed
      ) {
        throw new MobileHeartbeatValidationError('录音队列进度计数不一致')
      }
      if (body.currentRecordingName !== undefined && body.currentRecordingName !== null && typeof body.currentRecordingName !== 'string') {
        throw new MobileHeartbeatValidationError('currentRecordingName 格式无效')
      }
      if (body.lastError !== undefined && body.lastError !== null && typeof body.lastError !== 'string') {
        throw new MobileHeartbeatValidationError('lastError 格式无效')
      }
      const currentRecordingName = typeof body.currentRecordingName === 'string'
        ? body.currentRecordingName.trim().slice(0, 300) || null
        : null
      const lastError = typeof body.lastError === 'string' ? body.lastError.trim().slice(0, 600) || null : null

      const state = await prisma.$transaction(async (tx) => {
        const where = { employeeId_installationId: { employeeId: request.employee!.id, installationId } }
        const previous = await tx.mobileClientState.findUnique({ where })
        const data = {
          appVersion,
          appVisibility,
          serviceRunning,
          serviceStartedAt,
          backgroundSince,
          heartbeatSource: source,
          lastHeartbeatAt: new Date(),
          syncRunning,
          syncStartedAt: syncRunning ? syncStartedAt : null,
          syncStage: syncRunning ? syncStage : 'idle',
          recordingsTotal,
          recordingsProcessed,
          recordingsUploaded,
          recordingsFailed,
          currentRecordingName: syncRunning ? currentRecordingName : null,
          lastError
        }
        const current = await tx.mobileClientState.upsert({
          where,
          create: { employeeId: request.employee!.id, installationId, ...data },
          update: data
        })

        const events: Array<{ eventType: string; details: Prisma.InputJsonObject }> = []
        const detail: Prisma.InputJsonObject = {
          appVisibility,
          serviceRunning,
          syncRunning,
          syncStage: data.syncStage,
          recordingsTotal,
          recordingsProcessed,
          recordingsUploaded,
          recordingsFailed,
          currentRecordingName
        }
        if (!previous) events.push({ eventType: 'client_seen', details: detail })
        else {
          if (Date.now() - previous.lastHeartbeatAt.getTime() > MOBILE_RUNTIME_FRESH_MS) {
            events.push({ eventType: 'heartbeat_resumed', details: detail })
          }
          if (previous.appVisibility !== appVisibility) {
            events.push({ eventType: appVisibility === 'background' ? 'app_backgrounded' : 'app_foregrounded', details: detail })
          }
          if (previous.serviceRunning !== serviceRunning) {
            events.push({ eventType: serviceRunning ? 'collector_started' : 'collector_stopped', details: detail })
          }
          if (
            previous.syncRunning !== syncRunning ||
            previous.syncStage !== data.syncStage ||
            previous.currentRecordingName !== data.currentRecordingName ||
            previous.recordingsTotal !== recordingsTotal ||
            previous.recordingsProcessed !== recordingsProcessed ||
            previous.recordingsUploaded !== recordingsUploaded ||
            previous.recordingsFailed !== recordingsFailed
          ) {
            events.push({ eventType: 'sync_progress', details: detail })
          }
          if (lastError && previous.lastError !== lastError) {
            events.push({ eventType: 'sync_error', details: { ...detail, error: lastError } })
          }
        }
        if (events.length > 0) {
          await tx.mobileClientEvent.createMany({
            data: events.map((event) => ({ clientStateId: current.id, ...event }))
          })
        }
        return current
      })
      markMobileSeen(request.employee.id, source)
      return reply.send({ data: { ok: true, persisted: true, clientStateId: state.id, receivedAt: state.lastHeartbeatAt.toISOString() } })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof MobileHeartbeatValidationError) {
        return reply.status(400).send({ error: `移动端状态上报无效: ${message}` })
      }
      fastify.log.error({ err, employeeId: request.employee.id }, '移动端状态持久化失败')
      return reply.status(500).send({ error: '移动端状态保存失败' })
    }
  })

  // 3. 上报/同步订单 POST /api/v1/orders
  fastify.post<{ Body: CreateOrderPayload }>('/api/v1/orders', async (request, reply) => {
    const { source, sourceOrderNo, customerName, customerPhone, hospital, dept, doctor, rawJson } = request.body
    const rawRecord = rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)
      ? rawJson as Record<string, unknown>
      : {}
    const sourceCategory = (source as string) === 'huanyu' || sourceOrderNo.startsWith('HYYD')
      ? 'huanyu_self'
      : source === 'taikang'
        ? rawRecord.poolType === 'register' ? 'taikang_register' : 'taikang_green'
        : source
    const poolEnteredAt = source === 'taikang' ? parseTaikangPoolEnteredAt(rawRecord) : null

    try {
      const order = await prisma.order.upsert({
        where: {
          source_sourceOrderNo: {
            source,
            sourceOrderNo
          }
        },
        update: {
          sourceCategory,
          poolEnteredAt: poolEnteredAt ?? undefined,
          customerName,
          customerPhone: customerPhone ?? null,
          hospital: hospital ?? null,
          dept: dept ?? null,
          doctor: doctor ?? null,
          rawJson: (rawJson as any) ?? null
        },
        create: {
          source,
          sourceCategory,
          poolEnteredAt,
          sourceOrderNo,
          customerName,
          customerPhone: customerPhone ?? null,
          hospital: hospital ?? null,
          dept: dept ?? null,
          doctor: doctor ?? null,
          status: '候选',
          rawJson: (rawJson as any) ?? null
        }
      })
      await initializeOrderWorkflow(prisma, order.id)

      return reply.send({ data: order })
    } catch (err: any) {
      fastify.log.error('创建/更新订单失败:', err)
      return reply.status(500).send({ error: '创建/更新订单失败: ' + err.message })
    }
  })

function isTaikangRegistrationAssistanceOrder(orderObj: any, rawObj: Record<string, unknown>): boolean {
  const originalRaw = rawObj.taikangRawJson ?? rawObj.rawJson
  const originalRecord = originalRaw && typeof originalRaw === 'object' && !Array.isArray(originalRaw)
    ? originalRaw as Record<string, unknown>
    : {}
  return orderObj.source === 'taikang' && (
    rawObj.poolType === 'register' || originalRecord.poolType === 'register'
  )
}

/** 金额按人民币元处理，拒绝科学计数法与超过两位的小数，避免退款请求精度漂移。 */
function parseRefundAmount(value: unknown): number | null {
  const raw = typeof value === 'number'
    ? String(value)
    : typeof value === 'string'
      ? value.trim()
      : value != null && typeof (value as { toString?: unknown }).toString === 'function'
        ? String(value).trim()
        : ''
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) return null
  const amount = Number(raw)
  return Number.isFinite(amount) && amount > 0 ? amount : null
}

async function enrichOrderWithHuanyuFact(orderObj: any): Promise<any> {
  if (!orderObj) return orderObj
  try {
    const rawObj = (orderObj.rawJson || {})
    // 挂号协助的寰宇订单由远端回拉，绝不在泰康采集时本地新建。
    // 仅当本地尚无寰宇订单号时才触发回拉，避免详情页每次打开覆盖人工维护的本地快照。
    const isTaikangRegistrationAssistance = isTaikangRegistrationAssistanceOrder(orderObj, rawObj)
    const orderNoCandidates = [
      orderObj.huanyuOrderNo,
      orderObj.sourceOrderNo,
      rawObj.sourceOrderNo,
      rawObj.channelOrderNo,
      rawObj.bOrderNo,
      rawObj.bChannelOrderNo,
      orderObj.orderNo,
      rawObj.orderNo,
      orderObj.id ? String(orderObj.id) : null
    ].filter(Boolean)

    if (orderNoCandidates.length === 0) return orderObj

    const placeholders = orderNoCandidates.map((_, i) => `$${i + 1}`).join(',')
    let huanyuRows = await prisma.$queryRawUnsafe<any[]>(`
      SELECT * FROM "HY_FACT_DDCX_NEW"
      WHERE "BDQD_DDBH" IN (${placeholders})
         OR "DDBH" IN (${placeholders})
      ORDER BY "xtsj_" DESC NULLS LAST
      LIMIT 1;
    `, ...orderNoCandidates)

    if ((!huanyuRows || huanyuRows.length === 0) && isTaikangRegistrationAssistance && !orderObj.huanyuOrderNo) {
      const pulled = await pullHuanyuOrderFromMysqlByChannelOrderNo(prisma, String(orderObj.sourceOrderNo || ''))
      if (pulled.found && pulled.ddbh) {
        await prisma.order.update({
          where: { id: orderObj.id },
          data: { huanyuOrderNo: pulled.ddbh }
        })
        // 回拉完成后从本地三张表统一组装，确保展示逻辑与普通寰宇订单一致。
        return enrichOrderWithHuanyuFact({ ...orderObj, huanyuOrderNo: pulled.ddbh })
      }
    }

    if (!huanyuRows || huanyuRows.length === 0) {
      return orderObj
    }

    let h = huanyuRows[0]
    const ddbh = h.DDBH
    let linkedOrder = orderObj
    if (isTaikangRegistrationAssistance && !orderObj.huanyuOrderNo && ddbh) {
      await prisma.order.update({
        where: { id: orderObj.id },
        data: { huanyuOrderNo: String(ddbh) }
      })
      linkedOrder = { ...orderObj, huanyuOrderNo: String(ddbh) }
    }
    if (isTaikangRegistrationAssistance && ddbh) {
      try {
        const refreshed = await refreshRegistrationAssistFieldsFromMysql(prisma, String(ddbh))
        if (refreshed) {
          huanyuRows = await prisma.$queryRaw<any[]>`
            SELECT * FROM "HY_FACT_DDCX_NEW" WHERE "DDBH" = ${String(ddbh)} LIMIT 1
          `
          h = huanyuRows[0] ?? h
        }
      } catch (error) {
        // 远端暂时不可用时继续用本地已保存快照展示，不阻断订单详情打开。
        fastify.log.warn({ err: error, ddbh }, '挂号协助远端权威字段刷新失败')
      }
    }
    // 内部一级/二级不落 orders；每次进入详情页都按已选服务项目码值只读查询维表。
    // 字典库暂时不可用时不影响订单详情其他字段展示。
    let channelProduct = null
    if (h.BDQD_FWXM) {
      try {
        channelProduct = await findHuanyuChannelProductById(String(h.BDQD_FWXM))
      } catch {
        channelProduct = null
      }
    }

    const escortRows = await prisma.$queryRawUnsafe<any[]>(`
      SELECT * FROM "fact_hy_pzrxx"
      WHERE "DDBH" = $1
      ORDER BY "ZJ" ASC;
    `, ddbh)

    const escortList = await Promise.all((escortRows || []).map(async (r: any, idx: number) => {
      let escortType = ''
      let phone = ''
      let area = ''
      if (r.PZR) {
        try {
          const escorts = await listHuanyuEscorts(String(r.PZR))
          const matched = escorts.find((e) => e.id === String(r.PZR) || e.name === String(r.PZR))
          if (matched) {
            escortType = matched.escortType
            phone = matched.phone
            area = matched.area
          }
        } catch {
          // ignore
        }
      }
      return {
        sequence: String(idx + 1),
        escortName: r.PZR || '',
        serviceDate: r.BBQ_FW || '',
        escortType,
        phone,
        area
      }
    }))

    const calculateAgeFromBirthOrId = (val: string | null | undefined): string => {
      if (!val) return ''
      const str = String(val).trim()
      const idMatch = /^(\d{6})(\d{4})(\d{2})(\d{2})\d{3}[\dXx]$/.exec(str)
      if (idMatch) {
        const year = Number(idMatch[2])
        const month = Number(idMatch[3])
        const day = Number(idMatch[4])
        const [todayYear, todayMonth, todayDay] = shanghaiDateKey(new Date()).split('-').map(Number)
        let age = todayYear - year
        const m = todayMonth - month
        if (m < 0 || (m === 0 && todayDay < day)) age--
        return age >= 0 && age <= 150 ? String(age) : ''
      }
      const bdayMatch = /^(\d{4})[-/.]?(\d{1,2})[-/.]?(\d{1,2})/.exec(str)
      if (bdayMatch) {
        const year = Number(bdayMatch[1])
        const month = Number(bdayMatch[2])
        const day = Number(bdayMatch[3])
        const [todayYear, todayMonth, todayDay] = shanghaiDateKey(new Date()).split('-').map(Number)
        let age = todayYear - year
        const m = todayMonth - month
        if (m < 0 || (m === 0 && todayDay < day)) age--
        return age >= 0 && age <= 150 ? String(age) : ''
      }
      return ''
    }

    const resolvedPatientAge = (h.JZR_NL != null && String(h.JZR_NL).trim() !== '')
      ? String(h.JZR_NL)
      : (
          rawObj.patientAge ||
          rawObj.age ||
          calculateAgeFromBirthOrId(rawObj.birthday || rawObj.birthDate || (orderObj as any).detailJson?.recommendations?.birthday || h.JZR_ZJHM || rawObj.cardId || rawObj.certNo) ||
          ''
        )

    const raw = {
      ...rawObj,
      orderNo: h.DDBH || '',
      orderStatus: h.DD_state || orderObj.status || '',
      channel: h.BDQD || '',
      channelOrderNo: h.BDQD_DDBH || (orderObj.source === 'huanyu' ? '' : orderObj.sourceOrderNo) || '',
      backupOrderNo: h.BDQD_DDBH2 || '',
      channelDetail: h.BDQD_XF || '',
      channelContact: h.BDQD_DJR || '',
      channelBackupContact: h.BDQD_DJR2 || '',
      channelService: h.BDQD_FWXM || '',
      internalLevelOne: channelProduct?.internalLevelOne || '',
      internalLevelTwo: channelProduct?.internalLevelTwo || '',
      orderAmount: h.DDJE != null ? String(h.DDJE) : '',
      accountManager: h.KHJL || '',
      patientName: h.JZR_XM || orderObj.customerName || '',
      documentType: h.JZR_ZJLX || '',
      documentNo: h.JZR_ZJHM || '',
      patientGender: h.JZR_XB || '',
      patientAge: resolvedPatientAge,
      patientPhone: h.JZR_LXDH || orderObj.customerPhone || '',
      familyName: h.JZR_JSMC || '',
      familyRelation: h.JZR_JSGX || '',
      familyPhone: h.JZR_JSLXFS || '',
      disease: h.JZR_JB || '',
      patientRequest: h.JZR_BZ || '',
      hospital: h.H_NAME || orderObj.hospital || '',
      hospitalAddress: h.H_ADDRESS || '',
      department: h.H_KS || orderObj.dept || '',
      doctor: h.H_YS || orderObj.doctor || '',
      serviceRemark: h.DDFWBZ || '',
      requestTime: h.BBQ_XQ || h.DATE_XQ || '',
      responseTime: h.BBQ_YD || h.DATE_YD || '',
      serviceStartTime: h.BBQ_QDFW || h.DATE_QDFW || '',
      bookingFeedbackTime: h.BBQ_FK || h.DATE_FK || '',
      latestTicketTime: h.lastQueuingTime || '',
      lastQueuingTime: h.lastQueuingTime || '',
      escortName: h.PZR || '',
      escortSummary: h.PZXJ || '',
      bookingChannelType: h.YYQDLX || '',
      bd: h.BDYH || '',
      registrationFee: h.registerAmount != null ? String(h.registerAmount) : '',
      advancePayment: h.isAdvancePay || '',
      advanceRegistrationFee: h.advanceRegisterAmount != null ? String(h.advanceRegisterAmount) : '',
      advanceRecovered: h.registerPayStatus || '',
      registrationRefund: h.refundCustAmount != null ? String(h.refundCustAmount) : '',
      alipayAccount: h.aliPayTradeNo || '',
      hasInsurance: h.medicare || '',
      insuranceType: h.medicareType || '',
      smsLink: (h as any).messageUrl || '',
      messageUrl: (h as any).messageUrl || '',
      isTaiKang: h.isTaiKang || '0',
      expertLevel: h.expert_level || '',
      tkHospital: h.expectedHospital || rawObj.intendHos || '',
      tkProvince: h.expectedProvince || rawObj.intendProvince || rawObj.province || '',
      tkCity: h.expectedCity || rawObj.intendCity || rawObj.city || '',
      tkDepartment: h.expectedDepartment || rawObj.intendDept || '',
      escortList
    }

    let displayHospital = orderObj.hospital
    if (h.H_NAME) {
      const hosp = await findHuanyuHospitalById(h.H_NAME).catch(() => null)
      displayHospital = hosp?.name || h.H_NAME
    }
    let displayDept = orderObj.dept
    if (h.H_KS) {
      const d = await findHuanyuDepartmentById(h.H_KS).catch(() => null)
      displayDept = d?.name || h.H_KS
    }
    let displayDoctor = orderObj.doctor
    if (h.H_YS) {
      const doc = await findHuanyuDoctorById(h.H_YS).catch(() => null)
      displayDoctor = doc?.name || h.H_YS
    }

    // 挂号协助订单首次从远端回拉成功后才具备本地寰宇行；此时可进行一次附件 OCR。
    // 后台执行，不阻塞详情打开；识别状态表保证重复打开不会重复调用模型。
    void scheduleOrderIdCardOcr(prisma, minioClient, linkedOrder.id).catch(() => {
      fastify.log.warn({ orderId: linkedOrder.id }, '身份证附件自动识别未完成')
    })
    return {
      ...linkedOrder,
      customerName: h.JZR_XM || linkedOrder.customerName,
      customerPhone: h.JZR_LXDH || linkedOrder.customerPhone,
      hospital: displayHospital,
      dept: displayDept,
      doctor: displayDoctor,
      status: h.DD_state || linkedOrder.status,
      rawJson: raw
    }
  } catch (err) {
    fastify.log.error({ err }, 'enrichOrderWithHuanyuFact error')
    return orderObj
  }
}

  // 3.1 保存/更新寰宇订单（同时落库 HY_FACT_DDCX_NEW, fact_hy_pzrxx 和 orders 表）
  fastify.post('/api/v1/orders/huanyu/save', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const body = (request.body as any) || {}
    // 内部一级/二级是 B 端服务项目的维表衍生展示字段，不应写回 orders.raw_json。
    const { internalLevelOne: _internalLevelOne, internalLevelTwo: _internalLevelTwo, documentNo: _documentNo, confirmedMasterCreations: _confirmedMasterCreations, confirmMasterDataCreation: _confirmMasterDataCreation, ...orderRawBody } = body
    let orderNo = String(body.orderNo || '').trim()
    if (body.mode === 'update' && !orderNo) {
      return reply.status(400).send({ ok: false, error: '当前订单尚无寰宇订单编号，不能保存或创建本地寰宇订单' })
    }
    if (!orderNo && body.channelOrderNo) {
      const existing = await prisma.$queryRawUnsafe<Array<{ DDBH: string }>>(
        `SELECT "DDBH" FROM "HY_FACT_DDCX_NEW" WHERE "BDQD_DDBH" = $1 AND "DDBH" LIKE 'HYYD%' LIMIT 1;`,
        String(body.channelOrderNo).trim()
      )
      if (existing && existing.length > 0 && existing[0].DDBH) {
        orderNo = existing[0].DDBH
      }
    }
    if (!orderNo) {
      const ymd = shanghaiDateKey(new Date()).replace(/-/g, '')
      const rnd = Math.floor(10000000 + Math.random() * 90000000)
      orderNo = `HYYD${ymd}${rnd}`
    }
    const patientName = String(body.patientName || '').trim()
    if (body.mode === 'create' && !patientName) {
      return reply.status(400).send({ ok: false, error: '就诊人姓名不能为空' })
    }

    const employeeName = request.employee.name || request.employee.token
    const creatorEmployeeId = request.employee.id
    const accountManager = String(body.accountManager || '').trim() || employeeName
    const orderStatus = String(body.orderStatus || '待跟进').trim()
    const nowStr = formatShanghaiDateTime(new Date())
    const channelOrderNoStr = String(body.channelOrderNo || '').trim()
    const isPureSelfOperated = body.source === 'huanyu' ||
      body.isSelfOperated === true ||
      (body.mode === 'create' && !channelOrderNoStr) ||
      channelOrderNoStr.startsWith('HYYD') ||
      (orderNo.startsWith('HYYD') && channelOrderNoStr === orderNo)
    if (!isPureSelfOperated && !channelOrderNoStr) {
      return reply.status(400).send({ ok: false, error: 'B 端订单号不能为空' })
    }
    if (isPureSelfOperated && !patientName) {
      return reply.status(400).send({ ok: false, error: '就诊人姓名不能为空' })
    }

    // 先按医院 → 地址/科室 → 医生的关系解析维表。仅保存按钮可以触发建档。
    const masterInput = {
      hospital: body.hospital,
      hospitalAddress: body.hospitalAddress,
      department: body.department,
      doctor: body.doctor,
      escortList: Array.isArray(body.escortList) ? body.escortList : []
    }
    let resolvedMaster: MasterSaveResolution
    try {
      const preview = await previewHuanyuMasterSave(masterInput)
      const confirmedCreations: MasterSaveCreation[] | null = Array.isArray(body.confirmedMasterCreations)
        ? body.confirmedMasterCreations : null
      if (preview.creations.length && !confirmedCreations) {
        return reply.send({ ok: false, requiresMasterDataConfirmation: true, creations: preview.creations })
      }
      const resolved = await commitHuanyuMasterSave(masterInput, confirmedCreations)
      resolvedMaster = resolved
      body.hospital = resolved.hospital
      body.hospitalAddress = resolved.hospitalAddress
      body.department = resolved.department
      body.doctor = resolved.doctor
      if (Array.isArray(body.escortList)) {
        body.escortList = body.escortList.map((item: any, index: number) => ({
          ...item,
          escortName: resolved.escortIds[index]
        }))
        body.escortName = resolved.escortIds.find(Boolean) ?? null
      }
      orderRawBody.hospital = body.hospital
      orderRawBody.hospitalAddress = body.hospitalAddress
      orderRawBody.department = body.department
      orderRawBody.doctor = body.doctor
      orderRawBody.escortList = body.escortList
      orderRawBody.escortName = body.escortName
    } catch (masterError) {
      const message = masterError instanceof Error ? masterError.message : '维表校验失败'
      return reply.status(409).send({ ok: false, error: message })
    }

    const toHuanyuStorageFormat = (val: string | null | undefined): string | null => {
      if (!val) return null
      const trimmed = String(val).trim()
      if (!trimmed) return null
      if (/^\d{8}\s+\d{2}:\d{2}:\d{2}$/.test(trimmed)) return trimmed
      const match = trimmed.match(/^(\d{4})[-/.]?(\d{1,2})[-/.]?(\d{1,2})[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/)
      if (match) {
        const yyyy = match[1]
        const mm = match[2].padStart(2, '0')
        const dd = match[3].padStart(2, '0')
        const hh = match[4].padStart(2, '0')
        const min = match[5].padStart(2, '0')
        const ss = (match[6] || '00').padStart(2, '0')
        return `${yyyy}${mm}${dd} ${hh}:${min}:${ss}`
      }
      return trimmed
    }

    const extractDateOnly = (val: string | null | undefined): string | null => {
      const dt = toHuanyuStorageFormat(val)
      if (!dt) return null
      const match = /^(\d{8})/.exec(dt)
      return match ? match[1] : null
    }

    const reqTimeFormatted = toHuanyuStorageFormat(body.requestTime)
    const respTimeFormatted = toHuanyuStorageFormat(body.responseTime || body.expectedBookingTime)
    const srvStartTimeFormatted = toHuanyuStorageFormat(body.serviceStartTime)
    const fkTimeFormatted = toHuanyuStorageFormat(body.bookingFeedbackTime)
    const lastQueueFormatted = toHuanyuStorageFormat(body.lastQueuingTime || body.latestTicketTime)

    const sanitizeVarchar2 = (val: unknown): string | null => {
      if (val === undefined || val === null) return null
      const s = String(val).trim()
      if (!s) return null
      if (s === '无医保' || s === '无' || s === '0') return '0'
      if (s === '有医保' || s === '有' || s === '1') return '1'
      return s.slice(0, 2)
    }

    try {
      // 1. 保存/更新主表 HY_FACT_DDCX_NEW
      const selfOrder = await prisma.$transaction(async (tx) => {
        const mainRowCount = await tx.$executeRawUnsafe(`
        INSERT INTO "HY_FACT_DDCX_NEW" (
          "DDBH", "DD_state", "BDQD", "BDQD_DDBH", "BDQD_DDBH2", "BDQD_XF",
          "BDQD_DJR", "BDQD_DJR2", "BDQD_FWXM", "DDJE", "KHJL", "JZR_XM",
          "JZR_ZJLX", "JZR_ZJHM", "JZR_XB", "JZR_NL", "JZR_LXDH", "JZR_JSMC",
          "JZR_JSGX", "JZR_JSLXFS", "JZR_JB", "JZR_BZ", "H_NAME", "H_ADDRESS",
          "H_KS", "H_YS", "DDFWBZ", "BBQ_XQ", "DATE_XQ", "BBQ_YD", "DATE_YD",
          "BBQ_QDFW", "DATE_QDFW", "BBQ_FK", "DATE_FK", "BBQ_FW", "DATE_FW",
          "PZR", "PZXJ", "YYQDLX", "BDYH", "registerAmount", "isAdvancePay",
          "advanceRegisterAmount", "registerPayStatus", "refundCustAmount",
          "medicare", "medicareType", "isTaiKang", "expert_level", "lastQueuingTime", "xtsj_"
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11, $12,
          $13, $14, $15, $16, $17, $18,
          $19, $20, $21, $22, $23, $24,
          $25, $26, $27, $28, $29, $30, $31,
          $32, $33, $34, $35, $36, $37,
          $38, $39, $40, $41, $42, $43,
          $44, $45, $46,
          $47, $48, $49, $50, $51, $52
        )
        ON CONFLICT ("DDBH") DO UPDATE SET
          "DD_state" = EXCLUDED."DD_state",
          "BDQD" = EXCLUDED."BDQD",
          "BDQD_DDBH" = EXCLUDED."BDQD_DDBH",
          "BDQD_DDBH2" = EXCLUDED."BDQD_DDBH2",
          "BDQD_XF" = EXCLUDED."BDQD_XF",
          "BDQD_DJR" = EXCLUDED."BDQD_DJR",
          "BDQD_DJR2" = EXCLUDED."BDQD_DJR2",
          "BDQD_FWXM" = EXCLUDED."BDQD_FWXM",
          "DDJE" = EXCLUDED."DDJE",
          "KHJL" = EXCLUDED."KHJL",
          "JZR_XM" = EXCLUDED."JZR_XM",
          "JZR_ZJLX" = EXCLUDED."JZR_ZJLX",
          "JZR_ZJHM" = EXCLUDED."JZR_ZJHM",
          "JZR_XB" = EXCLUDED."JZR_XB",
          "JZR_NL" = EXCLUDED."JZR_NL",
          "JZR_LXDH" = EXCLUDED."JZR_LXDH",
          "JZR_JSMC" = EXCLUDED."JZR_JSMC",
          "JZR_JSGX" = EXCLUDED."JZR_JSGX",
          "JZR_JSLXFS" = EXCLUDED."JZR_JSLXFS",
          "JZR_JB" = EXCLUDED."JZR_JB",
          "JZR_BZ" = EXCLUDED."JZR_BZ",
          "H_NAME" = EXCLUDED."H_NAME",
          "H_ADDRESS" = EXCLUDED."H_ADDRESS",
          "H_KS" = EXCLUDED."H_KS",
          "H_YS" = EXCLUDED."H_YS",
          "DDFWBZ" = EXCLUDED."DDFWBZ",
          "BBQ_XQ" = EXCLUDED."BBQ_XQ",
          "DATE_XQ" = EXCLUDED."DATE_XQ",
          "BBQ_YD" = EXCLUDED."BBQ_YD",
          "DATE_YD" = EXCLUDED."DATE_YD",
          "BBQ_QDFW" = EXCLUDED."BBQ_QDFW",
          "DATE_QDFW" = EXCLUDED."DATE_QDFW",
          "BBQ_FK" = EXCLUDED."BBQ_FK",
          "DATE_FK" = EXCLUDED."DATE_FK",
          -- 服务日期由陪诊明细表维护；此表单不提交这两个旧列，更新时保留原值。
          "PZR" = EXCLUDED."PZR",
          "PZXJ" = EXCLUDED."PZXJ",
          "YYQDLX" = EXCLUDED."YYQDLX",
          "BDYH" = EXCLUDED."BDYH",
          "registerAmount" = EXCLUDED."registerAmount",
          "isAdvancePay" = EXCLUDED."isAdvancePay",
          "medicareType" = EXCLUDED."medicareType",
          "isTaiKang" = COALESCE(EXCLUDED."isTaiKang", "HY_FACT_DDCX_NEW"."isTaiKang"),
          "expert_level" = EXCLUDED."expert_level",
          "lastQueuingTime" = EXCLUDED."lastQueuingTime",
          "xtsj_" = COALESCE("HY_FACT_DDCX_NEW"."xtsj_", EXCLUDED."xtsj_")
        WHERE $53::text <> 'create';
      `,
        orderNo,
        orderStatus,
        body.channel || null,
        isPureSelfOperated ? null : (body.channelOrderNo || null),
        body.backupOrderNo || null,
        body.channelDetail || null,
        body.channelContact || null,
        body.channelBackupContact || null,
        body.channelService || null,
        body.orderAmount ? parseFloat(body.orderAmount) || 0 : null,
        accountManager,
        patientName,
        body.documentType || null,
        body.documentNo || null,
        body.patientGender || null,
        body.patientAge ? parseInt(body.patientAge, 10) || null : null,
        body.patientPhone || null,
        body.familyName || null,
        body.familyRelation || null,
        body.familyPhone || null,
        body.disease || null,
        body.patientRequest || null,
        body.hospital || null,
        body.hospitalAddress || null,
        body.department || null,
        body.doctor || null,
        body.serviceRemark || null,
        reqTimeFormatted,
        extractDateOnly(body.requestTime) || body.requestDefaultDate || null,
        respTimeFormatted,
        extractDateOnly(body.responseTime || body.expectedBookingTime) || body.responseDefaultDate || null,
        srvStartTimeFormatted,
        extractDateOnly(body.serviceStartTime) || body.serviceStartDefaultDate || null,
        fkTimeFormatted,
        extractDateOnly(body.bookingFeedbackTime) || body.bookingFeedbackDefaultDate || null,
        null,
        null,
        body.escortName || null,
        body.escortSummary || null,
        body.bookingChannelType || null,
        body.bd || null,
        body.registrationFee ? parseFloat(body.registrationFee) || null : null,
        sanitizeVarchar2(body.advancePayment),
        body.advanceRegistrationFee ? parseFloat(body.advanceRegistrationFee) || null : null,
        sanitizeVarchar2(body.advanceRecovered),
        body.registrationRefund ? parseFloat(body.registrationRefund) || null : null,
        sanitizeVarchar2(body.hasInsurance),
        sanitizeVarchar2(body.insuranceType),
        sanitizeVarchar2(body.isTaiKang) || (body.mode === 'create' || isPureSelfOperated ? '0' : null),
        body.expertLevel || null,
        lastQueueFormatted,
        nowStr,
        body.mode === 'create' ? 'create' : 'update'
        )

        if (mainRowCount === 0) {
          throw new Error('HYYD_ORDER_NO_COLLISION')
        }

        // 主订单和陪诊明细属于一次保存；任一写入失败都回滚，避免返回失败但主订单已落库。
        if (Array.isArray(body.escortList)) {
          await tx.$executeRawUnsafe(`DELETE FROM "fact_hy_pzrxx" WHERE "DDBH" = $1;`, orderNo)
          for (let i = 0; i < body.escortList.length; i++) {
            const item = body.escortList[i]
            if (!item || !item.escortName) continue
            const seq = item.sequence || String(i + 1)
            const zj = `${orderNo}_${seq}`
            await tx.$executeRawUnsafe(`
              INSERT INTO "fact_hy_pzrxx" ("DDBH", "PZR", "BBQ_FW", "ZJ", "xtsj")
              VALUES ($1, $2, $3, $4, $5)
              ON CONFLICT ("ZJ") DO UPDATE SET
                "PZR" = EXCLUDED."PZR",
                "BBQ_FW" = EXCLUDED."BBQ_FW",
                "xtsj" = EXCLUDED."xtsj";
            `, orderNo, item.escortName, item.serviceDate || '', zj, nowStr)
          }
        }

        if (!isPureSelfOperated) return null
        const existing = await tx.order.upsert({
          where: { huanyuOrderNo: orderNo },
          update: {},
          create: {
            source: 'huanyu',
            sourceCategory: 'huanyu_self',
            sourceOrderNo: `SELF:${orderNo}`,
            customerName: patientName,
            huanyuOrderNo: orderNo,
            assignedEmployeeId: creatorEmployeeId
          }
        })
        if (existing.source !== 'huanyu') {
          throw new Error(`寰宇订单 ${orderNo} 已关联 B 端订单，不能创建自建订单入口`)
        }
        return tx.order.update({
          where: { id: existing.id },
          data: {
            sourceCategory: 'huanyu_self',
            customerName: patientName,
            assignedEmployeeId: existing.assignedEmployeeId ?? creatorEmployeeId
          }
        })
      })

      // 2. 自建单也写入 orders，作为列表入口；复制服务单仍只写寰宇事实表。

      let resolvedHospitalName = body.hospital || null
      if (body.hospital) {
        const hosp = await findHuanyuHospitalById(body.hospital).catch(() => null)
        if (hosp?.name) resolvedHospitalName = hosp.name
      }
      let resolvedDeptName = body.department || null
      if (body.department) {
        const d = await findHuanyuDepartmentById(body.department).catch(() => null)
        if (d?.name) resolvedDeptName = d.name
      }
      let resolvedDoctorName = body.doctor || null
      if (body.doctor) {
        const doc = await findHuanyuDoctorById(body.doctor).catch(() => null)
        if (doc?.name) resolvedDoctorName = doc.name
      }

      let syncedOrder: any = selfOrder
      if (!isPureSelfOperated && channelOrderNoStr) {
        const existingOrder = await prisma.order.findFirst({
          where: { sourceOrderNo: channelOrderNoStr }
        })
        if (existingOrder) {
          syncedOrder = await prisma.order.update({
            where: { id: existingOrder.id },
            data: {
              customerName: patientName || existingOrder.customerName,
              customerPhone: body.patientPhone || existingOrder.customerPhone,
              hospital: resolvedHospitalName || existingOrder.hospital,
              dept: resolvedDeptName || existingOrder.dept,
              doctor: resolvedDoctorName || existingOrder.doctor,
              status: orderStatus,
              rawJson: {
                ...(typeof existingOrder.rawJson === 'object' && existingOrder.rawJson ? existingOrder.rawJson : {}),
                ...orderRawBody,
                orderNo,
                DDBH: orderNo
              }
            }
          })

          await initializeOrderWorkflow(prisma, syncedOrder.id)

          // 用户保存时，只有实际采纳且值一致的 AI 候选才标为 adopted；手工改成其他值时不误标。
          const candidateValueByCode: Record<string, unknown> = {
            hospital: body.hospital,
            hospital_address: body.hospitalAddress,
            department: body.department,
            doctor: body.doctor,
            expert_level: body.expertLevel,
            service_remark: body.serviceRemark,
            appointment_time: body.responseTime,
            appointment_success_time: body.bookingFeedbackTime,
            service_start_time: body.serviceStartTime,
            latest_ticket_time: body.latestTicketTime || body.lastQueuingTime,
            registration_fee_amount: body.registrationFee,
            escort_service_summary: body.escortSummary,
            order_status: body.orderStatus
          }
          const pendingCandidates = await prisma.$queryRaw<Array<{ id: bigint; field_code: string; value_text: string }>>`
            SELECT id, field_code, value_text FROM b_order_ai_field_candidates
            WHERE order_id = ${syncedOrder.id} AND huanyu_order_no = ${syncedOrder.huanyuOrderNo ?? ''} AND status = 'pending'
          `
          for (const candidate of pendingCandidates) {
            const saved = candidateValueByCode[candidate.field_code]
            if (typeof saved === 'string' && saved.trim() && saved.trim() === candidate.value_text.trim()) {
              await prisma.$executeRaw`
                UPDATE b_order_ai_field_candidates
                SET status = 'adopted', adopted_at = now(), adopted_by_employee_id = ${request.employee.id}
                WHERE id = ${candidate.id}
              `
            }
          }
        }
      }

      if (!syncedOrder) {
        // 没有对应 B 端 orders 行时，不能静默返回一个无法从列表找到的假订单。
        throw new Error(`寰宇订单 ${orderNo} 未找到对应的 B 端订单入口`)
      }

      // 4. 维表 ID 已解析并写入本地订单，随后推送远端 MySQL。
      const isTaikangRegistrationAssistance = isTaikangRegistrationAssistanceOrder(
        syncedOrder || {},
        (syncedOrder?.rawJson || body) as Record<string, unknown>
      )
      let pushResult: { ok: boolean; escortCount: number; message?: string } = { ok: false, escortCount: 0 }
      try {
        const result = await pushHuanyuOrderToMysql(prisma, orderNo, {
          excludeOrderUpdateColumns: isTaikangRegistrationAssistance
            ? REGISTRATION_ASSIST_REMOTE_AUTHORITATIVE_COLUMNS
            : []
        })
        pushResult = { ok: true, escortCount: result.escortCount }
        if (syncedOrder?.id && typeof syncedOrder.id === 'number') {
          await prisma.$executeRaw`
            INSERT INTO b_order_huanyu_push_logs (order_id, huanyu_order_no, status, message, pushed_by_employee_id)
            VALUES (${syncedOrder.id}, ${orderNo}, 'succeeded', ${isTaikangRegistrationAssistance
              ? `已自动推送主订单、${result.escortCount} 条陪诊明细及附件快照；6 项挂号协助远端权威字段未覆盖`
              : `已自动推送主订单、${result.escortCount} 条陪诊明细及附件快照`}, ${request.employee.id})
          `.catch((logErr) => fastify.log.warn({ err: logErr }, '保存订单记录推送日志失败'))
        }
      } catch (pushErr) {
        const pushErrMsg = pushErr instanceof Error ? pushErr.message : 'MySQL 推送失败'
        fastify.log.error({ err: pushErr, orderNo }, '保存订单时自动推送 MySQL 失败')
        pushResult = { ok: false, escortCount: 0, message: pushErrMsg }
        if (syncedOrder?.id && typeof syncedOrder.id === 'number') {
          await prisma.$executeRaw`
            INSERT INTO b_order_huanyu_push_logs (order_id, huanyu_order_no, status, message, pushed_by_employee_id)
            VALUES (${syncedOrder.id}, ${orderNo}, 'failed', ${pushErrMsg.slice(0, 4000)}, ${request.employee.id})
          `.catch(() => undefined)
        }
      }

      if (syncedOrder?.id && typeof syncedOrder.id === 'number' && syncedOrder.source === 'taikang') {
        void scheduleOrderIdCardOcr(prisma, minioClient, syncedOrder.id).catch(() => {
          fastify.log.warn({ orderId: syncedOrder.id }, '身份证附件自动识别未完成')
        })
      }
      return reply.send({
        ok: true,
        order: syncedOrder,
        masterData: {
          hospital: resolvedMaster.hospital,
          hospitalAddress: resolvedMaster.hospitalAddress,
          department: resolvedMaster.department,
          doctor: resolvedMaster.doctor,
          escortIds: resolvedMaster.escortIds
        },
        pushed: pushResult.ok,
        escortCount: pushResult.escortCount,
        pushError: pushResult.ok ? null : pushResult.message,
        message: pushResult.ok
          ? `保存并推送成功（${pushResult.escortCount} 条陪诊明细）`
          : `数据已保存至本地，但推送到远端系统失败：${pushResult.message}`
      })
    } catch (err: any) {
      fastify.log.error('保存寰宇订单失败:', err)
      if (err?.message === 'HYYD_ORDER_NO_COLLISION') {
        return reply.status(409).send({ ok: false, error: '寰宇订单号已存在，请返回后重新新建订单' })
      }
      return reply.status(500).send({ ok: false, error: '保存寰宇订单失败: ' + err.message })
    }
  })

  // 3.1.1 复制寰宇订单（仅复制三张寰宇业务表：HY_FACT_DDCX_NEW, fact_hy_pzrxx, hy_d_tp，更新单号，其余不动）
  fastify.post('/api/v1/orders/huanyu/copy', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const body = (request.body as any) || {}
    const sourceOrderNo = String(body.sourceOrderNo || '').trim()
    if (!sourceOrderNo) {
      return reply.status(400).send({ ok: false, error: '原订单编号不能为空' })
    }

    try {
      // 1. 查询原订单主表
      const existingRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT * FROM "HY_FACT_DDCX_NEW" WHERE "DDBH" = $1 LIMIT 1;`,
        sourceOrderNo
      )
      if (!existingRows || existingRows.length === 0) {
        return reply.status(404).send({ ok: false, error: `原寰宇订单 ${sourceOrderNo} 不存在` })
      }
      const motherBOrderNo = String(existingRows[0].BDQD_DDBH || '').trim()
      if (!motherBOrderNo) {
        return reply.status(400).send({ ok: false, error: '原订单没有 B 端母单号，无法作为复制服务单关联到申请列表' })
      }
      const motherOrder = await prisma.order.findFirst({
        where: { sourceOrderNo: motherBOrderNo },
        select: { id: true }
      })
      if (!motherOrder) {
        return reply.status(409).send({ ok: false, error: `B 端母单 ${motherBOrderNo} 尚未入库，复制后无法在列表展示` })
      }

      // 2. 生成全新不重复的寰宇单号
      let newOrderNo = ''
      for (let attempt = 0; attempt < 5; attempt++) {
        const ymd = shanghaiDateKey(new Date()).replace(/-/g, '')
        const rnd = Math.floor(10000000 + Math.random() * 90000000)
        const candidate = `HYYD${ymd}${rnd}`
        const dup = await prisma.$queryRawUnsafe<any[]>(
          `SELECT "DDBH" FROM "HY_FACT_DDCX_NEW" WHERE "DDBH" = $1 LIMIT 1;`,
          candidate
        )
        if (!dup || dup.length === 0) {
          newOrderNo = candidate
          break
        }
      }
      if (!newOrderNo) {
        return reply.status(500).send({ ok: false, error: '生成新订单号失败，请稍后重试' })
      }

      const nowStr = formatShanghaiDateTime(new Date())

      // 3. 克隆主表 HY_FACT_DDCX_NEW
      const sourceOrder = { ...existingRows[0] }
      sourceOrder.DDBH = newOrderNo
      sourceOrder.xtsj_ = nowStr

      const mainCols = Object.keys(sourceOrder).map((k) => `"${k}"`).join(', ')
      const mainPlaceholders = Object.keys(sourceOrder).map((_, idx) => `$${idx + 1}`).join(', ')
      const mainVals = Object.values(sourceOrder)

      await prisma.$executeRawUnsafe(
        `INSERT INTO "HY_FACT_DDCX_NEW" (${mainCols}) VALUES (${mainPlaceholders});`,
        ...mainVals
      )

      // 4. 克隆陪诊人员表 fact_hy_pzrxx
      const pzrRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT * FROM "fact_hy_pzrxx" WHERE "DDBH" = $1 ORDER BY "ZJ" ASC;`,
        sourceOrderNo
      )
      if (pzrRows && pzrRows.length > 0) {
        for (let i = 0; i < pzrRows.length; i++) {
          const pzr = { ...pzrRows[i] }
          pzr.DDBH = newOrderNo
          let seq = String(i + 1)
          if (pzr.ZJ && typeof pzr.ZJ === 'string' && pzr.ZJ.includes('_')) {
            const parts = pzr.ZJ.split('_')
            seq = parts[parts.length - 1] || String(i + 1)
          }
          pzr.ZJ = `${newOrderNo}_${seq}`
          pzr.xtsj = nowStr

          const pzrCols = Object.keys(pzr).map((k) => `"${k}"`).join(', ')
          const pzrPlaceholders = Object.keys(pzr).map((_, idx) => `$${idx + 1}`).join(', ')
          const pzrVals = Object.values(pzr)

          await prisma.$executeRawUnsafe(
            `INSERT INTO "fact_hy_pzrxx" (${pzrCols}) VALUES (${pzrPlaceholders}) ON CONFLICT ("ZJ") DO UPDATE SET "PZR" = EXCLUDED."PZR", "BBQ_FW" = EXCLUDED."BBQ_FW", "xtsj" = EXCLUDED."xtsj";`,
            ...pzrVals
          )
        }
      }

      // 5. 克隆图片/附件表 hy_d_tp
      const tpRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT * FROM "hy_d_tp" WHERE "DDBH" = $1 LIMIT 1;`,
        sourceOrderNo
      )
      if (tpRows && tpRows.length > 0) {
        const tp = { ...tpRows[0] }
        tp.DDBH = newOrderNo
        const tpCols = Object.keys(tp).map((k) => `"${k}"`).join(', ')
        const tpPlaceholders = Object.keys(tp).map((_, idx) => `$${idx + 1}`).join(', ')
        const tpVals = Object.values(tp)

        await prisma.$executeRawUnsafe(
          `INSERT INTO "hy_d_tp" (${tpCols}) VALUES (${tpPlaceholders}) ON CONFLICT ("DDBH") DO NOTHING;`,
          ...tpVals
        )
      }

      // 构造前端友好的新订单包装对象，不碰 orders 表
      const newOrderView = {
        id: newOrderNo,
        source: 'huanyu',
        sourceOrderNo: newOrderNo,
        huanyuOrderNo: newOrderNo,
        customerName: sourceOrder.JZR_XM || '',
        customerPhone: sourceOrder.JZR_LXDH || '',
        hospital: sourceOrder.H_NAME || '',
        dept: sourceOrder.H_KS || '',
        doctor: sourceOrder.H_YS || '',
        status: sourceOrder.DD_state || '待跟进',
        rawJson: {
          ...sourceOrder,
          orderNo: newOrderNo,
          DDBH: newOrderNo
        }
      }

      return reply.send({
        ok: true,
        newOrderNo,
        order: newOrderView,
        message: `订单复制成功！新订单号：${newOrderNo}`
      })
    } catch (error: any) {
      request.log.error(error, `复制寰宇订单 ${sourceOrderNo} 失败`)
      return reply.status(500).send({
        ok: false,
        error: error?.message || '复制订单失败，请稍后重试'
      })
    }
  })

  // 3.2 手动触发/兜底推送寰宇订单。将本地 PostgreSQL 三张寰宇表的已保存快照写入 MySQL
  fastify.post<{ Params: { id: string } }>('/api/v1/orders/:id/huanyu/push', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const paramId = String(request.params.id || '').trim()
    const orderId = parseInt(paramId, 10)
    let order: any = null
    let ddbh: string | null = null

    if (Number.isFinite(orderId)) {
      order = await prisma.order.findUnique({
        where: { id: orderId },
        select: { id: true, source: true, sourceOrderNo: true, huanyuOrderNo: true, rawJson: true }
      })
      if (order) {
        ddbh = order.huanyuOrderNo
        if (!ddbh) {
          const rows = await prisma.$queryRaw<Array<{ DDBH: string }>>`
            SELECT "DDBH" FROM "HY_FACT_DDCX_NEW"
            WHERE "BDQD_DDBH" = ${order.sourceOrderNo} OR "DDBH" = ${order.sourceOrderNo}
            ORDER BY "xtsj_" DESC NULLS LAST LIMIT 1
          `
          ddbh = rows[0]?.DDBH ?? null
        }
      }
    }

    // 支持以 DDBH (如 HYYD2026...) 或 'huanyu-HYYD...' 直接反查
    if (!ddbh) {
      const cleanDdbh = paramId.startsWith('huanyu-') ? paramId.slice(7) : paramId
      const rows = await prisma.$queryRaw<Array<{ DDBH: string }>>`
        SELECT "DDBH" FROM "HY_FACT_DDCX_NEW" WHERE "DDBH" = ${cleanDdbh} LIMIT 1
      `
      ddbh = rows[0]?.DDBH ?? null
    }

    if (!ddbh) return reply.status(404).send({ error: '请先保存并创建本地寰宇订单后再推送' })

    try {
      const raw = (order?.rawJson && typeof order.rawJson === 'object' && !Array.isArray(order.rawJson))
        ? order.rawJson as Record<string, unknown>
        : {}
      const isTaikangRegistrationAssistance = order ? isTaikangRegistrationAssistanceOrder(order, raw) : false
      const result = await pushHuanyuOrderToMysql(prisma, ddbh, {
        excludeOrderUpdateColumns: isTaikangRegistrationAssistance
          ? REGISTRATION_ASSIST_REMOTE_AUTHORITATIVE_COLUMNS
          : []
      })
      if (order?.id && typeof order.id === 'number') {
        await prisma.$executeRaw`
          INSERT INTO b_order_huanyu_push_logs (order_id, huanyu_order_no, status, message, pushed_by_employee_id)
          VALUES (${order.id}, ${ddbh}, 'succeeded', ${isTaikangRegistrationAssistance
            ? `已推送主订单、${result.escortCount} 条陪诊明细及附件快照；6 项挂号协助远端权威字段未覆盖`
            : `已推送主订单、${result.escortCount} 条陪诊明细及附件快照`}, ${request.employee.id})
        `.catch(() => undefined)
      }
      return reply.send({ data: { ok: true, ddbh, escortCount: result.escortCount } })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'MySQL 推送失败'
      if (order?.id && typeof order.id === 'number') {
        await prisma.$executeRaw`
          INSERT INTO b_order_huanyu_push_logs (order_id, huanyu_order_no, status, message, pushed_by_employee_id)
          VALUES (${order.id}, ${ddbh}, 'failed', ${message.slice(0, 4000)}, ${request.employee.id})
        `.catch(() => undefined)
      }
      fastify.log.error({ err: error, paramId, ddbh }, '推送寰宇订单到 MySQL 失败')
      return reply.status(500).send({ error: `推送寰宇订单失败：${message}` })
    }
  })

  // 挂号协助退款成功后使用：只把远端 MySQL 的六项权威字段回写到本地 PostgreSQL。
  // 退款接口不在本服务内，后续由其成功回调/前端成功分支调用本接口；绝不向远端写入退款字段。
  fastify.post<{ Params: { id: string } }>('/api/v1/orders/:id/huanyu/refresh-registration-assist-fields', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderId = parseInt(request.params.id, 10)
    if (!Number.isFinite(orderId)) return reply.status(400).send({ error: '订单ID非法' })

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, source: true, sourceOrderNo: true, huanyuOrderNo: true, rawJson: true }
    })
    if (!order) return reply.status(404).send({ error: '订单不存在' })
    const raw = (order.rawJson && typeof order.rawJson === 'object' && !Array.isArray(order.rawJson))
      ? order.rawJson as Record<string, unknown>
      : {}
    if (!isTaikangRegistrationAssistanceOrder(order, raw)) {
      return reply.status(400).send({ error: '仅泰康挂号协助订单可刷新挂号退款字段' })
    }

    let ddbh = order.huanyuOrderNo
    if (!ddbh) {
      const rows = await prisma.$queryRaw<Array<{ DDBH: string }>>`
        SELECT "DDBH" FROM "HY_FACT_DDCX_NEW"
        WHERE "BDQD_DDBH" = ${order.sourceOrderNo} OR "DDBH" = ${order.sourceOrderNo}
        ORDER BY "xtsj_" DESC NULLS LAST LIMIT 1
      `
      ddbh = rows[0]?.DDBH ?? null
    }
    if (!ddbh) return reply.status(404).send({ error: '尚未关联寰宇订单，无法刷新挂号退款字段' })

    try {
      const refreshed = await refreshRegistrationAssistFieldsFromMysql(prisma, String(ddbh))
      if (!refreshed) return reply.status(404).send({ error: '远端寰宇订单不存在，无法刷新挂号退款字段' })
      return reply.send({ data: { ok: true, ddbh: String(ddbh) } })
    } catch (error) {
      const message = error instanceof Error ? error.message : '远端 MySQL 查询失败'
      fastify.log.error({ err: error, orderId, ddbh }, '刷新挂号协助退款字段失败')
      return reply.status(500).send({ error: `刷新挂号退款字段失败：${message}` })
    }
  })

  // 泰康挂号协助退款：客户端只提交退款金额；ABI 鉴权及 appsecret 均留在后端。
  fastify.post<{ Params: { id: string }; Body: { refundAmount?: unknown } }>('/api/v1/orders/:id/huanyu/register-refund', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderId = parseInt(request.params.id, 10)
    if (!Number.isFinite(orderId)) return reply.status(400).send({ error: '订单ID非法' })
    const refundAmount = parseRefundAmount(request.body?.refundAmount)
    if (refundAmount == null) return reply.status(400).send({ error: '退款金额必须是大于 0 的数值，且最多保留两位小数' })

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, source: true, sourceOrderNo: true, huanyuOrderNo: true, rawJson: true }
    })
    if (!order) return reply.status(404).send({ error: '订单不存在' })
    const raw = (order.rawJson && typeof order.rawJson === 'object' && !Array.isArray(order.rawJson))
      ? order.rawJson as Record<string, unknown>
      : {}
    if (!isTaikangRegistrationAssistanceOrder(order, raw)) {
      return reply.status(400).send({ error: '仅泰康挂号协助订单可办理挂号退款' })
    }

    let ddbh = order.huanyuOrderNo
    if (!ddbh) {
      const rows = await prisma.$queryRaw<Array<{ DDBH: string }>>`
        SELECT "DDBH" FROM "HY_FACT_DDCX_NEW"
        WHERE "BDQD_DDBH" = ${order.sourceOrderNo} OR "DDBH" = ${order.sourceOrderNo}
        ORDER BY "xtsj_" DESC NULLS LAST LIMIT 1
      `
      ddbh = rows[0]?.DDBH ?? null
    }
    if (!ddbh) return reply.status(404).send({ error: '尚未关联寰宇订单，无法办理退款' })

    const huanyuRows = await prisma.$queryRaw<Array<{
      DDBH: string
      registerAmount: unknown
      advanceRegisterAmount: unknown
      refundCustAmount: unknown
      aliPayTradeNo: unknown
    }>>`
      SELECT "DDBH", "registerAmount", "advanceRegisterAmount", "refundCustAmount", "aliPayTradeNo"
      FROM "HY_FACT_DDCX_NEW" WHERE "DDBH" = ${String(ddbh)} LIMIT 1
    `
    const huanyuOrder = huanyuRows[0]
    if (!huanyuOrder) return reply.status(404).send({ error: '本地寰宇订单不存在，无法办理退款' })
    const priorRefundAmount = parseRefundAmount(huanyuOrder.refundCustAmount)
    if (priorRefundAmount != null && priorRefundAmount > 0) {
      return reply.status(400).send({ error: '已经退款，请勿二次操作，请确认！' })
    }
    const advanceRegistrationFee = parseRefundAmount(huanyuOrder.advanceRegisterAmount)
    if (advanceRegistrationFee == null) {
      return reply.status(400).send({ error: '垫付挂号费金额未大于 0，不能办理退款' })
    }
    if (refundAmount > advanceRegistrationFee) {
      return reply.status(400).send({ error: `退款金额不能大于垫付挂号费金额 ${advanceRegistrationFee}` })
    }
    const aliTradeNo = typeof huanyuOrder.aliPayTradeNo === 'string' ? huanyuOrder.aliPayTradeNo.trim() : String(huanyuOrder.aliPayTradeNo ?? '').trim()
    if (!aliTradeNo) return reply.status(400).send({ error: '缺少支付宝支付账号，不能办理退款' })

    let refundResult
    try {
      refundResult = await requestAbiRefund({ orderNo: String(ddbh), aliTradeNo, refundAmount })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'ABI 退款请求失败'
      fastify.log.warn({ orderId, ddbh, refundAmount, err: error }, 'ABI 挂号退款失败')
      return reply.status(502).send({ error: `退款失败：${message}` })
    }

    // ABI 本身不会回写寰宇订单表。退款成功后先写入本地 PostgreSQL，
    // 页面即可显示；后续由“确认推送寰宇订单信息”将该字段写回远端 MySQL。
    let localRecorded = false
    try {
      const updated = await prisma.$executeRaw`
        UPDATE "HY_FACT_DDCX_NEW"
        SET "refundCustAmount" = ${refundAmount}
        WHERE "DDBH" = ${String(ddbh)}
      `
      if (updated !== 1) throw new Error('本地寰宇订单退款金额更新失败')
      localRecorded = true
    } catch (error) {
      // 外部退款已经成功，绝不能将其误报为失败或让前端可再次发起退款。
      fastify.log.error({ orderId, ddbh, refundAmount, err: error }, '退款成功后写入本地退款金额失败')
      return reply.send({
        data: {
          ok: true,
          ddbh: String(ddbh),
          message: `${refundResult.message}；但本地退款金额保存失败，请勿重复退款并联系技术人员`,
          localRecorded: false,
          refreshed: false
        }
      })
    }

    // 仅刷新其余五项远端权威字段，不会覆盖刚落库的 refundCustAmount。
    let refreshed = false
    try {
      refreshed = await refreshRegistrationAssistFieldsFromMysql(prisma, String(ddbh))
    } catch (error) {
      fastify.log.warn({ orderId, ddbh, err: error }, '退款成功后的挂号协助字段刷新失败')
    }
    return reply.send({ data: { ok: true, ddbh: String(ddbh), message: refundResult.message, localRecorded, refreshed } })
  })

function cleanHospitalName(val: unknown): string | null {
  if (typeof val !== 'string') return null
  const s = val.trim()
  if (!s || s === '-' || s === '--') return null
  if (/^\d+$/.test(s)) return null
  // 过滤形如 "江苏省-泰州市-泰兴市" 或以省/市/区/县结尾且不含医院关键词的地区字符串
  const isRegionFormat = /(?:省.*市|市.*区|市.*县)/.test(s) || /^[^-]+-[^-]+-[^-]+$/.test(s)
  const hasHospitalKeyword = /(?:医院|卫生院|诊所|中心|门诊部|妇幼|医学院)/.test(s)
  if (isRegionFormat && !hasHospitalKeyword) return null
  if (/(?:省|市|区|县)$/.test(s) && !hasHospitalKeyword) return null
  return s
}

function cleanDeptName(val: unknown): string | null {
  if (typeof val !== 'string') return null
  const s = val.trim()
  if (!s || s === '-' || s === '--') return null
  if (/^\d+$/.test(s)) return null
  return s
}

function cleanDoctorName(val: unknown): string | null {
  if (typeof val !== 'string') return null
  const s = val.trim()
  if (!s || s === '-' || s === '--') return null
  if (/^\d+$/.test(s)) return null
  return s
}

function isCancelledOrderText(status: string | null | undefined): boolean {
  return Boolean(status && (status.includes('已取消') || status.includes('无责取消') || status.includes('取消')))
}

let channelProductCache: {
  timestamp: number
  p72: Array<{ id: string; name: string; price: string }>
  p62: Array<{ id: string; name: string; price: string }>
} | null = null

async function getCachedChannelProducts() {
  const now = Date.now()
  if (channelProductCache && now - channelProductCache.timestamp < 5 * 60 * 1000) {
    return channelProductCache
  }
  try {
    const [p72, p62] = await Promise.all([
      listHuanyuChannelProducts('0072', ''),
      listHuanyuChannelProducts('0062', '')
    ])
    channelProductCache = { timestamp: now, p72, p62 }
    return channelProductCache
  } catch (err) {
    if (channelProductCache) return channelProductCache
    return { timestamp: now, p72: [], p62: [] }
  }
}

function calculateChannelProductPrice(
  products: Array<{ id: string; name: string; price: string }>,
  candidateNames: unknown[],
  isCancelled: boolean
): number | null {
  if (isCancelled) return 0
  const cleanCandidates = candidateNames
    .map((c) => (typeof c === 'string' ? c.trim() : ''))
    .filter(Boolean)
  if (cleanCandidates.length === 0) return null

  // 1. 精确匹配（ID 或 名称）
  for (const c of cleanCandidates) {
    const byId = products.find((p) => p.id === c)
    if (byId && byId.price && Number.isFinite(Number(byId.price))) return Number(byId.price)
    const byName = products.find((p) => p.name === c)
    if (byName && byName.price && Number.isFinite(Number(byName.price))) return Number(byName.price)
  }

  // 2. 常见业务类型关键词智能模糊匹配
  for (const c of cleanCandidates) {
    if (c.includes('挂号协助')) {
      const p = products.find((x) => x.name.includes('挂号协助（副高及以上）')) || products.find((x) => x.name.includes('挂号协助'))
      if (p && p.price && Number.isFinite(Number(p.price))) return Number(p.price)
    }
    if (c.includes('全程门诊') || c.includes('全程专家门诊')) {
      if (c.includes('点名')) {
        const p = products.find((x) => x.name === '全程门诊（点名）')
        if (p && p.price && Number.isFinite(Number(p.price))) return Number(p.price)
      }
      const p = products.find((x) => x.name === '全程门诊')
      if (p && p.price && Number.isFinite(Number(p.price))) return Number(p.price)
    }
    if (c.includes('单次门诊')) {
      if (c.includes('点名')) {
        const p = products.find((x) => x.name === '单次门诊（点名）')
        if (p && p.price && Number.isFinite(Number(p.price))) return Number(p.price)
      }
      const p = products.find((x) => x.name === '单次门诊')
      if (p && p.price && Number.isFinite(Number(p.price))) return Number(p.price)
    }
    if (c.includes('住院护工')) {
      const p = products.find((x) => x.name.includes('住院护工协助（15天）')) || products.find((x) => x.name.includes('住院护工协助'))
      if (p && p.price && Number.isFinite(Number(p.price))) return Number(p.price)
    }
    if (c.includes('住院') || c.includes('病房')) {
      const p = products.find((x) => x.name === '住院服务')
      if (p && p.price && Number.isFinite(Number(p.price))) return Number(p.price)
    }
    if (c.includes('电话问诊') || c.includes('问诊')) {
      const p = products.find((x) => x.name === '电话问诊')
      if (p && p.price && Number.isFinite(Number(p.price))) return Number(p.price)
    }
    if (c.includes('检查加急') || c.includes('加急')) {
      const p = products.find((x) => x.name.includes(c) || c.includes(x.name))
      if (p && p.price && Number.isFinite(Number(p.price))) return Number(p.price)
    }
    if (c.includes('就医交通') || c.includes('接送')) {
      const p = products.find((x) => x.name.includes('就医交通协助'))
      if (p && p.price && Number.isFinite(Number(p.price))) return Number(p.price)
    }
    const fuzzy = products.find((x) => x.name.includes(c) || c.includes(x.name))
    if (fuzzy && fuzzy.price && Number.isFinite(Number(fuzzy.price))) return Number(fuzzy.price)
  }
  return null
}

function matchingHuanyuFact(predicate: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "HY_FACT_DDCX_NEW" AS f
    WHERE (f."DDBH" = o."huanyu_order_no" OR (o."source" <> 'huanyu' AND f."BDQD_DDBH" = o."source_order_no"))
      AND ${predicate}
  )`
}

  // 4. 查询订单 GET /api/v1/orders
  fastify.get<{
    Querystring: {
      source?: string
      sourceCategory?: string
      status?: string
      pool?: string
      assignedEmployeeId?: string
      assignedEmployeeCode?: string
      page?: string | number
      pageSize?: string | number
      query?: string
      sortKey?: string
      sortDir?: 'asc' | 'desc'
      applicationNo?: string
      sourceOrderNo?: string
      huanyuOrderNo?: string
      serviceType?: string
      customerName?: string
      accountManager?: string
      hospital?: string
      dept?: string
      doctor?: string
      minAmount?: string | number
      maxAmount?: string | number
      startDate?: string
      endDate?: string
    }
  }>(
    '/api/v1/orders',
    async (request, reply) => {
      const {
        source,
        sourceCategory,
        status,
        pool,
        assignedEmployeeId,
        assignedEmployeeCode,
        page,
        pageSize,
        query,
        sortKey,
        sortDir,
        applicationNo,
        sourceOrderNo,
        huanyuOrderNo,
        serviceType,
        customerName,
        accountManager,
        hospital,
        dept,
        doctor,
        minAmount,
        maxAmount,
        startDate,
        endDate
      } = request.query

      const conditions: Prisma.Sql[] = []
      const factConditions: Prisma.Sql[] = []
      let captureEmployeeId: number | null = null
      if (source) conditions.push(Prisma.sql`o."source" = ${source}`)
      const allowedSourceCategories = ['taikang_register', 'taikang_green', 'huanyu_self']
      if (sourceCategory && !allowedSourceCategories.includes(sourceCategory)) {
        return reply.status(400).send({ error: '不支持的订单来源分类' })
      }
      if (sourceCategory) {
        conditions.push(Prisma.sql`o."source_category" = ${sourceCategory}`)
      }
      if (pool) conditions.push(Prisma.sql`o."raw_json"->>'pool' = ${pool}`)
      if (assignedEmployeeId) {
        captureEmployeeId = parseInt(assignedEmployeeId, 10)
      } else if (assignedEmployeeCode) {
        const employee = await ensureEmployeeByCode(prisma, assignedEmployeeCode)
        captureEmployeeId = employee.id
      } else if (pool !== 'public') {
        if (!request.employee) return reply.status(401).send({ error: '未登录' })
        captureEmployeeId = request.employee.id
      }
      if (captureEmployeeId !== null) {
        conditions.push(Prisma.sql`o."assigned_employee_id" = ${captureEmployeeId}`)
      }

      if (status?.trim()) factConditions.push(Prisma.sql`f."DD_state" = ${status.trim()}`)
      const lane = (request.query as any).lane
      const laneStatuses: Record<string, string> = {
        todo: '待跟进', doing: '待预约', await_backfill: '待交付', done: '预约完成待支付'
      }
      if (lane && lane !== 'all') {
        const laneStatus = laneStatuses[String(lane)]
        factConditions.push(laneStatus ? Prisma.sql`f."DD_state" = ${laneStatus}` : Prisma.sql`FALSE`)
      }

      const q = typeof query === 'string' ? query.trim() : ''
      const hName = typeof hospital === 'string' ? hospital.trim() : ''
      const dName = typeof dept === 'string' ? dept.trim() : ''
      const docName = typeof doctor === 'string' ? doctor.trim() : ''
      const serviceName = typeof serviceType === 'string' ? serviceType.trim() : ''
      const [qDocIds, qDeptIds, qHospIds, qProdIds, hospIds, deptIds, doctorIds, productIds] = await Promise.all([
        q ? findHuanyuDoctorIdsByName(q).catch(() => []) : Promise.resolve([]),
        q ? findHuanyuDepartmentIdsByName(q).catch(() => []) : Promise.resolve([]),
        q ? findHuanyuHospitalIdsByName(q).catch(() => []) : Promise.resolve([]),
        q ? findHuanyuProductIdsByName(q).catch(() => []) : Promise.resolve([]),
        hName ? findHuanyuHospitalIdsByName(hName).catch(() => []) : Promise.resolve([]),
        dName ? findHuanyuDepartmentIdsByName(dName).catch(() => []) : Promise.resolve([]),
        docName ? findHuanyuDoctorIdsByName(docName).catch(() => []) : Promise.resolve([]),
        serviceName ? findHuanyuProductIdsByName(serviceName).catch(() => []) : Promise.resolve([])
      ])

      if (q) {
        const term = `%${q}%`
        const factSearch: Prisma.Sql[] = [
          Prisma.sql`f."JZR_XM" ILIKE ${term}`,
          Prisma.sql`f."DDBH" ILIKE ${term}`,
          Prisma.sql`f."BDQD_DDBH" ILIKE ${term}`,
          Prisma.sql`f."KHJL" ILIKE ${term}`,
          Prisma.sql`f."H_NAME" ILIKE ${term}`,
          Prisma.sql`f."H_KS" ILIKE ${term}`,
          Prisma.sql`f."H_YS" ILIKE ${term}`,
          Prisma.sql`f."BDQD_FWXM" ILIKE ${term}`
        ]
        if (qDocIds.length) factSearch.push(Prisma.sql`f."H_YS" IN (${Prisma.join(qDocIds)})`)
        if (qDeptIds.length) factSearch.push(Prisma.sql`f."H_KS" IN (${Prisma.join(qDeptIds)})`)
        if (qHospIds.length) factSearch.push(Prisma.sql`f."H_NAME" IN (${Prisma.join(qHospIds)})`)
        if (qProdIds.length) factSearch.push(Prisma.sql`f."BDQD_FWXM" IN (${Prisma.join(qProdIds)})`)
        conditions.push(Prisma.sql`(
          o."customer_name" ILIKE ${term} OR o."customer_phone" ILIKE ${term}
          OR (o."source" <> 'huanyu' AND o."source_order_no" ILIKE ${term})
          OR o."huanyu_order_no" ILIKE ${term}
          OR o."raw_json"->>'crmApplyNo' ILIKE ${term}
          OR o."raw_json"->>'applyNo' ILIKE ${term}
          OR ${matchingHuanyuFact(Prisma.sql`(${Prisma.join(factSearch, ' OR ')})`)}
        )`)
      }

      if (applicationNo?.trim()) {
        const term = `%${applicationNo.trim()}%`
        conditions.push(Prisma.sql`(
          o."raw_json"->>'crmApplyNo' ILIKE ${term}
          OR o."raw_json"->>'applyNo' ILIKE ${term}
          OR o."detail_json"#>>'{recommendations,crmApplyNo}' ILIKE ${term}
          OR o."detail_json"#>>'{recommendations,applyNo}' ILIKE ${term}
        )`)
      }
      if (sourceOrderNo?.trim()) {
        conditions.push(Prisma.sql`o."source" <> 'huanyu' AND o."source_order_no" ILIKE ${`%${sourceOrderNo.trim()}%`}`)
      }
      if (huanyuOrderNo?.trim()) factConditions.push(Prisma.sql`f."DDBH" ILIKE ${`%${huanyuOrderNo.trim()}%`}`)
      if (customerName?.trim()) factConditions.push(Prisma.sql`f."JZR_XM" ILIKE ${`%${customerName.trim()}%`}`)
      if (accountManager?.trim()) factConditions.push(Prisma.sql`f."KHJL" ILIKE ${`%${accountManager.trim()}%`}`)
      if (hName) {
        const predicates: Prisma.Sql[] = [Prisma.sql`f."H_NAME" ILIKE ${`%${hName}%`}`]
        if (hospIds.length) predicates.push(Prisma.sql`f."H_NAME" IN (${Prisma.join(hospIds)})`)
        factConditions.push(Prisma.sql`(${Prisma.join(predicates, ' OR ')})`)
      }
      if (dName) {
        const predicates: Prisma.Sql[] = [Prisma.sql`f."H_KS" ILIKE ${`%${dName}%`}`]
        if (deptIds.length) predicates.push(Prisma.sql`f."H_KS" IN (${Prisma.join(deptIds)})`)
        factConditions.push(Prisma.sql`(${Prisma.join(predicates, ' OR ')})`)
      }
      if (docName) {
        const predicates: Prisma.Sql[] = [Prisma.sql`f."H_YS" ILIKE ${`%${docName}%`}`]
        if (doctorIds.length) predicates.push(Prisma.sql`f."H_YS" IN (${Prisma.join(doctorIds)})`)
        factConditions.push(Prisma.sql`(${Prisma.join(predicates, ' OR ')})`)
      }
      if (serviceName) {
        const predicates: Prisma.Sql[] = [Prisma.sql`f."BDQD_FWXM" ILIKE ${`%${serviceName}%`}`]
        if (productIds.length) predicates.push(Prisma.sql`f."BDQD_FWXM" IN (${Prisma.join(productIds)})`)
        factConditions.push(Prisma.sql`(${Prisma.join(predicates, ' OR ')})`)
      }
      const minimum = minAmount === undefined || minAmount === '' ? null : Number(minAmount)
      const maximum = maxAmount === undefined || maxAmount === '' ? null : Number(maxAmount)
      if (minimum !== null && Number.isFinite(minimum)) factConditions.push(Prisma.sql`f."DDJE" >= ${minimum}`)
      if (maximum !== null && Number.isFinite(maximum)) factConditions.push(Prisma.sql`f."DDJE" <= ${maximum}`)
      if (factConditions.length) conditions.push(matchingHuanyuFact(Prisma.sql`(${Prisma.join(factConditions, ' AND ')})`))
      if (startDate) {
        const start = parseShanghaiDateTime(startDate)
        if (Number.isFinite(start.getTime())) conditions.push(Prisma.sql`o."created_at" >= ${start}`)
      }
      if (endDate) {
        const end = new Date(parseShanghaiDateTime(endDate.slice(0, 10)).getTime() + 24 * 60 * 60 * 1000 - 1)
        if (Number.isFinite(end.getTime())) conditions.push(Prisma.sql`o."created_at" <= ${end}`)
      }

      const whereSql = conditions.length ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty
      const isPaginated = page !== undefined || pageSize !== undefined
      const pageNum = Math.max(1, parseInt(String(page || 1), 10) || 1)
      const sizeNum = Math.max(1, Math.min(100, parseInt(String(pageSize || 20), 10) || 20))
      const dir = sortDir === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`
      const poolEnteredAtOrderSql = Prisma.sql`COALESCE(o."pool_entered_at", o."created_at") ${dir}, o."id" ${dir}`
      let orderSql = sortKey === 'poolEnteredAt' || !sortKey ? poolEnteredAtOrderSql : Prisma.sql`o."created_at" ${dir}, o."id" ${dir}`
      if (sortKey === 'updatedAt') orderSql = Prisma.sql`o."updated_at" ${dir}, o."id" ${dir}`
      if (sortKey === 'customerName') orderSql = Prisma.sql`o."customer_name" ${dir}, o."id" ${dir}`
      if (sortKey === 'status' || sortKey === 'hospital') {
        const field = sortKey === 'status' ? Prisma.raw('f."DD_state"') : Prisma.raw('f."H_NAME"')
        orderSql = Prisma.sql`(
          SELECT ${field} FROM "HY_FACT_DDCX_NEW" AS f
          WHERE (f."DDBH" = o."huanyu_order_no" OR (o."source" <> 'huanyu' AND f."BDQD_DDBH" = o."source_order_no"))
            AND ${field} IS NOT NULL AND BTRIM(${field}) <> ''
          ORDER BY CASE WHEN f."DDBH" = o."huanyu_order_no" THEN 0 ELSE 1 END, f."DDBH"
          LIMIT 1
        ) ${dir} NULLS LAST, o."created_at" DESC, o."id" DESC`
      }

      try {
        const totalCount = isPaginated
          ? Number((await prisma.$queryRaw<Array<{ total: number }>>`
              SELECT COUNT(*)::int AS total FROM "orders" AS o ${whereSql}
            `)[0]?.total ?? 0)
          : 0
        const pageStart = (pageNum - 1) * sizeNum
        const totalPages = Math.ceil(totalCount / sizeNum)
        let pageRows: Array<{ id: number }>
        if (isPaginated && (sortKey === 'poolEnteredAt' || !sortKey) && pageNum === totalPages && pageNum > 1) {
          const finalPageSize = totalCount - pageStart
          const reversePoolEnteredAtOrderSql = sortDir === 'asc'
            ? Prisma.sql`COALESCE(o."pool_entered_at", o."created_at") DESC, o."id" DESC`
            : Prisma.sql`COALESCE(o."pool_entered_at", o."created_at") ASC, o."id" ASC`
          pageRows = await prisma.$queryRaw<Array<{ id: number }>>`
            SELECT o."id" FROM "orders" AS o ${whereSql}
            ORDER BY ${reversePoolEnteredAtOrderSql}
            LIMIT ${finalPageSize}
          `
          pageRows.reverse()
        } else if (isPaginated) {
          pageRows = await prisma.$queryRaw<Array<{ id: number }>>`
            SELECT o."id" FROM "orders" AS o ${whereSql}
            ORDER BY ${orderSql} LIMIT ${sizeNum} OFFSET ${pageStart}
          `
        } else {
          pageRows = await prisma.$queryRaw<Array<{ id: number }>>`
            SELECT o."id" FROM "orders" AS o ${whereSql} ORDER BY ${orderSql}
          `
        }
        const pageIds = pageRows.map((row) => row.id)
        const pageOrder = new Map(pageIds.map((id, index) => [id, index]))
        const orders = await prisma.order.findMany({
          where: { id: { in: pageIds } },
          select: {
            id: true,
            source: true,
            sourceOrderNo: true,
            customerName: true,
            customerPhone: true,
            hospital: true,
            dept: true,
            doctor: true,
            status: true,
            orderState: true,
            huanyuOrderNo: true,
            rawJson: true,
            detailJson: true,
            assignedEmployee: {
              select: { id: true, name: true }
            },
            createdAt: true,
            poolEnteredAt: true,
            sourceCategory: true,
            updatedAt: true,
            _count: { select: { calls: true, materials: true } },
            calls: {
              select: { startedAt: true },
              orderBy: { startedAt: 'desc' },
              take: 1
            },
            materials: {
              select: { type: true, createdAt: true },
              orderBy: { createdAt: 'desc' }
            }
          }
        })
        orders.sort((a, b) => (pageOrder.get(a.id) ?? 0) - (pageOrder.get(b.id) ?? 0))

        // 批量查询对应的 HY_FACT_DDCX_NEW 记录
        const huanyuNos = Array.from(new Set(orders.map((o) => o.huanyuOrderNo).filter((v): v is string => Boolean(v))))
        const bOrderNos = Array.from(new Set(orders.filter((o) => o.source !== 'huanyu').map((o) => o.sourceOrderNo).filter((v): v is string => Boolean(v))))
        const factMatches: Prisma.Sql[] = []
        if (huanyuNos.length) factMatches.push(Prisma.sql`"DDBH" IN (${Prisma.join(huanyuNos)})`)
        if (bOrderNos.length) factMatches.push(Prisma.sql`"BDQD_DDBH" IN (${Prisma.join(bOrderNos)})`)
        const huanyuRows = factMatches.length > 0
          ? await prisma.$queryRaw<Array<{
              DDBH: string
              BDQD_DDBH: string | null
              DD_state: string | null
              DDJE: any
              KHJL: string | null
              H_NAME: string | null
              H_KS: string | null
              H_YS: string | null
              JZR_XM: string | null
              BDQD_FWXM: string | null
              xtsj_: string | null
            }>>`
              SELECT "DDBH", "BDQD_DDBH", "DD_state", "DDJE", "KHJL", "H_NAME", "H_KS", "H_YS", "JZR_XM", "BDQD_FWXM", "xtsj_"
              FROM "HY_FACT_DDCX_NEW"
              WHERE ${Prisma.join(factMatches, ' OR ')}
            `
          : []

        // 分别按寰宇号和 B 端号归类，复制服务单沿用母单 B 端号。
        type WorkbenchHuanyuRow = {
          DDBH: string
          BDQD_DDBH: string | null
          DD_state: string | null
          DDJE: any
          KHJL: string | null
          H_NAME: string | null
          H_KS: string | null
          H_YS: string | null
          JZR_XM: string | null
          BDQD_FWXM: string | null
          xtsj_: string | null
        }
        const huanyuRowsByNo = new Map<string, WorkbenchHuanyuRow[]>()
        const huanyuRowsByBNo = new Map<string, WorkbenchHuanyuRow[]>()

        for (const row of huanyuRows) {
          huanyuRowsByNo.set(row.DDBH, [row])
          if (row.BDQD_DDBH) huanyuRowsByBNo.set(row.BDQD_DDBH, [...(huanyuRowsByBNo.get(row.BDQD_DDBH) ?? []), row])
        }

        const allFwxmCodes = huanyuRows.map(r => r.BDQD_FWXM).filter((x): x is string => Boolean(x && x.trim()))
        const allHospCodes = huanyuRows.map(r => r.H_NAME).filter((x): x is string => Boolean(x && x.trim()))
        const allDeptCodes = huanyuRows.map(r => r.H_KS).filter((x): x is string => Boolean(x && x.trim()))
        const allDoctorCodes = huanyuRows.map(r => r.H_YS).filter((x): x is string => Boolean(x && x.trim()))

        const [channelProductMap, hospitalDictMap, deptDictMap, doctorDictMap] = await Promise.all([
          findHuanyuChannelProductsByIds(allFwxmCodes),
          findHuanyuHospitalsByIds(allHospCodes),
          findHuanyuDepartmentsByIds(allDeptCodes),
          findHuanyuDoctorsByIds(allDoctorCodes)
        ])

        const orderIds = orders.map((o) => o.id)
        const applicationNos = Array.from(
          new Set(
            orders
              .map((o) => ((o.rawJson ?? {}) as Record<string, unknown>).crmApplyNo)
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map((x) => x.trim())
          )
        )
        const messagesForOrders = (orderIds.length || applicationNos.length)
          ? await prisma.message.findMany({
              where: {
                ...(captureEmployeeId ? { employeeId: captureEmployeeId } : {}),
                OR: [
                  ...(orderIds.length ? [{ orderId: { in: orderIds } }] : []),
                  ...(applicationNos.length ? [{ applicationNo: { in: applicationNos } }] : [])
                ]
              },
              select: { id: true, orderId: true, applicationNo: true }
            })
          : []
        const appToOrderIds = new Map<string, number[]>()
        for (const o of orders) {
          const appNo = ((o.rawJson ?? {}) as Record<string, unknown>).crmApplyNo
          if (typeof appNo !== 'string' || !appNo.trim()) continue
          const key = appNo.trim()
          const ids = appToOrderIds.get(key) ?? []
          ids.push(o.id)
          appToOrderIds.set(key, ids)
        }
        const messageIdsByOrderId = new Map<number, Set<number>>()
        for (const orderId of orderIds) messageIdsByOrderId.set(orderId, new Set<number>())
        for (const message of messagesForOrders) {
          if (message.orderId && messageIdsByOrderId.has(message.orderId)) {
            messageIdsByOrderId.get(message.orderId)!.add(message.id)
          }
          if (message.applicationNo) {
            for (const orderId of appToOrderIds.get(message.applicationNo) ?? []) {
              messageIdsByOrderId.get(orderId)?.add(message.id)
            }
          }
        }

        const data = orders.map((o: any) => {
          const raw = (o.rawJson ?? {}) as Record<string, unknown>
          // 匹配当前订单的所有寰宇服务记录
          const matchedHuanyuRows: WorkbenchHuanyuRow[] = [
            ...(o.huanyuOrderNo ? huanyuRowsByNo.get(o.huanyuOrderNo) ?? [] : []),
            ...(o.source !== 'huanyu' && o.sourceOrderNo ? huanyuRowsByBNo.get(o.sourceOrderNo) ?? [] : [])
          ].filter((item, index, rows) => rows.findIndex((r) => r.DDBH === item.DDBH) === index)
          matchedHuanyuRows.sort((a, b) => {
            if (a.DDBH === o.huanyuOrderNo) return -1
            if (b.DDBH === o.huanyuOrderNo) return 1
            return a.DDBH.localeCompare(b.DDBH)
          })

          // 寰宇状态
          const huanyuOrderStatus = matchedHuanyuRows[0]?.DD_state || null
          const taikangOrderStateName = taikangOrderStateNameOf(raw, o.status)
          const taikangOrderState = taikangOrderStateOf(raw, o.orderState)
          const taikangCaseStatus = stringOrNull(raw.taikangCaseStatus) ?? stringOrNull(raw.caseStatus)
          const taikangWaitType = stringOrNull(raw.taikangWaitType) ?? stringOrNull(raw.waitType)
          const taikangServState = stringOrNull(raw.taikangServState) ?? stringOrNull(raw.servState)
          const workbenchLane = deriveWorkbenchLane(huanyuOrderStatus)
          const serviceStage = deriveServiceStage(workbenchLane)
          const rec = ((o.detailJson as any)?.recommendations ?? {}) as Record<string, unknown>
          const claimedAt = o.createdAt.toISOString()

          // 1. 客户姓名：优先取不含 * 的真实姓名
          const hPatientName = matchedHuanyuRows.find(r => r.JZR_XM && !r.JZR_XM.includes('*'))?.JZR_XM
          const customerNameRow =
            (hPatientName ? hPatientName.trim() : undefined) ??
            (rec.patientName && !String(rec.patientName).includes('*') ? String(rec.patientName).trim() : undefined) ??
            (rec.insurName && !String(rec.insurName).includes('*') ? String(rec.insurName).trim() : undefined) ??
            (raw.patientName && !String(raw.patientName).includes('*') ? String(raw.patientName).trim() : undefined) ??
            (raw.insurName && !String(raw.insurName).includes('*') ? String(raw.insurName).trim() : undefined) ??
            (o.customerName && !String(o.customerName).includes('*') ? String(o.customerName).trim() : undefined) ??
            (raw.patientName as string | undefined) ??
            o.customerName

          const customerPhoneRow =
            (raw.paMobile as string | undefined) ??
            (rec.paMobile as string | undefined) ??
            (rec.ecpPhone as string | undefined) ??
            o.customerPhone ??
            null

          // 列表业务字段只采用寰宇事实表；事实表无值时保持空白。
          const hNameRaw = matchedHuanyuRows.find(r => r.H_NAME?.trim())?.H_NAME?.trim()
          const hNameResolved = hNameRaw ? (hospitalDictMap.get(hNameRaw)?.name ?? cleanHospitalName(hNameRaw)) : null
          const hospitalRow = hNameResolved
          const hKsRaw = matchedHuanyuRows.find(r => r.H_KS?.trim())?.H_KS?.trim()
          const hKsResolved = hKsRaw ? (deptDictMap.get(hKsRaw)?.name ?? cleanDeptName(hKsRaw)) : null
          const deptRow = hKsResolved
          const hYsRaw = matchedHuanyuRows.find(r => r.H_YS?.trim())?.H_YS?.trim()
          const hYsResolved = hYsRaw ? (doctorDictMap.get(hYsRaw)?.name ?? cleanDoctorName(hYsRaw)) : null
          const doctorRow = hYsResolved

          // 5. 客户经理：优先取 HY_FACT_DDCX_NEW 的客户经理，没有的话取 orders 表的 assigned_employee_id (关联 employees.name)
          const hKhjl = matchedHuanyuRows.find(r => r.KHJL?.trim())?.KHJL?.trim()
          const accountManagerRow = hKhjl ?? null

          // 7. 业务类型名称
          const primaryFwxm = matchedHuanyuRows[0]?.BDQD_FWXM
          const matchedPrimaryProd = primaryFwxm ? channelProductMap.get(primaryFwxm.trim()) : null
          const serviceTypeRow =
            (raw.poolType === 'register' ? '挂号协助' : null) ??
            matchedPrimaryProd?.name ??
            (primaryFwxm && !/^\d+$/.test(primaryFwxm.trim()) ? primaryFwxm : null) ??
            stringOrNull(raw.itemName) ??
            stringOrNull(raw.serviceType) ??
            stringOrNull(raw.serviceName) ??
            null
          const serviceItemNameRow = stringOrNull(rec.serviceItemName) ?? stringOrNull(raw.serviceItemName)

          const firstJe = matchedHuanyuRows[0]?.DDJE != null && Number.isFinite(Number(matchedHuanyuRows[0].DDJE))
            ? Number(matchedHuanyuRows[0].DDJE)
            : null
          const orderAmountRow = firstJe

          // 区分自营订单（无B端单号，只有寰宇订单号）与外部渠道订单
          const isSelfOperated = o.source === 'huanyu' || (typeof o.sourceOrderNo === 'string' && o.sourceOrderNo.startsWith('HYYD'))
          const huanyuOrderNoRow =
            o.huanyuOrderNo ??
            matchedHuanyuRows[0]?.DDBH ??
            (isSelfOperated ? o.sourceOrderNo : null) ??
            null
          const bOrderNoRow = isSelfOperated ? null : o.sourceOrderNo

          // 多次复制服务单列表
          const huanyuOrders = matchedHuanyuRows.map((r, index) => {
            const rowJe = r.DDJE != null && Number.isFinite(Number(r.DDJE)) ? Number(r.DDJE) : null
            const matchedSubProd = r.BDQD_FWXM ? channelProductMap.get(r.BDQD_FWXM.trim()) : null
            const resolvedSubServiceName =
              matchedSubProd?.name ||
              (r.BDQD_FWXM && !/^\d+$/.test(r.BDQD_FWXM.trim()) ? r.BDQD_FWXM : null) ||
              serviceTypeRow ||
              ''
            return {
              id: r.DDBH,
              ddbh: r.DDBH,
              huanyuOrderNo: r.DDBH,
              bOrderNo: r.BDQD_DDBH || (isSelfOperated ? null : o.sourceOrderNo),
              isClone: index > 0,
              sequence: index + 1,
              status: r.DD_state || '',
              serviceName: resolvedSubServiceName,
              amount: rowJe,
              accountManager: r.KHJL?.trim() || '',
              hospital: r.H_NAME ? (hospitalDictMap.get(r.H_NAME.trim())?.name || cleanHospitalName(r.H_NAME)) || '' : '',
              dept: r.H_KS ? (deptDictMap.get(r.H_KS.trim())?.name || cleanDeptName(r.H_KS)) || '' : '',
              doctor: r.H_YS ? (doctorDictMap.get(r.H_YS.trim())?.name || cleanDoctorName(r.H_YS)) || '' : '',
              patientName: r.JZR_XM || customerNameRow,
              createdAt: o.createdAt.toISOString()
            }
          })

          const intendDateRow =
            (raw.intendDate as string | undefined) ??
            (rec.intendDate as string | undefined) ??
            null
          const intendDateAmorpmRow =
            (raw.intendDateAmorpm as string | undefined) ??
            (rec.intendDateAmorpm as string | undefined) ??
            null

          const audioCount = o._count?.calls ?? 0
          const messageCount = messageIdsByOrderId.get(o.id)?.size ?? 0
          const textCount = messageCount + (o.materials ?? []).filter((m: any) => m.type === 'text').length
          const imageCount = (o.materials ?? []).filter((m: any) => m.type === 'image').length
          const materialCount = audioCount + textCount + imageCount

          const lastCallAt = o.calls?.[0]?.startedAt
            ? new Date(o.calls[0].startedAt).getTime()
            : 0
          const lastMatAt = o.materials?.[0]?.createdAt
            ? new Date(o.materials[0].createdAt).getTime()
            : 0
          const lastTs = Math.max(lastCallAt, lastMatAt)
          const lastMaterialAt = lastTs > 0 ? new Date(lastTs).toISOString() : null

          const { _count, calls, materials, detailJson, assignedEmployee, ...rest } = o
          void _count
          void calls
          void materials
          void detailJson
          void assignedEmployee

          return {
            ...rest,
            sourceOrderNo: bOrderNoRow ?? '',
            bOrderNo: bOrderNoRow,
            huanyuOrderNo: huanyuOrderNoRow,
            status: huanyuOrderStatus ?? '',
            huanyuOrderStatus,
            taikangOrderState,
            taikangOrderStateName,
            taikangCaseStatus,
            taikangWaitType,
            taikangServState,
            workbenchLane,
            serviceStage,
            customerName: customerNameRow,
            customerPhone: customerPhoneRow,
            accountManager: accountManagerRow,
            hospital: hospitalRow,
            dept: deptRow,
            doctor: doctorRow,
            orderAmount: orderAmountRow,
            serviceType: serviceTypeRow,
            serviceItemName: serviceItemNameRow,
            huanyuOrders,
            poolEnteredAt: (o.poolEnteredAt ?? o.createdAt).toISOString(),
            sourceCategory: o.sourceCategory,
            isAiHospital: false,
            isAiDept: false,
            isAiDoctor: false,
            intendDate: intendDateRow,
            intendDateAmorpm: intendDateAmorpmRow,
            claimedAt,
            audioCount,
            textCount,
            imageCount,
            materialCount,
            lastMaterialAt
          }
        })

        if (isPaginated) {
          return reply.send({
            data,
            total: totalCount,
            page: pageNum,
            pageSize: sizeNum,
            totalPages
          })
        }

        return reply.send({ data })
      } catch (err: any) {
        return reply.status(500).send({ error: '查询订单失败: ' + err.message })
      }
    }
  )

  // 5. 工作台触发申领 POST /api/v1/orders/:id/claim
  // 注意: 申领的员工 ID 直接从 token 解出来（auth 中间件已注入 request.employee），
  // 忽略 body 里的 employeeId，避免客户端写死 ID 与数据库不匹配
  fastify.post<{ Params: { id: string }; Body: ClaimOrderPayload }>('/api/v1/orders/:id/claim', async (request, reply) => {
    const orderId = parseInt(request.params.id, 10)
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const employeeId = request.employee.id

    try {
      const order = await prisma.order.findUnique({
        where: { id: orderId }
      })

      if (!order) {
        return reply.status(404).send({ error: '订单不存在' })
      }

      if (order.status !== '候选') {
        return reply.status(400).send({ error: '只能申领“候选”状态的订单' })
      }

      // 更新订单状态及分配的员工
      const updatedOrder = await prisma.order.update({
        where: { id: orderId },
        data: {
          status: '已申领',
          assignedEmployeeId: employeeId
        }
      })

      // skipTaikang：待申领页"只展示、先不写泰康"——只在我方库里标记申领，不下发插件指令、不操作泰康。
      if (request.body?.skipTaikang) {
        return reply.send({ data: { order: updatedOrder, commandId: null, taikangSkipped: true } })
      }

      // 创建一个发给插件 (ext) 的申领控制指令
      const command = await prisma.command.create({
        data: {
          target: 'ext',
          action: 'claim',
          payloadJson: {
            orderId: order.id,
            sourceOrderNo: order.sourceOrderNo,
            customerName: order.customerName,
            hospital: order.hospital,
            dept: order.dept,
            doctor: order.doctor
          },
          status: 'pending'
        }
      })

      // 通过 WebSocket 主动推送指令给该员工绑定的浏览器插件 (ext)
      const conn = activeConnections.get(employeeId)
      if (conn && conn.ext && conn.ext.readyState === 1) { // 1 = OPEN
        conn.ext.send(JSON.stringify({
          type: 'command',
          commandId: command.id,
          action: command.action,
          payload: command.payloadJson
        }))
        fastify.log.info(`已通过 WebSocket 向员工 ${employeeId} 推送申领指令 ${command.id}`)
      } else {
        fastify.log.warn(`员工 ${employeeId} 的浏览器插件未建立 WebSocket 连接，指令 ${command.id} 将由其短轮询获取`)
      }

      return reply.send({ data: { order: updatedOrder, commandId: command.id } })
    } catch (err: any) {
      fastify.log.error('申领订单出错:', err)
      return reply.status(500).send({ error: '申领订单失败: ' + err.message })
    }
  })

  // 6. 插件轮询待执行指令 GET /api/v1/commands
  fastify.get<{ Querystring: { target?: string; status?: string } }>('/api/v1/commands', async (request, reply) => {
    const { target, status } = request.query

    const where: any = {}
    if (target) where.target = target
    if (status) where.status = status

    try {
      const commands = await prisma.command.findMany({
        where,
        orderBy: { createdAt: 'asc' }
      })
      return reply.send({ data: commands })
    } catch (err: any) {
      return reply.status(500).send({ error: '获取指令失败: ' + err.message })
    }
  })

  // 7. 指令完成回报 POST /api/v1/commands/:id/done
  fastify.post<{ Params: { id: string }; Body: CommandDonePayload }>('/api/v1/commands/:id/done', async (request, reply) => {
    const commandId = parseInt(request.params.id, 10)
    const { result, error } = request.body

    try {
      const command = await prisma.command.findUnique({
        where: { id: commandId }
      })

      if (!command) {
        return reply.status(404).send({ error: '指令不存在' })
      }

      const isSuccess = !error
      const updatedCommand = await prisma.command.update({
        where: { id: commandId },
        data: {
          status: isSuccess ? 'done' : 'failed',
          executedAt: new Date()
        }
      })

      // 如果申领指令执行成功，我们可以直接在这里把订单状态更正为“进行中”
      const orderId = (command.payloadJson as any).orderId
      if (orderId && isSuccess) {
        await prisma.order.update({
          where: { id: orderId },
          data: { status: '进行中' }
        })
      }

      return reply.send({ data: updatedCommand })
    } catch (err: any) {
      return reply.status(500).send({ error: '更新指令状态失败: ' + err.message })
    }
  })

  // 7.5 会话列表 GET /api/v1/conversations （当前员工，按 channel+conversationName 聚合）
  // 返回每个会话：消息数、最近一条预览、关联订单（如有）
  fastify.get<{ Querystring: { channel?: string } }>('/api/v1/conversations', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const employeeId = request.employee.id
    const channelFilter = request.query.channel
    try {
      // 用原生 SQL 一次性聚合，避免 N+1
      const rows = await prisma.$queryRaw<Array<{
        channel: string
        conversation_name: string
        message_count: bigint
        last_at: Date
        last_text: string
        last_order_id: number | null
      }>>`
        SELECT m.channel,
               m.conversation_name,
               COUNT(*)::bigint AS message_count,
               MAX(m.captured_at) AS last_at,
               (
                 SELECT content_text FROM messages m2
                  WHERE m2.employee_id = m.employee_id
                    AND m2.channel = m.channel
                    AND m2.conversation_name = m.conversation_name
                  ORDER BY m2.captured_at DESC LIMIT 1
               ) AS last_text,
               (
                 SELECT order_id FROM messages m3
                  WHERE m3.employee_id = m.employee_id
                    AND m3.channel = m.channel
                    AND m3.conversation_name = m.conversation_name
                    AND m3.order_id IS NOT NULL
                  ORDER BY m3.captured_at DESC LIMIT 1
               ) AS last_order_id
          FROM messages m
         WHERE m.employee_id = ${employeeId}
           ${channelFilter ? Prisma.sql`AND m.channel = ${channelFilter}` : Prisma.empty}
         GROUP BY m.channel, m.conversation_name, m.employee_id
         ORDER BY MAX(m.captured_at) DESC
      `

      // 一次性查关联订单
      const orderIds = Array.from(new Set(rows.map((r) => r.last_order_id).filter((x): x is number => x !== null)))
      const orders = orderIds.length > 0
        ? await prisma.order.findMany({
            where: { id: { in: orderIds } },
            select: { id: true, sourceOrderNo: true, customerName: true, status: true }
          })
        : []
      const orderMap = new Map(orders.map((o) => [o.id, o]))

      const data = rows.map((r) => ({
        channel: r.channel as 'wechat' | 'wxwork',
        conversationName: r.conversation_name,
        messageCount: Number(r.message_count),
        lastMessageAt: r.last_at.toISOString(),
        lastMessagePreview: (r.last_text || '').slice(0, 30),
        order: r.last_order_id ? (orderMap.get(r.last_order_id) ?? null) : null
      }))
      return reply.send({ data })
    } catch (err: any) {
      fastify.log.error('查询会话列表失败:', err)
      return reply.status(500).send({ error: '查询会话列表失败: ' + err.message })
    }
  })

  // 7.6 单个会话的全部消息 GET /api/v1/conversations/:channel/:name/messages
  fastify.get<{ Params: { channel: string; name: string } }>(
    '/api/v1/conversations/:channel/:name/messages',
    async (request, reply) => {
      if (!request.employee) return reply.status(401).send({ error: '未登录' })
      const employeeId = request.employee.id
      const employeeName = request.employee.name
      const { channel, name } = request.params
      const conversationName = decodeURIComponent(name)
      try {
        const messages = await prisma.message.findMany({
          where: { employeeId, channel, conversationName },
          orderBy: [{ sortTime: { sort: 'asc', nulls: 'last' } }, { capturedAt: 'asc' }]
        })
        // 取该会话最近一条关联的订单
        const latestWithOrder = [...messages].reverse().find((m) => m.orderId !== null)
        const order = latestWithOrder?.orderId
          ? await prisma.order.findUnique({
              where: { id: latestWithOrder.orderId },
              select: { id: true, sourceOrderNo: true, customerName: true, status: true }
            })
          : null
        return reply.send({
          data: {
            messages: messages.map((m) => ({
              id: m.id,
              senderName: m.senderName,
              contentText: m.contentText,
              capturedAt: m.capturedAt.toISOString(),
              isMine: m.senderName === employeeName, // 后端判断我方
              hasScreenshot: !!m.screenshotOssKey,
              orderId: m.orderId
            })),
            order
          }
        })
      } catch (err: any) {
        fastify.log.error('查询会话消息失败:', err)
        return reply.status(500).send({ error: '查询会话消息失败: ' + err.message })
      }
    }
  )

  // 7.7 单条消息截图的 presigned URL
  fastify.get<{ Params: { id: string } }>('/api/v1/messages/:id/screenshot-url', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const messageId = parseInt(request.params.id, 10)
    try {
      const msg = await prisma.message.findUnique({ where: { id: messageId } })
      if (!msg) return reply.status(404).send({ error: '消息不存在' })
      if (msg.employeeId !== request.employee.id) {
        return reply.status(403).send({ error: '不能查看他人的消息' })
      }
      if (!msg.screenshotOssKey) {
        return reply.status(404).send({ error: '该消息无截图' })
      }
      const url = await minioPublicClient.presignedGetObject(
        env.minioBucketScreenshots,
        msg.screenshotOssKey,
        60 * 60
      )
      return reply.send({ data: { url, expiresIn: 3600 } })
    } catch (err: any) {
      fastify.log.error('获取消息截图 URL 失败:', err)
      return reply.status(500).send({ error: '获取消息截图 URL 失败: ' + err.message })
    }
  })

  // 7.8 订单的消息类 AI 摘要 GET /api/v1/orders/:id/messages/ai-summary
  // 返回该订单最新一条 type='message' 的 AiSummary，用户接 LLM 后 INSERT 即可
  fastify.get<{ Params: { id: string } }>('/api/v1/orders/:id/messages/ai-summary', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderId = parseInt(request.params.id, 10)
    try {
      const summary = await prisma.aiSummary.findFirst({
        where: { orderId, type: 'message' },
        orderBy: { createdAt: 'desc' }
      })
      return reply.send({
        data: summary
          ? {
              id: summary.id,
              content: summary.content,
              model: summary.model,
              createdAt: summary.createdAt.toISOString()
            }
          : null
      })
    } catch (err: any) {
      fastify.log.error('查询消息 AI 摘要失败:', err)
      return reply.status(500).send({ error: '查询消息 AI 摘要失败: ' + err.message })
    }
  })

  // 8. 上报微信消息 POST /api/v1/messages
  fastify.post<{ Body: CreateMessagePayload }>('/api/v1/messages', async (request, reply) => {
    const { channel, conversationName, senderName, contentText, screenshotOssKey, capturedAt, orderId, orderNoCandidate } = request.body
    // 优先用鉴权头对应的员工（sidecar 采集上报时只带工号，不带 employeeId）
    const employeeId = request.employee?.id ?? request.body.employeeId
    if (!employeeId) return reply.status(401).send({ error: '未登录或缺少 employeeId' })

    try {
      let finalOrderId = orderId ?? null
      let finalApplicationNo: string | null = null
      if (finalOrderId) {
        const providedOrder = await prisma.order.findFirst({
          where: { id: finalOrderId, assignedEmployeeId: employeeId },
          select: { rawJson: true }
        })
        finalApplicationNo = providedOrder ? applicationNosForConversationMatch(providedOrder.rawJson)[0] ?? null : null
      }
      // 调试信息：记录每一步匹配过程，随响应返回给客户端（tray-app 展示在采集调试日志里）
      const _debug: {
        matchMethod: string; candidate?: string
        matchedOrderId?: number | null; matchedApplicationNo?: string | null; reason?: string
      } = { matchMethod: 'none' }

      // 客户会话只按申请号字段 rawJson.crmApplyNo 识别；COD/sourceOrderNo 不参与会话自动绑定。
      // 但正文含「渠道订单号」的派单消息，精准通过该字段匹配 source_order_no 关联当前消息。
      if (!finalOrderId) {
        const escortMatch = parseEscortDispatchTemplate(contentText)
        if (escortMatch.matched && escortMatch.channelOrderNo) {
          const matchedOrder = await prisma.order.findFirst({
            where: { sourceOrderNo: { equals: escortMatch.channelOrderNo, mode: 'insensitive' } },
            select: { id: true, rawJson: true }
          })
          if (matchedOrder) {
            finalOrderId = matchedOrder.id
            finalApplicationNo = applicationNosForConversationMatch(matchedOrder.rawJson)[0] ?? null
            _debug.matchMethod = 'escort_dispatch_template'
            _debug.matchedOrderId = matchedOrder.id
            _debug.matchedApplicationNo = finalApplicationNo
          }
        }
      }

      if (!finalOrderId) {
        const cand = extractOrderCandidate(orderNoCandidate) ?? extractOrderCandidate(conversationName)
        if (cand) {
          _debug.candidate = cand.raw
          const matched = await resolveApplicationForCandidate(
            employeeId,
            channel,
            conversationName,
            cand.raw,
            cand.kind,
            screenshotOssKey ?? null,
            parseShanghaiDateTime(capturedAt)
          )
          if (matched) {
            finalApplicationNo = matched.applicationNo
            finalOrderId = matched.orderId
            _debug.matchMethod = 'application_no'
            _debug.matchedApplicationNo = matched.applicationNo
            _debug.matchedOrderId = matched.orderId
          } else {
            _debug.matchMethod = 'unmatched_ref'
            _debug.reason = 'application_no_not_found'
          }
        } else {
          _debug.matchMethod = 'no_candidate'
        }
      } else {
        _debug.matchMethod = 'provided'
        _debug.matchedOrderId = finalOrderId
        _debug.matchedApplicationNo = finalApplicationNo
      }

      const content = contentText.trim()
      if (!content) return reply.status(400).send({ error: 'contentText 不能为空' })
      const capAt = parseShanghaiDateTime(capturedAt)
      const senderType = 'other'
      const normalized = normalizeMessageContentForDedupe(content)
      const contentHash = hashDedupePart(normalized)
      const dedupeScope = finalApplicationNo
        ? `application:${finalApplicationNo}`
        : `conversation:${normalizeConversationNameForDedupe(conversationName)}`
      const dedupeKey = hashDedupePart(`${employeeId}|${channel}|${dedupeScope}|${senderType}|${contentHash}`)
      const legacyNormalized = content.replace(/\s+/g, '')
      const legacyContentHash = hashDedupePart(legacyNormalized)
      const legacyDedupeKey = hashDedupePart(`${employeeId}|${conversationName}|${senderType}|${legacyContentHash}`)

      const existing = await prisma.message.findUnique({
        where: { dedupeKey },
        select: { id: true, orderId: true, applicationNo: true }
      }) ?? await prisma.message.findUnique({
        where: { dedupeKey: legacyDedupeKey },
        select: { id: true, orderId: true, applicationNo: true }
      })

      const message = existing
        ? await prisma.message.update({
            where: { id: existing.id },
            data: {
              seenCount: { increment: 1 },
              lastSeenAt: capAt,
              orderId: existing.orderId ?? finalOrderId,
              applicationNo: existing.applicationNo ?? finalApplicationNo,
              contentHash,
              dedupeKey
            }
          })
        : await prisma.message.create({
            data: {
              orderId: finalOrderId,
              applicationNo: finalApplicationNo,
              channel,
              conversationName,
              senderName: senderName ?? null,
              senderType,
              contentText: content,
              screenshotOssKey: screenshotOssKey ?? null,
              capturedAt: capAt,
              employeeId,
              sortTime: capAt,
              contentHash,
              dedupeKey,
              seenCount: 1,
              firstSeenAt: capAt,
              lastSeenAt: capAt
            }
          })

      return reply.send({ data: message, _debug })
    } catch (err: any) {
      fastify.log.error('微信消息上报失败:', err)
      return reply.status(500).send({ error: '微信消息上报失败: ' + err.message })
    }
  })

  // 8.2 待确认订单号引用 —— 截图标题里有订单号(COD/fwyy…)但解析不到订单，存这里给员工/客户确认。
  //     UI 由另一端开发，这里提供：列出 / 确认绑定 / 忽略 三个接口。详见 docs/订单号待确认_交接说明.md
  // 列表（当前员工，默认只看 pending）
  fastify.get<{ Querystring: { status?: string } }>('/api/v1/unmatched-order-refs', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const status = request.query.status || 'pending'
    const rows = await prisma.unmatchedOrderRef.findMany({
      where: { employeeId: request.employee.id, status },
      orderBy: { updatedAt: 'desc' }
    })
    const allOrderIds = new Set<number>()
    for (const r of rows) {
      const ids = (r.candidateOrderIds as unknown as number[] | null) ?? []
      for (const id of ids) if (typeof id === 'number') allOrderIds.add(id)
    }
    const candidateOrders = allOrderIds.size
      ? await prisma.order.findMany({
          where: { id: { in: [...allOrderIds] }, assignedEmployeeId: request.employee.id },
          select: { id: true, sourceOrderNo: true, customerName: true, status: true, rawJson: true }
        })
      : []
    const candidateMap = new Map(candidateOrders.map((o) => [o.id, o]))
    return reply.send({
      data: rows.map((r) => {
        const ids = (r.candidateOrderIds as unknown as number[] | null) ?? []
        return {
          ...r,
          candidateOrders: ids.map((id) => candidateMap.get(id)).filter(Boolean).map((o) => ({
            id: o!.id,
            sourceOrderNo: o!.sourceOrderNo,
            customerName: o!.customerName,
            status: o!.status,
            applicationNo: ((o!.rawJson ?? {}) as Record<string, unknown>).crmApplyNo ?? null,
            ccodApplyNo: ((o!.rawJson ?? {}) as Record<string, unknown>).applyNo ?? null
          }))
        }
      })
    })
  })

  // 确认：把某条待确认绑定到指定订单（同时回填该会话下未关联的消息到该订单）
  fastify.post<{ Params: { id: string }; Body: { orderId: number } }>(
    '/api/v1/unmatched-order-refs/:id/confirm',
    async (request, reply) => {
      if (!request.employee) return reply.status(401).send({ error: '未登录' })
      const id = parseInt(request.params.id, 10)
      const { orderId } = request.body || ({} as { orderId: number })
      if (!Number.isFinite(orderId)) return reply.status(400).send({ error: 'orderId 必填' })

      const ref = await prisma.unmatchedOrderRef.findUnique({ where: { id } })
      if (!ref || ref.employeeId !== request.employee.id) {
        return reply.status(404).send({ error: '记录不存在' })
      }
      const order = await prisma.order.findUnique({ where: { id: orderId } })
      if (!order) return reply.status(404).send({ error: '订单不存在' })
      if (order.assignedEmployeeId !== request.employee.id) {
        return reply.status(403).send({ error: '不能确认到其他员工的订单' })
      }

      const applicationNo = applicationNosForConversationMatch(order.rawJson)[0] ?? null
      const applicationOrderCount = applicationNo
        ? await prisma.order.count({ where: { rawJson: { path: ['crmApplyNo'], equals: applicationNo } } })
        : 0
      const compatibleOrderId = !applicationNo || applicationOrderCount === 1 ? orderId : null
      await prisma.unmatchedOrderRef.update({
        where: { id },
        data: { status: 'confirmed', resolvedOrderId: orderId, resolvedApplicationNo: applicationNo }
      })
      // 回填：该员工、该会话名下、还没关联申请号/订单的消息，挂到确认的申请号/订单上
      const backfilled = await prisma.message.updateMany({
        where: { employeeId: ref.employeeId, conversationName: ref.conversationName, applicationNo: null, orderId: null },
        data: { orderId: compatibleOrderId, applicationNo }
      })
      return reply.send({ data: { ok: true, applicationNo, orderId: compatibleOrderId, backfilledMessages: backfilled.count } })
    }
  )

  // 忽略：标记为 rejected（不是客户会话 / 不需要绑定）
  fastify.post<{ Params: { id: string } }>(
    '/api/v1/unmatched-order-refs/:id/reject',
    async (request, reply) => {
      if (!request.employee) return reply.status(401).send({ error: '未登录' })
      const id = parseInt(request.params.id, 10)
      const ref = await prisma.unmatchedOrderRef.findUnique({ where: { id } })
      if (!ref || ref.employeeId !== request.employee.id) {
        return reply.status(404).send({ error: '记录不存在' })
      }
      await prisma.unmatchedOrderRef.update({ where: { id }, data: { status: 'rejected' } })
      return reply.send({ data: { ok: true } })
    }
  )

  // ──────────────── 8.3 订单跟进提醒与桌面通知 ────────────────
  // 列表（当前员工，支持按 B 端单号、寰宇单号或 status 过滤）
  fastify.get<{ Querystring: { status?: string; dueOnly?: string; popupOnly?: string; orderNo?: string; huanyuOrderNo?: string } }>('/api/v1/order-reminders', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const { status, dueOnly, popupOnly, orderNo, huanyuOrderNo } = request.query
    const employeeId = request.employee.id

    const conditions: string[] = ['employee_id = $1']
    const params: any[] = [employeeId]

    if (status && status !== 'all') {
      if (status === 'pending') {
        conditions.push(`status IN ('pending', 'unread')`)
        // 上传录音提醒只在各自的当天批次窗口内有效，错过窗口后客户端启动也不补弹。
        conditions.push(`NOT (
          type = 'upload_recording' AND (
            remind_time < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
            OR (
              COALESCE(extra_data->>'snoozed', 'false') != 'true'
              AND (
                (extra_data->>'slot' = '1130' AND (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time >= TIME '12:00')
                OR (extra_data->>'slot' = '1730' AND (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time >= TIME '18:00')
              )
            )
          )
        )`)
      } else {
        params.push(status)
        conditions.push(`status = $${params.length}`)
      }
    }
    if (dueOnly === 'true') conditions.push(`remind_time <= NOW()`)
    if (popupOnly === 'true') {
      conditions.push(`NOT EXISTS (
        SELECT 1 FROM order_reminder_popup_dismissals d
         WHERE d.employee_id = order_reminders.employee_id
           AND d.reminder_id = order_reminders.id
           AND d.generation = order_reminders.notification_generation
      )`)
    }
    if (orderNo && huanyuOrderNo) {
      params.push(huanyuOrderNo)
      const huanyuPosition = params.length
      params.push(orderNo)
      const bOrderPosition = params.length
      conditions.push(`(huanyu_order_no = $${huanyuPosition} OR (order_no = $${bOrderPosition} AND huanyu_order_no IS NULL))`)
    } else if (huanyuOrderNo) {
      params.push(huanyuOrderNo)
      conditions.push(`huanyu_order_no = $${params.length}`)
    } else if (orderNo) {
      params.push(orderNo)
      conditions.push(`(order_no = $${params.length} AND huanyu_order_no IS NULL)`)
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const sql = `SELECT * FROM order_reminders ${whereClause} ORDER BY remind_time ASC, id DESC`
    
    try {
      const rows = await (prisma as any).$queryRawUnsafe(sql, ...params)
      return reply.send({ data: rows })
    } catch (err: any) {
      fastify.log.error('查询提醒失败:', err)
      return reply.status(500).send({ error: '查询提醒列表失败: ' + err.message })
    }
  })

  // 收起桌面浮窗只记录当前提醒周期已展示，不改变提醒的业务状态。
  fastify.post<{ Body: { items?: Array<{ id?: number; generation?: number }> } }>(
    '/api/v1/order-reminders/dismiss-popup',
    async (request, reply) => {
      if (!request.employee) return reply.status(401).send({ error: '未登录' })
      const employeeId = request.employee.id
      const items = Array.isArray(request.body?.items) ? request.body.items.slice(0, 500) : []
      if (items.length === 0) return reply.send({ data: { dismissed: 0 } })

      let dismissed = 0
      try {
        for (const item of items) {
          const id = Number(item.id)
          const generation = Number(item.generation)
          if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(generation) || generation <= 0) continue
          const rows = await (prisma as any).$queryRawUnsafe(
            `INSERT INTO order_reminder_popup_dismissals (employee_id, reminder_id, generation)
             SELECT $1, r.id, r.notification_generation
               FROM order_reminders r
              WHERE r.id = $2 AND r.employee_id = $1
                AND r.notification_generation = $3
                AND r.status IN ('pending', 'unread')
             ON CONFLICT (employee_id, reminder_id, generation) DO NOTHING
             RETURNING reminder_id;`,
            employeeId,
            id,
            generation
          )
          dismissed += rows.length
        }
        return reply.send({ data: { dismissed } })
      } catch (err: any) {
        fastify.log.error('收起提醒浮窗失败:', err)
        return reply.status(500).send({ error: '收起提醒浮窗失败: ' + err.message })
      }
    }
  )

  // 新建手工提醒
  fastify.post<{ Body: { orderNo?: string | null; huanyuOrderNo?: string | null; remindTime: string; content: string; type?: string; extraData?: any } }>(
    '/api/v1/order-reminders',
    async (request, reply) => {
      if (!request.employee) return reply.status(401).send({ error: '未登录' })
      const employeeId = request.employee.id
      const { orderNo, huanyuOrderNo, remindTime, content, type = 'manual', extraData = null } = request.body || {}
      const normalizedOrderNo = String(orderNo || '').trim() || null
      const normalizedHuanyuOrderNo = String(huanyuOrderNo || '').trim() || null

      if ((!normalizedOrderNo && !normalizedHuanyuOrderNo) || !remindTime || !content) {
        return reply.status(400).send({ error: 'orderNo 和 huanyuOrderNo 至少填写一个，且 remindTime、content 必填' })
      }

      const parsedRemindTime = parseShanghaiDateTime(remindTime)
      if (isNaN(parsedRemindTime.getTime())) {
        return reply.status(400).send({ error: 'remindTime 格式非法' })
      }

      try {
        const insertSql = `
          INSERT INTO order_reminders (order_no, huanyu_order_no, employee_id, type, content, remind_time, status, extra_data, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7::jsonb, NOW(), NOW())
          RETURNING *;
        `
        const rows = await (prisma as any).$queryRawUnsafe(
          insertSql,
          normalizedOrderNo,
          normalizedHuanyuOrderNo,
          employeeId,
          type,
          content,
          parsedRemindTime,
          extraData ? JSON.stringify(extraData) : null
        )
        return reply.send({ data: rows[0] })
      } catch (err: any) {
        fastify.log.error('创建提醒失败:', err)
        return reply.status(500).send({ error: '创建提醒失败: ' + err.message })
      }
    }
  )

  // 延后提醒（默认延后 10 分钟）
  fastify.post<{ Params: { id: string }; Body?: { minutes?: number } }>(
    '/api/v1/order-reminders/:id/snooze',
    async (request, reply) => {
      if (!request.employee) return reply.status(401).send({ error: '未登录' })
      const id = parseInt(request.params.id, 10)
      const minutes = request.body?.minutes == null ? 10 : Number(request.body.minutes)
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 1440) {
        return reply.status(400).send({ error: '延后分钟数必须在 1 到 1440 之间' })
      }
      const employeeId = request.employee.id

      try {
        const updateSql = `
          UPDATE order_reminders 
          SET remind_time = NOW() + ($1 || ' minutes')::INTERVAL,
              notification_generation = notification_generation + 1,
              extra_data = CASE
                WHEN type = 'upload_recording'
                  THEN jsonb_set(COALESCE(extra_data, '{}'::jsonb), '{snoozed}', 'true'::jsonb, true)
                ELSE extra_data
              END,
              status = 'pending', 
              updated_at = NOW()
          WHERE id = $2 AND employee_id = $3 AND status IN ('pending', 'unread')
          RETURNING *;
        `
        const rows = await (prisma as any).$queryRawUnsafe(updateSql, String(minutes), id, employeeId)
        if (!rows || rows.length === 0) {
          return reply.status(409).send({ error: '提醒已关闭或不可延后' })
        }
        return reply.send({ data: rows[0] })
      } catch (err: any) {
        fastify.log.error('延后提醒失败:', err)
        return reply.status(500).send({ error: '延后提醒失败: ' + err.message })
      }
    }
  )

  // 标记提醒已完成
  fastify.post<{ Params: { id: string } }>(
    '/api/v1/order-reminders/:id/done',
    async (request, reply) => {
      if (!request.employee) return reply.status(401).send({ error: '未登录' })
      const id = parseInt(request.params.id, 10)
      const employeeId = request.employee.id

      try {
        const updateSql = `
          UPDATE order_reminders 
          SET status = 'done', updated_at = NOW()
          WHERE id = $1 AND employee_id = $2
          RETURNING *;
        `
        const rows = await (prisma as any).$queryRawUnsafe(updateSql, id, employeeId)
        if (!rows || rows.length === 0) {
          return reply.status(404).send({ error: '提醒不存在或无权操作' })
        }
        return reply.send({ data: rows[0] })
      } catch (err: any) {
        fastify.log.error('完成提醒失败:', err)
        return reply.status(500).send({ error: '完成提醒失败: ' + err.message })
      }
    }
  )

  // 删除手工提醒
  fastify.delete<{ Params: { id: string } }>(
    '/api/v1/order-reminders/:id',
    async (request, reply) => {
      if (!request.employee) return reply.status(401).send({ error: '未登录' })
      const id = parseInt(request.params.id, 10)
      const employeeId = request.employee.id

      try {
        await (prisma as any).$queryRawUnsafe(
          'DELETE FROM order_reminders WHERE id = $1 AND employee_id = $2;',
          id,
          employeeId
        )
        return reply.send({ data: { ok: true } })
      } catch (err: any) {
        fastify.log.error('删除提醒失败:', err)
        return reply.status(500).send({ error: '删除提醒失败: ' + err.message })
      }
    }
  )

  // 顶部通知统计（获取待办提醒数、待确认单号数）
  fastify.get('/api/v1/notifications/summary', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const employeeId = request.employee.id

    try {
      const reminderCountRes: any = await (prisma as any).$queryRawUnsafe(
        `SELECT COUNT(*)::int AS count
           FROM order_reminders
          WHERE employee_id = $1
            AND status IN ('pending', 'unread')
            AND remind_time <= NOW()
            AND NOT (
              type = 'upload_recording' AND (
                remind_time < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
                OR (
                  COALESCE(extra_data->>'snoozed', 'false') != 'true'
                  AND (
                    (extra_data->>'slot' = '1130' AND (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time >= TIME '12:00')
                    OR (extra_data->>'slot' = '1730' AND (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time >= TIME '18:00')
                  )
                )
              )
            );`,
        employeeId
      )
      const remindersCount = Number(reminderCountRes?.[0]?.count || 0)

      const unmatchedCount = await prisma.unmatchedOrderRef.count({
        where: { employeeId, status: 'pending' }
      })

      return reply.send({
        data: {
          remindersCount,
          unmatchedRefsCount: unmatchedCount
        }
      })
    } catch (err: any) {
      fastify.log.error('查询通知统计失败:', err)
      return reply.status(500).send({ error: '查询通知统计失败: ' + err.message })
    }
  })

  // 8.4 整帧上报（新链路）——sidecar 出结构化、tray 逐帧转发全部 messages（含 system），
  //     后端做跨帧单消息去重 + 订单关联（+ 时间链 chatTime 在后续步骤填）。
  //     去重键 = 员工+会话名+说话人+内容哈希；命中只累加 seenCount，不重复入库/进时间线。
  //     与旧的逐条 /api/v1/messages 暂时并存：tray 切到本接口后再废弃旧接口。
  interface CaptureFrameBody {
    channel: string
    conversationName: string
    orderNoCandidate?: string
    screenshotOssKey?: string
    capturedAt: string
    messages: Array<{ speaker: string; name?: string | null; text: string; kind?: string | null }>
  }

  // 客户会话归属：标题候选号只匹配申请号字段 rawJson.crmApplyNo。
  // 返回申请号，以及仅当该申请号下只有 1 单时的兼容 orderId。
  async function resolveApplicationForConversation(
    employeeId: number,
    channel: string,
    conversationName: string,
    orderNoCandidate: string | undefined,
    screenshotOssKey: string | null,
    capturedAt: Date
  ): Promise<ApplicationMatch | null> {
    const cand = extractOrderCandidate(orderNoCandidate) ?? extractOrderCandidate(conversationName)
    if (!cand) return null
    return resolveApplicationForCandidate(
      employeeId,
      channel,
      conversationName,
      cand.raw,
      cand.kind,
      screenshotOssKey,
      capturedAt
    )
  }

  fastify.get('/api/v1/native-chat/collection-config', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录或缺少工号' })
    const config = await getNativeChatCollectionConfig(prisma)
    const collectionEnabled = !(await getDisabledNativeChatEmployees(prisma)).includes(request.employee.id)
    const capabilities = request.headers['x-native-chat-collection-capabilities']
    const supportsAccountScopedRules = typeof capabilities === 'string'
      && capabilities.split(',').some((item) => item.trim() === 'account-scoped-rules-v1')
    return reply.send({ data: { ...config, collectionEnabled, rules: !collectionEnabled ? [] : supportsAccountScopedRules
      ? config.rules : config.rules.filter((rule) => !rule.accountId) } })
  })

  fastify.post<{ Body: CaptureFrameBody }>('/api/v1/capture/frame', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录或缺少工号' })
    const employeeId = request.employee.id
    const { channel, conversationName, orderNoCandidate, screenshotOssKey, capturedAt, messages } = request.body
    if (!Array.isArray(messages)) return reply.status(400).send({ error: 'messages 必填且为数组' })
    const capAt = parseShanghaiDateTime(capturedAt)

    // 申请号归属：整帧只算一次
    const applicationMatch = await resolveApplicationForConversation(
      employeeId, channel, conversationName, orderNoCandidate, screenshotOssKey ?? null, capAt
    )
    const orderId = applicationMatch?.orderId ?? null
    const applicationNo = applicationMatch?.applicationNo ?? null

    let created = 0
    let merged = 0
    // 时间链：messages 已是屏幕从上到下的顺序；遇到时间锚点(system:time)就更新 anchor，
    // 其下方的消息 chatTime = 最近一个 anchor（往上翻看的历史消息靠它定位真实时间）。
    let anchor: Date | null = null
    for (const m of messages) {
      const content = (m.text ?? '').trim()
      if (!content) continue
      const senderType = m.speaker === 'self' || m.speaker === 'system' ? m.speaker : 'other'
      let chatTime: Date | null = anchor
      if (senderType === 'system' && m.kind === 'time') {
        const parsed = parseChatTime(content, capAt)
        if (parsed) {
          anchor = parsed
          chatTime = parsed
        }
      }
      let itemOrderId = orderId
      let itemApplicationNo = applicationNo
      if (!itemOrderId) {
        const escortMatch = parseEscortDispatchTemplate(content)
        if (escortMatch.matched && escortMatch.channelOrderNo) {
          const matchedOrder = await prisma.order.findFirst({
            where: { sourceOrderNo: { equals: escortMatch.channelOrderNo, mode: 'insensitive' } },
            select: { id: true, rawJson: true }
          })
          if (matchedOrder) {
            itemOrderId = matchedOrder.id
            itemApplicationNo = applicationNosForConversationMatch(matchedOrder.rawJson)[0] ?? null
          }
        }
      }

      const normalized = normalizeMessageContentForDedupe(content)
      const contentHash = hashDedupePart(normalized)
      const dedupeScope = itemApplicationNo
        ? `application:${itemApplicationNo}`
        : `conversation:${normalizeConversationNameForDedupe(conversationName)}`
      const dedupeKey = hashDedupePart(`${employeeId}|${channel}|${dedupeScope}|${senderType}|${contentHash}`)

      // 兼容旧 key：老数据按 employee+conversationName+senderType+去空白内容 去重，且没有 channel/applicationNo。
      // 命中旧记录时把它迁到新 key，避免部署后同一条旧消息被重新插入一次。
      const legacyNormalized = content.replace(/\s+/g, '')
      const legacyContentHash = hashDedupePart(legacyNormalized)
      const legacyDedupeKey = hashDedupePart(`${employeeId}|${conversationName}|${senderType}|${legacyContentHash}`)

      const existing = await prisma.message.findUnique({
        where: { dedupeKey },
        select: { id: true, orderId: true, applicationNo: true, chatTime: true }
      }) ?? await prisma.message.findUnique({
        where: { dedupeKey: legacyDedupeKey },
        select: { id: true, orderId: true, applicationNo: true, chatTime: true }
      })
      if (existing) {
        // 跨帧重复：累加次数 + 刷新最近时刻；订单/时间后补（之前没算出来、这次算出来了就补上）
        await prisma.message.update({
          where: { id: existing.id },
          data: {
            seenCount: { increment: 1 },
            lastSeenAt: capAt,
            orderId: existing.orderId ?? itemOrderId,
            applicationNo: existing.applicationNo ?? itemApplicationNo,
            contentHash,
            dedupeKey,
            chatTime: existing.chatTime ?? chatTime,
            // 之前没算出真实时间、这次算出来了 → 把排序键从 capturedAt 升级成真实 chatTime
            ...(existing.chatTime == null && chatTime != null ? { sortTime: chatTime } : {})
          }
        })
        merged++
      } else {
        await prisma.message.create({
          data: {
            orderId: itemOrderId,
            applicationNo: itemApplicationNo,
            channel,
            conversationName,
            senderName: m.name ?? null,
            contentText: content,
            screenshotOssKey: screenshotOssKey ?? null,
            capturedAt: capAt,
            employeeId,
            senderType,
            kind: senderType === 'system' ? (m.kind ?? 'other') : null,
            chatTime,
            sortTime: chatTime ?? capAt, // 排序键：有真实聊天时间用它，否则退回截图时刻
            contentHash,
            dedupeKey,
            seenCount: 1,
            firstSeenAt: capAt,
            lastSeenAt: capAt
          }
        })
        created++
      }
    }
    return reply.send({ data: { orderId, applicationNo, created, merged } })
  })

  interface CaptureDiagnosticImageBody {
    applicationNo: string
    channel: string
    conversationName: string
    capturedAt: string
    mimeType: string
    imageBase64: string
  }

  // 临时诊断图片：不参与消息去重，只保存客户端明确选中的一张图片及业务元数据。
  fastify.post<{ Body: CaptureDiagnosticImageBody }>('/api/v1/capture/diagnostic-image', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录或缺少工号' })
    const body = request.body
    if (!body || typeof body !== 'object') return reply.status(400).send({ error: '请求体不能为空' })
    const applicationNo = String(body.applicationNo ?? '').trim()
    const channel = String(body.channel ?? '').trim()
    const conversationName = String(body.conversationName ?? '').trim()
    const mimeType = String(body.mimeType ?? '').trim().toLowerCase()
    const capturedAt = parseShanghaiDateTime(body.capturedAt)
    if (!applicationNo || !channel || !conversationName || Number.isNaN(capturedAt.getTime())) {
      return reply.status(400).send({ error: 'applicationNo、channel、conversationName、capturedAt 必填且合法' })
    }
    if (!/^image\/(png|jpeg|jpg|bmp|webp)$/.test(mimeType)) {
      return reply.status(400).send({ error: 'mimeType 必须是支持的图片类型' })
    }
    if (typeof body.imageBase64 !== 'string' || !body.imageBase64.trim()) {
      return reply.status(400).send({ error: 'imageBase64 必填' })
    }

    let image: Buffer
    try {
      image = Buffer.from(body.imageBase64, 'base64')
    } catch {
      return reply.status(400).send({ error: '图片内容不是合法 base64' })
    }
    if (image.length === 0) return reply.status(400).send({ error: '图片内容为空' })
    if (image.length > 18 * 1024 * 1024) return reply.status(413).send({ error: '图片不能超过 18MB' })

    const minioBucket = 'capture-diagnostics'
    const extension = mimeType === 'image/jpeg' || mimeType === 'image/jpg' ? 'jpg' : mimeType.slice('image/'.length)
    const safeApplicationNo = encodeURIComponent(applicationNo)
    const safeConversationName = encodeURIComponent(conversationName).slice(0, 180)
    const timestamp = capturedAt.toISOString().replace(/[-:TZ.]/g, '').slice(0, 17)
    const minioKey = `capture-diagnostics/emp-${request.employee.id}__app-${safeApplicationNo}__at-${timestamp}__channel-${channel}__conv-${safeConversationName}__${randomUUID()}.${extension}`
    try {
      await minioClient.putObject(minioBucket, minioKey, image, image.length, { 'Content-Type': mimeType })
      return reply.send({ data: { objectKey: minioKey, applicationNo, capturedAt: capturedAt.toISOString() } })
    } catch (error: any) {
      await minioClient.removeObject(minioBucket, minioKey).catch(() => undefined)
      fastify.log.error('诊断图片上传失败:', error)
      return reply.status(500).send({ error: '诊断图片上传失败: ' + error.message })
    }
  })

  // 8.3 关键信息抽取（路线1 的 AI 环节）—— 后端调百炼文本 LLM，从"带说话人的对话"抽可回填关键字段。
  //     接口已建好、可独立调（body 直接传 messages），但不自动触发（先测 sidecar 结构化效果）。
  //     说话人已由 sidecar 用 OCR+颜色确定性判好，这里只做文本抽取，不用 VLM。
  fastify.post<{
    Body: { messages: KeyInfoMessage[]; orderContext?: KeyInfoContext }
  }>('/api/v1/ai/extract-key-info', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const { messages, orderContext } = request.body || ({} as { messages: KeyInfoMessage[] })
    if (!Array.isArray(messages) || messages.length === 0) {
      return reply.status(400).send({ error: 'messages 必填且非空' })
    }
    try {
      const result = await extractKeyInfo(messages, orderContext)
      return reply.send({ data: result })
    } catch (e: any) {
      fastify.log.error('关键信息抽取失败: ' + e.message)
      return reply.status(500).send({ error: '关键信息抽取失败: ' + e.message })
    }
  })

  // 8.4 消息结构化（路线1 的"解释层"）—— OCR 词块(含气泡颜色样本) → 带说话人的消息列表。
  //     纯函数、无状态：每帧自带输入、输出仅依赖本帧，多员工并发天然隔离不串。
  //     算法从 sidecar(C#)挪到后端(TS)，便于热更新/测试，且不必上传图片(只传词块+颜色样本)。
  fastify.post<{ Body: StructInput }>('/api/v1/capture/structure', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const body = request.body
    if (!body || !Array.isArray(body.blocks)) {
      return reply.status(400).send({ error: 'blocks 必填' })
    }
    try {
      const messages = structureMessages(body)
      return reply.send({ data: { messages } })
    } catch (e: any) {
      fastify.log.error('消息结构化失败: ' + e.message)
      return reply.status(500).send({ error: '消息结构化失败: ' + e.message })
    }
  })

  // 已停用：保留旧路由以兼容客户端，但不读取或生成订单 AI 简报。
  fastify.post<{ Params: { id: string } }>('/api/v1/orders/:id/brief/refresh', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.status(410).send({ error: '订单 AI 简报功能已停用' })
  })

  // 字段分析手动重跑入口；自动分析失败后会明确记录失败，可由员工在此重跑。
  fastify.post<{ Params: { id: string } }>('/api/v1/orders/:id/ai-fields/reanalyze', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const id = parseInt(request.params.id, 10)
    if (!Number.isFinite(id)) return reply.status(400).send({ error: '订单ID非法' })
    try {
      const result = await triggerOrderAiAnalysis(prisma, minioClient, id, { force: true })
      if (!result) return reply.status(404).send({ error: '订单不存在' })
      if (!result.fieldExtractionSucceeded) return reply.status(502).send({ error: '字段分析失败，请查看后台分析日志' })
      return reply.send({ data: { ok: true, model: result.model ?? null } })
    } catch (error) {
      fastify.log.error(`[order-ai-field] 订单 ${id} 人工重分析失败: ${error instanceof Error ? error.stack || error.message : String(error)}`)
      return reply.status(500).send({ error: '字段分析失败，请查看后台分析日志' })
    }
  })

  // 已停用：旧订单简报不再向客户端提供。
  fastify.get<{ Params: { id: string } }>('/api/v1/orders/:id/brief', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: { brief: null, updatedAt: null } })
  })

  // 8.46a 读取本订单最新、尚未采用的 AI 字段候选。正式寰宇字段始终优先，前端仅在
  // 正式字段为空时用这些候选值展示；点击保存才会写入 HY_FACT_DDCX_NEW。
  fastify.get<{ Params: { id: string } }>('/api/v1/orders/:id/ai-field-candidates', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderId = parseInt(request.params.id, 10)
    if (!Number.isFinite(orderId)) return reply.status(400).send({ error: '订单ID非法' })
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true } })
    if (!order) return reply.status(404).send({ error: '订单不存在' })
    const rows = await prisma.$queryRaw<Array<{
      id: bigint
      huanyu_order_no: string
      field_code: string
      field_label: string
      value_text: string
      normalized_value_json: unknown
      candidate_type: string
      confidence: number
      requires_confirmation: boolean
      evidence_json: unknown
      created_at: Date
    }>>`
      SELECT DISTINCT ON (huanyu_order_no, field_code)
        id, huanyu_order_no, field_code, field_label, value_text, normalized_value_json, candidate_type, confidence,
        requires_confirmation, evidence_json, created_at
      FROM b_order_ai_field_candidates
      WHERE order_id = ${orderId} AND status = 'pending'
        AND field_code <> 'escort_service_date'
        AND (field_code <> 'escort_records' OR run_id IN (SELECT id FROM b_order_ai_analysis_runs WHERE prompt_version = ${ORDER_AI_FIELD_PROMPT_VERSION}))
      ORDER BY huanyu_order_no, field_code, created_at DESC, id DESC
    `
    return reply.send({ data: rows.map((row) => ({
      id: Number(row.id), huanyuOrderNo: row.huanyu_order_no, fieldCode: row.field_code, fieldLabel: row.field_label,
      value: row.value_text, normalizedValue: row.normalized_value_json, candidateType: row.candidate_type,
      confidence: Number(row.confidence), requiresConfirmation: row.requires_confirmation,
      evidence: row.evidence_json, createdAt: row.created_at.toISOString()
    })) })
  })

  fastify.get<{ Querystring: { orderNo?: string; hospital?: string; doctor?: string; product?: string } }>('/api/v1/pet/special-price', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderNo = String(request.query.orderNo ?? '').trim()
    if (!/^[A-Za-z0-9-]{6,64}$/.test(orderNo)) return reply.status(400).send({ error: '订单号格式无效' })
    try {
      let links = await prisma.$queryRaw<Array<{ id: number; raw_json: unknown }>>`SELECT o.id, o.raw_json FROM orders o JOIN b_order_huanyu_services s ON s.order_id=o.id WHERE s.huanyu_order_no=${orderNo} AND o.source='taikang' LIMIT 2`
      if (!links.length) links = await prisma.$queryRaw<Array<{ id: number; raw_json: unknown }>>`SELECT id, raw_json FROM orders WHERE huanyu_order_no=${orderNo} AND source='taikang' LIMIT 2`
      if (links.length !== 1) return reply.send({ data: { state: 'incomplete' } })
      const raw = (links[0].raw_json ?? {}) as Record<string, any>
      const taikang = (raw.taikangRawJson ?? {}) as Record<string, unknown>
      const code = String(taikang.serviceType ?? '')
      const type = code === '2000701' || code === '2000710' ? 'outpatient' : code === '2000706' ? 'inpatient' : code === '2000704' ? 'check' : ''
      const intentRow = await prisma.$queryRaw<Array<{ taikang_intention: unknown }>>`SELECT taikang_intention FROM orders WHERE id=${links[0].id}`
      const intent = readTaikangIntent(intentRow[0]?.taikang_intention)
      if (!type) return reply.send({ data: { state: 'incomplete', intention: intent } })
      const current = await readRemotePetOrder(orderNo)
      if (!current) return reply.status(404).send({ error: '订单不存在' })
      const hospital = await resolveExactDictionaryName('hospital', String(request.query.hospital ?? ''))
      const subject = await resolveExactDictionaryName(type === 'check' ? 'product' : 'doctor', String(type === 'check' ? request.query.product ?? '' : request.query.doctor ?? ''))
      const result = await lookupSpecialPrice(type, hospital, subject, current.order.channel)
      return reply.send({ data: { ...result, type, intention: intent } })
    } catch (error) {
      request.log.error(error, '特殊报价查询失败')
      return reply.status(503).send({ error: '特殊报价查询失败' })
    }
  })

  // 浮动精灵按列表中的寰宇订单号取最新 AI 候选；仅展示和编辑，不在这里保存或回填。
  fastify.get<{ Querystring: { orderNo?: string } }>('/api/v1/pet/order-ai-fields', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderNo = String(request.query.orderNo ?? '').trim()
    if (!/^[A-Za-z0-9-]{6,64}$/.test(orderNo)) return reply.status(400).send({ error: '订单号格式无效' })
    const rows = await prisma.$queryRaw<Array<{ field_code: string; value_text: string; normalized_value_json: unknown; evidence_json: unknown }>>`
      SELECT DISTINCT ON (field_code) field_code, value_text, normalized_value_json, evidence_json
      FROM b_order_ai_field_candidates
      WHERE huanyu_order_no = ${orderNo}
        AND status = 'pending'
        AND candidate_type IN ('new_or_confirmed', 'change_candidate')
        AND (field_code <> 'escort_records' OR run_id IN (SELECT id FROM b_order_ai_analysis_runs WHERE prompt_version = ${ORDER_AI_FIELD_PROMPT_VERSION}))
        AND field_code IN ('order_status', 'hospital', 'hospital_address', 'department', 'doctor',
          'request_time', 'response_time', 'service_start_time', 'appointment_success_time', 'latest_ticket_time',
          'escort_records', 'escort_service_summary')
        AND (field_code NOT IN ('hospital', 'hospital_address', 'department', 'doctor') OR run_id = (
          SELECT run_id FROM b_order_ai_field_candidates
          WHERE huanyu_order_no = ${orderNo} AND status = 'pending'
            AND candidate_type IN ('new_or_confirmed', 'change_candidate')
            AND field_code IN ('hospital', 'hospital_address', 'department', 'doctor')
          ORDER BY created_at DESC, id DESC LIMIT 1
        ))
      ORDER BY field_code, created_at DESC, id DESC
    `
    const fields: Record<string, string> = {}
    const sourceIds = (evidence: unknown): string[] => Array.isArray(evidence) ? evidence.flatMap(item => item && typeof item === 'object' && typeof item.sourceId === 'string' ? [item.sourceId] : []) : []
    const hospitalSource = sourceIds(rows.find(row => row.field_code === 'hospital')?.evidence_json)[0]
      ?? sourceIds(rows.find(row => ['hospital_address', 'department', 'doctor'].includes(row.field_code))?.evidence_json)[0]
    let escortRecords: Array<{ serviceDate: string; previousServiceDate: string; escortName: string; escortPhone: string }> = []
    for (const row of rows) {
      if (['hospital', 'hospital_address', 'department', 'doctor'].includes(row.field_code) && (!hospitalSource || !sourceIds(row.evidence_json).includes(hospitalSource))) continue
      if (row.field_code === 'escort_records') {
        let normalized = row.normalized_value_json
        if (typeof normalized === 'string') {
          try { normalized = JSON.parse(normalized) as unknown } catch { normalized = [] }
        }
        if (Array.isArray(normalized)) {
          escortRecords = normalized.flatMap((item, index) => {
            if (!item || typeof item !== 'object') return []
            const record = item as Record<string, unknown>
            const value = (snake: string, camel: string): string => {
              const raw = record[snake] ?? record[camel]
              return typeof raw === 'string' || typeof raw === 'number' ? String(raw) : ''
            }
            return [{
              serviceDate: value('service_date', 'serviceDate'),
              previousServiceDate: value('previous_service_date', 'previousServiceDate'),
              escortName: value('escort_name', 'escortName'),
              escortPhone: value('escort_phone', 'escortPhone')
            }]
          })
        }
        continue
      }
      fields[row.field_code] = row.value_text
    }
    let documentNo = ''
    let documentNoStatus: 'ok' | 'not_found' | 'unavailable' = 'ok'
    try {
      const remote = await readRemoteOrderDocumentNo(orderNo)
      if (remote) documentNo = remote.documentNo
      else documentNoStatus = 'not_found'
    } catch (error) {
      documentNoStatus = 'unavailable'
      fastify.log.warn({ orderNo, error: error instanceof Error ? error.name : 'Error' }, '读取远程订单证件号失败')
    }
    const order = await prisma.order.findUnique({ where: { huanyuOrderNo: orderNo }, select: { poolEnteredAt: true, rawJson: true, detailJson: true, customerName: true } })
    const raw = (order?.rawJson ?? {}) as Record<string, unknown>
    const detail = (order?.detailJson ?? {}) as Record<string, unknown>
    const rec = (detail.recommendations ?? {}) as Record<string, unknown>
    const value = (key: string): string => String(rec[key] ?? '').trim() || String(raw[key] ?? '').trim()
    const linkedOrders = await prisma.$queryRaw<Array<{ order_id: number }>>`
      SELECT order_id FROM b_order_huanyu_services WHERE huanyu_order_no = ${orderNo} LIMIT 1
    `
    const intentionOrder = linkedOrders[0]
      ? await prisma.order.findFirst({ where: { id: linkedOrders[0].order_id, source: 'taikang' }, select: { id: true, detailJson: true, rawJson: true } })
      : await prisma.order.findFirst({ where: { huanyuOrderNo: orderNo, source: 'taikang' }, select: { id: true, detailJson: true, rawJson: true } })
    const intentionRaw = (intentionOrder?.rawJson ?? {}) as Record<string, unknown>
    const intentionDetail = (intentionOrder?.detailJson ?? {}) as Record<string, unknown>
    const intentionRec = (intentionDetail.recommendations ?? {}) as Record<string, unknown>
    const intentionOriginal = (intentionRaw.taikangRawJson ?? {}) as Record<string, unknown>
    const intentionValue = (key: string): string => cleanIntentText(intentionRec[key]) || cleanIntentText(intentionOriginal[key]) || cleanIntentText(intentionRaw[key])
    const intentRows = intentionOrder ? await prisma.$queryRaw<Array<{ taikang_intention: unknown }>>`SELECT taikang_intention FROM orders WHERE id = ${intentionOrder.id}` : []
    const storedIntention = readTaikangIntent(intentRows[0]?.taikang_intention)
    const intention = { hospital: storedIntention?.matches?.hospital?.id || intentionValue('intendHos') || storedIntention?.hospital || '', department: storedIntention?.matches?.department?.id || intentionValue('intendDept') || storedIntention?.department || '', doctor: storedIntention?.matches?.doctor?.id || intentionValue('intendDoc') || storedIntention?.doctor || '' }
    const intentPending = storedIntention?.status === 'pending' || storedIntention?.status === 'processing'
    const date = order?.poolEnteredAt ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(order.poolEnteredAt).replace(/-/g, '') : ''
    const name = value('patientName') || order?.customerName || ''
    const sex = value('sex')
    const title = sex === '男' || sex === '1' ? '先生' : sex === '女' || sex === '2' ? '女士' : ''
    const owner = value('insurBrhName')
    const customerLevel = value('cusLevel').split(/[-－]/).pop()?.trim() ?? ''
    const applicationNo = value('crmApplyNo')
    const isStrickenCase = rec.isStrickenCase
    const validName = name && !name.includes('*')
    const groupName = isStrickenCase === true && date && owner && validName && title && applicationNo
      ? `${date}${owner}${customerLevel}${name}${title}就医服务群${applicationNo}`
      : isStrickenCase === false && validName && applicationNo.length >= 8
        ? `${name}#${applicationNo.slice(-8)}` : ''
    const isTaikangRegistrationAssistance = Boolean(intentionOrder && isTaikangRegistrationAssistanceOrder({ source: 'taikang' }, intentionRaw))
    return reply.send({ data: { orderNo, fields, intention, intentPending, escortRecords, documentNo, documentNoStatus, groupName, isTaikangRegistrationAssistance } })
  })

  fastify.get<{ Querystring: { orderNo?: string } }>('/api/v1/pet/order-current', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderNo = String(request.query.orderNo ?? '').trim()
    if (!/^[A-Za-z0-9-]{6,64}$/.test(orderNo)) return reply.status(400).send({ error: '订单号格式无效' })
    try {
      const data = await readRemotePetOrder(orderNo)
      if (!data) return reply.status(404).send({ error: '远端订单不存在' })
      const [column] = await prisma.$queryRaw<Array<{ available: boolean }>>`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='pingan_orders' AND column_name='medical_info') AS available`
      let pinganMedical: unknown = null
      if (column?.available && data.order.sourceOrderNo) {
        const matches = await prisma.$queryRaw<Array<{ medical_info: unknown; detail_json: unknown; order_type: string }>>`
          SELECT CASE
            WHEN p.medical_fingerprint=('v2:' || md5(p.detail_json::text)) AND p.medical_state='completed' THEN p.medical_info
            WHEN p.medical_fingerprint IN (md5(p.detail_json::text), 'v2:' || md5(p.detail_json::text)) AND p.medical_info IS NOT NULL
              THEN jsonb_set(p.medical_info, '{doctor}', '{"id":null,"name":""}'::jsonb)
            ELSE NULL END AS medical_info,
            p.detail_json, p.order_type FROM pingan_mysql_order_jobs j
          JOIN pingan_orders p ON p.pingan_user_id=j.pingan_user_id AND p.order_id=j.order_id
          WHERE j.huanyu_order_no=${orderNo} AND j.order_id=${data.order.sourceOrderNo} AND j.state IN ('created','skipped')
          LIMIT 2`
        if (matches.length === 1) pinganMedical = matches[0].medical_info ?? originalMedicalInfo(pinganMedicalSource(matches[0].detail_json, matches[0].order_type))
      }
      pinganMedical ??= await readHealthMedical(prisma, orderNo, data.order.sourceOrderNo, data.order.backupOrderNo)
      const aiaMedical = await readAiaMedical(prisma, orderNo, data.order.sourceOrderNo, data.order.backupOrderNo)
      const registrationChannel = await findTaikangHuanyuChannelMapping(prisma, 'register_assist')
      const isTaikangRegistrationAssistance = Boolean(registrationChannel && data.order.channel === registrationChannel.huanyuChannelId)
      return reply.send({ data: { ...data, pinganMedical, aiaMedical, isTaikangRegistrationAssistance } })
    } catch (error) {
      request.log.error({ error }, '读取远端订单失败')
      return reply.status(503).send({ error: '读取远端订单失败，请稍后重试' })
    }
  })

  fastify.route<{ Params: { orderNo: string } }>({
    method: ['GET', 'POST'], url: '/api/v1/pet/dajia-order-status/:orderNo', async handler(request, reply) {
      if (!request.employee) return reply.status(401).send({ error: '未登录' })
      const { orderNo } = request.params
      if (!/^[A-Za-z0-9-]{6,50}$/.test(orderNo)) return reply.status(400).send({ error: '订单号格式无效' })
      reply.header('Cache-Control', 'no-store')
      if (request.method === 'GET') {
        const enabled = await dajiaStatusMonitoringAvailable(prisma) && Boolean(await findInFlightDajiaApplication(prisma, orderNo))
        return { enabled }
      }
      try {
        await syncDajiaAbiOrder(prisma, request.log, orderNo, 'ABI_REPORT')
        return { ok: true }
      } catch (error) {
        request.log.warn({ databaseCode: dajiaErrorCode(error) }, 'ABI 报表保存后的大家养老状态核对失败')
        return reply.status(503).send({ error: '暂时无法核对订单状态' })
      }
    }
  })

  // 浮动精灵一键填单：维表检查/确认沿用客户端规则，但订单只直接写远端 MySQL，不落本地快照。
  fastify.post('/api/v1/pet/huanyu-order-update', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const body = (request.body as any) || {}
    const orderNo = String(body.orderNo ?? '').trim()
    const fields: Record<string, unknown> = body.fields && typeof body.fields === 'object' ? body.fields : {}
    if (!/^[A-Za-z0-9-]{6,64}$/.test(orderNo)) return reply.status(400).send({ ok: false, error: '订单号格式无效' })
    if (typeof fields.escortSummary === 'string' && Array.from(fields.escortSummary.trim()).length > 2000) return reply.status(400).send({ ok: false, error: '陪诊小结不能超过2000个字，请调整后再填单' })

    const cleanText = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
    const escortList: Array<{ id: string; escortName: string; phone: string; expectedEscortId: string; expectedPhone: string; serviceDate: string; sequence: string }> = Array.isArray(fields.escortList)
      ? (fields.escortList as unknown[]).map((item: unknown, index: number) => {
        const record = item && typeof item === 'object' ? item as Record<string, unknown> : {}
        return {
          id: cleanText(record.id), escortName: cleanText(fields.orderStatus) === '已取消' ? '' : cleanText(record.escortName),
          phone: cleanText(fields.orderStatus) === '已取消' ? '' : cleanText(record.phone), expectedEscortId: cleanText(record.expectedEscortId), expectedPhone: cleanText(record.expectedPhone),
          serviceDate: cleanText(fields.orderStatus) === '已取消' ? '' : cleanText(record.serviceDate),
          sequence: cleanText(record.sequence) || String(index + 1)
        }
      }) : []
    const expectedEscorts = Array.isArray(body.expectedEscorts) ? body.expectedEscorts.map((item: unknown) => {
      const record = item && typeof item === 'object' ? item as Record<string, unknown> : {}
      return { id: cleanText(record.id), escortId: cleanText(record.escortId), serviceDate: cleanText(record.serviceDate) }
    }) : undefined
    const financial = body.financial && typeof body.financial === 'object' && !Array.isArray(body.financial) ? {
      channel: cleanText(body.financial.channel), originalService: cleanText(body.financial.originalService), originalAmount: cleanText(body.financial.originalAmount),
      service: cleanText(body.financial.service), amount: cleanText(body.financial.amount)
    } : undefined
    if (cleanText(fields.orderStatus) === '已完成' && (escortList.length === 0 || escortList.some(item => !item.serviceDate))) return reply.status(400).send({ ok: false, error: '订单状态为已完成时，请填写服务日期' })
    if (escortList.length === 0 && !expectedEscorts) return reply.status(400).send({ ok: false, error: '至少保留一条陪诊信息' })
    if (expectedEscorts && (expectedEscorts.some((item: { id: string }) => !item.id) || escortList.some((item) => !item.serviceDate && !item.escortName && !item.id))) return reply.status(400).send({ ok: false, error: '请填写服务日期或陪诊人' })
    if (expectedEscorts && escortList.some((item) => item.phone && !item.escortName)) return reply.status(400).send({ ok: false, error: '请先填写陪诊人，再填写陪诊电话' })
    const masterInput = {
      hospital: cleanText(fields.hospital),
      hospitalAddress: cleanText(fields.hospitalAddress),
      department: cleanText(fields.department),
      doctor: cleanText(fields.doctor),
      escortList
    }
    if (!cleanText(fields.orderStatus)) return reply.status(400).send({ ok: false, error: '请选择订单状态' })
    const confirmedCreations: MasterSaveCreation[] | null = Array.isArray(body.confirmedMasterCreations)
      ? body.confirmedMasterCreations : null
    let needResetMasterData = false
    try {
      const storageTime = (value: unknown): string | null => {
        const raw = cleanText(value)
        if (!raw) return null
        const match = raw.match(/^(\d{4})-?(\d{2})-?(\d{2})[T\s]+(\d{2}):(\d{2})(?::(\d{2}))?$/)
        if (!match) throw new Error('日期时间格式无效，请重新选择')
        const [, year, month, day, hour, minute, second = '00'] = match
        const parsed = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)))
        if (parsed.getUTCFullYear() !== Number(year) || parsed.getUTCMonth() + 1 !== Number(month) || parsed.getUTCDate() !== Number(day) || parsed.getUTCHours() !== Number(hour) || parsed.getUTCMinutes() !== Number(minute) || parsed.getUTCSeconds() !== Number(second)) throw new Error('日期时间无效，请重新选择')
        return `${year}${month}${day} ${hour}:${minute}:${second}`
      }
      const times = { requestTime: storageTime(fields.requestTime), responseTime: storageTime(fields.responseTime), serviceStartTime: storageTime(fields.serviceStartTime), bookingFeedbackTime: storageTime(fields.bookingFeedbackTime), latestTicketTime: storageTime(fields.latestTicketTime), escorts: escortList.map((item) => storageTime(item.serviceDate)) }
      if (financial) validatePetOrderFinancial(financial, cleanText(fields.orderStatus))
      const hasExpectedOrder = Boolean(expectedEscorts && body.expectedOrder && typeof body.expectedOrder === 'object')
      if (!hasExpectedOrder && !await huanyuOrderExistsOnMysql(orderNo)) return reply.status(404).send({ ok: false, error: `远端寰宇订单 ${orderNo} 不存在` })
      let serviceValidated = false
      if (financial && financial.service !== financial.originalService) {
        const product = await findHuanyuChannelProductById(financial.service)
        if (!product || !financial.channel || product.id.slice(0, 4) !== financial.channel.slice(0, 4)) return reply.status(400).send({ ok: false, error: '服务项目不属于当前渠道，请重新选择' })
        serviceValidated = true
      }
      if (expectedEscorts && escortList.some((item) => /^\d+$/.test(item.escortName) && item.expectedEscortId !== item.escortName)) return reply.status(400).send({ ok: false, error: '请重新选择陪诊人员' })
      if (expectedEscorts && hasExpectedOrder) {
        const current = await readRemotePetOrder(orderNo)
        if (!current) return reply.status(404).send({ ok: false, error: `远端寰宇订单 ${orderNo} 不存在` })
        const keys = ['orderStatus', ...(Object.hasOwn(fields, 'bookingChannelType') ? ['bookingChannelType', 'bd'] : []), 'channel', 'channelService', 'orderAmount', 'hospital', 'hospitalAddress', 'department', 'doctor', 'requestTime', 'responseTime', 'serviceStartTime', 'bookingFeedbackTime', 'latestTicketTime', ...(Object.hasOwn(fields, 'escortSummary') ? ['escortSummary'] : [])]
        const changed = !current || keys.some((key) => cleanText(current.order[key]) !== cleanText(body.expectedOrder[key]))
        const normalize = (items: Array<{ id: string; escortId: string; serviceDate: string }>) => JSON.stringify(items.map((item) => [item.id, item.escortId, item.serviceDate]).sort((a, b) => a[0].localeCompare(b[0])))
        const actual = current?.escorts.map((item) => ({ id: item.id, escortId: item.escortName, serviceDate: item.serviceDate })) ?? []
        if (changed || normalize(actual) !== normalize(expectedEscorts)) return reply.status(409).send({ ok: false, error: '订单内容已发生变化，请重新打开订单' })
        const selectedIds = escortList.map((item) => item.id).filter(Boolean)
        const validIds = new Set(actual.map((item) => item.id))
        if (new Set(selectedIds).size !== selectedIds.length || selectedIds.some((id) => !validIds.has(id))) return reply.status(400).send({ ok: false, error: '陪诊记录标识无效，请重新打开订单' })
      }
      if (Object.hasOwn(fields, 'bookingChannelType')) {
        const channelType = cleanText(fields.bookingChannelType)
        const bd = cleanText(fields.bd)
        if (!['', '1', '2', '3'].includes(channelType) || (channelType === '3' && bd !== '无') || (!channelType && bd)) return reply.status(400).send({ ok: false, error: '预约渠道类型或 BD 无效' })
        if (bd && bd !== '无' && bd !== cleanText(body.expectedOrder?.bd)) {
          const options = await listHuanyuBdUsers('', bd)
          if (!options.some((item) => item.id === bd)) return reply.status(400).send({ ok: false, error: '请选择有效的 BD' })
        }
      }
      const preview = await previewHuanyuMasterSave(masterInput)
      if (preview.creations.length && !confirmedCreations) {
        const review = await buildMasterReview(preview.creations, masterInput)
        return reply.send({ ok: false, requiresMasterDataConfirmation: true, creations: preview.creations, review })
      }
      const masterDetails = body.masterDetails && typeof body.masterDetails === 'object' && !Array.isArray(body.masterDetails)
        ? body.masterDetails as Record<string, Record<string, string>> : {}
      let confirmed = confirmedCreations ?? []
      if (body.addressChanged === true && confirmedCreations) {
        const withoutAddress = (items: MasterSaveCreation[]) => items.filter((item) => item.type !== 'address')
        if (JSON.stringify(withoutAddress(preview.creations)) !== JSON.stringify(withoutAddress(confirmedCreations))) {
          return reply.status(409).send({ ok: false, error: '建档信息已变化，请返回重新核对' })
        }
        confirmed = preview.creations
      }
      const resolved: MasterSaveResolution = await commitHuanyuMasterSave(masterInput, confirmed, masterDetails)
      needResetMasterData = resolved.creations.length > 0 || resolved.phoneUpdates > 0
      const update = await updateHuanyuOrderDirectlyOnMysql({
        orderNo,
        ...(Object.hasOwn(fields, 'escortSummary') ? { escortSummary: cleanText(fields.escortSummary) } : {}),
        orderStatus: cleanText(fields.orderStatus),
        ...(Object.hasOwn(fields, 'bookingChannelType') ? { bookingChannelType: cleanText(fields.bookingChannelType), bd: cleanText(fields.bd) } : {}),
        hospitalId: resolved.hospital,
        hospitalAddressId: resolved.hospitalAddress,
        departmentId: resolved.department,
        doctorId: resolved.doctor,
        requestTime: times.requestTime,
        responseTime: times.responseTime,
        serviceStartTime: times.serviceStartTime,
        bookingFeedbackTime: times.bookingFeedbackTime,
        latestTicketTime: times.latestTicketTime,
        expectedEscorts,
        expectedOrder: body.expectedOrder && typeof body.expectedOrder === 'object' && !Array.isArray(body.expectedOrder) ? body.expectedOrder : undefined,
        financial: financial ? { ...financial, serviceValidated } : undefined,
        escortList: escortList.map((item, index) => ({
          id: item.id || undefined,
          escortId: resolved.escortIds[index] ?? '',
          serviceDate: times.escorts[index],
          sequence: item.sequence
        })).filter((item) => Boolean(item.escortId) || Boolean(expectedEscorts && (item.id || item.serviceDate)))
      })
      void syncDajiaAbiOrder(prisma, request.log, orderNo, 'PET_FILL').catch(error => {
        request.log.warn({ databaseCode: dajiaErrorCode(error) }, '精灵填单后的大家养老状态核对失败')
      })
      return reply.send({ ok: true, orderNo, escortCount: update.escortCount, escortIds: update.escortIds, needResetMasterData })
    } catch (error) {
      const message = error instanceof Error ? error.message : '浮动精灵更新失败'
      const status = message.includes('维表情况已变化') || message.includes('陪诊记录已发生变化') || message.includes('订单金额或服务项目已发生变化') || message.includes('订单内容已发生变化') ? 409 : 400
      return reply.status(status).send({ ok: false, error: message, needResetMasterData })
    }
  })

  // 8.47 申请级 AI 沟通总结 —— 综合同一申请号下微信/企微消息 + 通话录音转写。
  fastify.post<{ Params: { applicationNo: string } }>('/api/v1/applications/:applicationNo/brief/refresh', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.status(410).send({ error: '申请级沟通总结功能已停用' })
  })

  fastify.get<{ Params: { applicationNo: string } }>('/api/v1/applications/:applicationNo/brief', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.send({ data: { brief: null, updatedAt: null } })
  })

  // 8.5 通话列表 GET /api/v1/calls （当前员工，按时间倒序）
  //
  // 关联订单策略（不依赖 LLM）：
  //   实时按 call.phone 在当前员工所有订单里找匹配，匹配源：
  //     - Order.customerPhone（DB 列，目前 ORDERS_SYNCED 不写，多为 null）
  //     - detail_json.recommendations.paMobile / ecpPhone（chrome 插件详情）
  //   匹配上几条就返回几条（一般 1 条，偶尔 0 或多条），
  //   响应里用 relatedOrders: Order[]。Call.orderId（兜底单一关联）仍然返回。
  fastify.get('/api/v1/calls', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const employeeId = request.employee.id
    try {
      const calls = await prisma.call.findMany({
        where: { employeeId },
        orderBy: { startedAt: 'desc' }
      })
      // 一次拉当前员工所有订单的"任意可匹配电话 + 基础字段"，内存里 join 给每条 call
      const orders = await prisma.$queryRaw<
        Array<{
          id: number
          source_order_no: string
          customer_name: string
          status: string
          updated_at: Date
          application_no: string | null
          phone_list: string[] | null
        }>
      >`
        SELECT
          id,
          source_order_no,
          customer_name,
          status,
          updated_at,
          raw_json->>'crmApplyNo' AS application_no,
          ARRAY_REMOVE(ARRAY[
            customer_phone,
            detail_json->'recommendations'->>'paMobile',
            detail_json->'recommendations'->>'ecpPhone'
          ], NULL) AS phone_list
        FROM orders
        WHERE assigned_employee_id = ${employeeId}
      `
      // 反查表：phone（去尾号清洗）→ 匹配的订单
      const norm = (s: string | null | undefined): string => (s ?? '').replace(/\D/g, '')
      const phoneIndex = new Map<string, typeof orders>()
      for (const o of orders) {
        for (const p of o.phone_list ?? []) {
          const k = norm(p)
          if (!k) continue
          const arr = phoneIndex.get(k) ?? []
          arr.push(o)
          phoneIndex.set(k, arr)
        }
      }
      const toOrderBrief = (o: (typeof orders)[number]): {
        id: number
        sourceOrderNo: string
        customerName: string
        status: string
        applicationNo: string | null
      } => ({
        id: o.id,
        sourceOrderNo: o.source_order_no,
        customerName: o.customer_name,
        status: o.status,
        applicationNo: o.application_no
      })

      const data = calls.map((c) => {
        const matched = (phoneIndex.get(norm(c.phone)) ?? []).sort(
          (a, b) => b.updated_at.getTime() - a.updated_at.getTime()
        )
        const related = matched.map(toOrderBrief)
        // 兜底单 order：取 updated_at 最新的那个（最近被泰康改动过的）
        const primary = related[0] ?? null
        return {
          id: c.id,
          phone: c.phone,
          contactName: c.contactName,
          direction: c.direction,
          callStatus: c.callStatus,
          durationSec: c.durationSec,
          startedAt: c.startedAt.toISOString(),
          asrStatus: c.asrStatus,
          asrFinishedAt: c.asrFinishedAt?.toISOString() ?? null,
          hasRecording: !!c.recordingOssKey,
          applicationNo: c.applicationNo,
          order: primary, // 兼容旧字段（单 order）
          relatedOrders: related // 新：按手机号匹配到的全部订单
        }
      })
      return reply.send({ data })
    } catch (err: any) {
      fastify.log.error('查询通话列表失败:', err)
      return reply.status(500).send({ error: '查询通话列表失败: ' + err.message })
    }
  })

  // 8.6 录音 presigned GET URL  GET /api/v1/calls/:id/recording-url
  fastify.get<{ Params: { id: string } }>('/api/v1/calls/:id/recording-url', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const callId = parseInt(request.params.id, 10)
    try {
      const call = await prisma.call.findUnique({ where: { id: callId } })
      if (!call) return reply.status(404).send({ error: '通话记录不存在' })
      if (call.employeeId !== request.employee.id) {
        return reply.status(403).send({ error: '不能查看他人的通话录音' })
      }
      if (!call.recordingOssKey) {
        return reply.status(404).send({ error: '该通话尚未上传录音' })
      }
      const playback = await getRecordingPlaybackInfo(
        minioClient,
        minioPublicClient,
        env.minioBucketRecordings,
        call.id,
        call.recordingOssKey
      )
      return reply.send({ data: playback })
    } catch (err: any) {
      fastify.log.error('获取录音 URL 失败:', err)
      return reply.status(500).send({ error: '获取录音 URL 失败: ' + err.message })
    }
  })

  // 8.7 通话的 AI 分析 GET /api/v1/calls/:id/ai-summary
  // 返回该通话最新一条 AiSummary（type='call'）。LLM 模块由用户另行实现，
  // 只要把分析结果 INSERT 进 ai_summaries 表，本接口即可读出来展示。
  fastify.get<{ Params: { id: string } }>('/api/v1/calls/:id/ai-summary', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const callId = parseInt(request.params.id, 10)
    try {
      const call = await prisma.call.findUnique({ where: { id: callId } })
      if (!call) return reply.status(404).send({ error: '通话记录不存在' })
      const summary = await prisma.aiSummary.findFirst({
        where: { callId, type: 'call' },
        orderBy: { createdAt: 'desc' }
      })
      return reply.send({
        data: summary
          ? {
              id: summary.id,
              content: summary.content,
              model: summary.model,
              inferredOrderId: summary.orderId,
              createdAt: summary.createdAt.toISOString()
            }
          : null
      })
    } catch (err: any) {
      fastify.log.error('查询通话 AI 分析失败:', err)
      return reply.status(500).send({ error: '查询通话 AI 分析失败: ' + err.message })
    }
  })

  // 8.8 移动端通话号码预匹配 POST /api/v1/calls/match
  // 隐私规则：移动端先只提交号码；只有命中任一订单联系人电话时，才允许继续上传完整通话记录。
  fastify.post<{ Body: { phone?: string } }>('/api/v1/calls/match', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const phone = request.body?.phone ?? ''
    try {
      markMobileSeen(request.employee.id, 'phone_match')
      const matched = await matchOrderByPhone(phone)
      if (!matched) {
        return reply.send({ data: { matched: false } })
      }
      return reply.send({
        data: {
          matched: true,
          order: {
            id: matched.id,
            sourceOrderNo: matched.source_order_no,
            customerName: matched.customer_name,
            status: matched.status
          }
        }
      })
    } catch (err: any) {
      fastify.log.error('通话号码匹配失败:', err)
      return reply.status(500).send({ error: '通话号码匹配失败: ' + err.message })
    }
  })

  // 8.9 移动端录音反查通话 POST /api/v1/calls/lookup
  // App 长时间未运行或本地通话缓存被裁剪后，仍可按当前员工 + 号码 + 时间找回 callId。
  fastify.post<{ Body: { phone?: string; startedAtMillis?: number } }>(
    '/api/v1/calls/lookup',
    async (request, reply) => {
      if (!request.employee) return reply.status(401).send({ error: '未登录' })
      const phone = (request.body?.phone ?? '').replace(/\D/g, '')
      const startedAtMillis = Number(request.body?.startedAtMillis)
      if (!phone || !Number.isFinite(startedAtMillis) || startedAtMillis <= 0) {
        return reply.status(400).send({ error: 'phone 和 startedAtMillis 必填且有效' })
      }

      const windowMs = 10 * 60_000
      const candidates = await prisma.call.findMany({
        where: {
          employeeId: request.employee!.id,
          startedAt: {
            gte: new Date(startedAtMillis - windowMs),
            lte: new Date(startedAtMillis + windowMs)
          }
        }
      })
      const matched = candidates
        .filter((call) => call.phone.replace(/\D/g, '') === phone)
        .sort(
          (a, b) =>
            Math.abs(a.startedAt.getTime() - startedAtMillis) -
            Math.abs(b.startedAt.getTime() - startedAtMillis)
        )[0]

      return reply.send({ data: matched ?? null })
    }
  )

  // 9. 上报通话记录 POST /api/v1/calls
  fastify.post<{ Body: CreateCallPayload }>('/api/v1/calls', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const employeeId = request.employee.id
      const { phone, contactName, direction, callStatus, durationSec, startedAt, orderId } = request.body

      try {
        markMobileSeen(employeeId, 'call_upload')
        let finalOrderId = orderId ?? null

      // 隐私规则：通话必须命中任一订单联系人电话才入库。
      // 未命中时拒绝保存，避免员工私人电话进入后端。
      const matched = await matchOrderByPhone(phone)
      if (!matched) {
        return reply.status(422).send({ error: '通话号码未命中任何订单联系人，已拒绝入库' })
      }
      if (finalOrderId && finalOrderId !== matched.id) {
        return reply.status(422).send({ error: '通话号码与指定订单不匹配，已拒绝入库' })
      }
      const finalApplicationNo = matched.application_no ?? null
      if (finalApplicationNo) {
        const applicationOrderCount = await prisma.order.count({
          where: { rawJson: { path: ['crmApplyNo'], equals: finalApplicationNo } }
        })
        finalOrderId = applicationOrderCount === 1 ? matched.id : null
      } else {
        finalOrderId = matched.id
      }
      fastify.log.info(
        `自动关联通话至申请号: ${finalApplicationNo ?? '-'} (orderId=${finalOrderId ?? 'multi-or-none'})`
      )

      const startedAtDate = parseShanghaiDateTime(startedAt)
      const existingCall = await prisma.call.findFirst({
        where: {
          employeeId,
          phone,
          direction,
          startedAt: startedAtDate
        }
      })
      if (existingCall) {
        const needsUpdate =
          (existingCall.orderId == null && finalOrderId != null) ||
          (existingCall.applicationNo == null && finalApplicationNo != null) ||
          (existingCall.contactName == null && contactName != null)
        const idempotentCall = needsUpdate
          ? await prisma.call.update({
              where: { id: existingCall.id },
              data: {
                orderId: existingCall.orderId ?? finalOrderId,
                applicationNo: existingCall.applicationNo ?? finalApplicationNo,
                contactName: existingCall.contactName ?? contactName ?? null
              }
            })
          : existingCall
        if (idempotentCall.callStatus !== 'answered') {
          await saveCallAsBOrderCommunication(prisma, idempotentCall).catch((error) => {
            fastify.log.warn({ err: error, callId: idempotentCall.id }, '补写未接通电话沟通记录失败')
          })
        }
        return reply.send({ data: idempotentCall })
      }

      const call = await prisma.call.create({
        data: {
          orderId: finalOrderId,
          applicationNo: finalApplicationNo,
          employeeId,
          phone,
          contactName: contactName ?? null,
          direction,
          callStatus,
          durationSec,
          startedAt: startedAtDate,
          asrStatus: 'no_recording'
        }
      })

      if (call.callStatus !== 'answered') {
        await saveCallAsBOrderCommunication(prisma, call).catch((error) => {
          fastify.log.warn({ err: error, callId: call.id }, '未接通电话写入 B 端沟通记录失败')
        })
      }

      // 推送给在线管理后台
      broadcastAdmin({
        type: 'call_created',
        payload: { employeeId, orderId: finalOrderId ?? null, applicationNo: finalApplicationNo }
      })
      return reply.send({ data: call })
    } catch (err: any) {
      fastify.log.error('通话记录上报失败:', err)
      return reply.status(500).send({ error: '通话记录上报失败: ' + err.message })
    }
  })

  // 10. 上传录音与 STS 签名 POST /api/v1/recordings
  // 本接口接收录音关联信息，并为客户端直传 MinIO 提供 Presigned URL。
  // ASR 必须等客户端确认 PUT 完成后再触发，避免 MinIO 对象未就绪导致误失败。
  fastify.post<{ Body: CreateRecordingPayload }>('/api/v1/recordings', async (request, reply) => {
    const { callId, ossKey, durationSec } = request.body

    try {
      const call = await prisma.call.findUnique({
        where: { id: callId }
      })

      if (!call) {
        return reply.status(404).send({ error: '通话记录不存在' })
      }

      if (call.recordingOssKey) {
        let objectExists = false
        try {
          await minioClient.statObject(env.minioBucketRecordings, call.recordingOssKey)
          objectExists = true
        } catch {
          objectExists = false
        }
        if (objectExists) {
          if (
            call.asrStatus === 'uploading' ||
            call.asrStatus === 'pending' ||
            (call.asrStatus === 'failed' && call.asrText?.includes('MinIO 对象'))
          ) {
            await prisma.call.update({
              where: { id: callId },
              data: { asrStatus: 'pending', asrText: null, dashscopeTaskId: null, asrFinishedAt: null }
            })
            void scheduleTranscription(call.id)
          }
          return reply.send({
            data: {
              call,
              uploadUrl: null,
              alreadyUploaded: true
            }
          })
        }

        const uploadUrl = await minioPublicClient.presignedPutObject(
          env.minioBucketRecordings,
          call.recordingOssKey,
          5 * 60
        )
        await prisma.call.update({
          where: { id: callId },
          data: { durationSec, asrStatus: 'uploading', asrText: null, dashscopeTaskId: null, asrFinishedAt: null }
        })
        return reply.send({
          data: {
            call,
            uploadUrl,
            alreadyUploaded: false
          }
        })
      }

      // 更新通话记录，绑定录音 OssKey，时长等
      const updatedCall = await prisma.call.update({
        where: { id: callId },
        data: {
          recordingOssKey: ossKey,
          durationSec,
          asrStatus: 'uploading', // 等待客户端 PUT MinIO 完成后确认
          asrText: null,
          dashscopeTaskId: null,
          asrFinishedAt: null
        }
      })

      // 生成客户端直接 PUT 音频文件至 MinIO 的预签名 URL (有效期 5 分钟)
      const uploadUrl = await minioPublicClient.presignedPutObject(
        env.minioBucketRecordings,
        ossKey,
        5 * 60
      )

      return reply.send({
        data: {
          call: updatedCall,
          uploadUrl, // 客户端通过 PUT 请求此 URL 上传文件，完全不需要后端中转大流量
          alreadyUploaded: false
        }
      })
    } catch (err: any) {
      fastify.log.error('关联录音及生成直传凭证失败:', err)
      return reply.status(500).send({ error: '关联录音及生成直传凭证失败: ' + err.message })
    }
  })

  // 10.1 确认录音已直传完成 POST /api/v1/recordings/:callId/complete
  // 客户端 PUT MinIO 成功后调用；后端确认对象存在后再触发 ASR。
  fastify.post<{ Params: { callId: string }; Body: { installationId?: string } }>('/api/v1/recordings/:callId/complete', async (request, reply) => {
    const callId = parseInt(request.params.callId, 10)
    try {
      const call = await prisma.call.findUnique({ where: { id: callId } })
      if (!call) return reply.status(404).send({ error: '通话记录不存在' })
      if (!call.recordingOssKey) return reply.status(400).send({ error: '该通话尚未登记录音' })

      try {
        await minioClient.statObject(env.minioBucketRecordings, call.recordingOssKey)
      } catch {
        return reply.status(409).send({ error: '录音对象尚未在 MinIO 就绪，请稍后重试' })
      }

      const uploadConfirmedAt = call.recordingUploadedAt ?? new Date()
      const installationId = request.body?.installationId?.trim()
      const updatedCall = await prisma.$transaction(async (tx) => {
        const updated = await tx.call.update({
          where: { id: callId },
          data: {
            recordingUploadedAt: uploadConfirmedAt,
            asrStatus: call.asrStatus === 'done' ? 'done' : 'pending',
            asrText: call.asrStatus === 'done' ? call.asrText : null,
            dashscopeTaskId: call.asrStatus === 'done' ? call.dashscopeTaskId : null,
            asrFinishedAt: call.asrStatus === 'done' ? call.asrFinishedAt : null
          }
        })
        if (!call.recordingUploadedAt && installationId) {
          const client = await tx.mobileClientState.findUnique({
            where: { employeeId_installationId: { employeeId: call.employeeId, installationId } },
            select: { id: true }
          })
          if (client) {
            await tx.mobileClientEvent.create({
              data: {
                clientStateId: client.id,
                eventType: 'recording_upload_confirmed',
                details: { callId, objectKey: call.recordingOssKey, confirmedAt: uploadConfirmedAt.toISOString() }
              }
            })
          }
        }
        return updated
      })

      if (updatedCall.asrStatus !== 'done') void scheduleTranscription(callId)
      return reply.send({ data: { callId, confirmed: true, asrStatus: updatedCall.asrStatus } })
    } catch (err: any) {
      fastify.log.error('确认录音上传完成失败:', err)
      return reply.status(500).send({ error: '确认录音上传完成失败: ' + err.message })
    }
  })

  // 10.2 查询通话转写 GET /api/v1/calls/:id/transcript
  fastify.get<{ Params: { id: string } }>('/api/v1/calls/:id/transcript', async (request, reply) => {
    const callId = parseInt(request.params.id, 10)
    try {
      const call = await prisma.call.findUnique({ where: { id: callId } })
      if (!call) return reply.status(404).send({ error: '通话记录不存在' })
      return reply.send({
        data: {
          id: call.id,
          asrStatus: call.asrStatus,
          asrText: call.asrText,
          asrFinishedAt: call.asrFinishedAt?.toISOString() ?? null,
          dashscopeTaskId: call.dashscopeTaskId,
          asrResultJson: call.asrResultJson
        }
      })
    } catch (err: any) {
      fastify.log.error('查询转写失败:', err)
      return reply.status(500).send({ error: '查询转写失败: ' + err.message })
    }
  })

  // 10.3 手动重新转写 POST /api/v1/calls/:id/retranscribe
  fastify.post<{ Params: { id: string } }>('/api/v1/calls/:id/retranscribe', async (request, reply) => {
    const callId = parseInt(request.params.id, 10)
    try {
      const call = await prisma.call.findUnique({ where: { id: callId } })
      if (!call) return reply.status(404).send({ error: '通话记录不存在' })
      if (!call.recordingOssKey) {
        return reply.status(400).send({ error: '该通话尚未上传录音' })
      }
      // 重置状态，让 scheduler 视为新任务
      await prisma.call.update({
        where: { id: callId },
        data: { asrStatus: 'pending', dashscopeTaskId: null, asrFinishedAt: null }
      })
      void scheduleTranscription(callId)
      return reply.send({ data: { callId, triggered: true } })
    } catch (err: any) {
      fastify.log.error('重新转写失败:', err)
      return reply.status(500).send({ error: '重新转写失败: ' + err.message })
    }
  })

  // 11. 获取详情聚合 GET /api/v1/orders/:id/aggregate
  fastify.get<{ Params: { id: string } }>('/api/v1/orders/:id/aggregate', async (request, reply) => {
    const orderId = parseInt(request.params.id, 10)
    if (!Number.isFinite(orderId) || orderId <= 0) {
      return reply.status(404).send({ error: '订单不存在' })
    }

    try {
      const order = await prisma.order.findUnique({
        where: { id: orderId }
      })

      if (!order) {
        return reply.status(404).send({ error: '订单不存在' })
      }

      const applicationNo = applicationNosForConversationMatch(order.rawJson)[0] ?? null
      const applicationOrderIds = applicationNo
        ? (await prisma.order.findMany({
            where: { rawJson: { path: ['crmApplyNo'], equals: applicationNo } },
            select: { id: true }
          })).map((o) => o.id)
        : [orderId]
      if (!applicationOrderIds.includes(orderId)) applicationOrderIds.push(orderId)
      const sharedCaptureWhere = applicationNo
        ? {
            OR: [
              { orderId: { in: applicationOrderIds } },
              { applicationNo }
            ]
          }
        : { orderId }

      // 聚合查询关联的 messages, calls, aiSummaries。微信/企微消息与通话按申请号共享到同申请号下所有订单。
      const messages = await prisma.message.findMany({
        where: sharedCaptureWhere,
        orderBy: [{ sortTime: { sort: 'asc', nulls: 'last' } }, { capturedAt: 'asc' }]
      })

      const calls = await prisma.call.findMany({
        where: sharedCaptureWhere,
        orderBy: { startedAt: 'asc' }
      })

      const aiSummaries = await prisma.aiSummary.findMany({
        where: { orderId },
        orderBy: { createdAt: 'desc' }
      })

      const enrichedOrder = await enrichOrderWithHuanyuFact(order)

      // 组装聚合响应
      const data: OrderAggregate = {
        ...enrichedOrder,
        source: enrichedOrder.source as any,
        status: enrichedOrder.status as any,
        rawJson: enrichedOrder.rawJson as any,
        createdAt: enrichedOrder.createdAt.toISOString(),
        updatedAt: enrichedOrder.updatedAt.toISOString(),
        messages: messages.map(m => ({
          ...m,
          channel: m.channel as any,
          chatTime: m.chatTime?.toISOString() ?? null,
          sortTime: m.sortTime?.toISOString() ?? null,
          capturedAt: m.capturedAt.toISOString()
        })),
        calls: calls.map(c => ({
          ...c,
          direction: c.direction as any,
          callStatus: c.callStatus as any,
          asrStatus: c.asrStatus as any,
          startedAt: c.startedAt.toISOString(),
          asrFinishedAt: c.asrFinishedAt?.toISOString() ?? null
        })),
        aiSummaries: aiSummaries.map(s => ({
          ...s,
          type: s.type as any,
          createdAt: s.createdAt.toISOString()
        }))
      }

      return reply.send({ data })
    } catch (err: any) {
      fastify.log.error('查询订单聚合详情失败:', err)
      return reply.status(500).send({ error: '查询订单聚合详情失败: ' + err.message })
    }
  })

  // 9. 订单详情（caseInfo + 附件 presigned URLs）GET /api/v1/orders/:id/detail
  fastify.get<{ Params: { id: string } }>('/api/v1/orders/:id/detail', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderId = parseInt(request.params.id, 10)
    if (!Number.isFinite(orderId) || orderId <= 0) return reply.status(404).send({ error: '订单不存在' })
    try {
      const order = await prisma.order.findUnique({ where: { id: orderId } })
      if (!order) return reply.status(404).send({ error: '订单不存在' })

      const enrichedOrder = await enrichOrderWithHuanyuFact(order)

      const attachments = await prisma.orderAttachment.findMany({
        where: { orderId },
        orderBy: { id: 'asc' }
      })

      const proto = String(request.headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim()
      const host = request.headers.host
      if (!host) throw new Error('缺少 Host 请求头，无法生成附件访问地址')
      const attachmentBase = `${proto}://${host}`
      const employeeCode = encodeURIComponent(request.employee.token)
      const attachmentsOut = attachments.map((a) => ({
        id: a.id,
        fileType: a.fileType,
        fileName: a.fileName,
        mimeType: a.mimeType,
        byteSize: a.byteSize,
        url: `${attachmentBase}/api/v1/order-attachments/${a.id}/content?employeeCode=${employeeCode}`
      }))

      return reply.send({
        data: {
          order: {
            ...enrichedOrder,
            createdAt: enrichedOrder.createdAt.toISOString(),
            updatedAt: enrichedOrder.updatedAt.toISOString(),
            detailFetchedAt: enrichedOrder.detailFetchedAt?.toISOString() ?? null
          },
          detail: enrichedOrder.detailJson ?? null,
          attachments: attachmentsOut
        }
      })
    } catch (err: any) {
      fastify.log.error('查询订单详情失败:', err)
      return reply.status(500).send({ error: '查询订单详情失败: ' + err.message })
    }
  })

  // 9.1 附件内容代理。img 标签无法携带 X-Employee-Code，所以详情接口把 employeeCode 放到查询参数里。
  fastify.get<{ Params: { id: string }; Querystring: { employeeCode?: string } }>(
    '/api/v1/order-attachments/:id/content',
    async (request, reply) => {
      const attachmentId = parseInt(request.params.id, 10)
      const employeeCode = normalizeEmployeeCode(request.query.employeeCode)
      if (!employeeCode) return reply.status(401).send({ error: '缺少 employeeCode' })

      try {
        const employee = await ensureEmployeeByCode(prisma, employeeCode)
        const attachment = await prisma.orderAttachment.findUnique({
          where: { id: attachmentId },
          include: { order: { select: { assignedEmployeeId: true, rawJson: true } } }
        })
        if (!attachment) return reply.status(404).send({ error: '附件不存在' })

        const pool = (attachment.order.rawJson as any)?.pool
        if (attachment.order.assignedEmployeeId && attachment.order.assignedEmployeeId !== employee.id && pool !== 'public') {
          return reply.status(403).send({ error: '无权访问该附件' })
        }

        const stream = await minioClient.getObject(attachment.minioBucket, attachment.minioKey)
        reply.header('Content-Type', attachment.mimeType)
        reply.header('Content-Length', String(attachment.byteSize))
        reply.header('Cache-Control', 'private, max-age=3600')
        return reply.send(stream)
      } catch (err: any) {
        fastify.log.error('读取订单附件失败:', err)
        return reply.status(500).send({ error: '读取订单附件失败: ' + err.message })
      }
    }
  )

  // 10. 手动重抓详情 POST /api/v1/orders/:id/refresh-detail
  // 给当前申领该订单的员工的插件下发一条 fetch-only 的指令
  fastify.post<{ Params: { id: string } }>('/api/v1/orders/:id/refresh-detail', async (request, reply) => {
    const orderId = parseInt(request.params.id, 10)
    if (!request.employee) return reply.status(401).send({ error: '未登录' })

    try {
      const order = await prisma.order.findUnique({ where: { id: orderId } })
      if (!order) return reply.status(404).send({ error: '订单不存在' })

      const targetEmployeeId = order.assignedEmployeeId ?? request.employee.id

      const command = await prisma.command.create({
        data: {
          target: 'ext',
          action: 'fetch_detail',
          payloadJson: {
            orderId: order.id,
            sourceOrderNo: order.sourceOrderNo
          },
          status: 'pending'
        }
      })

      const conn = activeConnections.get(targetEmployeeId)
      if (conn?.ext && conn.ext.readyState === 1) {
        conn.ext.send(JSON.stringify({
          type: 'command',
          commandId: command.id,
          action: command.action,
          payload: command.payloadJson
        }))
        fastify.log.info(`已向员工 ${targetEmployeeId} 推送 fetch_detail 指令 ${command.id}`)
      } else {
        fastify.log.warn(`员工 ${targetEmployeeId} 的插件未连接，fetch_detail 指令 ${command.id} 待轮询`)
      }

      return reply.send({ data: { commandId: command.id } })
    } catch (err: any) {
      fastify.log.error('触发重抓详情失败:', err)
      return reply.status(500).send({ error: '触发重抓详情失败: ' + err.message })
    }
  })

  // 10a. 仅定位并打开泰康订单，不填写、不保存、不提交。
  // 绿通先查绿通服务待办个人池，未找到才查医学陪诊个案服务待办；
  // 挂号协助只查挂号协助待办个人池。
  fastify.post<{ Params: { id: string } }>('/api/v1/orders/:id/open-taikang-entry', async (request, reply) => {
    const orderId = parseInt(request.params.id, 10)
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    if (!Number.isInteger(orderId) || orderId <= 0) return reply.status(400).send({ error: '订单编号无效' })

    try {
      const order = await prisma.order.findUnique({ where: { id: orderId } })
      if (!order) return reply.status(404).send({ error: '订单不存在' })
      if (order.source !== 'taikang') return reply.status(400).send({ error: '仅支持定位泰康订单' })
      if (order.assignedEmployeeId && order.assignedEmployeeId !== request.employee.id) {
        return reply.status(403).send({ error: '无权操作其他员工申领的订单' })
      }

      const rawJson = order.rawJson && typeof order.rawJson === 'object' && !Array.isArray(order.rawJson)
        ? order.rawJson as Record<string, unknown>
        : {}
      const sourceOrderNo = typeof order.sourceOrderNo === 'string' && order.sourceOrderNo.trim()
        ? order.sourceOrderNo.trim()
        : typeof rawJson.subOrderNo === 'string' && rawJson.subOrderNo.trim()
          ? rawJson.subOrderNo.trim()
          : ''
      if (!sourceOrderNo) return reply.status(400).send({ error: '订单缺少泰康子订单号，无法定位' })

      const targetEmployeeId = order.assignedEmployeeId ?? request.employee.id
      const conn = activeConnections.get(targetEmployeeId)
      if (!conn?.ext || conn.ext.readyState !== 1) {
        return reply.status(409).send({ error: '当前员工的泰康浏览器插件未连接，请先登录泰康并确认插件连接同一后端服务' })
      }

      const searchPlan = isTaikangRegistrationAssistanceOrder(order, rawJson)
        ? 'register_personal' as const
        : 'green_then_case_service' as const
      const command = await prisma.command.create({
        data: {
          target: 'ext',
          action: 'open_taikang_order',
          payloadJson: { orderId: order.id, sourceOrderNo, searchPlan },
          status: 'pending'
        }
      })

      conn.ext.send(JSON.stringify({
        type: 'command',
        commandId: command.id,
        action: command.action,
        payload: command.payloadJson
      }))
      fastify.log.info({ orderId: order.id, sourceOrderNo, searchPlan, commandId: command.id }, '已下发泰康订单定位指令')

      return reply.send({ data: { commandId: command.id, sourceOrderNo, searchPlan } })
    } catch (err: any) {
      fastify.log.error('下发泰康订单定位指令失败:', err)
      return reply.status(500).send({ error: '下发泰康订单定位指令失败: ' + err.message })
    }
  })

  // 查询“定位并打开泰康订单”指令的最终结果，供托盘在等待期间轮询。
  // 命令与订单双重校验，避免员工读取不属于自己的指令结果。
  fastify.get<{ Params: { id: string; commandId: string } }>('/api/v1/orders/:id/open-taikang-entry/:commandId', async (request, reply) => {
    const orderId = parseInt(request.params.id, 10)
    const commandId = parseInt(request.params.commandId, 10)
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    if (!Number.isInteger(orderId) || orderId <= 0 || !Number.isInteger(commandId) || commandId <= 0) {
      return reply.status(400).send({ error: '订单或指令编号无效' })
    }

    try {
      const order = await prisma.order.findUnique({
        where: { id: orderId },
        select: { id: true, assignedEmployeeId: true }
      })
      if (!order) return reply.status(404).send({ error: '订单不存在' })
      if (order.assignedEmployeeId && order.assignedEmployeeId !== request.employee.id) {
        return reply.status(403).send({ error: '无权查看其他员工订单的定位结果' })
      }
      const command = await prisma.command.findUnique({ where: { id: commandId } })
      if (!command || command.target !== 'ext' || command.action !== 'open_taikang_order') {
        return reply.status(404).send({ error: '定位指令不存在' })
      }
      const payload = command.payloadJson && typeof command.payloadJson === 'object' && !Array.isArray(command.payloadJson)
        ? command.payloadJson as Record<string, unknown>
        : {}
      if (payload.orderId !== order.id) return reply.status(404).send({ error: '定位指令不属于该订单' })
      const executionResult = payload.executionResult && typeof payload.executionResult === 'object' && !Array.isArray(payload.executionResult)
        ? payload.executionResult as Record<string, unknown>
        : null
      return reply.send({
        data: {
          status: command.status,
          result: command.status === 'done' ? executionResult : null,
          error: command.status === 'failed' && typeof executionResult?.error === 'string'
            ? executionResult.error
            : null
        }
      })
    } catch (err: any) {
      fastify.log.error('读取泰康订单定位结果失败:', err)
      return reply.status(500).send({ error: '读取泰康订单定位结果失败: ' + err.message })
    }
  })

  // ── AI 摘要路由 ────────────────────────────────────────────────────────────

  // 11b. 通话摘要 POST /api/v1/calls/:id/summarize
  // 已停用：保留路由兼容旧客户端，不触发模型调用。
  fastify.post<{ Params: { id: string } }>('/api/v1/calls/:id/summarize', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.status(410).send({ error: '电话沟通小结功能已停用' })
  })

  // 11c. 微信消息摘要 POST /api/v1/orders/:id/messages/summarize
  // 对订单下的全部微信消息做摘要
  fastify.post<{ Params: { id: string } }>('/api/v1/orders/:id/messages/summarize', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.status(410).send({ error: '微信消息摘要功能已停用' })
  })

  // 11d. 全单摘要 POST /api/v1/orders/:id/summarize
  // 综合通话、消息、订单详情，生成整体跟进摘要
  fastify.post<{ Params: { id: string } }>('/api/v1/orders/:id/summarize', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    return reply.status(410).send({ error: '全单跟进摘要功能已停用' })
  })

  // ════════════════════════════════════════════════════════════
  // 12. 现场采集素材（剪贴板粘贴）
  //
  //   POST /api/v1/orders/:id/materials   员工粘贴一条文字或图片
  //   GET  /api/v1/materials?orderId=     拉某订单的素材列表（图片附 presigned URL）
  //   DEL  /api/v1/materials/:id          删除一条素材
  //
  //   幂等：clientUuid 由 tray-app 本地生成，(orderId, clientUuid) 唯一。
  //   离线补传时同一 UUID 重发会被 upsert 收敛，不会产生重复行。
  // ════════════════════════════════════════════════════════════

  const MATERIAL_BUCKET = 'materials'

  // 浮动精灵：图片先识别并返回订单候选，确认归属后再调用现有素材接口。
  fastify.post<{
    Body: { mimeType?: string; base64?: string }
  }>('/api/v1/registration-proof/analyze', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    if (!await isImageAiEnabled(prisma)) return reply.status(409).send({ error: '后台当前未启用图片 AI 分析' })
    const mimeType = typeof request.body?.mimeType === 'string' ? request.body.mimeType.trim() : ''
    const base64 = typeof request.body?.base64 === 'string' ? request.body.base64.trim() : ''
    if (!mimeType || !base64) return reply.status(400).send({ error: '图片需要 mimeType + base64' })
    if (!/^image\/(png|jpe?g|webp|bmp|gif)$/i.test(mimeType)) {
      return reply.status(400).send({ error: '当前只支持图片文件' })
    }
    try {
      const result = await analyzeRegistrationProof(prisma, `data:${mimeType};base64,${base64}`, request.employee.id)
      return reply.send({ data: result })
    } catch (error: any) {
      request.log.error(error, '挂号凭证识别失败')
      return reply.status(502).send({ error: `挂号凭证识别失败: ${error?.message || String(error)}` })
    }
  })

  // 浮动精灵拖入的图片：先做通用图片理解；仅挂号凭证才进入申领号、订单匹配阶段。
  fastify.post<{
    Body: { mimeType?: string; base64?: string }
  }>('/api/v1/registration-proof/intake/analyze', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    if (!await isImageAiEnabled(prisma)) return reply.status(409).send({ error: '后台当前未启用图片 AI 分析' })
    const mimeType = typeof request.body?.mimeType === 'string' ? request.body.mimeType.trim() : ''
    const base64 = typeof request.body?.base64 === 'string' ? request.body.base64.trim() : ''
    if (!mimeType || !base64) return reply.status(400).send({ error: '图片需要 mimeType + base64' })
    if (!/^image\/(png|jpe?g|webp|bmp|gif)$/i.test(mimeType)) {
      return reply.status(400).send({ error: '当前只支持图片文件' })
    }
    const [record] = await prisma.$queryRaw<Array<{ id: number }>>`
      INSERT INTO pet_image_analysis_records (employee_id, status)
      VALUES (${request.employee.id}, 'recognizing') RETURNING id
    `
    try {
      await storePetAnalysisImage(prisma, minioClient, request.employee.id, record.id, Buffer.from(base64, 'base64'), mimeType,
        (cleanupError) => request.log.error(cleanupError, '浮动精灵图片清理失败'))
      const imageAttempts: Array<{ attempt: number; response: string; model: string }> = []
      const { imageAnalysisModel } = await getOrderAiAutomationConfig(prisma)
      const image = await understandImage(`data:${mimeType};base64,${base64}`, imageAnalysisModel, async (response) => {
        imageAttempts.push({ attempt: 1, response: response.content, model: response.model })
        await prisma.$executeRaw`UPDATE pet_image_analysis_records SET image_analysis = ${JSON.stringify({ imageAttempts })}::jsonb, updated_at = NOW() WHERE id = ${record.id}`
      })
      await prisma.$executeRaw`UPDATE pet_image_analysis_records SET image_analysis = ${JSON.stringify({ ...image, imageAttempts })}::jsonb, status = ${(image.imageType === '挂号凭证' || image.imageType === '就诊签到记录') ? 'matching' : 'completed'}, updated_at = NOW() WHERE id = ${record.id}`
      let matchTrace: Record<string, unknown> | null = null
      const registrationMatch = (image.imageType === '挂号凭证' || image.imageType === '就诊签到记录')
        ? await matchNativeRegistrationProofToOrders(prisma, `data:${mimeType};base64,${base64}`, image, { applicationNo: null, onAiTrace: async (trace) => {
          matchTrace = { attempt: 1, ...trace }
          await prisma.$executeRaw`UPDATE pet_image_analysis_records SET registration_match = ${JSON.stringify({ attempts: [matchTrace] })}::jsonb, updated_at = NOW() WHERE id = ${record.id}`
        } })
        : null
      if (registrationMatch) await prisma.$executeRaw`UPDATE pet_image_analysis_records SET registration_match = ${JSON.stringify({ ...registrationMatch, attempts: matchTrace ? [matchTrace] : [] })}::jsonb, status = 'completed', updated_at = NOW() WHERE id = ${record.id}`
      return reply.send({ data: { image, registrationMatch, analysisRecordId: record.id } })
    } catch (error: any) {
      request.log.error(error, '浮动精灵图片识别或挂号匹配失败')
      await prisma.$executeRaw`UPDATE pet_image_analysis_records SET status = 'failed', error = ${error?.message || String(error)}, updated_at = NOW() WHERE id = ${record.id}`
      return reply.status(502).send({ error: `图片识别或挂号匹配失败：${error?.message || String(error)}` })
    }
  })

  fastify.post<{ Params: { id: string } }>('/api/v1/registration-proof/intake/:id/dismiss', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const id = Number(request.params.id)
    if (!Number.isSafeInteger(id) || id <= 0) return reply.status(400).send({ error: '图片识别记录无效' })
    const updated = await dismissPetImage(prisma, id, request.employee.id)
    if (updated !== 1) return reply.status(404).send({ error: '待确认的图片识别记录不存在' })
    return reply.send({ data: { confirmed: true } })
  })

  fastify.post<{
    Params: { id: string }
    Body: {
      type: 'text' | 'image'
      clientUuid: string
      textContent?: string
      mimeType?: string
      base64?: string // image 时必填，无 data URL 前缀
      imageAnalysis?: { imageType: string; typeDescription: string; description: string; visibleText: string; visibleFields: Array<{ label: string; value: string }> }
      analysisRecordId?: number
      applicationNo?: string
      manualSelection?: boolean
    }
  }>('/api/v1/orders/:id/materials', async (request, reply) => {
    if (!request.employee) return reply.status(401).send({ error: '未登录' })
    const orderId = parseInt(request.params.id, 10)
    const { type, clientUuid, textContent, mimeType, base64, imageAnalysis, analysisRecordId, applicationNo, manualSelection } = request.body || ({} as any)
    if (!Number.isFinite(orderId)) return reply.status(400).send({ error: 'orderId 非法' })
    if (!clientUuid) return reply.status(400).send({ error: 'clientUuid 必填' })
    if (type !== 'text' && type !== 'image')
      return reply.status(400).send({ error: 'type 必须是 text 或 image' })
    if (type === 'text' && !textContent) return reply.status(400).send({ error: '文本不能为空' })
    if (type === 'image' && (!base64 || !mimeType))
      return reply.status(400).send({ error: '图片需要 base64 + mimeType' })
    if (imageAnalysis && (type !== 'image' || (imageAnalysis.imageType !== '挂号凭证' && imageAnalysis.imageType !== '就诊签到记录') ||
      !Array.isArray(imageAnalysis.visibleFields) ||
      imageAnalysis.visibleFields.some((field) => typeof field.label !== 'string' || typeof field.value !== 'string') ||
      [imageAnalysis.typeDescription, imageAnalysis.description, imageAnalysis.visibleText].some((value) => typeof value !== 'string'))) {
      return reply.status(400).send({ error: '图片识别结果格式无效' })
    }
    if (analysisRecordId !== undefined && (!Number.isSafeInteger(analysisRecordId) || analysisRecordId <= 0)) return reply.status(400).send({ error: '图片识别记录无效' })
    if (analysisRecordId !== undefined && (typeof applicationNo !== 'string' || !applicationNo.trim())) return reply.status(400).send({ error: '图片所属申领号无效' })

    const order = await prisma.order.findUnique({ where: { id: orderId } })
    if (!order) return reply.status(404).send({ error: '订单不存在' })
    if (manualSelection === true) {
      const raw = order.rawJson && typeof order.rawJson === 'object' && !Array.isArray(order.rawJson) ? order.rawJson as Record<string, unknown> : {}
      if (order.assignedEmployeeId !== request.employee.id || typeof raw.crmApplyNo !== 'string' || raw.crmApplyNo.trim() !== applicationNo?.trim()) {
        return reply.status(400).send({ error: '订单不属于当前员工或所选申领号' })
      }
    }

    let minioBucket: string | null = null
    let minioKey: string | null = null
    let byteSize: number | null = null

    if (type === 'image') {
      // base64 → buffer → MinIO
      const buf = Buffer.from(base64!, 'base64')
      byteSize = buf.length
      const ext = (mimeType!.split('/')[1] || 'bin').toLowerCase()
      // 路径：materials/<orderId>/<clientUuid>.<ext>
      minioKey = `materials/${orderId}/${clientUuid}.${ext}`
      minioBucket = MATERIAL_BUCKET
      try {
        await minioClient.putObject(MATERIAL_BUCKET, minioKey, buf, buf.length, {
          'Content-Type': mimeType!
        })
      } catch (e: any) {
        fastify.log.error('MinIO 上传材料图失败: ' + e.message)
        return reply.status(500).send({ error: 'MinIO 上传失败: ' + e.message })
      }
    }

    try {
      const created = await prisma.$transaction(async (tx) => {
        const material = await tx.material.upsert({
        where: {
          orderId_clientUuid: { orderId, clientUuid }
        },
        update: {
          // 幂等：同 UUID 重发不更新内容（避免覆盖删除痕迹），只确保存在
        },
        create: {
          orderId,
          employeeId: request.employee!.id,
          type,
          textContent: type === 'text' ? textContent! : null,
          mimeType: type === 'image' ? mimeType! : null,
          minioBucket,
          minioKey,
          byteSize,
          aiImageKind: imageAnalysis?.imageType ?? null,
          aiImageText: imageAnalysis ? [imageAnalysis.typeDescription, imageAnalysis.description, imageAnalysis.visibleText, ...imageAnalysis.visibleFields.map((field) => `${field.label}：${field.value}`)].filter(Boolean).join('\n') : null,
          aiImageProcessedAt: imageAnalysis ? new Date() : null,
          clientUuid
        }
        })
        if (analysisRecordId !== undefined) {
          const linked = await confirmPetImageOrder(tx, { recordId: analysisRecordId, employeeId: request.employee!.id, applicationNo: applicationNo!.trim(), orderId, manualSelection: manualSelection === true })
          if (linked !== 1) throw new Error('图片识别记录不存在或不属于当前员工')
        }
        return material
      })
      // 推送给在线管理后台，让仪表盘/素材流水实时刷新
      broadcastAdmin({
        type: 'material_created',
        payload: { employeeId: request.employee.id, orderId, materialType: type }
      })
      if (imageAnalysis) {
        void triggerOrderAiAnalysis(prisma, minioClient, orderId).catch((error) => {
          fastify.log.error(error, `挂号凭证触发订单分析失败：订单 ${orderId}`)
        })
      }
      return reply.send({ data: { id: created.id, createdAt: created.createdAt } })
    } catch (e: any) {
      fastify.log.error('保存素材失败: ' + e.message)
      return reply.status(500).send({ error: '保存素材失败: ' + e.message })
    }
  })

  fastify.get<{ Querystring: { orderId?: string } }>(
    '/api/v1/materials',
    async (request, reply) => {
      const orderId = parseInt(request.query.orderId || '', 10)
      if (!Number.isFinite(orderId))
        return reply.status(400).send({ error: 'orderId 必填' })

      const list = await prisma.material.findMany({
        where: { orderId },
        orderBy: { createdAt: 'desc' }
      })
      const data = await Promise.all(
        list.map(async (m) => {
          let url: string | null = null
          if (m.type === 'image' && m.minioBucket && m.minioKey) {
            try {
              url = await minioPublicClient.presignedGetObject(
                m.minioBucket,
                m.minioKey,
                60 * 60
              )
            } catch (e: any) {
              fastify.log.warn(`presigned URL 生成失败 material=${m.id}: ${e.message}`)
            }
          }
          return {
            id: m.id,
            orderId: m.orderId,
            type: m.type,
            textContent: m.textContent,
            mimeType: m.mimeType,
            byteSize: m.byteSize,
            url,
            clientUuid: m.clientUuid,
            createdAt: m.createdAt.toISOString()
          }
        })
      )
      return reply.send({ data })
    }
  )

  fastify.delete<{ Params: { id: string } }>(
    '/api/v1/materials/:id',
    async (request, reply) => {
      const id = parseInt(request.params.id, 10)
      if (!Number.isFinite(id)) return reply.status(400).send({ error: 'id 非法' })
      const m = await prisma.material.findUnique({ where: { id } })
      if (!m) return reply.status(404).send({ error: '素材不存在' })
      // 先删 MinIO 对象（失败也继续删 DB，避免孤儿记录卡住前端）
      if (m.type === 'image' && m.minioBucket && m.minioKey) {
        await minioClient
          .removeObject(m.minioBucket, m.minioKey)
          .catch((e) => fastify.log.warn(`MinIO 删除失败 ${m.minioKey}: ${e.message}`))
      }
      await prisma.material.delete({ where: { id } })
      return reply.send({ data: { id } })
    }
  )

  // 13. 字典配置管理 CRUD 路由 (科室、医院、医生、渠道、产品、支付渠道、陪诊人、地区)
  registerDictionaryManageRoutes(fastify, prisma)

  // 14. 陪诊人员出工短信反馈 H5 与 API 路由
  registerEscortFeedbackRoutes(fastify, prisma, minioClient, minioPublicClient)
}
