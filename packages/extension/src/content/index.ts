export {};
import { classifyTrackingMatches, parseTrackingPage, type TrackingMatch } from './outpatientTracking';
import { cancellationPage, cancellationWindow } from './taikangCancellationTracking';
import { lookupRegistrationApplication, RegistrationIdleGate } from './registrationApplicationLookup';

console.log('[寰宇探针] Content Script 已注入');

// ════════════════════════════════════════════════════════════
// 个人池采集（接口直采，不解析 DOM）
//
// 工作流（每 2 分钟一轮，纯自动、只读）：
//   1. getInfo 实时确认泰康账号
//   2. 翻页拉全个人池列表 registerIndividualPool
//   3. 上报列表给后端（基础信息 + 状态，后端 upsert）
//   4. 对每条算「状态指纹」，与本地缓存比对：
//        新订单 / 状态变化 → 抓该单详情（recommendations + 辅助 + 图片）→ 上报
//        无变化 → 跳过，不重复抓详情
//
// 所有请求在 content script（页面上下文）发出，自动带泰康 cookie。
// ════════════════════════════════════════════════════════════

const UNIFY_BASE = 'https://ccm.taikang.com/ccm-unify/ccm-unify/ccm-unify';
const SYSTEM_BASE = 'https://ccm.taikang.com/ccm-unify/hssrmp';
// 挂号协助有独立的池接口；其余所有绿通业务走通用 individualPool。
const REGISTER_SERVICE_TYPE = '2000709';
const PROVIDER = '3'; // 公共池接口的 provider 入参
// 与泰康订单详情页一致拉取常见附件类型。HAR 实测详情页会请求这些 fileType；
// 空结果由泰康接口正常返回，插件只保存真正带 fileUrl/fileId 的附件。
const FETCH_FILE_TYPES = ['40', '41', '5000', '5001', '5002', '100', '99', '5010', '5008', '5009'];

const POLL_INTERVAL_MS = 2 * 60 * 1000;
const POLL_FIRST_DELAY_MS = 3000;
const DETAIL_THROTTLE_MS = 3000; // 相邻订单详情抓取间隔，放慢到接近人工浏览，降低风控风险
const DETAIL_REQUEST_TIMEOUT_MS = 30_000;
const DETAIL_REQUEST_RETRY_DELAYS_MS = [800, 2000] as const;
const PAGE_SIZE = 20;
const MAX_PAGES = 50;

const TRACKING_ANALYSIS_STORAGE_KEY = 'trackingPoolAnalysis';
const EDIT_PAGE_ANALYSIS_STORAGE_KEY = 'editPageAnalysis';
const TRACKING_ANALYSIS_SAMPLE_LIMIT = 5;
const TRACKING_ANALYSIS_PAGE_SIZE = 10;
const TRACKING_ANALYSIS_MAX_FALLBACK_PAGES = 4;
const TRACKING_ANALYSIS_MISSING_MAX_PAGES = 30;
const TRACKING_ANALYSIS_THROTTLE_MS = 4500;
const TRACKING_ZH_SAMPLE_LIMIT = 12;
const TRACKING_ZH_MAX_PAGES = 8;
const TRACKING_ZH_THROTTLE_MS = 5000;
const TRACKING_ANALYSIS_MISSING_SERVICE_TYPES = [
  { serviceType: '2000708', serviceName: '靶向药基因检测', poolKind: 'green' as const },
  { serviceType: '2000711', serviceName: '就医咨询', poolKind: 'green' as const },
  { serviceType: '2000712', serviceName: '区域门诊绿通', poolKind: 'green' as const },
  { serviceType: '2000713', serviceName: '区域住院绿通', poolKind: 'green' as const },
  { serviceType: '2000716', serviceName: '垫付服务', poolKind: 'green' as const },
  { serviceType: '2000717', serviceName: '海外二诊', poolKind: 'green' as const },
  { serviceType: '2000719', serviceName: '海外就医', poolKind: 'green' as const },
];
const TRACKING_ANALYSIS_PREFERRED_STATES = [
  '2007', // 已完成
  '10', // 待就诊
  '11', // 就诊中
  '13', // 已入院
  '12', // 待入院
  '9', // 待二次推送
  '7', // 待客户确认方案
  '5', // 待一次推送
  '2002', // 待处理
];

// ─── token 读取 ──────────────────────────────────────────────
// 泰康用 header `access_token` 认证，值存在 cookie `Admin-Token` 里。
function readCookie(name: string): string | null {
  const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}

function findTaikangToken(): string | null {
  const fromCookie =
    readCookie('Admin-Token') ?? readCookie('access_token') ?? readCookie('token');
  if (fromCookie) return fromCookie;
  const keys = ['access_token', 'token', 'Admin-Token', 'accessToken', 'Authorization'];
  for (const k of keys) {
    const v = localStorage.getItem(k) ?? sessionStorage.getItem(k);
    if (v && v.length > 0) return v;
  }
  return null;
}

// ─── 通用请求 ────────────────────────────────────────────────
class TaikangAuthError extends Error {}
class TaikangSessionChanged extends Error {}
class TaikangRequestTimeoutError extends Error {}

type CollectionIdentity = {
  userId: number;
  userName: string;
  nickName: string | null;
  token: string;
  generation: string;
  batchId: string;
};

function assertSession(identity: CollectionIdentity): void {
  if (collectorGeneration !== identity.generation || findTaikangToken() !== identity.token) {
    throw new TaikangSessionChanged('泰康登录凭证已变化，本轮采集作废');
  }
}

// 泰康鉴权失败时 HTTP 仍返回 200，靠业务 code 区分。实测失效码（success:false）：
//   401101 ACCESS_DENIED        token 无效 / 被拒
//   401102 TOKEN_EXPIRED        token 过期（推测，同段）
//   401103 could not found token 未带 token
// 统一按 4011xx 鉴权段判定，正常响应 code=200 不会命中；
// 绝不用文本匹配（失效 message 含 "token"，正常响应也可能含敏感词，会互相误伤）。
function classifyByPayload(j: any): void {
  const code = Number(j?.code);
  if (code >= 401100 && code <= 401199) {
    const msg = j?.message ?? j?.msg ?? '';
    throw new TaikangAuthError(`${j?.code}:${msg}`);
  }
}

async function apiRequest(
  base: string,
  path: string,
  init: RequestInit,
  timeoutMs = 8000,
  identity?: CollectionIdentity
): Promise<any> {
  const ctrl = new AbortController();
  let timedOut = false;
  const t = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  try {
    if (identity) assertSession(identity);
    const token = identity?.token ?? findTaikangToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    };
    if (token) headers['access_token'] = token;
    const resp = await fetch(`${base}/${path}`, {
      credentials: 'include',
      ...init,
      headers,
      signal: ctrl.signal,
    });
    // 注：泰康即便鉴权失败也返回 HTTP 200（失效信号在业务 code，见 classifyByPayload）。
    // 这里的 401/302 仅作网关层兜底，正常不会命中。
    if (resp.status === 401 || resp.status === 302) {
      throw new TaikangAuthError(`HTTP_${resp.status}`);
    }
    if (!resp.ok) throw new Error(`HTTP ${resp.status} ${path}`);
    const j = await resp.json();
    classifyByPayload(j);
    if (identity) assertSession(identity);
    return j;
  } catch (error) {
    if (timedOut && error instanceof Error && error.name === 'AbortError') {
      throw new TaikangRequestTimeoutError(`泰康接口请求超时 (${timeoutMs}ms): ${path}`);
    }
    throw error;
  } finally {
    clearTimeout(t);
  }
}

const apiPost = (base: string, path: string, body: unknown, timeoutMs?: number, identity?: CollectionIdentity) =>
  apiRequest(base, path, { method: 'POST', body: JSON.stringify(body) }, timeoutMs, identity);

const apiGet = (base: string, path: string, timeoutMs?: number, identity?: CollectionIdentity) =>
  apiRequest(base, path, { method: 'GET' }, timeoutMs, identity);

async function apiPostDetailWithRetry(
  path: string,
  body: unknown,
  identity: CollectionIdentity
): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    try {
      await confirmIdentity(identity);
      return await apiPost(UNIFY_BASE, path, body, DETAIL_REQUEST_TIMEOUT_MS, identity);
    } catch (error) {
      if (error instanceof TaikangAuthError || error instanceof TaikangSessionChanged) throw error;
      const isRetryable = error instanceof TaikangRequestTimeoutError ||
        error instanceof TypeError ||
        (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
      if (!isRetryable || attempt >= DETAIL_REQUEST_RETRY_DELAYS_MS.length) throw error;

      const delayMs = DETAIL_REQUEST_RETRY_DELAYS_MS[attempt];
      console.warn(`[寰宇探针] 详情接口 ${path} 临时失败，${delayMs}ms 后重试 (${attempt + 1}/${DETAIL_REQUEST_RETRY_DELAYS_MS.length})`, error);
      await sleep(delayMs);
      await confirmIdentity(identity);
    }
  }
}

// 子接口失败不阻塞主流程（但鉴权错误要往上抛，触发红条）
async function safe<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof TaikangAuthError) throw e;
    console.warn('[寰宇探针] 子接口失败（已忽略）:', e);
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type AnalysisEndpointResult = {
  path: string;
  ok: boolean;
  request: Record<string, unknown>;
  fields?: string[];
  fieldCount?: number;
  error?: string;
};

type TrackingFieldCatalogItem = {
  endpoint: string;
  path: string;
  label: string;
  area: string;
  category: 'basic' | 'taikang_audit' | 'huanyu_fill' | 'attachment' | 'communication' | 'unknown';
  present: boolean;
  nonEmpty: boolean;
  valueKind: string;
};

type AnalysisSample = {
  serviceType: string;
  serviceName: string;
  poolKind: 'register' | 'green';
  orderState: string | null;
  orderStateName: string | null;
  sourceOrderNoTail: string | null;
  endpoints: AnalysisEndpointResult[];
  fieldCatalog?: TrackingFieldCatalogItem[];
};

type TrackingAnalysisMode = 'all' | 'missing' | 'zh-register' | 'zh-green';

type TrackingAnalysisState = {
  status: 'idle' | 'running' | 'done' | 'error';
  mode?: TrackingAnalysisMode;
  startedAt?: string;
  finishedAt?: string;
  updatedAt: string;
  progress: {
    currentService?: string;
    serviceIndex: number;
    serviceTotal: number;
    sampleCount: number;
  };
  error?: string;
  result?: {
    mode?: TrackingAnalysisMode;
    generatedAt: string;
    sampleLimitPerService: number;
    serviceTypes: Array<{ serviceType: string; serviceName: string; poolKind: 'register' | 'green' }>;
    samples: AnalysisSample[];
  };
};

type EditPageNetworkEvent = {
  at: string;
  href: string;
  kind: string;
  method?: string;
  path?: string;
  requestFields?: string[];
  responseFields?: string[];
};

type EditPageField = {
  label: string | null;
  tag: string;
  type: string | null;
  role: string | null;
  placeholder: string | null;
  required: boolean;
  disabled: boolean;
  readonly: boolean;
  visible: boolean;
  section: string | null;
  stage: string | null;
  name: string | null;
  id: string | null;
  optionCount?: number;
};

type EditPageSnapshot = {
  at: string;
  trigger?: string;
  href: string;
  title: string;
  routeText: string[];
  headings: string[];
  activeTexts: string[];
  fields: EditPageField[];
};

type EditPageAnalysisState = {
  startedAt?: string;
  updatedAt: string;
  snapshots: EditPageSnapshot[];
  networkEvents: EditPageNetworkEvent[];
  automationEvents?: Array<{ at: string; type: string; message: string }>;
};

type EditAutoEntryMode = 'register-personal' | 'green-personal' | 'case-service';

const FIELD_ALLOW_VALUELESS_TYPES = new Set(['string', 'number', 'boolean', 'null', 'array', 'object']);

