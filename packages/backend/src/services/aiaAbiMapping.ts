import { z } from 'zod'
import type { HuanyuChannelProductOption } from '../db/remoteDictionary.js'

type Json = Record<string, unknown>
type Service = 'inpatient' | 'exam' | 'mdt' | 'outpatient'
type Designation = 'specified' | 'non_specified'
type MedicalField = { id: string | null; name: string }
export type AiaMedical = Record<'hospital' | 'address' | 'department' | 'doctor', MedicalField>
type Hospital = { id: string; name: string; city: string; province: string }
export type AiaMedicalLookup = {
  hospitals: (name: string) => Promise<Hospital[]>
  cities: () => Promise<Array<{ name: string; province: string }>>
  extract: (note: string, service: Service, fields: string[]) => Promise<string>
}

export const aiaAbiStatuses = { '01': '待跟进', '05': '已取消', '12': '已完成' } as const

function object(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
}

function decoded(value: unknown): Json {
  try { return object(typeof value === 'string' ? JSON.parse(value) : value) }
  catch { return {} }
}

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
}

function usable(value: unknown, max: number) {
  const result = text(value)
  return result && !/[*＊]/.test(result) ? result.slice(0, max) : null
}

export function aiaService(listJson: unknown, detailJson: unknown): Service {
  const list = object(listJson)
  const detail = object(detailJson)
  const name = [detail.serviceName, list.serviceName, detail.serviceAliase, list.serviceAliase].map(text).join(' ')
  if (name.includes('住院')) return 'inpatient'
  if (name.includes('检查')) return 'exam'
  if (/多学科|从容慧诊/.test(name)) return 'mdt'
  return 'outpatient'
}

function source(detailJson: unknown) {
  const detail = object(detailJson)
  const record = object(detail.ptTaskServiceRecordDTO)
  const serviceHospital = [detail.applicationContent, record.applicationContent]
    .map(value => text(object(decoded(value).serviceRecordTPA).serviceHospitalName)).find(Boolean) ?? ''
  const contacts = Array.isArray(detail.ptTaskContactPersonDTOList) ? detail.ptTaskContactPersonDTOList.map(object) : []
  return { detail, serviceHospital, contacts, note: text(record.specialRemark), patient: object(detail.patientInfoDTO),
    feedback: object(detail.ptTaskTpaReturnDTO) }
}

export function aiaPatient(detailJson: unknown) {
  const { patient, contacts, note } = source(detailJson)
  const contact = contacts.find(item => ['1', 'true', 'Y'].includes(String(item.isMainContact)) && (usable(item.name, 50) || usable(item.phone, 18)))
    ?? contacts.find(item => usable(item.name, 50) || usable(item.phone, 18))
  const document = usable(patient.customerCertiid, 50)
  const certificate = text(patient.customerCerti)
  const gender = text(patient.customerGender)
  const age = text(patient.customerAge).replace(/\s*岁$/, '')
  return {
    JZR_XM: usable(patient.customerName, 50),
    JZR_LXDH: usable(patient.customerMobile, 18),
    JZR_ZJHM: document,
    JZR_ZJLX: certificate === '01' || certificate === '身份证' ? '身份证'
      : /^(护照|港澳居民来往内地通行证|台湾居民来往大陆通行证)$/.test(certificate) ? certificate : null,
    JZR_XB: gender === 'M' || gender === '男' ? '男' : gender === 'F' || gender === '女' ? '女' : null,
    JZR_NL: /^\d{1,3}$/.test(age) ? Number(age) : null,
    JZR_JSMC: usable(contact?.name, 50),
    JZR_JSGX: usable(contact?.relationToPolicyHolder, 50),
    JZR_JSLXFS: usable(contact?.phone, 18),
    JZR_JB: null,
    JZR_BZ: note.slice(0, 2000) || null
  }
}

