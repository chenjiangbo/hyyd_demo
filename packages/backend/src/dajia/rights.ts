import type { Prisma, DajiaRight, PrismaClient } from '@prisma/client'
import { DajiaError, parseShanghai, reportProductFieldsFor, type ReportInput } from './protocol.js'

export async function lockRight(tx: Prisma.TransactionClient, id: bigint) {
  await tx.$queryRaw`SELECT id FROM dajia_pension_rights WHERE id = ${id} FOR UPDATE`
  const right = await tx.dajiaRight.findUnique({ where: { id } })
  if (!right) throw new DajiaError('403', 'RIGHT_NOT_FOUND')
  return right
}

export async function saveReport(prisma: PrismaClient, input: ReportInput): Promise<DajiaRight> {
  return prisma.$transaction(async tx => {
    // 同一权益号的新建请求也需要串行，不能只锁已经存在的记录。
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${'dajia:' + input.rightsNo}, 0))`
    const found = await tx.dajiaRight.findUnique({ where: { thirdUniqueId: input.rightsNo } })
    const existing = found && await lockRight(tx, found.id)
    if (!existing && input.status === 0) throw new DajiaError('404', 'RIGHT_NOT_FOUND_FOR_INVALIDATION')

    const start = input.serviceStartTime === undefined ? existing?.serviceStartTime : parseShanghai(input.serviceStartTime)
    const end = input.serviceEndTime === undefined ? existing?.serviceEndTime : parseShanghai(input.serviceEndTime)
    const status = input.status ?? existing?.status
    const packageCode = existing?.packageCode ?? input.packageCode
    const productFields = packageCode ? reportProductFieldsFor(packageCode) : undefined

    if (existing) {
      const fields = [
        ['packageCode', input.packageCode, existing.packageCode],
        ['idCardType', input.idCardType, existing.idCardType],
        ['idCardNo', input.idCardNo, existing.idCardNo],
        ['name', input.name, existing.customerName],
        ['phone', input.phone, existing.customerPhone]
      ] as const
      const conflicts = fields.filter(([, passed, stored]) => passed !== undefined && passed !== stored)
        .map(([field]) => field)
      if (conflicts.length) {
        throw new DajiaError('409', 'IMMUTABLE_FIELD_MISMATCH', undefined, conflicts)
      }
      if (existing.status === 0 && status === 1) throw new DajiaError('410', 'RIGHT_ALREADY_INVALID')
    }

    if (!start || !end || start >= end || status === undefined) {
      throw new DajiaError('400', 'INVALID_VALIDITY_PERIOD_OR_STATUS')
    }
    if (!existing) {
      if (!packageCode || !productFields || !input.idCardType || !input.idCardNo) {
        throw new DajiaError('400', 'MISSING_REQUIRED_FIELDS_OR_UNKNOWN_PRODUCT')
      }
      const invalidPhone = input.phone != null && !/^\+?[0-9]{7,20}$/.test(input.phone)
      if (!input.name || input.name.trim() !== input.name || invalidPhone) {
        throw new DajiaError('400', 'INVALID_CONTACT_FIELDS')
      }
      const [row] = await tx.$queryRaw<Array<{ next_id: bigint }>>`SELECT nextval('dajia_pension_pcc_seq') AS next_id`
      return tx.dajiaRight.create({
        data: {
          thirdUniqueId: input.rightsNo, pccId: 'PCC' + row.next_id.toString().padStart(16, '0'),
          packageCode, ...productFields, status, serviceStartTime: start, serviceEndTime: end,
          idCardType: input.idCardType, idCardNo: input.idCardNo,
          customerName: input.name, customerPhone: input.phone ?? null
        }
      })
    }

    const productFieldsChanged = productFields && (
      productFields.packageName !== existing.packageName ||
      productFields.contractCalculationItems !== existing.contractCalculationItems
    )
    if (status === existing.status && start.getTime() === existing.serviceStartTime.getTime()
      && end.getTime() === existing.serviceEndTime.getTime() && !productFieldsChanged) return existing
    return tx.dajiaRight.update({
      where: { id: existing.id },
      data: {
        ...productFields,
        status, serviceStartTime: start, serviceEndTime: end, revision: { increment: 1 },
        nextSyncAt: null
      }
    })
  })
}