const TRACKING_FIELD_LABELS: Record<string, string> = {
  subOrderNo: '订单号',
  orderId: '订单ID',
  applyNo: '申请号',
  crmApplyNo: 'CRM申请号',
  caseId: '案件ID',
  applicationDate: '申请时间',
  applyDate: '入池时间',
  startDate: '服务开始时间',
  applyWay: '申请方式',
  applyWayDesc: '申请方式',
  serviceType: '服务类型编码',
  serviceName: '服务类型',
  serviceItemName: '服务项目',
  serviceItemNo: '服务项目编码',
  itemName: '权益名称',
  itemNo: '权益编码',
  subPlanName: '子方案名称',
  planName: '方案名称',
  planNo: '方案编码',
  planAlias: '方案别名',
  packetName: '权益包名称',
  packetNo: '权益包编码',
  productName: '产品名称',
  productNo: '产品编码',
  labelName: '网络标签',
  labelCode: '网络标签编码',
  cusLevel: '客户等级',
  owner: '归属方',
  channel: '渠道',
  patientName: '患者姓名',
  sex: '性别',
  birthday: '出生日期',
  cardType: '证件类型',
  cardTypeCode: '证件类型编码',
  cardId: '证件号码',
  socSecNo: '社保卡号',
  isSocSec: '是否有社保',
  paMobile: '患者手机号',
  relationship: '关系',
  patEcpRelationship: '紧急联系人关系',
  ecpName: '联系人姓名',
  ecpPhone: '联系人电话',
  secEcpName: '第二联系人姓名',
  secEcpPhone: '第二联系人电话',
  patientAddress: '患者地址',
  workAddr: '工作地址',
  insurName: '被保险人姓名',
  insurNo: '保单号',
  insurBrhName: '承保机构',
  suspectDisease: '疑似疾病',
  suspectDiseaseCode: '疑似疾病编码',
  comments: '病情/备注',
  comment: '备注',
  intendProvince: '意向省份',
  intendCity: '意向城市',
  intendCountry: '意向区县',
  intendHos: '意向医院',
  intendDept: '意向科室',
  intendDoc: '意向医生',
  intendDocTitle: '意向医生职称',
  intendDate: '意向就诊日期',
  intendDateAmorpm: '意向就诊上下午',
  intendInhosDate: '意向入院日期',
  visitingProvince: '就诊省份',
  visitingCity: '就诊城市',
  visitingCounty: '就诊区县',
  visitingHospital: '就诊医院',
  visitingHospitalDetailAddress: '就诊医院详细地址',
  departureAddress: '出发地',
  arriveAddress: '到达地',
  purposeBackProvince: '返程省份',
  purposeBackCity: '返程城市',
  purposeBackCounty: '返程区县',
  purposeBackDetailAddress: '返程详细地址',
  medLoc: '医保所在地',
  orderState: '订单状态',
  orderStateName: '订单状态名称',
  caseStatus: '案件状态',
  caseStatusDesc: '案件状态说明',
  stageCode: '阶段编码',
  stageName: '阶段名称',
  approveDetail: '运营审核结果',
  approveDiseaseType: '审核疾病类型',
  approveDiseaseName: '审核疾病名称',
  approveDiseaseDesc: '审核疾病说明',
  rejectReason: '拒绝原因',
  reviewerResult: '审核结果',
  lastState: '上一状态',
  lastStateDesc: '上一状态说明',
  servStateName: '服务状态',
  serviceCaseMark: '服务案件标记',
  serviceResidueDays: '服务剩余天数',
  cancelOrderDate: '取消时间',
  cancelReason: '取消原因',
  cancelType: '取消类型',
  breakAppointDate: '爽约时间',
  breakAppointReason: '爽约原因',
  breakAppointRule: '爽约规则',
  breakAppointType: '爽约类型',
  breakAppointDiscount: '爽约折扣',
  socialSecuritySettlement: '社保结算',
  mmgrApplyDate: '医管家申领时间',
  mmgrName: '医管家姓名',
  mmgrMobile: '医管家电话',
  cmgrName: '案管姓名',
  cmgrMobile: '案管电话',
  chooseDate: '方案选择时间',
  backDate: '反馈时间',
  bookDate: '预约时间',
  bookSuccessDate: '预约成功时间',
  firstClinicDate: '首次就诊时间',
  transferClinicDate: '转诊时间',
  needDocuments: '所需材料',
  suggestion: '建议',
  waitAddr: '等候地点',
  appointExpertList: '推荐/点名专家列表',
  planList: '方案列表',
  caseManagerInfos: '案管服务信息',
  clinicList: '就诊记录',
  commList: '沟通记录',
  commContent: '沟通内容',
  commDate: '沟通时间',
  commResult: '沟通结果',
  commType: '沟通类型',
  clinicDate: '就诊日期',
  clinicHos: '就诊医院',
  clinicDept: '就诊科室',
  clinicDoc: '就诊医生',
  clinicDocTitle: '就诊医生职称',
  clinicProvince: '就诊省份',
  clinicCity: '就诊城市',
  clinicStatus: '就诊状态',
  clinicStatusDes: '就诊状态说明',
  clinicComment: '就诊备注',
  clinicConclusion: '就诊结论',
  conclusion: '结论',
  registrationDate: '登记时间',
  failedDate: '失败时间',
  failedReason: '失败原因',
  examItem: '检查项目',
  isIncludeAccompany: '是否包含陪诊',
  isMedicalDevice: '是否医疗器械',
  medicalDeviceName: '医疗器械名称',
  imgPageInfo: '图片附件',
  fileList: '附件列表',
  appImagesBo: '申请附件',
  fileBoList: '文件列表',
  hosName: '医院名称',
  hosDept: '医院科室',
  docName: '医生姓名',
  docLevel: '医生级别',
  docLevelCode: '医生级别编码',
  appointmentSuccessTime: '预约成功时间',
  takeNumberDate: '取号时间',
  payment: '支付金额',
  free: '费用',
  isPayRegistrationCost: '是否支付挂号费',
  accompanyName: '陪诊人姓名',
  accompanyPhone: '陪诊人电话',
};

