import { chat } from './gatewayClient.js'
import { WORKFLOW_EVENT_CODES, type WorkflowAnalysisEvent } from './orderBriefService.js'
import { formatShanghaiDateTime, parseShanghaiDateTime } from '../time/shanghaiTime.js'

export const ORDER_AI_FIELD_PROMPT_VERSION = 'order-fields-v10-escort-reschedule'

export type OrderAiSourceMessage = {
  id: number
  sourceRef?: string
  proofHospital?: string | null
  channel: string
  senderName: string | null
  senderId?: string | null
  direction?: string
  messageKind?: string
  sourceTypeCode?: string | null
  sourceItemIndex?: number | null
  contentText: string
  preparedEscortSummary?: string
  occurredAt: Date
}

export type OrderAiSourceCall = {
  id: number
  direction: string
  asrText: string | null
  startedAt: Date
}

export type OrderAiFieldCandidate = {
  huanyuOrderNo: string
  fieldCode: string
  fieldLabel: string
  value: string
  normalizedValue: unknown
  candidateType: 'new_or_confirmed' | 'change_candidate' | 'ambiguous'
  confidence: number
  requiresConfirmation: boolean
  // 仅保留可回溯的时间线来源 ID，避免在候选数据中重复存储沟通原文。
  evidence: Array<{ sourceId: string }>
}

export type OrderAiExtraction = {
  candidates: OrderAiFieldCandidate[]
  workflowEvents: WorkflowAnalysisEvent[]
  model: string
  raw: string
}

type DirectEscortSummary = { huanyuOrderNo: string; value: string; sourceRef: string; sourceRefs?: string[] }

export function resolveDirectEscortSummary(orderId: number, sourceOrderNo: string, orders: Array<{ orderNo: string; bOrderNo: string }>, messages: Array<{ linkedOrderId?: number | null; sourceRef: string; preparedEscortSummary?: string }>): DirectEscortSummary | undefined {
  const orderNos = [...new Set(orders.filter((item) => item.bOrderNo === sourceOrderNo).map((item) => item.orderNo))]
  if (orderNos.length !== 1) return undefined
  const summaries = messages.filter((item) => item.linkedOrderId === orderId && item.preparedEscortSummary)
  const values = [...new Set(summaries.map((item) => item.preparedEscortSummary?.trim()).filter((value): value is string => Boolean(value)))]
  if (!values.length) return undefined
  const sourceRefs = [...new Set(summaries.map((item) => item.sourceRef))]
  return { huanyuOrderNo: orderNos[0], value: values.join('\n\n'), sourceRef: sourceRefs[0], sourceRefs }
}

export function usePreparedEscortSummaries(candidates: OrderAiFieldCandidate[], messages: OrderAiSourceMessage[]): OrderAiFieldCandidate[] {
  const prepared = new Map(messages.filter((item) => item.preparedEscortSummary && item.sourceRef).map((item) => [item.sourceRef!, item.preparedEscortSummary!]))
  return candidates.flatMap((candidate) => {
    if (candidate.fieldCode !== 'escort_service_summary') return [candidate]
    const values = [...new Set(candidate.evidence.map((item) => prepared.get(item.sourceId)).filter((value): value is string => Boolean(value)))]
    if (!values.length) {
      // Escort summaries are optional and are prepared by the dedicated summary
      // pipeline. A model must never invent or paraphrase this field, and an
      // invalid summary candidate must not fail unrelated order-field extraction.
      console.warn('[order-ai-field] 拒绝未能唯一对应已提炼小结的候选', {
        huanyuOrderNo: candidate.huanyuOrderNo,
        evidenceSourceIds: candidate.evidence.map((item) => item.sourceId)
      })
      return []
    }
    const value = values.join('\n\n')
    return [{ ...candidate, value, normalizedValue: value }]
  })
}

/** 仅合并已由字段分析归属到同一寰宇单的小结；跨订单冲突的来源不自动使用。 */
export function mergeAssignedEscortSummaries(candidates: OrderAiFieldCandidate[], messages: OrderAiSourceMessage[]): OrderAiFieldCandidate[] {
  const summaries = candidates.filter((item) => item.fieldCode === 'escort_service_summary')
  const ordersBySource = new Map<string, Set<string>>()
  for (const candidate of summaries) for (const { sourceId } of candidate.evidence) {
    const orders = ordersBySource.get(sourceId) ?? new Set<string>()
    orders.add(candidate.huanyuOrderNo)
    ordersBySource.set(sourceId, orders)
  }
  const output = candidates.filter((item) => item.fieldCode !== 'escort_service_summary')
  for (const orderNo of new Set(summaries.map((item) => item.huanyuOrderNo))) {
    const assigned = summaries.filter((item) => item.huanyuOrderNo === orderNo && item.candidateType !== 'ambiguous')
    const refs = new Set(assigned.flatMap((item) => item.evidence.map((e) => e.sourceId)).filter((ref) => ordersBySource.get(ref)?.size === 1))
    const sources = messages.filter((item) => item.sourceRef && refs.has(item.sourceRef) && item.preparedEscortSummary?.trim())
    const values = [...new Set(sources.map((item) => item.preparedEscortSummary!.trim()))]
    if (!values.length || !assigned.length) continue
    const value = values.join('\n\n')
    output.push({ ...assigned[0], value, normalizedValue: value, confidence: Math.min(...assigned.map((item) => item.confidence)), requiresConfirmation: true,
      candidateType: assigned.some((item) => item.candidateType === 'change_candidate') ? 'change_candidate' : 'new_or_confirmed',
      evidence: [...new Set(sources.map((item) => item.sourceRef!))].map((sourceId) => ({ sourceId })) })
  }
  return output
}

export function addDirectEscortSummary(candidates: OrderAiFieldCandidate[], direct?: DirectEscortSummary): OrderAiFieldCandidate[] {
  if (!direct) return candidates
  return [...candidates.filter((candidate) => !(candidate.fieldCode === 'escort_service_summary' && candidate.huanyuOrderNo === direct.huanyuOrderNo)), {
    huanyuOrderNo: direct.huanyuOrderNo, fieldCode: 'escort_service_summary', fieldLabel: '陪诊服务小结',
    value: direct.value, normalizedValue: direct.value, candidateType: 'new_or_confirmed', confidence: 1,
    requiresConfirmation: true, evidence: (direct.sourceRefs ?? [direct.sourceRef]).map((sourceId) => ({ sourceId }))
  }]
}

