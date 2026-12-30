import type { HuanyuChannelProductOption } from '../db/remoteDictionary.js'

type Json = Record<string, unknown>
export type HealthOrderSource = { listJson: unknown; detailJson: unknown; feedback: unknown; stage?: string }
export const CONSULT_CHANNEL = 'pingan_health_consult'
export const MEDICAL_CHANNEL = 'pingan_health_medical'

function obj(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
}

export function healthActualHandlerId(listJson: unknown): string {
  const value = obj(listJson).actualHandlerId
  const id = typeof value === 'string' ? value.trim() : ''
  return id.length <= 120 ? id : ''
}

function txt(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
}
function norm(value: unknown): string {
  return txt(value).normalize('NFKC').replace(/\s+/g, '').toUpperCase()
}
export function section(detail: unknown, key: string): Json {
  const infos = obj(detail).infos
  if (!Array.isArray(infos)) return {}
  const elements = obj(infos.find(i => obj(i).mainKey === key)).elements
  return Array.isArray(elements) ? Object.fromEntries(elements.map(e => [txt(obj(e).key), obj(e).value])) : {}
}
function sla(value: unknown): string {
  return norm(value).match(/T\+\d+/)?.[0] ?? ''
}
function price(value: unknown): number | null {
  const number = norm(value).replace(/[,￥¥元]/g, '')
  return /^\d+(?:\.\d+)?$/.test(number) ? Number(number) : null
}
function points(value: unknown): boolean | null {
  return ['1', '是'].includes(txt(value)) ? true : ['2', '否'].includes(txt(value)) ? false : null
}
function city(value: unknown): string {
  const name = txt(value)
  return ['北京', '上海', '广州'].find(place => name.includes(place)) ?? (name ? '其他' : '')
}

function isSecondOpinion(category: string, item: string): boolean {
  return category === '二诊' || (category === '咨询' && item === '二诊服务')
}

export function healthChannel(source: HealthOrderSource): string | null {
  const l = obj(source.listJson)
  const category = txt(l.serviceParentTypeDesc)
  const item = txt(l.serviceItemName)
  if (isSecondOpinion(category, item) || (category === '号' && item.includes('检查'))) return CONSULT_CHANNEL
  return ['号', '床', '号床'].includes(category) && /门诊|住院|手术/.test(item) ? MEDICAL_CHANNEL : null
}

const concord = /北京协和医院/
const cancer = /中国医学科学院肿瘤医院|医科院肿瘤医院|日坛医院/
function difficult(hospital: string, dept: string, inpatient: boolean): boolean {
  if (inpatient) {
    return (concord.test(hospital) && /妇科|乳腺外科|基本外科|胸外/.test(dept)) ||
      (/北京天坛医院|天坛医院/.test(hospital) && /神经外科/.test(dept)) ||
      (cancer.test(hospital) && /胸外|头颈外/.test(dept))
  }
  if (cancer.test(hospital) || /北京大学口腔|北大口腔/.test(hospital)) return true
  if (/北京同仁医院/.test(hospital) && /小儿眼科/.test(dept)) return true
  if (concord.test(hospital) && /乳腺|风湿免疫/.test(dept)) return true
  return /北京协和医院|北京大学第[一三]医院|北医三院|北大妇儿|北京大学人民医院/.test(hospital) &&
    /产科/.test(dept) && !/产检|建档/.test(dept)
}

export function healthCancelled(source: HealthOrderSource): boolean {
  const f = obj(obj(source.feedback).reports)
  return [f.serviceStatus, f.serviceOrderStatus].some(value => ['2', '已取消', '服务取消'].includes(txt(value)))
}

