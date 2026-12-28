import { createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { z } from 'zod'

export const DAJIA_API = '/api/v1/dajia-pension'
export const DAJIA_SYNC = DAJIA_API + '/rights/sync'
export const DAJIA_LINK = DAJIA_API + '/rights/service-apply-url'
export const DAJIA_H5_API = DAJIA_API + '/h5'
export const DAJIA_H5_PATH = '/h5/dajia-pension/service-apply'
export const TIME_WINDOW_MS = 5 * 60_000
export const TICKET_MS = 5 * 60_000
export const SESSION_MS = 60 * 60_000
const SEVERE_ILLNESS_SERVICE_CODE = 'DBX11061004'
const REGISTRATION_SERVICE_CODE = 'DBX11061005'
const SYMPTOM_SERVICE_CODE = 'DBX11061007'
export const EXAMINATION_SERVICE_CODE = 'DBX04011001'
const ESCORT_SERVICE_CODE = 'DBX11081002'
const CONSULTATION_SERVICE_CODE = 'DBX10051004'

const preferredTimeLeadDays = new Map([
  [SEVERE_ILLNESS_SERVICE_CODE, 8],
  [REGISTRATION_SERVICE_CODE, 8],
  [SYMPTOM_SERVICE_CODE, 8],
  [EXAMINATION_SERVICE_CODE, 4],
  [ESCORT_SERVICE_CODE, 2],
  [CONSULTATION_SERVICE_CODE, 5]
])

const idCardTypeNames: Record<string, string> = {
  '0': '居民身份证', '1': '护照', '2': '军官证', '3': '驾照', '4': '出生证明',
  '5': '户口簿', '6': '港澳居民来往内地通行证', '7': '台湾居民来往大陆通行证',
  '8': '其它', G: '统一社会信用代码', I: '外国人永久居留身份证', K: '港澳台居民身份证'
}

export function idCardTypeName(code: string): string {
  return idCardTypeNames[code] ?? code
}

const messages = {
  '300': '请求认证未通过，请核对鉴权参数',
  '400': '请求报文或业务参数不正确',
  '403': '权益不可用',
  '404': '权益不存在，无法办理失效',
  '409': '报备信息冲突，请核对权益信息',
  '410': '权益已失效，无法恢复为有效',
  '500': '报备处理失败，请稍后重试',
  '503': '报备服务暂不可用，请稍后重试',
  '504': '报备处理超时，请稍后重试'
} as const

export class DajiaError extends Error {
  constructor(
    readonly code: keyof typeof messages,
    readonly reason: string,
    readonly databaseCode?: string,
    readonly conflictFields?: readonly string[]
  ) {
    super(messages[code])
  }
}

export function readKey(value: string | undefined, bytes: number): Buffer | undefined {
  return value && new RegExp('^[a-f0-9]{' + bytes * 2 + '}$', 'i').test(value) ? Buffer.from(value, 'hex') : undefined
}

export function credentialsFromEnv(env = process.env) {
  const accessKey = env.DAJIA_ACCESS_KEY
  const signKey = readKey(env.DAJIA_SIGNING_KEY, 32)
  const aesKey = readKey(env.DAJIA_AES_KEY, 16)
  if (!accessKey || !/^[A-Za-z0-9._-]{1,128}$/.test(accessKey) || !signKey || !aesKey) return
  return { accessKey, signKey, aesKey }
}

export type Credentials = NonNullable<ReturnType<typeof credentialsFromEnv>>

function header(request: FastifyRequest, name: string): string {
  const value = request.headers[name]
  return typeof value === 'string' ? value : ''
}

export function verifySignature(
  request: FastifyRequest, path: string, params: string, credentials: Credentials, now = Date.now()
) {
  const accessKey = header(request, 'accesskey')
  const signature = header(request, 'signature')
  const timestamp = header(request, 'timestamp')
  const nonce = header(request, 'noncestr')
  if (request.raw.url !== path || accessKey !== credentials.accessKey || !/^[A-Za-z0-9]{10}$/.test(nonce)
    || !/^\d{13}$/.test(timestamp) || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) {
    throw new DajiaError('300', 'INVALID_AUTH_HEADER')
  }
  if (Math.abs(now - Number(timestamp)) > TIME_WINDOW_MS) throw new DajiaError('300', 'TIMESTAMP_OUT_OF_WINDOW')
  const text = ['POST', path, accessKey, timestamp, nonce, params].join('\n')
  const actual = createHmac('sha256', credentials.signKey).update(text, 'utf8').digest()
  const supplied = Buffer.from(signature, 'base64')
  if (signature !== supplied.toString('base64') || !timingSafeEqual(actual, supplied)) {
    throw new DajiaError('300', 'SIGNATURE_MISMATCH')
  }
  // 即使签发时间比服务端快，随机串也留存至这笔签名无法再次通过时间窗为止。
  return { accessKey, nonce, expiresAt: new Date(Number(timestamp) + TIME_WINDOW_MS + 1000) }
}

export function decryptParams(params: string, key: Buffer): unknown {
  try {
    const packed = Buffer.from(params, 'base64')
    if (packed.length <= 28 || packed.toString('base64') !== params) throw new Error()
    const cipher = createDecipheriv('aes-128-gcm', key, packed.subarray(0, 12), { authTagLength: 16 })
    cipher.setAuthTag(packed.subarray(-16))
    const decoded = Buffer.concat([cipher.update(packed.subarray(12, -16)), cipher.final()])
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded))
  } catch {
    throw new DajiaError('400', 'INVALID_ENCRYPTED_PARAMS')
  }
}

export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export const randomCredential = () => randomBytes(32).toString('base64url')
export const credentialSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