export type OrderAiFieldDefinition = {
  code: string
  label: string
  /** AI 候选字段最终归属的业务系统；当前白名单只包含 ABI/寰宇侧服务执行字段。 */
  system?: 'ABI' | '泰康'
  services?: readonly string[]
  requiresConfirmation?: boolean
}

// 管理后台“订单 AI 分析配置”页与实际模型调用共用这份白名单，避免说明与执行逻辑漂移。
export const ORDER_AI_FIELD_DEFINITIONS: readonly OrderAiFieldDefinition[] = [
// 只保留“服务执行过程中才产生或需要确认”的字段。泰康已同步的人员、订单、
// 套餐、初始意向等基础资料不在这里；若沟通明确说变更，才以 change_candidate 返回。
  { code: 'document_no', label: '就诊人证件号码（仅沟通中明确提供时提取）', system: 'ABI', requiresConfirmation: true },
  { code: 'hospital', label: '最终确认医院' },
  { code: 'hospital_address', label: '医院地址/院区/候诊地址' },
  { code: 'department', label: '最终确认科室' },
  { code: 'doctor', label: '最终确认医生' },
  { code: 'recommended_schemes', label: '专员沟通中推荐的医院/医生备选方案列表', services: ['全流程', '全程门诊', '单次门诊', '电话问诊'] },
  { code: 'expert_level', label: '医生职称/专家级别' },
  { code: 'doctor_title', label: '沟通中明确提及的医生职称（主任医师/副主任医师）', services: ['全流程', '全程门诊', '单次门诊', '电话问诊', '住院', '挂号协助', 'MDT服务'] },
  { code: 'service_province', label: '服务就诊省份（明确提及时）' },
  { code: 'service_city', label: '服务就诊城市（明确提及时）' },
  { code: 'expert_type', label: '点名专家类型（普通专家/特殊专家）', services: ['全流程', '全程门诊', '单次门诊', '电话问诊', '住院'] },
  { code: 'special_expert_price', label: '点名专家价格', requiresConfirmation: true, services: ['全流程', '全程门诊', '单次门诊', '电话问诊', '住院'] },
  { code: 'special_expert_situation', label: '点名情况枚举', services: ['全流程', '全程门诊', '单次门诊', '电话问诊', '住院'] },
  { code: 'service_remark', label: '订单服务备注/注意事项' },
  { code: 'request_time', label: '需求时间（初次联系客户时间，无论接通与否）' },
  { code: 'response_time', label: '应答时间（与需求时间一致）' },
  { code: 'service_start_time', label: '启动服务时间（首次推荐医生或介入服务时间）' },
  { code: 'appointment_success_time', label: '预约反馈时间（挂号/预约成功后通知客户时间）' },
  { code: 'latest_ticket_time', label: '最晚取号时间（挂号单取号时间/就诊时段）', services: ['全流程', '全程门诊', '单次门诊', '电话问诊', 'MDT服务', '挂号协助'] },
  { code: 'registration_fee_amount', label: '挂号费金额', requiresConfirmation: true, services: ['全流程', '全程门诊', '单次门诊', '电话问诊', 'MDT服务', '挂号协助'] },
  { code: 'escort_name', label: '陪诊人员姓名', services: ['全流程', '全程门诊', '单次门诊', '电话问诊', 'MDT服务', '检查加急', '住院'] },
  { code: 'escort_phone', label: '陪诊联系电话', services: ['全流程', '全程门诊', '单次门诊', '电话问诊', 'MDT服务', '检查加急', '住院'] },
  { code: 'escort_service_summary', label: '陪诊服务小结', services: ['全流程', '全程门诊', '单次门诊', '电话问诊', 'MDT服务', '检查加急', '住院'] },
  { code: 'escort_records', label: '陪诊明细记录列表（支持多次陪诊）', services: ['全流程', '全程门诊', '单次门诊', '电话问诊', 'MDT服务', '检查加急', '住院'] },
  { code: 'order_status', label: '建议订单状态', requiresConfirmation: true },
  { code: 'inspection_item', label: '检查项目', services: ['检查加急'] },
  { code: 'inspection_booking_time', label: '检查预约时间', services: ['检查加急'] },
  { code: 'inspection_actual_time', label: '实际检查时间', services: ['检查加急'] },
  { code: 'inspection_location', label: '检查地点/候诊地址', services: ['检查加急'] },
  { code: 'inspection_notes', label: '检查注意事项/备注', services: ['检查加急'] },
  { code: 'inspection_appointment_success_time', label: '检查预约实际成功时间', services: ['检查加急'] },
  { code: 'special_inspection_situation', label: '特殊检查情况（特殊医院/非常规项目/其他）', services: ['检查加急'] },
  { code: 'special_inspection_price', label: '特殊检查项目价格', requiresConfirmation: true, services: ['检查加急'] },
  { code: 'outpatient_appointment_time', label: '门诊实际预约就诊时间', services: ['全流程', '全程门诊', '单次门诊', '电话问诊'] },
  { code: 'outpatient_booking_success_time', label: '门诊预约实际成功时间', services: ['全流程', '全程门诊', '单次门诊', '电话问诊'] },
  { code: 'hospitalization_appointment_time', label: '约住院时间', services: ['住院', '全流程'] },
  { code: 'admission_no', label: '住院单号', services: ['住院', '全流程'] },
  { code: 'actual_admission_time', label: '实际住院时间', services: ['住院', '全流程'] },
  { code: 'discharge_time', label: '出院时间', services: ['住院', '全流程'] },
  { code: 'admission_type', label: '住院类型', services: ['住院', '全流程'] },
  { code: 'diagnosis_result', label: '诊断结论', services: ['住院', '全流程'], requiresConfirmation: true },
  { code: 'icd10_code', label: 'ICD10编码', services: ['住院', '全流程'], requiresConfirmation: true },
  { code: 'admission_summary', label: '住院总结', services: ['住院', '全流程'] },
  { code: 'caregiver_start_time', label: '预计护工开启时间', services: ['住院护工协助'] },
  { code: 'caregiver_service_period', label: '护工服务起止时间', services: ['住院护工协助'] },
  { code: 'caregiver_feedback', label: '护工服务反馈', services: ['住院护工协助'] },
  { code: 'transport_origin', label: '接送出发地', services: ['就医接送'] },
  { code: 'transport_destination', label: '接送目的地', services: ['就医接送'] },
  { code: 'transport_service_time', label: '接送实际服务时间', services: ['就医接送'] },
  { code: 'transport_mode', label: '接送交通工具（火车/飞机/其他）', services: ['就医接送'] },
  { code: 'transport_summary', label: '接送服务备注', services: ['就医接送'] },
  { code: 'transport_origin_province', label: '实际出发地省', services: ['就医接送'] },
  { code: 'transport_origin_city', label: '实际出发地市', services: ['就医接送'] },
  { code: 'transport_origin_district', label: '实际出发地区', services: ['就医接送'] },
  { code: 'transport_origin_address', label: '实际出发地详细地址', services: ['就医接送'] },
  { code: 'transport_destination_province', label: '实际到达地省', services: ['就医接送'] },
  { code: 'transport_destination_city', label: '实际到达地市', services: ['就医接送'] },
  { code: 'transport_destination_district', label: '实际到达地区', services: ['就医接送'] },
  { code: 'transport_destination_address', label: '实际到达地详细地址', services: ['就医接送'] },
  { code: 'transport_distance', label: '接送起止距离档位', services: ['就医接送'] },
  { code: 'transport_same_city', label: '接送是否同城', services: ['就医接送'] },
  { code: 'transport_vehicle', label: '接送车型（商务车/救护车）', services: ['就医接送'] },
  { code: 'transport_escort_name', label: '接送陪诊人员姓名', services: ['就医接送'] },
  { code: 'transport_escort_phone', label: '接送陪诊联系电话', services: ['就医接送'] },
  { code: 'transport_ticket_amount', label: '接送累计购票金额', requiresConfirmation: true, services: ['就医接送'] },
  { code: 'mdt_diagnosis', label: '疾病诊断', services: ['MDT服务'], requiresConfirmation: true },
  { code: 'mdt_disease_summary', label: '疾病简介', services: ['MDT服务'] },
  { code: 'mdt_expert_advice', label: '专家咨询建议', services: ['MDT服务'] },
  { code: 'revisit_time', label: '复诊时间', services: ['全程门诊', '全流程'] }
]

