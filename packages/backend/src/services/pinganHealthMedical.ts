import { Prisma, type PrismaClient } from '@prisma/client'
import type { FastifyBaseLogger } from 'fastify'
import { healthCancelled, section } from './pinganHealthAbiMapping.js'
import { matchPinganMedical, originalMedicalInfo, pinganDoctorName, type MedicalMatch, type MedicalSource } from './pinganMedicalMatching.js'

const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {}
const first = (...values: unknown[]) => values.map(text).find(Boolean) ?? ''
const normalize = (value: string) => value.normalize('NFKC').replace(/[\s，,。·()（）]/g, '').toLowerCase()
const same = (a: string, b: string) => Boolean(a && b && normalize(a) === normalize(b))

export function healthMedicalSource(detail: unknown, list: unknown, feedback: unknown): MedicalSource {
  const q = section(detail, 'QYXX')
  const cp = section(detail, 'CPXX')
  const service = section(detail, 'FWXQ')
  const request = section(detail, 'XQXX')
  const medical = section(detail, 'JYXX')
  const row = object(list)
  const demandHospital = first(q.hospitalName, cp.upstreamHospitalName, service.hospitalName, cp.hospitalName, object(detail).hospitalName)
  const compatible = (name: unknown) => !text(name) || same(text(name), demandHospital)
  const demand: MedicalSource = {
    hospital: demandHospital,
    address: first(q.hospitalAddress, compatible(service.hospitalName) ? service.hospitalAddress : '', compatible(cp.hospitalName) ? cp.hospitalAddress : ''),
    department: first(request.departmentName, medical.departmentName, q.departmentName, q.hospitalDepartmentName,
      compatible(service.hospitalName) ? service.departmentName : '', compatible(cp.hospitalName) ? cp.hospitalDepartmentName : ''),
    doctor: first(request.doctorName, medical.doctorName, medical.managerDoctorName,
      compatible(service.hospitalName) ? service.managerDoctorName : ''),
    province: text(row.hospitalProvinceDesc),
    city: text(row.hospitalCityDesc)
  }
  const f = object(object(feedback).reports)
  if (healthCancelled({ listJson: list, detailJson: detail, feedback })) return demand
  const actualDepartment = object(f.actualAppointmentHospitalDepartment)
  const appointmentDepartment = object(f.appointmentHospitalDepartment)
  const hospitalInfo = object(actualDepartment.hospitalInfo ?? appointmentDepartment.hospitalInfo)
  const hospital = first(f.actualAppointmentHospitalName, actualDepartment.hospitalName, f.appointmentHospitalName,
    appointmentDepartment.hospitalName, hospitalInfo.hospitalName, f.hospitalName)
  const address = first(f.actualAppointmentHospitalAddress, f.appointmentHospitalAddress, hospitalInfo.address)
  const department = first(actualDepartment.departmentName, f.actualAppointmentHospitalDepartment,
    appointmentDepartment.departmentName, f.appointmentHospitalDepartment)
  const doctor = first(f.actualAppointmentDoctorName, f.appointmentDoctorName, f.doctorName)
  if (!hospital && !address && !department && !doctor) return demand

  // When feedback omits the hospital, an identical address can establish the match.
  const hospitalMatches = hospital ? same(hospital, demand.hospital) : same(address, demand.address)
  const effectiveDepartment = department || (hospitalMatches ? demand.department : '')
  return {
    hospital: hospital || (hospitalMatches ? demand.hospital : ''),
    address: address || (hospitalMatches ? demand.address : ''),
    department: effectiveDepartment,
    doctor: doctor || (hospitalMatches && same(effectiveDepartment, demand.department) ? demand.doctor : ''),
    province: first(hospitalInfo.provinceName, hospitalMatches ? demand.province : ''),
    city: first(hospitalInfo.cityName, hospitalMatches ? demand.city : '')
  }
}

type HealthMedicalMatch = { [K in keyof MedicalMatch]: MedicalMatch[K] & { originalName: string } }

export function preserveHealthMedicalSource(source: MedicalSource, matched: MedicalMatch = originalMedicalInfo(source)): HealthMedicalMatch {
  return {
    hospital: { ...matched.hospital, originalName: source.hospital },
    address: { ...matched.address, originalName: source.address },
    department: { ...matched.department, originalName: source.department },
    doctor: {
      ...matched.doctor,
      name: matched.doctor.name || pinganDoctorName(source.doctor),
      originalName: source.doctor
    }
  }
}

// Select the most recent service report, ignoring empty responses from partial collection.
const latestFeedback = Prisma.sql`
  LEFT JOIN LATERAL (
    SELECT f.feedback_json FROM pingan_health_order_feedbacks f
    WHERE f.pah_order_no = o.pah_order_no AND f.segment_name = '服务反馈'
      AND jsonb_typeof(f.feedback_json->'reports') = 'object'
      AND f.feedback_json->'reports' <> '{}'::jsonb
    ORDER BY f.captured_at DESC, f.feedback_id DESC LIMIT 1
  ) feedback ON true
`
const fingerprint = Prisma.sql`'v2:' || md5(jsonb_build_array(o.detail_json, o.list_json->'hospitalProvinceDesc',
  o.list_json->'hospitalCityDesc', feedback.feedback_json->'reports')::text)`