const history = /首诊医院|曾(?:在|就诊|入住|经|预约)|既往|病史|原就诊|此前|先前|已就诊|历史|初诊|上次|现住院|目前在/
const change = /改约|改到|改为|转入|转至|更改|改去|更换/
const currentIntent = /本次|这次|此次|现需|下一步|现希望|请协助|请安排/
const appointment = /预约|安排|拟前往|拟到|希望|指定|想去|目标|转入|转至|改约|改到|改为|就诊医院|服务医院|会诊(?:医院|地点)|会诊(?:在|于|由)|请协助|请约/
const mdtVenue = /(?:MDT|多学科|从容慧诊|会诊)\s*(?:会诊)?\s*(?:举办|主办|地点|医院[:：]|在|于|由|安排|预约)|(?:举办|主办|安排|预约).{0,12}(?:MDT|多学科|从容慧诊|会诊)/i
const nonSpecified = /不指定(?:专家|医生)?|无指定(?:专家|医生)?|医生不限|专家不限|不限定(?:医生|专家)|同科室任意主任|其他(?:专家|医生)也?(?:可以|可|行)|(?:专家|医生)(?:均可|都可以|都行)/
const explicitDoctors = /(?:指定|预约|挂号|希望约|希望找|点名|请约|找)\s*([\p{Script=Han}·]{2,4})(?:教授|主任医师|主任|医生|医师|专家)/gu
const hospitalAtAppointment = /(?:拟前往|拟到|预约|安排(?:去|到|在)?|希望(?:去|前往)?|指定(?:医院)?|想去|改约|改到|改为|更换为|转入|转至|目标医院|就诊医院|服务医院|会诊(?:医院|地点|在|于|由)|请协助|请约)\s*[:：]?\s*(?:至|到|去|在)?\s*([\p{Script=Han}A-Za-z0-9·（）()]{1,50}?(?:医院|医学中心|保健院|卫生中心)(?:[（(][^）)\r\n]{1,24}[）)])?)/gu
const baselineCities = ['北京', '上海', '广州', '成都']
const cityName = (name: string) => name.trim().replace(/市$/, '')
const unique = (values: string[]) => [...new Set(values.filter(Boolean))]

function noteClauses(note: string) {
  return note.split(/[\r\n；;。！？]+/).map(part => part.trim()).filter(Boolean)
}

function destinations(clause: string) {
  return [...clause.matchAll(hospitalAtAppointment)].map(match => match[1])
}

function sanitizedSnippets(note: string, customerNames: unknown[]) {
  const names = unique(customerNames.map(text)).sort((a, b) => b.length - a.length)
  return noteClauses(note).flatMap(clause => {
    if (history.test(clause) && !change.test(clause) && !currentIntent.test(clause)) return []
    let snippet = clause.replace(/(?:客户|患者|就诊人|联系人|被保人)?(?:姓名|证件号(?:码)?|身份证(?:号(?:码)?)?|手机号(?:码)?|联系电话|电话|住址|家庭地址|病历号|保单号|病情|诊断)\s*[:：][^，,；;。\n]*/g, '[已隐去]')
      .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[已隐去]')
      .replace(/\+?\d(?:[\dXx ()-]*\d|[\d ()-]*[Xx])?/g, value => value.replace(/\D/g, '').length >= 5 ? '[已隐去]' : value)
    for (const name of names) snippet = snippet.replaceAll(name, '[已隐去]')
    return snippet.split(/[，,]/).flatMap(part => {
      const index = part.search(/预约|安排|改约|改到|改为|转入|转至|会诊|MDT|指定|医生不限|专家不限|其他专家|其他医生|服务医院|就诊医院|希望|想去|目标医院|请协助|请约/i)
      if (index < 0 || (history.test(part) && !change.test(part) && !currentIntent.test(part))) return []
      return [part.slice(Math.max(index - 8, 0), index + 85)]
    })
  }).join('\n').slice(0, 1600)
}

const evidenced = z.object({ value: z.string().trim().min(1).max(100), evidence: z.string().trim().min(1).max(200) }).nullish()
const modelSchema = z.object({ hospital: evidenced, city: evidenced, doctor: evidenced,
  designation: z.object({ value: z.enum(['specified', 'non_specified']), evidence: z.string().trim().min(1).max(200) }).nullish() })