export const ORDER_AI_PROMPT_RULES = [
  '你是医疗服务订单的结构化业务执行信息提取助手。',
  '沟通记录按申请号采集；同一申请下可能有多个 B 端订单，每个 B 端订单又可能有多个寰宇服务单。必须按时间线把信息分段，并为每条服务字段/事件选择一个给定的寰宇订单号。',
  '寰宇服务单号只能从本次提供的候选列表中选择，禁止编造。不同服务单之间不得串用字段或流程事件。根据订单日期、服务类型、初诊/复诊表达和前后时间线归属；证据不足以确定某个寰宇服务单时，不输出该字段或事件。',
  '订单基础资料已由泰康同步，不重复提取姓名、证件、联系人、套餐、订单号、初始就医意向或内部人员。',
  '只提取沟通后新增、变更或明确确认的服务执行信息，且只能返回给定字段白名单中的 field_code。',
  '【时间字段业务提取准则】：',
  '1. 需求时间(request_time)：服务人员初次联系客户的时间（企微首条发送消息或首次拨打电话的时间点，无论是否接通成功）。',
  '2. 应答时间(response_time)：与 request_time 完全保持一致。',
  '3. 启动服务时间(service_start_time)：企微或电话中，服务人员首次给客户推荐医生、医院方案或正式展开具体服务介入的时间点。',
  '4. 预约反馈时间(appointment_success_time)：挂号或预约成功后，服务人员在企微/短信/电话中向客户发送预约结果通知/挂号截图/就诊确认的时间点。',
  '5. 最晚取号时间(latest_ticket_time)：挂号单/预约凭证上载明的最晚取号时间或预约看诊时段起始时间（格式 YYYY-MM-DD HH:mm:ss）。',
  '陪诊日期仅输出到 escort_records 的 service_date：依据挂号凭证或明确的服务通知、派单、预约通知中的就诊或检查日期，并引用对应来源 ID。注意订单归属，不得串用其他订单；无年份时仅在结合消息日期能确定年份时补全年份。通话、普通聊天、可预约时间、举例、计划或待确认日期均不能作为日期依据。原文只明确日期时输出 00:00:00。无合格依据时日期留空。',
  '有明确改期时，service_date 输出改期后的日期，previous_service_date 输出原日期；未确定或拟议的改期不能作为确定日期。',
  '【陪诊人员信息与多次/多阶段陪诊识别准则（支持门诊+检查多次陪诊）】：',
  '1. 渠道优先级铁律：若在【企业微信（企微 / wxwork）】消息中识别/派发了陪诊人员（escort_name、escort_phone），必须 100% 优先以企微中的陪诊人员信息为准（企微为官方正式协同调度渠道，具有最高权威性，直接覆盖微信中可能存在的旧/初版陪诊人）。企微未提及/未分配时，才以微信派单模板为准兜底。',
  '2. 多次/多阶段陪诊识别：同一个工单可能包含多天或多次陪诊（例如：今天普通门诊就医陪诊，次日专项检查加急陪诊，后续复诊陪诊等）。',
  '3. 有明确就诊日期或陪诊派单时提取 escort_records；先有日期后派人时应在同一条明细中补齐，人员未确定可以为空。仅有明确证据表明同一次服务改期时更新原日期；不同日期没有明确改期关系则分别列出。normalized_value 必须为 JSON 数组，每项包含：',
  '   - sequence：序号字符串（如 "1", "2"）',
  '   - service_date：陪诊服务时间（格式 YYYY-MM-DD HH:mm:ss；原文只明确日期时填 00:00:00）',
  '   - previous_service_date：仅有明确证据表明同一次服务从原日期改期时填写原日期，否则留空；证据必须包含原日期、新日期及明确改期表述',
  '   - escort_name：陪诊人员真实姓名',
  '   - escort_phone：陪诊人员联系电话（若未提及可为空字符串）',
  '   - service_scene：服务场景说明（如"门诊陪诊"、"检查陪诊"、"复诊陪诊"等）',
  '   同时 escort_records 的 value 输出所有陪诊安排的汇总描述文本。',
  '4. escort_name、escort_phone 保持与第 1 次陪诊信息一致，确保向下兼容。',
  '5. 若沟通记录中出现了包含“渠道/订单号/就诊人/陪诊人/陪诊人电话”的标准派单/预约通知模板卡片，按上述渠道优先级提取，escort_name 与 escort_phone 置信度设为高（confidence >= 0.95），并引用对应渠道的派单消息作为证据。',
  '6. 每条“已提炼的陪诊服务小结”分别判断其所属寰宇服务单；仅在归属明确时为每条小结单独输出一条 escort_service_summary 候选，并引用该消息的来源 ID。归属不明时不输出。不要改写小结；其他仅提到陪诊小结的消息不得当作已提炼结果。',
  '6. 若在通话录音或其他非正式聊天中口头提及过其他陪诊人，一律以企微（或微信兜底）的正式派单模板为准覆盖。',
  '“计划、想约、正在约、可能”不是完成；只有明确已挂号、预约成功、已检查、已住院、已出院、已陪诊、已复诊、已明确确认取消等事实才可输出步骤事件。',
  '【服务取消事件(service_cancelled)识别铁律（极其严谨）】：',
  '1. 必须有双方明确达成一致确认取消就医服务、退单或服务终止解散群聊的确凿事实证据，才能输出 service_cancelled 事件！',
  '2. 典型触发场景：',
  '   - 服务人员在企微/微信中正式向客户发送取消确认通知（例如：“如刚才电话沟通，此次就医服务取消”、“本次服务到此结束……群就解散了”等）；',
  '   - 客户在聊天或电话录音中明确提出退单取消（例如：“这次不看了，帮我退单/取消吧”、“家里有事不去看了，服务取消吧”），且服务人员已应答确认；',
  '   - 双方在通话录音中明确沟通并达成一致意见取消本次就医服务。',
  '3. 严禁误判禁令（防误判原则）：',
  '   - 严禁将客户犹豫口吻、假设性询问、暂缓商量或改期看诊误判为取消（例如：“如果挂不上我就取消”、“可能去不了了看看情况”、“能不能换个时间再看”等绝对不是取消）；',
  '   - 严禁将单次退号/挂号未成但后续继续沟通其他医院/医生/时段的行为误判为整单取消；',
  '   - 只有百分之百确认整单就医服务彻底终止取消时才可输出 service_cancelled，证据必须引用载明取消事实的具体消息#ID或通话#ID及原文短句。',
  '若信息不能确定属于当前服务类型，返回 ambiguous 字段候选且 requires_confirmation=true；不得输出自动流转事件。',
  '金额、诊断、ICD10 必须 requires_confirmation=true。',
  '【医院、科室、医生提取与缺失规范（极其重要）】：',
  '同一寰宇订单只能输出一组医院、医院地址、科室和医生；即使多次就诊也必须属于同一家医院和同一医生。整组字段必须有同一条素材作为共同证据，不得拼接不同素材；素材未明确的字段不输出。',
  '1. 多个备选方案(recommended_schemes)：仅当服务专员在沟通中明确向客户推荐/提出了一个或多个医院、科室、医生组合时提取；客户单方面表达的偏好、尚未确定的讨论以及模型自行推荐都不算专员推荐。normalized_value 必须是数组，每项为 { province, city, hospital, department, doctor, evidence_source_id }，没有明确提到的字段填空字符串。不同医院或不同医生的方案分别成项，不要合并；每项都必须有对应来源 ID。若没有明确推荐，绝不输出该候选。',
  '2. 缺失与未定信息全量置空原则：若沟通记录中未提及、或者处于“未定、待商量、不知道去哪、不确定挂哪个、随便哪个医生都行”等状态，绝不要生成该字段候选！严禁输出任何“未明确”、“未知”、“暂无”、“待定”、“无”、“待确认”、“不详”、“/”等占位词。',
  '3. 最终确认医院(hospital)：按证据提取医院名称。挂号凭证有联网查询医院结果时使用该结果；否则保留凭证医院原文，包括院区名称，不得自行猜测或补全医院全称。',
  '4. 最终确认科室(department)：必须输出正规医学临床二级学科名称（例：“心内”输出为“心血管内科”；“消化”输出为“消化内科”；“皮科”输出为“皮肤科”）。若仅提及“大夫科室”或不明确具体专科，严禁输出，保持不提取。',
  '5. 最终确认医生(doctor)：仅提取医生的纯真实姓名（包括普通中文名、少数民族多字或带间隔号姓名如“买买提·艾力”、以及外籍/合资医院的外文名如“Smith”或“大卫”等），自动剥离前缀后缀称谓（如“李医生/张主任/王大夫”只提取“李XX”、“张XX”）。未明确具体医生姓名时（如仅提及“找专家挂号”），严禁输出“专家”、“主任”或“未明确”，医生字段必须保持不提取。',
  '6. 医生多点执业/外院坐诊地点锚定：若专家来自外院但本次在另一家医院特需坐诊（如“协和张主任在天坛普华医院坐诊”），【最终确认医院(hospital)】必须提取本次实际就诊履约的物理医院（如“北京天坛普华医院”），绝不得填错为专家的原编制医院；医生提取真实姓名，并在【服务备注(service_remark)】中载明坐诊背景。',
  '7. 专家级别(expert_level)是医生的档案属性由医生主档联动带出，若已有明确具体医生，不要单独提取专家级别；仅未提及具体医生时才可提取标准枚举之一（知名专家、主任医师、副主任医师、主治医师、住院医师），绝不得包含“教授/博士”等非标教学称谓。',
  '时间字段统一输出 YYYY-MM-DD HH:mm:ss；陪诊服务时间仅明确日期时可补 00:00:00，其他未知时分秒不得编造。没有明确值的字段不要输出。',
  'B端预约字段严格区分：appointment_success_time 是成功后通知客户的反馈时间；outpatient_booking_success_time 与 inspection_appointment_success_time 是预约实际成功的时间。没有明确发生时间时不要互相代填。',
  'B端接送字段严格区分实际出发地与实际到达地、交通工具与车型。transport_mode 只能取火车/飞机/其他，transport_vehicle 只能取商务车/救护车；transport_distance 只能取 100-200Km、50-100Km、30-50Km、20-30Km、10-20Km、5-10Km、0-5Km；transport_same_city 只能取是/否。地址、省市区仅在原文明确时提取。',
  'special_inspection_situation 只取特殊医院、非常规项目、其他；没有明确特殊情况时不要输出。人员姓名和电话必须有明确指派证据，不能由当前登录人或订单联系人推断。',
  '点名专家字段只接受明确提到的类型、价格和点名原因；expert_type 只取普通专家/特殊专家，special_expert_situation 只取表单已有枚举。价格必须保留原金额并要求人工确认。service_province/service_city 只提取本次就医服务地点，不得把客户居住地当作服务地点。',
  'doctor_title 与 expert_level 含义不同：doctor_title 只提取沟通原文明说的主任医师或副主任医师，即使同时提到了医生姓名也要提取；不得由医生姓名推断。',
  '每个候选都必须提供消息#ID或通话#ID作为 evidence.source_id；禁止在 evidence 中输出 quote、原文或原文摘要；只输出合法 JSON。',
  '【建议订单状态(order_status)识别准则（输出为候选建议，必须人工确认）】：',
  '1. 适用状态枚举仅限：已完成、待跟进、待预约、待交付、预约完成待支付、已取消。',
  '2. “已完成”识别要求（极其严谨，必须有确凿事实证据）：',
  '   - 必须有沟通记录或通话录音明确证实本次就医全流程履约已彻底结束（例如：陪诊/门诊已完成且患者已顺利就医返程，服务人员发送了就诊结束总结/回访/感谢确认，或双方明确确认“本次服务已全部完成/结束”）；',
  '   - 严禁将预约成功、仅完成挂号或单次门诊看诊后仍有后续检查/复诊计划的情况误判为“已完成”；',
  '   - 必须 requires_confirmation=true，并引用证明服务彻底结束的具体消息或通话原文作为 evidence。',
  '【时区基准】：沟通时间线中的所有消息和通话时间均为中国东八区北京时间，提取的时间字段务必保持一致。',
  '【原生消息元数据】：微信/企微消息的方向、标准化类型和来源类型码来自采集数据，必须按输入原样作为判断依据；方向为 unknown 时不得推断成客户或专员。'
] as const

