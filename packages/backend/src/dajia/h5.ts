import { randomBytes, randomUUID } from 'node:crypto'
import { Prisma, type DajiaRight, type PrismaClient } from '@prisma/client'
import { findHuanyuVisitCity, listHuanyuVisitCities } from '../db/remoteDictionary.js'
import { generateDdbh } from '../huanyuOrderSync.js'
import { validateAbiFields, writeDajiaAbiOrder } from './abiOrder.js'
import { remindDajiaOrderCreated } from './reminders.js'
import { auditH5Link, errorCode, type DajiaAudit } from './audit.js'
import { enqueueSubmittedCallback } from './callback.js'
import { lockRight } from './rights.js'
import {
  DAJIA_H5_PATH, DajiaError, EXAMINATION_SERVICE_CODE, SESSION_MS, TICKET_MS, credentialSchema, digest,
  idCardTypeName, preferredTimeMinFor, randomCredential, serviceFor, shanghaiString, type FormInput, type LinkInput
} from './protocol.js'

export const H5_ORIGIN_KEY = 'dajia_pension_h5_origin'

const APPLICATION_NO_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const mobilePhonePattern = /^[0-9]{11}$/

function generateApplicationNo() {
  const date = shanghaiString(new Date()).slice(0, 10).replaceAll('-', '')
  const suffix = Array.from(randomBytes(8), byte => APPLICATION_NO_ALPHABET[byte & 31]).join('')
  return `DJYL-${date}-${suffix}`
}

function isApplicationNoConflict(error: unknown) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false
  const target = error.meta?.target
  return Array.isArray(target) && target.some(field => field === 'application_no' || field === 'applicationNo')
}