export function selectHealthProduct(source: HealthOrderSource, products: HuanyuChannelProductOption[]) {
  const list = obj(source.listJson)
  const detail = obj(source.detailJson)
  const f = obj(obj(source.feedback).reports)
  const q = section(detail, 'QYXX')
  const cp = section(detail, 'CPXX')
  const req = section(detail, 'XQXX')
  const service = section(detail, 'FWXQ')
  const item = txt(list.serviceItemName)
  const instance = txt(cp.serviceItemInstanceName || service.serviceItemInstanceName)
  const cancelled = healthCancelled(source)
  const cost = price(f.cost)
  const requestedTime = sla(q.serviceTimeliness || section(detail, 'CPJQY').serviceTimeliness || item)
  const requestedHospital = txt(q.hospitalName || cp.upstreamHospitalName || service.hospitalName || cp.hospitalName)
  const requestedDept = txt(req.departmentName || service.departmentName)
  let matches = products
  if (isSecondOpinion(txt(list.serviceParentTypeDesc), item)) {
    const kind = /书面/.test(instance) ? '书面' : /视频/.test(instance) ? '视频' : ''
    const area = city(list.hospitalCityDesc || q.hospitalAreaName)
    const multi = /多学科|MDT/i.test(instance)
    const time = multi ? 'T+5' : sla(instance) || (requestedTime === 'T+1' ? 'T+1' : 'T+3')
    const rank = area === '广州' && kind === '书面' && cost === 550 ? '副主任'
      : txt(f.doctorTitle).replace(/医师$/, '')
    matches = matches.filter(p => kind && area && p.name.includes(kind) && sla(p.name) === time &&
      (time === 'T+1' && area !== '其他' ? p.name.startsWith('北上广') : city(p.name) === area) &&
      (multi ? p.name.includes('多学科') : p.name.includes('二诊服务')) &&
      (multi || (/指定医生/.test(instance) ? p.name.includes('指定医生') :
        rank ? norm(p.name).includes(norm('，' + rank + '）')) : p.name.includes('指定医院指定科室'))))
  } else if (item.includes('检查')) {
    const area = city(list.hospitalCityDesc || cp.hospitalAreaName || q.hospitalAreaName)
    const category = txt(list.serviceItemCode) === 'HMM0202C8' || /不含胃?肠镜|其他检查/.test(item) ? 'other'
      : /胃镜|肠镜|穿刺/.test(item) ? 'special' : ''
    matches = matches.filter(p => area && category && city(p.name) === area && p.name.includes('检查协助服务') &&
      (category === 'other' ? /除.*(穿刺|胃肠镜)/.test(p.name) : !/除.*(穿刺|胃肠镜)/.test(p.name) && /胃肠镜|穿刺/.test(p.name)))
  } else {
    const inpatient = /住院|手术/.test(item)
    const useRequest = cancelled || source.stage === 'pending' || source.stage === 'working'
    const hospital = useRequest ? requestedHospital : txt(f.actualAppointmentHospitalName || f.appointmentHospitalName || f.hospitalName || f.appointmentHospitalAddress)
    const dept = useRequest ? requestedDept : txt(f.actualAppointmentHospitalDepartment || f.appointmentHospitalDepartment)
    const hard = difficult(hospital, dept, inpatient)
    const time = (cancelled ? '' : sla(f.serviceTimeliness)) || requestedTime
    const point = (cancelled ? null : points(f.isPointCare)) ?? points(q.isPointCare)
    const tier = /大咖/.test(item + instance) ? '大咖' : /优选/.test(item + instance) ? '优选' : ''
    matches = matches.filter(p => {
      if (!time || sla(p.name) !== time || p.name.includes('困难医院') !== hard) return false
      if (inpatient) return /手术/.test(item) ? p.name.includes('手术安排') : p.name.includes('住院安排')
      if (!/门诊预约协助|非点诊加急/.test(p.name)) return false
      if (point !== null && p.name.includes('非指定医生') === point) return false
      return !tier || point === false || p.name.includes(tier)
    })
  }
  if (matches.length > 1 && cost !== null) {
    const byCost = matches.filter(p => price(p.price) === cost)
    if (byCost.length === 1) matches = byCost
  }
  return matches.length === 1 && price(matches[0].price) !== null ? matches[0] : null
}

function usable(value: unknown, max: number): string | null {
  const text = txt(value)
  return text && !/[*＊]/.test(text) ? text.slice(0, max) : null
}

export function healthPatient(detail: unknown) {
  const q = section(detail, 'QYXX')
  const k = section(detail, 'KHXX')
  const g = section(detail, 'GHXX')
  const req = section(detail, 'XQXX')
  const medical = section(detail, 'JYXX')
  const application = section(detail, 'SQXX')
  const explanation = section(detail, 'XQSM')
  const contact = section(detail, 'LXR')
  const entrustment = [req.entrustment, medical.entrustment, q.remark].map(txt).find(Boolean)
  const remark = [req.description, q.description, explanation.remark, req.remark, medical.remark].map(txt).find(Boolean)
  const note = [entrustment, remark].filter(Boolean).join('\n')
  const actual = /实际\s*(?:就诊人|使用人)|就诊人\s*(?:姓名|证件|联系|电话)/.test(note)
  const named = (key: string) => note.match(new RegExp(`(?:实际\\s*)?(?:就诊人|使用人)\\s*(?:${key})\\s*[:：]\\s*([^①-⑳\\n；;，,]+?)(?=\\s*(?:实际\\s*)?(?:就诊人|使用人)\\s*(?:姓名|证件|身份证|联系|电话|手机|性别|年龄)|[①-⑳\\n；;，,]|$)`))?.[1]?.trim()
  const phone = actual ? named('联系电话|手机号码|手机号|电话') : g.phone || k.phone || q.phone
  const document = actual ? named('证件号码|证件号|身份证号码|身份证号') : g.idNum || k.idNum || q.idNum
  const name = actual ? named('姓名') : g.name || k.name || k.customerName || q.name || req.useCustomerName
  const sex = actual ? named('性别')
    : [g.clientSex, g.sex, req.useCustomerSex, k.sex, q.sex, application.useCustomerSex, explanation.useCustomerSex]
      .map(value => usable(value, 10)).find(Boolean)
  const age = (actual ? [named('年龄')]
    : [g.clientAge, g.age, req.useCustomerAge, k.age, q.age, application.useCustomerAge, explanation.useCustomerAge])
    .map(value => txt(value).replace(/\s*岁$/, '')).find(value => /^\d{1,3}$/.test(value))
  const family = [contact, req, application, q].map(block => ({
    name: usable(block.contactCustomerName || block.contactName, 50),
    phone: usable(block.contactCustomerPhone || block.contactPhone, 18),
    relation: usable(block.withUserRelation, 50)
  })).find(block => block.name || block.phone)
  const demand = [req, q, application, explanation]
  const disease = [...demand.map(block => block.confirmDisease), ...demand.map(block => block.diseaseDesc)]
    .map(value => usable(value, 100)).find(Boolean)
  return {
    JZR_XM: usable(name, 50),
    JZR_LXDH: usable(phone, 18),
    JZR_ZJHM: usable(document, 50),
    JZR_ZJLX: actual ? (/^\d{17}[0-9Xx]$/.test(txt(document)) ? '身份证' : null) : usable(g.idType || k.idType || q.idType, 30),
    JZR_XB: usable(sex, 10),
    JZR_NL: age === undefined ? null : Number(age),
    JZR_JSMC: family?.name ?? null,
    JZR_JSGX: family?.relation ?? null,
    JZR_JSLXFS: family?.phone ?? null,
    JZR_JB: disease ?? null,
    JZR_BZ: note.slice(0, 2000) || null
  }
}