export const ORDER_AI_PROMPT_INPUTS = [
  '当前 B 端订单及申请号下全部关联 B 端订单、寰宇服务单候选号与服务类型',
  '允许提取字段：申请内候选服务类型对应字段白名单的并集；每个结果必须标明寰宇订单号',
  '当前已保存正式值：仅用于判断变更，模型不得照搬',
  '申请号下沟通时间线：微信/企微的准确消息发生时间、采集方向、标准化消息类型、原始类型码、合并消息序号、文本与附件元数据，以及已完成转写的通话录音；不向模型提供系统采集时间'
] as const

export const ORDER_AI_OUTPUT_DESCRIPTION = {
  candidate: 'field_candidates：字段编码、候选值、标准化值、候选类型、置信度、是否需要人工确认、消息/通话证据。',
  event: `workflow_events：仅在沟通明确证明完成或确认时输出，事件编码限定为 ${WORKFLOW_EVENT_CODES.join('、')}。`
} as const

function fieldsFor(serviceType: string): readonly OrderAiFieldDefinition[] {
  return ORDER_AI_FIELD_DEFINITIONS.filter((field) => !field.services || field.services.includes(serviceType))
}

function fmt(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  // 显式锁定中国东八区（UTC+8），保证无论运行环境为何时区输出皆一致
  const b = new Date(date.getTime() + 8 * 3600 * 1000)
  return `${b.getUTCFullYear()}-${pad(b.getUTCMonth() + 1)}-${pad(b.getUTCDate())} ${pad(b.getUTCHours())}:${pad(b.getUTCMinutes())}`
}

