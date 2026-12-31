/**
 * 管理后台 API 客户端。
 *
 * - 所有请求都带 cookie（credentials: 'include'），鉴权靠 httpOnly admin JWT cookie。
 * - 401 时派发全局事件 'admin-unauthorized'，由 useAuth 接住弹登录窗，不硬跳页。
 * - 开发期 vite 把 /api 代理到 backend 13000；生产期同源，故 baseURL 用空串走相对路径。
 */
import type {
  DashboardSummary,
  TimeseriesPoint,
  AdminAlert,
  EmployeeRow,
  HealthInfo,
  EmployeeDetail,
  EmployeeOrderRow,
  CursorPage,
  MaterialItem,
  MaterialDetail,
  CallItem,
  AdminMessageItem,
  OrderListItem,
  OrderFull,
  MaterialOrderGroup,
  CaptureQuality,
  CaptureHealthRow,
  UnmatchedRefItem,
  CaptureDiagnosticImageItem,
  SystemReminderConfig,
  SmsConfig,
  SmsConfigResponse,
  UpdateSmsConfigPayload,
  TestSmsPayload,
  TestSmsResult,
  SmsLogItem,
  TaikangFormSession,
  TaikangFormEventPage,
  NativeChatCollectionConfig,
  NativeChatDiscoveredSession,
  NativeChatAccount,
  NativeChatConversationSummary,
  NativeChatAdminMessagePage,
  OrderAiAutomationConfig,
  PinganAccountRow,
  PinganStaffRow,
  PinganOrderPage,
  PinganOrderDetail,
  PinganCollectionRunRow
} from './types'

export type HyhomeOrderSite = { origin: string; origins: string[]; listResourceId: string; detailResourceId: string }

export type DajiaCredentialKey = 'accessKey' | 'signingKey' | 'aesKey' | 'openApiTicket' | 'callbackSecureKey' | 'callbackUrl' | 'callbackSystemCode'
export type DajiaCallbackJob = {
  applicationNo: string
  eventStatus: 'SUBMITTED' | 'CANCEL' | 'ABNORMAL_CANCEL' | 'CONSUMED'
  state: 'PENDING' | 'SENDING' | 'RETRY' | 'FAILED' | 'UNKNOWN' | 'SUCCEEDED'
  waitingForSubmitted: boolean
  attempts: number
  nextAttemptAt: string | null
  httpStatus: number | null
  partnerCode: string | null
  lastError: string | null
  recordId: string | null
}
export type DajiaCredentialStatus = {
  editable: boolean
  updatedAt: string | null
  ready: boolean
  configured: Record<DajiaCredentialKey, boolean>
  values: Partial<Record<DajiaCredentialKey, string>>
  error: string | null
}
export type DajiaConfig = { origin: string | null; allowedOrigins: string[]; path: string }
export type DajiaLogFilters = Partial<Record<'event' | 'code' | 'thirdUniqueId' | 'pccId' | 'linkId' | 'from' | 'to' | 'beforeId', string>>
export type DajiaLogRow = {
  id: string
  traceId: string
  event: string
  thirdUniqueId: string | null
  pccId: string | null
  code: string
  httpStatus: number
  elapsedMs: number
  requestData: unknown
  responseData: unknown
  steps: unknown
  createdAt: string
}

export type {
  SmsConfig,
  SmsConfigResponse,
  UpdateSmsConfigPayload,
  TestSmsPayload,
  TestSmsResult,
  SmsLogItem
}

// 把筛选对象拼成 query string（跳过空值）。
function qs(params: Record<string, string | number | null | undefined>): string {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== null && v !== undefined && v !== '') q.set(k, String(v))
  }
  const s = q.toString()
  return s ? `?${s}` : ''
}

export const UNAUTHORIZED_EVENT = 'admin-unauthorized'

export interface WorkflowStepConfig {
  id?: number
  code: string
  name: string
  parentCode: string | null
  kind: 'step' | 'package'
  sortOrder: number
  required: boolean
  repeatable: boolean
  activationMode: 'initial' | 'event'
  triggerEventCode: string | null
  status: 'active' | 'hidden' | 'retired'
}

export interface WorkflowTemplateConfig {
  id: number
  code: string
  version: number
  name: string
  serviceType: string
  description: string | null
  status: string
  steps: WorkflowStepConfig[]
}

