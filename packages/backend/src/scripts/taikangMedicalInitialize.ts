/** 泰康病历历史初始化。必须显式执行命令；不会随服务启动自动运行。 */
import { PrismaClient } from '@prisma/client'
import * as Minio from 'minio'
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise'
import { prepareTaikangMedicalOrder, writeTaikangMedicalOrder } from '../services/taikangMedicalOrder.js'
import type { MedicalOcrCache } from '../services/taikangMedicalSummary.js'
import type { MedicalOcrResult } from '../services/taikangMedicalOcr.js'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`缺少环境变量 ${name}`)
  return value
}
function port(name: string): number {
  const n = Number(required(name))
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} 必须是有效端口`)
  return n
}
function writerPool(): Pool {
  const tls = required('HUANYU_PUSH_DB_SSL')
  if (!['true', 'false'].includes(tls)) throw new Error('HUANYU_PUSH_DB_SSL 必须为 true 或 false')
  return mysql.createPool({ host: required('HUANYU_PUSH_DB_HOST'), port: port('HUANYU_PUSH_DB_PORT'), database: required('HUANYU_PUSH_DB_NAME'), user: required('HUANYU_PUSH_DB_USER'), password: required('HUANYU_PUSH_DB_PASSWORD'), ssl: tls === 'true' ? { rejectUnauthorized: true } : undefined, timezone: '+08:00', connectionLimit: 3, multipleStatements: false })
}
const PROCESSING_VERSION = 'structured-once-v1'
type Job = { order_no: string; status: string; summary: string | null; source_fingerprint: string | null; expected_previous: string | null; unconfirmed_count: number; processing_version: string; result_version: string | null; result_fingerprint: string | null; result_description: string | null }

async function verifyScope(prisma: PrismaClient) {
  const rows = await prisma.$queryRaw<Array<{ source_count: bigint; missing_count: bigint; unexpected_count: bigint }>>`
    WITH links AS (
      SELECT id AS order_id, huanyu_order_no AS order_no FROM orders WHERE source='taikang' AND huanyu_order_no IS NOT NULL
      UNION SELECT o.id, s.huanyu_order_no FROM orders o JOIN b_order_huanyu_services s ON s.order_id=o.id WHERE o.source='taikang'
    ), targets AS (
      SELECT DISTINCT l.order_no FROM links l JOIN order_attachments a ON a.order_id=l.order_id WHERE a.file_type IN ('41','5000')
    )
    SELECT (SELECT COUNT(*) FROM targets) AS source_count,
      (SELECT COUNT(*) FROM targets t LEFT JOIN taikang_medical_initialization_jobs j ON j.order_no=t.order_no WHERE j.order_no IS NULL) AS missing_count,
      (SELECT COUNT(*) FROM taikang_medical_initialization_jobs j LEFT JOIN targets t ON t.order_no=j.order_no WHERE t.order_no IS NULL) AS unexpected_count`
  const r = rows[0]
  if (!r || r.missing_count !== 0n || r.unexpected_count !== 0n) throw new Error(`任务范围与当前附件订单不一致：缺少 ${r?.missing_count ?? '未知'}，多出 ${r?.unexpected_count ?? '未知'}`)
  return r.source_count
}

/** 临时网络故障和限流重试；最终失败仍由任务记录并向调用方报错。 */
const modelRequest: typeof fetch = async (url, init) => {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, init)
      if (attempt === 2 || (response.status !== 429 && response.status < 500)) return response
      await response.body?.cancel()
    } catch (error) {
      if (attempt === 2 || init?.signal?.aborted) throw error
    }
    await new Promise(resolve => setTimeout(resolve, 1000 * (2 ** attempt)))
  }
  throw new Error('模型请求重试失败')
}

async function main() {
  const mode = process.argv[2]
  if (!['--init', '--run'].includes(mode || '') || process.argv.length !== 3) throw new Error('用法：taikangMedicalInitialize --init 或 --run')
  required('DATABASE_URL')
  const prisma = new PrismaClient()
  let pool: Pool | undefined
  try {
    if (mode === '--init') {
      // 先汇总全部关联，再把每个 ABI 订单写成一条任务；未识别的分类独立记录。
      const count = await prisma.$executeRaw`
        WITH links AS (
          SELECT id AS order_id, huanyu_order_no AS order_no FROM orders WHERE source='taikang' AND huanyu_order_no IS NOT NULL
          UNION
          SELECT o.id, s.huanyu_order_no FROM orders o JOIN b_order_huanyu_services s ON s.order_id=o.id WHERE o.source='taikang'
        ), totals AS (
          SELECT l.order_no, COUNT(*) FILTER (WHERE a.file_type='41')::integer AS medical_count,
            COUNT(*) FILTER (WHERE a.file_type='5000')::integer AS unconfirmed_count
          FROM links l JOIN order_attachments a ON a.order_id=l.order_id AND a.file_type IN ('41','5000') GROUP BY l.order_no
        )
        INSERT INTO taikang_medical_initialization_jobs(order_no,status,unconfirmed_count,processing_version)
        SELECT order_no, CASE WHEN medical_count > 0 THEN 'pending' ELSE 'review' END, unconfirmed_count, ${PROCESSING_VERSION} FROM totals
        ON CONFLICT (order_no) DO NOTHING`
      const stats = await prisma.$queryRaw<Array<{ status: string; orders: bigint; unconfirmed: bigint }>>`SELECT status, COUNT(*) AS orders, COALESCE(SUM(unconfirmed_count),0) AS unconfirmed FROM taikang_medical_initialization_jobs GROUP BY status ORDER BY status`
      const sourceCount = await verifyScope(prisma)
      console.log(JSON.stringify({ added: count, sourceCount, stats }, (_k, v) => typeof v === 'bigint' ? v.toString() : v))
      return
    }
    const apiKey = required('DASHSCOPE_API_KEY')
    const config = {
      ocr: { baseUrl: required('HYYD_VLM_BASE_URL'), apiKey, model: required('TAIKANG_MEDICAL_OCR_MODEL'), timeoutMs: 120000 },
      summary: { baseUrl: required('HYYD_LLM_BASE_URL'), apiKey, model: required('TAIKANG_MEDICAL_SUMMARY_MODEL'), timeoutMs: 120000 }
    }
    const minio = new Minio.Client({ endPoint: required('MINIO_HOST'), port: port('MINIO_PORT'), useSSL: false, accessKey: required('MINIO_ACCESS_KEY'), secretKey: required('MINIO_SECRET_KEY') })
    const ocrCache: MedicalOcrCache = {
      async get(orderNo, imageId, hash, requested) {
        const rows = await prisma.$queryRaw<Array<{ ocr_result: unknown }>>`SELECT ocr_result FROM taikang_medical_ocr_cache WHERE order_no=${orderNo} AND image_id=${imageId} AND content_sha256=${hash} AND model_requested=${requested}`
        if (rows.length > 1) throw new Error('病历 OCR 缓存不唯一')
        return rows.length ? rows[0].ocr_result as MedicalOcrResult : null
      },
      async put(orderNo, imageId, hash, requested, value) {
        const json = JSON.stringify(value)
        const count = await prisma.$executeRaw`INSERT INTO taikang_medical_ocr_cache(order_no,image_id,content_sha256,model_requested,ocr_result) VALUES (${orderNo},${imageId},${hash},${requested},${json}::jsonb) ON CONFLICT DO NOTHING`
        if (count !== 1) throw new Error(`病历 OCR 缓存写入冲突：${imageId}`)
      }
    }
    pool = writerPool()
    const lock = await pool.getConnection()
    try {
      const [got] = await lock.query<RowDataPacket[]>("SELECT GET_LOCK('hyyd_taikang_medical_initialize',0) AS acquired")
      if (Number(got[0]?.acquired) !== 1) throw new Error('另一项病历初始化任务正在运行')
      // 检查目标字段和写库连接，不将字段缺失拖延到模型处理之后。
      await pool.query('SELECT taikang_medical_description, updated_at FROM HY_FACT_DDCX_NEW WHERE 1=0')
      await pool.query('UPDATE HY_FACT_DDCX_NEW SET taikang_medical_description=taikang_medical_description WHERE 1=0')
      await verifyScope(prisma)
      const jobs = await prisma.$queryRaw<Job[]>`SELECT j.order_no,j.status,j.summary,j.source_fingerprint,j.expected_previous,j.unconfirmed_count,j.processing_version,r.processing_version AS result_version,r.source_fingerprint AS result_fingerprint,r.structured_data->>'medical_description' AS result_description FROM taikang_medical_initialization_jobs j LEFT JOIN taikang_medical_case_results r ON r.order_no=j.order_no ORDER BY j.order_no`
      if (!jobs.length) throw new Error('未找到初始化任务，请先执行 --init')
      if (jobs.some(job => job.processing_version !== PROCESSING_VERSION)) throw new Error('任务包含旧版综合描述，需重新初始化后再执行')
      let success = 0, failed = 0, review = 0
      for (const job of jobs) {
        if (job.status === 'review') { review++; console.log(`待核实：${job.order_no}，5000 附件 ${job.unconfirmed_count} 张`); continue }
        try {
          if ((job.status === 'prepared' || job.status === 'success') && (job.result_version !== PROCESSING_VERSION || job.result_fingerprint !== job.source_fingerprint || job.result_description !== job.summary)) throw new Error('任务与结构化病历结果不一致，请核查')
          const [current] = await pool.execute<RowDataPacket[]>('SELECT taikang_medical_description FROM HY_FACT_DDCX_NEW WHERE BINARY DDBH=BINARY ?', [job.order_no])
          if (current.length !== 1) throw new Error('ABI 订单不存在或订单号不唯一')
          const previous = current[0].taikang_medical_description as string | null
          if (job.status === 'success') {
            if (!job.summary || previous !== job.summary) throw new Error('已完成任务与 ABI 字段不一致，需要核查')
            success++; continue
          }
          let summary = job.summary, fingerprint = job.source_fingerprint, expected = job.expected_previous
          if (!summary || !fingerprint) {
            if (previous !== null && previous !== '') throw new Error('ABI 已有病历描述，不能直接覆盖')
            await prisma.$executeRaw`UPDATE taikang_medical_initialization_jobs SET attempts=attempts+1,last_error=NULL,updated_at=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai') WHERE order_no=${job.order_no}`
            const output = await prepareTaikangMedicalOrder(prisma, minio, job.order_no, config, modelRequest, ocrCache, async (fingerprint, response) => {
              const json = JSON.stringify(response)
              await prisma.$executeRaw`INSERT INTO taikang_medical_model_attempts(order_no,processing_version,source_fingerprint,raw_response) VALUES (${job.order_no},${PROCESSING_VERSION},${fingerprint},${json}::jsonb)`
            })
            summary = output.summary; fingerprint = output.sourceFingerprint; expected = previous
            const structuredJson = JSON.stringify(output.structure)
            const rawModelJson = JSON.stringify(output.rawStructure)
            const ocrJson = JSON.stringify(output.images.map(({ fileId, ocr }) => ({ image_id: fileId, text: ocr.text, content_sha256: ocr.contentSha256, model: ocr.model, usage: ocr.usage })))
            const usageJson = JSON.stringify(output.usage)
            await prisma.$transaction(async tx => {
              await tx.$executeRaw`INSERT INTO taikang_medical_case_results(order_no,processing_version,source_fingerprint,structured_data,raw_model_data,ocr_sources,model_name,model_usage) VALUES (${job.order_no},${PROCESSING_VERSION},${fingerprint},${structuredJson}::jsonb,${rawModelJson}::jsonb,${ocrJson}::jsonb,${output.model},${usageJson}::jsonb) ON CONFLICT(order_no) DO UPDATE SET processing_version=EXCLUDED.processing_version,source_fingerprint=EXCLUDED.source_fingerprint,structured_data=EXCLUDED.structured_data,raw_model_data=EXCLUDED.raw_model_data,ocr_sources=EXCLUDED.ocr_sources,model_name=EXCLUDED.model_name,model_usage=EXCLUDED.model_usage,updated_at=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')`
              const changed = await tx.$executeRaw`UPDATE taikang_medical_initialization_jobs SET status='prepared',summary=${summary},source_fingerprint=${fingerprint},expected_previous=${expected},unconfirmed_count=${output.unconfirmedCount},last_error=NULL,updated_at=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai') WHERE order_no=${job.order_no}`
              if (changed !== 1) throw new Error('病历任务状态保存失败')
            })
          }
          // 若上次写入已提交但任务状态尚未更新，回读一致可安全恢复。
          if (previous !== summary) await writeTaikangMedicalOrder(prisma, minio, pool, { orderNo: job.order_no, sourceFingerprint: fingerprint, summary, expectedPrevious: expected })
          await prisma.$executeRaw`UPDATE taikang_medical_initialization_jobs SET status='success',last_error=NULL,updated_at=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai') WHERE order_no=${job.order_no}`
          success++; console.log(`完成：${job.order_no}，${success}/${jobs.length}`)
        } catch (error) {
          failed++
          const message = error instanceof Error ? error.message : String(error)
          await prisma.$executeRaw`UPDATE taikang_medical_initialization_jobs SET status=CASE WHEN summary IS NOT NULL AND source_fingerprint IS NOT NULL THEN 'prepared' ELSE 'failed' END,last_error=${message},updated_at=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai') WHERE order_no=${job.order_no}`
          console.error(`失败：${job.order_no}：${message}`)
        }
      }
      console.log(JSON.stringify({ total: jobs.length, success, failed, review, unconfirmedAttachments: jobs.reduce((sum, j) => sum + j.unconfirmed_count, 0) }))
      if (failed) process.exitCode = 1
    } finally {
      try { await lock.query("SELECT RELEASE_LOCK('hyyd_taikang_medical_initialize')") } finally { lock.release() }
    }
  } finally { if (pool) await pool.end(); await prisma.$disconnect() }
}
main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 })