async function modelFacts(lookup: AiaMedicalLookup, note: string, service: Service, fields: string[]) {
  try {
    const answer = (await lookup.extract(note, service, fields)).trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, '')
    const parsed = modelSchema.safeParse(JSON.parse(answer))
    if (!parsed.success) return {}
    const grounded = (field: z.infer<typeof evidenced>, venue = false) => field && note.includes(field.evidence)
      && (!venue || service !== 'mdt' || mdtVenue.test(field.evidence))
      && field.evidence.includes(field.value) && !field.value.includes('[已隐去]') ? field.value : ''
    const d = parsed.data
    const designation = d.designation && note.includes(d.designation.evidence)
      && (d.designation.value === 'specified' || nonSpecified.test(d.designation.evidence))
      ? d.designation.value : undefined
    return { hospital: grounded(d.hospital, true), city: grounded(d.city, true), doctor: grounded(d.doctor), designation }
  } catch { return {} }
}

function hospitalCity(row: Hospital) {
  const province = cityName(row.province)
  if (/^(北京|上海|天津|重庆)$/.test(province)) return province
  return /^(市辖区|县|其他)/.test(row.city) ? '' : cityName(row.city)
}

function cityFromHospital(rows: Hospital[]) {
  const cities = rows.map(hospitalCity)
  const [first] = cities
  return first && cities.every(city => city === first) ? first : ''
}

function productName(service: Service, city: string, designated: boolean): string | null {
  if (service === 'exam') return '大型检查加急（核磁，CT）'
  if (!city) return null
  const three = /^(上海|广州|成都)$/.test(city)
  if (service === 'inpatient') return '住院协调安排（' + (city === '北京' ? '北京' : three ? '上海广州成都' : '其他') + '）'
  if (service === 'mdt') return city === '北京' ? 'MDT北京多学科' : three ? 'MDT上广成多学科' : 'MDT其他多学科'
  if (!designated) return city === '北京' ? '非指定专家门诊（北京）' : '非指定专家门诊（广州成都及其他）'
  return city === '北京' ? '指定专家门诊（北京）' : /^(广州|成都)$/.test(city) ? '指定专家门诊（广州成都）' : '指定专家门诊（其他）'
}