function directionLabel(value: string): string {
  switch (value) {
    case 'incoming': return '客户'
    case 'outgoing': return '专员'
    case 'system': return '系统'
    case 'unknown': return '未知'
    default: return `未识别(${value})`
  }
}

function timeline(messages: OrderAiSourceMessage[], calls: OrderAiSourceCall[]): string {
  const entries = [
    ...messages.map((m) => {
      const metadata = [
        m.direction ? `方向=${m.direction}（${directionLabel(m.direction)}）` : null,
        m.messageKind ? `类型=${m.messageKind}` : null,
        m.sourceTypeCode ? `来源类型码=${m.sourceTypeCode}` : null,
        m.sourceItemIndex != null ? `合并序号=${m.sourceItemIndex}` : null
      ].filter((value): value is string => Boolean(value)).join('；')
      const sender = m.senderName?.trim() ? `发送人=${m.senderName.trim()}` : null
      const senderId = m.senderId?.trim() ? `发送人ID=${m.senderId.trim()}` : null
      const header = [m.channel, metadata, sender, senderId].filter(Boolean).join('；')
      return { at: m.occurredAt, line: `[${m.sourceRef ?? `消息#${m.id}`} ${fmt(m.occurredAt)} ${header}] ${m.contentText.replace(/\s+/g, ' ').trim()}` }
    }),
    ...calls.filter((c) => (c.asrText ?? '').trim()).map((c) => ({ at: c.startedAt, line: `[通话#${c.id} ${fmt(c.startedAt)} ${c.direction === 'out' ? '去电' : '来电'}] ${(c.asrText ?? '').replace(/\s+/g, ' ').trim()}` }))
  ].filter((item) => item.line.trim())
  entries.sort((a, b) => a.at.getTime() - b.at.getTime())
  return entries.map((item) => item.line).join('\n')
}

function parseObject(content: string): Record<string, unknown> {
  const trimmed = content.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw new Error('字段提取模型未返回完整 JSON，未覆盖已有候选')
  }
  try {
    return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    throw new Error('字段提取模型返回的 JSON 无法解析，未覆盖已有候选')
  }
}

function stringValue(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

/** 陪诊服务时间统一为数据库和 datetime-local 共用的秒级格式。 */
function normalizeEscortServiceDateTime(value: string): string {
  if (/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(value.trim())) {
    const parsed = parseShanghaiDateTime(value)
    if (!Number.isNaN(parsed.getTime())) return formatShanghaiDateTime(parsed)
  }
  const match = value.trim().match(/^(\d{4})[-/.]?(\d{1,2})[-/.]?(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/)
  if (!match) return value.trim()
  const [, year, month, day, hour = '00', minute = '00', second = '00'] = match
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')} ${hour.padStart(2, '0')}:${minute.padStart(2, '0')}:${second.padStart(2, '0')}`
}

function normalizeEscortRecordsDateTime(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const record = item as Record<string, unknown>
    const serviceDate = stringValue(record.service_date ?? record.serviceDate)
    if (!serviceDate) return record
    return { ...record, service_date: normalizeEscortServiceDateTime(serviceDate) }
  })
}