function valueKind(v: unknown): string {
  if (v == null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function schemaFields(value: unknown, prefix = '', out = new Set<string>()): string[] {
  const kind = valueKind(value);
  if (!FIELD_ALLOW_VALUELESS_TYPES.has(kind)) return [...out].sort();
  if (Array.isArray(value)) {
    out.add(`${prefix || '$'}[]`);
    const first = value.find((item) => item != null);
    if (first != null) schemaFields(first, `${prefix || '$'}[]`, out);
    return [...out].sort();
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${k}` : k;
      const childKind = valueKind(v);
      if (childKind === 'object') {
        out.add(`${path}{}`);
        schemaFields(v, path, out);
      } else if (childKind === 'array') {
        out.add(`${path}[]`);
        const first = (v as unknown[]).find((item) => item != null);
        if (first != null) schemaFields(first, `${path}[]`, out);
      } else {
        out.add(path);
      }
    }
  }
  return [...out].sort();
}

function leafKey(path: string): string {
  const clean = path.replace(/\{\}/g, '').replace(/\[\]/g, '');
  const parts = clean.split('.');
  return parts[parts.length - 1] || clean;
}

function fieldLabel(path: string): string {
  const key = leafKey(path);
  return TRACKING_FIELD_LABELS[key] || key || path;
}

function fieldArea(endpoint: string, path: string): string {
  if (/file|image|img|ecm|attachment|appImagesBo|fileBoList|fileList|imgPageInfo/i.test(path)) {
    return '附件信息';
  }
  if (/commList|commContent|commDate|commResult|commType|communicationsList/i.test(path)) {
    return '沟通记录';
  }
  if (/approve|reviewer|audit|rejectReason|运营审核/.test(path)) {
    return '运营审核信息';
  }
  if (/register\/getLatestRegisterInfo|operator\/trackingStages|casemanager\/clinicOrderInfo|selectChooseCaseManagerInfo/.test(endpoint)) {
    return '服务信息录入';
  }
  if (/planList|appointExpertList|caseManagerInfos|clinicList|suggestion|needDocuments|mmgr|cmgr|chooseDate|backDate|bookDate|firstClinicDate|transferClinicDate|waitAddr/i.test(path)) {
    return '服务信息录入';
  }
  if (/patient|sex|birthday|card|socSec|paMobile|relationship|ecp|insur|workAddr/i.test(path)) {
    return '客户信息';
  }
  if (/intend|visiting|departure|arrive|purposeBack|suspectDisease|comments|medLoc|hospital|dept|doctor/i.test(path)) {
    return '意向就诊信息';
  }
  if (/order|apply|crmApply|caseId|service|item|plan|packet|product|label|cusLevel|channel|owner|stage|state/i.test(path)) {
    return '申请信息';
  }
  return '未分类';
}

function fieldCategory(area: string): TrackingFieldCatalogItem['category'] {
  if (area === '附件信息') return 'attachment';
  if (area === '沟通记录') return 'communication';
  if (area === '运营审核信息') return 'taikang_audit';
  if (area === '服务信息录入') return 'huanyu_fill';
  if (area === '申请信息' || area === '客户信息' || area === '意向就诊信息') return 'basic';
  return 'unknown';
}

function hasMeaningfulValue(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

function collectFieldCatalog(
  endpoint: string,
  value: unknown,
  prefix = '',
  out: TrackingFieldCatalogItem[] = []
): TrackingFieldCatalogItem[] {
  if (Array.isArray(value)) {
    const path = `${prefix || '$'}[]`;
    const area = fieldArea(endpoint, path);
    out.push({
      endpoint,
      path,
      label: fieldLabel(path),
      area,
      category: fieldCategory(area),
      present: true,
      nonEmpty: value.length > 0,
      valueKind: 'array',
    });
    const first = value.find((item) => item != null);
    if (first != null) collectFieldCatalog(endpoint, first, path, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (child && typeof child === 'object') {
        const area = fieldArea(endpoint, path);
        out.push({
          endpoint,
          path: Array.isArray(child) ? `${path}[]` : `${path}{}`,
          label: fieldLabel(path),
          area,
          category: fieldCategory(area),
          present: true,
          nonEmpty: hasMeaningfulValue(child),
          valueKind: valueKind(child),
        });
        collectFieldCatalog(endpoint, child, path, out);
      } else {
        const area = fieldArea(endpoint, path);
        out.push({
          endpoint,
          path,
          label: fieldLabel(path),
          area,
          category: fieldCategory(area),
          present: true,
          nonEmpty: hasMeaningfulValue(child),
          valueKind: valueKind(child),
        });
      }
    }
  }
  return out;
}

function tailOrderNo(subOrderNo: unknown): string | null {
  if (typeof subOrderNo !== 'string' || !subOrderNo) return null;
  return `...${subOrderNo.slice(-6)}`;
}

function textOf(el: Element | null): string {
  return (el?.textContent || '').replace(/\s+/g, ' ').trim();
}

function visible(el: HTMLElement): boolean {
  const style = window.getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
}

function nearestSection(el: Element): string | null {
  let cur: Element | null = el;
  for (let depth = 0; cur && depth < 8; depth++, cur = cur.parentElement) {
    const heading = cur.querySelector?.(
      '.el-card__header,.el-collapse-item__header,h1,h2,h3,h4,.card-title,.section-title,.title'
    );
    const text = textOf(heading);
    if (text && text.length <= 80) return text;
  }
  return null;
}

function pageHeadings(): string[] {
  return [...document.querySelectorAll('h1,h2,h3,h4,.el-card__header,.el-collapse-item__header')]
    .map(textOf)
    .filter((text, idx, arr) => text && text.length <= 80 && arr.indexOf(text) === idx)
    .slice(0, 80);
}

function activeTexts(): string[] {
  return [
    ...document.querySelectorAll(
      '.is-active,.active,.el-tabs__item.is-active,.el-step__head.is-process,.el-step__title.is-process'
    ),
  ]
    .map(textOf)
    .filter((text, idx, arr) => text && text.length <= 60 && arr.indexOf(text) === idx)
    .slice(0, 40);
}

function routeTexts(): string[] {
  return [...document.querySelectorAll('.el-breadcrumb__item,a,span')]
    .map(textOf)
    .filter((text) => ['挂号协助', '绿通服务', '医学陪诊', '个案服务待办', '个人池'].includes(text))
    .slice(0, 20);
}

function labelFor(el: HTMLElement): string | null {
  const id = el.getAttribute('id');
  if (id) {
    const label = document.querySelector(`label[for="${CSS.escape(id)}"]`);
    const labelText = textOf(label);
    if (labelText) return labelText;
  }
  const wrappingLabel = el.closest('label');
  const wrappingText = textOf(wrappingLabel);
  if (wrappingText) return wrappingText;
  const formItem = el.closest('.el-form-item,.ant-form-item,.form-item');
  const formLabel = textOf(formItem?.querySelector?.('.el-form-item__label,.ant-form-item-label,label') || null);
  if (formLabel) return formLabel.replace(/[：:]\s*$/, '');
  const aria = el.getAttribute('aria-label');
  if (aria) return aria;
  const placeholder = el.getAttribute('placeholder');
  if (placeholder) return placeholder;
  return null;
}

function controlType(el: HTMLElement): string | null {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') return (el as HTMLInputElement).type || 'text';
  if (tag === 'textarea') return 'textarea';
  if (tag === 'select') return 'select';
  return el.getAttribute('role') || tag;
}

function scanCurrentEditPage(trigger = 'manual'): EditPageSnapshot {
  const controls = [
    ...document.querySelectorAll<HTMLElement>(
      'input,textarea,select,[contenteditable="true"],[role="combobox"],[role="radio"],[role="checkbox"],[role="switch"]'
    ),
  ];
  const fields: EditPageField[] = controls.map((el) => {
    const tag = el.tagName.toLowerCase();
    return {
      label: labelFor(el),
      tag,
      type: controlType(el),
      role: el.getAttribute('role'),
      placeholder: el.getAttribute('placeholder'),
      required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
      disabled: (el as HTMLInputElement).disabled || el.getAttribute('aria-disabled') === 'true',
      readonly: (el as HTMLInputElement).readOnly || el.getAttribute('readonly') === 'true',
      visible: visible(el),
      section: nearestSection(el),
      stage: activeTexts().find((text) => /申领|确认|方案|服务|录入|就诊|陪诊|完成/.test(text)) || null,
      name: el.getAttribute('name'),
      id: el.getAttribute('id'),
      optionCount: tag === 'select' ? (el as HTMLSelectElement).options.length : undefined,
    };
  });
  return {
    at: new Date().toISOString(),
    trigger,
    href: location.href,
    title: document.title,
    routeText: routeTexts(),
    headings: pageHeadings(),
    activeTexts: activeTexts(),
    fields,
  };
}

async function getEditAnalysisState(): Promise<EditPageAnalysisState> {
  const r = await chrome.storage.local.get(EDIT_PAGE_ANALYSIS_STORAGE_KEY);
  const state = r[EDIT_PAGE_ANALYSIS_STORAGE_KEY];
  if (state && typeof state === 'object') {
    return {
      startedAt: state.startedAt,
      updatedAt: state.updatedAt || new Date().toISOString(),
      snapshots: Array.isArray(state.snapshots) ? state.snapshots : [],
      networkEvents: Array.isArray(state.networkEvents) ? state.networkEvents : [],
      automationEvents: Array.isArray(state.automationEvents) ? state.automationEvents : [],
    };
  }
  return { updatedAt: new Date().toISOString(), snapshots: [], networkEvents: [], automationEvents: [] };
}

async function saveEditAnalysisState(state: EditPageAnalysisState): Promise<void> {
  await chrome.storage.local.set({ [EDIT_PAGE_ANALYSIS_STORAGE_KEY]: state });
}

async function appendEditSnapshot(trigger = 'manual'): Promise<EditPageSnapshot> {
  const state = await getEditAnalysisState();
  const snapshot = scanCurrentEditPage(trigger);
  state.snapshots.push(snapshot);
  state.updatedAt = snapshot.at;
  await saveEditAnalysisState(state);
  return snapshot;
}

async function appendAutomationEvent(type: string, message: string): Promise<void> {
  const state = await getEditAnalysisState();
  const at = new Date().toISOString();
  state.automationEvents = [...(state.automationEvents || []), { at, type, message }];
  state.updatedAt = at;
  await saveEditAnalysisState(state);
}

async function appendEditNetworkEvent(event: EditPageNetworkEvent): Promise<void> {
  const state = await getEditAnalysisState();
  state.networkEvents.push(event);
  if (state.networkEvents.length > 500) {
    state.networkEvents = state.networkEvents.slice(-500);
  }
  state.updatedAt = event.at;
  await saveEditAnalysisState(state);
}

function installEditPageProbe(): void {
  if (document.getElementById('hyyd-edit-page-probe-script')) return;
  const script = document.createElement('script');
  script.id = 'hyyd-edit-page-probe-script';
  script.src = chrome.runtime.getURL('pageProbe.global.js');
  script.onload = () => script.remove();
  (document.head || document.documentElement).appendChild(script);
}

const UNSAFE_ACTION_TEXT = /保存|提交|确认|完成|取消|审核|退回|流转|关闭|删除|上传|支付|退款|提交运营审批/;
const SAFE_ENTRY_TEXT = /^(操作|录入|详情录入|编辑)$/;
const SAFE_STAGE_TEXT = /申领|确认方案|服务录入|服务信息|就诊|陪诊|方案|入院|出院|完成/;
const EDIT_BATCH_LIMIT_PER_SERVICE = 3;
const EDIT_BATCH_MAX_TOTAL = 12;
const EDIT_BATCH_THROTTLE_MS = 5000;
const KNOWN_SERVICE_NAMES = [
  '挂号协助',
  '全程门诊',
  '检查加急',
  '全流程',
  '住院护工协助',
  '靶向药基因检测',
  '单次门诊',
  '就医咨询',
  '区域门诊绿通',
  '区域住院绿通',
  '就医接送',
  '共享流程',
  '垫付服务',
  '海外二诊',
  'MDT服务',
  '海外就医',
  '电话问诊',
  '住院',
];
const EDIT_AUTO_ENTRY_ROUTES: Record<EditAutoEntryMode, { label: string; hash: string; requirePersonalPool?: boolean }> = {
  'register-personal': { label: '挂号个人池', hash: '#/register/register', requirePersonalPool: true },
  'green-personal': { label: '绿通个人池', hash: '#/medicalManager/medicalAgency', requirePersonalPool: true },
  'case-service': { label: '个案服务待办', hash: '#/caseManager/caseServiceAgency' },
};

function clickableText(el: Element): string {
  return textOf(el).replace(/\s+/g, '');
}

function isClickableVisible(el: Element): el is HTMLElement {
  return el instanceof HTMLElement && visible(el);
}

function findSafeEntryButton(): HTMLElement | null {
  const candidates = [
    ...document.querySelectorAll<HTMLElement>('button,a,.el-button,[role="button"]'),
  ].filter(isClickableVisible);
  return (
    candidates.find((el) => {
      const text = clickableText(el);
      return SAFE_ENTRY_TEXT.test(text) && !UNSAFE_ACTION_TEXT.test(text);
    }) || null
  );
}

function findSafeEntryButtonIn(root: ParentNode): HTMLElement | null {
  const candidates = [
    ...root.querySelectorAll<HTMLElement>('button,a,.el-button,[role="button"]'),
  ].filter(isClickableVisible);
  return (
    candidates.find((el) => {
      const text = clickableText(el);
      return SAFE_ENTRY_TEXT.test(text) && !UNSAFE_ACTION_TEXT.test(text);
    }) || null
  );
}

function findSafeStageTabs(): HTMLElement[] {
  const candidates = [
    ...document.querySelectorAll<HTMLElement>(
      '.el-tabs__item,.el-step__title,[role="tab"],.stage,.tab,.tabs-item'
    ),
  ].filter(isClickableVisible);
  const seen = new Set<string>();
  return candidates.filter((el) => {
    const text = clickableText(el);
    if (!text || seen.has(text)) return false;
    seen.add(text);
    if (UNSAFE_ACTION_TEXT.test(text)) return false;
    if (el.classList.contains('is-disabled') || el.getAttribute('aria-disabled') === 'true') return false;
    return SAFE_STAGE_TEXT.test(text);
  });
}

function findDynamicNominateControls(): HTMLElement[] {
  const controls = [
    ...document.querySelectorAll<HTMLElement>(
      '.el-checkbox,.el-switch,[role="checkbox"],input[type="checkbox"]'
    ),
  ].filter(isClickableVisible);
  const result: HTMLElement[] = [];
  for (const el of controls) {
    const text = clickableText(el.closest('label,.el-checkbox,.el-form-item') || el);
    if (!/点名专家|点名/.test(text) || UNSAFE_ACTION_TEXT.test(text)) continue;
    const clickTarget =
      (el.closest('.el-checkbox,.el-switch,label') as HTMLElement | null) ||
      el;
    if (!result.includes(clickTarget)) result.push(clickTarget);
  }
  return result.slice(0, 2);
}

async function waitForUiSettle(): Promise<void> {
  await sleep(1800);
}

async function waitForRoute(hash: string): Promise<void> {
  if (location.hash !== hash) {
    location.hash = hash;
  }
  const started = Date.now();
  while (Date.now() - started < 10000) {
    if (location.hash === hash && document.querySelector('.el-table,table,.el-button,button')) {
      await waitForUiSettle();
      return;
    }
    await sleep(300);
  }
  throw new Error(`进入页面超时：${hash}`);
}

function findPersonalPoolTab(): HTMLElement | null {
  const candidates = [
    ...document.querySelectorAll<HTMLElement>(
      '.el-tabs__item,[role="tab"],button,a,.el-radio-button,.el-radio-button__inner,.el-button'
    ),
  ].filter(isClickableVisible);
  return candidates.find((el) => clickableText(el) === '个人池') || null;
}

function activePoolTabText(): string | null {
  const selectors = [
    '.el-tabs__item.is-active',
    '.el-tabs__item[aria-selected="true"]',
    '[role="tab"][aria-selected="true"]',
    '.el-radio-button.is-active',
    '.el-radio-button__inner.is-active',
    '.el-button.is-active',
  ];
  for (const selector of selectors) {
    const active = [...document.querySelectorAll<HTMLElement>(selector)]
      .filter(isClickableVisible)
      .map((el) => clickableText(el))
      .find((text) => text === '个人池' || text === '公共池');
    if (active) return active;
  }
  return null;
}

async function ensurePersonalPool(targetLabel: string): Promise<void> {
  const tab = findPersonalPoolTab();
  if (!tab) {
    throw new Error(`${targetLabel}没有找到“个人池”标签，已停止，避免在公共池误点`);
  }
  if (activePoolTabText() !== '个人池') {
    await appendAutomationEvent('click-personal-pool', `${targetLabel}切换到个人池`);
    tab.click();
    const started = Date.now();
    while (Date.now() - started < 8000) {
      await sleep(300);
      if (activePoolTabText() === '个人池') {
        await waitForUiSettle();
        return;
      }
    }
  }
  const active = activePoolTabText();
  if (active !== '个人池') {
    throw new Error(`${targetLabel}未能确认已切换到“个人池”（当前：${active || '未知'}），已停止，避免在公共池误点`);
  }
}

// ─── 客户端“确认推送B端”：仅定位并打开泰康订单 ───────────────────────
// 此段逻辑与编辑页探测器隔离。它只会：切换指定列表、输入子订单号、点击查询，
// 再点击精确匹配行的“操作”或“录入”。不会触碰订单表单、保存或提交按钮。
type OpenTaikangOrderSearchPlan = 'register_personal' | 'green_then_case_service';
type OpenTaikangOrderRoute = {
  label: string;
  hash: string;
  menuParentText: string;
  menuItemText: string;
  requirePersonalPool?: boolean;
  entryButtonText: '操作' | '录入';
};

const OPEN_TAIKANG_ORDER_ROUTES: Record<'register' | 'green' | 'caseService', OpenTaikangOrderRoute> = {
  register: { label: '挂号协助待办个人池', hash: '#/register/register', menuParentText: '挂号协助', menuItemText: '挂号协助待办', requirePersonalPool: true, entryButtonText: '操作' },
  green: { label: '绿通服务待办个人池', hash: '#/medicalManager/medicalAgency', menuParentText: '绿通服务', menuItemText: '绿通服务待办', requirePersonalPool: true, entryButtonText: '操作' },
  caseService: { label: '医学陪诊个案服务待办', hash: '#/caseManager/caseServiceAgency', menuParentText: '医学陪诊', menuItemText: '个案服务待办', entryButtonText: '录入' },
};

class TaikangOrderNotFoundError extends Error {}

function isOpenTaikangOrderSearchPlan(value: unknown): value is OpenTaikangOrderSearchPlan {
  return value === 'register_personal' || value === 'green_then_case_service';
}

function menuClickTargets(text: string): HTMLElement[] {
  // 只读取 Element UI 左侧菜单项，避免把顶部面包屑中同名的文字当成导航入口。
  const found = [...document.querySelectorAll<HTMLElement>('.el-menu-item,.el-submenu__title,[role="menuitem"]')]
    .filter(isClickableVisible)
    .filter((element) => clickableText(element) === text)
    .map((element) => element.closest<HTMLElement>('.el-menu-item,.el-submenu__title,[role="menuitem"],a,button') || element)
    .filter(isClickableVisible);
  return [...new Set(found)];
}

async function clickOpenOrderMenu(route: OpenTaikangOrderRoute): Promise<void> {
  let menuItems = menuClickTargets(route.menuItemText);
  if (menuItems.length === 0) {
    const parents = menuClickTargets(route.menuParentText);
    if (parents.length !== 1) {
      throw new Error(parents.length === 0
        ? `未找到左侧菜单“${route.menuParentText}”，已停止`
        : `找到多个左侧菜单“${route.menuParentText}”，无法安全判断，已停止`);
    }
    parents[0].click();
    const started = Date.now();
    while (Date.now() - started < 5_000) {
      menuItems = menuClickTargets(route.menuItemText);
      if (menuItems.length > 0) break;
      await sleep(200);
    }
  }
  if (menuItems.length !== 1) {
    throw new Error(menuItems.length === 0
      ? `未找到左侧菜单“${route.menuItemText}”，已停止`
      : `找到多个左侧菜单“${route.menuItemText}”，无法安全判断，已停止`);
  }
  menuItems[0].click();
}

async function waitForOpenOrderRoute(route: OpenTaikangOrderRoute): Promise<void> {
  await clickOpenOrderMenu(route);
  const started = Date.now();
  while (Date.now() - started < 12_000) {
    if (location.hash.startsWith(route.hash) && document.querySelector('.el-table,table')) {
      await waitForUiSettle();
      return;
    }
    await sleep(250);
  }
  throw new Error(`进入${route.label}超时`);
}

async function ensureOpenOrderPersonalPool(route: OpenTaikangOrderRoute): Promise<void> {
  if (!route.requirePersonalPool) return;
  const tab = findPersonalPoolTab();
  if (!tab) throw new Error(`${route.label}未找到“个人池”标签，已停止以避免在其他池操作`);
  if (activePoolTabText() !== '个人池') {
    tab.click();
    const started = Date.now();
    while (Date.now() - started < 8_000) {
      if (activePoolTabText() === '个人池') {
        await waitForUiSettle();
        return;
      }
      await sleep(250);
    }
  }
  if (activePoolTabText() !== '个人池') {
    throw new Error(`${route.label}未能确认已进入“个人池”，已停止以避免在其他池操作`);
  }
}

function findOrderNoSearchInput(): HTMLInputElement {
  const inputs = [...document.querySelectorAll<HTMLInputElement>('input')]
    .filter((input) => visible(input) && !input.disabled && !input.readOnly && (input.type === 'text' || input.type === 'search' || !input.type));
  const candidates = inputs.filter((input) => {
    const label = (labelFor(input) || '').replace(/\s+/g, '');
    const placeholder = (input.placeholder || '').replace(/\s+/g, '');
    return /子订单号|订单号/.test(label) || /子订单号|订单号/.test(placeholder);
  });
  if (candidates.length !== 1) {
    throw new Error(candidates.length === 0
      ? '未找到“子订单号/订单号”查询输入框，已停止'
      : '找到多个“子订单号/订单号”查询输入框，无法安全判断，已停止');
  }
  return candidates[0];
}

function setSearchInputValue(input: HTMLInputElement, value: string): void {
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (!valueSetter) throw new Error('无法写入查询输入框');
  valueSetter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function findExactSearchButton(): HTMLElement {
  const candidates = [...document.querySelectorAll<HTMLElement>('button,a,.el-button,[role="button"]')]
    .filter(isClickableVisible)
    .filter((element) => clickableText(element) === '查询');
  if (candidates.length !== 1) {
    throw new Error(candidates.length === 0
      ? '未找到“查询”按钮，已停止'
      : '找到多个“查询”按钮，无法安全判断，已停止');
  }
  return candidates[0];
}

function mainTableRows(): HTMLElement[] {
  // 只读主表的 body，不能使用宽泛的 `table tbody tr`：
  // Element UI 固定列会再渲染一到两份克隆表，视觉上一条记录会变成多个 tr。
  return [...document.querySelectorAll<HTMLElement>('.el-table__body-wrapper tbody tr')]
    .filter((row) => isClickableVisible(row) && !row.closest('.el-table__fixed,.el-table__fixed-right,.el-table__fixed-body-wrapper'));
}

function matchingOrderRows(sourceOrderNo: string): HTMLElement[] {
  const rows = mainTableRows();
  return rows.filter((row) => [...row.querySelectorAll<HTMLElement>('td,.el-table__cell')]
    .some((cell) => textOf(cell) === sourceOrderNo));
}

function visiblePaginationTotal(): number | null {
  const totals = [...document.querySelectorAll<HTMLElement>('.el-pagination__total')]
    .filter(isClickableVisible)
    .map((element) => {
      const match = textOf(element).match(/^共\s*(\d+)\s*条$/);
      return match ? Number(match[1]) : null;
    })
    .filter((value): value is number => value !== null && Number.isSafeInteger(value));
  const distinctTotals = [...new Set(totals)];
  return distinctTotals.length === 1 ? distinctTotals[0] : null;
}

type ListQuerySnapshot = {
  total: number;
};

async function waitForStablePaginationTotal(): Promise<ListQuerySnapshot> {
  const started = Date.now();
  while (Date.now() - started < 8_000) {
    const total = visiblePaginationTotal();
    if (total !== null) {
      // 路由刚切换时，列表会先后替换行和分页；连续两次一致才把它作为查询前基线。
      await sleep(400);
      if (visiblePaginationTotal() === total) return { total };
    }
    await sleep(200);
  }
  throw new Error('查询前无法读取稳定的“共 N 条”分页信息，已停止');
}

function isExactUniqueResult(sourceOrderNo: string): boolean {
  return visiblePaginationTotal() === 1 && matchingOrderRows(sourceOrderNo).length === 1;
}

/**
 * 点击查询后，不能立刻把页面上原有的“共 N 条”当作本次结果。
 * 先等分页总数变化且稳定；不能把路由加载过程中的行 DOM 变化误判为查询完成。
 * 若当前页面本来已经是该子订单的唯一结果，也可安全复用。
 */
async function waitForQueryResultRefresh(before: ListQuerySnapshot, sourceOrderNo: string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    if (isExactUniqueResult(sourceOrderNo)) return;
    const total = visiblePaginationTotal();
    if (total !== null && total !== before.total) {
      // 分页数字变化后再确认一次，避免先写入过渡值就继续执行。
      await sleep(400);
      if (visiblePaginationTotal() === total) return;
    }
    await sleep(200);
  }
  throw new Error('泰康查询结果未刷新，未使用查询前的列表数据，已停止');
}

async function waitForExactOrderRow(sourceOrderNo: string): Promise<HTMLElement> {
  const started = Date.now();
  let sawUnambiguousPagination = false;
  while (Date.now() - started < 10_000) {
    const total = visiblePaginationTotal();
    const matches = matchingOrderRows(sourceOrderNo);
    if (total === null) {
      await sleep(300);
      continue;
    }
    sawUnambiguousPagination = true;
    if (total === 0) throw new TaikangOrderNotFoundError(`当前列表未找到子订单号 ${sourceOrderNo}`);
    if (total > 1) throw new Error(`查询结果共 ${total} 条，非唯一结果，已停止以避免误操作`);
    // 只有“共 1 条”且主表中恰好命中该子订单号的一行，才允许点入口。
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new Error(`主表中出现 ${matches.length} 条相同子订单号，已停止以避免误操作`);
    await sleep(300);
  }
  if (!sawUnambiguousPagination) {
    throw new Error('无法唯一读取当前列表的“共 N 条”分页信息，已停止以避免误操作');
  }
  throw new TaikangOrderNotFoundError(`未在当前列表找到子订单号 ${sourceOrderNo}`);
}

function rowIndexInBody(row: HTMLElement): number {
  const body = row.parentElement;
  return body ? [...body.querySelectorAll<HTMLElement>(':scope > tr')].indexOf(row) : -1;
}

function logicalRowsForEntryButton(mainRow: HTMLElement): HTMLElement[] {
  const rowIndex = rowIndexInBody(mainRow);
  if (rowIndex < 0) throw new Error('无法确认目标订单在主表中的行序号，已停止');

  // Element UI 的“操作”列经常被固定在右侧；它与主表数据行是同一行序号的克隆。
  // 只取右固定列同序行，不会扫描或点击其它订单的按钮。
  const rows = [mainRow];
  const fixedBodies = [...document.querySelectorAll<HTMLElement>(
    '.el-table__fixed-right .el-table__fixed-body-wrapper tbody, .el-table__fixed-right tbody'
  )];
  for (const body of fixedBodies) {
    const fixedRow = [...body.querySelectorAll<HTMLElement>(':scope > tr')][rowIndex];
    if (fixedRow && isClickableVisible(fixedRow)) rows.push(fixedRow);
  }
  return [...new Set(rows)];
}

function findExactRowEntryButton(mainRow: HTMLElement, expectedText: '操作' | '录入'): HTMLElement {
  const candidates = logicalRowsForEntryButton(mainRow)
    .flatMap((row) => [...row.querySelectorAll<HTMLElement>('button,a,.el-button,[role="button"]')])
    .filter(isClickableVisible)
    .filter((element) => clickableText(element) === expectedText);
  if (candidates.length !== 1) {
    throw new Error(candidates.length === 0
      ? `目标订单行未找到“${expectedText}”按钮，已停止`
      : `目标订单行找到多个“${expectedText}”按钮，无法安全判断，已停止`);
  }
  return candidates[0];
}

type OpenTaikangOrderEntryResult = {
  sourceOrderNo: string;
  route: string;
  entryButton: '操作' | '录入';
};

async function openOrderFromRoute(sourceOrderNo: string, route: OpenTaikangOrderRoute): Promise<Omit<OpenTaikangOrderEntryResult, 'sourceOrderNo'>> {
  await waitForOpenOrderRoute(route);
  await ensureOpenOrderPersonalPool(route);
  const input = findOrderNoSearchInput();
  const beforeQuery = await waitForStablePaginationTotal();
  setSearchInputValue(input, sourceOrderNo);
  findExactSearchButton().click();
  await waitForQueryResultRefresh(beforeQuery, sourceOrderNo);
  const row = await waitForExactOrderRow(sourceOrderNo);
  findExactRowEntryButton(row, route.entryButtonText).click();
  return { route: route.label, entryButton: route.entryButtonText };
}

async function openTaikangOrderEntry(
  sourceOrderNo: string,
  searchPlan: OpenTaikangOrderSearchPlan
): Promise<OpenTaikangOrderEntryResult> {
  if (!sourceOrderNo.trim()) throw new Error('缺少泰康子订单号，无法定位');
  if (searchPlan === 'register_personal') {
    const result = await openOrderFromRoute(sourceOrderNo, OPEN_TAIKANG_ORDER_ROUTES.register);
    return { sourceOrderNo, ...result };
  }
  try {
    const result = await openOrderFromRoute(sourceOrderNo, OPEN_TAIKANG_ORDER_ROUTES.green);
    return { sourceOrderNo, ...result };
  } catch (error) {
    if (!(error instanceof TaikangOrderNotFoundError)) throw error;
  }
  try {
    const result = await openOrderFromRoute(sourceOrderNo, OPEN_TAIKANG_ORDER_ROUTES.caseService);
    return { sourceOrderNo, ...result };
  } catch (error) {
    if (error instanceof TaikangOrderNotFoundError) {
      throw new TaikangOrderNotFoundError(
        `绿通服务待办个人池和医学陪诊个案服务待办均未找到子订单号 ${sourceOrderNo}`
      );
    }
    throw error;
  }
}

async function scanEditStagesAndDynamic(triggerPrefix: string): Promise<void> {
  const tabs = findSafeStageTabs();
  for (const tab of tabs) {
    const tabText = textOf(tab);
    await appendAutomationEvent('click-stage', `点击阶段: ${tabText}`);
    tab.click();
    await waitForUiSettle();
    await appendEditSnapshot(`${triggerPrefix}-stage:${tabText}`);
  }

  const dynamicControls = findDynamicNominateControls();
  for (const control of dynamicControls) {
    const text = textOf(control);
    await appendAutomationEvent('click-dynamic', `点击动态字段开关: ${text}`);
    control.click();
    await waitForUiSettle();
    await appendEditSnapshot(`${triggerPrefix}-dynamic:${text}`);
  }
}

function detectServiceNameFromText(text: string, mode: EditAutoEntryMode): string {
  if (mode === 'register-personal') return '挂号协助';
  const matched = KNOWN_SERVICE_NAMES.find((name) => text.includes(name));
  return matched || '未知服务类型';
}

function listRowSignature(row: HTMLElement, index: number): string {
  return `${index}:${clickableText(row).slice(0, 180)}`;
}

type EditListEntryCandidate = {
  row: HTMLElement;
  button: HTMLElement;
  serviceName: string;
  signature: string;
};

function findEditListEntryCandidates(
  mode: EditAutoEntryMode,
  processed: Set<string>,
  countsByService: Map<string, number>
): EditListEntryCandidate[] {
  const rows = [
    ...document.querySelectorAll<HTMLElement>('.el-table__body-wrapper tbody tr, table tbody tr'),
  ].filter(isClickableVisible);
  const candidates: EditListEntryCandidate[] = [];
  rows.forEach((row, index) => {
    const button = findSafeEntryButtonIn(row);
    if (!button) return;
    const signature = listRowSignature(row, index);
    if (processed.has(signature)) return;
    const serviceName = detectServiceNameFromText(textOf(row), mode);
    if ((countsByService.get(serviceName) || 0) >= EDIT_BATCH_LIMIT_PER_SERVICE) return;
    candidates.push({ row, button, serviceName, signature });
  });
  return candidates;
}

async function runEditPageAutoTrial(): Promise<{ snapshots: number; message: string }> {
  installEditPageProbe();
  await appendAutomationEvent('start', `开始自动试跑: ${location.href}`);
  await appendEditSnapshot('auto-before-entry');

  const entry = findSafeEntryButton();
  if (!entry) {
    throw new Error('当前页面没有找到安全的“操作/录入/编辑”入口按钮');
  }
  const entryText = textOf(entry);
  await appendAutomationEvent('click-entry', `点击入口: ${entryText}`);
  entry.click();
  await waitForUiSettle();
  await appendEditSnapshot('auto-after-entry');

  await scanEditStagesAndDynamic('auto');

  const state = await getEditAnalysisState();
  await appendAutomationEvent('done', '自动试跑完成');
  return {
    snapshots: state.snapshots.length,
    message: '自动试跑完成',
  };
}

async function runEditPageAutoEntry(
  mode: EditAutoEntryMode
): Promise<{ snapshots: number; message: string }> {
  const target = EDIT_AUTO_ENTRY_ROUTES[mode];
  installEditPageProbe();
  await appendAutomationEvent('start-entry', `开始${target.label}编辑页梳理`);
  await waitForRoute(target.hash);
  if (target.requirePersonalPool) {
    await ensurePersonalPool(target.label);
  }
  await appendEditSnapshot(`entry-list:${mode}`);

  const entry = findSafeEntryButton();
  if (!entry) {
    throw new Error(`${target.label}当前页没有找到安全的“操作/录入/编辑”入口按钮`);
  }
  const entryText = textOf(entry);
  await appendAutomationEvent('click-entry', `${target.label}点击入口: ${entryText}`);
  entry.click();
  await waitForUiSettle();
  await appendEditSnapshot(`entry-after-click:${mode}`);
  await scanEditStagesAndDynamic(`entry:${mode}`);

  const state = await getEditAnalysisState();
  await appendAutomationEvent('done-entry', `${target.label}编辑页梳理完成：第一单`);
  return {
    snapshots: state.snapshots.length,
    message: `${target.label}第一单梳理完成`,
  };
}

async function runEditPageBatchEntry(
  mode: EditAutoEntryMode
): Promise<{ snapshots: number; message: string; scanned: number; serviceCounts: Record<string, number> }> {
  const target = EDIT_AUTO_ENTRY_ROUTES[mode];
  installEditPageProbe();
  await appendAutomationEvent('start-entry-batch', `开始${target.label}批量编辑页梳理`);
  const processed = new Set<string>();
  const countsByService = new Map<string, number>();
  let scanned = 0;

  while (scanned < EDIT_BATCH_MAX_TOTAL) {
    await waitForRoute(target.hash);
    if (target.requirePersonalPool) {
      await ensurePersonalPool(target.label);
    }
    if (scanned === 0) {
      await appendEditSnapshot(`batch-list:${mode}`);
    }

    const candidates = findEditListEntryCandidates(mode, processed, countsByService);
    const candidate = candidates[0];
    if (!candidate) break;

    processed.add(candidate.signature);
    countsByService.set(candidate.serviceName, (countsByService.get(candidate.serviceName) || 0) + 1);
    const entryText = textOf(candidate.button);
    await appendAutomationEvent(
      'click-entry-batch',
      `${target.label}批量点击入口: ${entryText}，服务类型: ${candidate.serviceName}`
    );
    candidate.button.click();
    await waitForUiSettle();
    await appendEditSnapshot(`batch-after-click:${mode}:${candidate.serviceName}:${countsByService.get(candidate.serviceName)}`);
    await scanEditStagesAndDynamic(`batch:${mode}:${candidate.serviceName}:${countsByService.get(candidate.serviceName)}`);
    scanned++;
    if (scanned < EDIT_BATCH_MAX_TOTAL) {
      await sleep(EDIT_BATCH_THROTTLE_MS);
    }
  }

  const state = await getEditAnalysisState();
  const serviceCounts = Object.fromEntries(countsByService.entries());
  await appendAutomationEvent(
    'done-entry-batch',
    `${target.label}批量编辑页梳理完成：${scanned} 单，服务类型 ${Object.keys(serviceCounts).length} 个`
  );
  return {
    snapshots: state.snapshots.length,
    message: `${target.label}批量梳理完成：${scanned} 单`,
    scanned,
    serviceCounts,
  };
}

function trackingPoolBaseBody(userId: number, serviceType: string, serviceName: string) {
  return {
    crmApplyNo: '',
    subOrderNo: '',
    applyStartTime: '',
    applyEndTime: '',
    startTime: '',
    endTime: '',
    startDate: '',
    endDate: '',
    patientName: '',
    serviceType,
    serviceName,
    planName: '',
    planAlias: '',
    packetName: '',
    productName: '',
    itemName: '',
    labelName: '',
    orderState: '',
    provider: 3,
    userId,
  };
}

async function saveTrackingAnalysisState(state: TrackingAnalysisState): Promise<void> {
  await chrome.storage.local.set({ [TRACKING_ANALYSIS_STORAGE_KEY]: state });
}

async function getServiceTypeOptions(): Promise<Array<{ serviceType: string; serviceName: string; poolKind: 'green' }>> {
  const resp = await apiPost(UNIFY_BASE, 'svcOrdMapping/list', { owner: '20', type: 1 });
  const list: any[] = Array.isArray(resp?.data) ? resp.data : [];
  return list
    .filter((item) => item?.serviceType && item?.serviceTypeName)
    .map((item) => ({
      serviceType: String(item.serviceType),
      serviceName: String(item.serviceTypeName),
      poolKind: 'green' as const,
    }));
}

function uniqueOrders(orders: any[]): any[] {
  const byNo = new Map<string, any>();
  for (const order of orders) {
    if (order?.subOrderNo && !byNo.has(String(order.subOrderNo))) {
      byNo.set(String(order.subOrderNo), order);
    }
  }
  return [...byNo.values()];
}

async function fetchTrackingCandidates(
  serviceType: string,
  serviceName: string,
  poolKind: 'register' | 'green',
  userId: number,
  limit = TRACKING_ANALYSIS_SAMPLE_LIMIT,
  maxFallbackPages = TRACKING_ANALYSIS_MAX_FALLBACK_PAGES
): Promise<any[]> {
  const path =
    poolKind === 'register'
      ? 'medicalmanager/registerTrackingPool'
      : 'medicalmanager/trackingPool';
  const baseBody = trackingPoolBaseBody(userId, serviceType, serviceName);
  const candidates: any[] = [];

  for (const orderState of TRACKING_ANALYSIS_PREFERRED_STATES) {
    const resp = await apiPost(
      UNIFY_BASE,
      path,
      { ...baseBody, orderState, pageNum: 1, pageSize: TRACKING_ANALYSIS_PAGE_SIZE },
      12_000
    );
    candidates.push(...(resp?.data?.list ?? []));
    if (uniqueOrders(candidates).length >= limit) break;
    await sleep(800);
  }

  for (let pageNum = 1; uniqueOrders(candidates).length < limit && pageNum <= maxFallbackPages; pageNum++) {
    const resp = await apiPost(
      UNIFY_BASE,
      path,
      { ...baseBody, orderState: '', pageNum, pageSize: TRACKING_ANALYSIS_PAGE_SIZE },
      12_000
    );
    candidates.push(...(resp?.data?.list ?? []));
    if (!resp?.data?.hasNextPage) break;
    await sleep(800);
  }

  return uniqueOrders(candidates).slice(0, limit);
}

async function fetchTrackingCandidatesDeep(
  serviceType: string,
  serviceName: string,
  poolKind: 'register' | 'green',
  userId: number
): Promise<any[]> {
  const path =
    poolKind === 'register'
      ? 'medicalmanager/registerTrackingPool'
      : 'medicalmanager/trackingPool';
  const baseBody = trackingPoolBaseBody(userId, serviceType, serviceName);
  const byNo = new Map<string, any>();

  for (let pageNum = 1; pageNum <= TRACKING_ANALYSIS_MISSING_MAX_PAGES; pageNum++) {
    const resp = await apiPost(
      UNIFY_BASE,
      path,
      { ...baseBody, orderState: '', pageNum, pageSize: TRACKING_ANALYSIS_PAGE_SIZE },
      12_000
    );
    const list: any[] = resp?.data?.list ?? [];
    for (const order of list) {
      if (order?.subOrderNo && !byNo.has(String(order.subOrderNo))) {
        byNo.set(String(order.subOrderNo), order);
      }
    }
    if (!resp?.data?.hasNextPage) break;
    await sleep(900);
  }

  const rank = new Map(TRACKING_ANALYSIS_PREFERRED_STATES.map((state, idx) => [state, idx]));
  return [...byNo.values()]
    .sort((a, b) => {
      const ar = rank.get(a?.orderState == null ? '' : String(a.orderState)) ?? 999;
      const br = rank.get(b?.orderState == null ? '' : String(b.orderState)) ?? 999;
      if (ar !== br) return ar - br;
      const ad = String(a?.applicationDate || a?.applyDate || '');
      const bd = String(b?.applicationDate || b?.applyDate || '');
      return bd.localeCompare(ad);
    })
    .slice(0, TRACKING_ANALYSIS_SAMPLE_LIMIT);
}

async function inspectEndpoint(
  path: string,
  request: Record<string, unknown>,
  dataPicker?: (resp: any) => unknown
): Promise<AnalysisEndpointResult> {
  try {
    const resp = await apiPost(UNIFY_BASE, path, request, 15_000);
    const data = dataPicker ? dataPicker(resp) : resp?.data;
    const fields = schemaFields(data);
    return { path, ok: true, request, fields, fieldCount: fields.length };
  } catch (e) {
    return {
      path,
      ok: false,
      request,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

async function inspectEndpointWithCatalog(
  path: string,
  request: Record<string, unknown>,
  dataPicker?: (resp: any) => unknown
): Promise<{ endpoint: AnalysisEndpointResult; catalog: TrackingFieldCatalogItem[] }> {
  try {
    const resp = await apiPost(UNIFY_BASE, path, request, 15_000);
    const data = dataPicker ? dataPicker(resp) : resp?.data;
    const fields = schemaFields(data);
    return {
      endpoint: { path, ok: true, request, fields, fieldCount: fields.length },
      catalog: collectFieldCatalog(path, data),
    };
  } catch (e) {
    return {
      endpoint: {
        path,
        ok: false,
        request,
        error: e instanceof Error ? e.message : String(e),
      },
      catalog: [],
    };
  }
}

async function inspectTrackingOrder(
  userId: number,
  serviceType: string,
  serviceName: string,
  poolKind: 'register' | 'green',
  order: any
): Promise<AnalysisSample> {
  const subOrderNo = String(order.subOrderNo || '');
  const caseId = order.caseId == null ? null : String(order.caseId);
  const endpoints: AnalysisEndpointResult[] = [];
  const addEndpoint = async (
    path: string,
    request: Record<string, unknown>,
    dataPicker?: (resp: any) => unknown
  ) => {
    endpoints.push(await inspectEndpoint(path, request, dataPicker));
    await sleep(700);
  };
  const commonRecRequest = {
    userId,
    subOrderNo,
    applyNo: order.applyNo ?? '',
    orderState: order.orderState == null ? '' : String(order.orderState),
    caseStatus: order.caseStatus == null ? 'null' : String(order.caseStatus),
  };

  await addEndpoint('medicalmanager/recommendations', commonRecRequest);
  await addEndpoint('medicalmanager/caseInfo', { subOrderNo });

  if (poolKind === 'register') {
    if (caseId) {
      await addEndpoint('register/getIntendClinicInfo', { caseId });
    }
    await addEndpoint('register/getLatestRegisterInfo', { subOrderNo });
    await addEndpoint('register/ExceInfo', { subOrderNo });
  } else {
    await addEndpoint('operator/trackingStages', { subOrderNo, code: '72' });
    await addEndpoint('casemanager/clinicOrderInfo', {
      subOrderNo,
      fileType: '42',
      pageNum: 1,
      pageSize: 5,
    });
    await addEndpoint('accompanyInfo/getAccompanyInfoList', {
      subOrderNo,
      pageNum: 1,
      pageSize: 5,
    });
    await addEndpoint('medicalmanager/selectExcpHandleRecord', {
      subOrderNo,
      pageNum: 1,
      pageSize: 5,
    });
    await addEndpoint('medicalmanager/selectChooseCaseManagerInfo', { subOrderNo });
  }

  return {
    serviceType,
    serviceName,
    poolKind,
    orderState: order.orderState == null ? null : String(order.orderState),
    orderStateName: order.orderStateName == null ? null : String(order.orderStateName),
    sourceOrderNoTail: tailOrderNo(subOrderNo),
    endpoints,
  };
}

async function inspectTrackingOrderWithCatalog(
  userId: number,
  serviceType: string,
  serviceName: string,
  poolKind: 'register' | 'green',
  order: any
): Promise<AnalysisSample> {
  const subOrderNo = String(order.subOrderNo || '');
  const caseId = order.caseId == null ? null : String(order.caseId);
  const endpoints: AnalysisEndpointResult[] = [];
  const fieldCatalog: TrackingFieldCatalogItem[] = [];
  const addEndpoint = async (
    path: string,
    request: Record<string, unknown>,
    dataPicker?: (resp: any) => unknown
  ) => {
    const result = await inspectEndpointWithCatalog(path, request, dataPicker);
    endpoints.push(result.endpoint);
    fieldCatalog.push(...result.catalog);
    await sleep(850);
  };
  const commonRecRequest = {
    userId,
    subOrderNo,
    applyNo: order.applyNo ?? '',
    orderState: order.orderState == null ? '' : String(order.orderState),
    caseStatus: order.caseStatus == null ? 'null' : String(order.caseStatus),
  };

  await addEndpoint('medicalmanager/recommendations', commonRecRequest);
  await addEndpoint('medicalmanager/caseInfo', { subOrderNo });

  if (poolKind === 'register') {
    if (caseId) await addEndpoint('register/getIntendClinicInfo', { caseId });
    await addEndpoint('register/getLatestRegisterInfo', { subOrderNo });
    await addEndpoint('register/ExceInfo', { subOrderNo });
  } else {
    await addEndpoint('operator/trackingStages', { subOrderNo, code: '72' });
    await addEndpoint('casemanager/clinicOrderInfo', {
      subOrderNo,
      fileType: '42',
      pageNum: 1,
      pageSize: 5,
    });
    await addEndpoint('accompanyInfo/getAccompanyInfoList', {
      subOrderNo,
      pageNum: 1,
      pageSize: 5,
    });
    await addEndpoint('medicalmanager/selectExcpHandleRecord', {
      subOrderNo,
      pageNum: 1,
      pageSize: 5,
    });
    await addEndpoint('medicalmanager/selectChooseCaseManagerInfo', { subOrderNo });
  }

  return {
    serviceType,
    serviceName,
    poolKind,
    orderState: order.orderState == null ? null : String(order.orderState),
    orderStateName: order.orderStateName == null ? null : String(order.orderStateName),
    sourceOrderNoTail: tailOrderNo(subOrderNo),
    endpoints,
    fieldCatalog,
  };
}

let trackingAnalysisRunning = false;

async function runTrackingPoolAnalysis(mode: TrackingAnalysisMode = 'all'): Promise<void> {
  if (trackingAnalysisRunning) return;
  trackingAnalysisRunning = true;
  const startedAt = new Date().toISOString();
  try {
    const user = await getUser();
    if (!user) throw new Error('未获取到泰康用户信息');
    const greenServices = mode === 'all' || mode === 'zh-green' ? await getServiceTypeOptions() : [];
    const services =
      mode === 'missing'
        ? TRACKING_ANALYSIS_MISSING_SERVICE_TYPES
        : mode === 'zh-register'
          ? [{ serviceType: REGISTER_SERVICE_TYPE, serviceName: '挂号协助', poolKind: 'register' as const }]
          : mode === 'zh-green'
            ? greenServices.filter((svc) => svc.serviceType !== REGISTER_SERVICE_TYPE)
            : [
            ...greenServices,
            { serviceType: REGISTER_SERVICE_TYPE, serviceName: '挂号协助', poolKind: 'register' as const },
          ];
    const samples: AnalysisSample[] = [];

    await saveTrackingAnalysisState({
      status: 'running',
      mode,
      startedAt,
      updatedAt: new Date().toISOString(),
      progress: {
        serviceIndex: 0,
        serviceTotal: services.length,
        sampleCount: 0,
      },
    });

    for (let idx = 0; idx < services.length; idx++) {
      const svc = services[idx];
      await saveTrackingAnalysisState({
        status: 'running',
        mode,
        startedAt,
        updatedAt: new Date().toISOString(),
        progress: {
          currentService: `${svc.serviceName}(${svc.serviceType})`,
          serviceIndex: idx + 1,
          serviceTotal: services.length,
          sampleCount: samples.length,
        },
        result: {
          mode,
          generatedAt: new Date().toISOString(),
          sampleLimitPerService: mode === 'zh-register' || mode === 'zh-green' ? TRACKING_ZH_SAMPLE_LIMIT : TRACKING_ANALYSIS_SAMPLE_LIMIT,
          serviceTypes: services,
          samples,
        },
      });

      console.log(`[寰宇探针][追踪池分析] 开始 ${svc.serviceName}(${svc.serviceType})`);
      const candidates =
        mode === 'missing'
          ? await fetchTrackingCandidatesDeep(svc.serviceType, svc.serviceName, svc.poolKind, user.userId)
          : await fetchTrackingCandidates(
              svc.serviceType,
              svc.serviceName,
              svc.poolKind,
              user.userId,
              mode === 'zh-register' || mode === 'zh-green' ? TRACKING_ZH_SAMPLE_LIMIT : TRACKING_ANALYSIS_SAMPLE_LIMIT,
              mode === 'zh-register' || mode === 'zh-green' ? TRACKING_ZH_MAX_PAGES : TRACKING_ANALYSIS_MAX_FALLBACK_PAGES
            );
      for (const order of candidates) {
        samples.push(
          mode === 'zh-register' || mode === 'zh-green'
            ? await inspectTrackingOrderWithCatalog(user.userId, svc.serviceType, svc.serviceName, svc.poolKind, order)
            : await inspectTrackingOrder(user.userId, svc.serviceType, svc.serviceName, svc.poolKind, order)
        );
        await saveTrackingAnalysisState({
          status: 'running',
          mode,
          startedAt,
          updatedAt: new Date().toISOString(),
          progress: {
            currentService: `${svc.serviceName}(${svc.serviceType})`,
            serviceIndex: idx + 1,
            serviceTotal: services.length,
            sampleCount: samples.length,
          },
          result: {
            mode,
            generatedAt: new Date().toISOString(),
            sampleLimitPerService: mode === 'zh-register' || mode === 'zh-green' ? TRACKING_ZH_SAMPLE_LIMIT : TRACKING_ANALYSIS_SAMPLE_LIMIT,
            serviceTypes: services,
            samples,
          },
        });
        await sleep(mode === 'zh-register' || mode === 'zh-green' ? TRACKING_ZH_THROTTLE_MS : TRACKING_ANALYSIS_THROTTLE_MS);
      }
    }

    await saveTrackingAnalysisState({
      status: 'done',
      mode,
      startedAt,
      finishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      progress: {
        serviceIndex: services.length,
        serviceTotal: services.length,
        sampleCount: samples.length,
      },
      result: {
        mode,
        generatedAt: new Date().toISOString(),
        sampleLimitPerService: mode === 'zh-register' || mode === 'zh-green' ? TRACKING_ZH_SAMPLE_LIMIT : TRACKING_ANALYSIS_SAMPLE_LIMIT,
        serviceTypes: services,
        samples,
      },
    });
    console.log(`[寰宇探针][追踪池分析] 完成，样本 ${samples.length} 个`);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await saveTrackingAnalysisState({
      status: 'error',
      mode,
      startedAt,
      finishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      progress: {
        serviceIndex: 0,
        serviceTotal: 0,
        sampleCount: 0,
      },
      error,
    });
    console.error('[寰宇探针][追踪池分析] 失败:', error);
  } finally {
    trackingAnalysisRunning = false;
  }
}

// ─── 用户身份（泰康 userId / userName） ──────────────────────
let observedTaikangAccount: string | null = null;
async function getUser(): Promise<{ userId: number; userName: string; nickName: string | null } | null> {
  const token = findTaikangToken();
  if (!token) return null;
  const j = await apiGet(SYSTEM_BASE, 'system/user/getInfo');
  if (findTaikangToken() !== token) throw new TaikangSessionChanged('读取泰康用户期间登录凭证变化');
  const userId = Number(j?.data?.userid);
  const userName = typeof j?.data?.username === 'string' ? j.data.username.trim() : '';
  if (!Number.isInteger(userId) || userId <= 0 || !userName) return null;
  observedTaikangAccount = userName;
  return { userId, userName, nickName: j?.data?.nickName ?? j?.data?.sysUser?.nickName ?? userName };
}

async function confirmIdentity(identity: CollectionIdentity): Promise<void> {
  assertSession(identity);
  const j = await apiGet(SYSTEM_BASE, 'system/user/getInfo', undefined, identity);
  if (Number(j?.data?.userid) !== identity.userId || j?.data?.username !== identity.userName) {
    throw new TaikangSessionChanged('泰康账号已变化，本轮采集作废');
  }
}

// ─── 个人池列表 ──────────────────────────────────────────────
// 通用翻页拉全：传入接口 path 和基础 body（不含 pageNum/pageSize）
// poolType: 挂号协助走 register；其余绿通业务（陪诊/住院/...）走 general。
// 给每条订单打上 __poolType 标签，后续合并去重不丢失来源信息。
async function fetchPoolAll(
  path: string,
  baseBody: Record<string, unknown>,
  poolType: 'register' | 'general',
  identity: CollectionIdentity
): Promise<any[]> {
  const all: any[] = [];
  for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
    const j = await apiPost(UNIFY_BASE, path, { ...baseBody, pageNum, pageSize: PAGE_SIZE }, undefined, identity);
    const data = j?.data;
    const list: any[] = data?.list ?? [];
    for (const o of list) {
      if (o) (o as any).__poolType = poolType;
    }
    all.push(...list);
    if (!data?.hasNextPage) break;
    if (pageNum === MAX_PAGES) throw new Error(`列表分页超过 ${MAX_PAGES} 页: ${path}`);
  }
  return all;
}

// 同时拉两套池：挂号协助(registerIndividualPool) + 其余绿通业务(individualPool)，
// 按 subOrderNo 去重合并。同号不同池时优先保留挂号侧（rare 但偶发）。
async function fetchAllOrders(identity: CollectionIdentity): Promise<any[]> {
  const { userId, userName } = identity;
  const [register, others] = await Promise.all([
    fetchPoolAll(
      'medicalmanager/registerIndividualPool',
      { userId, serviceType: REGISTER_SERVICE_TYPE },
      'register', identity
    ),
    fetchPoolAll(
      'medicalmanager/individualPool',
      { userId, userName },
      'general', identity
    ),
  ]);
  const byOrderNo = new Map<string, any>();
  for (const o of [...others, ...register]) {
    // register 后写入会覆盖 general，保证挂号优先
    if (o?.subOrderNo) {
      o.__pool = 'personal';
      byOrderNo.set(o.subOrderNo, o);
    }
  }
  return [...byOrderNo.values()];
}

// 公共池（待申领订单，所有泰康账号都能看到，无归属）。
// 接口同样分两套：挂号协助 registerWaitingPool + 其余绿通 waitingPool。
// 每台插件都采、不设主采集者；后端按 sourceOrderNo upsert 天然去重。
async function fetchPublicOrders(identity: CollectionIdentity): Promise<any[]> {
  const { userName } = identity;
  const [register, others] = await Promise.all([
    fetchPoolAll(
      'medicalmanager/registerWaitingPool',
      { provider: PROVIDER, serviceType: REGISTER_SERVICE_TYPE },
      'register', identity
    ),
    fetchPoolAll(
      'medicalmanager/waitingPool',
      { provider: PROVIDER, userName },
      'general', identity
    ),
  ]);
  const byOrderNo = new Map<string, any>();
  for (const o of [...others, ...register]) {
    if (o?.subOrderNo) {
      o.__pool = 'public';
      byOrderNo.set(o.subOrderNo, o);
    }
  }
  return [...byOrderNo.values()];
}

// ─── 单订单详情与附件 ────────────────────────────────────────
// 详情正文和附件分开采集、上报，正文保存后即可触发远程建单。
async function fetchOrderDetail(identity: CollectionIdentity, order: any): Promise<any> {
  const { userId } = identity;
  const subOrderNo = order.subOrderNo;
  const applyNo = order.applyNo;
  // 两种业务的入参不同（挂号协助用 caseStatus，其余用 orderState），列表项里都有，
  // 一并带上以兼容所有业务。
  await confirmIdentity(identity);
  const recResp = await apiPostDetailWithRetry('medicalmanager/recommendations', {
    userId,
    subOrderNo,
    applyNo,
    orderState: order.orderState == null ? '' : String(order.orderState),
    caseStatus: order.caseStatus == null ? 'null' : String(order.caseStatus),
  }, identity);
  const rec = recResp?.data ?? null;
  if (!rec) {
    throw new Error('EMPTY_DETAIL: recommendations 未返回详情数据');
  }
  if (rec.subOrderNo && String(rec.subOrderNo) !== String(subOrderNo)) {
    throw new Error('详情订单号与个人池订单号不一致');
  }

  await confirmIdentity(identity);
  return { detail: { recommendations: rec } };
}

async function fetchOrderAttachments(identity: CollectionIdentity, order: any): Promise<any> {
  const { subOrderNo } = order;
  // 证件图片：每种 fileType 各拉一次，fileUrl 实际是 base64
  await confirmIdentity(identity);
  let attachmentsComplete = true;
  const imgPages = await Promise.all(FETCH_FILE_TYPES.map(async (ft) => {
    const pages: any[] = [];
    try {
      for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
        const page = await apiPostDetailWithRetry(
          'ecm/getImage',
          { subOrderNo, fileType: ft, pageNum, pageSize: 5 },
          identity
        );
        pages.push(...(page?.data?.list ?? []));
        if (!page?.data?.hasNextPage) return pages;
      }
      throw new Error(`图片分页超过 ${MAX_PAGES} 页: ${ft}`);
    } catch (error) {
      if (error instanceof TaikangAuthError || error instanceof TaikangSessionChanged) throw error;
      attachmentsComplete = false;
      console.warn(`[寰宇探针] 附件采集失败，不阻挡详情建单: ${subOrderNo} fileType=${ft}`, error);
      return pages;
    }
  }));
  const attachments: any[] = [];
  imgPages.forEach((page, idx) => {
    const ft = FETCH_FILE_TYPES[idx];
    const list: any[] = page;
    for (const item of list) {
      if (!item?.fileUrl || !item?.fileId) {
        attachmentsComplete = false;
        console.warn(`[寰宇探针] 附件数据不完整，不阻挡详情建单: ${subOrderNo} fileType=${ft}`);
        continue;
      }
      const { fileUrl, ...rawMeta } = item;
      attachments.push({
        fileType: ft,
        fileId: String(item.fileId),
        fileName: item.fileName || `${item.fileId}.${item.fileDataType || 'jpg'}`,
        mimeType: `image/${item.fileDataType || 'jpeg'}`,
        base64: fileUrl,
        rawJson: rawMeta,
      });
    }
  });

  await confirmIdentity(identity);
  return { attachments, attachmentsComplete };
}

// ─── 列表项 → 上报给后端的精简结构 ──────────────────────────
function toReportedOrder(o: any) {
  const taikangOrderState = o.orderState == null ? null : String(o.orderState);
  const taikangOrderStateName = o.orderStateName == null ? null : String(o.orderStateName);
  const taikangCaseStatus = o.caseStatus == null ? null : String(o.caseStatus);
  const taikangWaitType = o.waitType == null ? null : String(o.waitType);
  const taikangServState = o.servState == null ? null : String(o.servState);

  return {
    sourceOrderNo: o.subOrderNo,
    orderId: o.subOrderNo, // 兼容旧字段
    pool: o.__pool || 'personal', // 'personal' 个人池(已申领) | 'public' 公共池(待申领)
    poolType: o.__poolType, // 'register' | 'general'，给 trayapp 分 tab 用
    applyNo: o.applyNo,
    crmApplyNo: o.crmApplyNo,
    caseId: o.caseId,
    // 保留泰康原始状态字段名。status/orderState/caseStatus 只作为旧后端兼容字段保留。
    taikangOrderState,
    taikangOrderStateName,
    taikangCaseStatus,
    taikangWaitType,
    taikangServState,
    status: taikangOrderStateName,
    orderState: taikangOrderState,
    caseStatus: taikangCaseStatus,
    serviceType: o.serviceName || o.itemName, // 业务可读名（陪诊/住院/挂号协助...）
    patientName: o.patientName,
    insurName: o.insurName,
    sex: o.sex,
    // 客户手机号：泰康个人池列表里多个字段名都见过，按优先级兜底。
    // 列表接口若不返回，则为 null，等订单详情 caseInfo.paMobile 入库后补。
    paMobile:
      o.paMobile ||
      o.patientMobile ||
      o.patientPhone ||
      o.mobile ||
      o.phone ||
      o.contactPhone ||
      null,
    hospital: o.intendHos || o.clinicHos || null,
    dept: o.intendDept || o.clinicDept || null,
    doctor: o.intendDoc || null,
    intendDate: o.intendDate || null,
    intendDateAmorpm: o.intendDateAmorpm || null,
    networkTag: o.labelName,
    planName: o.planName,
    planAlias: o.planAlias,
    packetName: o.packetName,
    productName: o.productName,
    itemName: o.itemName,
    // 工作台的“申请时间”对应泰康 applicationDate；applyDate 是列表“入池时间”。
    applyTime: o.applicationDate || null,
    applicationDate: o.applicationDate,
    mmgrApplyDate: o.mmgrApplyDate,
    taikangRawJson: o,
    rawJson: o,
  };
}

// ─── 增量调度 ────────────────────────────────────────────────
// 状态指纹：状态码 + 状态名 + 关键时间戳，任一变化即重新抓详情。
// 持久化到 chrome.storage.local，使 content script 重启（页面刷新/重开标签）
// 后仍记得已抓过的订单及其状态，避免每次重启都全量重抓。
const FINGERPRINT_STORAGE_PREFIX = 'orderFingerprints:v2:';
const lastFingerprint = new Map<string, string>();
let fingerprintAccount: string | null = null;
let collectorGeneration: string | null = null;
let pendingBaselineRequestId: string | null = null;
let lastBaselineRequestId: string | null = null;

// 指纹只用订单状态机字段。时间字段（mmgrApplyDate 等）经实测要么是批量固定值、
// 要么是 null，对"判断订单是否更新"无贡献，故去掉。orderState 是状态机核心，
// 订单推进时必变，是最可靠的增量信号。
function fingerprint(o: any): string {
  return [o.orderState, o.orderStateName, o.caseStatus]
    .map((v) => (v == null ? '' : String(v)))
    .join('|');
}

async function loadFingerprints(account: string): Promise<void> {
  if (fingerprintAccount === account) return;
  lastFingerprint.clear();
  fingerprintAccount = account;
  try {
    const key = FINGERPRINT_STORAGE_PREFIX + account;
    const r = await chrome.storage.local.get(key);
    const obj = r[key];
    if (obj && typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string') lastFingerprint.set(k, v);
      }
      console.log(`[寰宇探针][本地缓存] 加载 ${lastFingerprint.size} 条订单指纹`);
    }
  } catch (e) {
    console.warn('[寰宇探针] 加载指纹缓存失败:', e);
  }
}

async function saveFingerprints(account: string): Promise<void> {
  if (fingerprintAccount !== account) return;
  try {
    await chrome.storage.local.set({
      [FINGERPRINT_STORAGE_PREFIX + account]: Object.fromEntries(lastFingerprint),
    });
  } catch (e) {
    console.warn('[寰宇探针] 保存指纹缓存失败:', e);
  }
}

async function isCollectPaused(): Promise<boolean> {
  const cfg = await chrome.storage.local.get('collectPaused');
  return cfg.collectPaused !== false;
}

let polling = false;

async function claimCollector(): Promise<string | null> {
  const response = await chrome.runtime.sendMessage({ type: 'CLAIM_COLLECTOR' });
  collectorGeneration = response?.ok && typeof response.generation === 'string'
    ? response.generation : null;
  return collectorGeneration;
}

async function sendCollected(type: 'SYNC_ORDERS' | 'ORDER_DETAIL_FETCHED' | 'ORDER_ATTACHMENTS_FETCHED' | 'OUTPATIENT_COMPLETION_LEASE' | 'OUTPATIENT_COMPLETION_RESULT' | 'TAIKANG_CANCELLATION_BATCH' | 'REGISTRATION_APPLICATION_LEASE' | 'REGISTRATION_APPLICATION_RESULT', identity: CollectionIdentity, payload: unknown) {
  assertSession(identity);
  const response = await chrome.runtime.sendMessage({
    type,
    protocolVersion: 2,
    account: identity.userName,
    userId: identity.userId,
    generation: identity.generation,
    batchId: identity.batchId,
    requestId: crypto.randomUUID(),
    payload,
  });
  if (!response?.ok) {
    await claimCollector();
    assertSession(identity);
    throw new Error(response?.error || '后台未确认保存');
  }
  return response;
}

let registrationApplicationRunning = false;
const registrationIdle = new RegistrationIdleGate();
async function pollRegistrationApplications(): Promise<void> {
  if (registrationApplicationRunning) return;
  const currentToken = findTaikangToken();
  if (!registrationIdle.shouldPoll(Boolean(currentToken), observedTaikangAccount)) return;
  registrationApplicationRunning = true;
  try {
    const generation = await claimCollector();
    const token = findTaikangToken();
    if (!generation || !token) return;
    const user = await getUser();
    if (!user || token !== findTaikangToken()) return;
    const identity: CollectionIdentity = { ...user, token, generation, batchId: crypto.randomUUID() };
    for (let count = 0; count < 10; count++) {
      await confirmIdentity(identity);
      const ack = await sendCollected('REGISTRATION_APPLICATION_LEASE', identity, {});
      const payload = ack.payload as { task?: { source_order_no?: string; lease_id?: string }; availability?: 'waiting' | 'retry' | 'done' } | null;
      const task = payload?.task;
      if (!task) {
        if (!payload?.availability) throw new Error('挂号协助任务状态无效');
        registrationIdle.defer(user.userName, payload.availability);
        break;
      }
      if (!task.source_order_no || !task.lease_id) throw new Error('挂号协助申请号查询任务无效');
      let result: { status: 'found' | 'not_found' | 'conflict' | 'error'; applicationNo?: string; source?: 'personal' | 'tracking'; errorMessage?: string };
      try {
        result = await lookupRegistrationApplication(task.source_order_no, async (pool, sourceOrderNo, pageNum) => {
          await confirmIdentity(identity);
          const response = await apiPost(UNIFY_BASE, pool === 'personal' ? 'medicalmanager/registerIndividualPool' : 'medicalmanager/registerTrackingPool',
            pool === 'personal' ? { userId: identity.userId, serviceType: REGISTER_SERVICE_TYPE, subOrderNo: sourceOrderNo, pageNum, pageSize: PAGE_SIZE }
              : { ...trackingPoolBaseBody(identity.userId, REGISTER_SERVICE_TYPE, '挂号协助'), subOrderNo: sourceOrderNo, pageNum, pageSize: PAGE_SIZE }, 15000, identity);
          return response;
        });
      } catch (error) {
        if (error instanceof TaikangAuthError || error instanceof TaikangSessionChanged) throw error;
        result = { status: 'error', errorMessage: error instanceof Error ? error.message.slice(0, 500) : '查询失败' };
      }
      await sendCollected('REGISTRATION_APPLICATION_RESULT', identity, { sourceOrderNo: task.source_order_no, leaseId: task.lease_id, ...result });
      await sleep(800);
    }
  } catch (error) { console.warn('[寰宇探针] 挂号协助申请号查询暂停', error); }
  finally { registrationApplicationRunning = false; }
}

let cancellationScanRunning = false;
async function pollTaikangCancellations(): Promise<void> {
  if (cancellationScanRunning) return;
  cancellationScanRunning = true;
  try {
    const generation = await claimCollector();
    if (!generation) return;
    const token = findTaikangToken();
    if (!token) return;
    const user = await getUser();
    if (!user || token !== findTaikangToken()) return;
    const identity: CollectionIdentity = { ...user, token, generation, batchId: crypto.randomUUID() };
    const window = cancellationWindow();
    const seen = new Set<string>();
    for (let pageNum = 1; pageNum <= 1000; pageNum++) {
      await confirmIdentity(identity);
      const response = await apiPost(UNIFY_BASE, 'medicalmanager/trackingPool', {
        ...trackingPoolBaseBody(identity.userId, '', ''), orderState: 16,
        applyStartTime: window.start, applyEndTime: window.end, pageNum, pageSize: 100
      }, 15000, identity);
      const page = cancellationPage(response);
      const items = page.items.filter(item => { if (seen.has(item.sourceOrderNo)) return false; seen.add(item.sourceOrderNo); return true; });
      for (let index = 0; index < items.length; index += 10) await sendCollected('TAIKANG_CANCELLATION_BATCH', identity, items.slice(index, index + 10));
      if (!page.hasNextPage) return;
      if (pageNum === 1000) throw new Error('泰康取消追踪池分页未完成');
      await sleep(800);
    }
  } catch (error) {
    console.warn('[寰宇探针] 泰康取消同步扫描失败', error);
  } finally { cancellationScanRunning = false; }
}

async function checkOutpatientCompletion(identity: CollectionIdentity): Promise<void> {
  for (let count = 0; count < 10; count++) {
    await confirmIdentity(identity);
    const ack = await sendCollected('OUTPATIENT_COMPLETION_LEASE', identity, {});
    const task = ack.payload as { source_order_no?: string; lease_id?: string } | null;
    if (!task) break;
    if (!task.source_order_no || !task.lease_id) throw new Error('全程门诊查询任务不完整');
    const sourceOrderNo = task.source_order_no;
    let outcome: 'found' | 'not_found' | 'error' = 'error';
    let state: string | undefined;
    let stateName: string | undefined;
    try {
      const matches: TrackingMatch[] = [];
      for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
        const response = await apiPost(UNIFY_BASE, 'medicalmanager/trackingPool', {
          ...trackingPoolBaseBody(identity.userId, '', ''), subOrderNo: sourceOrderNo, pageNum, pageSize: PAGE_SIZE
        }, 15_000, identity);
        const page = parseTrackingPage(response, sourceOrderNo);
        matches.push(...page.matches);
        if (!page.hasNextPage) break;
        if (pageNum === MAX_PAGES) throw new Error('泰康追踪池结果分页未完成');
        await sleep(800);
      }
      const result = classifyTrackingMatches(matches);
      outcome = result.outcome;
      state = result.state;
      stateName = result.stateName;
    } catch (error) {
      if (error instanceof TaikangAuthError || error instanceof TaikangSessionChanged) throw error;
      console.warn('[寰宇探针] 全程门诊状态查询失败', error);
    }
    await confirmIdentity(identity);
    await sendCollected('OUTPATIENT_COMPLETION_RESULT', identity, { sourceOrderNo, leaseId: task.lease_id, outcome, ...(state ? { state } : {}), ...(stateName ? { stateName } : {}) });
    await sleep(2000);
  }
}

// 完成同步不依赖普通采集开关、个人池查询或列表上报。
let outpatientCompletionRunning = false;
async function pollOutpatientCompletion(): Promise<void> {
  if (outpatientCompletionRunning) return;
  outpatientCompletionRunning = true;
  try {
    const generation = await claimCollector();
    if (!generation) return;
    const token = findTaikangToken();
    if (!token) return;
    const user = await getUser();
    if (token !== findTaikangToken()) throw new TaikangSessionChanged('获取账号时凭证变化');
    if (!user) return;
    await checkOutpatientCompletion({ ...user, token, generation, batchId: crypto.randomUUID() });
  } catch (error) {
    console.warn('[寰宇探针] 全程门诊检查暂停', error);
  } finally {
    outpatientCompletionRunning = false;
  }
}

async function pollOnce(): Promise<void> {
  if (polling) return;
  polling = true;
  let identity: CollectionIdentity | null = null;
  let sessionMonitor: ReturnType<typeof setInterval> | null = null;
  try {
    if (await isCollectPaused()) {
      console.log('[寰宇探针] 采集已暂停，跳过本轮');
      return; // finally 会复位 polling
    }
    const generation = await claimCollector();
    if (!generation) return;
    const token = findTaikangToken();
    if (!token) throw new TaikangAuthError('未找到泰康登录凭证');
    const user = await getUser();
    if (token !== findTaikangToken()) throw new TaikangSessionChanged('获取账号时凭证变化');
    if (!user) {
      console.warn('[寰宇探针] 未获取到泰康用户信息，跳过本轮');
      return;
    }
    identity = { ...user, token, generation, batchId: crypto.randomUUID() };
    sessionMonitor = setInterval(() => {
      if (!identity || findTaikangToken() === identity.token) return;
      const oldGeneration = identity.generation;
      collectorGeneration = null;
      if (sessionMonitor) clearInterval(sessionMonitor);
      sessionMonitor = null;
      void chrome.runtime.sendMessage({ type: 'INVALIDATE_COLLECTOR', generation: oldGeneration }).catch(() => {});
    }, 2000);
    await loadFingerprints(user.userName);
    const baselineRequestId = crypto.randomUUID();
    pendingBaselineRequestId = baselineRequestId;
    void chrome.runtime.sendMessage({
      type: 'REQUEST_FINGERPRINT_BASELINE',
      account: user.userName, userId: user.userId, generation, requestId: baselineRequestId,
    }).catch(() => {});

    // 个人池(已申领，要抓详情)能成功拉到 = 登录态有效。登录判定只看个人池，
    // 详情阶段、公共池的个别失败都不上升为"全局过期"。
    const personal = await fetchAllOrders(identity);
    // 公共池(待申领，只上报列表不抓详情)，失败不影响个人池主流程
    let publicOrders: any[] = [];
    try {
      publicOrders = await fetchPublicOrders(identity);
    } catch (e) {
      if (e instanceof TaikangAuthError || e instanceof TaikangSessionChanged) throw e;
      console.warn('[寰宇探针] 公共池采集失败（忽略本轮公共池）:', e);
    }
    await confirmIdentity(identity);
    onAuthOk(identity);

    // 1. 上报全量列表（个人池 + 公共池）。同号去重，个人池优先（有归属、有详情）
    const byNo = new Map<string, any>();
    for (const o of [...publicOrders, ...personal]) {
      if (o?.subOrderNo) byNo.set(o.subOrderNo, o);
    }
    const listAck = await sendCollected('SYNC_ORDERS', identity, [...byNo.values()].map(toReportedOrder));
    await confirmIdentity(identity);
    for (let waited = 0; waited < 10_000 && lastBaselineRequestId !== baselineRequestId; waited += 200) {
      await sleep(200);
      assertSession(identity);
    }
    if (lastBaselineRequestId !== baselineRequestId) {
      // 后端基线不可用时全部重抓，不能凭本地缓存认定详情已完整保存。
      lastFingerprint.clear();
    }
    const acceptedPersonal = new Set<string>(listAck.acceptedPersonalOrderNos ?? []);

    // 2. 增量筛选需要抓详情的订单（只对个人池——公共池待申领无详情可抓）
    const changed = personal.filter((o) => {
      if (!o.subOrderNo || !acceptedPersonal.has(String(o.subOrderNo))) return false;
      return lastFingerprint.get(o.subOrderNo) !== fingerprint(o);
    });
    console.log(
      `[寰宇探针] 个人池 ${personal.length} 条 / 公共池 ${publicOrders.length} 条，需抓详情 ${changed.length} 条`
    );

    // 3. 串行抓详情（限流）。详情失败（含鉴权）只跳过该单，不报全局过期。
    // 边抓边存指纹：每 10 条落一次盘 + 结束落一次，避免首轮几百条抓到一半
    // 被刷新/抖断时整轮进度丢失、下次又全量重抓。
    let savedSinceFlush = 0;
    for (const o of changed) {
      if (await isCollectPaused()) {
        console.log('[寰宇探针] 采集已暂停，中断本轮详情抓取');
        break;
      }
      try {
        await confirmIdentity(identity);
        const fp = fingerprint(o);
        const bundle = await fetchOrderDetail(identity, o);
        await confirmIdentity(identity);
        await sendCollected('ORDER_DETAIL_FETCHED', identity, {
          sourceOrderNo: o.subOrderNo,
          detail: bundle.detail,
          fingerprint: fp,
        });
        // 正文保存 ACK 后，后端已可以创建远程主单；附件采集和保存独立进行。
        const attachmentBundle = await fetchOrderAttachments(identity, o);
        const attachmentAck = await sendCollected('ORDER_ATTACHMENTS_FETCHED', identity, {
          sourceOrderNo: o.subOrderNo,
          attachments: attachmentBundle.attachments,
          attachmentsComplete: attachmentBundle.attachmentsComplete,
          fingerprint: fp,
        });
        if (attachmentAck.attachmentsComplete !== false) {
          // 只有附件全部采集并保存后才推进指纹；否则下轮重试附件。
          lastFingerprint.set(o.subOrderNo, fp);
          savedSinceFlush++;
        }
        console.log(`[寰宇探针] 详情正文已保存: ${o.subOrderNo} 附件=${attachmentBundle.attachments.length} 附件完整=${attachmentAck.attachmentsComplete !== false}`);
        if (savedSinceFlush >= 10) {
          await saveFingerprints(identity.userName);
          savedSinceFlush = 0;
        }
      } catch (e) {
        const err = e instanceof Error ? e.message : String(e);
        console.error(`[寰宇探针] 抓详情失败 ${o.subOrderNo}:`, err);
        // 若是鉴权类错误，可能 token 刚好过期，中断本轮剩余详情，等下轮重试
        if (e instanceof TaikangAuthError || e instanceof TaikangSessionChanged) throw e;
      }
      await sleep(DETAIL_THROTTLE_MS);
    }
    if (savedSinceFlush > 0) await saveFingerprints(identity.userName);
  } catch (e) {
    if (e instanceof TaikangAuthError) {
      onAuthFail(e.message, identity);
    } else if (e instanceof TaikangSessionChanged) {
      console.warn('[寰宇探针] 登录状态变化，放弃本轮未完成数据');
      if (identity) {
        await chrome.runtime.sendMessage({ type: 'INVALIDATE_COLLECTOR', generation: identity.generation }).catch(() => {});
      }
      collectorGeneration = null;
      setTimeout(() => void pollOnce(), 5000);
    } else {
      console.error('[寰宇探针] 轮询异常:', e);
    }
  } finally {
    if (sessionMonitor) clearInterval(sessionMonitor);
    polling = false;
  }
}

// ─── 登录态状态处理 ──────────────────────────────────────────
// 泰康 access token 短命、靠前端自动 refresh 续期。我们的轮询偶尔会撞上
// "token 刚过期、前端尚未刷新"的窗口而单次失败。因此不单次失败就报警：
// 连续 N 轮（含一次 30s 快速重试）都失败才认定真过期。
const AUTH_FAIL_THRESHOLD = 2;
const AUTH_RETRY_DELAY_MS = 30_000;
let authFailStreak = 0;
let authRetryTimer: ReturnType<typeof setTimeout> | null = null;

function onAuthOk(identity: CollectionIdentity) {
  authFailStreak = 0;
  if (authRetryTimer) {
    clearTimeout(authRetryTimer);
    authRetryTimer = null;
  }
  removeExpiredBanner();
  chrome.runtime.sendMessage({ type: 'TAIKANG_TOKEN_STATUS', ok: true, at: Date.now(),
    account: identity.userName, generation: identity.generation });
}

function onAuthFail(reason: string, identity: CollectionIdentity | null) {
  authFailStreak++;
  console.warn(
    `[寰宇探针] 登录态校验失败 (${authFailStreak}/${AUTH_FAIL_THRESHOLD}): ${reason}`
  );
  if (authFailStreak < AUTH_FAIL_THRESHOLD) {
    // 可能只是 token 短暂过期、前端还没 refresh —— 30s 后快速重试，先不报警
    if (authRetryTimer) clearTimeout(authRetryTimer);
    authRetryTimer = setTimeout(() => void pollOnce(), AUTH_RETRY_DELAY_MS);
    return;
  }
  // 连续多轮确认失败，才认定真过期
  // 登录失效仅记录日志并同步后台状态，不在业务页面展示提示。
  if (identity) chrome.runtime.sendMessage({ type: 'TAIKANG_TOKEN_STATUS', ok: false, reason,
    account: identity.userName, generation: identity.generation });
}

// ─── 登录过期提示条（注入泰康页面顶部） ──────────────────────
const EXPIRED_BANNER_ID = 'huanyu-token-expired-banner';

// 清除旧版本可能遗留的登录失效提示条。
removeExpiredBanner();

function removeExpiredBanner() {
  document.getElementById(EXPIRED_BANNER_ID)?.remove();
}

// ─── 启动 ─────────────────────────────────────────────────────
let pollingStarted = false;
function startPolling() {
  if (pollingStarted) return;
  pollingStarted = true;
  setTimeout(() => void pollOnce(), POLL_FIRST_DELAY_MS);
  setInterval(() => void pollOnce(), POLL_INTERVAL_MS);
  setTimeout(() => void pollOutpatientCompletion(), POLL_FIRST_DELAY_MS);
  setInterval(() => void pollOutpatientCompletion(), POLL_INTERVAL_MS);
  setTimeout(() => void pollTaikangCancellations(), POLL_FIRST_DELAY_MS);
  setInterval(() => void pollTaikangCancellations(), 10 * 60 * 1000);
  setTimeout(() => void pollRegistrationApplications(), POLL_FIRST_DELAY_MS);
  setInterval(() => void pollRegistrationApplications(), POLL_INTERVAL_MS);
  setInterval(() => {
    void claimCollector().then((generation) => {
      if (generation && !polling && fingerprintAccount === null) void pollOnce();
    }).catch(() => { collectorGeneration = null; });
  }, 15_000);
}

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (data?.source !== 'HYYD_EDIT_PAGE_PROBE' || !data.payload) return;
  const payload = data.payload as EditPageNetworkEvent;
  if (payload.kind === 'installed') {
    console.log('[寰宇探针][编辑页分析] 页面接口监听已安装');
    return;
  }
  if (!payload.path?.includes('/ccm-unify/')) return;
  void appendEditNetworkEvent(payload);
});

let formRecorderUserPromise: ReturnType<typeof getUser> | null = null;
let formRecorderToken: string | null = null;
function getFormRecorderUser(): ReturnType<typeof getUser> {
  const token = findTaikangToken();
  if (!token) return Promise.reject(new Error('未检测到泰康登录凭证'));
  if (!formRecorderUserPromise || formRecorderToken !== token) {
    formRecorderToken = token;
    const lookup = getUser().catch((error) => {
      if (formRecorderUserPromise === lookup) formRecorderUserPromise = null;
      throw error;
    });
    formRecorderUserPromise = lookup;
  }
  return formRecorderUserPromise;
}
// 填报记录功能尚未上线，暂不展示页面提示，避免干扰业务操作。
document.getElementById('hyyd-form-recorder-status')?.remove();

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || event.data?.source !== 'HYYD_FORM_RECORDER_V1') return;
  const session = event.data.session;
  const record = event.data.event;
  if (!session || !record || typeof session !== 'object' || typeof record !== 'object') return;
  const userPromise = getFormRecorderUser();
  void userPromise
    .then(async (user) => {
      if (!user) throw new Error('未获取到泰康登录账号');
      const response = await chrome.runtime.sendMessage({
        type: record.kind === 'screenshot' ? 'RECORD_TAIKANG_FORM_SCREENSHOT' : 'RECORD_TAIKANG_FORM_EVENT',
        account: user.userName,
        userId: user.userId,
        session,
        event: record,
      });
      if (!response?.ok) throw new Error(response?.error || '录制事件保存失败');
      document.getElementById('hyyd-form-recorder-status')?.remove();
    })
    .catch((error) => {
      if (formRecorderUserPromise === userPromise) formRecorderUserPromise = null;
      const message = error instanceof Error ? error.message : String(error);
      console.error('[寰宇探针][填报记录] 保存失败:', message);
    });
});

function updateFormRecordingConfig(enabled: boolean): void {
  window.postMessage({ source: 'HYYD_FORM_RECORDER_CONFIG', enabled }, location.origin);
}
void chrome.runtime.sendMessage({ type: 'GET_TAIKANG_FORM_RECORDING_CONFIG' })
  .then((response) => updateFormRecordingConfig(response?.enabled === true))
  .catch(() => updateFormRecordingConfig(false));
window.postMessage({ source: 'HYYD_FORM_RECORDER_READY' }, location.origin);

// 接收 background 经 WS 取回的后端指纹基线。
// 这是避免"刷新/换机时全量重抓泰康"的关键：本地无缓存时也能从后端拿到
// 已采订单的状态指纹，只对新增/状态变化的订单访问泰康。
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'TAIKANG_FORM_RECORDING_CONFIG') {
    updateFormRecordingConfig(msg.enabled === true);
    return false;
  }
  if (msg?.type === 'GET_TAIKANG_USER') {
    void getFormRecorderUser()
      .then((user) => sendResponse?.(user ? { ok: true, user } : { ok: false, error: '未获取到泰康登录账号' }))
      .catch((error) => sendResponse?.({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }

  if (msg?.type === 'OPEN_TAIKANG_ORDER_ENTRY') {
    const sourceOrderNo = typeof msg.sourceOrderNo === 'string' ? msg.sourceOrderNo.trim() : '';
    if (!sourceOrderNo || !isOpenTaikangOrderSearchPlan(msg.searchPlan)) {
      sendResponse?.({ ok: false, error: '泰康订单定位指令参数无效' });
      return false;
    }
    void openTaikangOrderEntry(sourceOrderNo, msg.searchPlan)
      .then((result) => sendResponse?.({ ok: true, result }))
      .catch((error) => sendResponse?.({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }

  if (msg?.type === 'FINGERPRINT_BASELINE' && msg.account === fingerprintAccount &&
      msg.requestId === pendingBaselineRequestId && msg.payload && typeof msg.payload === 'object') {
    const backendEntries = Object.entries(msg.payload).filter(([, v]) => typeof v === 'string');
    const backendKeys = new Set(backendEntries.map(([k]) => k));

    let removed = 0;
    for (const k of [...lastFingerprint.keys()]) {
      if (!backendKeys.has(k)) {
        lastFingerprint.delete(k);
        removed++;
      }
    }
    let upserted = 0;
    for (const [k, v] of backendEntries) {
      lastFingerprint.set(k, v as string);
      upserted++;
    }

    console.log(
      `[寰宇探针][后端] 载入指纹基线 ${backendEntries.length} 条（写入 ${upserted}，清理本地多余 ${removed}）`
    );
    lastBaselineRequestId = msg.requestId;
    void saveFingerprints(msg.account);
    startPolling();
  }

  if (msg?.type === 'CLEAR_LOCAL_CACHE') {
    lastFingerprint.clear();
    if (fingerprintAccount) void chrome.storage.local.remove(FINGERPRINT_STORAGE_PREFIX + fingerprintAccount);
    console.log('[寰宇探针][本地缓存] 已清理订单指纹缓存');
  }

  if (msg?.type === 'START_TRACKING_POOL_ANALYSIS') {
    if (trackingAnalysisRunning) {
      sendResponse?.({ ok: true, running: true });
      return true;
    }
    void runTrackingPoolAnalysis('all');
    sendResponse?.({ ok: true, running: true });
    return true;
  }

  if (msg?.type === 'START_MISSING_TRACKING_POOL_ANALYSIS') {
    if (trackingAnalysisRunning) {
      sendResponse?.({ ok: true, running: true });
      return true;
    }
    void runTrackingPoolAnalysis('missing');
    sendResponse?.({ ok: true, running: true });
    return true;
  }

  if (msg?.type === 'START_TRACKING_POOL_ZH_REGISTER') {
    if (trackingAnalysisRunning) {
      sendResponse?.({ ok: true, running: true });
      return true;
    }
    void runTrackingPoolAnalysis('zh-register');
    sendResponse?.({ ok: true, running: true });
    return true;
  }

  if (msg?.type === 'START_TRACKING_POOL_ZH_GREEN') {
    if (trackingAnalysisRunning) {
      sendResponse?.({ ok: true, running: true });
      return true;
    }
    void runTrackingPoolAnalysis('zh-green');
    sendResponse?.({ ok: true, running: true });
    return true;
  }

  if (msg?.type === 'START_EDIT_PAGE_PROBE') {
    void (async () => {
      const now = new Date().toISOString();
      const prev = await getEditAnalysisState();
      await saveEditAnalysisState({
        startedAt: prev.startedAt || now,
        updatedAt: now,
        snapshots: prev.snapshots,
        networkEvents: prev.networkEvents,
        automationEvents: prev.automationEvents,
      });
      installEditPageProbe();
      sendResponse?.({ ok: true });
    })();
    return true;
  }

  if (msg?.type === 'SCAN_EDIT_PAGE_FORM') {
    void appendEditSnapshot('manual')
      .then((snapshot) => sendResponse?.({ ok: true, fieldCount: snapshot.fields.length }))
      .catch((e) => sendResponse?.({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (msg?.type === 'START_EDIT_PAGE_AUTO_TRIAL') {
    void runEditPageAutoTrial()
      .then((result) => sendResponse?.({ ok: true, ...result }))
      .catch((e) => sendResponse?.({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (msg?.type === 'START_EDIT_AUTO_REGISTER_PERSONAL') {
    void runEditPageAutoEntry('register-personal')
      .then((result) => sendResponse?.({ ok: true, ...result }))
      .catch((e) => sendResponse?.({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (msg?.type === 'START_EDIT_AUTO_GREEN_PERSONAL') {
    void runEditPageAutoEntry('green-personal')
      .then((result) => sendResponse?.({ ok: true, ...result }))
      .catch((e) => sendResponse?.({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (msg?.type === 'START_EDIT_AUTO_CASE_SERVICE') {
    void runEditPageAutoEntry('case-service')
      .then((result) => sendResponse?.({ ok: true, ...result }))
      .catch((e) => sendResponse?.({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (msg?.type === 'START_EDIT_BATCH_REGISTER_PERSONAL') {
    void runEditPageBatchEntry('register-personal')
      .then((result) => sendResponse?.({ ok: true, ...result }))
      .catch((e) => sendResponse?.({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (msg?.type === 'START_EDIT_BATCH_GREEN_PERSONAL') {
    void runEditPageBatchEntry('green-personal')
      .then((result) => sendResponse?.({ ok: true, ...result }))
      .catch((e) => sendResponse?.({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (msg?.type === 'START_EDIT_BATCH_CASE_SERVICE') {
    void runEditPageBatchEntry('case-service')
      .then((result) => sendResponse?.({ ok: true, ...result }))
      .catch((e) => sendResponse?.({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }
});

// 账号在首轮实时确认后才能加载相应的指纹缓存。
setTimeout(startPolling, 5000);
