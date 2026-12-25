import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { PrismaClient } from '@prisma/client'
import * as Minio from 'minio'
import { findRemoteReminderOrder, findHuanyuDepartmentById, listHuanyuEscorts, listRemoteEscortReminderDetails, readEscortReminderDisplay } from '../db/remoteDictionary.js'
import { createEscortRejectReminderForFeedback } from '../jobs/orderReminderSchedule.js'
import { normalizeReminderDate, sameEscortId } from '../jobs/orderReminderRules.js'
import { findEscortFeedbackLink, isEscortFeedbackLinkCode } from '../services/escortFeedbackLinks.js'

interface EscortFeedbackInfoQuery {
  orderNo?: string
  type?: string
  pzrDetailId?: string
}

interface EscortFeedbackSubmitBody {
  orderNo: string
  huanyuOrderNo?: string
  pzrDetailId?: string
  pzrId?: string
  pzrName?: string
  pzr?: string
  feedbackType: 'pre_day' | 'same_day'
  serviceDate?: string
  willAttend: boolean
  screenshotUrl?: string
  contactedCustomer?: boolean | null
  remark?: string
}

interface UploadBody {
  image: string
  fileName?: string
}

export function registerEscortFeedbackRoutes(
  fastify: FastifyInstance,
  prisma: PrismaClient,
  minioClient?: Minio.Client,
  minioPublicClient?: Minio.Client
): void {
  // 1. 获取订单与历史反馈信息
  fastify.get<{ Querystring: EscortFeedbackInfoQuery }>(
    '/api/v1/escort-feedback/info',
    async (request: FastifyRequest<{ Querystring: EscortFeedbackInfoQuery }>, reply: FastifyReply) => {
      const { orderNo, type = 'pre_day' } = request.query
      let { pzrDetailId } = request.query
      if (!orderNo || !orderNo.trim()) {
        return reply.status(400).send({ error: 'orderNo 必填' })
      }

      const linkCode = orderNo.trim()
      const link = isEscortFeedbackLinkCode(linkCode) ? await findEscortFeedbackLink(prisma, linkCode) : null
      if (isEscortFeedbackLinkCode(linkCode) && (!link || link.feedbackType !== type)) {
        return reply.status(404).send({ error: '链接无效，请联系客户经理确认' })
      }
      if (link) pzrDetailId = link.pzrDetailId
      const cleanOrderNo = link?.huanyuOrderNo || linkCode

      // 通过本地 B 端订单及 H 订单关联表识别当前 H 单；H2 也能定位到同一 B 端订单。
      let order = await prisma.order.findFirst({
        where: {
          OR: [{ sourceOrderNo: cleanOrderNo }, { huanyuOrderNo: cleanOrderNo }]
        },
        include: { assignedEmployee: true }
      })
      const linkedOrders = await prisma.$queryRawUnsafe<any[]>(`
        SELECT o.id, o.source_order_no, hs.huanyu_order_no, hs.workflow_enabled
        FROM orders o
        JOIN b_order_huanyu_services hs ON hs.order_id = o.id
        WHERE o.source_order_no = $1 OR hs.huanyu_order_no = $1
        ORDER BY CASE WHEN hs.huanyu_order_no = $1 THEN 0 ELSE 1 END,
                 hs.workflow_enabled DESC, hs.huanyu_order_no ASC;
      `, cleanOrderNo)
      if (!order && linkedOrders[0]?.id) {
        order = await prisma.order.findUnique({
          where: { id: Number(linkedOrders[0].id) },
          include: { assignedEmployee: true }
        })
      }
      const currentHuanyuOrderNo = String(
        linkedOrders.find((link) => link.huanyu_order_no === cleanOrderNo)?.huanyu_order_no ||
        linkedOrders[0]?.huanyu_order_no || order?.huanyuOrderNo || ''
      ).trim()

      if (!currentHuanyuOrderNo) {
        return reply.status(404).send({ error: '未找到对应订单，请联系客户经理确认链接' })
      }

      // 陪诊明细始终按当前寰宇订单号从远程库读取，不从本地镜像或 B 端号拼查。
      const pzrRows = currentHuanyuOrderNo
        ? (await listRemoteEscortReminderDetails(currentHuanyuOrderNo))
            .filter((item) => item.pzrId)
            .map((item) => ({ pzr_detail_id: item.detailId, PZR: item.pzrId, BBQ_FW: item.serviceDate }))
        : []

      const shanghaiParts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
      }).formatToParts(new Date())
      const shanghaiValue = (key: string) => shanghaiParts.find((part) => part.type === key)?.value ?? ''
      const shanghaiToday = `${shanghaiValue('year')}-${shanghaiValue('month')}-${shanghaiValue('day')}`
      const shanghaiTomorrow = new Date(Date.parse(`${shanghaiToday}T00:00:00Z`) + 24 * 3600 * 1000).toISOString().slice(0, 10)
      const requiredDate = type === 'same_day' ? shanghaiToday : shanghaiTomorrow
      const escortDetails = pzrRows.filter((item) => normalizeReminderDate(item.BBQ_FW) === requiredDate).map((item) => ({
        pzrDetailId: String(item.pzr_detail_id),
        pzrId: String(item.PZR || '').trim(),
        pzrName: String(item.PZR || '').trim(),
        serviceDate: String(item.BBQ_FW || '').trim()
      }))
      if (pzrRows.length === 0) {
        return reply.status(404).send({ error: '未找到陪诊安排，请联系客户经理确认' })
      }
      const matchingRows = pzrRows.filter((item) => normalizeReminderDate(item.BBQ_FW) === requiredDate)
      // 旧链接没有明细标识，保留原有的多明细选择行为。
      if (!pzrDetailId && matchingRows.length > 1) {
        return reply.send({ data: {
          requiresEscortSelection: true,
          orderNo: order?.sourceOrderNo || '',
          huanyuOrderNo: currentHuanyuOrderNo,
          escortDetails
        } })
      }
      if (!pzrDetailId && matchingRows.length === 0) {
        return reply.status(409).send({ error: '当前反馈批次没有对应服务日期的陪诊明细' })
      }
      const dbPzr = pzrDetailId
        ? pzrRows.find((item) => String(item.pzr_detail_id) === pzrDetailId)
        : matchingRows.length === 1 ? matchingRows[0] : undefined
      if (!dbPzr?.pzr_detail_id || (link && (!sameEscortId(dbPzr.PZR, link.pzrId) || normalizeReminderDate(dbPzr.BBQ_FW) !== link.serviceDate))) {
        return reply.status(409).send({ error: pzrDetailId ? '陪诊明细已变更，请联系客户经理确认' : '无法确定对应的陪诊安排，请联系客户经理确认' })
      }

      // 若远程陪诊明细尚未落实，则读取当前寰宇订单对应的 AI 候选。
      let aiEscortName: string | null = null
      let aiEscortPhone: string | null = null
      let aiHospital: string | null = null
      let aiDepartment: string | null = null

      if (order?.id) {
        const aiCandidates = await prisma.$queryRawUnsafe<any[]>(`
          SELECT field_code, value_text
          FROM b_order_ai_field_candidates
          WHERE order_id = $1
            AND huanyu_order_no = $2
            AND field_code IN ('escort_name', 'escort_phone', 'hospital', 'department')
            AND status != 'dismissed'
            AND TRIM(value_text) NOT IN ('', '无', '待定', '暂无', '待安排', '待分配', '未指派', '未安排', '无陪诊', '不需陪诊', '不需要陪诊')
          ORDER BY created_at DESC;
        `, order.id, currentHuanyuOrderNo)

        for (const c of aiCandidates) {
          if (c.field_code === 'escort_name' && !aiEscortName) aiEscortName = c.value_text?.trim() || null
          if (c.field_code === 'escort_phone' && !aiEscortPhone) aiEscortPhone = c.value_text?.trim() || null
          if (c.field_code === 'hospital' && !aiHospital) aiHospital = c.value_text?.trim() || null
          if (c.field_code === 'department' && !aiDepartment) aiDepartment = c.value_text?.trim() || null
        }
      }

      // 订单基础信息也直接按当前寰宇订单号读取远程主库。
      const remoteOrder = currentHuanyuOrderNo
        ? await findRemoteReminderOrder(order?.sourceOrderNo || '', currentHuanyuOrderNo)
        : null
      const customerName = String(order?.customerName || '').trim() || remoteOrder?.customerName || '客户'
      const display = currentHuanyuOrderNo
        ? await readEscortReminderDisplay(currentHuanyuOrderNo, String(dbPzr?.pzr_detail_id || ''))
        : null
      const hospital = display?.hospital || (aiHospital && !/^\d+$/.test(aiHospital) ? aiHospital : '') || '以约定的为准'
      const deptValue = remoteOrder?.departmentName || aiDepartment || ''
      const dept = /^\d+$/.test(deptValue)
        ? (await findHuanyuDepartmentById(deptValue))?.name || ''
        : deptValue
      const pzrId = (dbPzr?.PZR ? String(dbPzr.PZR).trim() : null) || aiEscortName || ''
      let pzrName = display?.escort || pzrId || '陪诊人员'
      let dictionaryPhone = ''

      // 从远端 MySQL 字典库 (dim_hy_pzr) 获取陪诊人姓名与默认手机号
      if (pzrId) {
        try {
          const escorts = await listHuanyuEscorts(pzrId)
          const matched = escorts.find((e) => e.id === pzrId || e.name === pzrId)
          if (matched) {
            pzrName = matched.name || pzrName
            if (matched.phone) dictionaryPhone = String(matched.phone).trim()
          }
        } catch (err) {
          fastify.log.error({ err, pzrId }, '查询陪诊人员字典失败')
        }
      }

      const serviceDate = String(dbPzr?.BBQ_FW || '').trim()
      const escortPhone = dictionaryPhone || aiEscortPhone || ''
      const sourceOrderNo = order?.sourceOrderNo || remoteOrder?.sourceOrderNo || cleanOrderNo
      const huanyuOrderNo = currentHuanyuOrderNo || remoteOrder?.orderNo || ''

      // 只显示当前陪诊人、服务日、当日批次的反馈。
      const normalizedServiceDate = normalizeReminderDate(serviceDate)
      const feedbacks = await prisma.$queryRawUnsafe<any[]>(`
        SELECT id, ddbh, pzr_id, pzr_name, feedback_type, will_attend, screenshot_url, contacted_customer, remark, created_at
        FROM "fact_hy_pzfk"
        WHERE (ddbh = $1 OR ddbh = $2) AND feedback_type = $3
          AND pzr_id = $4 AND service_date = $5
          AND pzr_detail_id = $6
          AND created_at >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date::timestamp
        ORDER BY created_at DESC
        LIMIT 1;
      `, sourceOrderNo, huanyuOrderNo, type, pzrId, normalizedServiceDate, dbPzr?.pzr_detail_id || '')

      const existingFeedback = feedbacks[0]
        ? {
            id: feedbacks[0].id,
            pzrId: feedbacks[0].pzr_id,
            pzrName: feedbacks[0].pzr_name,
            willAttend: feedbacks[0].will_attend,
            screenshotUrl: feedbacks[0].screenshot_url,
            contactedCustomer: feedbacks[0].contacted_customer,
            remark: feedbacks[0].remark,
            createdAt: feedbacks[0].created_at
          }
        : null

      return reply.send({
        data: {
          orderNo: sourceOrderNo,
          huanyuOrderNo,
          customerName,
          hospital,
          dept,
          pzrId,
          pzrDetailId: dbPzr?.pzr_detail_id || '',
          escortDetails,
          pzrName,
          pzr: pzrName,
          phone: escortPhone,
          serviceDate,
          feedbackType: type,
          existingFeedback
        }
      })
    }
  )

  // 2. 提交出工反馈
  fastify.post<{ Body: EscortFeedbackSubmitBody }>(
    '/api/v1/escort-feedback/submit',
    async (request: FastifyRequest<{ Body: EscortFeedbackSubmitBody }>, reply: FastifyReply) => {
      const { orderNo, pzrDetailId, pzrId, pzrName, pzr, feedbackType, serviceDate, willAttend, screenshotUrl, contactedCustomer, remark } = request.body || ({} as EscortFeedbackSubmitBody)

      if (!orderNo || !['pre_day', 'same_day'].includes(feedbackType) || typeof willAttend !== 'boolean') {
        return reply.status(400).send({ error: '订单号、反馈批次和是否出工必须填写正确' })
      }

      if (contactedCustomer != null && typeof contactedCustomer !== 'boolean') {
        return reply.status(400).send({ error: '是否联系客户必须选择是或否' })
      }

      if (willAttend === false && (!remark || !remark.trim())) {
        return reply.status(400).send({ error: '选择无法出工时，必须填写原因' })
      }

      const cleanOrderNo = orderNo.trim()
      const effectiveType = feedbackType
      const effectivePzrId = String(pzrId || pzr || '').trim()
      const effectivePzrName = pzrName || pzr || null
      const normalizedServiceDate = normalizeReminderDate(serviceDate)
      if (!pzrDetailId || !effectivePzrId || !normalizedServiceDate) {
        return reply.status(400).send({ error: '陪诊人员和服务日期必须完整' })
      }
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
      }).formatToParts(new Date())
      const value = (key: string) => parts.find((part) => part.type === key)?.value ?? ''
      const sendYmd = `${value('year')}-${value('month')}-${value('day')}`
      const expectedServiceDate = effectiveType === 'same_day'
        ? sendYmd
        : new Date(Date.parse(`${sendYmd}T00:00:00Z`) + 24 * 3600 * 1000).toISOString().slice(0, 10)
      if (normalizedServiceDate !== expectedServiceDate) {
        return reply.status(409).send({ error: '当前反馈批次与服务日期不符，请重新打开链接' })
      }

      // 链接打开后可能发生换人或改期，提交前必须再次核对正式信息。
      const current = await prisma.$queryRawUnsafe<any[]>(`
        SELECT o.id AS order_id, o.source_order_no, hs.huanyu_order_no, o.assigned_employee_id
        FROM orders o
        JOIN b_order_huanyu_services hs ON hs.order_id = o.id
        WHERE (o.source_order_no = $1 OR hs.huanyu_order_no = $1)
          AND ($2 = '' OR hs.huanyu_order_no = $2)
          AND (o.status IS NULL OR (o.status NOT LIKE '%取消%' AND o.status != '已完成'))
        ORDER BY CASE WHEN hs.huanyu_order_no = $1 THEN 0 ELSE 1 END,
                 hs.workflow_enabled DESC, hs.huanyu_order_no ASC
        LIMIT 1;
      `, cleanOrderNo, String(request.body?.huanyuOrderNo || '').trim())
      const currentOrder = current[0]
      const currentPzr = currentOrder
        ? (await listRemoteEscortReminderDetails(currentOrder.huanyu_order_no)).find((item) =>
            item.detailId === pzrDetailId &&
            sameEscortId(item.pzrId, effectivePzrId) &&
            normalizeReminderDate(item.serviceDate) === normalizedServiceDate
          )
        : null
      if (!currentOrder || !currentPzr) {
        return reply.status(409).send({ error: '陪诊人员或服务日期已变更，请重新打开链接确认' })
      }

      const result = await prisma.$queryRawUnsafe<any[]>(`
        INSERT INTO "fact_hy_pzfk" (
          ddbh, pzr_id, pzr_detail_id, pzr_name, feedback_type, service_date, will_attend, screenshot_url, contacted_customer, remark, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW()
        ) RETURNING id, created_at;
      `, currentOrder.huanyu_order_no, effectivePzrId, pzrDetailId, effectivePzrName, effectiveType, normalizedServiceDate, willAttend, screenshotUrl || null, effectiveType === 'pre_day' ? contactedCustomer ?? null : null, remark ? remark.trim() : null)

      await prisma.$executeRawUnsafe(`
        UPDATE order_reminders SET status = 'resolved', updated_at = NOW()
        WHERE order_no = $1 AND status IN ('pending', 'unread')
          AND extra_data->>'dedupe_key' = $2
          AND extra_data->>'pzr' = $3 AND extra_data->>'serviceDate' = $4
          AND extra_data->>'pzrDetailId' = $5;
      `, currentOrder.source_order_no, `auto:escort_${effectiveType}_unack:${currentOrder.source_order_no}:${pzrDetailId}:${sendYmd}:hy:${currentOrder.huanyu_order_no}`, effectivePzrId, normalizedServiceDate, pzrDetailId)

      if (willAttend === false) {
        try {
          await createEscortRejectReminderForFeedback(prisma, {
            orderNo: currentOrder.huanyu_order_no,
            pzrDetailId,
            feedbackType: effectiveType,
            pzrId: effectivePzrId,
            serviceDate: normalizedServiceDate,
            remark: remark?.trim() || null,
            logger: {
              info: (message) => fastify.log.info(message),
              warn: (message) => fastify.log.warn(message),
              error: (message, err) => fastify.log.error({ err }, message)
            }
          })
        } catch (err) {
          // 反馈已经写入；提醒扫描仍会按原有周期处理，接口不因提醒写入异常而丢失反馈。
          fastify.log.error({ err }, `[escortFeedback] 反馈已保存，但立即创建拒单提醒失败: ${cleanOrderNo}`)
        }
      } else {
        await prisma.$executeRawUnsafe(`
          UPDATE order_reminders SET status = 'resolved', updated_at = NOW()
          WHERE order_no = $1 AND status IN ('pending', 'unread')
            AND extra_data->>'dedupe_key' = $2
            AND extra_data->>'pzr' = $3 AND extra_data->>'serviceDate' = $4
            AND extra_data->>'pzrDetailId' = $5;
        `, currentOrder.source_order_no, `auto:escort_${effectiveType}_reject:${currentOrder.source_order_no}:${pzrDetailId}:${sendYmd}:hy:${currentOrder.huanyu_order_no}`, effectivePzrId, normalizedServiceDate, pzrDetailId)
      }

      fastify.log.info(
        `[escortFeedback] 订单 ${cleanOrderNo} 收到 ${effectiveType} 反馈: willAttend=${willAttend}, pzrId=${effectivePzrId}, pzrName=${effectivePzrName}`
      )

      return reply.send({
        data: {
          success: true,
          id: result[0]?.id,
          createdAt: result[0]?.created_at
        }
      })
    }
  )

  // 3. 上传联系客户截图
  fastify.post<{ Body: UploadBody }>(
    '/api/v1/escort-feedback/upload',
    async (request: FastifyRequest<{ Body: UploadBody }>, reply: FastifyReply) => {
      const { image } = request.body || {}
      if (!image) {
        return reply.status(400).send({ error: '缺少图片数据' })
      }

      try {
        const matches = image.match(/^data:([A-Za-z-+/]+);base64,(.+)$/)
        const buffer = matches ? Buffer.from(matches[2], 'base64') : Buffer.from(image, 'base64')
        const ext = matches ? (matches[1].split('/')[1] || 'jpg') : 'jpg'
        const objectKey = `escort-feedbacks/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`

        if (minioClient) {
          const bucket = 'screenshots'
          await minioClient.putObject(bucket, objectKey, buffer, buffer.length, {
            'Content-Type': matches ? matches[1] : 'image/jpeg'
          })

          const publicUrl = minioPublicClient
            ? await minioPublicClient.presignedGetObject(bucket, objectKey, 7 * 24 * 3600)
            : `/api/v1/screenshots/${objectKey}`

          return reply.send({ data: { url: publicUrl, key: objectKey } })
        } else {
          return reply.send({ data: { url: image } })
        }
      } catch (err: any) {
        fastify.log.error('上传联系客户截图失败:', err)
        return reply.send({ data: { url: image } })
      }
    }
  )

  // 4. H5 移动端极简反馈页面
  fastify.get(
    '/m/escort-feedback',
    async (request: FastifyRequest<{ Querystring: EscortFeedbackInfoQuery }>, reply: FastifyReply) => {
      const orderNo = request.query.orderNo || ''
      const type = request.query.type || 'pre_day'
      const pzrDetailId = request.query.pzrDetailId || ''

      const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>陪诊人员出工确认</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background-color: #f3f4f6;
      color: #1f2937;
      line-height: 1.5;
      padding: 16px;
      max-width: 540px;
      margin: 0 auto;
    }
    .header {
      background: linear-gradient(135deg, #0284c7 0%, #0369a1 100%);
      color: white;
      padding: 20px 16px;
      border-radius: 12px;
      box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);
      margin-bottom: 16px;
    }
    .header h1 { font-size: 18px; font-weight: 700; margin-bottom: 4px; }
    .header p { font-size: 13px; opacity: 0.9; }

    .card {
      background: white;
      border-radius: 12px;
      padding: 16px;
      margin-bottom: 16px;
      box-shadow: 0 1px 3px rgba(0,0,0,0.05);
    }
    .card-title {
      font-size: 14px;
      font-weight: 600;
      color: #4b5563;
      margin-bottom: 12px;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .info-row {
      display: flex;
      justify-content: space-between;
      padding: 6px 0;
      font-size: 13px;
      border-bottom: 1px dashed #f3f4f6;
    }
    .info-label { color: #6b7280; flex-shrink: 0; }
    .info-val { font-weight: 500; color: #111827; text-align: right; }

    .radio-group {
      display: flex;
      gap: 12px;
      margin-top: 8px;
    }
    .contact-option {
      flex: 1;
      position: relative;
      cursor: pointer;
    }
    .contact-option input {
      position: absolute;
      opacity: 0;
    }
    .contact-option span {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      min-height: 64px;
      border: 2px solid #e5e7eb;
      border-radius: 10px;
      padding: 14px 10px;
      background: #fff;
      font-size: 15px;
      font-weight: 600;
      color: #4b5563;
      transition: border-color 0.2s, background-color 0.2s, color 0.2s;
    }
    .contact-option svg {
      width: 20px;
      height: 20px;
      flex-shrink: 0;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.8;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
    .contact-option input:checked + span {
      border-color: #0284c7;
      background: #f0f9ff;
      color: #0369a1;
      font-weight: 600;
    }
    .contact-option input:focus-visible + span {
      outline: 2px solid #0284c7;
      outline-offset: 2px;
    }
    .radio-card {
      flex: 1;
      border: 2px solid #e5e7eb;
      border-radius: 10px;
      padding: 14px 10px;
      text-align: center;
      cursor: pointer;
      transition: all 0.2s;
    }
    .radio-card.active-yes {
      border-color: #0284c7;
      background-color: #f0f9ff;
      color: #0369a1;
      font-weight: 600;
    }
    .radio-card.active-no {
      border-color: #ef4444;
      background-color: #fef2f2;
      color: #b91c1c;
      font-weight: 600;
    }

    .form-group {
      margin-top: 14px;
    }
    .form-label {
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 6px;
      display: block;
      color: #374151;
    }
    .required { color: #ef4444; }
    .input-text, textarea {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid #d1d5db;
      border-radius: 8px;
      font-size: 14px;
      outline: none;
      transition: border-color 0.2s;
    }
    .input-text:focus, textarea:focus {
      border-color: #0284c7;
    }

    .btn-submit {
      width: 100%;
      background: #0284c7;
      color: white;
      border: none;
      padding: 14px;
      border-radius: 10px;
      font-size: 16px;
      font-weight: 600;
      cursor: pointer;
      box-shadow: 0 2px 4px rgba(2, 132, 199, 0.3);
      margin-top: 16px;
    }
    .btn-submit:disabled {
      background: #9ca3af;
      cursor: not-allowed;
      box-shadow: none;
    }

    .success-card {
      background: #ecfdf5;
      border: 1px solid #a7f3d0;
      color: #065f46;
      border-radius: 12px;
      padding: 20px;
      text-align: center;
      margin-top: 20px;
    }
    .success-icon { font-size: 36px; margin-bottom: 8px; }
  </style>
</head>
<body>
  <div class="header">
    <h1 id="pageTitle">陪诊人员出工确认</h1>
    <p id="pageSubtitle">请如实反馈您的出工状态与沟通情况</p>
  </div>

  <div id="loading" style="text-align: center; padding: 40px; color: #6b7280;">
    正在加载订单信息...
  </div>

  <div id="content" style="display: none;">
    <div id="escortSelector" class="card" style="display: none;">
      <div class="card-title">请选择本次陪诊安排</div>
      <p style="font-size:13px;color:#6b7280;margin-bottom:10px;">此订单有多条陪诊明细，请按短信对应的服务人员和日期选择后再反馈。</p>
      <select id="escortDetailSelect" class="form-input" style="width:100%;padding:12px;border:1px solid #d1d5db;border-radius:8px;background:white;"></select>
    </div>
    <!-- 订单信息卡片 -->
    <div class="card">
      <div class="card-title">📋 陪诊任务信息</div>
      <div class="info-row">
        <span class="info-label">B端订单号</span>
        <span class="info-val" id="dispOrderNo">-</span>
      </div>
      <div class="info-row">
        <span class="info-label">寰宇订单号</span>
        <span class="info-val" id="dispHuanyuOrderNo">-</span>
      </div>
      <div class="info-row">
        <span class="info-label">就诊人</span>
        <span class="info-val" id="dispCustomer">-</span>
      </div>
      <div class="info-row">
        <span class="info-label">服务医院</span>
        <span class="info-val" id="dispHospital">-</span>
      </div>
      <div class="info-row">
        <span class="info-label">服务时间</span>
        <span class="info-val" id="dispServiceDate" style="color: #0284c7; font-weight: 600;">-</span>
      </div>
      <div class="info-row">
        <span class="info-label">陪诊人员</span>
        <span class="info-val" id="dispPzr">-</span>
      </div>
    </div>

    <!-- 已提交状态 -->
    <div id="submittedCard" class="success-card" style="display: none;">
      <div class="success-icon">✅</div>
      <h3 style="font-size: 16px; font-weight: 600; margin-bottom: 4px;">出工状态已反馈</h3>
      <p id="submittedDesc" style="font-size: 13px; color: #047857;"></p>
    </div>

    <!-- 反馈表单 -->
    <div id="formCard" class="card">
      <div class="card-title">📝 反馈本次出工情况</div>

      <div class="form-group">
        <label class="form-label">是否出工 <span class="required">*</span></label>
        <div class="radio-group">
          <div id="btnAttendYes" class="radio-card active-yes" onclick="setAttend(true)">
            <div style="font-size: 16px; margin-bottom: 2px;">✅ 确认出工</div>
            <div style="font-size: 11px; opacity: 0.8;">准时出工服务</div>
          </div>
          <div id="btnAttendNo" class="radio-card" onclick="setAttend(false)">
            <div style="font-size: 16px; margin-bottom: 2px;">❌ 无法出工</div>
            <div style="font-size: 11px; opacity: 0.8;">突发异常报备</div>
          </div>
        </div>
      </div>

      <div id="contactGroup" class="form-group">
        <label class="form-label">是否联系客户（选填）</label>
        <div class="radio-group">
          <label class="contact-option"><input type="radio" name="contactedCustomer" value="yes"><span><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="m8 12 2.7 2.7L16.5 9"></path></svg>已联系</span></label>
          <label class="contact-option"><input type="radio" name="contactedCustomer" value="no"><span><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M8 12h8"></path></svg>未联系</span></label>
        </div>
      </div>

      <!-- 备注 / 无法出工原因 -->
      <div class="form-group">
        <label class="form-label" id="remarkLabel">备注说明</label>
        <textarea id="remarkInput" rows="3" placeholder="请填写情况说明（如选择无法出工则必填原因）"></textarea>
      </div>

      <button type="button" id="submitBtn" class="btn-submit" onclick="submitFeedback()">立即提交反馈</button>
    </div>
  </div>

  <script>
    const orderNo = "${orderNo}";
    const feedbackType = "${type}";
    const pzrDetailId = "${pzrDetailId}";
    let willAttend = true;
    let orderInfo = null;

    async function init() {
      if (feedbackType === 'same_day') {
        document.getElementById('pageTitle').innerText = '当天防迟到出工确认';
        document.getElementById('pageSubtitle').innerText = '请确认您今日已出发/已就位，防范迟到风险';
        document.getElementById('contactGroup').style.display = 'none';
      } else {
        document.getElementById('pageTitle').innerText = '前一天出工确认';
        document.getElementById('pageSubtitle').innerText = '请提前确认明日出工安排';
      }

      try {
        const res = await fetch('/api/v1/escort-feedback/info?orderNo=' + encodeURIComponent(orderNo) + '&type=' + feedbackType + '&pzrDetailId=' + encodeURIComponent(pzrDetailId));
        const json = await res.json();
        if (!res.ok || !json.data) {
          document.getElementById('loading').innerText = json.error || '加载订单信息失败，请稍后重试';
          return;
        }
        document.getElementById('loading').style.display = 'none';
        document.getElementById('content').style.display = 'block';

        if (json.data) {
          if (json.data.requiresEscortSelection) {
            document.getElementById('dispOrderNo').innerText = json.data.orderNo || '-';
            document.getElementById('dispHuanyuOrderNo').innerText = json.data.huanyuOrderNo || '-';
            const selector = document.getElementById('escortSelector');
            const select = document.getElementById('escortDetailSelect');
            selector.style.display = 'block';
            const placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.textContent = '请选择陪诊安排';
            select.appendChild(placeholder);
            json.data.escortDetails.forEach((item) => {
              const option = document.createElement('option');
              option.value = item.pzrDetailId;
              option.textContent = (item.pzrName || '未命名陪诊人') + ' · ' + (item.serviceDate || '未填写服务日期') + ' · 明细 ' + item.pzrDetailId;
              select.appendChild(option);
            });
            select.addEventListener('change', () => {
              if (!select.value) return;
              const url = new URL(window.location.href);
              url.searchParams.set('pzrDetailId', select.value);
              window.location.href = url.toString();
            });
            document.getElementById('loading').style.display = 'none';
            document.getElementById('content').style.display = 'block';
            return;
          }
          orderInfo = json.data;
          document.getElementById('dispOrderNo').innerText = orderInfo.orderNo || '-';
          document.getElementById('dispHuanyuOrderNo').innerText = orderInfo.huanyuOrderNo || '-';
          document.getElementById('dispCustomer').innerText = orderInfo.customerName || '-';
          document.getElementById('dispHospital').innerText = (orderInfo.hospital || '-') + (orderInfo.dept ? ' · ' + orderInfo.dept : '');
          document.getElementById('dispServiceDate').innerText = orderInfo.serviceDate || '以约定时间为准';
          document.getElementById('dispPzr').innerText = orderInfo.pzr || '-';

          if (orderInfo.existingFeedback) {
            const fb = orderInfo.existingFeedback;
            document.getElementById('submittedCard').style.display = 'block';
            document.getElementById('submittedDesc').innerText = '您已于 ' + new Date(fb.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) + ' 反馈【' + (fb.willAttend ? '确认出工' : '无法出工') + '】' + (fb.remark ? '：' + fb.remark : '') + '，无需重复提交。';
            document.getElementById('formCard').style.display = 'none';
          }
        }
      } catch (err) {
        document.getElementById('loading').innerText = '加载失败，请检查网络或刷新重试';
      }
    }

    function setAttend(attend) {
      willAttend = attend;
      const yesBtn = document.getElementById('btnAttendYes');
      const noBtn = document.getElementById('btnAttendNo');
      const remarkLabel = document.getElementById('remarkLabel');

      if (attend) {
        yesBtn.className = 'radio-card active-yes';
        noBtn.className = 'radio-card';
        remarkLabel.innerHTML = '备注说明 (选填)';
      } else {
        yesBtn.className = 'radio-card';
        noBtn.className = 'radio-card active-no';
        remarkLabel.innerHTML = '无法出工原因 <span class="required">*</span>';
      }
    }

    async function submitFeedback() {
      const remark = document.getElementById('remarkInput').value.trim();

      if (!willAttend && !remark) {
        alert('请填写无法出工的具体原因！');
        return;
      }

      const btn = document.getElementById('submitBtn');
      btn.disabled = true;
      btn.innerText = '正在提交...';

      try {
        const res = await fetch('/api/v1/escort-feedback/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            orderNo: orderInfo?.huanyuOrderNo || orderInfo?.orderNo || orderNo,
            huanyuOrderNo: orderInfo?.huanyuOrderNo,
            pzrDetailId: orderInfo?.pzrDetailId,
            pzrId: orderInfo?.pzrId,
            pzrName: orderInfo?.pzrName,
            pzr: orderInfo?.pzr,
            feedbackType: feedbackType,
            serviceDate: orderInfo?.serviceDate,
            willAttend: willAttend,
            contactedCustomer: feedbackType === 'pre_day' ? (document.querySelector('input[name=contactedCustomer]:checked')?.value === 'yes' ? true : document.querySelector('input[name=contactedCustomer]:checked')?.value === 'no' ? false : null) : null,
            remark: remark
          })
        });
        const json = await res.json();
        if (json.data && json.data.success) {
          document.getElementById('formCard').style.display = 'none';
          document.getElementById('submittedCard').style.display = 'block';
          document.getElementById('submittedDesc').innerText = '感谢您的配合，本次出工反馈已成功同步至客户经理！';
        } else {
          alert('提交失败：' + (json.error || '未知错误'));
          btn.disabled = false;
          btn.innerText = '立即提交反馈';
        }
      } catch (err) {
        alert('提交出错，请稍后重试');
        btn.disabled = false;
        btn.innerText = '立即提交反馈';
      }
    }

    window.onload = init;
  </script>
</body>
</html>`

      reply.type('text/html').send(html)
    }
  )
}