export function normalizeCandidates(raw: unknown, allowed: Map<string, OrderAiFieldDefinition>, huanyuOrderNos: Set<string>, messages: OrderAiSourceMessage[]): OrderAiFieldCandidate[] {
  const sources = new Map(messages.map((message) => [message.sourceRef ?? `消息#${message.id}`, message]))
  const datePatternFor = (date: string, source?: OrderAiSourceMessage): RegExp | null => {
    const match = date.match(/^(\d{4})-(\d{2})-(\d{2})/)
    if (!match) return null
    const [, year, month, day] = match
    const full = `${year}\\s*[-/.年]\\s*0?${Number(month)}\\s*[-/.月]\\s*0?${Number(day)}(?:日|号|(?!\\d))`
    const sourceTime = source?.occurredAt?.getTime()
    const targetTime = Date.parse(`${year}-${month}-${day}T00:00:00+08:00`)
    if (sourceTime === undefined || !Number.isFinite(sourceTime) || !Number.isFinite(targetTime) || Math.abs(targetTime - sourceTime) > 31 * 86400000) return new RegExp(full)
    return new RegExp(`(?:${full}|(?<![\\d年./-])0?${Number(month)}\\s*月\\s*0?${Number(day)}(?:日|号))`)
  }
  const uncertain = /待确认|尚未确定|未确定|未确认|待定|拟定|计划|可能|预计|可预约|备选|例如|举例|拟改|拟调整|暂定/
  const dateLines = (date: string, sourceId: string): string[] => {
    const message = sources.get(sourceId)
    const pattern = datePatternFor(date, message)
    if (!message || !pattern) return []
    const content = message.contentText
    const proof = message.messageKind === 'registration_proof' && !content.includes('独立就诊签到记录素材')
    const notice = /(?:就诊人|客户|患者)/.test(content) && /医院/.test(content) && /陪诊(?:人|电话)/.test(content) && /(?:就诊|看诊|预约|服务|检查)(?:日期|时间)/.test(content)
    const template = /(?:渠道|订单号|申请号)/.test(content) && /(?:就诊人|客户|患者)/.test(content) && /(?:就诊|看诊|预约|服务|检查)(?:日期|时间)/.test(content)
    if (!proof && !template && !notice) return []
    if (/(?:就诊|看诊|陪诊|预约|日期|改期)(?:日期|时间|状态)?\s*[：:]\s*(?:待确认|未确认|待定|暂定)/.test(content)) return []
    return content.split(/[\n；;]/).filter(line => {
      if (uncertain.test(line)) return false
      const match = pattern.exec(line)
      if (!match) return false
      const prefix = line.slice(0, match.index)
      if (/\d{4}\s*年\s*$/.test(prefix)) return false
      return /(?:就诊|看诊|陪诊|服务|预约|检查)(?:日期|时间|时段)\s*[：:=]?\s*(?:从|为|是)?\s*$/.test(prefix) || /(?:改期至|改期到|改期为|改到|改为|改至|更改为|调整到|调整为|调整至)\s*[：:=]?\s*$/.test(prefix)
    })
  }
  const supportedDate = (date: string, evidence: Array<{ sourceId: string }>): boolean => {
    return evidence.some(({ sourceId }) => dateLines(date, sourceId).length > 0)
  }
  if (!Array.isArray(raw)) return []
  const latest = new Map<string, OrderAiFieldCandidate>()
  const hospitalCandidates: OrderAiFieldCandidate[] = []
  const summaries: OrderAiFieldCandidate[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const huanyuOrderNo = stringValue(record.huanyu_order_no)
    if (!huanyuOrderNo || !huanyuOrderNos.has(huanyuOrderNo)) continue
    const fieldCode = stringValue(record.field_code)
    const definition = fieldCode ? allowed.get(fieldCode) : null
    const rawValue = stringValue(record.value)
    let value = rawValue
    if (!definition || !value) continue
    // 拦截任何占位废词，严禁进入候选池与下游业务流程
    if (/^(未明确|未知|暂无|无|待定|待确认|不详|空|none|null|undefined|\/|-)$/i.test(value.trim())) {
      continue
    }
    const candidateType = record.candidate_type === 'change_candidate' || record.candidate_type === 'ambiguous'
      ? record.candidate_type
      : 'new_or_confirmed'
    const parsedConfidence = Number(record.confidence)
    const confidence = Number.isFinite(parsedConfidence) ? Math.max(0, Math.min(1, parsedConfidence)) : 0
    const evidence = Array.isArray(record.evidence)
      ? record.evidence.flatMap((entry) => {
          if (!entry || typeof entry !== 'object') return []
          const source = entry as Record<string, unknown>
          const sourceId = stringValue(source.source_id)
          return sourceId ? [{ sourceId }] : []
        }).slice(0, 5)
      : []
    if (evidence.length === 0) continue

    if (fieldCode === 'hospital') {
      const proofSources = evidence.map(e => sources.get(e.sourceId)).filter(source => source && source.proofHospital !== undefined)
      const proofNames = [...new Set(proofSources.map(source => source!.proofHospital).filter((name): name is string => Boolean(name)))]
      if (proofSources.length && (proofNames.length !== 1 || proofSources.some(source => !source!.proofHospital))) continue
      if (proofNames.length === 1) value = proofNames[0]!
    }

    let normalizedValue: unknown = record.normalized_value ?? value
    if (['escort_records', 'recommended_schemes'].includes(fieldCode!) && typeof normalizedValue === 'string') {
      try {
        normalizedValue = JSON.parse(normalizedValue)
      } catch {
        // ignore
      }
    }
    if (fieldCode === 'escort_records') {
      normalizedValue = normalizeEscortRecordsDateTime(normalizedValue)
      if (Array.isArray(normalizedValue)) normalizedValue = normalizedValue.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item
        const row = item as Record<string, unknown>
        const date = stringValue(row.service_date ?? row.serviceDate)
        const time = date?.match(/^\d{4}-\d{2}-\d{2}\s+(\d{2}):(\d{2})(?::(\d{2}))?/)
        // AI 经常只输出日期。仅当引用消息中的人员与当前明细一致，且同日时刻唯一时补齐。
        const escortName = stringValue(row.escort_name ?? row.escortName)
        const escortPhone = stringValue(row.escort_phone ?? row.escortPhone)
        const explicitTimes = new Set<string>()
        if (date && time && time[1] === '00' && time[2] === '00' && (!time[3] || time[3] === '00')) {
          for (const { sourceId } of evidence) {
            const source = sources.get(sourceId)
            if (!source || !escortName || !escortPhone || !source.contentText.includes(escortName) || !source.contentText.includes(escortPhone)) continue
            const pattern = datePatternFor(date, source)
            if (!pattern) continue
            for (const line of dateLines(date, sourceId)) {
              const match = pattern.exec(line)
              const found = match && line.slice(match.index + match[0].length).match(/^\s*(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?(?:\D|$)/)
              if (found && Number(found[1]) < 24 && Number(found[2]) < 60 && Number(found[3] ?? '0') < 60) explicitTimes.add(`${found[1].padStart(2, '0')}:${found[2]}:${found[3] ?? '00'}`)
            }
          }
        }
        const hasTimeEvidence = time && evidence.some(({ sourceId }) => {
          const pattern = datePatternFor(date!, sources.get(sourceId))
          const timePattern = new RegExp(`^\\s*(?:[T ]|[（(]){0,3}0?${Number(time[1])}[:：]${time[2]}(?:[:：]${time[3] ?? '00'})?(?:\\D|$)`)
          const lines = dateLines(date!, sourceId)
          if (!pattern || !lines.length) return false
          if (lines.some(line => { const match = pattern.exec(line); return match && timePattern.test(line.slice(match.index + match[0].length)) })) return true
          const content = sources.get(sourceId)?.contentText ?? ''
          const dates = content.match(/\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}(?:日|号)?/g) ?? []
          const labeledTimes = content.split(/[\n；;]/).flatMap(line => {
            if (uncertain.test(line)) return []
            const match = line.match(/(?:就诊|看诊|陪诊|服务|预约|检查)(?:时间|时段)\s*[：:=]\s*(\d{1,2}[:：]\d{2}(?::\d{2})?)(?:\D|$)/)
            return match ? [match[1]] : []
          })
          return dates.length === 1 && labeledTimes.length === 1 && timePattern.test(labeledTimes[0])
        })
        const previous = stringValue(row.previous_service_date ?? row.previousServiceDate)
        const hasChangeEvidence = previous && date && evidence.some(({ sourceId }) => {
          const source = sources.get(sourceId)
          const oldPattern = datePatternFor(previous)
          const newPattern = datePatternFor(date)
          if (!source || !oldPattern || !newPattern || uncertain.test(source.contentText) || !supportedDate(previous, [{ sourceId }]) || !supportedDate(date, [{ sourceId }])) return false
          const oldMatch = oldPattern.exec(source.contentText)
          if (!oldMatch) return false
          const afterOld = source.contentText.slice(oldMatch.index + oldMatch[0].length)
          const newMatch = newPattern.exec(afterOld)
          if (!newMatch) return false
          return /改期|改到|改为|改至|更改为|调整到|调整为|调整至/.test(afterOld.slice(0, newMatch.index))
        })
        return { ...row, ...(date && !supportedDate(date, evidence) ? { service_date: '', serviceDate: '' } : explicitTimes.size === 1 ? { service_date: `${date!.slice(0, 10)} ${[...explicitTimes][0]}`, serviceDate: '' } : time && !hasTimeEvidence ? { service_date: `${date!.slice(0, 10)} 00:00:00`, serviceDate: '' } : {}), ...(!hasChangeEvidence ? { previous_service_date: '', previousServiceDate: '' } : {}) }
      })
    }
    if (fieldCode === 'recommended_schemes') {
      if (!Array.isArray(normalizedValue)) continue
      const normalizedSchemes = (normalizedValue as unknown[]).flatMap((entry): Array<Record<string, string>> => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
        const scheme = entry as Record<string, unknown>
        const normalized = Object.fromEntries(['province', 'city', 'hospital', 'department', 'doctor'].map((key) => [key, stringValue(scheme[key]) ?? ''])) as Record<string, string>
        normalized.evidence_source_id = stringValue(scheme.evidence_source_id) ?? ''
        if (!normalized.hospital && !normalized.doctor) return []
        return [normalized]
      })
      if (!normalizedSchemes.length) continue
      normalizedValue = normalizedSchemes
    }

    const candidate: OrderAiFieldCandidate = {
      huanyuOrderNo,
      fieldCode: fieldCode!,
      fieldLabel: definition.label,
      value: fieldCode === 'escort_records' && Array.isArray(normalizedValue)
        ? JSON.stringify(normalizedValue).slice(0, 2000)
        : fieldCode === 'escort_service_summary' ? value : value.slice(0, 2000),
      normalizedValue,
      candidateType,
      confidence,
      requiresConfirmation: definition.requiresConfirmation || record.requires_confirmation === true || candidateType !== 'new_or_confirmed',
      evidence
    }
    if (['hospital', 'hospital_address', 'department', 'doctor'].includes(fieldCode!)) hospitalCandidates.push(candidate)
    else if (fieldCode === 'escort_service_summary') summaries.push(candidate)
    else latest.set(`${huanyuOrderNo}:${fieldCode}`, candidate)
  }

  for (const orderNo of huanyuOrderNos) {
    const group = hospitalCandidates.filter(candidate => candidate.huanyuOrderNo === orderNo)
    const best = (items: OrderAiFieldCandidate[]): OrderAiFieldCandidate | undefined => {
      if (!items.length) return undefined
      const highest = Math.max(...items.map(item => item.confidence))
      const winners = items.filter(item => item.confidence === highest)
      if (new Set(winners.map(item => item.value.trim())).size > 1) return undefined
      return [...winners].sort((a, b) => {
        const support = (item: OrderAiFieldCandidate) => group.filter(other => other.evidence.some(e => e.sourceId === item.evidence[0]?.sourceId)).length
        return support(b) - support(a)
      })[0]
    }
    let hospital = best(group.filter(candidate => candidate.fieldCode === 'hospital'))
    if (!hospital) {
      const related = best(group.filter(candidate => candidate.fieldCode !== 'hospital'))
      const proofName = related && sources.get(related.evidence[0]?.sourceId ?? '')?.proofHospital
      if (related && proofName) hospital = { ...related, fieldCode: 'hospital', fieldLabel: '最终确认医院', value: proofName, normalizedValue: proofName }
    }
    const source = hospital?.evidence[0]?.sourceId ?? best(group.filter(candidate => candidate.fieldCode !== 'hospital'))?.evidence[0]?.sourceId
    if (!source) continue
    if (hospital) latest.set(`${orderNo}:hospital`, hospital)
    for (const code of ['hospital_address', 'department', 'doctor']) {
      const candidate = best(group.filter(item => item.fieldCode === code && item.evidence.some(e => e.sourceId === source)))
      if (candidate) latest.set(`${orderNo}:${code}`, candidate)
    }
  }
  return [...latest.values(), ...summaries]
}