function field(max: number) {
  return z.string().min(1).max(max).refine(value => value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value))
}

export function parseShanghai(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) || value.slice(0, 4) < '1000') return null
  const date = new Date(value.replace(' ', 'T') + '+08:00')
  return Number.isFinite(date.getTime()) && shanghaiString(date).slice(0, 19) === value ? date : null
}

export function shanghaiString(date: Date): string {
  return new Date(date.getTime() + 8 * 60 * 60_000).toISOString().slice(0, 23).replace('T', ' ')
}

export function preferredTimeMinFor(serviceCode: string, now = new Date()): string | null {
  const days = preferredTimeLeadDays.get(serviceCode)
  if (days === undefined) return null
  const earliestDay = shanghaiString(new Date(now.getTime() + days * 24 * 60 * 60_000)).slice(0, 10)
  return earliestDay + 'T00:00:00'
}

const dateField = z.string().refine(value => parseShanghai(value) !== null)
const preferredTimeField = z.string().transform((value, ctx) => {
  const local = value.replace('T', ' ')
  const time = parseShanghai(local.length === 16 ? local + ':00' : local)
  if (!time) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '意向时间格式不正确' })
    return z.NEVER
  }
  return time
})
const optionalFormText = z.string().trim().optional()
const idType = z.union([z.number().int().min(0).max(8), z.string().regex(/^[0-8GIK]$/)]).transform(String)
const nameField = field(80)
const phoneField = z.string().regex(/^\+?[0-9]{7,20}$/)

export const envelope = z.object({ params: z.string().min(1).max(16_384) }).strict()
export const reportSchema = z.object({
  rightsNo: field(128),
  packageCode: field(64).optional(),
  status: z.union([z.literal(0), z.literal(1)]).optional(),
  serviceStartTime: dateField.optional(),
  serviceEndTime: dateField.optional(),
  idCardType: idType.optional(),
  idCardNo: field(64).optional(),
  name: z.string().max(80).regex(/^[^\u0000-\u001f\u007f]*$/).nullable().optional(),
  phone: z.string().max(21).regex(/^[^\u0000-\u001f\u007f]*$/).nullable().optional()
}).strict()
export const linkSchema = z.object({
  rightsNo: field(128),
  packageCode: field(64),
  idCardNo: field(64),
  idCardType: idType,
  serviceCode: field(32)
}).strict()
export const formSchema = z.object({
  sessionRef: z.string().uuid(), name: nameField.optional(), phone: phoneField,
  idCardType: field(80).optional(), idCardNo: field(64).optional(),
  diseaseDescription: z.string().trim().optional(),
  visitCityCode: z.string().regex(/^\d{1,20}$/).optional(),
  patientGender: z.enum(['男', '女']).optional(),
  secondContactName: optionalFormText,
  secondContactPhone: optionalFormText,
  preferredHospital: optionalFormText,
  preferredDepartment: optionalFormText,
  preferredTime: preferredTimeField.optional(),
  examinationItem: optionalFormText,
  requestRemark: optionalFormText
}).strict()

export type ReportInput = z.infer<typeof reportSchema>
export type LinkInput = z.infer<typeof linkSchema>
export type FormInput = z.infer<typeof formSchema>

export function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, data: unknown, reason: string): T {
  const result = schema.safeParse(data)
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map(issue => issue.path[0]).filter(name =>
      typeof name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,32}$/.test(name)))].join(',')
    throw new DajiaError('400', fields ? reason + ':' + fields : reason)
  }
  return result.data
}

const registration = { code: REGISTRATION_SERVICE_CODE, name: '预约挂号', contractItemName: '普通门诊绿通 （不指定医生）' }
const symptom = { code: SYMPTOM_SERVICE_CODE, name: '对症预约', contractItemName: '普通门诊绿通 （指定医生）' }
const examination = { code: EXAMINATION_SERVICE_CODE, name: '检查加急', contractItemName: '检查加急' }
const products: Record<string, ReadonlyArray<{ code: string; name: string; quota: number; contractItemName: string }>> = {
  QYCP001001: [{ code: SEVERE_ILLNESS_SERVICE_CODE, name: '重疾绿通', quota: 1, contractItemName: '重疾绿通服务包' }],
  QYCP001002: [{ ...symptom, quota: 1 }],
  QYCP001003: [{ ...registration, quota: 1 }],
  QYCP001004: [{ ...registration, quota: 2 }],
  QYCP001005: [{ ...registration, quota: 3 }],
  QYCP001006: [{ code: ESCORT_SERVICE_CODE, name: '陪诊服务', quota: 1, contractItemName: '陪诊服务' }],
  QYCP001007: [{ ...examination, quota: 1 }],
  QYCP002001: [
    { ...symptom, quota: 1 },
    { ...examination, quota: 1 },
    { code: CONSULTATION_SERVICE_CODE, name: '远程会诊', quota: 1, contractItemName: '远程会诊' }
  ]
}

export const knownProduct = (code: string) => Object.hasOwn(products, code)
export function packageNameFor(packageCode: string): string | undefined {
  if (packageCode === 'QYCP002001') return '畅医无忧服务包'
  const services = knownProduct(packageCode) ? products[packageCode] : undefined
  if (services?.length === 1) {
    const [service] = services
    return `${service.name}-${service.quota} 次/年`
  }
}

export function reportProductFieldsFor(packageCode: string) {
  const packageName = packageNameFor(packageCode)
  if (!packageName) return
  return {
    packageName,
    contractCalculationItems: products[packageCode].map(service => service.contractItemName).join(',')
  }
}

export const serviceFor = (packageCode: string, serviceCode: string) =>
  (knownProduct(packageCode) ? products[packageCode] : undefined)?.find(service => service.code === serviceCode)