export interface OrderAiConfig {
  schedule: {
    communicationSilenceMinutes: number
    callTrigger: string
    communicationTrigger: string
    materialSilenceMinutes: number
    timeZone: string
    scope: string
  }
  prompt: {
    version: string
    rules: string[]
    inputs: string[]
    output: { candidate: string; event: string }
  }
  fields: Array<{
    code: string
    label: string
    serviceTypes: string[]
    requiresConfirmation: boolean
  }>
  readRules: string[]
  storage: Array<{ table: string; purpose: string; fields: string }>
  huanyuPush: { action: string; target: string; notices: string[] }
}

export interface OrderAiBusinessStage {
  code: string
  name: string
  meaning: string
  goal: string
  completionCriteria: string
  focusFields: string[]
  forbiddenConclusions: string
}

export interface OrderAiBusinessType {
  serviceType: string
  businessMeaning: string
  includedServices: string[]
  excludedServices: string[]
  completionCriteria: string
  cancellationCriteria: string
  selectedFields: string[]
  stages: OrderAiBusinessStage[]
}

export interface OrderAiBusinessConfig {
  version: number
  updatedAt: string | null
  common: {
    businessBackground: string
    evidenceRules: string
    timeRules: string
    sourcePriority: string
    forbiddenInference: string
  }
  orderTypes: OrderAiBusinessType[]
}

export interface OrderAiBusinessConfigResponse {
  config: OrderAiBusinessConfig
  initialized: boolean
  serviceTypes: Array<{ value: string; label: string; stages: Array<{ code: string; name: string }> }>
  fields: Array<{ code: string; label: string; serviceTypes: string[]; requiresConfirmation: boolean }>
}

export type AiSkillScope = 'common' | 'service_type' | 'step' | 'field' | 'task_skills'
export type AiSkillEntries = Record<string, string>
export interface AiSkillConfigResponse {
  entries: AiSkillEntries
  serviceTypes: Array<{ value: string; label: string; steps: Array<{ code: string; name: string }> }>
  fields: Array<{ code: string; label: string; system: 'ABI' | '泰康'; serviceTypes: string[] }>
  taskSkills: Array<{ code: string; label: string }>
}

export interface HuanyuChannelOption {
  id: string
  name: string
}

export interface TaikangHuanyuChannelMapping {
  businessKey: 'green_pass' | 'register_assist' | 'pingan' | 'pingan_health_consult' | 'pingan_health_medical' | 'dajia_pension' | 'aia'
  businessName: string
  huanyuChannelId: string | null
  huanyuChannelName: string | null
  enabled: boolean
  updatedAt: string
}

interface ApiEnvelope<T> {
  data?: T
  error?: string
}

async function request<T>(path: string, options: RequestInit = {}, responseMode: 'data' | 'envelope' = 'data'): Promise<T> {
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> ?? {})
  }
  if (!isFormData && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json'
  }

  const res = await fetch(path, {
    ...options,
    credentials: 'include',
    headers
  })

  if (res.status === 401) {
    // 通知 UI 弹登录窗
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT))
    let msg = '未登录'
    try {
      msg = ((await res.json()) as ApiEnvelope<T>).error ?? msg
    } catch {
      /* ignore */
    }
    throw new Error(msg)
  }

  let json: ApiEnvelope<T> | null = null
  try {
    json = (await res.json()) as ApiEnvelope<T>
  } catch {
    /* 非 JSON 响应 */
  }

  if (!res.ok) {
    throw new Error(json?.error ?? `HTTP ${res.status} ${res.statusText}`)
  }
  if (json?.error) throw new Error(json.error)
  return responseMode === 'envelope' ? json as unknown as T : (json?.data ?? (json as unknown as T))
}

const DAJIA_ADMIN = '/api/v1/admin/dajia-pension'