function normalizeOrigin(value: string): string | undefined {
  try {
    const input = value.trim()
    if (!/^(?:https?:\/\/)?[^/\\?#\s]+\/?$/i.test(input)) return
    const url = new URL(/^https?:\/\//i.test(input) ? input : 'https://' + input)
    const local = process.env.NODE_ENV !== 'production' && url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if ((!local && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash || url.pathname !== '/') return
    return url.origin
  } catch {
    return
  }
}

export function allowedOrigins() {
  return [...new Set((process.env.DAJIA_H5_ALLOWED_ORIGINS ?? '').split(',')
    .map(normalizeOrigin).filter((value): value is string => Boolean(value)))]
}

function originAllowed(origin: string) {
  if (!process.env.DAJIA_H5_ALLOWED_ORIGINS?.trim()) return true
  return origin === normalizeOrigin(process.env.DAJIA_H5_ORIGIN ?? '') || allowedOrigins().includes(origin)
}

export async function h5Origin(prisma: PrismaClient) {
  if (process.env.NODE_ENV === 'development') {
    const developmentOrigin = normalizeOrigin(process.env.DAJIA_H5_DEV_ORIGIN ?? '')
    if (developmentOrigin && /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(developmentOrigin)) {
      return developmentOrigin
    }
  }
  const [row] = await prisma.$queryRaw<Array<{ value: unknown }>>`SELECT value FROM sys_settings WHERE key = ${H5_ORIGIN_KEY}`
  const configured = row?.value && typeof row.value === 'object' && 'origin' in row.value
    ? (row.value as { origin: unknown }).origin : process.env.DAJIA_H5_ORIGIN
  const origin = typeof configured === 'string' ? normalizeOrigin(configured) : undefined
  if (!origin || !originAllowed(origin)) throw new DajiaError('500', 'H5_ORIGIN_NOT_CONFIGURED')
  return origin
}

export async function setH5Origin(prisma: PrismaClient, value: string) {
  const origin = normalizeOrigin(value)
  if (!origin) throw new DajiaError('400', 'H5_ORIGIN_INVALID')
  if (!originAllowed(origin)) throw new DajiaError('400', 'H5_ORIGIN_NOT_ALLOWED')
  await prisma.$executeRaw`
    INSERT INTO sys_settings (key, value, updated_at)
    VALUES (${H5_ORIGIN_KEY}, ${JSON.stringify({ origin })}::jsonb, CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `
  return origin
}

function endExclusive(right: DajiaRight) {
  // 对接文档的有效期精确到秒，例如 23:59:59 包含该整秒。
  return new Date(right.serviceEndTime.getTime() + 1000)
}

async function available(tx: Prisma.TransactionClient, right: DajiaRight, code: string, checkQuota = true) {
  const now = new Date()
  const service = serviceFor(right.packageCode, code)
  if (!service || right.status !== 1 || right.syncedRevision !== right.revision ||
    right.serviceStartTime > now || endExclusive(right) <= now) throw new DajiaError('403', 'RIGHT_NOT_AVAILABLE')
  if (checkQuota) {
    const count = await tx.dajiaApplication.count({
      where: {
        rightId: right.id, serviceCode: code, status: { not: 'CANCEL' },
        createdAt: { gte: right.serviceStartTime, lt: endExclusive(right) }
      }
    })
    if (count >= service.quota) throw new DajiaError('403', 'QUOTA_EXHAUSTED')
  }
  return service
}

function findPendingAbiOrder(tx: Prisma.TransactionClient, right: DajiaRight, serviceCode: string) {
  return tx.dajiaApplication.findFirst({
    where: {
      rightId: right.id, serviceCode, status: 'SUBMITTED',
      abiOrderNo: { not: null }, abiConfirmedAt: null,
      createdAt: { gte: right.serviceStartTime, lt: endExclusive(right) }
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true }
  })
}

function sessionApplicationKey(session: { publicRef: string; resumedApplicationId: string | null }): Prisma.DajiaApplicationWhereUniqueInput {
  return session.resumedApplicationId ? { id: session.resumedApplicationId } : { sessionRef: session.publicRef }
}

function identifyRight(audit: DajiaAudit, right: DajiaRight) {
  audit.thirdUniqueId = right.thirdUniqueId
  audit.pccId = right.pccId
}

export async function issueLink(prisma: PrismaClient, data: LinkInput, audit: DajiaAudit) {
  const origin = await h5Origin(prisma)
  const token = randomCredential()
  const expiresAt = new Date(Date.now() + TICKET_MS)
  await prisma.$transaction(async tx => {
    const right = await tx.dajiaRight.findUnique({ where: { thirdUniqueId: data.rightsNo } })
    if (!right) throw new DajiaError('403', 'RIGHT_NOT_FOUND')
    const current = await lockRight(tx, right.id)
    identifyRight(audit, current)
    if (current.packageCode !== data.packageCode || current.idCardType !== data.idCardType || current.idCardNo !== data.idCardNo) {
      throw new DajiaError('403', 'RIGHT_OWNER_OR_PRODUCT_MISMATCH')
    }
    const pending = await findPendingAbiOrder(tx, current, data.serviceCode)
    await available(tx, current, data.serviceCode, !pending)
    await tx.dajiaTicket.create({ data: { id: digest(token), rightId: current.id, serviceCode: data.serviceCode, expiresAt } })
  })
  auditH5Link(audit, token)
  const url = new URL(DAJIA_H5_PATH, origin)
  url.searchParams.set('ticket', token)
  return { url: url.href, expiresAt: expiresAt.getTime().toString() }
}

export async function exchangeTicket(prisma: PrismaClient, ticket: string, audit: DajiaAudit) {
  auditH5Link(audit, ticket)
  const session = randomCredential()
  return prisma.$transaction(async tx => {
    const id = digest(ticket)
    const entry = await tx.dajiaTicket.findUnique({ where: { id } })
    if (!entry || entry.redeemedAt || entry.expiresAt <= new Date()) throw new DajiaError('410', 'LINK_NOT_AVAILABLE')
    const right = await lockRight(tx, entry.rightId)
    identifyRight(audit, right)
    const pending = await findPendingAbiOrder(tx, right, entry.serviceCode)
    await available(tx, right, entry.serviceCode, !pending)
    const now = new Date()
    const consumed = await tx.dajiaTicket.updateMany({
      where: { id, redeemedAt: null, expiresAt: { gt: now } }, data: { redeemedAt: now }
    })
    if (!consumed.count) throw new DajiaError('410', 'LINK_NOT_AVAILABLE')
    await tx.dajiaSession.create({
      data: {
        id: digest(session), publicRef: randomUUID(), rightId: right.id,
        serviceCode: entry.serviceCode, expiresAt: new Date(now.getTime() + SESSION_MS),
        resumedApplicationId: pending?.id
      }
    })
    return session
  })
}

async function getSession(tx: Prisma.TransactionClient, token: string | undefined) {
  if (!credentialSchema.safeParse(token).success || !token) throw new DajiaError('410', 'SESSION_NOT_AVAILABLE')
  const session = await tx.dajiaSession.findUnique({ where: { id: digest(token) } })
  if (!session || session.expiresAt <= new Date()) throw new DajiaError('410', 'SESSION_NOT_AVAILABLE')
  return session
}

export async function readForm(prisma: PrismaClient, token: string | undefined, audit: DajiaAudit) {
  return prisma.$transaction(async tx => {
    const session = await getSession(tx, token)
    const right = await lockRight(tx, session.rightId)
    identifyRight(audit, right)
    const application = await tx.dajiaApplication.findUnique({ where: sessionApplicationKey(session) })
    const service = application ? serviceFor(right.packageCode, session.serviceCode)
      : await available(tx, right, session.serviceCode)
    const pending = application?.abiOrderNo && !application.abiConfirmedAt ? application : null
    return {
      sessionRef: session.publicRef, serviceCode: session.serviceCode, serviceName: service?.name,
      preferredTimeMin: application ? null : preferredTimeMinFor(session.serviceCode),
      name: pending ? pending.contactName : application ? null : right.customerName,
      phone: pending ? pending.contactPhone : application ? null : right.customerPhone,
      idCardType: pending ? pending.idCardType : application ? null : idCardTypeName(right.idCardType),
      idCardNo: pending ? pending.idCardNo : application ? null : right.idCardNo,
      applicationId: pending ? null : application?.id ?? null,
      applicationNo: pending ? null : application?.applicationNo ?? null,
      abiOrderNo: application?.abiConfirmedAt ? application.abiOrderNo : null,
      ...(pending && {
        orderPending: true, gender: pending.patientGender, familyName: pending.secondContactName,
        familyPhone: pending.secondContactPhone, visitCity: pending.visitCityCode,
        preferredHospital: pending.preferredHospital, preferredDepartment: pending.preferredDepartment,
        preferredTime: pending.preferredTime ? shanghaiString(pending.preferredTime).slice(0, 19).replace(' ', 'T') : null,
        examinationItem: pending.examinationItem, diseaseDescription: pending.diseaseDescription,
        requestRemark: pending.requestRemark
      })
    }
  })
}

export async function readVisitCities(prisma: PrismaClient, token: string | undefined) {
  await getSession(prisma, token)
  try {
    return await listHuanyuVisitCities()
  } catch (error) {
    throw new DajiaError('503', 'VISIT_CITIES_UNAVAILABLE', errorCode(error))
  }
}

export async function submitForm(
  prisma: PrismaClient, token: string | undefined, data: FormInput, audit: DajiaAudit, writeAbiOrder = writeDajiaAbiOrder
) {
  const session = await getSession(prisma, token)
  if (session.publicRef !== data.sessionRef) throw new DajiaError('410', 'SESSION_CHANGED')
  const applicationKey = sessionApplicationKey(session)
  const cityCode = data.visitCityCode
  const existing = cityCode && await prisma.dajiaApplication.findUnique({
    where: applicationKey, select: { id: true }
  })
  // 远程字典查询在取得权益锁之前完成。
  const city = cityCode && !existing ? await audit.step('resolve_visit_city', async () => {
    try {
      return await findHuanyuVisitCity(cityCode)
    } catch (error) {
      throw new DajiaError('503', 'VISIT_CITIES_UNAVAILABLE', errorCode(error))
    }
  }) : undefined

  const saveApplication = () => prisma.$transaction(async tx => {
    const right = await lockRight(tx, session.rightId)
    if (session.expiresAt <= new Date()) throw new DajiaError('410', 'SESSION_NOT_AVAILABLE')
    identifyRight(audit, right)
    const duplicate = await tx.dajiaApplication.findUnique({ where: applicationKey })
    if (duplicate) return {
      application: duplicate,
      packageCode: right.packageCode,
      serviceName: serviceFor(right.packageCode, duplicate.serviceCode)?.name ?? duplicate.serviceCode
    }
    if (!mobilePhonePattern.test(data.phone)) throw new DajiaError('400', 'INVALID_APPLICATION:phone')
    if (data.secondContactPhone && !mobilePhonePattern.test(data.secondContactPhone)) {
      throw new DajiaError('400', 'INVALID_APPLICATION:secondContactPhone')
    }
    const preferredTimeMin = data.preferredTime && preferredTimeMinFor(session.serviceCode)
    if (data.preferredTime && preferredTimeMin &&
        shanghaiString(data.preferredTime).slice(0, 10) < preferredTimeMin.slice(0, 10)) {
      throw new DajiaError('400', 'PREFERRED_TIME_TOO_EARLY:' + preferredTimeMin)
    }
    const idCardType = idCardTypeName(right.idCardType)
    const idCardNo = right.idCardNo
    // 兼容旧版报备中缺少姓名的权益。
    const patientName = right.customerName || data.name
    if (!patientName) throw new DajiaError('400', 'APPLICATION_PATIENT_NAME_REQUIRED')
    if (!idCardType || !idCardNo) throw new DajiaError('400', 'APPLICATION_ID_CARD_REQUIRED')
    if (session.serviceCode !== EXAMINATION_SERVICE_CODE && !data.diseaseDescription) {
      throw new DajiaError('400', 'DISEASE_DESCRIPTION_REQUIRED')
    }
    if (cityCode && !city) throw new DajiaError('400', 'INVALID_VISIT_CITY')
    // 所有会消耗或释放次数的操作均锁同一权益行，防止并发超用。
    const service = await available(tx, right, session.serviceCode)
    validateAbiFields({ ...data, name: patientName }, idCardNo, service.name, session.serviceCode, right.packageCode)
    const application = await tx.dajiaApplication.create({
      data: {
        id: randomUUID(), sessionRef: session.publicRef, rightId: right.id, serviceCode: session.serviceCode,
        applicationNo: generateApplicationNo(),
        abiOrderNo: generateDdbh(),
        contactName: patientName, contactPhone: data.phone,
        idCardType, idCardNo, diseaseDescription: data.diseaseDescription || null,
        patientGender: data.patientGender ?? null,
        secondContactName: data.secondContactName || null,
        secondContactPhone: data.secondContactPhone || null,
        preferredHospital: data.preferredHospital || null,
        preferredDepartment: data.preferredDepartment || null,
        preferredTime: data.preferredTime ?? null,
        examinationItem: data.examinationItem || null,
        requestRemark: data.requestRemark || null,
        ...(city && { visitCityCode: cityCode, visitCityName: city.name, visitProvinceName: city.province })
      }
    })
    return { application, packageCode: right.packageCode, serviceName: service.name }
  })
  const { application, packageCode, serviceName } = await audit.step('postgres_save_application', async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await saveApplication()
      } catch (error) {
        // 唯一索引冲突会使当前 PostgreSQL 事务失效，因此重新开启事务再取号。
        if (!isApplicationNoConflict(error)) throw error
      }
    }
    throw new DajiaError('503', 'APPLICATION_NO_COLLISION', 'P2002')
  })
  const { abiOrderNo } = application
  audit.requestData.applicationId = application.id
  audit.requestData.applicationNo = application.applicationNo
  if (abiOrderNo) audit.requestData.abiOrderNo = abiOrderNo
  if (abiOrderNo && !application.abiConfirmedAt) {
    await writeAbiOrder(prisma, { ...application, abiOrderNo, packageCode }, serviceName, audit)
    await audit.step('postgres_confirm_abi_order', async () => {
      try {
        await prisma.$transaction(async tx => {
          const confirmed = await tx.dajiaApplication.updateMany({
            where: { id: application.id, abiOrderNo, abiConfirmedAt: null },
            data: { abiConfirmedAt: new Date() }
          })
          if (confirmed.count) {
            await enqueueSubmittedCallback(tx, application.id)
            await remindDajiaOrderCreated(tx, { abiOrderNo, applicationNo: application.applicationNo })
          } else {
            const current = await tx.dajiaApplication.findUnique({
              where: { id: application.id, abiOrderNo }, select: { abiConfirmedAt: true }
            })
            if (!current?.abiConfirmedAt) throw new DajiaError('503', 'ABI_ORDER_CONFIRMATION_MISSING')
          }
        })
      } catch (error) {
        if (error instanceof DajiaError) throw error
        throw new DajiaError('503', 'ABI_ORDER_CONFIRMATION_FAILED', errorCode(error))
      }
    })
  }
  return { applicationId: application.id, applicationNo: application.applicationNo, abiOrderNo }
}

export async function changeApplicationStatus(
  prisma: PrismaClient, id: string, status: 'CANCEL' | 'ABNORMAL_CANCEL' | 'CONSUMED', audit: DajiaAudit,
  abi?: { orderNo: string; applicationNo: string; usedDate: string | null }
) {
  return prisma.$transaction(async tx => {
    const found = await tx.dajiaApplication.findUnique({ where: { id }, select: { rightId: true } })
    if (!found) throw new DajiaError('403', 'APPLICATION_NOT_FOUND')
    const right = await lockRight(tx, found.rightId)
    identifyRight(audit, right)
    const application = await tx.dajiaApplication.findUniqueOrThrow({
      where: { id }, select: { status: true, abiOrderNo: true, abiConfirmedAt: true, applicationNo: true }
    })
    if (application.abiOrderNo && !application.abiConfirmedAt) throw new DajiaError('409', 'ABI_ORDER_PENDING')
    if (abi && (!application.abiConfirmedAt || application.abiOrderNo !== abi.orderNo || application.applicationNo !== abi.applicationNo)) {
      throw new DajiaError('409', 'ABI_ORDER_NO_CONFLICT')
    }
    if (application.status !== 'SUBMITTED' && application.status !== status) {
      throw new DajiaError('409', 'APPLICATION_STATUS_IS_FINAL')
    }
    if (application.status !== status) {
      await tx.dajiaApplication.update({ where: { id }, data: { status }, select: { id: true } })
      if (abi) {
        await enqueueSubmittedCallback(tx, id)
        await tx.$executeRaw`
          INSERT INTO dajia_pension_callback_jobs (application_id, event_status, used_date)
          VALUES (${id}::uuid, ${status}, ${abi.usedDate}::date)
          ON CONFLICT (application_id, event_status) DO NOTHING
        `
      }
    }
    return { applicationId: id, status, changed: application.status !== status }
  })
}

