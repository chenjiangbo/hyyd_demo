import type { DajiaApplication, PrismaClient } from '@prisma/client'
import type { PoolConnection, RowDataPacket } from 'mysql2/promise'
import { findHuanyuChannelById, listHuanyuChannelProducts } from '../db/remoteDictionary.js'
import { createHuanyuOrderOnMysql, getHuanyuWriterPool } from '../huanyuMysqlPush.js'
import { DAJIA_CHANNEL_BUSINESS_KEY, findHuanyuChannelMapping } from '../taikangHuanyuChannelMapping.js'
import { errorCode, type DajiaAudit } from './audit.js'
import { DajiaError, packageNameFor, serviceFor, shanghaiString, type FormInput } from './protocol.js'

const ABI_TIMEOUT = 5000
const CONTRACT_PRODUCT_CHANNEL = '0074'

function orderRemark(serviceName: string, serviceCode: string, packageCode: string, details: {
  diseaseDescription?: string | null
  preferredTime?: Date | null
  examinationItem?: string | null
  requestRemark?: string | null
}) {
  const description = details.diseaseDescription
  const packageName = packageNameFor(packageCode)
  return [
    `申请服务：${serviceName}（${serviceCode}）`,
    `权益产品：${packageName ? `${packageName}（${packageCode}）` : packageCode}`,
    details.preferredTime && '意向时间：' + shanghaiString(details.preferredTime).slice(0, 19),
    details.examinationItem && '检查项目：' + details.examinationItem,
    details.requestRemark && '需求备注：' + details.requestRemark,
    description && [...description].length > 100 && '疾病描述：' + description
  ].filter(Boolean).join('\n')
}

export function validateAbiFields(
  data: FormInput & { name: string }, idCardNo: string, serviceName: string, serviceCode: string, packageCode: string
) {
  const fields = [
    ['name', data.name, 50], ['phone', data.phone, 18], ['idCardNo', idCardNo, 50],
    ['secondContactName', data.secondContactName, 50], ['secondContactPhone', data.secondContactPhone, 18],
    ['preferredHospital', data.preferredHospital, 255], ['preferredDepartment', data.preferredDepartment, 255],
    ['requestDetails', orderRemark(serviceName, serviceCode, packageCode, data), 2000]
  ] as const
  const tooLong = fields.find(([, value, limit]) => value && [...value].length > limit)
  if (tooLong) throw new DajiaError('400', 'ABI_FIELD_TOO_LONG:' + tooLong[0])
}

const defaultDependencies = {
  connect: () => getHuanyuWriterPool().getConnection(),
  findChannel: findHuanyuChannelById,
  listProducts: listHuanyuChannelProducts,
  insert: createHuanyuOrderOnMysql
}

export function createDajiaAbiOrderWriter(dependencies = defaultDependencies) {
  return async (
    prisma: PrismaClient, application: DajiaApplication & { abiOrderNo: string; packageCode: string }, serviceName: string, audit: DajiaAudit
  ): Promise<void> => {
    const sourceNo = application.applicationNo
    const orderNo = application.abiOrderNo
    let connection: PoolConnection | undefined
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new DajiaError('504', 'ABI_ORDER_TIMEOUT'))
      }, ABI_TIMEOUT)
    })

    async function step<T>(label: string, action: () => Promise<T>): Promise<T> {
      return audit.step(label, async () => {
        try {
          return await Promise.race([action(), expired])
        } catch (error) {
          if (error instanceof DajiaError) throw error
          const code = errorCode(error)
          const timeout = code === 'ETIMEDOUT' || code === 'PROTOCOL_SEQUENCE_TIMEOUT' || code === 'ER_LOCK_WAIT_TIMEOUT'
          throw new DajiaError(timeout ? '504' : '503', label.toUpperCase(), code)
        }
      })
    }

    try {
      connection = await step('abi_connect', async () => {
        const db = await dependencies.connect()
        if (timedOut) {
          db.destroy()
          throw new DajiaError('504', 'ABI_ORDER_TIMEOUT')
        }
        return db
      })
      const db = connection
      async function alreadyCreated() {
        const [[row]] = await db.execute<RowDataPacket[]>(
          'SELECT BDQD_DDBH FROM HY_FACT_DDCX_NEW WHERE DDBH = ?', [orderNo]
        )
        if (row && row.BDQD_DDBH !== sourceNo) throw new DajiaError('503', 'ABI_ORDER_NO_CONFLICT')
        return Boolean(row)
      }
      if (await step('abi_find_order', alreadyCreated)) return
      const channel = await step('abi_resolve_channel', async () => {
        const mapping = await findHuanyuChannelMapping(prisma, DAJIA_CHANNEL_BUSINESS_KEY)
        if (!mapping?.huanyuChannelId) throw new DajiaError('503', 'ABI_DAJIA_CHANNEL_NOT_ENABLED')
        audit.requestData.abiChannelId = mapping.huanyuChannelId
        const channel = await dependencies.findChannel(mapping.huanyuChannelId)
        if (!channel) throw new DajiaError('503', 'ABI_DAJIA_CHANNEL_MISSING')
        return channel
      })
      const product = await step('abi_resolve_product', async () => {
        const service = serviceFor(application.packageCode, application.serviceCode)
        const productName = channel.id === CONTRACT_PRODUCT_CHANNEL && service ? service.contractItemName : serviceName
        const products = await dependencies.listProducts(channel.id, productName, undefined, 'all')
        const matches = products.filter(product => product.name.trim() === productName)
        audit.requestData.abiProductMatchCount = matches.length
        return matches.length === 1 ? matches[0] : null
      })
      const row = {
        DDBH: orderNo,
        DD_state: '待跟进',
        BDQD: channel.id,
        BDQD_DDBH: sourceNo, // 使用记录回传时，transNo 使用同一申请编号。
        BDQD_FWXM: product?.id ?? null,
        DDJE: product?.price || null,
        KHJL: '无',
        JZR_XM: application.contactName,
        JZR_ZJLX: application.idCardType === '居民身份证' ? '身份证' : application.idCardType,
        JZR_ZJHM: application.idCardNo,
        JZR_XB: application.patientGender,
        JZR_LXDH: application.contactPhone,
        JZR_JSMC: application.secondContactName,
        JZR_JSLXFS: application.secondContactPhone,
        JZR_JB: application.diseaseDescription ? [...application.diseaseDescription].slice(0, 100).join('') : null,
        JZR_BZ: orderRemark(serviceName, application.serviceCode, application.packageCode, application),
        expectedProvince: application.visitProvinceName,
        expectedCity: application.visitCityName,
        expectedHospital: application.preferredHospital,
        expectedDepartment: application.preferredDepartment
      }
      await step('abi_insert_order', async () => {
        try {
          await dependencies.insert(row, db)
        } catch (error) {
          // 并发提交可能已用相同主键建单，只有确认来源号一致才视为成功。
          if (errorCode(error) !== 'ER_DUP_ENTRY' || !await alreadyCreated()) throw error
        }
      })
    } finally {
      clearTimeout(timer)
      if (timedOut) connection?.destroy()
      else connection?.release()
    }
  }
}

export const writeDajiaAbiOrder = createDajiaAbiOrderWriter()
