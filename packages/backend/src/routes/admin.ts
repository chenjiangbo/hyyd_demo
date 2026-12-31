import { registerKnowledgeRoutes } from '../knowledge/routes.js'
import { registerDajiaAdminRoutes } from '../dajia/routes.js'
import { DAJIA_CHANNEL_BUSINESS_KEY } from '../taikangHuanyuChannelMapping.js'
import { getDajiaReminderEmployees, saveDajiaReminderEmployees } from '../dajia/reminders.js'
import { triggerOrderAiAnalysis } from '../jobs/orderAiSchedule.js'
/**
 * 管理后台（admin-web）专用 REST + WS 路由。
 *
 * 设计要点（见 docs/寰宇医道_管理后台设计.md §6/§7）：
 * - 全部挂在 /api/v1/admin/* 下，与员工端 API 完全隔离。
 * - 独立鉴权：POST /login 用 ADMIN_PASSWORD 校验 → 签 JWT(HS256, 12h) → httpOnly cookie。
 *   后续所有 /api/v1/admin/* 都要这个 cookie，缺失/失效一律 401。
 * - 管理后台默认只读；服务步骤配置是经校验后允许维护的业务配置。
 * - 大列表一律 keyset 游标分页（按 (createdAt, id) 倒序），不用 offset。
 *
 * 注意：员工端的全局鉴权 hook（routes/api.ts）已放行 /api/v1/admin 前缀，
 * 这里通过本插件作用域内的 preHandler 自行做管理员鉴权。
 */
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { Prisma, PrismaClient } from '@prisma/client'
import * as Minio from 'minio'
import jwt from 'jsonwebtoken'
import { existsSync, statSync, createWriteStream, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { join, basename } from 'node:path'
import os from 'node:os'
import { activeConnections, mobileSeenMap, presenceMap, trayRestSeenMap } from './api.js'
import { getEnv } from '../env.js'
import { getRecordingPlaybackInfo } from '../audioTranscode.js'
import { parseShanghaiDateTime, shanghaiDateKey, startOfShanghaiDay } from '../time/shanghaiTime.js'
import {
  ORDER_AI_FIELD_DEFINITIONS,
  ORDER_AI_FIELD_PROMPT_VERSION,
  ORDER_AI_OUTPUT_DESCRIPTION,
  ORDER_AI_PROMPT_INPUTS,
  ORDER_AI_PROMPT_RULES
} from '../llm/orderAiExtraction.js'
import {
  getSmsConfig,
  isSmsTemplateEnabled,
  saveSmsConfig,
  sendAliyunSms,
  type AliyunSmsConfig
} from '../services/aliyunSmsService.js'
import { findHuanyuChannelById, listHuanyuChannels } from '../db/remoteDictionary.js'
import { DEFAULT_WORKFLOW_TEMPLATES } from '../workflow/defaultWorkflowConfig.js'
import { registerTaikangFormAdminRoutes } from '../taikangFormRecording.js'
import { registerPinganAdminRoutes } from '../pinganCollection.js'
import { getCallUploadReminderEmployees, saveCallUploadReminderEmployees } from '../services/callUploadReminderConfig.js'
import { registerNativeChatCollectionAdminRoutes } from './nativeChatCollectionAdmin.js'
import { getHyhomeOrderSite, saveHyhomeOrderSite } from '../services/hyhomeOrderSites.js'
import {
  getOrderAiAutomationConfig,
  saveOrderAiAutomationConfig,
  validateOrderAiAutomationConfig
} from '../services/orderAiAutomationConfig.js'
import {
  getOrderAiSkillConfig,
  saveOrderAiSkillConfig
} from '../services/orderAiSkillConfig.js'

const CHANNEL_BUSINESS_CONFIG = {
  green_pass: '泰康绿通',
  register_assist: '泰康挂号协助',
  pingan: '平安好医生',
  pingan_health_consult: '平安健康险二诊／检查',
  pingan_health_medical: '平安健康险门诊／住院',
  [DAJIA_CHANNEL_BUSINESS_KEY]: '大家养老',
  aia: '友邦'
} as const
type ChannelBusinessKey = keyof typeof CHANNEL_BUSINESS_CONFIG

const ORDER_AI_BUSINESS_CONFIG_KEY = 'order_ai_business_config'

type OrderAiBusinessConfigStage = {
  code: string
  name: string
  meaning: string
  goal: string
  completionCriteria: string
  focusFields: string[]
  forbiddenConclusions: string
}

type OrderAiBusinessConfigType = {
  serviceType: string
  businessMeaning: string
  includedServices: string[]
  excludedServices: string[]
  completionCriteria: string
  cancellationCriteria: string
  selectedFields: string[]
  stages: OrderAiBusinessConfigStage[]
}

type OrderAiBusinessConfig = {
  version: number
  updatedAt: string | null
  common: {
    businessBackground: string
    evidenceRules: string
    timeRules: string
    sourcePriority: string
    forbiddenInference: string
  }
  orderTypes: OrderAiBusinessConfigType[]
}

function defaultOrderAiBusinessConfig(): OrderAiBusinessConfig {
  return {
    version: 1,
    updatedAt: null,
    common: {
      businessBackground: '',
      evidenceRules: '',
      timeRules: '',
      sourcePriority: '',
      forbiddenInference: ''
    },
    orderTypes: DEFAULT_WORKFLOW_TEMPLATES.map((template) => ({
      serviceType: template.serviceType,
      businessMeaning: '',
      includedServices: [],
      excludedServices: [],
      completionCriteria: '',
      cancellationCriteria: '',
      selectedFields: ORDER_AI_FIELD_DEFINITIONS
        .filter((field) => !field.services || field.services.includes(template.serviceType))
        .map((field) => field.code),
      stages: template.steps
        .filter((step) => step.code !== 'end')
        .map((step) => ({
          code: step.code,
          name: step.name,
          meaning: '',
          goal: '',
          completionCriteria: '',
          focusFields: [],
          forbiddenConclusions: ''
        }))
    }))
  }
}

function isChannelBusinessKey(value: unknown): value is ChannelBusinessKey {
  return typeof value === 'string' && Object.hasOwn(CHANNEL_BUSINESS_CONFIG, value)
}

export const ADMIN_COOKIE = 'hyyd_admin'
const JWT_EXPIRES_IN = '12h'

function getJwtSecret(): string {
  return getEnv().adminJwtSecret
}

// 校验管理员 JWT（给 /ws/admin 握手用）。无效返回 false。
export function verifyAdminToken(token: string | undefined): boolean {
  if (!token) return false
  try {
    jwt.verify(token, getJwtSecret())
    return true
  } catch {
    return false
  }
}

// 把 Date 安全转 ISO；null 透传。
function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null
}

function parseAdminDateParam(value: unknown, label: string): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const text = value.trim()
  const date = parseShanghaiDateTime(text)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`${label} 非法`)
  }
  return date
}

function parseAdminEndDateParam(value: unknown, label: string): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const text = value.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const date = parseShanghaiDateTime(text)
    if (Number.isNaN(date.getTime())) throw new Error(`${label} 非法`)
    return new Date(date.getTime() + 24 * 60 * 60 * 1000)
  }
  const date = parseShanghaiDateTime(text)
  if (Number.isNaN(date.getTime())) throw new Error(`${label} 非法`)
  return date
}

function parseBooleanFilter(value: unknown): boolean | null {
  if (value === 'true') return true
  if (value === 'false') return false
  return null
}

// 从订单的 rawJson / detailJson 里取"受理/申请号"（泰康 applyNo）。
function applyNoOf(o: { rawJson?: unknown; detailJson?: unknown }): string | null {
  return (
    (o.rawJson as any)?.applyNo ??
    (o.detailJson as any)?.recommendations?.applyNo ??
    null
  )
}

// 遍历某个 bucket，统计对象数与总占用字节。失败/异常返回 -1（前端显示"未知"）。
function bucketStat(
  client: Minio.Client,
  name: string
): Promise<{ objectCount: number; sizeBytes: number }> {
  return new Promise((resolve) => {
    let objectCount = 0
    let sizeBytes = 0
    try {
      const stream = client.listObjectsV2(name, '', true)
      stream.on('data', (o: any) => {
        objectCount++
        sizeBytes += o.size || 0
      })
      stream.on('end', () => resolve({ objectCount, sizeBytes }))
      stream.on('error', () => resolve({ objectCount: -1, sizeBytes: -1 }))
    } catch {
      resolve({ objectCount: -1, sizeBytes: -1 })
    }
  })
}

// 今天北京时间 0 点。统计"今日"口径用。
function startOfToday(): Date {
  return startOfShanghaiDay()
}

// presence 是否新鲜（30s 内有 ext WS 心跳算在线）
const PRESENCE_FRESH_MS = 30_000
function presenceIsFresh(lastSeenAt: number): boolean {
  return Date.now() - lastSeenAt < PRESENCE_FRESH_MS
}

// Tray 桌面端是否在线：靠 /me/presence REST 心跳，90s 内有一次就算在线。
const TRAY_FRESH_MS = 90_000
function trayInfo(employeeId: number): { online: boolean; lastSeenAt: string | null } {
  const ts = trayRestSeenMap.get(employeeId)
  return {
    online: ts ? Date.now() - ts < TRAY_FRESH_MS : false,
    lastSeenAt: ts ? new Date(ts).toISOString() : null
  }
}

const MOBILE_ACTIVE_WINDOW_MS = 2 * 60_000
const MOBILE_BACKGROUND_WINDOW_MS = 30 * 60_000
const MOBILE_RUNTIME_FRESH_MS = 90_000
function mobileInfo(employeeId: number): {
  online: boolean
  state: 'active' | 'background' | 'needs_open'
  lastSeenAt: string | null
  source: string | null
} {
  const seen = mobileSeenMap.get(employeeId)
  const age = seen ? Date.now() - seen.lastSeenAt : Number.POSITIVE_INFINITY
  const workerHeartbeat = seen?.source === 'work_manager'
  const state =
    age <= MOBILE_ACTIVE_WINDOW_MS && !workerHeartbeat
      ? 'active'
      : age <= MOBILE_BACKGROUND_WINDOW_MS
        ? 'background'
        : 'needs_open'
  return {
    online: state !== 'needs_open',
    state,
    lastSeenAt: seen ? new Date(seen.lastSeenAt).toISOString() : null,
    source: seen?.source ?? null
  }
}

// 员工综合在线 = Chrome 插件 WS 活跃 或 Tray REST 心跳活跃 或移动端近期活跃。
function employeeIsOnline(employeeId: number): boolean {
  const info = presenceMap.get(employeeId)
  const extFresh = info ? presenceIsFresh(info.lastSeenAt) : false
  return extFresh || trayInfo(employeeId).online || mobileInfo(employeeId).online
}

// 列表分页统一页大小（≤ 50，符合验收要求）
const PAGE_SIZE = 50

// keyset 游标编解码：以 (时间戳ms, id) 为锚点，base64url 编码。
function encodeCursor(at: Date, id: number): string {
  return Buffer.from(`${at.getTime()}_${id}`).toString('base64url')
}
function decodeCursor(c: unknown): { ms: number; id: number } | null {
  if (typeof c !== 'string' || !c) return null
  try {
    const [ms, id] = Buffer.from(c, 'base64url').toString().split('_')
    const msN = Number(ms)
    const idN = Number(id)
    if (!Number.isFinite(msN) || !Number.isFinite(idN)) return null
    return { ms: msN, id: idN }
  } catch {
    return null
  }
}

// 生成按 (timeField desc, id desc) 的 keyset where 片段。
function keysetWhere(
  timeField: 'createdAt' | 'startedAt' | 'capturedAt',
  cursor: { ms: number; id: number } | null
): any {
  if (!cursor) return {}
  const d = new Date(cursor.ms)
  return {
    OR: [{ [timeField]: { lt: d } }, { [timeField]: d, id: { lt: cursor.id } }]
  }
}