export async function resolveAiaMedical(listJson: unknown, detailJson: unknown, lookup: AiaMedicalLookup) {
  const { serviceHospital, note, patient, contacts, feedback } = source(detailJson)
  const service = aiaService(listJson, detailJson)
  let hospital = serviceHospital
  let city = ''
  let doctor = ''
  let requestedDepartment = ''
  let designation: Designation | undefined
  const hospitals = new Map<string, Promise<Hospital[]>>()
  function findHospital(name: string) {
    if (!name) return Promise.resolve([])
    const query = hospitals.get(name) ?? lookup.hospitals(name)
    hospitals.set(name, query)
    return query
  }

  if (serviceHospital || note) {
    const clauses = noteClauses(note)
    const relevant = clauses.filter(clause => !history.test(clause) || change.test(clause))
    const departments = unique(relevant.flatMap(clause => [...clause.matchAll(
      /(?:预约科室|就诊科室|申请科室|目标科室)\s*[:：]\s*([\p{Script=Han}A-Za-z]{2,24}(?:科|门诊|中心))/gu
    )].map(match => match[1])))
    if (departments.length === 1) requestedDepartment = departments[0]
    const future = relevant.filter(clause => service === 'mdt' ? mdtVenue.test(clause) : appointment.test(clause))
    const changes = future.filter(clause => change.test(clause))
    const targetClauses = changes.length ? changes : future
    const targets = unique(targetClauses.flatMap(destinations))
    if ((!hospital || changes.length) && targets.length === 1) hospital = targets[0]
    if (changes.length && targets.length !== 1) hospital = ''
    const hospitalRegions = service === 'exam' ? [] : await findHospital(hospital)
    if (hospitalRegions.length) city = cityFromHospital(hospitalRegions)
    const canChangeTarget = !serviceHospital || changes.length > 0
    const compatibleTarget = canChangeTarget || targets.every(target => target === serviceHospital || target.endsWith('的' + serviceHospital))
    const knownCities = unique(hospitalRegions.map(hospitalCity))
    const compatibleCity = (name: string) => !knownCities.length || knownCities.includes(name)
    if (!city && service !== 'exam' && compatibleTarget && targetClauses.length && targets.length <= 1) {
      const cities = unique([...baselineCities, ...(await lookup.cities()).map(item => cityName(item.name))])
      const explicit = cities.filter(name => name.length > 1 && targetClauses.some(clause =>
        new RegExp('(?:预约|安排(?:去|到|在)?|改约|改到|改为|转入|转至|(?:会诊|MDT)(?:地点|在|于)|地点|城市|希望(?:去|到)?|拟到)\\s*[:：]?\\s*(?:去|到|在)?\\s*' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:市)?(?=[，,\\s（(的]|举办|主办|进行|就诊|会诊|$)', 'i').test(clause)))
      if (explicit.length === 1 && compatibleCity(explicit[0])) city = explicit[0]
    }
    if (service === 'outpatient') {
      const named = unique(relevant.flatMap(clause => [...clause.matchAll(explicitDoctors)].map(match => match[1]))
        .filter(name => !/^(?:其他|任意|任何|一位|同科|该|知名|有经验|合适|专家|主任)/.test(name)))
      const flexible = relevant.some(clause => nonSpecified.test(clause))
      if (flexible) designation = 'non_specified'
      else if (named.length === 1) { designation = 'specified'; doctor = named[0] }
    }
    const hasMixedIntent = clauses.some(clause => history.test(clause) && currentIntent.test(clause) && appointment.test(clause))
    const wantTarget = service !== 'exam' && !city && compatibleTarget && (Boolean(targetClauses.length) ||
      (service !== 'mdt' && hasMixedIntent))
    const wantDoctor = service === 'outpatient' && !designation && Boolean(city || wantTarget) && clauses.some(clause =>
      /指定|优先|医生|医师|教授|专家|主任/.test(clause) && appointment.test(clause))
    const snippets = wantTarget || wantDoctor ? sanitizedSnippets(note, [patient.customerName, ...contacts.map(contact => contact.name)]) : ''
    if (snippets) {
      const fields = [...(wantTarget ? (canChangeTarget ? ['hospital', 'city'] : ['city']) : []),
        ...(wantDoctor ? ['designation', 'doctor'] : [])]
      const extracted = await modelFacts(lookup, snippets, service, fields)
      if (wantTarget) {
        if (canChangeTarget && extracted.hospital) {
          hospital = extracted.hospital
          city = cityFromHospital(await findHospital(hospital))
        }
        if (!city && extracted.city) {
          const candidate = cityName(extracted.city)
          if (compatibleCity(candidate) && (baselineCities.includes(candidate) ||
            (await lookup.cities()).some(item => cityName(item.name) === candidate))) city = candidate
        }
      }
      if (wantDoctor) {
        designation = extracted.designation
        if (designation === 'specified') doctor = extracted.doctor ?? ''
      }
    }
  }
  const actual = text(feedback.actualHospitalName)
  const arranged = text(feedback.hospitalName)
  const displayHospital = actual || arranged || hospital
  const displayMatches = await findHospital(displayHospital)
  const ids = unique(displayMatches.map(row => row.id))
  const feedbackMatches = !actual || !arranged || actual === arranged
  const department = text(feedback.actualHospitalDepartment) ||
    (feedbackMatches ? text(feedback.hospitalDepartmentUserInput) || text(feedback.hospitalDepartment) : '') ||
    (displayHospital === hospital ? requestedDepartment : '')
  const medical: AiaMedical = {
    hospital: { id: ids.length === 1 ? ids[0] : null, name: displayHospital },
    address: { id: null, name: feedbackMatches ? text(feedback.hospitalAddress) : '' },
    department: { id: null, name: department },
    doctor: { id: null, name: (feedbackMatches ? text(feedback.doctorName) : '') || (displayHospital === hospital ? doctor : '') }
  }
  return { medical, productName: serviceHospital || note ? productName(service, city, designation !== 'non_specified') : null }
}

export function selectAiaProduct(name: string | null, products: HuanyuChannelProductOption[]) {
  if (!name) return null
  const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, '')
  const matches = products.filter(product => normalize(product.name) === normalize(name))
  return matches.length === 1 ? matches[0] : null
}