function normalizeEvents(raw: unknown, huanyuOrderNos: Set<string>): WorkflowAnalysisEvent[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const value = item as Record<string, unknown>
    const code = stringValue(value.code)
    const evidence = stringValue(value.evidence)
    const huanyuOrderNo = stringValue(value.huanyu_order_no)
    return code && evidence && huanyuOrderNo && huanyuOrderNos.has(huanyuOrderNo) && (WORKFLOW_EVENT_CODES as readonly string[]).includes(code)
      ? [{ code: code as WorkflowAnalysisEvent['code'], evidence: evidence.slice(0, 1000), huanyuOrderNo }]
      : []
  })
}

export async function extractOrderServiceFields(input: {
  model: string
  provider: 'dashscope' | 'deepseek'
  orderId: number
  applicationNo: string | null
  serviceType: string
  huanyuOrders?: Array<{ orderNo: string; serviceType?: string | null }>
  currentValues: Record<string, unknown>
  messages: OrderAiSourceMessage[]
  calls: OrderAiSourceCall[]
  directEscortSummary?: DirectEscortSummary
}): Promise<OrderAiExtraction> {
  const allowedByCode = new Map<string, OrderAiFieldDefinition>()
  for (const serviceType of new Set([input.serviceType, ...(input.huanyuOrders ?? []).map((order) => order.serviceType).filter((value): value is string => Boolean(value))])) {
    for (const field of fieldsFor(serviceType)) allowedByCode.set(field.code, field)
  }
  const allowedFields = [...allowedByCode.values()]
  const allowedMap = new Map(allowedFields.map((field) => [field.code, field]))
  const sourceTimeline = timeline(input.messages, input.calls)
  const system = [
    ...ORDER_AI_PROMPT_RULES,
    'JSON 格式：',
    JSON.stringify({
      field_candidates: [
        { huanyu_order_no: '必须是候选列表中的准确单号', field_code: '白名单字段', value: '候选值', normalized_value: '可选标准化值', candidate_type: 'new_or_confirmed | change_candidate | ambiguous', confidence: 0.0, requires_confirmation: false, evidence: [{ source_id: '消息#123、原生消息#123 或 通话#456' }] },
        { field_code: 'recommended_schemes', value: '识别到2条专员推荐方案', normalized_value: [{ province: '北京市', city: '北京市', hospital: '北京协和医院', department: '心内科', doctor: '张医生', evidence_source_id: '通话#456' }, { province: '上海市', city: '上海市', hospital: '瑞金医院', department: '心内科', doctor: '李医生', evidence_source_id: '消息#123' }], candidate_type: 'new_or_confirmed', confidence: 0.9, requires_confirmation: true, evidence: [{ source_id: '通话#456' }] },
        { field_code: 'escort_records', value: '共识别到2次陪诊：1. 2026-09-28 00:00:00 张三(门诊陪诊)；2. 2026-09-29 00:00:00 李四(检查陪诊)', normalized_value: [{ sequence: '1', service_date: '2026-09-28 00:00:00', escort_name: '张三', escort_phone: '13800000001', service_scene: '门诊陪诊' }, { sequence: '2', service_date: '2026-09-29 00:00:00', escort_name: '李四', escort_phone: '13900000002', service_scene: '检查陪诊' }], candidate_type: 'new_or_confirmed', confidence: 0.95, requires_confirmation: false, evidence: [{ source_id: '消息#123' }] }
      ],
      workflow_events: [{ huanyu_order_no: '必须是候选列表中的准确单号', code: WORKFLOW_EVENT_CODES.join(' | '), evidence: '明确完成或确认的原文事实' }]
    })
  ].join('\n')
  const user = [
    `【当前订单】订单ID=${input.orderId}；申请号=${input.applicationNo || '无'}；服务类型=${input.serviceType}`,
    `【允许归属的寰宇服务订单】${JSON.stringify(input.huanyuOrders ?? [])}。每条字段候选和服务事件都必须填写 huanyu_order_no。`,
    `【本单允许提取字段】${allowedFields.map((field) => `${field.code}（${field.label}）`).join('；')}`,
    `【当前已保存正式值，仅用于判断变更，不得照搬】${JSON.stringify(input.currentValues)}`,
    ...(input.directEscortSummary ? [`【已确定的小结归属】${input.directEscortSummary.huanyuOrderNo} 的陪诊小结已由程序确定，禁止输出此订单的 escort_service_summary；程序将直接保存该小结。`] : []),
    `【申请号下沟通时间线】\n${sourceTimeline || '（无可分析的企微、微信或已转写通话）'}`
  ].join('\n\n')
  const result = await chat([{ role: 'system', content: system }, { role: 'user', content: user }], { temperature: 0, maxTokens: 10000, model: input.model, provider: input.provider })
  const parsed = parseObject(result.content)
  const directRefs = new Set(input.directEscortSummary?.sourceRefs ?? (input.directEscortSummary ? [input.directEscortSummary.sourceRef] : []))
  const normalized = normalizeCandidates(parsed.field_candidates, allowedMap, new Set((input.huanyuOrders ?? []).map((order) => order.orderNo)), input.messages)
    .filter((candidate) => !(input.directEscortSummary && candidate.fieldCode === 'escort_service_summary' && candidate.huanyuOrderNo === input.directEscortSummary.huanyuOrderNo))
    .map((candidate) => candidate.fieldCode === 'escort_service_summary' ? { ...candidate, evidence: candidate.evidence.filter((item) => !directRefs.has(item.sourceId)) } : candidate)
  const candidates = addDirectEscortSummary(mergeAssignedEscortSummaries(normalized, input.messages), input.directEscortSummary)
  return {
    candidates,
    workflowEvents: normalizeEvents(parsed.workflow_events, new Set((input.huanyuOrders ?? []).map((order) => order.orderNo))),
    model: result.model,
    raw: result.content
  }
}