type MedicalRow = {
  pah_order_no: string
  detail_json: unknown
  list_json: unknown
  feedback_json: unknown
  fingerprint: string
}

export async function healthMedicalAvailable(prisma: PrismaClient): Promise<boolean> {
  const [row] = await prisma.$queryRaw<{ available: boolean }[]>`
    SELECT to_regclass('pingan_health_abi_jobs') IS NOT NULL AND EXISTS (
      SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
        AND table_name = 'pingan_health_orders' AND column_name = 'medical_info'
    ) AS available
  `
  return row?.available === true
}

export async function readHealthMedical(prisma: PrismaClient, orderNo: string, sourceNo: string, backupNo: string): Promise<MedicalMatch | null> {
  if ((!sourceNo && !backupNo) || !await healthMedicalAvailable(prisma)) return null
  const rows = await prisma.$queryRaw<Array<MedicalRow & { medical: MedicalMatch | null }>>`
    WITH linked AS (
      SELECT j.pah_order_no
      FROM pingan_health_abi_jobs j JOIN pingan_health_orders o USING (pah_order_no)
      WHERE j.abi_order_no = ${orderNo} AND j.state IN ('created', 'skipped')
        AND ${sourceNo} <> '' AND ${sourceNo} IN (o.ord_id, o.pah_order_no)
    ), candidates AS (
      SELECT pah_order_no FROM linked
      UNION ALL
      SELECT pah_order_no FROM pingan_health_orders
      WHERE NOT EXISTS (SELECT 1 FROM linked)
        AND ((${backupNo} <> '' AND pah_order_no = ${backupNo}
              AND (${sourceNo} = '' OR ${sourceNo} IN (ord_id, pah_order_no)))
          OR (${backupNo} = '' AND ${sourceNo} <> '' AND ${sourceNo} IN (ord_id, pah_order_no)))
    )
    SELECT o.pah_order_no, o.detail_json, o.list_json, feedback.feedback_json,
      CASE WHEN o.medical_fingerprint = (${fingerprint}) THEN o.medical_info END AS medical
    FROM candidates c JOIN pingan_health_orders o USING (pah_order_no)
    ${latestFeedback}
    LIMIT 2
  `
  if (rows.length !== 1) return null
  const row = rows[0]
  return row.medical ?? preserveHealthMedicalSource(healthMedicalSource(row.detail_json, row.list_json, row.feedback_json))
}

export function startHealthMedicalMatching(prisma: PrismaClient, log: FastifyBaseLogger): () => void {
  let running = false
  let stopped = false
  const tick = async () => {
    if (running || stopped) return
    running = true
    try {
      const rows = await prisma.$queryRaw<MedicalRow[]>`
        SELECT o.pah_order_no, o.detail_json, o.list_json, feedback.feedback_json, ${fingerprint} AS fingerprint
        FROM pingan_health_orders o
        ${latestFeedback}
        WHERE o.detail_json IS NOT NULL AND o.medical_fingerprint IS DISTINCT FROM (${fingerprint})
          AND (o.medical_next_attempt_at IS NULL OR o.medical_next_attempt_at <= LOCALTIMESTAMP)
        ORDER BY o.last_seen_at DESC LIMIT 10
      `
      for (const row of rows) {
        if (stopped) break
        const claimed = await prisma.$executeRaw`
          UPDATE pingan_health_orders SET medical_next_attempt_at = LOCALTIMESTAMP + interval '3 minutes'
          WHERE pah_order_no = ${row.pah_order_no} AND medical_fingerprint IS DISTINCT FROM ${row.fingerprint}
            AND (medical_next_attempt_at IS NULL OR medical_next_attempt_at <= LOCALTIMESTAMP)
        `
        if (!claimed) continue
        try {
          const source = healthMedicalSource(row.detail_json, row.list_json, row.feedback_json)
          const medical = preserveHealthMedicalSource(source, await matchPinganMedical(source, true))
          await prisma.$executeRaw`
            UPDATE pingan_health_orders o SET medical_info = ${JSON.stringify(medical)}::jsonb,
              medical_fingerprint = ${row.fingerprint}, medical_next_attempt_at = NULL
            FROM (
              SELECT o.pah_order_no, ${fingerprint} AS fingerprint FROM pingan_health_orders o
              ${latestFeedback} WHERE o.pah_order_no = ${row.pah_order_no}
            ) current_source
            WHERE o.pah_order_no = current_source.pah_order_no AND current_source.fingerprint = ${row.fingerprint}
          `
        } catch (error) {
          log.warn({ orderNo: row.pah_order_no, errorType: error instanceof Error ? error.name : 'Error' }, '平安健康险就医信息匹配失败，将重试')
        }
      }
    } catch (error) {
      log.warn({ errorType: error instanceof Error ? error.name : 'Error' }, '平安健康险就医信息匹配扫描失败')
    } finally { running = false }
  }
  const timer = setInterval(() => void tick(), 10_000)
  timer.unref()
  void tick()
  return () => { stopped = true; clearInterval(timer) }
}
