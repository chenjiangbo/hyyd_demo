import type { PrismaClient } from '@prisma/client'
import type { Client as MinioClient } from 'minio'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createHash } from 'node:crypto'
import { summarizeTaikangMedicalAttachments, type MedicalAttachment, type MedicalSummaryConfig } from './taikangMedicalSummary.js'
import type { MedicalOcrCache } from './taikangMedicalSummary.js'

type Source = { id: number; sourceOrderNo: string; detailFingerprint: string | null }
type Item = { orderId: number; fileId: string; fileType: string; mimeType: string; minioBucket: string; minioKey: string; byteSize: number }

/** 读取当前已保存的关联附件；旧指纹不能证明泰康源端没有新增图片。 */
export async function loadSnapshot(prisma: PrismaClient, minio: MinioClient, orderNo: string): Promise<{ attachments: MedicalAttachment[]; fingerprint: string; unconfirmedCount: number }> {
  const sources = await prisma.$queryRaw<Source[]>`
    SELECT DISTINCT o.id, o.source_order_no AS "sourceOrderNo", o.detail_fingerprint AS "detailFingerprint"
    FROM orders o LEFT JOIN b_order_huanyu_services s ON s.order_id=o.id
    WHERE o.source='taikang' AND (o.huanyu_order_no=${orderNo} OR s.huanyu_order_no=${orderNo}) ORDER BY o.id`
  if (!sources.length) throw new Error('ABI 订单没有关联的泰康订单')
  const items: Item[] = await prisma.orderAttachment.findMany({
    where: { orderId: { in: sources.map(s => s.id) }, fileType: { in: ['41', '5000'] } },
    select: { orderId: true, fileId: true, fileType: true, mimeType: true, minioBucket: true, minioKey: true, byteSize: true },
    orderBy: [{ orderId: 'asc' }, { fileId: 'asc' }]
  })
  const unconfirmedCount = items.filter(a => a.fileType === '5000').length
  const medical = items.filter(a => a.fileType === '41')
  if (!medical.length) throw new Error(unconfirmedCount ? `没有已确认的病历图片，另有 ${unconfirmedCount} 张 5000 附件待核实` : '已关联的泰康订单没有已确认的病历图片')
  const attachments: MedicalAttachment[] = []
  const metadata: unknown[] = []
  for (const item of medical) {
    const stream = await minio.getObject(item.minioBucket, item.minioKey)
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk))
    const bytes = Buffer.concat(chunks)
    if (!bytes.length || bytes.length !== item.byteSize) throw new Error(`病历附件 ${item.fileId} 内容缺失或大小不一致`)
    const fileId = `${item.orderId}:${item.fileId}`
    attachments.push({ orderNo, fileId, fileType: item.fileType, mimeType: item.mimeType, bytes })
    metadata.push({ fileId, hash: createHash('sha256').update(bytes).digest('hex') })
  }
  return { attachments, fingerprint: createHash('sha256').update(JSON.stringify({ sources, metadata })).digest('hex'), unconfirmedCount }
}

/** 生成单张 ABI 订单的描述；不写库，结果须经用户试跑验收。 */
export async function prepareTaikangMedicalOrder(prisma: PrismaClient, minio: MinioClient, orderNo: string, config: MedicalSummaryConfig, request: typeof fetch = fetch, cache?: MedicalOcrCache, recordResponse?: (fingerprint: string, value: unknown) => Promise<void>) {
  if (!orderNo.trim()) throw new Error('缺少 ABI 订单号')
  const before = await loadSnapshot(prisma, minio, orderNo)
  const result = await summarizeTaikangMedicalAttachments(orderNo, before.attachments, config, request, cache, recordResponse ? value => recordResponse(before.fingerprint, value) : undefined)
  const after = await loadSnapshot(prisma, minio, orderNo)
  if (before.fingerprint !== after.fingerprint) throw new Error('识别期间订单关联或病历图片发生变化，请重新处理')
  return { ...result, orderNo, sourceFingerprint: before.fingerprint, unconfirmedCount: before.unconfirmedCount }
}

/** 写入前再次检查附件快照及字段现值；并发修改时不覆盖。 */
export async function writeTaikangMedicalOrder(prisma: PrismaClient, minio: MinioClient, pool: Pool, input: { orderNo: string; sourceFingerprint: string; summary: string; expectedPrevious: string | null }) {
  if (!input.orderNo.trim() || !input.sourceFingerprint.trim() || !input.summary.trim()) throw new Error('写入参数不完整')
  const snapshot = await loadSnapshot(prisma, minio, input.orderNo)
  if (snapshot.fingerprint !== input.sourceFingerprint) throw new Error('病历附件已变化，请重新处理')
  const c = await pool.getConnection()
  try {
    await c.beginTransaction()
    const [rows] = await c.execute<RowDataPacket[]>('SELECT taikang_medical_description FROM HY_FACT_DDCX_NEW WHERE BINARY DDBH = BINARY ? FOR UPDATE', [input.orderNo])
    if (rows.length !== 1) throw new Error('ABI 订单不存在或订单号不唯一')
    if (rows[0].taikang_medical_description !== input.expectedPrevious) throw new Error('ABI 病历描述已被修改，请重新核对')
    const [result] = await c.execute<ResultSetHeader>("UPDATE HY_FACT_DDCX_NEW SET taikang_medical_description = ? WHERE BINARY DDBH = BINARY ?", [input.summary, input.orderNo])
    if (result.affectedRows !== 1) throw new Error('ABI 病历描述写入数量异常')
    const [check] = await c.execute<RowDataPacket[]>('SELECT taikang_medical_description FROM HY_FACT_DDCX_NEW WHERE BINARY DDBH = BINARY ?', [input.orderNo])
    if (check.length !== 1 || check[0].taikang_medical_description !== input.summary) throw new Error('ABI 病历描述回读不一致')
    const finalSnapshot = await loadSnapshot(prisma, minio, input.orderNo)
    if (finalSnapshot.fingerprint !== input.sourceFingerprint) throw new Error('写入期间病历附件已变化，请重新处理')
    await c.commit()
  } catch (error) { await c.rollback(); throw error } finally { c.release() }
}