export function registerAdminRoutes(
  rootFastify: FastifyInstance,
  prisma: PrismaClient,
  minioClient: Minio.Client,
  minioPublicClient: Minio.Client
): void {
  // 用一个封装插件作用域，保证这里加的 preHandler 只作用于 admin 路由。
  rootFastify.register(async (fastify: FastifyInstance) => {
    // ───── 管理员鉴权 preHandler ─────
    fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
      // 登录接口本身不需要鉴权
      if (request.url === '/api/v1/admin/login') return

      const token = (request.cookies as Record<string, string> | undefined)?.[ADMIN_COOKIE]
      if (!token) {
        reply.status(401).send({ error: '未登录' })
        return
      }
      try {
        jwt.verify(token, getJwtSecret())
      } catch {
        reply.status(401).send({ error: '登录已过期，请重新登录' })
        return
      }
    })

    registerKnowledgeRoutes(fastify, '/api/v1/admin/knowledge')
    registerDajiaAdminRoutes(fastify, prisma)

    // ───── 1. 登录 / 登出 / 当前管理员 ─────
    fastify.post('/api/v1/admin/login', async (request, reply) => {
      const body = (request.body ?? {}) as { password?: string }
      const expected = getEnv().adminPassword
      if (!body.password || body.password !== expected) {
        return reply.status(401).send({ error: '密码错误' })
      }
      const token = jwt.sign({ role: 'admin' }, getJwtSecret(), { expiresIn: JWT_EXPIRES_IN })
      reply.setCookie(ADMIN_COOKIE, token, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 12 * 60 * 60 // 12h，单位秒
      })
      return reply.send({ data: { ok: true } })
    })

    fastify.post('/api/v1/admin/logout', async (_request, reply) => {
      reply.clearCookie(ADMIN_COOKIE, { path: '/' })
      return reply.send({ data: { ok: true } })
    })

    fastify.get('/api/v1/admin/me', async (_request, reply) => {
      // 能走到这里说明 preHandler 已验证通过
      return reply.send({ data: { role: 'admin' } })
    })

    registerTaikangFormAdminRoutes(fastify, prisma, minioClient, getEnv().minioBucketScreenshots)
    registerPinganAdminRoutes(fastify, prisma, minioPublicClient)
    registerNativeChatCollectionAdminRoutes(fastify, prisma, minioClient, minioPublicClient)

    fastify.get('/api/v1/admin/hyhome-order-site', async (_request, reply) => {
      return reply.send({ data: await getHyhomeOrderSite(prisma) })
    })

    fastify.put<{ Body: { site?: unknown } }>('/api/v1/admin/hyhome-order-site', async (request, reply) => {
      try {
        return reply.send({ data: await saveHyhomeOrderSite(prisma, request.body?.site) })
      } catch (error) {
        if (error instanceof Error && /站点|资源 ID/.test(error.message)) {
          return reply.status(400).send({ error: error.message })
        }
        throw error
      }
    })

    fastify.get('/api/v1/admin/ai-schedule-config', async (_request, reply) => {
      const config = await getOrderAiAutomationConfig(prisma)
      return reply.send({ data: {
        ...config,
        callTrigger: 'ASR 转写文本成功保存后立即触发',
        communicationTrigger: `微信/企微按申领号合并，最后一条新沟通静默 ${config.communicationSilenceMinutes} 分钟后触发`,
        materialSilenceMinutes: 3,
        checkIntervalSeconds: 30,
        timeZone: 'Asia/Shanghai'
      } })
    })
    fastify.put<{ Body: unknown }>('/api/v1/admin/ai-schedule-config', async (request, reply) => {
      let input: ReturnType<typeof validateOrderAiAutomationConfig>
      try {
        input = validateOrderAiAutomationConfig(request.body)
      } catch (error) {
        return reply.status(400).send({ error: error instanceof Error ? error.message : 'AI 自动分析配置无效' })
      }
      if (input.textAnalysisProvider === 'deepseek' && !process.env.DEEPSEEK_API_KEY?.trim()) {
        return reply.status(400).send({ error: 'DeepSeek 服务尚未配置密钥' })
      }
      const config = await saveOrderAiAutomationConfig(prisma, input)
      return reply.send({ data: { ...config, message: 'AI 自动分析配置已保存' } })
    })

    // 获取短信模板与密钥配置
    fastify.get('/api/v1/admin/sms-config', async (_request, reply) => {
      const config = await getSmsConfig(prisma)
      return reply.send({
        data: {
          config,
          isConfigured: Boolean(config.accessKeyId && config.accessKeySecret),
          templatesConfigured: config.templatesConfigured
        }
      })
    })

    // 保存短信模板与密钥配置（热加载，无须重启）
    fastify.put<{
      Body: Partial<AliyunSmsConfig>
    }>('/api/v1/admin/sms-config', async (request, reply) => {
      const body = request.body || {}
      let updated: AliyunSmsConfig
      try {
        updated = await saveSmsConfig(prisma, body)
      } catch (err) {
        if (err instanceof Error && err.message.includes('必须配置前一天和当天')) {
          return reply.status(400).send({ error: err.message })
        }
        throw err
      }
      return reply.send({
        data: {
          config: updated,
          isConfigured: Boolean(updated.accessKeyId && updated.accessKeySecret),
          templatesConfigured: updated.templatesConfigured
        },
        message: '短信模板配置已成功保存并立即生效'
      })
    })

    // 发送单条测试短信
    fastify.post<{
      Body: {
        phone: string
        orderNo?: string
        batchType?: 'pre_day' | 'same_day' | 'manager_alert'
      }
    }>('/api/v1/admin/sms-config/test', async (request, reply) => {
      const body = request.body || ({} as any)
      const phone = String(body.phone || '').trim()
      const orderNo = String(body.orderNo || 'TEST2026092201').trim()
      const batchType = body.batchType === 'same_day' || body.batchType === 'manager_alert'
        ? body.batchType
        : 'pre_day'

      if (!/^1\d{10}$/.test(phone)) {
        return reply.status(400).send({ error: '请输入有效的11位手机号码' })
      }

      const config = await getSmsConfig(prisma)
      const templateCode = batchType === 'same_day'
        ? config.templateSameDay
        : batchType === 'manager_alert'
          ? config.templateManagerAlert
          : config.templatePreDay
      if (!isSmsTemplateEnabled(config, templateCode)) {
        return reply.status(400).send({ error: '短信通道未启用、配置不完整，或所选模板未配置' })
      }

      const result = await sendAliyunSms({
        phoneNumbers: phone,
        signName: config.signName,
        templateCode,
        templateParam: batchType === 'manager_alert'
          ? { orderNo, customerName: '测试客户', serviceDate: '2026-01-01', escortName: '测试陪诊人', alertType: '测试异常提醒' }
          : { orderNo }
      }, config)

      return reply.send({
        data: {
          ...result,
          batchType,
          templateCode,
          signName: config.signName,
          phone,
          orderNo
        }
      })
    })

    // 业务—寰宇 B 端渠道映射。渠道候选固定来自远端 MySQL dim_hy_qd，只读查询。
    fastify.get<{ Querystring: { q?: string } }>('/api/v1/admin/taikang-huanyu-channel-mappings/channels', async (request, reply) => {
      return reply.send({ data: await listHuanyuChannels(request.query.q) })
    })

    fastify.get('/api/v1/admin/taikang-huanyu-channel-mappings', async (_request, reply) => {
      const rows = await prisma.$queryRaw<Array<{
        business_key: string
        business_name: string
        huanyu_channel_id: string | null
        huanyu_channel_name: string | null
        enabled: boolean
        updated_at: Date
      }>>`
        SELECT business_key, business_name, huanyu_channel_id, huanyu_channel_name, enabled, updated_at
          FROM taikang_huanyu_channel_mappings
         ORDER BY CASE business_key
           WHEN 'green_pass' THEN 1
           WHEN 'register_assist' THEN 2
           WHEN 'pingan' THEN 3
           WHEN 'pingan_health_consult' THEN 4
           WHEN 'pingan_health_medical' THEN 5
           WHEN ${DAJIA_CHANNEL_BUSINESS_KEY} THEN 6
           WHEN 'aia' THEN 7
           ELSE 99
         END
      `
      return reply.send({
        data: rows.map((row) => ({
          businessKey: row.business_key,
          businessName: row.business_name,
          huanyuChannelId: row.huanyu_channel_id,
          huanyuChannelName: row.huanyu_channel_name,
          enabled: row.enabled,
          updatedAt: row.updated_at.toISOString()
        }))
      })
    })

    fastify.put<{
      Params: { businessKey: string }
      Body: { huanyuChannelId?: string; enabled?: boolean }
    }>('/api/v1/admin/taikang-huanyu-channel-mappings/:businessKey', async (request, reply) => {
      const { businessKey } = request.params
      if (!isChannelBusinessKey(businessKey)) {
        return reply.status(400).send({ error: '不支持的业务渠道配置' })
      }
      const channelId = String(request.body?.huanyuChannelId ?? '').trim()
      const enabled = request.body?.enabled !== false
      if (!channelId) {
        return reply.status(400).send({ error: '请选择 B端渠道' })
      }
      // 保存前以远端维表的码值精确校验；页面显示名称只是快照，后续创建订单仍按 ID 回查。
      const channel = await findHuanyuChannelById(channelId)
      if (!channel) {
        return reply.status(400).send({ error: '所选 B端渠道已不在远端 dim_hy_qd 维表中，请重新选择' })
      }
      const updated = await prisma.$executeRaw`
        UPDATE taikang_huanyu_channel_mappings
           SET business_name = ${CHANNEL_BUSINESS_CONFIG[businessKey]},
               huanyu_channel_id = ${channel.id},
               huanyu_channel_name = ${channel.name},
               enabled = ${enabled},
               updated_at = now()
         WHERE business_key = ${businessKey}
      `
      if (updated !== 1) return reply.status(404).send({ error: '业务渠道配置尚未初始化' })
      return reply.send({
        data: {
          businessKey,
          businessName: CHANNEL_BUSINESS_CONFIG[businessKey],
          huanyuChannelId: channel.id,
          huanyuChannelName: channel.name,
          enabled
        }
      })
    })

    // 查询最近短信发送流水 (最新 50 条)
    fastify.get<{
      Querystring: {
        limit?: string
      }
    }>('/api/v1/admin/sms-config/logs', async (request, reply) => {
      const limit = Math.min(Math.max(Number(request.query?.limit) || 30, 1), 100)
      try {
        const rows = await prisma.$queryRawUnsafe<any[]>(`
          SELECT 
            id, order_no, batch_type, phone, pzr_name, service_date,
            template_code, sign_name, params_json, biz_id, request_id,
            status, error_code, error_message, send_ymd, created_at
          FROM fact_hy_pz_sms_logs
          ORDER BY created_at DESC
          LIMIT $1;
        `, limit)
        return reply.send({ data: rows })
      } catch {
        return reply.send({ data: [] })
      }
    })

    // 订单 AI 分析配置说明：内容直接由实际提取器导出，避免后台说明与运行规则不一致。
    fastify.get('/api/v1/admin/order-ai-config', async (_request, reply) => {
      const automationConfig = await getOrderAiAutomationConfig(prisma)
      return reply.send({
        data: {
          schedule: {
            communicationSilenceMinutes: automationConfig.communicationSilenceMinutes,
            callTrigger: 'ASR 转写文本成功保存后立即触发',
            communicationTrigger: `微信/企微按申领号合并，最后一条新沟通静默 ${automationConfig.communicationSilenceMinutes} 分钟后触发；每 30 秒检查一次`,
            materialSilenceMinutes: 3,
            timeZone: 'Asia/Shanghai',
            scope: '沟通记录按申领号汇集；AI 对该申领号下有新内容的订单逐单分析，结果归属到对应订单。'
          },
          prompt: {
            version: ORDER_AI_FIELD_PROMPT_VERSION,
            rules: ORDER_AI_PROMPT_RULES,
            inputs: ORDER_AI_PROMPT_INPUTS,
            output: ORDER_AI_OUTPUT_DESCRIPTION
          },
          fields: ORDER_AI_FIELD_DEFINITIONS.map((field) => ({
            code: field.code,
            label: field.label,
            serviceTypes: field.services ?? ['全部服务类型'],
            requiresConfirmation: field.requiresConfirmation === true
          })),
          readRules: [
            '沟通仍按申请号汇集；AI 候选字段与服务事件必须归属到候选列表中的寰宇订单号，再关联其 B 端订单。',
            '正式字段为空时，页面才可展示本订单最新、待处理的 AI 字段候选值；正式字段已有值时不再用 AI 值覆盖展示。',
            '人工保存后写回本地 PostgreSQL 正式字段，并把对应候选标记为 adopted；之后只展示正式字段值。',
            'change_candidate 与 ambiguous 仅提示人工复核，不自动覆盖正式字段，也不自动推进步骤。',
            'workflow_events 按寰宇订单号独立留存，不能直接推进共享的 B 端服务步骤；金额、诊断、ICD10 始终需要人工确认。'
          ],
          storage: [
            {
              table: 'b_order_huanyu_services',
              purpose: 'B 端订单与远程寰宇服务单号的一对多关联，不保存寰宇订单详情镜像。',
              fields: 'order_id、huanyu_order_no、discovered_at、source'
            },
            {
              table: 'b_order_ai_analysis_runs',
              purpose: '一轮订单 AI 分析的批次与可追溯原始结果。',
              fields: 'order_id、application_no、model、prompt_version、status、三类来源水位、raw_result_json、error_message、created_at、completed_at'
            },
            {
              table: 'b_order_ai_field_candidates',
              purpose: 'AI 从该订单沟通中提取的待采纳字段候选值，不直接写正式业务字段。',
              fields: 'run_id、order_id、huanyu_order_no、field_code、field_label、value_text、normalized_value_json、candidate_type、confidence、requires_confirmation、evidence_json、status、adopted_at、adopted_by_employee_id'
            },
            {
              table: 'b_order_ai_service_events',
              purpose: 'AI 识别到的服务事实事件，按具体寰宇订单号隔离留存。',
              fields: 'order_id、huanyu_order_no、event_code、evidence、event_key、occurred_at、planned_at、source_run_id'
            },
            {
              table: 'b_order_huanyu_push_logs',
              purpose: '每次人工确认推送寰宇 MySQL 的成功/失败审计记录。',
              fields: 'order_id、huanyu_order_no、status、message、pushed_by_employee_id、created_at'
            }
          ],
          huanyuPush: {
            action: '寰宇订单页点击“确认推送寰宇订单信息”后才执行，绝不由 AI 分析或保存表单自动触发。',
            target: '远端 MySQL：HY_FACT_DDCX_NEW、fact_hy_pzrxx、hy_d_tp 三张同名寰宇订单表；以本地 PostgreSQL 当前正式快照为来源。',
            notices: [
              '推送前请先核对并保存页面上的正式字段；AI 候选仅供补全和人工确认。',
              'MySQL 写库须配置 HUANYU_PUSH_DB_HOST、HUANYU_PUSH_DB_PORT、HUANYU_PUSH_DB_NAME、HUANYU_PUSH_DB_USER、HUANYU_PUSH_DB_PASSWORD；未单独配置时兼容回退 REMOTE_DICT_DB_*。',
              '生产环境应使用仅允许写入这三张表的最小权限 MySQL 账号；失败后可在页面再次确认重试，结果会写入推送审计表。'
            ]
          }
        }
      })
    })

    // AI 业务知识配置：由业务人员维护，保存到 sys_settings，供后续提示词组装与配置文件导出使用。
    fastify.get('/api/v1/admin/order-ai-business-config', async (_request, reply) => {
      const rows = await prisma.$queryRaw<Array<{ value: unknown; updated_at: Date }>>`
        SELECT value, updated_at FROM sys_settings WHERE key = ${ORDER_AI_BUSINESS_CONFIG_KEY}
      `
      const saved = rows[0]
      const config = saved?.value && typeof saved.value === 'object'
        ? { ...(saved.value as OrderAiBusinessConfig), updatedAt: saved.updated_at.toISOString() }
        : defaultOrderAiBusinessConfig()
      return reply.send({
        data: {
          config,
          initialized: Boolean(saved),
          serviceTypes: DEFAULT_WORKFLOW_TEMPLATES.map((template) => ({
            value: template.serviceType,
            label: template.serviceType,
            stages: template.steps.filter((step) => step.code !== 'end').map((step) => ({ code: step.code, name: step.name }))
          })),
          fields: ORDER_AI_FIELD_DEFINITIONS.map((field) => ({
            code: field.code,
            label: field.label,
            serviceTypes: field.services ?? DEFAULT_WORKFLOW_TEMPLATES.map((template) => template.serviceType),
            requiresConfirmation: field.requiresConfirmation === true
          }))
        }
      })
    })

    fastify.put<{ Body: unknown }>('/api/v1/admin/order-ai-business-config', async (request, reply) => {
      const body = request.body as Partial<OrderAiBusinessConfig> | null
      if (!body || typeof body !== 'object' || !body.common || !Array.isArray(body.orderTypes)) {
        return reply.status(400).send({ error: '配置格式不完整，请重新加载页面后填写' })
      }
      const templateByType = new Map(DEFAULT_WORKFLOW_TEMPLATES.map((template) => [template.serviceType, template]))
      const fieldByCode = new Map(ORDER_AI_FIELD_DEFINITIONS.map((field) => [field.code, field]))
      const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
      const common = {
        businessBackground: text(body.common.businessBackground),
        evidenceRules: text(body.common.evidenceRules),
        timeRules: text(body.common.timeRules),
        sourcePriority: text(body.common.sourcePriority),
        forbiddenInference: text(body.common.forbiddenInference)
      }
      if (body.orderTypes.length !== templateByType.size) {
        return reply.status(400).send({ error: '必须完整保存所有订单类型配置，不能遗漏订单类型' })
      }
      const seenTypes = new Set<string>()
      const orderTypes: OrderAiBusinessConfigType[] = []
      for (const raw of body.orderTypes) {
        if (!raw || typeof raw !== 'object') return reply.status(400).send({ error: '订单类型配置格式错误' })
        const item = raw as Partial<OrderAiBusinessConfigType>
        const serviceType = text(item.serviceType)
        const template = templateByType.get(serviceType)
        if (!template || seenTypes.has(serviceType)) return reply.status(400).send({ error: `订单类型无效或重复：${serviceType || '未填写'}` })
        seenTypes.add(serviceType)
        if (!Array.isArray(item.selectedFields) || item.selectedFields.length === 0) {
          return reply.status(400).send({ error: `“${serviceType}”至少选择一个要提取的字段` })
        }
        const selectedFields = item.selectedFields.map(text)
        for (const code of selectedFields) {
          const field = fieldByCode.get(code)
          if (!field || (field.services && !field.services.includes(serviceType))) {
            return reply.status(400).send({ error: `“${serviceType}”不能使用字段：${code}` })
          }
        }
        const validStageCodes = new Set(template.steps.filter((step) => step.code !== 'end').map((step) => step.code))
        if (!Array.isArray(item.stages) || item.stages.length !== validStageCodes.size) {
          return reply.status(400).send({ error: `“${serviceType}”的阶段配置不完整，请重新加载页面` })
        }
        const stages: OrderAiBusinessConfigStage[] = []
        const seenStages = new Set<string>()
        for (const rawStage of item.stages) {
          if (!rawStage || typeof rawStage !== 'object') return reply.status(400).send({ error: `“${serviceType}”阶段配置格式错误` })
          const stage = rawStage as Partial<OrderAiBusinessConfigStage>
          const code = text(stage.code)
          if (!validStageCodes.has(code) || seenStages.has(code)) return reply.status(400).send({ error: `“${serviceType}”阶段无效或重复：${code || '未填写'}` })
          seenStages.add(code)
          const focusFields = Array.isArray(stage.focusFields) ? stage.focusFields.map(text).filter(Boolean) : []
          for (const fieldCode of focusFields) {
            if (!selectedFields.includes(fieldCode)) return reply.status(400).send({ error: `阶段“${text(stage.name)}”的重点字段未包含在订单字段中：${fieldCode}` })
          }
          stages.push({
            code,
            name: text(stage.name),
            meaning: text(stage.meaning),
            goal: text(stage.goal),
            completionCriteria: text(stage.completionCriteria),
            focusFields,
            forbiddenConclusions: text(stage.forbiddenConclusions)
          })
        }
        orderTypes.push({
          serviceType,
          businessMeaning: text(item.businessMeaning),
          includedServices: Array.isArray(item.includedServices) ? item.includedServices.map(text).filter(Boolean) : [],
          excludedServices: Array.isArray(item.excludedServices) ? item.excludedServices.map(text).filter(Boolean) : [],
          completionCriteria: text(item.completionCriteria),
          cancellationCriteria: text(item.cancellationCriteria),
          selectedFields: [...new Set(selectedFields)],
          stages
        })
      }
      if (seenTypes.size !== templateByType.size) return reply.status(400).send({ error: '订单类型配置不完整，请重新加载页面' })
      const config: OrderAiBusinessConfig = {
        version: Number.isInteger(body.version) && Number(body.version) > 0 ? Number(body.version) : 1,
        updatedAt: new Date().toISOString(),
        common,
        orderTypes
      }
      await prisma.$executeRaw`
        INSERT INTO sys_settings (key, value, updated_at)
        VALUES (${ORDER_AI_BUSINESS_CONFIG_KEY}, ${JSON.stringify(config)}::jsonb, NOW())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
      `
      return reply.send({ data: { config, message: 'AI 业务配置已保存' } })
    })

    // AI Skill 配置：仅供后台维护和预览，当前不接入订单 AI 调用链路。
    fastify.get('/api/v1/admin/ai-skills', async (_request, reply) => {
      return reply.send({ data: await getOrderAiSkillConfig(prisma) })
    })

    fastify.put<{ Body: unknown }>('/api/v1/admin/ai-skills', async (request, reply) => {
      const body = request.body as Record<string, unknown> | null
      if (!body || typeof body !== 'object' || !body.entries) return reply.status(400).send({ error: '配置内容格式错误' })
      try {
        const entries = await saveOrderAiSkillConfig(prisma, body.entries)
        return reply.send({ data: { entries, message: '配置已保存' } })
      } catch (error) {
        return reply.status(400).send({ error: error instanceof Error ? error.message : String(error) })
      }
    })

    const reminderEmployeeSettings = [
      { path: 'call-upload-reminder-employees', get: getCallUploadReminderEmployees, save: saveCallUploadReminderEmployees },
      { path: 'dajia-reminder-employees', get: getDajiaReminderEmployees, save: saveDajiaReminderEmployees }
    ]
    for (const setting of reminderEmployeeSettings) {
      const path = '/api/v1/admin/' + setting.path
      fastify.get(path, async (_request, reply) => {
        const [employees, selectedIds] = await Promise.all([
          prisma.employee.findMany({ where: { enabled: 1 }, select: { id: true, name: true }, orderBy: { id: 'asc' } }),
          setting.get(prisma)
        ])
        return reply.send({ data: { employees, selectedIds } })
      })
      fastify.put(path, async (request, reply) => {
        try {
          const body = request.body as { employeeIds?: unknown } | null
          const selectedIds = await setting.save(prisma, body?.employeeIds)
          return reply.send({ data: { selectedIds } })
        } catch (error) {
          return reply.status(400).send({ error: error instanceof Error ? error.message : String(error) })
        }
      })
    }

    // 系统提醒规则与说明：集中汇总定时任务、业务触发条件、客户端通知与防重机制。
    fastify.get('/api/v1/admin/system-reminder-config', async (_request, reply) => {
      return reply.send({
        data: {
          schedule: {
            timeZone: '上海时区（中国标准时间）',
            scanInterval: '系统后台常驻扫描（每 15 秒轮询；短信按定点单次触发）',
            clientPollInterval: '桌面浮窗每 15 秒查询到期提醒；主界面待办每 20 秒查询，完成或延后后的状态在下一轮查询时更新；收起浮窗只记录弹窗已收起，不改变待办状态',
            table: 'order_reminders（桌面待办）；fact_hy_pz_sms_logs（陪诊短信）',
            dailyUploadTimes: ['11:30', '17:30'],
            dailyUploadDescription: '每天 11:30–12:00、17:30–18:00 两个时段内为已配置的启用员工生成提醒；每位员工每个时段仅生成一次。未主动延后的提醒错过时段后失效；员工主动延后时按延后时间再次提醒。'
          },
          rules: [
            {
              category: '大家养老',
              name: '服务订单建单成功提醒',
              trigger: '大家养老服务申请对应的 ABI 订单创建并确认成功',
              target: '已配置接收大家养老提醒的启用员工',
              content: '大家养老来单了，请尽快处理。弹窗附订单号。',
              technicalConditions: ['在首次确认 ABI 订单的事务中为接收人生成桌面提醒'],
              dedupeRule: '同一 ABI 订单每位接收人提醒一次'
            },
            {
              category: '大家养老',
              name: '状态回传异常提醒',
              trigger: '状态回传失败、自动重试用尽，或结果无法确认',
              target: 'ABI 订单客户经理。未分配或无法唯一匹配启用员工时，提醒已配置人员。',
              content: '显示 ABI 订单号、回传状态、简短原因和处理方式。',
              technicalConditions: ['发送明确失败可排查后重发。结果待确认时须先与大家养老核实该记录未入库。'],
              dedupeRule: '同一 ABI 订单的同一次状态回传异常，每位接收人提醒一次'
            },
            {
              category: '日常提醒',
              name: '通话录音与通话记录上传提醒',
              trigger: '每天 11:30–12:00、17:30–18:00 两个时段内扫描生成，每位启用员工每个时段一次',
              target: '已配置接收提醒的启用员工',
              content: '提醒内容: 请打开手机app上传通话录音和通话记录',
              technicalConditions: [
                '匹配当前上海时间处于 11:30~12:00（上午批次 1130）或 17:30~18:00（下午批次 1730）',
                '扫描员工表中已配置接收提醒且启用的员工',
                '为每位符合条件的员工写入 order_no 为 "SYSTEM" 的提醒记录'
              ],
              dedupeRule: '基于 auto:call_upload_reminder:{employeeId}:{YYYY-MM-DD}:{slot} 去重；未延后的提醒在批次时段结束后失效，员工主动延后时按延后时间再次提醒。'
            },
            {
              category: '约住院服务',
              name: '约住院排队跟进提醒',
              trigger: 'AI 或人工确认客户开始安排住院后，从该业务开始时间起每满 3 个日历日的周期日，09:00 后提醒一次；错过周期日不补建',
              target: '订单责任客户经理',
              content: '订单号: COD202609150012\n申请时间: 2026-09-14 09:30:00\n提醒内容: 客户意向的住院时间前还没有预约成功，请关注！',
              technicalConditions: [
                '步骤表匹配 step_code = "hospital_booking"，且服务类型为“全流程”或“住院”',
                '仅在 hospital_booking 已由“客户确认开始安排住院”事实置为进行中 in_progress 时触发',
                '订单未被取消（status NOT LIKE "%取消%"）且未完结（status != "已完成"）',
                '订单已关联责任客户经理 assigned_employee_id',
                '按上海本地日历日期计算；基准只取业务开始时间 started_at，不回退步骤激活、创建或订单创建时间',
                '仅在基准日后的第 3、6、9……个日历日当天，上午 09:00 后生成；错过对应日期不补建，等下一个周期日'
              ],
              dedupeRule: '同一订单复用 auto:hospital_booking:{sourceOrderNo} 一条提醒；每满 3 天进入新周期时更新并重新打开。步骤重新开始或基准时间变更时先关闭旧周期；订单不再有符合条件的约住院步骤，或订单取消、完结时自动关闭。'
            },
            {
              category: '陪诊服务',
              name: '陪诊未指派人员超时预警',
              trigger: '前置步骤完成满 1 小时，正式陪诊明细中仍无非空 PZR',
              target: '订单责任客户经理',
              content: '订单号: COD202609170038\n申请时间: 2026-09-17 10:15:00\n提醒内容: 陪诊人员没有落实，请关注！',
              technicalConditions: [
                '前置步骤状态为 completed，且步骤和服务类型匹配：registration 对应全流程/全程门诊/单次门诊/电话问诊/MDT服务；check_booking 对应全流程/检查加急；hospital_booking 对应全流程/住院；revisit 对应全流程/全程门诊',
                '订单还需存在待处理或进行中的陪诊、检查陪诊、住院陪诊或复诊陪诊步骤',
                '前置步骤完成时间 completed_at 已满 1 小时',
                '仅检查 fact_hy_pzrxx 是否存在非空 PZR；不验证人员字典，也不使用寰宇订单主表或 AI 候选字段作为已指派依据',
                '出现非空 PZR、就诊日期结束、订单取消/完成，或订单不再存在符合条件的前置步骤及待处理/进行中陪诊步骤时关闭；同类其他步骤仍有效时，取消单个步骤不一定关闭旧提醒；无就诊日期时不按固定天数失效',
                '订单关联的责任客户经理 assigned_employee_id 存在且订单未取消/未完结'
              ],
              dedupeRule: '按订单和前置步骤编码去重；提醒保留至出现非空 PZR、订单不再符合业务条件或就诊日期结束。'
            },
            {
              category: '陪诊服务',
              name: '陪诊前一天出工短信异常通知',
              trigger: '次日有正式陪诊安排的订单，前一天 11:00 短信未发送、发送失败或未找到有效手机号',
              target: '订单责任客户经理系统提醒',
              content: '订单号: ${orderNo}\n陪诊人员: ${escortName}\n服务日期: ${serviceDate}\n提醒内容: 前一天陪诊短信未成功，请及时处理！',
              technicalConditions: [
                '从 fact_hy_pzrxx 同一条最新且 PZR 非空的记录读取 PZR 和 BBQ_FW；该记录的 BBQ_FW 须匹配次日，短信批次不从寰宇订单主表或 AI 候选回退服务日期',
                '每天上海时间 11:00 执行一次批次；仅在短信总通道和“前一天通知”模板已启用时发送。通道或模板未启用时静默跳过，不写发送失败流水',
                '使用正式陪诊明细 fact_hy_pzrxx.PZR 的人员 ID 或姓名，在远端陪诊人员字典中按 ID 或姓名唯一精确匹配后取得手机号；不使用 AI 候选姓名或手机号',
                '错过时点、阿里云接口返回失败、未检索到 11 位有效手机号或发送结果未知时，生成系统提醒；不向客户经理发送短信，也不补发短信',
                '发送请求 30 秒超时；任务中断且占用状态超过 5 分钟时核对流水：已成功则结束占用，失败或结果未知时按异常短信规则通知客户经理'
              ],
              dedupeRule: '同一订单、异常类型、陪诊明细和发送日仅生成一次系统提醒。'
            },
            {
              category: '陪诊服务',
              name: '陪诊前一天出工未反馈通知',
              trigger: '次日就诊的陪诊订单，前一天 11:00 已成功发出短信，截至 13:00 仍未收到出工反馈',
              target: '订单责任客户经理系统提醒',
              content: '订单号: ${orderNo}\n客户${customerName}将于${serviceDate}在${hospitalName}就诊，陪诊人${escortName}（${escortPhone}）尚未反馈出工确认，请及时联系。',
              technicalConditions: [
                '订单为有效状态、已关联责任客户经理、服务类型在陪诊反馈范围内且存在待处理/进行中陪诊步骤；从 fact_hy_pzrxx 同一条最新且 PZR 非空的记录读取 PZR 和 BBQ_FW，日期匹配次日',
                '最新正式陪诊明细中的 PZR 非空；代码未校验人员字典',
                '【强前置门禁】：流水表 fact_hy_pz_sms_logs 中今日必须有该订单、当前陪诊人和服务日期的 pre_day 成功发送记录；未发送或发送失败不检查未反馈',
                '当前时间到达 13:00（hours >= 13）',
                '只取本地 fact_hy_pzfk 中当天零点后、当前陪诊人及服务日期的 pre_day 反馈；无反馈时生成系统提醒'
              ],
              dedupeRule: '同一订单、陪诊明细和发送日仅生成一次系统提醒。'
            },
            {
              category: '陪诊服务',
              name: '陪诊前一天拒绝出工通知',
              trigger: '次日就诊的陪诊订单，陪诊员在反馈中明确回复【无法出工】',
              target: '订单责任客户经理系统提醒',
              content: '订单号: ${orderNo}\n客户${customerName}将于${serviceDate}在${hospitalName}就诊，陪诊人${escortName}（${escortPhone}）反馈无法出工，请及时处理。',
              technicalConditions: [
                '订单处于有效状态、关联责任客户经理、服务类型在陪诊反馈范围内并存在有效陪诊步骤；从 fact_hy_pzrxx 同一条最新且 PZR 非空的记录读取 PZR 和 BBQ_FW，日期匹配次日',
                'fact_hy_pzfk 中当天、当前陪诊人及服务日期的 pre_day 反馈 will_attend = false',
                '反馈接口要求提交人员、正式服务日期和当前批次日期一致；符合上述条件时保存后立即生成系统提醒，定时扫描也会补齐遗漏事件'
              ],
              dedupeRule: '同一订单、陪诊明细和反馈日期仅生成一次系统提醒。'
            },
            {
              category: '陪诊服务',
              name: '陪诊当天出工短信异常通知',
              trigger: '当日有正式陪诊安排的订单，07:00 短信未发送、发送失败或未找到有效手机号',
              target: '订单责任客户经理短信',
              content: '客户经理异常提醒短信：订单号 ${orderNo}，客户 ${customerName}，就诊医院 ${hospitalName}，服务日期 ${serviceDate}，陪诊人员 ${escortName}，陪诊联系电话 ${escortContact}，当前异常：${alertType}',
              technicalConditions: [
                '从 fact_hy_pzrxx 同一条最新且 PZR 非空的记录读取 PZR 和 BBQ_FW；该记录的 BBQ_FW 须匹配当日，短信批次不从寰宇订单主表或 AI 候选回退服务日期',
                '使用正式陪诊明细 fact_hy_pzrxx.PZR 的人员 ID 或姓名，在远端陪诊人员字典中按 ID 或姓名唯一精确匹配后取得手机号；不使用 AI 候选姓名或手机号',
                '每天上海时间 07:00 执行一次批次；仅在短信总通道和“当日通知”模板已启用时发送。通道或模板未启用时静默跳过，不写发送失败流水',
                '错过时点、阿里云接口返回失败、未检索到 11 位有效手机号或发送结果未知时，若“客户经理异常提醒”模板已启用，则短信通知客户经理；不生成桌面待办，也不补发短信',
                '发送请求 30 秒超时；任务中断且占用状态超过 5 分钟时核对流水：已成功则结束占用，失败或结果未知时按异常短信规则通知客户经理'
              ],
              dedupeRule: '同一订单、异常类型、陪诊明细和发送日仅发送一次客户经理短信。'
            },
            {
              category: '陪诊服务',
              name: '陪诊当天出工未反馈通知',
              trigger: '今日就诊的陪诊订单，当天 07:00 已成功发出短信，截至 07:20 仍未收到出工打卡反馈',
              target: '订单责任客户经理短信',
              content: '客户经理异常提醒短信：订单号 ${orderNo}，客户 ${customerName}，就诊医院 ${hospitalName}，服务日期 ${serviceDate}，陪诊人员 ${escortName}，陪诊联系电话 ${escortContact}，当前异常：陪诊人员未反馈',
              technicalConditions: [
                '订单为有效状态、已关联责任客户经理、服务类型在陪诊反馈范围内且存在待处理/进行中陪诊步骤；从 fact_hy_pzrxx 同一条最新且 PZR 非空的记录读取 PZR 和 BBQ_FW，日期匹配当日',
                '最新正式陪诊明细中的 PZR 非空；代码未校验人员字典',
                '【强前置门禁】：流水表 fact_hy_pz_sms_logs 中今日必须有该订单、当前陪诊人和服务日期的 same_day 成功发送记录；未发送或发送失败不检查未反馈',
                '当前时间到达 07:20（hours === 7 && minutes >= 20 或 hours > 7）',
                '只取 fact_hy_pzfk 中当天零点后、当前陪诊人及服务日期的 same_day 反馈；无反馈时，若“客户经理异常提醒”模板已启用，则短信通知客户经理'
              ],
              dedupeRule: '同一订单、陪诊明细和发送日仅发送一次客户经理短信。'
            },
            {
              category: '陪诊服务',
              name: '陪诊当天拒绝出工通知',
              trigger: '今日就诊的陪诊订单，陪诊员当天反馈【无法出工】',
              target: '订单责任客户经理短信',
              content: '客户经理异常提醒短信：订单号 ${orderNo}，客户 ${customerName}，就诊医院 ${hospitalName}，服务日期 ${serviceDate}，陪诊人员 ${escortName}，陪诊联系电话 ${escortContact}，当前异常：陪诊人员反馈无法出工',
              technicalConditions: [
                '订单处于有效状态、关联责任客户经理、服务类型在陪诊反馈范围内并存在有效陪诊步骤；从 fact_hy_pzrxx 同一条最新且 PZR 非空的记录读取 PZR 和 BBQ_FW，日期匹配当日',
                '当天反馈表 fact_hy_pzfk 收到当日打卡拒单（feedback_type = "same_day" 且 will_attend = false）',
                '反馈接口要求提交人员、正式服务日期和当前批次日期一致；符合上述条件时保存后立即发送客户经理短信，定时扫描也会补齐遗漏事件；通知依赖“客户经理异常提醒”模板，模板未启用时静默跳过'
              ],
              dedupeRule: '同一订单、陪诊明细和反馈日期仅发送一次客户经理短信。'
            },
            {
              category: '住院陪护',
              name: '确认护工开始时间提醒',
              trigger: '客户已入院且明确要求护工服务后，如仍未确认护工开始时间，从两项事实中较晚时间起每满 2 个日历日的周期日提醒；错过周期日不补建',
              target: '订单责任客户经理',
              content: '订单号: COD202609150041\n申请时间: 2026-09-15 08:50:00\n提醒内容: 护工开始时间尚未确定，请跟进确认！',
              technicalConditions: [
                '服务类型为住院护工协助，护工步骤已由客户要求护工事实置为进行中，订单处于未取消/未完结状态且已关联责任客户经理',
                '本地证据中同时存在 admittedAt 与 careRequestedAt，且尚无 careWorkerStartedAt',
                '基准取实际入院与客户要求护工两项事实中较晚的时间；仅在第 2、4、6……个日历日当天触发，错过周期日不补建',
                '当前时间达到上午 09:00 后触发'
              ],
              dedupeRule: '同一订单复用 auto:care_start_unassigned:{sourceOrderNo} 一条提醒；每满 2 天进入新周期时更新并重新打开。护工实际开始、步骤结束、订单取消或完结时自动关闭。'
            },
            {
              category: '住院陪护',
              name: '住院陪护结束前 2 工作日提醒',
              trigger: '按已维护的工作日日历，从护工服务结束日倒推 2 个工作日，当天 09:00 后提醒',
              target: '订单责任客户经理',
              content: '订单号: COD202609100019\n申请时间: 2026-09-10 15:20:00\n提醒内容: 护工服务结束日期临近，请确认客户后续安排！',
              technicalConditions: [
                '仅扫描住院护工协助、护工步骤进行中、订单未取消/未完结且已关联责任客户经理的订单；护工结束日期取本地 hospital_care.planned_at；无法解析时关闭旧提醒',
                '调用工作日日历算法 subtractWorkdays(care_end_date, 2)，扣除当前已维护的法定节假日与调休周末；后台每年 12 月 1 日至 31 日检查下一年度安排，已发布则同步并停止当年检查；未发布或异常时次日重试，12 月 31 日为当年最后一次检查',
                '当前日期等于该目标工作日且时间达到上午 09:00；错过该日不补建'
              ],
              dedupeRule: '按订单和服务结束日期去重；日期变更、清空、无法解析、服务日已过、步骤结束或订单取消/完结时关闭旧提醒。目标提前 2 个工作日仅生成一次。'
            }
          ],
          clientNotification: {
            display: '电脑主屏幕右下角独立置顶悬浮弹窗（始终置顶显示）',
            validity: '关闭浮窗会记录当前提醒及周期版本已收起；新提醒、周期提醒进入新周期或延后时间到达且提醒仍有效时再次弹出。已收起的旧提醒不随列表变化或客户端重启重复弹出，仍可在待办中查看。一次关闭最多登记 500 条。',
            actions: [
              { name: '点击单号 / 一键复制', detail: '点击单号会打开客户端工作台并填入单号搜索；点击复制图标可复制单号。' },
              { name: '延迟 10 分钟', detail: '点击后提醒时间后移 10 分钟；到时若该提醒仍符合业务条件，再次弹窗。' },
              { name: '标记已完成', detail: '将该条提醒标记为已完成并从待办中移除；一次性提醒不再重建，周期提醒仅在条件仍未解决且进入下一周期时重新提醒。' }
            ]
          },
          storage: {
            table: 'order_reminders',
            fields: 'id, order_no, huanyu_order_no, employee_id, type, content, remind_time, status, notification_generation, extra_data, created_at, updated_at；浮窗收起记录另存 order_reminder_popup_dismissals'
          }
        }
      })
    })

    // 服务步骤配置：订单新建时从已发布配置生成实例，配置的后续编辑不会改写历史订单实例。
    fastify.get('/api/v1/admin/workflow-templates', async (_request, reply) => {
      const templates = await prisma.$queryRaw<Array<{ id: bigint; code: string; version: number; name: string; service_type: string; description: string | null; status: string }>>`
        SELECT id, code, version, name, service_type, description, status
        FROM b_order_workflow_templates
        ORDER BY service_type ASC, version DESC
      `
      const steps = await prisma.$queryRaw<Array<{ id: bigint; template_id: bigint; code: string; name: string; parent_code: string | null; step_kind: string; sort_order: number; is_required: boolean; is_repeatable: boolean; activation_mode: string; trigger_event_code: string | null; status: string }>>`
        SELECT id, template_id, code, name, parent_code, step_kind, sort_order, is_required,
               is_repeatable, activation_mode, trigger_event_code, status
        FROM b_order_workflow_step_configs
        ORDER BY template_id, sort_order, id
      `
      return reply.send({ data: templates.map((template) => ({
        id: Number(template.id), code: template.code, version: template.version, name: template.name,
        serviceType: template.service_type, description: template.description, status: template.status,
        steps: steps.filter((step) => step.template_id === template.id).map((step) => ({
          id: Number(step.id), code: step.code, name: step.name, parentCode: step.parent_code,
          kind: step.step_kind, sortOrder: step.sort_order, required: step.is_required,
          repeatable: step.is_repeatable, activationMode: step.activation_mode,
          triggerEventCode: step.trigger_event_code, status: step.status
        }))
      })) })
    })

    fastify.put<{ Params: { id: string } }>('/api/v1/admin/workflow-templates/:id', async (request, reply) => {
      const templateId = Number(request.params.id)
      if (!Number.isInteger(templateId) || templateId <= 0) return reply.status(400).send({ error: '配置 ID 无效' })
      const body = (request.body ?? {}) as { name?: unknown; description?: unknown; steps?: unknown }
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      const rawSteps = Array.isArray(body.steps) ? body.steps : null
      if (!name || !rawSteps?.length) return reply.status(400).send({ error: '配置名称和至少一个步骤不能为空' })
      const steps = rawSteps.map((raw, index) => {
        const step = (raw ?? {}) as Record<string, unknown>
        return {
          code: typeof step.code === 'string' ? step.code.trim() : '', name: typeof step.name === 'string' ? step.name.trim() : '',
          parentCode: typeof step.parentCode === 'string' && step.parentCode.trim() ? step.parentCode.trim() : null,
          kind: step.kind === 'package' ? 'package' : 'step', sortOrder: Number.isInteger(step.sortOrder) ? Number(step.sortOrder) : (index + 1) * 10,
          required: step.required !== false, repeatable: step.repeatable === true,
          activationMode: step.activationMode === 'event' ? 'event' : 'initial',
          triggerEventCode: typeof step.triggerEventCode === 'string' && step.triggerEventCode.trim() ? step.triggerEventCode.trim() : null,
          status: step.status === 'hidden' || step.status === 'retired' ? step.status : 'active'
        }
      })
      const codes = new Set<string>()
      for (const step of steps) {
        if (!/^[a-z][a-z0-9_]{1,79}$/.test(step.code) || !step.name) return reply.status(400).send({ error: '步骤编码须为小写英文、数字或下划线，且名称不能为空' })
        if (codes.has(step.code)) return reply.status(400).send({ error: `步骤编码重复：${step.code}` })
        if (step.activationMode === 'event' && !step.triggerEventCode) return reply.status(400).send({ error: `事件触发步骤“${step.name}”缺少触发事件` })
        codes.add(step.code)
      }
      for (const step of steps) if (step.parentCode && !codes.has(step.parentCode)) return reply.status(400).send({ error: `步骤“${step.name}”的父步骤不存在` })
      const description = typeof body.description === 'string' ? body.description.trim() || null : null
      try {
        await prisma.$transaction(async (tx) => {
          const changed = await tx.$executeRaw`UPDATE b_order_workflow_templates SET name = ${name}, description = ${description}, updated_at = now() WHERE id = ${templateId} AND status = 'active'`
          if (changed === 0) throw new Error('未找到已发布的步骤配置')
          await tx.$executeRaw`DELETE FROM b_order_workflow_step_configs WHERE template_id = ${templateId}`
          for (const step of steps) await tx.$executeRaw`
            INSERT INTO b_order_workflow_step_configs (template_id, code, name, parent_code, step_kind, sort_order, is_required, is_repeatable, activation_mode, trigger_event_code, status)
            VALUES (${templateId}, ${step.code}, ${step.name}, ${step.parentCode}, ${step.kind}, ${step.sortOrder}, ${step.required}, ${step.repeatable}, ${step.activationMode}, ${step.triggerEventCode}, ${step.status})
          `
        })
        return reply.send({ data: { ok: true } })
      } catch (error) {
        return reply.status(400).send({ error: error instanceof Error ? error.message : '保存步骤配置失败' })
      }
    })

    // ───── 2. 仪表盘 ─────

    // 2.1 顶部指标卡片 + 当日统计
    fastify.get('/api/v1/admin/dashboard/summary', async (_request, reply) => {
      try {
        const today = startOfToday()

        const [
          ordersTodayRaw,
          materialsToday,
          callsToday,
          callsTodayDone,
          totalEmployees,
          messagesToday,
          unmatchedPending
        ] = await Promise.all([
          // 今日新增订单（按 poolType 分挂号/绿通，poolType 在 rawJson 里）
          prisma.order.findMany({
            where: { createdAt: { gte: today } },
            select: { rawJson: true }
          }),
          prisma.material.groupBy({
            by: ['type'],
            where: { createdAt: { gte: today } },
            _count: { _all: true }
          }),
          prisma.call.count({ where: { startedAt: { gte: today } } }),
          prisma.call.count({ where: { startedAt: { gte: today }, asrStatus: 'done' } }),
          prisma.employee.count(),
          // 今日采集到的结构化聊天消息（按 capturedAt 口径），按 self/other 分
          prisma.message.groupBy({
            by: ['senderType'],
            where: { capturedAt: { gte: today } },
            _count: { _all: true }
          }),
          // 待确认订单号（采到了订单号但关联不上，跨员工 pending 总数）
          prisma.unmatchedOrderRef.count({ where: { status: 'pending' } })
        ])

        // 订单按 poolType 归类
        let orderRegister = 0
        let orderGeneral = 0
        for (const o of ordersTodayRaw) {
          const pool = (o.rawJson as any)?.poolType
          if (pool === 'register') orderRegister++
          else orderGeneral++
        }

        // 素材按 type 归类
        const materialByType: Record<string, number> = { text: 0, image: 0 }
        for (const row of materialsToday) {
          materialByType[row.type] = row._count._all
        }

        // 今日消息按发送方归类（self=坐席自己发 / other=客户 / system=系统提示）
        let msgSelf = 0
        let msgOther = 0
        let msgTotal = 0
        for (const row of messagesToday) {
          const n = row._count._all
          msgTotal += n
          if (row.senderType === 'self') msgSelf += n
          else if (row.senderType === 'other') msgOther += n
        }

        // 在线员工：Chrome 插件 WS 活跃 或 Tray REST 心跳活跃（取并集）
        const onlineIds = new Set<number>()
        for (const [eid, info] of presenceMap.entries()) {
          if (presenceIsFresh(info.lastSeenAt)) onlineIds.add(eid)
        }
        for (const eid of trayRestSeenMap.keys()) {
          if (trayInfo(eid).online) onlineIds.add(eid)
        }
        const onlineEmployees = onlineIds.size

        return reply.send({
          data: {
            orders: {
              total: orderRegister + orderGeneral,
              register: orderRegister,
              general: orderGeneral
            },
            materials: {
              total: (materialByType.text || 0) + (materialByType.image || 0),
              text: materialByType.text || 0,
              image: materialByType.image || 0
            },
            calls: {
              total: callsToday,
              done: callsTodayDone,
              doneRate: callsToday ? Math.round((callsTodayDone / callsToday) * 100) : 0
            },
            employees: {
              online: onlineEmployees,
              total: totalEmployees
            },
            messages: {
              total: msgTotal,
              self: msgSelf,
              other: msgOther
            },
            unmatchedPending
          }
        })
      } catch (err: any) {
        rootFastify.log.error('admin summary 失败:', err)
        return reply.status(500).send({ error: '仪表盘统计失败: ' + err.message })
      }
    })

    // 2.2 近 N 天时序（每日素材量分 type + 每日订单量）
    fastify.get('/api/v1/admin/dashboard/timeseries', async (request, reply) => {
      try {
        const days = Math.min(Math.max(parseInt((request.query as any)?.days ?? '7', 10) || 7, 1), 30)
        const since = startOfShanghaiDay(new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000))

        const [materials, orders] = await Promise.all([
          prisma.material.findMany({
            where: { createdAt: { gte: since } },
            select: { type: true, createdAt: true }
          }),
          prisma.order.findMany({
            where: { createdAt: { gte: since } },
            select: { createdAt: true, rawJson: true }
          })
        ])

        // 预生成 days 个桶
        const buckets: Record<string, { date: string; text: number; image: number; orders: number }> = {}
        const dayKeys: string[] = []
        for (let i = 0; i < days; i++) {
          const key = shanghaiDateKey(new Date(since.getTime() + i * 24 * 60 * 60 * 1000))
          dayKeys.push(key)
          buckets[key] = { date: key, text: 0, image: 0, orders: 0 }
        }
        const keyOf = shanghaiDateKey

        for (const m of materials) {
          const b = buckets[keyOf(m.createdAt)]
          if (!b) continue
          if (m.type === 'image') b.image++
          else b.text++
        }
        for (const o of orders) {
          const b = buckets[keyOf(o.createdAt)]
          if (b) b.orders++
        }

        return reply.send({ data: dayKeys.map((k) => buckets[k]) })
      } catch (err: any) {
        rootFastify.log.error('admin timeseries 失败:', err)
        return reply.status(500).send({ error: '时序统计失败: ' + err.message })
      }
    })

    // 2.3 当前告警
    fastify.get('/api/v1/admin/dashboard/alerts', async (_request, reply) => {
      try {
        const employees = await prisma.employee.findMany({
          select: { id: true, name: true, token: true }
        })
        const nameOf = new Map(employees.map((e) => [e.id, e.name]))

        const alerts: Array<{
          level: 'red' | 'yellow'
          kind: string
          message: string
          employeeId?: number
        }> = []

        // 红：泰康 token 失效（presenceMap.tokenOk === false）
        for (const [empId, info] of presenceMap.entries()) {
          if (info.tokenOk === false) {
            alerts.push({
              level: 'red',
              kind: 'token_invalid',
              message: `员工「${nameOf.get(empId) ?? empId}」泰康 token 失效${info.tokenReason ? '：' + info.tokenReason : ''}`,
              employeeId: empId
            })
          }
        }

        // 静默告警：按"消息 + 素材"两类各取最近一次采集时间，合成"最近活跃时间"。
        // 区分两种性质：
        //   · 在线但近 ONLINE_STALE 分钟无任何新采集 → 红（采集疑似卡住，比离线更可疑）
        //   · 离线且 ≥ OFFLINE_SILENCE 小时无新采集 → 黄（员工多半下班/离线，提醒即可）
        const ONLINE_STALE_MIN = 30
        const OFFLINE_SILENCE_HOURS = 6
        const onlineStaleSince = new Date(Date.now() - ONLINE_STALE_MIN * 60_000)
        const offlineSilenceSince = new Date(Date.now() - OFFLINE_SILENCE_HOURS * 3600_000)

        const [lastMaterialByEmp, lastMessageByEmp] = await Promise.all([
          prisma.material.groupBy({ by: ['employeeId'], _max: { createdAt: true } }),
          prisma.message.groupBy({ by: ['employeeId'], _max: { capturedAt: true } })
        ])
        // 合成每员工最近活跃时间（消息/素材取较新者）
        const lastActiveByEmp = new Map<number, Date>()
        const noteLatest = (eid: number, d: Date | null | undefined): void => {
          if (!d) return
          const cur = lastActiveByEmp.get(eid)
          if (!cur || d > cur) lastActiveByEmp.set(eid, d)
        }
        for (const r of lastMaterialByEmp) noteLatest(r.employeeId, r._max.createdAt)
        for (const r of lastMessageByEmp) noteLatest(r.employeeId, r._max.capturedAt)

        for (const [eid, last] of lastActiveByEmp.entries()) {
          const online = employeeIsOnline(eid)
          const name = nameOf.get(eid) ?? eid
          if (online && last < onlineStaleSince) {
            alerts.push({
              level: 'red',
              kind: 'online_stale',
              message: `员工「${name}」在线但近 ${ONLINE_STALE_MIN} 分钟无任何新采集（疑似采集卡住）`,
              employeeId: eid
            })
          } else if (!online && last < offlineSilenceSince) {
            const hours = Math.floor((Date.now() - last.getTime()) / 3600_000)
            alerts.push({
              level: 'yellow',
              kind: 'offline_silence',
              message: `员工「${name}」已离线，约 ${hours} 小时无新采集`,
              employeeId: eid
            })
          }
        }

        // 黄：待确认订单号（采到订单号但关联不上，需人工/客户确认绑定）
        const unmatchedPending = await prisma.unmatchedOrderRef.count({ where: { status: 'pending' } })
        if (unmatchedPending > 0) {
          alerts.push({
            level: 'yellow',
            kind: 'unmatched_refs',
            message: `有 ${unmatchedPending} 条订单号待确认（判为客户会话但未关联到订单）`
          })
        }

        // 黄：asrStatus=failed 的通话数
        const asrFailed = await prisma.call.count({ where: { asrStatus: 'failed' } })
        if (asrFailed > 0) {
          alerts.push({
            level: 'yellow',
            kind: 'asr_failed',
            message: `有 ${asrFailed} 条通话转写失败（asrStatus=failed）`
          })
        }

        return reply.send({ data: alerts })
      } catch (err: any) {
        rootFastify.log.error('admin alerts 失败:', err)
        return reply.status(500).send({ error: '告警查询失败: ' + err.message })
      }
    })

    // ───── 3. 员工 ─────

    // 3.1 员工列表 + 统计
    fastify.get('/api/v1/admin/employees', async (_request, reply) => {
      try {
        const weekAgo = new Date(Date.now() - 7 * 24 * 3600_000)

        const employees = await prisma.employee.findMany({
          select: { id: true, name: true, token: true, phone: true },
          orderBy: { id: 'asc' }
        })

        // 聚合各类计数（一次性 groupBy，避免 N+1）
        const [orderCounts, weekOrderCounts, materialCounts, lastMaterial, callCounts, callDone, callFailed] =
          await Promise.all([
            prisma.order.groupBy({ by: ['assignedEmployeeId'], _count: { _all: true } }),
            prisma.order.groupBy({
              by: ['assignedEmployeeId'],
              where: { createdAt: { gte: weekAgo } },
              _count: { _all: true }
            }),
            prisma.material.groupBy({ by: ['employeeId', 'type'], _count: { _all: true } }),
            prisma.material.groupBy({ by: ['employeeId'], _max: { createdAt: true } }),
            prisma.call.groupBy({ by: ['employeeId'], _count: { _all: true } }),
            prisma.call.groupBy({
              by: ['employeeId'],
              where: { asrStatus: 'done' },
              _count: { _all: true }
            }),
            prisma.call.groupBy({
              by: ['employeeId'],
              where: { asrStatus: 'failed' },
              _count: { _all: true }
            })
          ])

        const orderMap = new Map(orderCounts.map((r) => [r.assignedEmployeeId, r._count._all]))
        const weekOrderMap = new Map(weekOrderCounts.map((r) => [r.assignedEmployeeId, r._count._all]))
        const lastMaterialMap = new Map(lastMaterial.map((r) => [r.employeeId, r._max.createdAt]))
        const callMap = new Map(callCounts.map((r) => [r.employeeId, r._count._all]))
        const callDoneMap = new Map(callDone.map((r) => [r.employeeId, r._count._all]))
        const callFailedMap = new Map(callFailed.map((r) => [r.employeeId, r._count._all]))
        const matTextMap = new Map<number, number>()
        const matImageMap = new Map<number, number>()
        for (const r of materialCounts) {
          if (r.type === 'image') matImageMap.set(r.employeeId, r._count._all)
          else matTextMap.set(r.employeeId, (matTextMap.get(r.employeeId) ?? 0) + r._count._all)
        }

        const data = employees.map((e) => {
          const info = presenceMap.get(e.id)
          const conn = activeConnections.get(e.id)
          const tray = trayInfo(e.id)
          return {
            id: e.id,
            name: e.name,
            token: e.token,
            phone: e.phone,
            online: employeeIsOnline(e.id),
            // ext = Chrome 插件 WS；tray = 桌面端 REST 心跳（无 WS，靠 /me/presence 轮询）
            clients: { ext: !!conn?.ext, tray: tray.online },
            lastSeenAt: info ? new Date(info.lastSeenAt).toISOString() : null,
            tokenOk: info?.tokenOk ?? null,
            tokenLastCheckAt: info?.tokenLastCheckAt ? new Date(info.tokenLastCheckAt).toISOString() : null,
            orderCount: orderMap.get(e.id) ?? 0,
            weekOrderCount: weekOrderMap.get(e.id) ?? 0,
            materialText: matTextMap.get(e.id) ?? 0,
            materialImage: matImageMap.get(e.id) ?? 0,
            lastMaterialAt: iso(lastMaterialMap.get(e.id) ?? null),
            callCount: callMap.get(e.id) ?? 0,
            callDone: callDoneMap.get(e.id) ?? 0,
            callFailed: callFailedMap.get(e.id) ?? 0
          }
        })

        return reply.send({ data })
      } catch (err: any) {
        rootFastify.log.error('admin employees 失败:', err)
        return reply.status(500).send({ error: '员工列表查询失败: ' + err.message })
      }
    })

    // presigned URL 助手（1h 过期，对外用 public 客户端）
    const presign = (bucket: string, key: string): Promise<string> =>
      minioPublicClient.presignedGetObject(bucket, key, 60 * 60)

    // ───── 采集诊断图片 ─────
    fastify.get('/api/v1/admin/capture-diagnostic-images', async (_request, reply) => {
      try {
        const objects = await new Promise<any[]>((resolve, reject) => {
          const rows: any[] = []
          const stream = minioClient.listObjectsV2('capture-diagnostics', 'capture-diagnostics/', true)
          stream.on('data', (object) => rows.push(object))
          stream.on('end', () => resolve(rows))
          stream.on('error', reject)
        })
        const data = await Promise.all(objects.map(async (object) => {
          const key = String(object.name ?? '')
          const match = key.match(/^capture-diagnostics\/emp-(\d+)__app-(.+?)__at-(\d{17})__channel-([^_]+)__conv-(.+?)__[^/]+\.(png|jpg|jpeg|bmp|webp)$/i)
          if (!match) return null
          const capturedAt = parseDiagnosticTimestamp(match[3])
          return {
            objectKey: key,
            employee: { id: Number(match[1]), name: String(match[1]) },
            applicationNo: decodeURIComponent(match[2]),
            channel: match[4],
            conversationName: decodeURIComponent(match[5]),
            capturedAt: capturedAt.toISOString(),
            createdAt: object.lastModified instanceof Date ? object.lastModified.toISOString() : new Date(object.lastModified).toISOString(),
            byteSize: Number(object.size ?? 0),
            imageUrl: await presign('capture-diagnostics', key).catch(() => null)
          }
        }))
        data.sort((a, b) => (a && b ? b.capturedAt.localeCompare(a.capturedAt) : a ? -1 : 1))
        return reply.send({ data: data.filter(Boolean) })
      } catch (err: any) {
        rootFastify.log.error('admin capture diagnostic images 失败:', err)
        return reply.status(500).send({ error: '诊断图片查询失败: ' + err.message })
      }
    })

    fastify.delete<{ Params: { '*': string } }>('/api/v1/admin/capture-diagnostic-images/*', async (request, reply) => {
      const key = request.params['*']
      if (!key.startsWith('capture-diagnostics/')) return reply.status(400).send({ error: '图片路径非法' })
      try {
        await minioClient.removeObject('capture-diagnostics', key)
        return reply.send({ data: { ok: true } })
      } catch (err: any) {
        rootFastify.log.error('admin capture diagnostic image 删除失败:', err)
        return reply.status(500).send({ error: '诊断图片删除失败: ' + err.message })
      }
    })

    function parseDiagnosticTimestamp(value: string): Date {
      const year = Number(value.slice(0, 4))
      const month = Number(value.slice(4, 6))
      const day = Number(value.slice(6, 8))
      const hour = Number(value.slice(8, 10))
      const minute = Number(value.slice(10, 12))
      const second = Number(value.slice(12, 14))
      const millis = Number(value.slice(14, 17))
      const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis))
      if (Number.isNaN(date.getTime())) throw new Error('诊断图片文件名时间非法')
      return date
    }

    // 把一条 material 序列化给前端：文本截断 300 字，图片附 presigned URL。
    const serializeMaterial = async (m: {
      id: number
      orderId: number
      employeeId: number
      type: string
      textContent: string | null
      minioBucket: string | null
      minioKey: string | null
      mimeType: string | null
      byteSize: number | null
      createdAt: Date
    }): Promise<any> => {
      const isImage = m.type === 'image'
      let imageUrl: string | null = null
      if (isImage && m.minioBucket && m.minioKey) {
        imageUrl = await presign(m.minioBucket, m.minioKey).catch(() => null)
      }
      const full = m.textContent ?? ''
      return {
        id: m.id,
        orderId: m.orderId,
        employeeId: m.employeeId,
        type: m.type,
        textPreview: isImage ? null : full.slice(0, 300),
        textTruncated: !isImage && full.length > 300,
        imageUrl,
        mimeType: m.mimeType,
        byteSize: m.byteSize,
        createdAt: m.createdAt.toISOString()
      }
    }

    // ───── 3.2 员工详情卡片 ─────
    fastify.get('/api/v1/admin/employees/:id', async (request, reply) => {
      try {
        const id = parseInt((request.params as any).id, 10)
        if (!Number.isFinite(id)) return reply.status(400).send({ error: 'id 非法' })

        const emp = await prisma.employee.findUnique({
          where: { id },
          select: { id: true, name: true, token: true, phone: true }
        })
        if (!emp) return reply.status(404).send({ error: '员工不存在' })

        const [orderCount, materialAgg, callAgg, lastMaterial] = await Promise.all([
          prisma.order.count({ where: { assignedEmployeeId: id } }),
          prisma.material.groupBy({ by: ['type'], where: { employeeId: id }, _count: { _all: true } }),
          prisma.call.groupBy({ by: ['asrStatus'], where: { employeeId: id }, _count: { _all: true } }),
          prisma.material.findFirst({
            where: { employeeId: id },
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true }
          })
        ])

        const materialByType: Record<string, number> = { text: 0, image: 0 }
        for (const r of materialAgg) materialByType[r.type] = r._count._all
        const callByStatus: Record<string, number> = {}
        let callTotal = 0
        for (const r of callAgg) {
          callByStatus[r.asrStatus] = r._count._all
          callTotal += r._count._all
        }

        const info = presenceMap.get(id)
        const conn = activeConnections.get(id)
        const tray = trayInfo(id)

        return reply.send({
          data: {
            id: emp.id,
            name: emp.name,
            token: emp.token,
            phone: emp.phone,
            presence: {
              online: employeeIsOnline(id),
              extConnected: !!conn?.ext,
              trayConnected: tray.online,
              trayLastSeenAt: tray.lastSeenAt,
              taikangTabOpen: info?.taikangTabOpen ?? false,
              lastSeenAt: info ? new Date(info.lastSeenAt).toISOString() : null,
              tokenOk: info?.tokenOk ?? null,
              tokenReason: info?.tokenReason ?? null,
              tokenLastCheckAt: info?.tokenLastCheckAt ? new Date(info.tokenLastCheckAt).toISOString() : null
            },
            stats: {
              orderCount,
              materialText: materialByType.text || 0,
              materialImage: materialByType.image || 0,
              lastMaterialAt: iso(lastMaterial?.createdAt ?? null),
              callTotal,
              callByStatus
            }
          }
        })
      } catch (err: any) {
        rootFastify.log.error('admin employee detail 失败:', err)
        return reply.status(500).send({ error: '员工详情查询失败: ' + err.message })
      }
    })

    // ───── 3.3 员工名下订单 ─────
    fastify.get('/api/v1/admin/employees/:id/orders', async (request, reply) => {
      try {
        const id = parseInt((request.params as any).id, 10)
        if (!Number.isFinite(id)) return reply.status(400).send({ error: 'id 非法' })
        const search = ((request.query as any)?.search ?? '').trim()

        const where: any = { assignedEmployeeId: id }
        if (search) {
          where.OR = [
            { sourceOrderNo: { contains: search } },
            { customerName: { contains: search } },
            { customerPhone: { contains: search } },
            { hospital: { contains: search } }
          ]
        }

        const orders = await prisma.order.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            sourceOrderNo: true,
            customerName: true,
            customerPhone: true,
            hospital: true,
            status: true,
            detailFetchedAt: true,
            createdAt: true,
            rawJson: true,
            _count: { select: { attachments: true, materials: true, calls: true } },
            materials: { select: { createdAt: true }, orderBy: { createdAt: 'desc' }, take: 1 }
          }
        })

        const data = orders
          .map((o) => ({
            id: o.id,
            sourceOrderNo: o.sourceOrderNo,
            customerName: o.customerName,
            customerPhone: o.customerPhone,
            hospital: o.hospital,
            status: o.status,
            poolType: (o.rawJson as any)?.poolType ?? null,
            detailFetchedAt: iso(o.detailFetchedAt),
            attachmentCount: o._count.attachments,
            materialCount: o._count.materials,
            callCount: o._count.calls,
            lastMaterialAt: iso(o.materials[0]?.createdAt ?? null),
            createdAt: o.createdAt.toISOString()
          }))
          // 默认按 lastMaterialAt 倒序（无素材的沉底，用 createdAt 兜底）
          .sort((a, b) => {
            const ta = a.lastMaterialAt ?? a.createdAt
            const tb = b.lastMaterialAt ?? b.createdAt
            return tb.localeCompare(ta)
          })

        return reply.send({ data })
      } catch (err: any) {
        rootFastify.log.error('admin employee orders 失败:', err)
        return reply.status(500).send({ error: '员工订单查询失败: ' + err.message })
      }
    })

    // ───── 3.4 员工素材流水（游标分页）─────
    fastify.get('/api/v1/admin/employees/:id/materials', async (request, reply) => {
      try {
        const id = parseInt((request.params as any).id, 10)
        if (!Number.isFinite(id)) return reply.status(400).send({ error: 'id 非法' })
        const cursor = decodeCursor((request.query as any)?.cursor)

        const rows = await prisma.material.findMany({
          where: { AND: [{ employeeId: id }, keysetWhere('createdAt', cursor)] },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: PAGE_SIZE + 1,
          include: { order: { select: { id: true, sourceOrderNo: true, customerName: true } } }
        })

        const hasMore = rows.length > PAGE_SIZE
        const page = rows.slice(0, PAGE_SIZE)
        const items = await Promise.all(
          page.map(async (m) => ({
            ...(await serializeMaterial(m)),
            order: m.order
          }))
        )
        const last = page[page.length - 1]
        return reply.send({
          data: { items, nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null }
        })
      } catch (err: any) {
        rootFastify.log.error('admin employee materials 失败:', err)
        return reply.status(500).send({ error: '员工素材查询失败: ' + err.message })
      }
    })

    // ───── 3.4b 员工"有素材的订单"列表（素材页客户切换器用）─────
    // 把该员工的素材按订单聚合，带上客户名/电话/受理编号/素材数/最近时间，
    // 前端做"左边订单列表 + 右边该订单素材"的主从切换。
    fastify.get('/api/v1/admin/employees/:id/material-orders', async (request, reply) => {
      try {
        const id = parseInt((request.params as any).id, 10)
        if (!Number.isFinite(id)) return reply.status(400).send({ error: 'id 非法' })

        const grouped = await prisma.material.groupBy({
          by: ['orderId'],
          where: { employeeId: id },
          _count: { _all: true },
          _max: { createdAt: true }
        })
        if (grouped.length === 0) return reply.send({ data: [] })

        const orders = await prisma.order.findMany({
          where: { id: { in: grouped.map((g) => g.orderId) } },
          select: {
            id: true,
            sourceOrderNo: true,
            customerName: true,
            customerPhone: true,
            status: true,
            rawJson: true,
            detailJson: true
          }
        })
        const orderMap = new Map(orders.map((o) => [o.id, o]))

        const data = grouped
          .map((g) => {
            const o = orderMap.get(g.orderId)
            return {
              orderId: g.orderId,
              sourceOrderNo: o?.sourceOrderNo ?? String(g.orderId),
              applyNo: o ? applyNoOf(o) : null,
              customerName: o?.customerName ?? '未知',
              customerPhone: o?.customerPhone ?? null,
              status: o?.status ?? null,
              materialCount: g._count._all,
              lastMaterialAt: iso(g._max.createdAt ?? null)
            }
          })
          .sort((a, b) => (b.lastMaterialAt ?? '').localeCompare(a.lastMaterialAt ?? ''))

        return reply.send({ data })
      } catch (err: any) {
        rootFastify.log.error('admin material-orders 失败:', err)
        return reply.status(500).send({ error: '素材订单聚合查询失败: ' + err.message })
      }
    })

    // ───── 3.5 员工通话流水（游标分页）─────
    fastify.get('/api/v1/admin/employees/:id/calls', async (request, reply) => {
      try {
        const id = parseInt((request.params as any).id, 10)
        if (!Number.isFinite(id)) return reply.status(400).send({ error: 'id 非法' })
        const cursor = decodeCursor((request.query as any)?.cursor)

        const rows = await prisma.call.findMany({
          where: { AND: [{ employeeId: id }, keysetWhere('startedAt', cursor)] },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          take: PAGE_SIZE + 1,
          include: { order: { select: { id: true, sourceOrderNo: true, customerName: true } } }
        })

        const hasMore = rows.length > PAGE_SIZE
        const page = rows.slice(0, PAGE_SIZE)
        const applicationNos = Array.from(
          new Set(page.map((c) => c.applicationNo).filter((x): x is string => !!x))
        )
        const applicationOrders = applicationNos.length
          ? await prisma.order.findMany({
              where: {
                assignedEmployeeId: id,
                OR: applicationNos.map((applicationNo) => ({
                  rawJson: { path: ['crmApplyNo'], equals: applicationNo }
                }))
              },
              select: { id: true, sourceOrderNo: true, customerName: true, status: true, rawJson: true },
              orderBy: { updatedAt: 'desc' }
            })
          : []
        const ordersByApplicationNo = new Map<string, typeof applicationOrders>()
        for (const order of applicationOrders) {
          const applicationNo = (order.rawJson as any)?.crmApplyNo
          if (!applicationNo) continue
          const arr = ordersByApplicationNo.get(applicationNo) ?? []
          arr.push(order)
          ordersByApplicationNo.set(applicationNo, arr)
        }
        const items = page.map((c) => {
          const asrText = c.asrText ?? null
          const relatedOrders = c.applicationNo
            ? (ordersByApplicationNo.get(c.applicationNo) ?? []).map((o) => ({
                id: o.id,
                sourceOrderNo: o.sourceOrderNo,
                customerName: o.customerName,
                status: o.status
              }))
            : []
          return {
            id: c.id,
            phone: c.phone,
            contactName: c.contactName,
            direction: c.direction,
            callStatus: c.callStatus,
            durationSec: c.durationSec,
            startedAt: c.startedAt.toISOString(),
            applicationNo: c.applicationNo,
            asrStatus: c.asrStatus,
            asrText,
            asrTextPreview: asrText ? asrText.slice(0, 300) : null,
            asrTextTruncated: !!asrText && asrText.length > 300,
            hasRecording: !!c.recordingOssKey,
            order: c.order,
            applicationOrders: relatedOrders
          }
        })
        const last = page[page.length - 1]
        return reply.send({
          data: { items, nextCursor: hasMore && last ? encodeCursor(last.startedAt, last.id) : null }
        })
      } catch (err: any) {
        rootFastify.log.error('admin employee calls 失败:', err)
        return reply.status(500).send({ error: '员工通话查询失败: ' + err.message })
      }
    })

    async function orderIdsMatchingCaptureFilters(filters: {
      hasWechatMessage: boolean | null
      hasWxworkMessage: boolean | null
      hasRecording: boolean | null
    }): Promise<number[] | null> {
      const conditions: Prisma.Sql[] = []
      const messageExists = (channel: string) => Prisma.sql`
        EXISTS (
          SELECT 1
            FROM messages m
           WHERE (m.order_id = o.id OR (
             o.raw_json->>'crmApplyNo' IS NOT NULL
             AND m.application_no = o.raw_json->>'crmApplyNo'
           ))
             AND m.channel = ${channel}
        )
      `
      const recordingExists = Prisma.sql`
        EXISTS (
          SELECT 1
            FROM calls c
           WHERE (c.order_id = o.id OR (
             o.raw_json->>'crmApplyNo' IS NOT NULL
             AND c.application_no = o.raw_json->>'crmApplyNo'
           ))
             AND c.recording_oss_key IS NOT NULL
        )
      `

      if (filters.hasWechatMessage !== null) {
        const exists = messageExists('wechat')
        conditions.push(filters.hasWechatMessage ? exists : Prisma.sql`NOT ${exists}`)
      }
      if (filters.hasWxworkMessage !== null) {
        const exists = messageExists('wxwork')
        conditions.push(filters.hasWxworkMessage ? exists : Prisma.sql`NOT ${exists}`)
      }
      if (filters.hasRecording !== null) {
        conditions.push(filters.hasRecording ? recordingExists : Prisma.sql`NOT ${recordingExists}`)
      }
      if (conditions.length === 0) return null

      const rows = await prisma.$queryRaw<Array<{ id: number }>>`
        SELECT o.id
          FROM orders o
         WHERE ${Prisma.join(conditions, ' AND ')}
      `
      return rows.map((row) => row.id)
    }

    async function captureCountsForOrders(orderIds: number[]): Promise<Map<number, {
      wechatMessageCount: number
      wxworkMessageCount: number
      recordingCount: number
    }>> {
      if (orderIds.length === 0) return new Map()
      const rows = await prisma.$queryRaw<Array<{
        id: number
        wechat_message_count: bigint
        wxwork_message_count: bigint
        recording_count: bigint
      }>>`
        SELECT
          o.id,
          COUNT(DISTINCT m.id) FILTER (WHERE m.channel = 'wechat') AS wechat_message_count,
          COUNT(DISTINCT m.id) FILTER (WHERE m.channel = 'wxwork') AS wxwork_message_count,
          COUNT(DISTINCT c.id) FILTER (WHERE c.recording_oss_key IS NOT NULL) AS recording_count
        FROM orders o
        LEFT JOIN messages m
          ON (m.order_id = o.id OR (
            o.raw_json->>'crmApplyNo' IS NOT NULL
            AND m.application_no = o.raw_json->>'crmApplyNo'
          ))
        LEFT JOIN calls c
          ON (c.order_id = o.id OR (
            o.raw_json->>'crmApplyNo' IS NOT NULL
            AND c.application_no = o.raw_json->>'crmApplyNo'
          ))
        WHERE o.id IN (${Prisma.join(orderIds)})
        GROUP BY o.id
      `
      return new Map(rows.map((row) => [row.id, {
        wechatMessageCount: Number(row.wechat_message_count),
        wxworkMessageCount: Number(row.wxwork_message_count),
        recordingCount: Number(row.recording_count)
      }]))
    }

    // ───── 5. 订单浏览（游标分页 + 搜索 + 按员工筛）─────
    fastify.get('/api/v1/admin/orders', async (request, reply) => {
      try {
        const q = request.query as any
        const cursor = decodeCursor(q?.cursor)
        const search = (q?.search ?? '').trim()
        const employeeId = q?.employeeId ? parseInt(q.employeeId, 10) : null
        // poolType: 'register'(挂号) | 'general'(绿通)，存在 rawJson 里，用 Postgres JSON 过滤
        const poolType = q?.poolType === 'register' || q?.poolType === 'general' ? q.poolType : null
        const hasWechatMessage = parseBooleanFilter(q?.hasWechatMessage)
        const hasWxworkMessage = parseBooleanFilter(q?.hasWxworkMessage)
        const hasRecording = parseBooleanFilter(q?.hasRecording)
        const createdFrom = parseAdminDateParam(q?.createdFrom, '申领开始时间')
        const createdTo = parseAdminEndDateParam(q?.createdTo, '申领结束时间')

        const filters: any[] = [keysetWhere('createdAt', cursor)]
        if (Number.isFinite(employeeId)) filters.push({ assignedEmployeeId: employeeId })
        if (poolType) filters.push({ rawJson: { path: ['poolType'], equals: poolType } })
        if (createdFrom || createdTo) {
          filters.push({
            createdAt: {
              ...(createdFrom ? { gte: createdFrom } : {}),
              ...(createdTo ? { lt: createdTo } : {})
            }
          })
        }
        const captureOrderIds = await orderIdsMatchingCaptureFilters({ hasWechatMessage, hasWxworkMessage, hasRecording })
        if (captureOrderIds) {
          filters.push(captureOrderIds.length > 0 ? { id: { in: captureOrderIds } } : { id: -1 })
        }
        if (search) {
          filters.push({
            OR: [
              { sourceOrderNo: { contains: search } },
              { customerName: { contains: search } },
              { customerPhone: { contains: search } },
              { hospital: { contains: search } }
            ]
          })
        }

        const rows = await prisma.order.findMany({
          where: { AND: filters },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: PAGE_SIZE + 1,
          select: {
            id: true,
            sourceOrderNo: true,
            customerName: true,
            customerPhone: true,
            hospital: true,
            status: true,
            detailFetchedAt: true,
            createdAt: true,
            rawJson: true,
            assignedEmployee: { select: { id: true, name: true } },
            _count: { select: { attachments: true, materials: true, calls: true } }
          }
        })

        const hasMore = rows.length > PAGE_SIZE
        const page = rows.slice(0, PAGE_SIZE)
        const captureCounts = await captureCountsForOrders(page.map((o) => o.id))
        const items = page.map((o) => ({
          id: o.id,
          sourceOrderNo: o.sourceOrderNo,
          customerName: o.customerName,
          customerPhone: o.customerPhone,
          hospital: o.hospital,
          status: o.status,
          poolType: (o.rawJson as any)?.poolType ?? null,
          detailFetchedAt: iso(o.detailFetchedAt),
          employee: o.assignedEmployee,
          attachmentCount: o._count.attachments,
          materialCount: o._count.materials,
          callCount: o._count.calls,
          wechatMessageCount: captureCounts.get(o.id)?.wechatMessageCount ?? 0,
          wxworkMessageCount: captureCounts.get(o.id)?.wxworkMessageCount ?? 0,
          recordingCount: captureCounts.get(o.id)?.recordingCount ?? 0,
          createdAt: o.createdAt.toISOString()
        }))
        const last = page[page.length - 1]
        return reply.send({
          data: { items, nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null }
        })
      } catch (err: any) {
        rootFastify.log.error('admin orders 失败:', err)
        return reply.status(500).send({ error: '订单浏览查询失败: ' + err.message })
      }
    })

    fastify.get<{ Params: { id: string } }>('/api/v1/admin/orders/:id/ai-fields/result', async (request, reply) => {
      const id = Number(request.params.id)
      if (!Number.isSafeInteger(id) || id <= 0) return reply.status(400).send({ error: '订单ID非法' })
      const runs = await prisma.$queryRaw<Array<{ id: bigint; status: string; model: string; created_at: Date; completed_at: Date | null; error_message: string | null }>>`
        SELECT id, status, model, created_at, completed_at, error_message
        FROM b_order_ai_analysis_runs WHERE order_id = ${id} ORDER BY created_at DESC, id DESC LIMIT 1
      `
      const run = runs[0]
      if (!run) return reply.send({ data: { latestRun: null, result: null } })
      const successful = run.status === 'succeeded' ? run : (await prisma.$queryRaw<typeof runs>`
        SELECT id, status, model, created_at, completed_at, error_message
        FROM b_order_ai_analysis_runs WHERE order_id = ${id} AND status = 'succeeded' ORDER BY created_at DESC, id DESC LIMIT 1
      `)[0]
      const serializeRun = (item: typeof run) => ({ status: item.status, model: item.model, createdAt: item.created_at.toISOString(), completedAt: item.completed_at?.toISOString() ?? null, error: item.error_message })
      if (!successful) return reply.send({ data: { latestRun: serializeRun(run), result: null } })
      const fields = await prisma.$queryRaw<Array<{ id: bigint; huanyu_order_no: string | null; field_label: string; value_text: string; status: string; evidence_json: unknown }>>`
        SELECT id, huanyu_order_no, field_label, value_text, status, evidence_json
        FROM b_order_ai_field_candidates WHERE order_id = ${id} AND run_id = ${successful.id} ORDER BY huanyu_order_no, id
      `
      return reply.send({ data: { latestRun: serializeRun(run), result: { ...serializeRun(successful), fields: fields.map((field) => ({ id: String(field.id), orderNo: field.huanyu_order_no, label: field.field_label, value: field.value_text, status: field.status, evidence: field.evidence_json })) } } })
    })

    fastify.post<{ Params: { id: string } }>('/api/v1/admin/orders/:id/ai-fields/reanalyze', async (request, reply) => {
      const id = Number(request.params.id)
      if (!Number.isSafeInteger(id) || id <= 0) return reply.status(400).send({ error: '订单ID非法' })
      const order = await prisma.order.findUnique({ where: { id }, select: { id: true } })
      if (!order) return reply.status(404).send({ error: '订单不存在' })
      try {
        const result = await triggerOrderAiAnalysis(prisma, minioClient, id, { force: true })
        if (!result?.fieldExtractionSucceeded) return reply.status(502).send({ error: '订单分析失败，请查看后台日志' })
        return reply.send({ data: { ok: true, model: result.model ?? null } })
      } catch (error) {
        request.log.error({ err: error, orderId: id }, '管理员重新分析订单失败')
        return reply.status(500).send({ error: '订单分析失败，请查看后台日志' })
      }
    })

    // ───── 5.1 订单详情聚合（一次返回全部存留数据）─────
    fastify.get('/api/v1/admin/orders/:id/full', async (request, reply) => {
      try {
        const id = parseInt((request.params as any).id, 10)
        if (!Number.isFinite(id)) return reply.status(400).send({ error: 'id 非法' })

        const order = await prisma.order.findUnique({
          where: { id },
          include: {
            assignedEmployee: { select: { id: true, name: true, token: true } },
            attachments: { orderBy: { createdAt: 'asc' } },
            materials: { orderBy: { createdAt: 'desc' } },
            calls: { orderBy: { startedAt: 'desc' } },
            statusHistory: { orderBy: { recordedAt: 'asc' } }
          }
        })
        if (!order) return reply.status(404).send({ error: '订单不存在' })

        const attachments = await Promise.all(
          order.attachments.map(async (a) => ({
            id: a.id,
            fileType: a.fileType,
            fileName: a.fileName,
            mimeType: a.mimeType,
            byteSize: a.byteSize,
            url: await presign(a.minioBucket, a.minioKey).catch(() => null)
          }))
        )

        const materials = await Promise.all(order.materials.map((m) => serializeMaterial(m)))

        const rec = (order.detailJson as any)?.recommendations ?? null
        const applicationNo = (order.rawJson as any)?.crmApplyNo ?? null

        const orderCalls = await prisma.call.findMany({
          where: {
            OR: [
              { orderId: order.id },
              ...(applicationNo ? [{ applicationNo }] : [])
            ]
          },
          orderBy: { startedAt: 'desc' }
        })

        const calls = orderCalls.map((c) => ({
          id: c.id,
          phone: c.phone,
          contactName: c.contactName,
          direction: c.direction,
          callStatus: c.callStatus,
          durationSec: c.durationSec,
          startedAt: c.startedAt.toISOString(),
          asrStatus: c.asrStatus,
          asrText: c.asrText,
          hasRecording: !!c.recordingOssKey
        }))

        // 结构化聊天时间线：同一申请号可能拆成多张订单，消息按申请号共享展示。
        const orderMessages = await prisma.message.findMany({
          where: {
            OR: [
              { orderId: order.id },
              ...(applicationNo ? [{ applicationNo }] : [])
            ]
          },
          orderBy: [{ sortTime: 'asc' }, { id: 'asc' }],
          take: 1000
        })

        // 结构化消息时间线：self/other/system + 真实聊天时间(chatTime，算不出为 null) + 截图 presigned URL。
        const messages = await Promise.all(
          orderMessages.map(async (m) => ({
            id: m.id,
            channel: m.channel,
            conversationName: m.conversationName,
            senderName: m.senderName,
            senderType: m.senderType,
            kind: m.kind,
            contentText: m.contentText,
            chatTime: iso(m.chatTime),
            sortTime: iso(m.sortTime ?? m.capturedAt),
            capturedAt: m.capturedAt.toISOString(),
            seenCount: m.seenCount,
            screenshotUrl: m.screenshotOssKey
              ? await presign('screenshots', m.screenshotOssKey).catch(() => null)
              : null
          }))
        )

        // 订单状态变更历史（按时间正序，构成流转时间线）
        const statusHistory = order.statusHistory.map((h) => ({
          id: h.id,
          orderState: h.orderState,
          orderStateName: h.orderStateName,
          recordedAt: h.recordedAt.toISOString()
        }))

        return reply.send({
          data: {
            order: {
              id: order.id,
              source: order.source,
              sourceOrderNo: order.sourceOrderNo,
              customerName: order.customerName,
              customerPhone: order.customerPhone,
              hospital: order.hospital,
              dept: order.dept,
              doctor: order.doctor,
              status: order.status,
              poolType: (order.rawJson as any)?.poolType ?? null,
              detailFetchedAt: iso(order.detailFetchedAt),
              createdAt: order.createdAt.toISOString(),
              updatedAt: order.updatedAt.toISOString(),
              employee: order.assignedEmployee
            },
            recommendations: rec,
            messages,
            attachments,
            materials,
            calls,
            statusHistory,
            rawJson: order.rawJson,
            detailJson: order.detailJson
          }
        })
      } catch (err: any) {
        rootFastify.log.error('admin order full 失败:', err)
        return reply.status(500).send({ error: '订单详情查询失败: ' + err.message })
      }
    })

    // ───── 6. 素材浏览（跨员工，游标分页 + 筛选）─────
    fastify.get('/api/v1/admin/materials', async (request, reply) => {
      try {
        const q = request.query as any
        const cursor = decodeCursor(q?.cursor)
        const employeeId = q?.employeeId ? parseInt(q.employeeId, 10) : null
        const orderId = q?.orderId ? parseInt(q.orderId, 10) : null
        const type = q?.type === 'text' || q?.type === 'image' ? q.type : null
        const search = (q?.search ?? '').trim()

        const filters: any[] = [keysetWhere('createdAt', cursor)]
        if (Number.isFinite(employeeId)) filters.push({ employeeId })
        if (Number.isFinite(orderId)) filters.push({ orderId })
        if (type) filters.push({ type })
        if (search) filters.push({ textContent: { contains: search } })

        const rows = await prisma.material.findMany({
          where: { AND: filters },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: PAGE_SIZE + 1,
          include: {
            order: { select: { id: true, sourceOrderNo: true, customerName: true, customerPhone: true } },
            employee: { select: { id: true, name: true } }
          }
        })

        const hasMore = rows.length > PAGE_SIZE
        const page = rows.slice(0, PAGE_SIZE)
        const items = await Promise.all(
          page.map(async (m) => ({
            ...(await serializeMaterial(m)),
            order: m.order,
            employee: m.employee
          }))
        )
        const last = page[page.length - 1]
        return reply.send({
          data: { items, nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null }
        })
      } catch (err: any) {
        rootFastify.log.error('admin materials 失败:', err)
        return reply.status(500).send({ error: '素材浏览查询失败: ' + err.message })
      }
    })

    // ───── 6.1 单条素材详情 ─────
    fastify.get('/api/v1/admin/materials/:id', async (request, reply) => {
      try {
        const id = parseInt((request.params as any).id, 10)
        if (!Number.isFinite(id)) return reply.status(400).send({ error: 'id 非法' })

        const m = await prisma.material.findUnique({
          where: { id },
          include: {
            order: { select: { id: true, sourceOrderNo: true, customerName: true, status: true } },
            employee: { select: { id: true, name: true } }
          }
        })
        if (!m) return reply.status(404).send({ error: '素材不存在' })

        const isImage = m.type === 'image'
        const imageUrl = isImage && m.minioBucket && m.minioKey
          ? await presign(m.minioBucket, m.minioKey).catch(() => null)
          : null

        return reply.send({
          data: {
            id: m.id,
            type: m.type,
            textContent: isImage ? null : m.textContent, // 详情给全文，不截断
            imageUrl,
            mimeType: m.mimeType,
            byteSize: m.byteSize,
            createdAt: m.createdAt.toISOString(),
            order: m.order,
            employee: m.employee
          }
        })
      } catch (err: any) {
        rootFastify.log.error('admin material detail 失败:', err)
        return reply.status(500).send({ error: '素材详情查询失败: ' + err.message })
      }
    })

    // ───── 7. 通话浏览（跨员工，游标分页 + 筛选）─────
    fastify.get('/api/v1/admin/calls', async (request, reply) => {
      try {
        const q = request.query as any
        const cursor = decodeCursor(q?.cursor)
        const employeeId = q?.employeeId ? parseInt(q.employeeId, 10) : null
        const asrStatus = typeof q?.asrStatus === 'string' && q.asrStatus ? q.asrStatus : null
        // linked: 'true' 只看已关联订单/申请号；'false' 只看完全未关联（孤儿通话）
        const linked = q?.linked === 'true' ? true : q?.linked === 'false' ? false : null

        const filters: any[] = [keysetWhere('startedAt', cursor)]
        if (Number.isFinite(employeeId)) filters.push({ employeeId })
        if (asrStatus) filters.push({ asrStatus })
        if (linked === true) filters.push({ OR: [{ orderId: { not: null } }, { applicationNo: { not: null } }] })
        if (linked === false) filters.push({ orderId: null, applicationNo: null })

        const rows = await prisma.call.findMany({
          where: { AND: filters },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          take: PAGE_SIZE + 1,
          include: {
            order: { select: { id: true, sourceOrderNo: true, customerName: true } },
            employee: { select: { id: true, name: true } }
          }
        })

        const hasMore = rows.length > PAGE_SIZE
        const page = rows.slice(0, PAGE_SIZE)
        const applicationNos = Array.from(
          new Set(page.map((c) => c.applicationNo).filter((x): x is string => !!x))
        )
        const applicationOrders = applicationNos.length
          ? await prisma.order.findMany({
              where: {
                OR: applicationNos.map((applicationNo) => ({
                  rawJson: { path: ['crmApplyNo'], equals: applicationNo }
                }))
              },
              select: { id: true, sourceOrderNo: true, customerName: true, status: true, rawJson: true },
              orderBy: { updatedAt: 'desc' }
            })
          : []
        const ordersByApplicationNo = new Map<string, typeof applicationOrders>()
        for (const order of applicationOrders) {
          const applicationNo = (order.rawJson as any)?.crmApplyNo
          if (!applicationNo) continue
          const arr = ordersByApplicationNo.get(applicationNo) ?? []
          arr.push(order)
          ordersByApplicationNo.set(applicationNo, arr)
        }
        const items = page.map((c) => {
          const asrText = c.asrText ?? null
          const relatedOrders = c.applicationNo
            ? (ordersByApplicationNo.get(c.applicationNo) ?? []).map((o) => ({
                id: o.id,
                sourceOrderNo: o.sourceOrderNo,
                customerName: o.customerName,
                status: o.status
              }))
            : []
          return {
            id: c.id,
            phone: c.phone,
            contactName: c.contactName,
            direction: c.direction,
            callStatus: c.callStatus,
            durationSec: c.durationSec,
            startedAt: c.startedAt.toISOString(),
            applicationNo: c.applicationNo,
            asrStatus: c.asrStatus,
            asrText,
            asrTextPreview: asrText ? asrText.slice(0, 300) : null,
            asrTextTruncated: !!asrText && asrText.length > 300,
            hasRecording: !!c.recordingOssKey,
            order: c.order,
            applicationOrders: relatedOrders,
            employee: c.employee
          }
        })
        const last = page[page.length - 1]
        return reply.send({
          data: { items, nextCursor: hasMore && last ? encodeCursor(last.startedAt, last.id) : null }
        })
      } catch (err: any) {
        rootFastify.log.error('admin calls 失败:', err)
        return reply.status(500).send({ error: '通话浏览查询失败: ' + err.message })
      }
    })

    // ───── 7.1 通话录音 presigned URL（给 <audio> 播放）─────
    fastify.get('/api/v1/admin/calls/:id/recording-url', async (request, reply) => {
      try {
        const id = parseInt((request.params as any).id, 10)
        if (!Number.isFinite(id)) return reply.status(400).send({ error: 'id 非法' })
        const call = await prisma.call.findUnique({
          where: { id },
          select: { recordingOssKey: true }
        })
        if (!call) return reply.status(404).send({ error: '通话记录不存在' })
        if (!call.recordingOssKey) return reply.status(404).send({ error: '该通话无录音' })
        // 录音 bucket 与员工端一致
        const bucket = getEnv().minioBucketRecordings
        const playback = await getRecordingPlaybackInfo(
          minioClient,
          minioPublicClient,
          bucket,
          id,
          call.recordingOssKey
        )
        return reply.send({ data: playback })
      } catch (err: any) {
        rootFastify.log.error('admin recording-url 失败:', err)
        return reply.status(500).send({ error: '获取录音 URL 失败: ' + err.message })
      }
    })

    // ───── 7.2 采集质量 ─────
    // 去重命中、时间链还原失败率、识图成功率。
    fastify.get('/api/v1/admin/dashboard/capture-quality', async (_request, reply) => {
      try {
        const today = startOfToday()

        const [msgAgg, chatTimeMissing, imageToday, imageProcessed] =
          await Promise.all([
            // 今日消息：总条数 + seenCount 之和（差值=被跨帧去重掉的重复截取）
            prisma.message.aggregate({
              where: { capturedAt: { gte: today } },
              _count: { _all: true },
              _sum: { seenCount: true }
            }),
            // 今日非系统消息里算不出真实聊天时间的（时间链还原失败）
            prisma.message.count({
              where: { capturedAt: { gte: today }, chatTime: null, senderType: { not: 'system' } }
            }),
            prisma.material.count({ where: { createdAt: { gte: today }, type: 'image' } }),
            prisma.material.count({
              where: { createdAt: { gte: today }, type: 'image', aiImageProcessedAt: { not: null } }
            })
          ])

        const msgTotal = msgAgg._count._all
        const seenSum = msgAgg._sum.seenCount ?? 0
        const dedupHit = Math.max(0, seenSum - msgTotal) // 重复截到、被去重合并的次数

        return reply.send({
          data: {
            quality: {
              messagesToday: msgTotal,
              dedupHit,
              chatTimeMissing,
              image: {
                today: imageToday,
                processed: imageProcessed,
                successRate: imageToday ? Math.round((imageProcessed / imageToday) * 100) : null
              }
            }
          }
        })
      } catch (err: any) {
        rootFastify.log.error('admin capture-quality 失败:', err)
        return reply.status(500).send({ error: '采集质量统计失败: ' + err.message })
      }
    })

    // ───── 7.3 每员工采集健康总览 ─────
    // 一行一员工：插件/桌面端在线、最近一次采集时间、近 1h 与今日 消息/素材/通话 计数、token。
    fastify.get('/api/v1/admin/capture/health', async (_request, reply) => {
      try {
        const today = startOfToday()
        const hourAgo = new Date(Date.now() - 3600_000)

        const [
          employees,
          msgToday, msgHour, lastMsg,
          matToday, matHour, lastMat,
          callToday, callHour, lastCall, lastRecordingUploaded, mobileClients
        ] = await Promise.all([
          prisma.employee.findMany({ select: { id: true, name: true }, orderBy: { id: 'asc' } }),
          prisma.message.groupBy({ by: ['employeeId'], where: { capturedAt: { gte: today } }, _count: { _all: true } }),
          prisma.message.groupBy({ by: ['employeeId'], where: { capturedAt: { gte: hourAgo } }, _count: { _all: true } }),
          prisma.message.groupBy({ by: ['employeeId'], _max: { capturedAt: true } }),
          prisma.material.groupBy({ by: ['employeeId'], where: { createdAt: { gte: today } }, _count: { _all: true } }),
          prisma.material.groupBy({ by: ['employeeId'], where: { createdAt: { gte: hourAgo } }, _count: { _all: true } }),
          prisma.material.groupBy({ by: ['employeeId'], _max: { createdAt: true } }),
          prisma.call.groupBy({ by: ['employeeId'], where: { startedAt: { gte: today } }, _count: { _all: true } }),
          prisma.call.groupBy({ by: ['employeeId'], where: { startedAt: { gte: hourAgo } }, _count: { _all: true } }),
          prisma.call.groupBy({ by: ['employeeId'], _max: { startedAt: true } }),
          prisma.call.groupBy({ by: ['employeeId'], _max: { recordingUploadedAt: true } }),
          prisma.mobileClientState.findMany({
            orderBy: [{ employeeId: 'asc' }, { lastHeartbeatAt: 'desc' }],
            include: { events: { orderBy: { occurredAt: 'desc' }, take: 3 } }
          })
        ])

        const cnt = (rows: Array<{ employeeId: number; _count: { _all: number } }>): Map<number, number> =>
          new Map(rows.map((r) => [r.employeeId, r._count._all]))
        const maxAt = (rows: Array<{ employeeId: number; _max: Record<string, Date | null> }>, field: string): Map<number, Date> => {
          const m = new Map<number, Date>()
          for (const r of rows) {
            const d = r._max[field]
            if (d) m.set(r.employeeId, d)
          }
          return m
        }

        const mToday = cnt(msgToday), mHour = cnt(msgHour)
        const matT = cnt(matToday), matH = cnt(matHour)
        const cToday = cnt(callToday), cHour = cnt(callHour)
        const lastMsgM = maxAt(lastMsg, 'capturedAt')
        const lastMatM = maxAt(lastMat, 'createdAt')
        const lastCallM = maxAt(lastCall, 'startedAt')
        const lastRecordingUploadedM = maxAt(lastRecordingUploaded, 'recordingUploadedAt')
        const latestMobileByEmployee = new Map<number, typeof mobileClients[number]>()
        for (const client of mobileClients) {
          if (!latestMobileByEmployee.has(client.employeeId)) latestMobileByEmployee.set(client.employeeId, client)
        }

        const rows = employees.map((e) => {
          const info = presenceMap.get(e.id)
          const extOnline = info ? presenceIsFresh(info.lastSeenAt) : false
          const tray = trayInfo(e.id)
          const mobile = mobileInfo(e.id)
          const mobileClient = latestMobileByEmployee.get(e.id)
          const now = Date.now()
          const mobileFresh = mobileClient !== undefined && now - mobileClient.lastHeartbeatAt.getTime() <= MOBILE_RUNTIME_FRESH_MS
          const mobileExecuting = mobileClient !== undefined && (mobileClient.serviceRunning || mobileClient.syncRunning)
          const mobileRuntimeStartedAt = mobileClient
            ? mobileClient.syncRunning && !mobileClient.serviceRunning
              ? mobileClient.syncStartedAt
              : mobileClient.appVisibility === 'background'
                ? mobileClient.backgroundSince
                : mobileClient.serviceStartedAt
            : null
          const mobileRuntimeStatus = !mobileClient
            ? mobile.lastSeenAt ? (mobile.online ? 'legacy' : 'unseen') : 'unseen'
            : !mobileFresh
              ? 'stale'
              : !mobileExecuting
                ? 'stopped'
                : mobileClient.appVisibility === 'foreground'
                  ? 'running_foreground'
                  : mobileClient.appVisibility === 'background'
                    ? 'running_background'
                    : 'unknown'
          const recentMobileEvents = mobileClient?.events.map((event) => ({
            id: String(event.id),
            type: event.eventType,
            occurredAt: event.occurredAt.toISOString(),
            details: event.details
          })) ?? []
          const mobileRuntimeOnline = mobileRuntimeStatus === 'running_foreground'
            || mobileRuntimeStatus === 'running_background'
            || (mobileRuntimeStatus === 'legacy' && mobile.online)
          // 最近一次采集 = 消息/素材/通话 最大时间
          let lastCaptureAt: Date | null = null
          for (const d of [lastMsgM.get(e.id), lastMatM.get(e.id), lastCallM.get(e.id)]) {
            if (d && (!lastCaptureAt || d > lastCaptureAt)) lastCaptureAt = d
          }
          return {
            employeeId: e.id,
            name: e.name,
            online: extOnline || tray.online || mobileRuntimeOnline,
            extOnline,
            trayOnline: tray.online,
            trayLastSeenAt: tray.lastSeenAt,
            mobileOnline: mobile.online,
            mobileState: mobile.state,
            mobileLastSeenAt: mobile.lastSeenAt,
            mobileHeartbeatSource: mobile.source,
            mobileRuntime: {
              status: mobileRuntimeStatus,
              telemetryVersion: mobileClient ? 'current' : mobile.lastSeenAt ? 'legacy' : 'none',
              appVersion: mobileClient?.appVersion ?? null,
              appVisibility: mobileClient?.appVisibility ?? null,
              serviceRunning: mobileClient?.serviceRunning ?? false,
              serviceStartedAt: mobileClient?.serviceStartedAt?.toISOString() ?? null,
              backgroundSince: mobileClient?.backgroundSince?.toISOString() ?? null,
              syncStartedAt: mobileClient?.syncStartedAt?.toISOString() ?? null,
              lastHeartbeatAt: mobileClient?.lastHeartbeatAt.toISOString() ?? mobile.lastSeenAt,
              heartbeatSource: mobileClient?.heartbeatSource ?? mobile.source,
              runningSeconds: mobileFresh && mobileExecuting && mobileRuntimeStartedAt
                ? Math.max(0, Math.floor((now - mobileRuntimeStartedAt.getTime()) / 1000))
                : null,
              syncRunning: mobileClient?.syncRunning ?? false,
              syncStage: mobileClient?.syncStage ?? null,
              recordingsTotal: mobileClient?.recordingsTotal ?? 0,
              recordingsProcessed: mobileClient?.recordingsProcessed ?? 0,
              recordingsUploaded: mobileClient?.recordingsUploaded ?? 0,
              recordingsFailed: mobileClient?.recordingsFailed ?? 0,
              currentRecordingName: mobileClient?.currentRecordingName ?? null,
              lastError: mobileClient?.lastError ?? null,
              lastRecordingUploadedAt: iso(lastRecordingUploadedM.get(e.id) ?? null),
              recentEvents: recentMobileEvents
            },
            lastSeenAt: info ? new Date(info.lastSeenAt).toISOString() : tray.lastSeenAt,
            tokenOk: info?.tokenOk ?? null,
            lastCaptureAt: iso(lastCaptureAt),
            messages: { hour: mHour.get(e.id) ?? 0, today: mToday.get(e.id) ?? 0 },
            materials: { hour: matH.get(e.id) ?? 0, today: matT.get(e.id) ?? 0 },
            calls: { hour: cHour.get(e.id) ?? 0, today: cToday.get(e.id) ?? 0 }
          }
        })

        // 在线优先；其次按最近采集时间倒序（最近活跃的排前）
        rows.sort((a, b) => {
          if (a.online !== b.online) return a.online ? -1 : 1
          return (b.lastCaptureAt ?? '').localeCompare(a.lastCaptureAt ?? '')
        })

        return reply.send({ data: rows })
      } catch (err: any) {
        rootFastify.log.error('admin capture/health 失败:', err)
        return reply.status(500).send({ error: '采集健康查询失败: ' + err.message })
      }
    })

    // ───── 7.2 消息浏览（微信/企微，跨员工，游标分页 + 筛选）─────
    fastify.get('/api/v1/admin/messages', async (request, reply) => {
      try {
        const q = request.query as any
        const cursor = decodeCursor(q?.cursor)
        const employeeId = q?.employeeId ? parseInt(q.employeeId, 10) : null
        const channel = typeof q?.channel === 'string' && q.channel ? q.channel : null
        const linked = q?.linked === 'true' ? true : q?.linked === 'false' ? false : null
        const search = typeof q?.search === 'string' && q.search.trim() ? q.search.trim() : null

        const filters: any[] = [keysetWhere('capturedAt', cursor)]
        if (Number.isFinite(employeeId)) filters.push({ employeeId })
        if (channel === 'wechat' || channel === 'wxwork') filters.push({ channel })
        if (linked === true) filters.push({ OR: [{ orderId: { not: null } }, { applicationNo: { not: null } }] })
        if (linked === false) filters.push({ orderId: null, applicationNo: null })
        if (search) {
          filters.push({
            OR: [
              { conversationName: { contains: search, mode: 'insensitive' } },
              { senderName: { contains: search, mode: 'insensitive' } },
              { contentText: { contains: search, mode: 'insensitive' } },
              { applicationNo: { contains: search, mode: 'insensitive' } }
            ]
          })
        }

        const rows = await prisma.message.findMany({
          where: { AND: filters },
          orderBy: [{ capturedAt: 'desc' }, { id: 'desc' }],
          take: PAGE_SIZE + 1,
          include: {
            order: { select: { id: true, sourceOrderNo: true, customerName: true, status: true } },
            employee: { select: { id: true, name: true } }
          }
        })

        const hasMore = rows.length > PAGE_SIZE
        const page = rows.slice(0, PAGE_SIZE)
        const applicationNos = Array.from(
          new Set(page.map((m) => m.applicationNo).filter((x): x is string => !!x))
        )
        const applicationOrders = applicationNos.length
          ? await prisma.order.findMany({
              where: {
                OR: applicationNos.map((applicationNo) => ({
                  rawJson: { path: ['crmApplyNo'], equals: applicationNo }
                }))
              },
              select: { id: true, sourceOrderNo: true, customerName: true, status: true, rawJson: true },
              orderBy: { updatedAt: 'desc' }
            })
          : []
        const ordersByApplicationNo = new Map<string, typeof applicationOrders>()
        for (const order of applicationOrders) {
          const applicationNo = (order.rawJson as any)?.crmApplyNo
          if (!applicationNo) continue
          const arr = ordersByApplicationNo.get(applicationNo) ?? []
          arr.push(order)
          ordersByApplicationNo.set(applicationNo, arr)
        }

        const items = await Promise.all(
          page.map(async (m) => {
            const relatedOrders = m.applicationNo
              ? (ordersByApplicationNo.get(m.applicationNo) ?? []).map((o) => ({
                  id: o.id,
                  sourceOrderNo: o.sourceOrderNo,
                  customerName: o.customerName,
                  status: o.status
                }))
              : []
            return {
              id: m.id,
              channel: m.channel,
              conversationName: m.conversationName,
              senderName: m.senderName,
              senderType: m.senderType,
              kind: m.kind,
              contentText: m.contentText,
              applicationNo: m.applicationNo,
              chatTime: iso(m.chatTime),
              sortTime: iso(m.sortTime ?? m.capturedAt),
              capturedAt: m.capturedAt.toISOString(),
              seenCount: m.seenCount,
              screenshotUrl: m.screenshotOssKey
                ? await presign('screenshots', m.screenshotOssKey).catch(() => null)
                : null,
              order: m.order,
              applicationOrders: relatedOrders,
              employee: m.employee
            }
          })
        )
        const last = page[page.length - 1]
        return reply.send({
          data: { items, nextCursor: hasMore && last ? encodeCursor(last.capturedAt, last.id) : null }
        })
      } catch (err: any) {
        rootFastify.log.error('admin messages 失败:', err)
        return reply.status(500).send({ error: '消息浏览查询失败: ' + err.message })
      }
    })

    // ───── 7.4 待确认订单号（跨员工）─────
    // 采到订单号但模糊匹配不到(no_match)/并列多单(ambiguous)/名字对不上(name_mismatch)，
    // 列出来让运营看到"采到了但没挂上"的异常。只读，确认/忽略由员工端 tray 做。
    fastify.get('/api/v1/admin/unmatched-order-refs', async (request, reply) => {
      try {
        const status = typeof (request.query as any)?.status === 'string' && (request.query as any).status
          ? (request.query as any).status
          : 'pending'

        const rows = await prisma.unmatchedOrderRef.findMany({
          where: { status },
          orderBy: { updatedAt: 'desc' },
          take: 200,
          include: { employee: { select: { id: true, name: true } } }
        })

        // ambiguous 时 candidateOrderIds 里是并列的订单 id，批量取回订单基本信息
        const allOrderIds = new Set<number>()
        for (const r of rows) {
          const ids = (r.candidateOrderIds as unknown as number[] | null) ?? []
          for (const id of ids) if (typeof id === 'number') allOrderIds.add(id)
        }
        const candOrders = allOrderIds.size
          ? await prisma.order.findMany({
              where: { id: { in: [...allOrderIds] } },
              select: { id: true, sourceOrderNo: true, customerName: true }
            })
          : []
        const candMap = new Map(candOrders.map((o) => [o.id, o]))

        const items = await Promise.all(
          rows.map(async (r) => {
            const ids = (r.candidateOrderIds as unknown as number[] | null) ?? []
            return {
              id: r.id,
              employee: r.employee,
              channel: r.channel,
              conversationName: r.conversationName,
              candidate: r.candidate,
              candidateKind: r.candidateKind,
              reason: r.reason,
              bestDist: r.bestDist,
              candidateOrders: ids.map((id) => candMap.get(id)).filter(Boolean),
              seenCount: r.seenCount,
              status: r.status,
              capturedAt: r.capturedAt.toISOString(),
              createdAt: r.createdAt.toISOString(),
              updatedAt: r.updatedAt.toISOString(),
              screenshotUrl: r.screenshotOssKey
                ? await presign('screenshots', r.screenshotOssKey).catch(() => null)
                : null
            }
          })
        )

        return reply.send({ data: items })
      } catch (err: any) {
        rootFastify.log.error('admin unmatched-order-refs 失败:', err)
        return reply.status(500).send({ error: '待确认订单号查询失败: ' + err.message })
      }
    })

    // ───── 4. 系统健康 ─────
    fastify.get('/api/v1/admin/health', async (_request, reply) => {
      try {
        const since24 = new Date(Date.now() - 24 * 3600_000)
        const [
          orderCount,
          materialCount,
          callCount,
          attachmentCount,
          asrPending,
          asrProcessing,
          asr24Done,
          asr24Failed,
          asr24Manual,
          employees
        ] = await Promise.all([
          prisma.order.count(),
          prisma.material.count(),
          prisma.call.count(),
          prisma.orderAttachment.count(),
          prisma.call.count({ where: { asrStatus: 'pending' } }),
          prisma.call.count({ where: { asrStatus: 'processing' } }),
          // 近 24h 完成转写的终态计数（按 asrFinishedAt）
          prisma.call.count({ where: { asrFinishedAt: { gte: since24 }, asrStatus: 'done' } }),
          prisma.call.count({ where: { asrFinishedAt: { gte: since24 }, asrStatus: 'failed' } }),
          prisma.call.count({ where: { asrFinishedAt: { gte: since24 }, asrStatus: 'requires_manual' } }),
          prisma.employee.findMany({ select: { id: true, name: true }, orderBy: { id: 'asc' } })
        ])

        const asr24Total = asr24Done + asr24Failed + asr24Manual
        const asr24Rate = asr24Total ? Math.round((asr24Done / asr24Total) * 100) : null

        // WebSocket 连接分布
        let extConns = 0
        let trayConns = 0
        for (const conn of activeConnections.values()) {
          if (conn.ext) extConns++
          if (conn.tray) trayConns++
        }

        // MinIO 各 bucket：存活 + 对象数 + 占用字节
        const buckets = ['order-attachments', 'recordings', 'screenshots', 'materials']
        const bucketStatus = await Promise.all(
          buckets.map(async (name) => {
            const ok = await minioPublicClient.bucketExists(name).catch(() => false)
            if (!ok) return { name, ok, objectCount: -1, sizeBytes: -1 }
            const stat = await bucketStat(minioPublicClient, name)
            return { name, ok, objectCount: stat.objectCount, sizeBytes: stat.sizeBytes }
          })
        )

        // Chrome 插件每员工最近一次上报（来自 WS PRESENCE 心跳）+ token 状态
        const extReports = employees
          .map((e) => {
            const info = presenceMap.get(e.id)
            const conn = activeConnections.get(e.id)
            return {
              employeeId: e.id,
              name: e.name,
              extConnected: !!conn?.ext,
              lastReportAt: info ? new Date(info.lastSeenAt).toISOString() : null,
              tokenOk: info?.tokenOk ?? null,
              tokenLastCheckAt: info?.tokenLastCheckAt
                ? new Date(info.tokenLastCheckAt).toISOString()
                : null
            }
          })
          // 最近上报的排前，从未上报的沉底
          .sort((a, b) => (b.lastReportAt ?? '').localeCompare(a.lastReportAt ?? ''))

        return reply.send({
          data: {
            process: {
              uptimeSec: Math.round(process.uptime()),
              nodeVersion: process.version,
              pid: process.pid
            },
            db: {
              ok: true,
              rows: {
                order: orderCount,
                material: materialCount,
                call: callCount,
                attachment: attachmentCount
              }
            },
            minio: { buckets: bucketStatus },
            websocket: { total: extConns + trayConns, ext: extConns, tray: trayConns },
            asr: {
              pending: asrPending,
              processing: asrProcessing,
              last24h: { done: asr24Done, total: asr24Total, rate: asr24Rate }
            },
            extReports
          }
        })
      } catch (err: any) {
        rootFastify.log.error('admin health 失败:', err)
        return reply.status(500).send({ error: '健康检查失败: ' + err.message })
      }
    })

    // GET /api/v1/admin/app/info - 获取最新 App 安装包状态
    fastify.get('/api/v1/admin/app/info', async (req: FastifyRequest, reply: FastifyReply) => {
      const downloadsDir = join(__dirname, '../../public/downloads')
      if (!existsSync(downloadsDir)) {
        return reply.send({ data: { exists: false } })
      }
      const files = readdirSync(downloadsDir).filter(f => f.toLowerCase().endsWith('.apk'))
      if (files.length === 0) {
        return reply.send({ data: { exists: false } })
      }

      // 获取修改时间最新的一个 apk 安装包
      let latestFile = files[0]
      let latestStat = statSync(join(downloadsDir, latestFile))
      for (let i = 1; i < files.length; i++) {
        const s = statSync(join(downloadsDir, files[i]))
        if (s.mtimeMs > latestStat.mtimeMs) {
          latestFile = files[i]
          latestStat = s
        }
      }

      try {
        const stat = latestStat
        const sizeMb = Number((stat.size / (1024 * 1024)).toFixed(2))

        // 计算可在局域网/公网直接访问该后端的 IP 地址与端口
        const port = getEnv().port || 13000
        let hostIp = '127.0.0.1'
        const reqHost = ((req.headers['x-forwarded-host'] || req.headers.host || '') as string).split(':')[0]
        if (reqHost && reqHost !== 'localhost' && reqHost !== '127.0.0.1') {
          hostIp = reqHost
        } else {
          // 获取本机首选的物理网卡 IPv4 局域网地址（过滤虚拟网卡如 VMware、WSL、Mihomo 等）
          const nets = os.networkInterfaces()
          const isVirtual = (name: string) => /vmware|virtual|wsl|vethernet|hyper-v|docker|tailscale|mihomo|tap|tun/i.test(name)
          const candidates: Array<{ name: string; ip: string }> = []
          for (const [name, iface] of Object.entries(nets)) {
            for (const item of iface || []) {
              if (item.family === 'IPv4' && !item.internal) {
                candidates.push({ name, ip: item.address })
              }
            }
          }
          const best = candidates.find(c => !isVirtual(c.name) && (c.ip.startsWith('192.168.') || c.ip.startsWith('10.') || c.ip.startsWith('172.')))
            || candidates.find(c => !isVirtual(c.name))
            || candidates[0]
          if (best) hostIp = best.ip
        }

        const encodedName = encodeURIComponent(latestFile)
        const downloadUrl = `/download/${encodedName}`
        const mobileDownloadUrl = `http://${hostIp}:${port}/download/${encodedName}`

        return reply.send({
          data: {
            exists: true,
            fileName: latestFile,
            sizeBytes: stat.size,
            sizeMb,
            updatedAt: stat.mtime.toISOString(),
            downloadUrl,
            mobileDownloadUrl
          }
        })
      } catch (e: any) {
        return reply.send({ data: { exists: false, error: e?.message } })
      }
    })

    // POST /api/v1/admin/app/upload - 上传最新的 App 安装包 (.apk)，保留原始文件名并覆盖旧版本
    fastify.post('/api/v1/admin/app/upload', async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const data = await req.file()
        if (!data) {
          return reply.status(400).send({ error: '未接收到上传的文件' })
        }
        if (!data.filename.toLowerCase().endsWith('.apk')) {
          return reply.status(400).send({ error: '上传的文件必须是 Android 安装包 (.apk)' })
        }

        const downloadsDir = join(__dirname, '../../public/downloads')
        if (!existsSync(downloadsDir)) {
          mkdirSync(downloadsDir, { recursive: true })
        }

        // 获取用户上传的原始文件名（过滤非法路径字符）
        const rawName = basename(data.filename || 'app.apk')
        const safeName = rawName.replace(/[/\\?%*:|"<>]/g, '_')

        // 清理目录内历史旧 .apk 文件，保证最新包即当前唯一有效包
        try {
          const oldFiles = readdirSync(downloadsDir).filter(f => f.toLowerCase().endsWith('.apk'))
          for (const f of oldFiles) {
            try { unlinkSync(join(downloadsDir, f)) } catch {}
          }
        } catch {}

        const apkPath = join(downloadsDir, safeName)
        const writeStream = createWriteStream(apkPath)
        await new Promise<void>((resolve, reject) => {
          data.file.pipe(writeStream)
          data.file.on('end', () => resolve())
          data.file.on('error', (err: unknown) => reject(err))
          writeStream.on('error', (err: unknown) => reject(err))
        })

        const stat = statSync(apkPath)
        const sizeMb = Number((stat.size / (1024 * 1024)).toFixed(2))
        const encodedName = encodeURIComponent(safeName)
        const downloadUrl = `/download/${encodedName}`

        return reply.send({
          data: {
            ok: true,
            message: `最新安装包「${safeName}」上传成功`,
            fileName: safeName,
            sizeMb,
            updatedAt: stat.mtime.toISOString(),
            downloadUrl
          }
        })
      } catch (err: any) {
        rootFastify.log.error('上传 App 安装包失败:', err)
        return reply.status(500).send({ error: '上传失败: ' + (err?.message || err) })
      }
    })
  })
}