export const adminApi = {
  dajiaConfig: () => request<DajiaConfig>(DAJIA_ADMIN + '/config'),
  saveDajiaOrigin: (origin: string) => request<Pick<DajiaConfig, 'origin' | 'path'>>(DAJIA_ADMIN + '/config', {
    method: 'PUT', headers: { 'X-Dajia-Admin': 'address' }, body: JSON.stringify({ origin })
  }),
  dajiaCredentials: () => request<DajiaCredentialStatus>(DAJIA_ADMIN + '/credentials', {
    headers: { 'X-Dajia-Admin': 'credentials' }
  }),
  saveDajiaCredentials: (patch: Partial<Record<DajiaCredentialKey, string>>) =>
    request<DajiaCredentialStatus>(DAJIA_ADMIN + '/credentials', {
      method: 'PUT', headers: { 'X-Dajia-Admin': 'credentials' }, body: JSON.stringify(patch)
    }),
  dajiaCallbacks: (applicationNo: string, page: number) =>
    request<{ data: DajiaCallbackJob[]; hasNextPage: boolean }>(DAJIA_ADMIN + '/callbacks' + qs({ applicationNo, page }), {}, 'envelope'),
  retryDajiaCallback: (job: Pick<DajiaCallbackJob, 'applicationNo' | 'eventStatus'> & { state: 'FAILED' | 'UNKNOWN'; confirmedNotReceived: boolean }) =>
    request(DAJIA_ADMIN + '/callbacks/retry', {
      method: 'POST', headers: { 'X-Dajia-Admin': 'callback' }, body: JSON.stringify(job)
    }),
  async dajiaLogs(filters: DajiaLogFilters) {
    const { data, nextBeforeId } = await request<{ data: DajiaLogRow[]; nextBeforeId: string | null }>(
      DAJIA_ADMIN + '/logs' + qs(filters), {}, 'envelope'
    )
    return { rows: data, nextBeforeId }
  },
  taikangFormRecordingConfig: () => request<{ enabled: boolean }>('/api/v1/admin/taikang-form-recording-config'),
  setTaikangFormRecordingConfig: (enabled: boolean) => request<{ enabled: boolean }>('/api/v1/admin/taikang-form-recording-config', { method: 'PUT', body: JSON.stringify({ enabled }) }),
  imageAnalysisRecords(cursor?: string, filter?: 'all' | 'awaiting' | 'waiting_image' | 'completed') {
    return request<{ items: Array<{ id: number; source: 'wechat' | 'wxwork' | 'pet'; employee_name: string; title: string | null; occurred_at: string; state: string; image_available: boolean; received_time_unknown: boolean; image_rendition: string | null; full_image_state: string | null; image_analysis: Record<string, unknown> | null; registration_match: Record<string, unknown> | null; error: string | null; order_id: number | null }>; nextCursor: string | null; total: number; awaitingAi: number; filteredTotal: number }>(`/api/v1/admin/image-analysis-records${qs({ cursor, filter })}`)
  },
  petImageAnalysisRecordUrl(recordId: number) {
    return request<{ url: string }>(`/api/v1/admin/image-analysis-records/pet/${recordId}/url`)
  },
  imageAnalysisTests(source: 'wechat' | 'wxwork' | 'pet', id: number) {
    return request<Array<{ id: string; status: string; result: Record<string, unknown>; created_at: string }>>(`/api/v1/admin/image-analysis-records/${source}/${id}/tests`)
  },
  runImageAnalysisTest(source: 'wechat' | 'wxwork' | 'pet', id: number) {
    return request<{ id: string; status: string; result: Record<string, unknown> }>(`/api/v1/admin/image-analysis-records/${source}/${id}/tests`, { method: 'POST', body: '{}' })
  },
  // ───── 鉴权 ─────
  login(password: string) {
    return request<{ ok: boolean }>('/api/v1/admin/login', {
      method: 'POST',
      body: JSON.stringify({ password })
    })
  },
  logout() {
    return request<{ ok: boolean }>('/api/v1/admin/logout', { method: 'POST', body: '{}' })
  },
  me() {
    return request<{ role: string }>('/api/v1/admin/me')
  },

  // ───── 服务步骤配置 ─────
  workflowTemplates() {
    return request<WorkflowTemplateConfig[]>('/api/v1/admin/workflow-templates')
  },
  saveWorkflowTemplate(id: number, data: Pick<WorkflowTemplateConfig, 'name' | 'description' | 'steps'>) {
    return request<{ ok: boolean }>(`/api/v1/admin/workflow-templates/${id}`, {
      method: 'PUT', body: JSON.stringify(data)
    })
  },

  // ───── 微信/企微会话采集范围 ─────
  nativeChatCollectionConfig() {
    return request<NativeChatCollectionConfig>('/api/v1/admin/native-chat-collection-config')
  },
  nativeChatCollectionEmployees() {
    return request<Array<{ id: number; name: string; account: string; enabled: boolean }>>('/api/v1/admin/native-chat-collection-employees')
  },
  saveNativeChatCollectionEmployees(disabledEmployeeIds: number[]) {
    return request<number[]>('/api/v1/admin/native-chat-collection-employees', { method: 'PUT', body: JSON.stringify({ disabledEmployeeIds }) })
  },
  nativeChatSessions() {
    return request<NativeChatDiscoveredSession[]>('/api/v1/admin/native-chat-sessions')
  },
  nativeChatAccounts(channel: 'wechat' | 'wxwork') {
    return request<NativeChatAccount[]>(`/api/v1/admin/native-chat-accounts${qs({ channel })}`)
  },
  clearNativeChatAccountMessages(data: { channel: 'wechat' | 'wxwork'; employeeId: number; accountId: string }) {
    return request<{
      deletedMessages: number
      deletedAttachments: number
      storageObjectsRemoved: number
      storageCleanupFailures: number
    }>('/api/v1/admin/native-chat-accounts/clear-messages', {
      method: 'POST', body: JSON.stringify(data)
    })
  },
  nativeChatConversations(params: { cursor?: string; channel?: string; search?: string; employeeId?: number; accountId?: string }) {
    return request<{ items: NativeChatConversationSummary[]; nextCursor: string | null }>(
      `/api/v1/admin/native-chat-conversations${qs(params)}`
    )
  },
  nativeChatMessages(conversationId: number, before?: string) {
    return request<NativeChatAdminMessagePage>(
      `/api/v1/admin/native-chat-conversations/${conversationId}/messages${qs({ before })}`
    )
  },
  resolveNativeChatMessageBusinessLink(messageId: number, data: { applicationNo: string; orderId: number | null }) {
    return request<{ messageId: number; applicationNo: string; orderId: number | null; confirmed: boolean }>(
      `/api/v1/admin/native-chat-messages/${messageId}/resolve-business-link`,
      { method: 'POST', body: JSON.stringify(data) }
    )
  },
  nativeChatAttachmentUrl(attachmentId: number) {
    return request<{ url: string }>(`/api/v1/admin/native-chat-attachments/${attachmentId}/url`)
  },
  orderAiAutomationConfig() {
    return request<OrderAiAutomationConfig>('/api/v1/admin/ai-schedule-config')
  },
  saveOrderAiAutomationConfig(data: Pick<OrderAiAutomationConfig, 'imageAiEnabled' | 'communicationSilenceMinutes' | 'textAnalysisModel' | 'textAnalysisProvider' | 'imageAnalysisModel'>) {
    return request<OrderAiAutomationConfig & { message: string }>('/api/v1/admin/ai-schedule-config', {
      method: 'PUT', body: JSON.stringify(data)
    })
  },
  saveNativeChatCollectionConfig(data: Pick<NativeChatCollectionConfig, 'rules'>) {
    return request<NativeChatCollectionConfig>(
      '/api/v1/admin/native-chat-collection-config',
      { method: 'PUT', body: JSON.stringify(data) }
    )
  },

  // ───── 短信模板与密钥配置 ─────
  smsConfig() {
    return request<SmsConfigResponse>('/api/v1/admin/sms-config')
  },
  saveSmsConfig(data: UpdateSmsConfigPayload) {
    return request<{ data: SmsConfigResponse; message: string }>('/api/v1/admin/sms-config', {
      method: 'PUT',
      body: JSON.stringify(data)
    })
  },
  testSendSms(data: TestSmsPayload) {
    return request<TestSmsResult>('/api/v1/admin/sms-config/test', {
      method: 'POST',
      body: JSON.stringify(data)
    })
  },
  smsLogs(limit = 50) {
    return request<SmsLogItem[]>(`/api/v1/admin/sms-config/logs${qs({ limit })}`)
  },

  // ───── 订单 AI 分析配置说明 ─────
  orderAiConfig() {
    return request<OrderAiConfig>('/api/v1/admin/order-ai-config')
  },
  orderAiBusinessConfig() {
    return request<OrderAiBusinessConfigResponse>('/api/v1/admin/order-ai-business-config')
  },
  saveOrderAiBusinessConfig(config: OrderAiBusinessConfig) {
    return request<{ config: OrderAiBusinessConfig; message: string }>('/api/v1/admin/order-ai-business-config', {
      method: 'PUT', body: JSON.stringify(config)
    })
  },

  aiSkillConfig() {
    return request<AiSkillConfigResponse>('/api/v1/admin/ai-skills')
  },
  saveAiSkillConfig(entries: AiSkillEntries) {
    return request<{ entries: AiSkillEntries; message: string }>('/api/v1/admin/ai-skills', {
      method: 'PUT', body: JSON.stringify({ entries })
    })
  },
  // ───── 泰康业务—寰宇渠道映射 ─────
  taikangHuanyuChannelMappings() {
    return request<TaikangHuanyuChannelMapping[]>('/api/v1/admin/taikang-huanyu-channel-mappings')
  },
  huanyuChannels(search = '') {
    return request<HuanyuChannelOption[]>(`/api/v1/admin/taikang-huanyu-channel-mappings/channels${qs({ q: search })}`)
  },
  saveTaikangHuanyuChannelMapping(
    businessKey: TaikangHuanyuChannelMapping['businessKey'],
    payload: { huanyuChannelId: string; enabled: boolean }
  ) {
    return request<TaikangHuanyuChannelMapping>(`/api/v1/admin/taikang-huanyu-channel-mappings/${businessKey}`, {
      method: 'PUT', body: JSON.stringify(payload)
    })
  },

  // ───── 系统提醒说明 ─────
  systemReminderConfig() {
    return request<SystemReminderConfig>('/api/v1/admin/system-reminder-config')
  },
  callUploadReminderEmployees() {
    return request<{ employees: Array<{ id: number; name: string }>; selectedIds: number[] }>('/api/v1/admin/call-upload-reminder-employees')
  },
  saveCallUploadReminderEmployees(employeeIds: number[]) {
    return request<{ selectedIds: number[] }>('/api/v1/admin/call-upload-reminder-employees', { method: 'PUT', body: JSON.stringify({ employeeIds }) })
  },
  dajiaReminderEmployees() {
    return request<{ employees: Array<{ id: number; name: string }>; selectedIds: number[] }>('/api/v1/admin/dajia-reminder-employees')
  },
  saveDajiaReminderEmployees(employeeIds: number[]) {
    return request<{ selectedIds: number[] }>('/api/v1/admin/dajia-reminder-employees', { method: 'PUT', body: JSON.stringify({ employeeIds }) })
  },

  // ───── 仪表盘 ─────
  dashboardSummary() {
    return request<DashboardSummary>('/api/v1/admin/dashboard/summary')
  },
  dashboardTimeseries(days = 7) {
    return request<TimeseriesPoint[]>(`/api/v1/admin/dashboard/timeseries?days=${days}`)
  },
  dashboardAlerts() {
    return request<AdminAlert[]>('/api/v1/admin/dashboard/alerts')
  },
  captureQuality() {
    return request<CaptureQuality>('/api/v1/admin/dashboard/capture-quality')
  },

  // ───── 采集监控 ─────
  captureHealth() {
    return request<CaptureHealthRow[]>('/api/v1/admin/capture/health')
  },
  unmatchedRefs(status = 'pending') {
    return request<UnmatchedRefItem[]>(`/api/v1/admin/unmatched-order-refs${qs({ status })}`)
  },
  captureDiagnosticImages() {
    return request<CaptureDiagnosticImageItem[]>('/api/v1/admin/capture-diagnostic-images')
  },
  taikangFormSessions(params: { cursor?: string; account?: string; routeKind?: string; order?: string } = {}) {
    return request<CursorPage<TaikangFormSession>>(`/api/v1/admin/taikang-form-sessions${qs(params)}`)
  },
  taikangFormSession(id: string) {
    return request<TaikangFormSession>(`/api/v1/admin/taikang-form-sessions/${encodeURIComponent(id)}`)
  },
  taikangFormEvents(id: string, afterSequence?: number) {
    return request<TaikangFormEventPage>(
      `/api/v1/admin/taikang-form-sessions/${encodeURIComponent(id)}/events${qs({ afterSequence })}`
    )
  },
  pinganAccounts() {
    return request<PinganAccountRow[]>('/api/v1/admin/pingan/accounts')
  },
  pinganEmployees() {
    return request<Array<{ id: number; name: string }>>('/api/v1/admin/pingan/employees')
  },
  pinganStaff() {
    return request<PinganStaffRow[]>('/api/v1/admin/pingan/staff')
  },
  pinganOrders(params: { page?: number; pageSize?: number; search?: string; orderType?: string; employeeId?: number } = {}) {
    return request<PinganOrderPage>(`/api/v1/admin/pingan/orders${qs(params)}`)
  },
  pinganOrder(pinganUserId: string, orderId: string) {
    return request<PinganOrderDetail>(`/api/v1/admin/pingan/orders/${encodeURIComponent(pinganUserId)}/${encodeURIComponent(orderId)}`)
  },
  pinganRuns() {
    return request<PinganCollectionRunRow[]>('/api/v1/admin/pingan/runs')
  },
  deleteCaptureDiagnosticImage(objectKey: string) {
    return request<{ ok: boolean }>(`/api/v1/admin/capture-diagnostic-images/${objectKey}`, { method: 'DELETE' })
  },

  // ───── 员工 ─────
  employees() {
    return request<EmployeeRow[]>('/api/v1/admin/employees')
  },

  // ───── 员工详情及子资源 ─────
  employeeDetail(id: number) {
    return request<EmployeeDetail>(`/api/v1/admin/employees/${id}`)
  },
  employeeOrders(id: number, search?: string) {
    return request<EmployeeOrderRow[]>(`/api/v1/admin/employees/${id}/orders${qs({ search })}`)
  },
  employeeMaterials(id: number, cursor?: string) {
    return request<CursorPage<MaterialItem>>(`/api/v1/admin/employees/${id}/materials${qs({ cursor })}`)
  },
  employeeCalls(id: number, cursor?: string) {
    return request<CursorPage<CallItem>>(`/api/v1/admin/employees/${id}/calls${qs({ cursor })}`)
  },
  employeeMaterialOrders(id: number) {
    return request<MaterialOrderGroup[]>(`/api/v1/admin/employees/${id}/material-orders`)
  },

  // ───── 订单 ─────
  orders(params: {
    cursor?: string
    search?: string
    employeeId?: number
    poolType?: string
    hasWechatMessage?: string
    hasWxworkMessage?: string
    hasRecording?: string
    createdFrom?: string
    createdTo?: string
  } = {}) {
    return request<CursorPage<OrderListItem>>(`/api/v1/admin/orders${qs(params)}`)
  },
  orderFull(id: number) {
    return request<OrderFull>(`/api/v1/admin/orders/${id}/full`)
  },
  reanalyzeOrder(id: number) {
    return request<{ ok: boolean; model: string | null }>(`/api/v1/admin/orders/${id}/ai-fields/reanalyze`, { method: 'POST', body: '{}' })
  },
  orderAiResult(id: number) {
    return request<{ latestRun: { status: string; createdAt: string; error: string | null } | null; result: { model: string; createdAt: string; completedAt: string | null; fields: Array<{ id: string; orderNo: string | null; label: string; value: string; status: string; evidence: unknown }> } | null }>(`/api/v1/admin/orders/${id}/ai-fields/result`)
  },

  // ───── 素材 ─────
  materials(
    params: { cursor?: string; employeeId?: number; orderId?: number; type?: string; search?: string } = {}
  ) {
    return request<CursorPage<MaterialItem>>(`/api/v1/admin/materials${qs(params)}`)
  },
  materialDetail(id: number) {
    return request<MaterialDetail>(`/api/v1/admin/materials/${id}`)
  },

  // ───── 微信/企微消息 ─────
  messages(
    params: {
      cursor?: string
      employeeId?: number
      channel?: string
      linked?: string
      search?: string
    } = {}
  ) {
    return request<CursorPage<AdminMessageItem>>(`/api/v1/admin/messages${qs(params)}`)
  },

  // ───── 通话 ─────
  calls(params: { cursor?: string; employeeId?: number; asrStatus?: string; linked?: string } = {}) {
    return request<CursorPage<CallItem>>(`/api/v1/admin/calls${qs(params)}`)
  },
  callRecordingUrl(id: number) {
    return request<{
      status?: 'ready' | 'transcoding' | 'failed'
      url: string | null
      expiresIn: number
      mimeType?: string
      format?: string
      browserPlayable?: boolean
      message?: string
    }>(`/api/v1/admin/calls/${id}/recording-url`)
  },

  // ───── 系统健康 ─────
  health() {
    return request<HealthInfo>('/api/v1/admin/health')
  },

  // ───── App 安装包发包与下载 ─────
  hyhomeOrderSite() {
    return request<HyhomeOrderSite | null>('/api/v1/admin/hyhome-order-site')
  },
  saveHyhomeOrderSite(site: HyhomeOrderSite) {
    return request<HyhomeOrderSite>('/api/v1/admin/hyhome-order-site', {
      method: 'PUT', body: JSON.stringify({ site })
    })
  },
  appInfo() {
    return request<{
      exists: boolean
      fileName?: string
      sizeBytes?: number
      sizeMb?: number
      updatedAt?: string
      downloadUrl?: string
      mobileDownloadUrl?: string
    }>('/api/v1/admin/app/info')
  },
  uploadApp(file: File) {
    const formData = new FormData()
    formData.append('file', file)
    return request<{ ok: boolean; message: string; downloadUrl: string }>('/api/v1/admin/app/upload', {
      method: 'POST',
      body: formData
    })
  }
}
